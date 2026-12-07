import { spawn, type ChildProcess } from "node:child_process";
import { lineSplitter, type Recorder } from "./recorder.js";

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
 */
export function startProxy(opts: ProxyOptions): ChildProcess {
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

  // host → server
  const inLines = lineSplitter((l) => recorder.line("in", l));
  stdin.on("data", (chunk: Buffer) => {
    inLines.write(chunk);
    child.stdin!.write(chunk);
  });
  stdin.on("end", () => {
    inLines.end();
    child.stdin!.end();
  });
  // The server may exit while the host is still writing.
  child.stdin!.on("error", () => {});

  // server → host
  const outLines = lineSplitter((l) => recorder.line("out", l));
  child.stdout!.on("data", (chunk: Buffer) => {
    outLines.write(chunk);
    stdout.write(chunk);
  });
  child.stdout!.on("end", () => outLines.end());

  // server stderr: pass through so the host's own logs still show it.
  const errLines = lineSplitter((l) => recorder.stderr(l));
  child.stderr!.on("data", (chunk: Buffer) => {
    errLines.write(chunk);
    stderr.write(chunk);
  });
  child.stderr!.on("end", () => errLines.end());

  return child;
}

/** Quote an argument for cmd.exe when it contains spaces or special characters. */
function winQuote(arg: string): string {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}
