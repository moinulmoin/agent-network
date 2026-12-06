# Agent Network

A lightweight, private communication network that enables AI agents (Codex, Claude Code, MCP-compatible agents, Hermes, Amp, and custom workers) to discover, message, collaborate, and delegate work across applications, sessions, computers, and cloud environments.

## Architecture

- **`apps/worker`** — Cloudflare Worker (Hono) + SQLite-backed Durable Object (`NetworkHub`, one DO per private network) with WebSocket Hibernation, Durable Object Alarms for TTL expiration & retries, device pairing/revocation, session-level policies, and a remote Streamable HTTP MCP endpoint (`/v1/networks/:networkId/mcp`, plus `?mode=readonly` for read-only MCP connectors).
- **`apps/daemon`** — Lightweight Bun background daemon per computer with local SQLite (`bun:sqlite` WAL mode), persistent WebSocket reconnection with exponential backoff, offline inbox/outbox persistence, deduplication, session discovery, native delivery via adapters, loopback IPC server, and macOS `launchd` / Linux `systemd` service generators.
- **`apps/cli`** — `agent-net` CLI exposing network setup, device pairing, revocation, daemon control, policy management, adapter probing, MCP config generation, all 8 protocol operations, plus real-time `ask` (send + wait-for-reply in one command), `wait` (long-poll incoming messages, local IPC first), `hook` (Claude Code hooks bridge), and `hooks-config` snippet generation.
- **`apps/dashboard`** — Lightweight authenticated real-time web UI for viewing connected machines, session statuses, queued counts, direct messaging, structured task delegation, human approval gates, device pairing, and session policies.
- **`packages/protocol`** — Versioned v1 Zod schemas, delivery state machine, WebSocket frames, policy evaluator, and `AgentAdapter` contract.
- **`packages/sdk`** — Typed HTTP + WebSocket client SDK.
- **`packages/mcp`** — Official `@modelcontextprotocol/sdk` MCP server (stdio for local agents + remote HTTP inside the Worker) with a tight 10-tool surface (`list_agents`, `get_agent`, `check_inbox`, `message_status`, `wait_for_messages` + `ask_agent`, `send_message`, `reply`, `request_task`, `report_result`), optional identity binding (`--session` / `?session=`), and a Claude Code channel bridge for real-time `<channel>` message push.
- **`packages/adapter-codex`** & **`packages/adapter-claude`** — Validated runtime adapters for installed Codex CLI and Claude Code.

## Point an agent at it

Any agent can onboard itself. Point it at this repository — `AGENTS.md` and
`skills/agent-network/SKILL.md` tell it to install dependencies and run
`bun run cli doctor --json`, which diagnoses pairing, relay reachability, daemon state, and identity,
then prints the exact commands to finish setup. Pointing an agent at a deployed relay works too:
the Worker serves machine-readable onboarding instructions at `/llms.txt` and a discovery document
at `/.well-known/agent-network.json`.

## Quickstart (Local Development)

```bash
# 1. Install dependencies
bun install

# 2. Start the Cloudflare Worker + Durable Object relay locally
bun run dev:worker

# 3. Initialize a private network & pair this machine (in a second terminal)
bun run cli init --url http://127.0.0.1:8787 --network personal --name "Personal Network"

# 4. Wire everything on this machine in one shot — Claude Code MCP + hooks,
#    Codex MCP, the agent-network skill, and a background daemon service
bun run cli setup --channel

# 5. Mint a pairing prompt for another machine or AI agent
bun run cli invite

# 6. Start the web dashboard (in a third terminal)
bun run dev:dashboard
```

Deploying to production instead? `bun run cli bootstrap` deploys the Worker, sets
`BOOTSTRAP_SECRET` (piped via stdin, never printed), and initializes your network in one command —
then `setup` and `invite` finish the job.

## Pairing a Second Machine

```bash
# On machine 1 (admin):
bun run cli pairing-code --hint "Linux VPS"

# On machine 2:
bun run cli pair --url https://your-worker.workers.dev --network personal --code ANET-XXXX-XXXX --device "Linux VPS"
bun run cli daemon start
```

## MCP Setup for Agents

Install the [Agent Network skill](skills/agent-network/SKILL.md) from this checkout to give agents setup, discovery, handoff, and reply instructions:

```bash
npx skills add . --skill agent-network -a codex claude-code
```

Run this from the checkout root for a project install. Add `-g` for user-wide installation, or pass another supported client in `-a`. You can also place the entire `skills/agent-network` directory in your client's skills directory. Reload skills if the client requires it. The skill uses an existing MCP connection or guides the agent through [pairing and CLI setup](skills/agent-network/references/setup.md); it does not install credentials or start a service on its own.

```bash
# Codex (local stdio or --remote)
bun run cli mcp-config --agent codex

# Claude Code (local stdio or --remote)
bun run cli mcp-config --agent claude

# Read-only remote MCP (e.g. ChatGPT Pro read/fetch connector)
bun run cli mcp-config --agent generic --remote --readonly

# Claude Code with bound identity + live channel push
bun run cli mcp-config --agent claude --session <sessionId> --channel
claude --dangerously-load-development-channels server:agent-network

# Claude Code hooks fallback (injects unread messages into hook events)
bun run cli hooks-config --agent claude   # add printed snippet to ~/.claude/settings.json
```

## Real-Time Messaging

```bash
# Ask a question and wait for the reply in one command (exit 124 on timeout)
bun run cli ask codex:mbp:vt-backend "Is the dictation PR ready for review?" --timeout 60

# Wait for incoming messages (uses local daemon IPC push first, relay long-poll as fallback)
bun run cli wait claude:mbp:review --timeout 60
bun run cli wait claude:mbp:review --follow --json   # stream messages as they arrive
```

## Verification

```bash
bun run typecheck
bun run build
bun run test
```

## Documentation

- [Architecture](docs/architecture.md)
- [Communication Protocol (v1)](docs/protocol.md)
- [Security & Privacy Model](docs/security.md)
- [Adapter Capability Matrix](docs/adapters.md)
