# Changelog

## 0.4.0 — 2026-12-08

Replay a request against the live server.

### Added
- **Replay a request.** In a live session, a host request can be sent to the server again from the detail pane, optionally with edited arguments. The response is recorded, shown next to the original response (marked *same* or *different*), and never forwarded to the host. A new `POST /api/replay` endpoint only accepts requests from the mcp-scope page itself. Replays are recorded with `replayOf` and survive `mcp-scope view`.

### Changed
- Server output is forwarded to the host one complete line at a time (still byte for byte), so replay responses can be held back.

## 0.3.1 — 2026-12-08

- Published to npm as **`@srujanchidarla/mcp-scope`**: npm doesn't allow the unscoped name because it is too close to an existing `mcpscope` package. The installed command is still `mcp-scope`. README and `--help` use the new name.

## 0.3.0 — 2026-12-08

View recordings, and the first release on npm.

### Added
- **`mcp-scope view <file.jsonl>`** opens an export or `--log` file in the UI. Every link is rebuilt from the recorded messages, with latency from the original timestamps, so recordings from 0.1 also get input-required, progress and Tools-view links.
- **Open .jsonl** button and drag and drop on any open page. Back-links that a `--log` file can't contain (a request's response, retries, progress) are rebuilt from the forward links it does contain.
- A **recorded** status pill for recordings.

## 0.2.0 — 2026-12-07

Support for MCP protocol 2026-07-28, and a Tools view.

### Added
- **Multi round-trip requests (2026-07-28).** A result with `resultType: "input_required"` is marked *needs input*, and the retry that carries `inputResponses` is linked to it, so an elicitation or roots exchange reads as one conversation. The links appear as `continues` / `continuedBy` in `/api/messages` and exports.
- **Notifications grouped with their request.** Progress notifications are linked to the call whose `progressToken` they carry. A waiting call shows live progress (`waiting… 3/5`), and its detail lists each step with timings. Notifications on a `subscriptions/listen` stream are linked to that subscription. New fields: `parent`, `children` and `progress`.
- **Tools view** (tab, `t`, or `?view=tools`): calls, errors, and average and max latency per tool, with its description, schemas, annotations and every call. Tools that were called but never listed are flagged.
- **Protocol version badge** in the header, and the `--log` file path when one is set (`logFile` in the session meta).

### Changed
- `_meta` objects (client and server info, capabilities, icons) start folded to one line in the detail pane. Copy still gives the full JSON.
- Claude Code's throwaway `server/discover` probe is labelled "probe".
- CI uses `actions/checkout@v7` and `actions/setup-node@v7` (Node 24 runtime).

## 0.1.0 — 2026-12-07

First release: a stdio proxy that records every JSON-RPC message between an MCP host and server and shows it as a live timeline in the browser, with request/response pairing, error highlighting, server stderr, filtering, deep links, JSONL export and `mcp-scope ls`.
