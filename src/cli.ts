#!/usr/bin/env node
import { createWriteStream, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { basename, resolve } from "node:path";
import { guessName, parseArgs, quote, HELP, type ViewOptions } from "./args.js";
import { startProxy } from "./proxy.js";
import { Recorder, loadRecording, type Message } from "./recorder.js";
import { startUiServer, type ReplayFn } from "./server.js";
import { listSessions, registerSession } from "./sessions.js";

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return pkg.version;
}

function openBrowser(url: string) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {}
}

function printSessions() {
  const sessions = listSessions();
  if (!sessions.length) {
    console.log("No mcp-scope sessions running.");
    return;
  }
  const w = Math.max(...sessions.map((s) => s.name.length), 4);
  for (const s of sessions) {
    const age = Math.round((Date.now() - s.startedAt) / 60000);
    console.log(`${s.name.padEnd(w)}  ${s.url}  pid ${s.pid}  ${age}m  ${s.command}`);
  }
}

/** `mcp-scope view <file>`: serve a recording until Ctrl+C. */
async function view(opts: ViewOptions) {
  const file = resolve(opts.view);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    process.stderr.write(`mcp-scope: can't read ${opts.view}: ${(e as Error).message}\n`);
    process.exit(2);
  }
  const { recorder, skipped } = loadRecording(text);
  const n = recorder.messages.length;
  if (!n) {
    process.stderr.write(`mcp-scope: ${opts.view} has no recorded messages (is it an mcp-scope export or --log file?)\n`);
    process.exit(2);
  }
  const ui = await startUiServer(recorder, {
    name: opts.name ?? basename(file).replace(/\.jsonl?$/i, ""),
    command: file,
    startedAt: recorder.messages[0].ts,
    status: "recorded",
  }, opts.port);
  if (!opts.quiet) {
    const note = skipped ? ` (${skipped} line${skipped === 1 ? "" : "s"} skipped)` : "";
    process.stderr.write(`mcp-scope: ${n} message${n === 1 ? "" : "s"} from ${basename(file)}${note} → ${ui.url}\n`);
    process.stderr.write("mcp-scope: press Ctrl+C to stop.\n");
  }
  if (opts.open) openBrowser(ui.url);
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === "help") { process.stderr.write(HELP); process.exit(0); }
  if (parsed === "version") { console.log(version()); return; }
  if (parsed === "ls") { printSessions(); return; }

  if ("view" in parsed) { await view(parsed); return; }

  const opts = parsed;
  const commandLine = [opts.command, ...opts.args].map(quote).join(" ");
  const name = opts.name ?? guessName(opts.command, opts.args);
  const startedAt = Date.now();

  const recorder = new Recorder();
  if (opts.log) {
    const log = createWriteStream(opts.log, { flags: "a" });
    log.on("error", (e) => process.stderr.write(`mcp-scope: can't write log: ${e.message}\n`));
    recorder.on("message", (m: Message) => log.write(JSON.stringify(m) + "\n"));
  }

  // Start the server first so no early traffic (initialize) is missed by the
  // UI, but don't let a UI failure stop the host from talking to its server.
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  // The proxy starts after the UI server, so the replay hook is filled in then.
  const replay: { fn?: ReplayFn } = {};
  try {
    ui = await startUiServer(
      recorder,
      { name, command: commandLine, startedAt, status: "running", ...(opts.log ? { logFile: resolve(opts.log) } : {}) },
      opts.port,
      {
        replay: (request, replayOf) => {
          if (!replay.fn) throw new Error("the server hasn't started yet");
          return replay.fn(request, replayOf);
        },
      },
    );
    ui.server.unref();
  } catch (e) {
    process.stderr.write(`mcp-scope: UI disabled: ${(e as Error).message}\n`);
  }

  const proxy = startProxy({ command: opts.command, args: opts.args, recorder });
  const child = proxy.child;
  replay.fn = proxy.inject;

  const unregister = ui
    ? registerSession({ pid: process.pid, name, command: commandLine, url: ui.url, startedAt })
    : () => {};

  if (ui && !opts.quiet) process.stderr.write(`mcp-scope: ${name} → ${ui.url}\n`);
  if (ui && opts.open) openBrowser(ui.url);

  child.on("error", (e) => {
    process.stderr.write(`mcp-scope: couldn't start "${opts.command}": ${e.message}\n`);
    unregister();
    process.exit(127);
  });

  child.on("exit", (code, signal) => {
    ui?.setStatus("exited", code);
    unregister();
    // Let the last stdout bytes drain before we go.
    process.stdout.write("", () => process.exit(code ?? (signal ? 1 : 0)));
  });

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }
  process.on("exit", unregister);
}

main().catch((e) => {
  process.stderr.write(`mcp-scope: ${e?.stack ?? e}\n`);
  process.exit(1);
});
