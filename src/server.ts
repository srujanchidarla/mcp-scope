import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Message, Recorder } from "./recorder.js";
import { renderUi } from "./ui.js";

export interface SessionMeta {
  name: string;
  command: string;
  startedAt: number;
  /** "recorded": a file opened with `mcp-scope view`, not a live server. */
  status: "running" | "exited" | "recorded";
  exitCode?: number | null;
  /** Absolute path of the --log file, if any. */
  logFile?: string;
}

export interface UiServer {
  server: Server;
  url: string;
  /** Tell connected browsers the server's status changed. */
  setStatus(status: SessionMeta["status"], exitCode?: number | null): void;
}

const ALLOWED_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** Requests that set up or hold open the session; repeating them would confuse the server. */
const NOT_REPLAYABLE = new Set(["initialize", "server/discover", "subscriptions/listen", "ping"]);

/** Sends a request to the server on mcp-scope's behalf; see Proxy.inject. */
export type ReplayFn = (request: { method: string; params?: unknown }, replayOf: number) => Message;

export interface UiServerOptions {
  /** Present for a live session; replay is refused without it. */
  replay?: ReplayFn;
}

/** Why `original` can't be replayed, or null if it can. */
export function replayRefusal(original: Message | undefined): string | null {
  if (!original) return "no such message";
  if (original.kind !== "request" || original.dir !== "in") return "only requests from the host can be replayed";
  if (!original.method || NOT_REPLAYABLE.has(original.method)) return `${original.method} can't be replayed`;
  return null;
}

/**
 * The params to send when replaying `original`: a copy, with new `arguments`
 * if given, and without `_meta.progressToken`, so the server doesn't send the
 * host progress for a request the host never made.
 */
export function replayParams(original: Message, args: unknown): unknown {
  const p = (original.payload as { params?: unknown }).params;
  if (p === undefined) return undefined;
  const params = structuredClone(p) as Record<string, unknown>;
  if (args !== undefined) params.arguments = args;
  const meta = params._meta as Record<string, unknown> | undefined;
  if (meta && typeof meta === "object" && "progressToken" in meta) {
    delete meta.progressToken;
    if (!Object.keys(meta).length) delete params._meta;
  }
  return params;
}

function readJson(req: IncomingMessage, limit = 1 << 20): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("body is not JSON")); }
    });
    req.on("error", reject);
  });
}

export async function startUiServer(
  recorder: Recorder,
  meta: SessionMeta,
  preferredPort: number,
  options: UiServerOptions = {},
): Promise<UiServer> {
  const clients = new Set<ServerResponse>();

  const send = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(frame);
  };
  recorder.on("message", (m: Message) => send("message", m));
  recorder.on("update", (m: Message) => send("update", m));

  const server = createServer((req, res) => {
    // Traffic can include API keys and file contents. Only serve pages loaded
    // from localhost, so a malicious site can't read it via DNS rebinding.
    if (!ALLOWED_HOSTS.test(req.headers.host ?? "")) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const path = (req.url ?? "/").split("?")[0];

    if (path === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(renderUi());
      return;
    }

    if (path === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      // Replay what we have, then stream live.
      res.write(`event: meta\ndata: ${JSON.stringify(meta)}\n\n`);
      res.write(`event: backlog\ndata: ${JSON.stringify(recorder.messages)}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (path === "/api/messages") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ meta, messages: recorder.messages }));
      return;
    }

    if (path === "/api/replay") {
      const fail = (code: number, error: string) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify({ error }));
      };
      if (req.method !== "POST") return fail(405, "use POST");
      // A page on another site can POST here too (Host is still localhost), so
      // require this page's own Origin and a JSON body, which browsers only
      // send cross-site after a CORS preflight this server never approves.
      if (req.headers.origin !== `http://${req.headers.host}`) return fail(403, "replay is only allowed from the mcp-scope page");
      if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return fail(415, "send application/json");
      if (meta.status !== "running" || !options.replay) return fail(409, "replay needs a live server, not a recording or an exited one");
      readJson(req).then((body) => {
        const { seq, arguments: args } = (body ?? {}) as { seq?: unknown; arguments?: unknown };
        const original = typeof seq === "number" ? recorder.messages.find((m) => m.seq === seq) : undefined;
        const refusal = replayRefusal(original);
        if (refusal) return fail(400, refusal);
        if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) return fail(400, "arguments must be an object");
        let sent: Message;
        try {
          sent = options.replay!({ method: original!.method!, params: replayParams(original!, args) }, original!.seq);
        } catch (e) {
          return fail(503, (e as Error).message);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ seq: sent.seq, id: sent.id }));
      }, (e: Error) => fail(400, e.message));
      return;
    }

    if (path === "/api/export") {
      const stamp = new Date(meta.startedAt).toISOString().replace(/[:.]/g, "-");
      const safeName = meta.name.replace(/[^\w.-]+/g, "_");
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
        "content-disposition": `attachment; filename="mcp-scope-${safeName}-${stamp}.jsonl"`,
      });
      res.end(recorder.messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
      return;
    }

    res.writeHead(404).end("Not found");
  });

  // Keep-alive comments stop proxies and browsers from dropping idle streams.
  const ping = setInterval(() => {
    for (const res of clients) res.write(": ping\n\n");
  }, 15000);
  ping.unref();

  const port = await listen(server, preferredPort);
  return {
    server,
    url: `http://localhost:${port}`,
    setStatus(status, exitCode) {
      meta.status = status;
      meta.exitCode = exitCode;
      send("meta", meta);
    },
  };
}

/**
 * A host usually launches several MCP servers at once, each wrapped by its own mcp-scope,
 * so the preferred port is often taken. Try the next few, then any free port.
 */
async function listen(server: Server, preferred: number): Promise<number> {
  const candidates = [
    ...Array.from({ length: 20 }, (_, i) => preferred + i),
    0,
  ];
  for (const port of candidates) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (e: Error) => {
          server.off("listening", onListening);
          reject(e);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
      return (server.address() as AddressInfo).port;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    }
  }
  throw new Error("mcp-scope: no free port found");
}
