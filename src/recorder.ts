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

  constructor(opts: RecorderOptions = {}) {
    super();
    this.limit = opts.limit ?? 5000;
  }

  /** Record one line of newline-delimited JSON-RPC traffic. */
  line(dir: Direction, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.push({ dir, kind: "invalid", payload: trimmed });
      return;
    }
    // JSON-RPC batches (older protocol revisions) are recorded element by element.
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) this.rpc(dir, item);
  }

  /** Record one line the server wrote to stderr. */
  stderr(text: string): void {
    const trimmed = text.replace(/\s+$/, "");
    if (!trimmed) return;
    this.push({ dir: "stderr", kind: "stderr", payload: trimmed });
  }

  private rpc(dir: Direction, msg: unknown): void {
    if (!msg || typeof msg !== "object") {
      this.push({ dir, kind: "invalid", payload: msg });
      return;
    }
    const m = msg as Record<string, unknown>;
    const hasId = "id" in m;
    const id = m.id as string | number | null | undefined;

    if (typeof m.method === "string") {
      if (!hasId) {
        this.push({ dir, kind: "notification", method: m.method, payload: msg });
        return;
      }
      const rec = this.push({ dir, kind: "request", method: m.method, id, payload: msg });
      this.pending.set(`${dir}:${String(id)}`, rec);
      this.linkRetry(rec);
      return;
    }

    if (hasId && ("result" in m || "error" in m)) {
      // A response travels the opposite way from its request.
      const reqDir: Direction = dir === "in" ? "out" : "in";
      const key = `${reqDir}:${String(id)}`;
      const req = this.pending.get(key);
      if (req) this.pending.delete(key);
      const rec = this.push({
        dir,
        kind: "error" in m ? "error" : "response",
        method: req?.method,
        id,
        payload: msg,
        pair: req?.seq,
        latencyMs: req ? Date.now() - req.ts : undefined,
      });
      if (req) {
        req.pair = rec.seq;
        this.emit("update", req);
      }
      if (req && inputRequests(rec)) this.awaitingInput.push(rec);
      return;
    }

    this.push({ dir, kind: "invalid", payload: msg });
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

  private push(partial: Omit<Message, "seq" | "ts">): Message {
    const msg: Message = { seq: ++this.seq, ts: Date.now(), ...partial };
    this.messages.push(msg);
    if (this.messages.length > this.limit) {
      const dropped = this.messages.shift()!;
      if (dropped.kind === "request") {
        this.pending.delete(`${dropped.dir}:${String(dropped.id)}`);
      }
      if (this.awaitingInput[0] === dropped) this.awaitingInput.shift();
    }
    this.emit("message", msg);
    return msg;
  }
}

function paramsOf(payload: unknown): Record<string, unknown> | undefined {
  const p = (payload as { params?: unknown } | null)?.params;
  return p && typeof p === "object" ? (p as Record<string, unknown>) : undefined;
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
