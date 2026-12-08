import { EventEmitter } from "node:events";

/** host → server ("in") or server → host ("out"), from the server's point of view. */
export type Direction = "in" | "out";

export type Kind =
  | "request"
  | "response"
  | "error"
  | "notification"
  | "invalid"
  | "stderr";

export interface Message {
  seq: number;
  ts: number;
  dir: Direction | "stderr";
  kind: Kind;
  method?: string;
  id?: string | number | null;
  payload: unknown;
  /** For a response: seq of the request it answers. For a request: seq of its response. */
  pair?: number;
  /** For a response: ms since the request was seen. */
  latencyMs?: number;
  /**
   * Multi round-trip requests (protocol 2026-07-28): a response whose result is
   * `resultType: "input_required"` asks the caller for input, and the caller
   * sends the request again with `inputResponses`. On that retry request,
   * `continues` is the seq of the input_required response it answers; on the
   * input_required response, `continuedBy` is the seq of the retry.
   */
  continues?: number;
  continuedBy?: number;
  /**
   * For a notification: seq of the request it belongs to. Progress notifications
   * match a request's `_meta.progressToken`; notifications carrying
   * `_meta["io.modelcontextprotocol/subscriptionId"]` match the open
   * `subscriptions/listen` request with that id.
   */
  parent?: number;
  /** For a request: how many notifications have been linked to it. */
  children?: number;
  /** For a request: the latest progress reported for it. */
  progress?: { progress: number; total?: number; message?: string };
  /** For a request mcp-scope sent itself (a replay): seq of the request it repeats. */
  replayOf?: number;
}

export interface RecorderOptions {
  /** Keep at most this many messages in memory (oldest dropped first). */
  limit?: number;
}

/**
 * Turns raw stdio lines into classified JSON-RPC messages, pairs responses with
 * their requests, and emits each one as it's recorded.
 */
export class Recorder extends EventEmitter {
  readonly messages: Message[] = [];
  private seq = 0;
  private readonly limit: number;
  /** Open requests, keyed by `${dir}:${id}`. */
  private readonly pending = new Map<string, Message>();
  /** input_required responses whose retry hasn't been seen yet, oldest first. */
  private awaitingInput: Message[] = [];
  /** Requests that asked for progress, keyed by `${dir}:${progressToken}`. */
  private readonly byProgressToken = new Map<string, Message>();

  constructor(opts: RecorderOptions = {}) {
    super();
    this.limit = opts.limit ?? 5000;
  }

  /**
   * Record one line of newline-delimited JSON-RPC traffic. `ts` defaults to
   * now; pass the original time when replaying a recording.
   */
  line(dir: Direction, text: string, ts = Date.now()): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.push({ dir, kind: "invalid", payload: trimmed }, ts);
      return;
    }
    // JSON-RPC batches (older protocol revisions) are recorded element by element.
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) this.rpc(dir, item, ts);
  }

  /** Record one line the server wrote to stderr. */
  stderr(text: string, ts = Date.now()): void {
    const trimmed = text.replace(/\s+$/, "");
    if (!trimmed) return;
    this.push({ dir: "stderr", kind: "stderr", payload: trimmed }, ts);
  }

  /**
   * Re-record one message from an export or --log file. Only `dir`, `payload`
   * and `ts` are used: classification, pairing and every link are derived
   * again, so files from older versions get the newer links too.
   * Returns false if the record isn't a recorded message.
   */
  replay(record: unknown): boolean {
    if (!record || typeof record !== "object") return false;
    const r = record as Partial<Message>;
    // A replayed request refers to the original by seq; seqs are renumbered here.
    if (r.kind === "request" && typeof r.replayOf === "number" && (r.dir === "in" || r.dir === "out")) {
      const original = this.seqMap.get(r.replayOf);
      const ts = typeof r.ts === "number" && Number.isFinite(r.ts) ? r.ts : Date.now();
      const rec = this.rpc(r.dir, r.payload, ts, original !== undefined ? { replayOf: original } : {});
      if (rec && typeof r.seq === "number") this.seqMap.set(r.seq, rec.seq);
      return true;
    }
    const before = this.seq;
    const ok = this.replayOne(r);
    if (ok && typeof r.seq === "number" && this.seq > before) this.seqMap.set(r.seq, this.seq);
    return ok;
  }

  /** Record a request mcp-scope itself sends to the server (see Proxy.inject). */
  inject(dir: Direction, msg: object, replayOf: number): Message {
    return this.rpc(dir, msg, Date.now(), { replayOf })!;
  }

  /** Recorded seq → seq in this recorder, while loading a recording. */
  private readonly seqMap = new Map<number, number>();

  private replayOne(r: Partial<Message>): boolean {
    const ts = typeof r.ts === "number" && Number.isFinite(r.ts) ? r.ts : Date.now();
    if (r.dir === "stderr") {
      if (typeof r.payload !== "string") return false;
      this.stderr(r.payload, ts);
      return true;
    }
    if ((r.dir !== "in" && r.dir !== "out") || !("payload" in r)) return false;
    if (r.kind === "invalid" && typeof r.payload === "string") this.line(r.dir, r.payload, ts);
    else this.rpc(r.dir, r.payload, ts);
    return true;
  }

  private rpc(dir: Direction, msg: unknown, ts: number, extra: Partial<Message> = {}): Message | undefined {
    if (!msg || typeof msg !== "object") {
      return this.push({ dir, kind: "invalid", payload: msg }, ts);
    }
    const m = msg as Record<string, unknown>;
    const hasId = "id" in m;
    const id = m.id as string | number | null | undefined;

    if (typeof m.method === "string") {
      if (!hasId) {
        const parent = this.parentOf(dir, m.method, msg);
        const rec = this.push({ dir, kind: "notification", method: m.method, payload: msg, parent: parent?.seq }, ts);
        if (parent) this.adopt(parent, rec);
        return rec;
      }
      const rec = this.push({ dir, kind: "request", method: m.method, id, payload: msg, ...extra }, ts);
      this.pending.set(`${dir}:${String(id)}`, rec);
      const token = progressToken(rec);
      if (token !== undefined) this.byProgressToken.set(`${dir}:${token}`, rec);
      this.linkRetry(rec);
      return rec;
    }

    if (hasId && ("result" in m || "error" in m)) {
      // A response travels the opposite way from its request.
      const reqDir: Direction = dir === "in" ? "out" : "in";
      const key = `${reqDir}:${String(id)}`;
      const req = this.pending.get(key);
      if (req) {
        this.pending.delete(key);
        // Progress must stop once the request is answered.
        const token = progressToken(req);
        if (token !== undefined && this.byProgressToken.get(`${reqDir}:${token}`) === req) {
          this.byProgressToken.delete(`${reqDir}:${token}`);
        }
      }
      const rec = this.push({
        dir,
        kind: "error" in m ? "error" : "response",
        method: req?.method,
        id,
        payload: msg,
        pair: req?.seq,
        latencyMs: req ? ts - req.ts : undefined,
      }, ts);
      if (req) {
        req.pair = rec.seq;
        this.emit("update", req);
      }
      if (req && inputRequests(rec)) this.awaitingInput.push(rec);
      return rec;
    }

    return this.push({ dir, kind: "invalid", payload: msg }, ts);
  }

  /** The request a notification travelling in `dir` belongs to, if any. */
  private parentOf(dir: Direction, method: string, msg: unknown): Message | undefined {
    // A notification about a request travels the opposite way from it.
    const reqDir: Direction = dir === "in" ? "out" : "in";
    const params = paramsOf(msg);
    if (method === "notifications/progress") {
      const token = params?.progressToken;
      if (typeof token === "string" || typeof token === "number") {
        return this.byProgressToken.get(`${reqDir}:${token}`);
      }
      return undefined;
    }
    const meta = params?._meta as Record<string, unknown> | undefined;
    const sub = meta?.["io.modelcontextprotocol/subscriptionId"];
    if (typeof sub === "string" || typeof sub === "number") {
      const req = this.pending.get(`${reqDir}:${String(sub)}`);
      if (req?.method === "subscriptions/listen") return req;
    }
    return undefined;
  }

  private adopt(parent: Message, child: Message): void {
    parent.children = (parent.children ?? 0) + 1;
    if (child.method === "notifications/progress") {
      const p = paramsOf(child.payload)!;
      if (typeof p.progress === "number") {
        parent.progress = {
          progress: p.progress,
          ...(typeof p.total === "number" ? { total: p.total } : {}),
          ...(typeof p.message === "string" ? { message: p.message } : {}),
        };
      }
    }
    this.emit("update", parent);
  }

  /** If `req` is the retry of an input_required round trip, link the two. */
  private linkRetry(req: Message): void {
    const params = paramsOf(req.payload);
    const answers = params?.inputResponses;
    if (!answers || typeof answers !== "object") return;
    const answered = Object.keys(answers);
    let best = -1;
    let bestScore = 0;
    for (let i = this.awaitingInput.length - 1; i >= 0; i--) {
      const res = this.awaitingInput[i];
      // The retry travels the same way as the original request, i.e. opposite to its response.
      if (res.dir === req.dir || res.method !== req.method) continue;
      const orig = paramsOf(this.requestFor(res)?.payload);
      if (orig?.name !== params.name) continue;
      const state = (res.payload as { result: Record<string, unknown> }).result.requestState;
      if (state !== undefined && state !== params.requestState) continue;
      const asked = Object.keys(inputRequests(res)!);
      if (!answered.every((k) => asked.includes(k))) continue;
      // Prefer a requestState match, then the most recent candidate.
      const score = state !== undefined ? 2 : 1;
      if (score > bestScore) { best = i; bestScore = score; }
    }
    if (best < 0) return;
    const res = this.awaitingInput.splice(best, 1)[0];
    req.continues = res.seq;
    res.continuedBy = req.seq;
    this.emit("update", res);
  }

  private requestFor(res: Message): Message | undefined {
    if (res.pair == null) return undefined;
    // Messages are in seq order with no gaps, so this is a direct index.
    const first = this.messages[0]?.seq ?? 0;
    return this.messages[res.pair - first];
  }

  private push(partial: Omit<Message, "seq" | "ts">, ts: number): Message {
    const msg: Message = { seq: ++this.seq, ts, ...partial };
    this.messages.push(msg);
    if (this.messages.length > this.limit) {
      const dropped = this.messages.shift()!;
      if (dropped.kind === "request") {
        this.pending.delete(`${dropped.dir}:${String(dropped.id)}`);
        const token = progressToken(dropped);
        if (token !== undefined && this.byProgressToken.get(`${dropped.dir}:${token}`) === dropped) {
          this.byProgressToken.delete(`${dropped.dir}:${token}`);
        }
      }
      if (this.awaitingInput[0] === dropped) this.awaitingInput.shift();
    }
    this.emit("message", msg);
    return msg;
  }
}

/**
 * Parse a JSONL recording (an export or a --log file) into a recorder.
 * Blank lines are ignored; lines that aren't recorded messages are counted.
 */
export function loadRecording(text: string, recorder = new Recorder({ limit: Infinity })) {
  let skipped = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let rec: unknown;
    try { rec = JSON.parse(line); } catch { skipped++; continue; }
    if (!recorder.replay(rec)) skipped++;
  }
  return { recorder, skipped };
}

function paramsOf(payload: unknown): Record<string, unknown> | undefined {
  const p = (payload as { params?: unknown } | null)?.params;
  return p && typeof p === "object" ? (p as Record<string, unknown>) : undefined;
}

function progressToken(req: Message): string | number | undefined {
  const meta = paramsOf(req.payload)?._meta as Record<string, unknown> | undefined;
  const t = meta?.progressToken;
  return typeof t === "string" || typeof t === "number" ? t : undefined;
}

/** The `inputRequests` of an input_required response, or undefined. */
export function inputRequests(m: Message): Record<string, unknown> | undefined {
  if (m.kind !== "response") return undefined;
  const r = (m.payload as { result?: Record<string, unknown> } | null)?.result;
  if (!r || r.resultType !== "input_required") return undefined;
  const ir = r.inputRequests;
  return ir && typeof ir === "object" ? (ir as Record<string, unknown>) : {};
}

/** Splits a byte stream into lines, holding back any partial trailing line. */
export function lineSplitter(onLine: (line: string) => void) {
  let buf = "";
  const decoder = new TextDecoder();
  return {
    write(chunk: Buffer) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        onLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    },
    end() {
      buf += decoder.decode();
      if (buf) onLine(buf);
      buf = "";
    },
  };
}
