import { test } from "node:test";
import assert from "node:assert/strict";
import { Recorder, lineSplitter, loadRecording } from "../dist/recorder.js";
import { guessName, parseArgs } from "../dist/args.js";
import { replayParams, replayRefusal } from "../dist/server.js";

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

test("links an input_required result to the retry that answers it", () => {
  const r = new Recorder();
  const call = (id, extra = {}) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ask", arguments: {}, ...extra } });
  r.line("in", call(1));
  r.line("out", JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
    resultType: "input_required", inputRequests: { form: { method: "elicitation/create", params: {} } } } }));
  // An unrelated call in between must not be linked.
  r.line("in", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo" } }));
  r.line("in", call(3, { inputResponses: { form: { action: "decline" } } }));
  r.line("out", JSON.stringify({ jsonrpc: "2.0", id: 3, result: { content: [], resultType: "complete" } }));

  const [, asked, echo, retry] = r.messages;
  assert.equal(retry.continues, asked.seq);
  assert.equal(asked.continuedBy, retry.seq);
  assert.equal(echo.continues, undefined);
  assert.equal(asked.kind, "response", "input_required is a normal response, not an error");
});

test("input_required linking respects tool name, requestState and asked keys", () => {
  const r = new Recorder();
  const call = (id, name, extra = {}) => r.line("in", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, ...extra } }));
  const ask = (id, extra = {}) => r.line("out", JSON.stringify({ jsonrpc: "2.0", id, result: {
    resultType: "input_required", inputRequests: { roots: { method: "roots/list" } }, ...extra } }));
  call(1, "a"); ask(1, { requestState: "s1" });
  call(2, "a"); ask(2, { requestState: "s2" });
  call(3, "b"); ask(3);
  // Wrong tool name, wrong key: no link.
  call(4, "b", { inputResponses: { form: {} } });
  // Matches by requestState even though a newer candidate exists.
  call(5, "a", { inputResponses: { roots: { roots: [] } }, requestState: "s1" });
  call(6, "b", { inputResponses: { roots: { roots: [] } } });
  const req = (id) => r.messages.find((m) => m.kind === "request" && m.id === id);
  const res = (id) => r.messages.find((m) => m.kind === "response" && m.id === id);
  assert.equal(req(4).continues, undefined);
  assert.equal(req(5).continues, res(1).seq);
  assert.equal(req(6).continues, res(3).seq);
  assert.equal(res(2).continuedBy, undefined);
});

test("links progress notifications to the request that asked for them", () => {
  const r = new Recorder();
  const call = (id, token) => r.line("in", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "slow", _meta: token === undefined ? undefined : { progressToken: token } } }));
  const progress = (token, n, dir = "out") => r.line(dir, JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress",
    params: { progressToken: token, progress: n, total: 2, message: "step " + n } }));
  call(1, "t1");
  call(2, 7);
  progress("t1", 1);
  progress(7, 1);
  progress("t1", 2);
  progress("unknown", 1);
  progress("t1", 1, "in"); // same token, wrong direction
  r.line("out", JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  progress("t1", 3); // after the response: no longer linked

  const req1 = r.messages.find((m) => m.kind === "request" && m.id === 1);
  const req2 = r.messages.find((m) => m.kind === "request" && m.id === 2);
  const notes = r.messages.filter((m) => m.kind === "notification");
  assert.deepEqual(notes.map((n) => n.parent), [req1.seq, req2.seq, req1.seq, undefined, undefined, undefined]);
  assert.equal(req1.children, 2);
  assert.deepEqual(req1.progress, { progress: 2, total: 2, message: "step 2" });
  assert.deepEqual(req2.progress, { progress: 1, total: 2, message: "step 1" });
});

test("links subscription notifications to their subscriptions/listen request", () => {
  const r = new Recorder();
  r.line("in", JSON.stringify({ jsonrpc: "2.0", id: "listen:0", method: "subscriptions/listen", params: {} }));
  const note = (sub) => r.line("out", JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/list_changed",
    params: { _meta: { "io.modelcontextprotocol/subscriptionId": sub } } }));
  note("listen:0");
  note("listen:9");
  const [listen, a, b] = r.messages;
  assert.equal(a.parent, listen.seq);
  assert.equal(b.parent, undefined);
  assert.equal(listen.children, 1);
  assert.equal(listen.progress, undefined);
});

test("loadRecording replays a file with its timestamps and re-derives every link", () => {
  // A v0.1-style recording: no continues / parent / progress fields, out of date seqs.
  const rows = [
    { seq: 40, ts: 1000, dir: "in", kind: "request", payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", _meta: { progressToken: "p" } } } },
    { seq: 41, ts: 1500, dir: "out", kind: "notification", payload: { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1, total: 1 } } },
    { seq: 42, ts: 2250, dir: "out", kind: "response", payload: { jsonrpc: "2.0", id: 1, result: { resultType: "input_required", inputRequests: { roots: { method: "roots/list" } } } } },
    { seq: 43, ts: 3000, dir: "in", kind: "request", payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", inputResponses: { roots: { roots: [] } } } } },
    { seq: 44, ts: 3100, dir: "stderr", kind: "stderr", payload: "log line" },
    { seq: 45, ts: 3200, dir: "out", kind: "invalid", payload: "Starting server..." },
  ];
  const text = rows.map((r) => JSON.stringify(r)).join("\n") + "\n\nnot json\n" + JSON.stringify({ hello: 1 }) + "\n";
  const { recorder, skipped } = loadRecording(text);
  const [req, prog, asked, retry, err, invalid] = recorder.messages;
  assert.equal(skipped, 2);
  assert.equal(recorder.messages.length, 6);
  assert.deepEqual(recorder.messages.map((m) => m.ts), [1000, 1500, 2250, 3000, 3100, 3200], "original times kept");
  assert.equal(asked.latencyMs, 1250, "latency from recorded times, not replay time");
  assert.equal(prog.parent, req.seq);
  assert.equal(retry.continues, asked.seq);
  assert.equal(err.kind, "stderr");
  assert.equal(invalid.kind, "invalid");
});

test("loadRecording keeps replays linked to their original across renumbering", () => {
  const rows = [
    { seq: 10, ts: 1, dir: "in", kind: "request", payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "e" } } },
    { seq: 11, ts: 2, dir: "out", kind: "response", payload: { jsonrpc: "2.0", id: 1, result: {} } },
    { seq: 12, ts: 3, dir: "in", kind: "request", replayOf: 10, payload: { jsonrpc: "2.0", id: "mcp-scope-replay-1", method: "tools/call", params: { name: "e" } } },
  ];
  const { recorder } = loadRecording(rows.map((r) => JSON.stringify(r)).join("\n"));
  const [orig, , replay] = recorder.messages;
  assert.equal(replay.replayOf, orig.seq);
  assert.equal(orig.seq, 1, "renumbered from 1");
});

test("replayParams swaps arguments and drops the progress token", () => {
  const original = { kind: "request", dir: "in", method: "tools/call", payload: { params: { name: "e", arguments: { a: 1 }, _meta: { progressToken: 5 } } } };
  assert.deepEqual(replayParams(original, { a: 2 }), { name: "e", arguments: { a: 2 } });
  assert.deepEqual(original.payload.params.arguments, { a: 1 }, "original untouched");
  const kept = { ...original, payload: { params: { name: "e", _meta: { progressToken: 1, "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } } };
  assert.deepEqual(replayParams(kept, undefined), { name: "e", _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
  assert.equal(replayRefusal({ kind: "request", dir: "in", method: "initialize" }), "initialize can't be replayed");
  assert.equal(replayRefusal({ kind: "response", dir: "out", method: "tools/call" }), "only requests from the host can be replayed");
  assert.equal(replayRefusal(original), null);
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
  assert.deepEqual(parseArgs(["view", "-p", "0", "--open", "rec.jsonl"]),
    { view: "rec.jsonl", port: 0, name: undefined, open: true, quiet: false });
});
