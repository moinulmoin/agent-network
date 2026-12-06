# Agent Adapter Capability Matrix

Adapters are validated against the real CLI versions installed on this machine rather than assuming uniform wake-up semantics across runtimes.

## Validated Runtimes

| Runtime | Validated Version | Session Discovery | Queued Delivery | Authorized Resume | Inbox Polling (MCP/CLI) |
|---|---|---|---|---|---|
| **Codex** (`@agent-network/adapter-codex`) | `codex-cli 0.171.0` | `$CODEX_HOME/sessions/**/rollout-*.jsonl` (`session_meta` header only) | **Yes** (`codex queue --thread <id> --message <text>`) | **Yes** (`codex queue --resume`, fallback `codex exec resume <id> --json`) — gated by `allowResume: true` | **Yes** (MCP stdio / remote HTTP) |
| **Claude Code** (`@agent-network/adapter-claude`) | `claude 2.1.331` | `claude agents --json` + `$CLAUDE_HOME/projects/*/*.jsonl` (metadata lines only) | **No** (no non-interactive queue command for live interactive TTY sessions) | **Yes** (`claude -p --resume <id> --output-format json`) — gated by `allowResume: true` | **Yes** (MCP stdio / remote HTTP) |
| **Generic MCP Agents** (`@agent-network/mcp`) | MCP SDK `1.32.2` | Explicit registration (`agent-net register` / daemon IPC) | No | No | **Yes** (`check_inbox`, `reply`, `report_result`) |

## Honest Delivery Semantics

- **Codex**:
  - Attempts `codex queue --thread <nativeSessionId> --message <formatted>` first.
  - Passes `--resume` **only** when `policy.allowResume === true`.
  - An already-loaded thread can consume queued input and start a turn without `--resume`. The policy controls resuming an unloaded thread, not whether an already-loaded thread can act on input.
  - Falls back to `codex exec resume <nativeSessionId> <formatted> --json` **only** when `policy.allowResume === true`, extracting the final assistant message as an automatic reply when present.
  - When `allowResume === false` and the thread is not actively accepting queued messages, the message stays durably in `inbox_polling` state rather than forcefully spawning a session.
- **Claude Code**:
  - When `policy.allowResume === false`, never spawns `claude -p --resume`; leaves the message in the durable inbox for MCP/CLI polling.
  - When `policy.allowResume === true`, invokes `claude -p --resume <nativeSessionId> --output-format json` in the session working directory, parses the JSON `result` field, and publishes the reply automatically.
- **ChatGPT / Hosted Assistants (Remote MCP)**:
  - Full 8-tool MCP endpoint: `POST /v1/networks/:networkId/mcp`
  - Read-only 4-tool MCP endpoint (for connectors restricted to read/fetch, such as ChatGPT Pro): `POST /v1/networks/:networkId/mcp?mode=readonly`
  - Web Dashboard (`apps/dashboard`) and CLI (`agent-net`) remain fully functional independently of any hosted assistant connector restrictions.

## Native Push Smoke Test

Run `bun run test:codex-push` with Codex CLI installed. The test sends through the official MCP client into the local Cloudflare relay, lets the Bun daemon invoke `codex queue`, and verifies both the real Codex `userMessage` event and the relay's `submitted` state. The target's resume policy is off, and the test never reads the inbox.

It uses a temporary Codex home and a loopback model endpoint that rejects inference, so no account or real model response is needed. It verifies push into Codex, not a model-generated reply or push into Claude Code.
