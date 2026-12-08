# mcp-scope

**See every message between your AI host and an MCP server, live in your browser.**

![mcp-scope: a tool call's progress fills in live, a bad argument comes back as a tool error, and the Tools view shows calls, errors and latency per tool](https://raw.githubusercontent.com/srujanchidarla/mcp-scope/main/docs/demo.gif)

When an agent's tool call goes wrong, you usually can't see what was actually sent. Was the tool called at all? With what arguments? Did the server error, or return `isError`? Did it time out? `mcp-scope` sits between the host (Claude Code, Cursor, VS Code, Claude Desktop, Windsurf…) and any stdio MCP server, passes every byte through unchanged, and shows the traffic as a live timeline.

- **Works with every host and every server.** You put it in front of the server command; nothing else changes.
- **Request/response pairing** with latency, including server-to-host requests (sampling, elicitation).
- **Multi round-trip requests** (protocol 2026-07-28). A result with `resultType: "input_required"` is marked *needs input*, and the retry that carries `inputResponses` is linked to it, so an elicitation or roots exchange reads as one conversation instead of two unrelated calls.
- **Notifications grouped with their request.** Progress notifications are linked to the call whose `progressToken` they carry, so a waiting call shows live progress (`waiting… 3/5`) and its detail lists each step. Notifications on a `subscriptions/listen` stream are linked to that subscription.
- **Tools view.** One row per tool with calls, errors, average and max latency, plus its description, input schema and every call (click one to jump to it in the timeline). Tools that were called but never listed by `tools/list` are flagged. Press `t` to switch views, or open `?view=tools`.
- **Readable payloads.** `_meta` objects (client and server info, capabilities, icons) start folded to one line; click to expand. Copy always gives the full JSON.
- **Errors stand out.** JSON-RPC errors, tool results with `isError: true`, and non-JSON output on stdout (a common cause of "server disconnected") are highlighted.
- **Protocol at a glance.** The negotiated protocol version is shown in the header, and the `--log` file path when one is set.
- **Server stderr** in the same timeline, and still passed through to your host's logs.
- **Filter, deep-link, export.** Filter by method, tool name or payload text; copy a `#123` link to a message; export the session as JSONL to attach to a bug report.
- **Replay a request.** Select a host request in a live session and click **replay…** to send it to the server again, optionally with edited arguments. The new response appears next to the original, marked *same* or *different*. Fix a server, then replay the call that failed to confirm the fix. Replays never reach your host.
- **Open recordings.** `mcp-scope view bug.jsonl` shows an export or `--log` file in the same timeline and Tools view, so whoever receives a bug report sees exactly what you saw. You can also drop a file on any open mcp-scope page, or use **Open .jsonl**.
- **Zero dependencies.** Only Node built-ins, so `npx` starts it instantly. The UI binds to `127.0.0.1` and rejects non-localhost `Host` headers.

## Quick start

Put `npx -y @srujanchidarla/mcp-scope --` in front of the server command (the package is scoped because npm reserves names close to an existing `mcpscope`; the command it installs is still `mcp-scope`), then open the URL it prints (or run `npx @srujanchidarla/mcp-scope ls`):

```bash
npx -y @srujanchidarla/mcp-scope -- npx -y @modelcontextprotocol/server-everything
# mcp-scope: server-everything → http://localhost:7337
```

Hosts start MCP servers in the background, so you won't see that line. Run this to find the UI:

```bash
npx @srujanchidarla/mcp-scope ls
# server-everything  http://localhost:7337  pid 4120  3m  npx -y @modelcontextprotocol/server-everything
# github             http://localhost:7338  pid 4121  3m  npx -y @modelcontextprotocol/server-github
```

Each wrapped server gets its own port, starting at 7337.

## Add it to your host

In each example, the server you already had is `npx -y @modelcontextprotocol/server-everything`. Swap in your own.

### Claude Code

```bash
claude mcp add everything -- npx -y @srujanchidarla/mcp-scope -- npx -y @modelcontextprotocol/server-everything
```

### Cursor: `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global)

```json
{
  "mcpServers": {
    "everything": {
      "command": "npx",
      "args": ["-y", "@srujanchidarla/mcp-scope", "--", "npx", "-y", "@modelcontextprotocol/server-everything"]
    }
  }
}
```

### VS Code: `.vscode/mcp.json`

```json
{
  "servers": {
    "everything": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@srujanchidarla/mcp-scope", "--", "npx", "-y", "@modelcontextprotocol/server-everything"]
    }
  }
}
```

### Claude Desktop: `claude_desktop_config.json`

```json
{
  "mcpServers": {
    "everything": {
      "command": "npx",
      "args": ["-y", "@srujanchidarla/mcp-scope", "--", "npx", "-y", "@modelcontextprotocol/server-everything"]
    }
  }
}
```

### Windsurf, Gemini CLI, and other hosts that use `mcpServers`

The same `command` / `args` shape as Cursor above.

### Codex CLI: `~/.codex/config.toml`

```toml
[mcp_servers.everything]
command = "npx"
args = ["-y", "@srujanchidarla/mcp-scope", "--", "npx", "-y", "@modelcontextprotocol/server-everything"]
```

**Already have `env` or `cwd` set for the server?** Keep them as they are. `mcp-scope` passes its environment and working directory to the wrapped server unchanged.

## Replaying a request

In a live session, select a request your host sent (a `tools/call`, `resources/read`, `prompts/get`…) and click **replay…**. For `tools/call` and `prompts/get` you can edit the arguments first. **Send to server** sends a real request, so a tool with side effects runs again.

- The replay goes to the same server process, between the host's messages, with its own id (`mcp-scope-replay-N`). Its response is recorded but **not forwarded to the host**, and `_meta.progressToken` is dropped, so the host never sees anything it didn't ask for.
- The replay's detail shows the original response, marked *same* or *different* (ignoring `_meta`), and the original lists all its replays.
- Session setup (`initialize`, `server/discover`, `subscriptions/listen`, `ping`) can't be replayed, and recordings can't be replayed at all.
- Replay is only accepted from the mcp-scope page itself (its `Origin`, with a JSON body), so other sites open in your browser can't trigger it.

## Viewing a recording

Export a session from the UI (**Export .jsonl**), or record one with `--log`, then open it later, on any machine:

```bash
npx @srujanchidarla/mcp-scope view mcp-scope-server-everything-2026-12-07.jsonl
# mcp-scope: 54 messages from mcp-scope-server-everything-2026-12-07.jsonl → http://localhost:7337
```

`view` rebuilds every link from the recorded messages (pairing, latency from the original timestamps, input-required retries, progress), so files from older versions get the newer views too. Dropping a file on an open page uses the links saved in the file.

## Options

```
mcp-scope [options] -- <command> [args...]
mcp-scope ls
mcp-scope view [-p <n>] [-n <name>] [--open] <file.jsonl>

  -p, --port <n>     preferred UI port (default 7337; the next free one is used if taken)
  -n, --name <name>  label shown in the UI and in `ls` (default: guessed from the command)
  -l, --log <file>   also append every message to a JSONL file (open it later with `view`)
      --open         open the UI in your browser on start
  -q, --quiet        don't print the UI URL to stderr
```

The `--` is optional when the server command doesn't start with a dash.

In the UI: <kbd>/</kbd> focuses the filter, <kbd>↑</kbd>/<kbd>↓</kbd> (or <kbd>j</kbd>/<kbd>k</kbd>) move through messages, and **jump** in the detail pane goes to the paired request or response.

## How it works

```
 AI host ──stdin──▶ mcp-scope ──stdin──▶ MCP server
         ◀─stdout──           ◀─stdout──
                       │ copy of each line
                       ▼
             recorder ──SSE──▶ browser UI (127.0.0.1)
```

The host starts `mcp-scope` as if it were the server. `mcp-scope` starts the real server and forwards bytes in both directions without changing them. A copy of each newline-delimited JSON-RPC message is classified (request, response, error, notification), paired by `id` and direction, and streamed to the UI. A retry with `inputResponses` is linked to the `input_required` result it answers by method, tool name, `requestState` and the names of the requests it answers; the links appear as `continues` / `continuedBy` in `/api/messages` and in exports. Only the server's own output is ever written to stdout. `mcp-scope`'s messages go to stderr, so the host never sees anything extra on the protocol channel.

Running sessions are registered in `~/.mcp-scope/sessions/` (override with `MCP_SCOPE_HOME`) so that `ls` can find them. The last 5,000 messages are kept in memory; use `--log` to keep everything.

## Privacy

Traffic often contains file contents, API responses and tokens. `mcp-scope` never sends anything anywhere. The UI is served only on `127.0.0.1`, and requests whose `Host` header isn't `localhost` are refused (to block DNS-rebinding attacks). Be careful who you share exported `.jsonl` files with.

## Limits

- stdio servers only. Streamable HTTP / SSE servers are on the roadmap.
- One UI per wrapped server; a combined dashboard is on the roadmap.

## Roadmap

- [ ] Streamable HTTP transport (as a reverse proxy)
- [ ] One dashboard for all running sessions
- [x] Replay a recorded request against the server
- [x] Open an exported `.jsonl` in the UI offline
- [x] Tools tab: schemas from `tools/list`, call counts and error rates per tool

## How it works, in depth

[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) explains the whole design: how messages flow through the proxy, how the recorder pairs and links them (including 2026-07-28 round trips and progress), how replay stays invisible to the host, the security model, the tests, and how the project was built and released.

## Development

```bash
npm install
npm test          # builds, then runs unit + end-to-end tests
node dist/cli.js -- node test/fixtures/fake-server.mjs
```

## License

MIT
