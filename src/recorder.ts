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
      return;
    }

    this.push({ dir, kind: "invalid", payload: msg });
  }

  private push(partial: Omit<Message, "seq" | "ts">): Message {
    const msg: Message = { seq: ++this.seq, ts: Date.now(), ...partial };
    this.messages.push(msg);
    if (this.messages.length > this.limit) {
      const dropped = this.messages.shift()!;
      if (dropped.kind === "request") {
        this.pending.delete(`${dropped.dir}:${String(dropped.id)}`);
      }
    }
    this.emit("message", msg);
    return msg;
  }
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
