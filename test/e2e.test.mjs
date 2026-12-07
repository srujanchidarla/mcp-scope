import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-server.mjs", import.meta.url));

/** Runs the real CLI around the fake server, the way a host would. */
function startScope() {
  const home = mkdtempSync(join(tmpdir(), "mcp-scope-test-"));
  const logFile = join(mkdtempSync(join(tmpdir(), "mcp-scope-log-")), "traffic.jsonl");
  const child = spawn(process.execPath, [CLI, "--port", "0", "--log", logFile, "--", process.execPath, FAKE], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MCP_SCOPE_HOME: home },
  });
  const responses = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    responses.push(JSON.parse(line)); // stdout must be pure JSON-RPC
    waiters.splice(0).forEach((w) => w());
  });
  let stderr = "";
  const urlReady = new Promise((resolve) => {
    child.stderr.on("data", (d) => {
      stderr += d;
      const m = stderr.match(/→ (http:\/\/localhost:\d+)/);
      if (m) resolve(m[1]);
    });
  });
  const waitFor = async (pred) => {
    while (!responses.some(pred)) await new Promise((r) => waiters.push(r));
    return responses.find(pred);
  };
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  return { child, home, logFile, send, waitFor, urlReady, stderr: () => stderr };
}

test("passes traffic through untouched and records it for the UI", { timeout: 20000 }, async (t) => {
  const scope = startScope();
  t.after(() => scope.child.kill());
  const url = await scope.urlReady;

  scope.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  const init = await scope.waitFor((m) => m.id === 1);
  assert.equal(init.result.serverInfo.name, "fake");

  scope.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  scope.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { x: 1 } } });
  scope.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "missing" } });
  const echo = await scope.waitFor((m) => m.id === 2);
  assert.equal(echo.result.content[0].text, '{"x":1}');
  await scope.waitFor((m) => m.id === 3);

  // A tool that needs input: the retry carries inputResponses and is linked to the ask.
  scope.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ask", arguments: {} } });
  const asked = await scope.waitFor((m) => m.id === 4);
  assert.equal(asked.result.resultType, "input_required");
  scope.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ask", arguments: {}, inputResponses: { form: { action: "accept", content: { name: "x" } } } } });
  await scope.waitFor((m) => m.id === 5);

  // Progress notifications are linked to the call that asked for them.
  scope.send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "slow", arguments: {}, _meta: { progressToken: "p6" } } });
  await scope.waitFor((m) => m.id === 6);

  // Server stderr still reaches the host's stderr.
  assert.match(scope.stderr(), /fake-server: ready/);

  // Session is discoverable.
  assert.equal(readdirSync(join(scope.home)).length, 1);

  const { meta, messages } = await (await fetch(url + "/api/messages")).json();
  assert.equal(meta.status, "running");
  assert.equal(meta.logFile, scope.logFile, "the UI is told where the log is");
  const kinds = messages.map((m) => `${m.dir}:${m.kind}:${m.method ?? ""}`);
  assert.ok(kinds.includes("in:request:initialize"));
  assert.ok(kinds.includes("out:response:initialize"));
  assert.ok(kinds.includes("out:notification:notifications/message"));
  assert.ok(kinds.includes("in:notification:notifications/initialized"));
  assert.ok(kinds.includes("out:error:tools/call"));
  assert.ok(kinds.includes("stderr:stderr:"));
  const askRes = messages.find((m) => m.kind === "response" && m.id === 4);
  const retry = messages.find((m) => m.kind === "request" && m.id === 5);
  assert.equal(retry.continues, askRes.seq);
  assert.equal(askRes.continuedBy, retry.seq);
  const slow = messages.find((m) => m.kind === "request" && m.id === 6);
  const prog = messages.filter((m) => m.method === "notifications/progress");
  assert.deepEqual(prog.map((m) => m.parent), [slow.seq, slow.seq]);
  assert.deepEqual(slow.progress, { progress: 2, total: 2 });

  // UI page and export are served; non-localhost Host headers are refused.
  const page = await fetch(url + "/");
  assert.match(await page.text(), /mcp<span>·<\/span>scope/);
  const exp = await (await fetch(url + "/api/export")).text();
  assert.equal(exp.trim().split("\n").length, messages.length);
  const { request } = await import("node:http");
  const status = await new Promise((resolve, reject) => {
    // Own connection, fully read: a pooled socket left open gets reset when
    // the server exits on Windows, which would surface as an uncaught error.
    request(url + "/api/messages", { headers: { host: "evil.example:80" }, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    }).on("error", reject).end();
  });
  assert.equal(status, 403);

  // Closing stdin (what a host does on shutdown) ends the server and the scope.
  const exited = new Promise((r) => scope.child.on("exit", r));
  scope.child.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(readdirSync(scope.home).length, 0, "session file removed on exit");
});

test("fails cleanly when the server command doesn't exist", { timeout: 20000 }, async () => {
  const child = spawn(process.execPath, [CLI, "--port", "0", "-q", "--", "definitely-not-a-real-command-xyz"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MCP_SCOPE_HOME: mkdtempSync(join(tmpdir(), "mcp-scope-test-")) },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const code = await new Promise((r) => child.on("exit", r));
  // On Windows a bare command runs through cmd.exe, which reports a missing
  // program as exit code 1 rather than a spawn error.
  if (process.platform === "win32") assert.notEqual(code, 0);
  else assert.equal(code, 127);
  assert.equal(out, "", "nothing but protocol ever goes to stdout");
});

test("view serves a recording: a --log file re-opened after the session ends", { timeout: 20000 }, async (t) => {
  // Record a short session through the real CLI.
  const scope = startScope();
  t.after(() => scope.child.kill());
  scope.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  scope.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {}, _meta: { progressToken: "p" } } });
  await scope.waitFor((m) => m.id === 2);
  const exited = new Promise((r) => scope.child.on("exit", r));
  scope.child.stdin.end();
  await exited;

  const viewer = spawn(process.execPath, [CLI, "view", "--port", "0", scope.logFile], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => viewer.kill());
  let err = "";
  const url = await new Promise((resolve) => viewer.stderr.on("data", (d) => {
    err += d;
    const m = err.match(/→ (http:\/\/localhost:\d+)/);
    if (m) resolve(m[1]);
  }));
  assert.match(err, /\d+ messages from traffic\.jsonl/);
  const { meta, messages } = await (await fetch(url + "/api/messages")).json();
  assert.equal(meta.status, "recorded");
  assert.equal(meta.name, "traffic");
  const call = messages.find((m) => m.kind === "request" && m.id === 2);
  assert.deepEqual(messages.filter((m) => m.method === "notifications/progress").map((m) => m.parent), [call.seq, call.seq]);
  assert.ok(messages.some((m) => m.kind === "response" && m.method === "initialize"));
});

test("view fails cleanly on a missing or empty file", { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-scope-view-"));
  const run = (file) => new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, "view", "--port", "0", file], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("exit", (code) => resolve({ code, err }));
  });
  const missing = await run(join(dir, "nope.jsonl"));
  assert.equal(missing.code, 2);
  assert.match(missing.err, /can't read/);
  const empty = join(dir, "empty.jsonl");
  writeFileSync(empty, "\n");
  const none = await run(empty);
  assert.equal(none.code, 2);
  assert.match(none.err, /no recorded messages/);
});
