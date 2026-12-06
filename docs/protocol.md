# Communication Protocol (v1.0.0)

All 8 protocol operations are defined once with Zod schemas in `@agent-network/protocol` and exposed consistently across:
- Worker HTTP API (`/v1/networks/:networkId/...`)
- TypeScript SDK (`@agent-network/sdk`)
- CLI (`agent-net`)
- Local stdio MCP (`@agent-network/mcp`)
- Remote Streamable HTTP MCP (`/v1/networks/:networkId/mcp`, plus `?mode=readonly`)

## Operations

| Operation | HTTP Route | Description | Read-Only MCP |
|---|---|---|---|
| `list_agents` | `GET /agents` | Discover authorized sessions (filter by runtime, project, availability, search) | Yes |
| `get_agent` | `GET /agents/:sessionId` | Retrieve session metadata, device info, capabilities, and policy | Yes |
| `send_message` | `POST /messages` | Send a message to a specific session (idempotent via `idempotencyKey`) | No |
| `check_inbox` | `GET /agents/:sessionId/inbox` | Retrieve pending or recent messages for a session | Yes |
| `reply` | `POST /messages/:messageId/reply` | Reply to a message, linking `correlationId` & marking original `responded` | No |
| `message_status` | `GET /messages/:messageId` | Check delivery progress timestamps and attached replies | Yes |
| `request_task` | `POST /tasks` | Send a structured task request (`title`, `instructions`, `acceptanceCriteria`, `priority`, `constraints`) | No |
| `report_result` | `POST /tasks/:taskMessageId/result` | Publish a structured task outcome (`completed`, `failed`, `blocked`, `partial`, `summary`, `artifacts`) | No |

## Reliable Delivery Lifecycle

Messages progress monotonically through four primary milestones (plus approval and terminal error states):

1. **`persisted`** — Cloudflare `NetworkHub` SQLite has durably saved the message.
2. **`received`** — Destination daemon has persisted the message in its local SQLite database.
3. **`awaiting_approval`** *(optional)* — Target session has `requireApproval: true`; delivery pauses until a human approves or rejects.
4. **`submitted`** — Destination native agent runtime accepted the message (e.g., via `codex queue`, authorized resume, or explicit inbox consumption).
5. **`responded`** — Destination agent published a `reply` or `report_result`.

Terminal non-success states: `expired` (TTL elapsed), `rejected` (human denied approval), `failed` (non-retryable delivery failure).

## At-Least-Once Delivery & Deduplication

- **Sender-side deduplication**: `UNIQUE(COALESCE(from_session_id, from_device_id, 'admin'), idempotency_key)` in Durable Object SQLite guarantees retried `send_message` / `request_task` calls return the original message (`deduplicated: true`) instead of creating duplicates.
- **Receiver-side deduplication**: The daemon stores `inbox_messages(message_id PRIMARY KEY)`. Re-delivered WebSocket frames for an already-submitted message re-send the ACK without double-submitting to Codex or Claude Code.
- **Offline queuing**: Messages sent while a target device is offline remain in `persisted` state until the device reconnects (at which point `NetworkHub` immediately flushes them) or until `expiresAt` passes.
