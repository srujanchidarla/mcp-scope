import { test } from "node:test";
import assert from "node:assert/strict";
import { Recorder, lineSplitter } from "../dist/recorder.js";
import { guessName, parseArgs } from "../dist/args.js";

test("classifies requests, responses, errors and notifications, and pairs them", () => {
  const r = new Recorder();
  r.line("in", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo" } }));
  r.line("in", JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  r.line("out", JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  r.line("in", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "nope" }));
  r.line("out", JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "x" } }));

  const [req, note, res, req2, err] = r.messages;
  assert.equal(req.kind, "request");
  assert.equal(note.kind, "notification");
  assert.equal(res.kind, "response");
  assert.equal(res.method, "tools/call", "response inherits the request's method");
  assert.equal(res.pair, req.seq);
  assert.equal(req.pair, res.seq);
  assert.ok(res.latencyMs >= 0);
  assert.equal(err.kind, "error");
  assert.equal(err.pair, req2.seq);
});

test("server-to-host requests (sampling, elicitation) pair with host responses", () => {
  const r = new Recorder();
  r.line("out", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sampling/createMessage" }));
  // Same id travelling the other way is a different request.
  r.line("in", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  r.line("in", JSON.stringify({ jsonrpc: "2.0", id: 1, result: { role: "assistant" } }));
  r.line("out", JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
  const [sampling, list, samplingRes, listRes] = r.messages;
  assert.equal(samplingRes.pair, sampling.seq);
  assert.equal(samplingRes.method, "sampling/createMessage");
  assert.equal(listRes.pair, list.seq);
  assert.equal(listRes.method, "tools/list");
});

test("records batches element by element and flags non-JSON lines", () => {
  const r = new Recorder();
  r.line("in", JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "a" },
    { jsonrpc: "2.0", method: "b" },
  ]));
  r.line("out", "Starting server on stdio...");
  r.line("out", "   ");
  assert.deepEqual(r.messages.map((m) => m.kind), ["request", "notification", "invalid"]);
});

test("drops the oldest messages past the limit", () => {
  const r = new Recorder({ limit: 3 });
  for (let i = 0; i < 5; i++) r.line("in", JSON.stringify({ jsonrpc: "2.0", method: "n" + i }));
  assert.deepEqual(r.messages.map((m) => m.method), ["n2", "n3", "n4"]);
});

test("lineSplitter handles chunks split mid-line and mid-character", () => {
  const lines = [];
  const s = lineSplitter((l) => lines.push(l));
  const bytes = Buffer.from('{"a":"héllo"}\n{"b":2}\n{"c"');
  s.write(bytes.subarray(0, 8)); // splits the two-byte "é"
  s.write(bytes.subarray(8));
  s.write(Buffer.from(":3}"));
  s.end();
  assert.deepEqual(lines, ['{"a":"héllo"}', '{"b":2}', '{"c":3}']);
});

test("guessName picks the package or script name", () => {
  assert.equal(guessName("npx", ["-y", "@modelcontextprotocol/server-github"]), "server-github");
  assert.equal(guessName("npx", ["-y", "some-server@1.2.3", "--flag"]), "some-server");
  assert.equal(guessName("uvx", ["mcp-server-git", "--repository", "."]), "mcp-server-git");
  assert.equal(guessName("node", ["build/index.js"]), "index");
  assert.equal(guessName("python", ["-m", "my_server"]), "my_server");
  assert.equal(guessName("/usr/local/bin/my-mcp", []), "my-mcp");
});

test("parseArgs separates mcp-scope options from the wrapped command", () => {
  const o = parseArgs(["-p", "9000", "--name", "gh", "--", "npx", "-y", "srv", "--port", "1"]);
  assert.equal(o.port, 9000);
  assert.equal(o.name, "gh");
  assert.equal(o.command, "npx");
  assert.deepEqual(o.args, ["-y", "srv", "--port", "1"]);
  // "--" is optional when the command doesn't start with a dash.
  const o2 = parseArgs(["node", "server.js"]);
  assert.equal(o2.command, "node");
  assert.equal(parseArgs([]), "help");
  assert.equal(parseArgs(["ls"]), "ls");
});
