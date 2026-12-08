import { spawn, type ChildProcess } from "node:child_process";
import { lineSplitter, type Message, type Recorder } from "./recorder.js";

/** Ids of requests mcp-scope sends itself. Their responses never reach the host. */
export const REPLAY_ID_PREFIX = "mcp-scope-replay-";

export interface Proxy {
  child: ChildProcess;
  /**
   * Send a request to the server on mcp-scope's behalf (a replay). It is
   * written between host messages, recorded with `replayOf`, and its response
   * is recorded but not forwarded to the host. Returns the recorded request.
   */
  inject(request: { method: string; params?: unknown }, replayOf: number): Message;
}

export interface ProxyOptions {
  command: string;
  args: string[];
  recorder: Recorder;
  /** Defaults to this process's stdin/stdout/stderr. */
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

/**
 * Spawns the real MCP server and sits between it and the host.
 *
 * Bytes are forwarded unchanged in both directions; a copy of each stream is
 * split into lines and handed to the recorder. Nothing but the server's own
 * output is ever written to stdout, so the host can't tell the proxy is there.
 * The one exception: responses to requests mcp-scope sent itself (replays) are
 * recorded but not forwarded, since the host never asked for them.
 */
export function startProxy(opts: ProxyOptions): Proxy {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const { recorder } = opts;

  // On Windows, npx, uvx etc. are .cmd shims that only run through a shell.
  // Real executables are spawned directly so paths with spaces just work.
  const useShell = process.platform === "win32" && !/\.(exe|com)$/i.test(opts.command);
  const child = useShell
    ? spawn([opts.command, ...opts.args].map(winQuote).join(" "), {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
        shell: true,
      })
    : spawn(opts.command, opts.args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });

  // host → server. Injected requests may only be written at a line boundary,
  // never inside a host message that has arrived only partly.
  let hostAtBoundary = true;
  const queued: string[] = [];
  const flushQueued = () => {
    while (hostAtBoundary && queued.length) child.stdin!.write(queued.shift()!);
  };
  const inLines = lineSplitter((l) => recorder.line("in", l));
  stdin.on("data", (chunk: Buffer) => {
    inLines.write(chunk);
    child.stdin!.write(chunk);
    if (chunk.length) hostAtBoundary = chunk[chunk.length - 1] === 0x0a;
    flushQueued();
  });
  stdin.on("end", () => {
    inLines.end();
    child.stdin!.end();
  });
  // The server may exit while the host is still writing.
  child.stdin!.on("error", () => {});

  // server → host. Forwarded as raw bytes, one complete line at a time, so a
  // response to an injected request can be held back without touching anything
  // else. While no replay is waiting, lines pass straight through unparsed.
  const awaiting = new Set<string>();
  const marker = Buffer.from(REPLAY_ID_PREFIX);
  const forward = (line: Buffer) => {
    if (awaiting.size && line.includes(marker)) {
      try {
        const msg = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
        const id = msg.id;
        if (typeof id === "string" && awaiting.has(id) && ("result" in msg || "error" in msg)) {
          awaiting.delete(id);
          return;
        }
      } catch {
        // Not a single JSON message: forward it like any other line.
      }
    }
    stdout.write(line);
  };
  let pendingOut = Buffer.alloc(0);
  const outLines = lineSplitter((l) => recorder.line("out", l));
  child.stdout!.on("data", (chunk: Buffer) => {
    outLines.write(chunk);
    let buf = pendingOut.length ? Buffer.concat([pendingOut, chunk]) : chunk;
    let nl: number;
    while ((nl = buf.indexOf(0x0a)) !== -1) {
      forward(buf.subarray(0, nl + 1));
      buf = buf.subarray(nl + 1);
    }
    pendingOut = Buffer.from(buf);
  });
  child.stdout!.on("end", () => {
    outLines.end();
    if (pendingOut.length) stdout.write(pendingOut);
    pendingOut = Buffer.alloc(0);
  });

  // server stderr: pass through so the host's own logs still show it.
  const errLines = lineSplitter((l) => recorder.stderr(l));
  child.stderr!.on("data", (chunk: Buffer) => {
    errLines.write(chunk);
    stderr.write(chunk);
  });
  child.stderr!.on("end", () => errLines.end());

  let replays = 0;
  return {
    child,
    inject(request, replayOf) {
      const id = REPLAY_ID_PREFIX + ++replays;
      const msg = { jsonrpc: "2.0", id, method: request.method, ...(request.params !== undefined ? { params: request.params } : {}) };
      awaiting.add(id);
      const rec = recorder.inject("in", msg, replayOf);
      queued.push(JSON.stringify(msg) + "\n");
      flushQueued();
      return rec;
    },
  };
}

/** Quote an argument for cmd.exe when it contains spaces or special characters. */
function winQuote(arg: string): string {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}
