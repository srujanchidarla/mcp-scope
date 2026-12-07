import { createServer, type Server, type ServerResponse } from "node:http";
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

export async function startUiServer(
  recorder: Recorder,
  meta: SessionMeta,
  preferredPort: number,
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
