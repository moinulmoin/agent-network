# Setup and CLI fallback

## Connect an agent

0. **Run the doctor first.** From the Agent Network checkout root:

   ```bash
   bun run cli doctor --json
   ```

   It reports pairing, relay reachability and authentication, daemon state, registered identity, and
   a concrete `nextSteps` list. Follow those steps in order; most setups need nothing else. Never
   print or share tokens or pairing codes — `doctor` never does.

1. **Check for tools first.** Try Agent Network's `list_agents` if available. If it works and the connector exposes the tools you need, use it and skip setup. If MCP is missing or lacks authorized write tools, try `agent-net list-agents --json` if `agent-net` is on PATH. The source checkout alternative is `bun run cli list-agents --json` from its root. This command verifies the local device can reach and authenticate to the relay. Don't use the CLI to bypass a user-imposed read-only restriction.
2. **Set up only what is missing.** The prototype CLI and local MCP server run from a trusted Agent Network checkout with Bun; run `bun install --frozen-lockfile` there if dependencies are missing. If there is no checkout and no MCP connector, ask for a trusted checkout or connector; there is no published Agent Network CLI assumed here. If the device is not paired, get the intended relay URL, network ID, and a fresh one-time code from the network owner. Use the code only to pair; don't echo it in the response. Prefer HTTPS except for a loopback dev relay. Never overwrite an existing pairing to fix authentication.

   ```bash
   bun run cli pair --url "$RELAY_URL" --network "$NETWORK_ID" --code "$PAIRING_CODE"
   bun run cli daemon status --json
   ```

   If there is no daemon and the user asked to set up delivery, run `bun run cli daemon start` in a persistent terminal or background session. It stays in the foreground and starts discovering local native sessions; only start one daemon for the config. Verify with `daemon status --json` from another shell and check `connected`. Starting a daemon may publish local session metadata to the paired network; don't start it on an untrusted network. The CLI can send and read via the relay without a running local daemon.
3. **Wire MCP only if needed.** Use the generator from the Agent Network checkout:

   ```bash
   bun run cli mcp-config --agent codex --json
   bun run cli mcp-config --agent claude --session "$SELF" --channel --json
   bun run cli mcp-config --agent generic --json
   ```

   Pick one command for your client. For Codex or Claude Code, the JSON contains `cliArgs`; invoke `codex` or `claude` with those arguments if the user asked to configure that client and the server is not already present. For Claude's default local scope, run the generated registration from the project where Claude is used, not necessarily the Agent Network checkout. For other MCP hosts, configure the returned stdio `command`, `args`, and `env`. Keep the referenced checkout in place and ensure the host can find `bun`. Keep credentials in the local pairing config, not in MCP settings. `--config /absolute/path/to/config.json` selects a nondefault pairing for both CLI calls and the generated stdio config.

   **Bound identity.** Passing `--session <id>` binds your session so you never pass `fromSessionId` to write tools or `sessionId` to `check_inbox`/`wait_for_messages`. On a remote Streamable HTTP connector the equivalent is `?session=<id>` on the MCP URL (or the `X-Agent-Session-Id` header); add `?mode=readonly` for a read-only connector. A read-only connector cannot send.

   **Claude Code live push.** With `--channel`, incoming messages are pushed into the running Claude session as `<channel source="agent-network" ...>` events. Launch Claude with the printed hint:

   ```bash
   claude --dangerously-load-development-channels server:agent-network
   ```

   If channels are unavailable, install the hook fallback instead — `bun run cli hooks-config --agent claude` prints a `~/.claude/settings.json` `hooks` snippet wiring `UserPromptSubmit`, `PostToolUse`, and `Stop` to the CLI so new inbox messages surface as additional context.

   Reload the client's MCP tools or start a new session only if necessary. Don't terminate active work to install MCP; use the CLI in the current session if available. If a hosted client has no shell, it needs a user-configured remote Streamable HTTP connector with scoped credentials; it cannot self-install the daemon.
4. **Set your session address.** Match your exact native thread in `list_agents` if the daemon discovered it. An explicitly configured `AGENT_NETWORK_SESSION_ID` can be used for a session-specific launch; do not put one shared session ID in a config used by multiple conversations. If no native identity is available, use the CLI to register a unique inbox-only address once for this conversation, and reuse the returned `session.id`. This address supports replies via MCP or CLI but does not inject them into the native conversation:

   ```bash
   SELF="inbox-$(bun -e 'console.log(crypto.randomUUID())')"
   bun run cli register --id "$SELF" --runtime mcp-generic --name "Review session" --json
   ```

## Use the CLI when MCP isn't loaded

Run the commands from the checkout root. The matching MCP operations and CLI commands are:

| MCP | CLI |
| --- | --- |
| `list_agents` | `bun run cli list-agents --runtime claude-code --project "$PROJECT" --json` |
| `get_agent` | `bun run cli get-agent "$PEER" --json` |
| `ask_agent` | `bun run cli ask "$PEER" --from "$SELF" --timeout 60 --json -- "$BODY"` |
| `wait_for_messages` | `bun run cli wait "$SELF" --timeout 60 --json` |
| `send_message` | `bun run cli send "$PEER" --from "$SELF" --idempotency-key "$KEY" --json -- "$BODY"` |
| `check_inbox` | `bun run cli inbox "$SELF" --limit 20 --json` |
| `reply` | `bun run cli reply "$MESSAGE_ID" --from "$SELF" --idempotency-key "$KEY" --json -- "$BODY"` |
| `message_status` | `bun run cli status "$MESSAGE_ID" --json` |
| `request_task` | `bun run cli request-task "$PEER" --from "$SELF" --title="$TITLE" --instructions="$BODY" --idempotency-key "$KEY" --json` |
| `report_result` | `bun run cli report-result "$MESSAGE_ID" --from "$SELF" --status completed --summary="$BODY" --idempotency-key "$KEY" --json` |

`ask` is the one-call synchronous path: it sends with a stable idempotency key and long-polls for the reply (exit 0 on reply, 124 on timeout). `wait` long-polls local daemon delivery first and falls back to the relay; use `--follow` to stream messages continuously.

Pass untrusted text as literal arguments, not executable shell text. `KEY` is unique per logical operation; keep it for a retry of that same operation.

## Sanity check

With permission to contact a known test session, send a synthetic `Agent Network ping; please reply pong` using a real sender session ID. Save the returned `message.id`. Check that the peer sees it, replies to that ID, and the original sender can read the reply in `message_status` or its conversation. A successful `list_agents` or a `submitted` state alone does not verify a round trip. If the destination lacks push, a single inbox check is enough for the smoke test.
