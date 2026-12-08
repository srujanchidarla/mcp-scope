# mcp-scope: what it is, how it works, and why it's built this way

This guide covers the whole project: what problem it solves, how to use it, how every part works inside, why each design decision was made, and how it was built and released. Read it once from top to bottom. After that, the [FAQ](#14-faq-questions-people-will-ask-you) at the end has short answers to the questions people usually ask.

---

## Contents

1. [The 30-second explanation](#1-the-30-second-explanation)
2. [Background: MCP in five minutes](#2-background-mcp-in-five-minutes)
3. [The problem](#3-the-problem)
4. [The idea: a transparent proxy](#4-the-idea-a-transparent-proxy)
5. [Using it](#5-using-it)
6. [Architecture: the files and what each one does](#6-architecture-the-files-and-what-each-one-does)
7. [How a message flows through the system](#7-how-a-message-flows-through-the-system)
8. [The recorder: classifying and linking messages](#8-the-recorder-classifying-and-linking-messages)
9. [Replay: the trickiest feature](#9-replay-the-trickiest-feature)
10. [Security and privacy](#10-security-and-privacy)
11. [Testing](#11-testing)
12. [How we built it: the story, version by version](#12-how-we-built-it-the-story-version-by-version)
13. [Releasing and publishing](#13-releasing-and-publishing)
14. [FAQ: questions people will ask you](#14-faq-questions-people-will-ask-you)
15. [Limits and what's next](#15-limits-and-whats-next)
16. [Glossary](#16-glossary)

---

## 1. The 30-second explanation

> **mcp-scope lets you see every message between an AI app and an MCP server, live in your browser.**
>
> When an agent like Claude Code calls a tool and something goes wrong, you usually can't see what was actually sent or what came back. mcp-scope sits in the middle, passes every message through unchanged, and shows the conversation as a timeline. You can see which tool was called, with which arguments, what the server answered, how long it took, and which calls failed. You can also save a session to a file, open it later, and re-send a failing call to check a fix.

The one-line install:

```bash
npx -y @srujanchidarla/mcp-scope -- npx -y @modelcontextprotocol/server-everything
```

You put `npx -y @srujanchidarla/mcp-scope --` in front of the command that starts any MCP server, and that's the whole setup.

**Facts worth remembering:**

- Written in TypeScript: about 1,800 lines of code including the UI, plus about 500 lines of tests.
- **Zero runtime dependencies.** It uses only what comes with Node.js.
- Works with **every host** (Claude Code, Cursor, VS Code, Claude Desktop, Windsurf, Codex CLI…) and **every stdio MCP server**.
- Supports both the 2025-06-18 protocol and the newer **2026-07-28** protocol.
- Published on npm as `@srujanchidarla/mcp-scope`, MIT licensed, tested on Linux, macOS and Windows with Node 20, 22 and 24.

---

## 2. Background: MCP in five minutes

You need this background to explain why the tool exists.

### What MCP is

**MCP (Model Context Protocol)** is a standard way for AI applications to use external tools and data. Before MCP, every AI app had its own plugin system. With MCP, a developer writes one **server** (for example "GitHub", "Postgres" or "my company's API"), and any MCP-capable app can use it.

There are two sides:

| Role | What it is | Examples |
|---|---|---|
| **Host** (also called client) | The AI application. It decides when to call tools. | Claude Code, Cursor, VS Code, Claude Desktop |
| **Server** | A program that offers tools, resources and prompts. | `server-github`, `server-filesystem`, your own server |

### How they talk: stdio and JSON-RPC

Most MCP servers use the **stdio transport**: the host **starts the server as a child process** and talks to it through the process's standard input and output.

- The host writes messages to the server's **stdin**.
- The server writes messages to its **stdout**.
- Each message is **one line of JSON** (newline-delimited).
- The server's **stderr** is free for logs; it isn't part of the protocol.

The messages follow **JSON-RPC 2.0**. There are four kinds, and mcp-scope classifies every message into one of them:

| Kind | How to recognize it | Example |
|---|---|---|
| **Request** | has `method` and `id` | `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get-sum","arguments":{"a":2,"b":40}}}` |
| **Response** | has `id` and `result` | `{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"The sum of 2 and 40 is 42."}]}}` |
| **Error** | has `id` and `error` | `{"jsonrpc":"2.0","id":4,"error":{"code":-32602,"message":"Unknown tool"}}` |
| **Notification** | has `method` but **no** `id`; nobody replies | `{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":4,"progress":3,"total":5}}` |

A response is matched to its request by the `id`. That is the key fact behind mcp-scope's pairing.

### Two kinds of "failure"

MCP has **two different ways** for a tool call to fail, and people mix them up:

1. **JSON-RPC error**: the response has an `error` field. The call itself was invalid: unknown tool, malformed request, server crash.
2. **Tool error**: the response has a normal `result`, but with `"isError": true`. The tool ran and reported a failure, such as invalid input or an API that failed.

mcp-scope shows both in red but labels them differently ("JSON-RPC error" and "tool returned isError"), because they mean different things when you're debugging.

### Protocol versions you'll hear about

- **2025-06-18**: the session starts with an `initialize` request, then the client sends `notifications/initialized`.
- **2026-07-28** (newer): more "stateless". Key changes that mattered for mcp-scope:
  - The session starts with **`server/discover`** instead of `initialize`.
  - **Every request carries `_meta`** with the protocol version, client info and client capabilities.
  - **Multi round-trip requests:** a server that needs something from the client (fill in a form, list workspace folders) no longer sends its own request. It answers the call with `resultType: "input_required"` and a list of `inputRequests`, and the client **sends the same call again** with `inputResponses`. Each round has a **different id**.
  - Server notifications such as "the resource list changed" flow over a long-lived **`subscriptions/listen`** request.

Claude Code (version 2.1.x) uses 2026-07-28. We found that out by testing with mcp-scope itself (see [section 12](#12-how-we-built-it-the-story-version-by-version)).

---

## 3. The problem

When an agent's tool call goes wrong, these questions are hard to answer:

- Was the tool called at all?
- With which arguments? (The model sometimes sends a string where a number belongs.)
- Did the server fail with a JSON-RPC error, or return `isError`?
- Was it slow? Did it time out?
- Did progress notifications arrive?
- Why does the host say **"server disconnected"**?

### Why the usual approaches don't work well

| Approach | Problem |
|---|---|
| Read the host's logs | Every host logs differently, often not the raw messages, sometimes nothing. |
| Add `console.log` to the server | Only works for servers you wrote. And on stdio, **`console.log` writes to stdout, which is the protocol channel**: a stray print breaks the protocol and causes "server disconnected". This is one of the most common MCP bugs. |
| Use the official MCP Inspector | It's excellent, but it **replaces the host**: you call tools by hand. It doesn't show what *your real agent* sent in *your real session*. |
| Wireshark or packet capture | stdio isn't network traffic; there are no packets to capture. |

**The gap mcp-scope fills:** watching the **real** conversation between the **real host** and the **real server**, without changing either.

---

## 4. The idea: a transparent proxy

mcp-scope is a **man in the middle that you put there yourself**. The host thinks mcp-scope is the server. mcp-scope starts the real server and passes bytes in both directions, keeping a copy of everything.

```
 AI host ──stdin──▶ mcp-scope ──stdin──▶ MCP server
         ◀─stdout──           ◀─stdout──
                       │ copy of each line
                       ▼
             recorder ──SSE──▶ browser UI (127.0.0.1)
```

Why this design works:

- **Works with everything.** The host only sees a command that speaks stdio, and the server only sees a parent process writing to its stdin. Neither needs to know mcp-scope exists, so it works with any host and any server in any language.
- **The setup is one change:** in the host's MCP config, put mcp-scope in front of the server command.
- **It can't break the protocol**, as long as it never writes anything extra to stdout. This is the project's most important rule (see [section 10](#10-security-and-privacy)).

### Why a browser UI?

- Hosts start MCP servers **in the background**, so there's no terminal to print to.
- A browser gives a rich, interactive view (filtering, clicking, folding) with nothing to install.
- The UI is a single HTML file that the proxy serves on `localhost`.

---

## 5. Using it

### Setup

In the host's MCP config, change:

```json
"command": "npx",
"args": ["-y", "@modelcontextprotocol/server-everything"]
```

to:

```json
"command": "npx",
"args": ["-y", "@srujanchidarla/mcp-scope", "--", "npx", "-y", "@modelcontextprotocol/server-everything"]
```

Everything after `--` is the original server command, unchanged. The README has ready-made configs for Claude Code, Cursor, VS Code, Claude Desktop, Windsurf and Codex CLI.

### Finding the UI

The host starts the server in the background, so you never see the URL. Run:

```bash
npx @srujanchidarla/mcp-scope ls
# server-everything  http://localhost:7337  pid 4120  3m  npx -y @modelcontextprotocol/server-everything
```

and open the URL.

### Command-line options

```
mcp-scope [options] -- <command> [args...]   wrap a server
mcp-scope ls                                 list running sessions
mcp-scope view [options] <file.jsonl>        open a recording

-p, --port <n>     preferred UI port (default 7337; next free one if taken)
-n, --name <name>  label shown in the UI
-l, --log <file>   also append every message to a JSONL file
    --open         open the browser on start
-q, --quiet        don't print the URL
```

### A tour of the UI

**Header:** server name, the command, the **protocol version** badge (e.g. `2026-07-28`), the log file path if you used `--log`, and the status (`running`, `exited`, `recorded`).

**Timeline tab** (left pane): one row per message.
- Time, direction (`H → S` host to server, `S → H` server to host, `stderr`), method and tool name.
- The right column shows the latency, `tool error`, `error`, `waiting…`, `needs input`, `progress 3/5`, and so on.
- A call that's still running shows a **live progress bar**: `waiting… 3/5`.

**Detail pane** (right): click a row to see:
- the **request and its response together**, whichever of the two you clicked;
- **Progress (n)**: every progress notification with timings;
- for 2026-07-28 round trips, **what was asked**, the retry and the final answer;
- **`_meta` folded** to one line (`{… 5 keys}`), click to expand;
- **copy** and **jump** buttons.

**Tools tab** (press `t`, or open `?view=tools`): one row per tool with **calls, errors, average and max latency**. Select a tool to see its description, schema and every call. Tools that were called but never listed by `tools/list` are flagged, which is usually a bug.

**Bar:** filter box (press `/`), toggles for notifications and stderr, **follow** (auto-scroll), **Clear**, **Export .jsonl**, **Open .jsonl**.

**Keyboard:** `↑`/`↓` or `j`/`k` to move between rows, `/` to filter, `t` to switch tabs, `Esc` to leave the filter.

### Recordings

- **Export .jsonl** downloads the session. Or start with `--log file.jsonl` to record everything as it happens.
- `mcp-scope view file.jsonl` opens a recording later, on any machine.
- You can also **drop a file** on any open mcp-scope page, or click **Open .jsonl**.

This makes recordings good **bug-report attachments**: whoever receives one sees exactly what you saw.

### Replay

In a live session, select a request the host sent and click **replay…**:
1. Edit the arguments if you like (for `tools/call` and `prompts/get`).
2. **Send to server.**
3. The new response appears **next to the original**, marked *same* or *different*.

The intended workflow: **find the failing call, fix your server, replay the call, and confirm it now works.** The host never sees replays.

---

## 6. Architecture: the files and what each one does

```
src/
  cli.ts        entry point: parses arguments, wires everything together
  args.ts       command-line parsing, --help text, name guessing
  proxy.ts      starts the real server, forwards bytes, injects replays
  recorder.ts   classifies messages, pairs and links them, keeps history
  server.ts     local HTTP server: UI page, live event stream, API
  sessions.ts   registers running sessions so `ls` can find them
  ui.ts         loads ui.html
  ui.html       the whole browser UI: HTML, CSS and JavaScript in one file
test/
  recorder.test.mjs      unit tests
  e2e.test.mjs           end-to-end tests through the real CLI
  fixtures/fake-server.mjs   a tiny MCP server used by the tests
```

### `cli.ts`: the conductor

The CLI has three modes:
- **wrap** (default): start the UI server, start the proxy, register the session, print the URL to **stderr**, and exit when the server exits (with the same exit code).
- **`ls`**: list running sessions.
- **`view`**: load a recording and serve it.

Details worth knowing:
- The **UI server starts before the proxy**, so the very first message (`initialize`) isn't missed.
- If the UI can't start (for example, no free port), **the proxy still runs**. A UI problem must never break the host's connection to its server.
- It forwards `SIGINT`/`SIGTERM`/`SIGHUP` to the server, and exits with the server's exit code.
- If the server command doesn't exist, it exits with code **127**, the standard shell code for "command not found".

### `args.ts`: parsing

- Hand-written argument parsing, to keep zero dependencies.
- `--` is optional: the first argument that isn't an option starts the server command.
- **`guessName`** turns `npx -y @modelcontextprotocol/server-github` into `server-github` for the UI label. It skips launchers like `npx`, `uvx`, `node` and `python`.

### `proxy.ts`: the pipe

This is the most sensitive file, because it sits on the protocol channel.

- It **spawns the real server** with the same environment and working directory.
- On Windows, `npx` and `uvx` are `.cmd` scripts that need a shell, so it uses one there, with careful quoting.
- **Host to server:** bytes are forwarded unchanged; a copy goes to the recorder line by line.
- **Server to host:** forwarded **one complete line at a time, byte for byte, never decoded and re-encoded**. A copy goes to the recorder. Forwarding whole lines is what allows replay responses to be held back.
- **Server stderr:** passed through to the host's stderr (so the host's own logs still show it) and recorded.
- **`inject()`** sends replays (see [section 9](#9-replay-the-trickiest-feature)).

### `recorder.ts`: the brain

It turns raw lines into structured `Message` objects and links related messages. See [section 8](#8-the-recorder-classifying-and-linking-messages). It keeps the **last 5,000 messages** in memory (a ring buffer), so a long session can't use unlimited memory; `--log` keeps everything on disk.

### `server.ts`: the local web server

| Route | What it does |
|---|---|
| `GET /` | the UI page |
| `GET /events` | **Server-Sent Events** stream: sends the meta and all existing messages first, then each new message and update live |
| `GET /api/messages` | everything as JSON |
| `GET /api/export` | everything as a `.jsonl` download |
| `POST /api/replay` | replay a request (live sessions only, with strict checks) |

- **Port selection:** tries 7337, then the next 20 ports, then any free port. Hosts start several servers at once, each with its own mcp-scope, so the first port is often taken.
- **Security checks** on every request: see [section 10](#10-security-and-privacy).
- A keep-alive ping every 15 seconds stops browsers and proxies from closing an idle stream.

### `sessions.ts`: discovery

Each running mcp-scope writes `~/.mcp-scope/sessions/<pid>.json` (name, URL, command, start time) and deletes it on exit. `ls` reads them, and **cleans up files left by processes that died** (it checks whether each process still exists). Writing these files is never allowed to fail the proxy. You can override the folder with `MCP_SCOPE_HOME`, which the tests use.

### `ui.html`: the whole front end in one file

- No framework and no build step: plain HTML, CSS and JavaScript, about 900 lines.
- Copied next to the compiled code at build time, and served as-is.
- **All payload text is HTML-escaped before display**, so a malicious server can't inject script into your browser through the UI.

---

## 7. How a message flows through the system

Here's the journey of one tool call, `get-sum(2, 40)`:

1. **Claude Code** writes `{"id":4,"method":"tools/call",…}\n` to what it thinks is the server's stdin. It's actually mcp-scope's stdin.
2. **proxy.ts** receives the chunk, writes it to the real server's stdin immediately and unchanged, and feeds a copy to a **line splitter**.
3. The line splitter waits until a full line has arrived. Chunks can split anywhere, even inside a multi-byte character such as `é`, so it uses a streaming UTF-8 decoder. It then calls `recorder.line("in", text)`.
4. **recorder.ts** parses the JSON, sees `method` plus `id`, and records a **request**. It remembers it as "open" under the key `in:4`, and notes its `progressToken` if there is one.
5. The recorder emits a `message` event. **server.ts** sends it to every open browser over SSE, and `--log` (if set) appends it to the file.
6. The **browser** adds a row: `tools/call · get-sum  waiting…`.
7. The **server** writes progress notifications, then `{"id":4,"result":…}\n`.
8. **proxy.ts** forwards each complete line to Claude Code, byte for byte, and gives copies to the recorder.
9. The **recorder** links each progress notification to request 4 (by `progressToken`), then sees the response: `id` 4 coming **out**, so it looks for an open request `in:4`. It finds it, records the response with `pair` and `latencyMs`, and **updates** the request with `pair` pointing back.
10. The browser receives the response and the request update, and the row shows `5.01 s`.

**Pairing rule:** a response travels **the opposite way** from its request. That matters because both sides can send requests. The server can ask the host for things (sampling, elicitation), and host and server can use the **same id** at the same time. So the recorder keys open requests by **direction + id**, never id alone.

---

## 8. The recorder: classifying and linking messages

The recorder is what turns a stream of lines into a readable conversation. Each link type exists because of something we saw in real traffic.

### Classification

Every line becomes one of: `request`, `response`, `error`, `notification`, `invalid` (not JSON, or not JSON-RPC), or `stderr`.

**`invalid` is important.** A server that prints `Starting server...` to stdout breaks the protocol, and mcp-scope shows that line in red as "not JSON-RPC". That's the cause of many "server disconnected" errors.

Older protocol versions allowed **batches** (an array of messages); they're recorded one element at a time.

### Link 1: request ↔ response (`pair`, `latencyMs`)

Matched by direction + id, as described above. Latency is the response time minus the request time.

### Link 2: input-required round trips (`continues`, `continuedBy`)

In 2026-07-28, an elicitation looks like **two unrelated calls** with different ids:

```
→ id 13  tools/call trigger-elicitation-request
← id 13  result: { resultType: "input_required", inputRequests: { form: {...} } }
→ id 14  tools/call trigger-elicitation-request + inputResponses: { form: { action: "decline" } }
← id 14  result: { content: [...] }
```

The recorder links request 14 to response 13. **Matching rules**, since the ids differ:
- the same direction and method, and the same tool name;
- if the server sent a `requestState`, the retry must carry the same one (this is the strongest signal and wins);
- the retry may only answer things that were actually asked (its `inputResponses` names must be among the `inputRequests` names);
- among several candidates, the most recent wins.

**Why it matters:** without this, the first response looks like a plain success, and nobody can tell what the server was asking for.

### Link 3: notifications → their request (`parent`, `children`, `progress`)

- **Progress:** a `notifications/progress` carries the `progressToken` the request had in `_meta`. It's linked to that request **until the request is answered**; after that, progress must stop, so a late notification isn't linked. The request keeps its latest progress (`3/5`), which drives the live bar.
- **Subscriptions:** in 2026-07-28, notifications carry `_meta["io.modelcontextprotocol/subscriptionId"]`, which equals the id of the open `subscriptions/listen` request, so they're linked to it.

### Link 4: replays (`replayOf`)

A request mcp-scope sent itself points to the original request it repeats.

### Ring buffer

Only the last 5,000 messages are kept. When old ones are dropped, the recorder also cleans up its lookup tables (open requests, progress tokens, pending round trips) so nothing leaks.

### Replaying recordings (`loadRecording`)

`mcp-scope view` **doesn't trust the links stored in a file**. It feeds each message back through the recorder with its **original timestamp**, so:
- latencies come out correct, because they're computed from the original times, not the replay time;
- **files from older versions get the newer links.** A recording made with v0.1, which had no round-trip or progress links, shows them in v0.3 and later;
- seq numbers are renumbered, and `replayOf` is translated to the new numbers.

### The `--log` file catch

`--log` writes each message **when it's first recorded**. At that moment a request doesn't yet have its response, so the log's copy of the request has no `pair`. The browser's **Open .jsonl** loader therefore **rebuilds the back-links** from the forward links every file has (`pair` on responses, `continues` on retries, `parent` on notifications). We found this bug by testing in a real browser; it's described in [section 12](#12-how-we-built-it-the-story-version-by-version).

---

## 9. Replay: the trickiest feature

Replay sends a real request to the server **through the same pipe the host uses**, without the host noticing anything. Three problems had to be solved.

### Problem 1: the host must never see the replay's response

If the server's answer to a replay reached the host, the host would get a response to a request it never sent, which could confuse or crash it.

**Solution:**
- Replays use a **reserved id**: `mcp-scope-replay-1`, `-2`, …
- Server output is forwarded **one complete line at a time**. While a replay is outstanding, a line containing the reserved id prefix is parsed; if it's the response to an outstanding replay, it's **recorded but not forwarded**.
- When no replay is outstanding, lines aren't parsed at all, so the normal path has essentially no overhead and forwards exactly the same bytes.

### Problem 2: never interrupt the host mid-message

The host's messages arrive in chunks. If a chunk ends halfway through a message and mcp-scope wrote a replay at that moment, the two would mix into one corrupted line.

**Solution:** the proxy tracks whether the host's stream is at a **line boundary** (whether the last chunk ended with `\n`). Replays are **queued** and written only at a boundary. The tests check exactly this: half a host message, then a replay, then the other half, and both arrive intact.

### Problem 3: side effects reaching the host

If the original request had a `progressToken`, the server would send progress notifications for the replay to the host, for a call the host never made.

**Solution:** the replay drops `_meta.progressToken`. Other `_meta` fields are kept, because 2026-07-28 servers need the protocol version in every request.

### What can't be replayed, and why

- **Session setup:** `initialize`, `server/discover`, `subscriptions/listen` and `ping`. Repeating these would confuse the server's session.
- **Recordings and exited servers:** there's no live server to send to.
- **Responses and server-sent requests:** only requests the host sent can be replayed.

### Why the UI asks for confirmation

A replayed `tools/call` really runs the tool again. If the tool sends an email or deletes a file, that happens again. The editor says so before you click **Send to server**.

---

## 10. Security and privacy

MCP traffic often contains **file contents, API responses and tokens**, so mcp-scope treats it as sensitive.

| Rule | Why |
|---|---|
| **Nothing but the server's own output goes to stdout** | stdout is the protocol channel; one extra byte would break the host's connection. All of mcp-scope's own messages go to stderr. |
| **Nothing is sent anywhere** | No telemetry, no cloud. Everything stays on your machine. |
| **The UI listens on `127.0.0.1` only** | Other machines on your network can't reach it. |
| **The `Host` header must be `localhost`** | Blocks **DNS rebinding**, an attack where a malicious website makes its own domain resolve to `127.0.0.1` so it can read your local services. |
| **Replay requires the page's own `Origin` and a JSON body** | A malicious website open in your browser could otherwise `POST` to `localhost` (its Host header would still say localhost). Browsers always send `Origin`, so a foreign site fails the check. And a cross-site `application/json` POST requires a CORS preflight that this server never approves. Both protections are in place. |
| **Payloads are escaped before display** | A server returning `<script>` can't run code in your browser. |
| **Request body limit (1 MB) on the API** | Prevents memory abuse. |

**Tell people:** exported `.jsonl` files contain the full traffic, so share them as carefully as you'd share logs.

---

## 11. Testing

**19 automated tests**, run on every pull request on **3 operating systems × 3 Node versions = 9 jobs** (GitHub Actions).

### Unit tests (`test/recorder.test.mjs`)

These test the recorder's logic directly:
- classification, pairing, and the same id used in both directions;
- input-required linking, including the tricky rules (`requestState`, tool name, asked names, a call in between);
- progress linking (by direction, unknown tokens, progress after the response) and subscription linking;
- loading recordings (timestamps kept, latency computed from them, v0.1 files get links, bad lines counted);
- replay helpers (`replayParams`, `replayRefusal`);
- the line splitter with chunks split mid-line and **mid-character**;
- name guessing and argument parsing.

### End-to-end tests (`test/e2e.test.mjs`)

These run the **real CLI** around a **fake MCP server** (`test/fixtures/fake-server.mjs`, about 40 lines), exactly the way a host would:
- traffic passes through unchanged, **stdout stays pure JSON-RPC**, stderr is passed through, the session file is created and then removed on exit, and a non-localhost `Host` header gets 403;
- a missing command exits with 127 and writes **nothing** to stdout;
- `--log`, then `view` of the log file, gives correct links; `view` refuses replay with 409; missing or empty files fail cleanly;
- **replay:** the security checks (403, 415, 400s); a replay sent while the host is **halfway through a message**; the host's message arrives intact; and **no replay response reaches the host**.

The fake server has an `echo` tool, an `ask` tool (input required), and a `slow` tool (sends progress), so each feature can be tested without the network.

### Manual checks in a real browser

For UI changes, we also drove **headless Chrome** through its DevTools protocol against a live `server-everything` session: we clicked rows, took screenshots and checked for JavaScript errors. That's how we found the `--log` back-link bug, which the automated tests didn't cover. The demo GIF was recorded the same way.

### Windows

Windows needed special care, and the second commit in the history is "Fix end-to-end tests on Windows":
- `npx` is a `.cmd` file that needs a shell;
- a missing command gives exit code 1 instead of 127;
- reused HTTP connections can be reset when the server exits.

---

## 12. How we built it: the story, version by version

This is the part to tell when people ask "how did you build it?" Most features came from **using the tool on itself**: we put mcp-scope in front of a real server in a real Claude Code session and looked at what it showed.

### v0.1.0: the core

The proxy, recorder, live timeline, pairing, error highlighting, stderr, filtering, deep links, export and `ls`. It was tested on Linux, macOS and Windows.

### Testing on real traffic, and what we found

We set up a test folder with `.mcp.json` pointing Claude Code at `server-everything` through mcp-scope, and ran prompts that exercise every MCP feature (errors, progress, logging, resources, sampling, elicitation, roots, parallel calls). Things we learned:

1. **Claude Code uses protocol 2026-07-28.** It starts with `server/discover` instead of `initialize`, and sends a throwaway "probe" discover first.
2. **Elicitation and roots showed up as two unrelated calls.** That's the new multi round-trip flow, and the first reply looked like a plain success.
3. **Payloads were mostly `_meta`:** client info, capabilities, and the server's base64 icons buried the useful parts.
4. **Every call carries a `progressToken`**, but the progress notifications appeared as loose rows, disconnected from their call.
5. **mcp-scope saw things the agent couldn't.** The annotations Claude Code dropped, which notifications were never sent, the fact that 5 "parallel" calls really were sent within the same millisecond, and the fact that the elicitation was declined automatically 20 ms after the server asked.

### v0.2.0: understanding 2026-07-28

- Input-required round trips are linked (`continues`/`continuedBy`).
- Progress and subscription notifications are grouped under their request, with a live progress bar.
- `_meta` is folded in the detail view.
- New **Tools view**: per-tool calls, errors and latency.
- Protocol badge, log path, and the discover probe labelled "probe".
- CI actions updated (the old ones ran on a deprecated Node version).

### v0.3.0: recordings

- `mcp-scope view` rebuilds all links from the recorded messages, so old files benefit from new features.
- Open .jsonl and drag and drop.
- **Bug found while testing in Chrome:** a `--log` file opened in the browser showed every call as "waiting". The log is written as messages arrive, so a request is saved before its response exists. The fix rebuilds back-links when loading.
- The **demo GIF** was recorded automatically from a live session in headless Chrome.

### v0.3.1: the npm name

- `npm publish` failed twice. First, **npm requires two-factor authentication** to publish. Second, the name `mcp-scope` was **rejected as too similar to an existing package, `mcpscope`**. npm blocks names that differ only by punctuation, to prevent typo-squatting.
- The fix: publish under the user's **scope**, **`@srujanchidarla/mcp-scope`**. The command people type is still `mcp-scope`, because the `bin` name is unchanged. We added `publishConfig.access: public`, because scoped packages are private by default.
- The publish then succeeded, but the package took a few minutes to become visible publicly. That's normal for new packages.

### v0.4.0: replay

Re-send a request with edited arguments and compare the result with the original. The hard parts are explained in [section 9](#9-replay-the-trickiest-feature).

### Launch

- Added to the **awesome-mcp-devtools** list (pull request #533).
- GitHub repo description, topics and website set, so it shows up in topic searches.
- We deliberately **didn't post in the official MCP discussions**: they're for working on the protocol itself, and an announcement there would look like self-promotion.

---

## 13. Releasing and publishing

### The workflow used for every change

1. Create a **branch** (`feat/...`, `release/...`, `ci/...`); never commit directly to `main`.
2. Commit with a clear message explaining **why**, not just what.
3. Open a **pull request** with a summary and how it was tested.
4. **CI** runs `npm test` on 9 OS × Node combinations; merge only when all 9 are green.
5. For a release: bump the version in `package.json`, move the CHANGELOG's "Unreleased" section to the new version, merge, **tag** (`v0.4.0`), and create a **GitHub release** with the changelog section.
6. `npm publish` (you, because it needs your login and two-factor authentication).

### Package details

- `files` in `package.json` limits the package to `dist/`, the README, the LICENSE and the CHANGELOG, about 25 kB. Tests, sources and the GIF aren't included.
- **`prepublishOnly` runs the full test suite**, so a broken build can't be published.
- The README links the GIF by **absolute URL** (`raw.githubusercontent.com/…`), so it shows on the npm page even though the GIF isn't in the package.
- **Versioning:** new features bump the middle number (0.**3**.0 → 0.**4**.0); fixes and renames bump the last (0.3.**0** → 0.3.**1**). npm never lets you republish an existing version number.

### Your local setup

- `/opt/homebrew/bin/mcp-scope` points to this repo's `dist/` (an `npm link`-style install), so `npm run build` updates your global command.
- `~/Projects/mcp-scope-test/.mcp.json` uses the **published** package, like a real user would.

---

## 14. FAQ: questions people will ask you

**What does it do, in one sentence?**
It shows every message between an AI app and an MCP server, live in your browser, so you can see exactly what your agent sent and what came back.

**How is it different from the MCP Inspector?**
The Inspector **replaces** the host: you connect to a server and call tools by hand. mcp-scope **observes** your real host's real session: what Claude Code or Cursor actually did. They complement each other: the Inspector for exploring a server, mcp-scope for debugging a real agent session.

**Does it change my messages?**
No. Bytes are forwarded unchanged in both directions. The only exception is responses to replays you start yourself, which are held back from the host because it never asked for them.

**Does it slow things down?**
Not noticeably. Messages are forwarded as soon as each line is complete, and MCP messages are single lines, so the host couldn't process them any sooner anyway. Recording happens on a copy.

**Is my data sent anywhere?**
No. Everything stays on your machine. The UI only listens on `127.0.0.1`.

**Which hosts and servers does it work with?**
Every host that can start a stdio MCP server, and every stdio server in any language. It only sees bytes.

**What about remote (HTTP) servers?**
Not yet; that's the main item on the roadmap. Today it supports stdio, which is how most local servers run.

**Why does it have zero dependencies?**
So `npx` starts it instantly, there's nothing to keep updated, and there's no supply-chain risk. Everything it needs (HTTP server, process spawning, JSON) comes with Node.js.

**Why is the package called `@srujanchidarla/mcp-scope` and not `mcp-scope`?**
npm rejected `mcp-scope` as too similar to an existing package, `mcpscope`; it blocks names that differ only by punctuation, to prevent typo-squatting. The command you run is still `mcp-scope`.

**Is replay safe?**
It sends a **real** request, so a tool with side effects runs again; the UI warns about that. Otherwise it's isolated: the host never sees replays, it only works on live sessions, it can't repeat session setup, and only the mcp-scope page itself can trigger it, not other websites.

**What's the hardest part you solved?**
Two things. **Replay**: injecting requests into a live pipe without the host noticing, without corrupting a half-written message, and holding back exactly the right responses. **The 2026-07-28 protocol**: a server asking for input shows up as two unrelated calls with different ids, so they're matched by tool name, `requestState` and what was asked.

**How do you know it works?**
19 automated tests, including end-to-end tests through the real CLI, run on Linux, macOS and Windows with three Node versions on every change. Plus manual checks in a real browser against a real server and real Claude Code sessions.

**Can I use it in production?**
It's a development and debugging tool. You can leave it in front of a server you're working on, but it isn't meant as a permanent production component.

---

## 15. Limits and what's next

**Limits today:**
- **stdio servers only.** Streamable HTTP (remote servers) isn't supported yet.
- **One UI per server.** If you wrap three servers, you get three URLs (`ls` lists them).
- **5,000 messages in memory.** Use `--log` for longer sessions.
- **Replay doesn't complete round trips automatically.** Replaying a call that needs input returns the "input required" reply; it doesn't answer the form.

**Roadmap:**
- [x] Tools tab
- [x] Open an exported `.jsonl`
- [x] Replay a request
- [ ] **Streamable HTTP transport** (as a reverse proxy): the biggest remaining gap, as remote servers become common
- [ ] One dashboard for all running sessions

---

## 16. Glossary

| Term | Meaning |
|---|---|
| **MCP** | Model Context Protocol: the standard for AI apps to use tools and data. |
| **Host / client** | The AI application (Claude Code, Cursor…). |
| **Server** | A program offering tools, resources and prompts. |
| **stdio transport** | The host starts the server as a child process and talks through stdin and stdout, one JSON message per line. |
| **JSON-RPC** | The message format: requests, responses, errors and notifications. |
| **`id`** | Matches a response to its request. |
| **`isError`** | A tool result that reports failure (different from a JSON-RPC error). |
| **`_meta`** | Protocol bookkeeping attached to messages (versions, capabilities, progress tokens). |
| **`progressToken`** | Set by the caller on a request; the server's progress notifications carry it. |
| **Elicitation** | A server asking the user to fill in a form. |
| **Roots** | The workspace folders the client shares with a server. |
| **Sampling** | A server asking the client's AI model for a completion (deprecated in 2026-07-28). |
| **`input_required`** | A 2026-07-28 result asking the client to send the call again with answers. |
| **Proxy** | A program in the middle that forwards traffic, here a transparent one. |
| **SSE (Server-Sent Events)** | A simple browser API for a server to push events; used for the live timeline. |
| **DNS rebinding** | An attack that makes a website's domain point to your localhost; blocked by the Host check. |
| **CSRF** | A malicious site making your browser send requests to another site; blocked for replay by the Origin and JSON checks. |
| **Ring buffer** | Keeps the last N items and drops the oldest. |
| **Scoped package** | An npm package named `@owner/name`. |
| **CI** | Continuous integration: tests that run automatically on every change. |
