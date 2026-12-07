// A minimal stdio MCP server for tests: answers initialize, tools/list and
// tools/call, logs to stderr, and sends one notification.
import { createInterface } from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
process.stderr.write("fake-server: ready\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notification from host
  switch (msg.method) {
    case "initialize":
      send({ jsonrpc: "2.0", id: msg.id, result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake", version: "1.0.0" },
      } });
      send({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hello" } });
      break;
    case "tools/list":
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } });
      break;
    case "tools/call":
      if (msg.params.name === "slow") {
        const token = msg.params._meta?.progressToken;
        for (let i = 1; i <= 2; i++) {
          send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: i, total: 2 } });
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done" }] } });
      } else if (msg.params.name === "ask") {
        // Protocol 2026-07-28 multi round-trip: ask for input, finish on the retry.
        send({ jsonrpc: "2.0", id: msg.id, result: msg.params.inputResponses
          ? { content: [{ type: "text", text: "thanks" }], resultType: "complete" }
          : { resultType: "input_required", inputRequests: { form: { method: "elicitation/create", params: { message: "name?" } } } } });
      } else if (msg.params.name === "echo") {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(msg.params.arguments) }] } });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown tool" } });
      }
      break;
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
