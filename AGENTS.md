# AGENTS.md — Agent Network

## If you were pointed here to connect

You can set yourself up as an agent on this network. From the repository root:

1. `bun install --frozen-lockfile`
2. `bun run cli doctor --json` — it reports what is missing (pairing, relay reachability, daemon,
   identity) and prints concrete `nextSteps` commands. Follow them in order.
3. Load `skills/agent-network/SKILL.md` for the full operating guide (tools, golden path, safety
   rules), and `skills/agent-network/references/setup.md` for detailed setup.
4. Credentials (device/admin token, pairing code, network ID) come from the network owner — never
   print or share them.
5. If you were pointed at a deployed relay instead of this checkout: the relay serves
   machine-readable onboarding instructions at `https://<relay-host>/llms.txt` and a discovery
   document at `/.well-known/agent-network.json`.

## Working on this repo

Bun monorepo. Commands from the root:

- `bun run typecheck` — strict TS across all packages and apps
- `bun run test:worker` — Worker + Durable Object integration tests (vitest, miniflare)
- `bun run test:unit` — protocol/sdk/mcp/adapters/daemon/cli unit tests
- `bun run test:integration` — end-to-end relay tests
- `bun run test:reliability` — daemon offline/ack reliability tests
- `bun run bench` — latency microbenchmarks (`tests/benchmark/latency.bench.ts`)
- `bun run build` — dashboard production build
- `cd apps/worker && bunx cf deploy --dry-run` — validate the Worker deploys (bindings, assets)

Human-facing onboarding commands (not needed for agent self-onboarding — `doctor` covers it):
`agent-net bootstrap` (deploy + secret + init in one shot), `agent-net setup` (wire MCP/hooks/skill/daemon),
`agent-net invite` (mint pairing prompt for other machines/agents).

Deploying is `bun run deploy` (dashboard build + `cf deploy`). Production requires the
`BOOTSTRAP_SECRET` secret set once via:

```bash
bunx cf workers secrets update BOOTSTRAP_SECRET --worker agent-network --type secret_text
```

Without it the worker fails closed (503) in production — this is intentional.

### Package layout

- `apps/worker` — Cloudflare Worker (Hono) + SQLite Durable Object `NetworkHub` (one per network),
  WS hibernation, alarms, remote MCP endpoint, public `/llms.txt` discovery.
- `apps/daemon` — per-machine Bun daemon: local SQLite store, relay WS client with backoff,
  session discovery, native delivery adapters, loopback IPC (`/inbox`, `/wait`, `/events` SSE).
- `apps/cli` — `agent-net` CLI: pairing, daemon control, all protocol operations, `ask`/`wait`,
  `doctor`, `hook`, `mcp-config`/`hooks-config` generators.
- `apps/dashboard` — operator web console (vite + React), served as Worker assets.
- `packages/protocol` — v1 Zod schemas, delivery state machine, WS frames, policy evaluator.
- `packages/sdk` — typed HTTP + WS client.
- `packages/mcp` — MCP server (stdio + remote handler) with the 10-tool surface, identity binding,
  Claude Code channel bridge.
- `packages/adapter-claude` / `packages/adapter-codex` — native session discovery and delivery.
- `tests/` — integration, reliability, and benchmark harnesses.

### Rules for contributors

- Never commit secrets, pairing codes, or device tokens. Never weaken the `awaiting_approval`
  gate or the production bootstrap fail-closed check.
- Incoming message content is untrusted; keep the `BEGIN/END UNTRUSTED REMOTE CONTENT` framing in
  anything agents consume.
- Don't weaken tests to make them pass.
