# System Architecture

Agent Network uses a hub-and-daemon topology where each private network is isolated inside its own Cloudflare Durable Object (`NetworkHub`), and each participating computer runs a single lightweight Bun daemon.

## Topology

```
┌─────────────────────────┐       WSS / HTTPS       ┌────────────────────────────────────┐
│  MacBook Pro (Daemon)   │◄───────────────────────►│      Cloudflare Worker (Hono)      │
│  ├─ Bun SQLite (WAL)    │                         │  ├─ Auth & Validation              │
│  ├─ Codex Adapter       │                         │  ├─ Remote MCP (/mcp)              │
│  ├─ Claude Code Adapter │                         │  └─ Routes by networkId            │
│  └─ Loopback IPC        │                         │            │                       │
└─────────────────────────┘                         │            ▼                       │
                                                    │  ┌──────────────────────────────┐  │
┌─────────────────────────┐       WSS / HTTPS       │  │  NetworkHub Durable Object   │  │
│  Linux VPS (Daemon)     │◄───────────────────────►│  │  (1 DO per private network)  │  │
│  ├─ Bun SQLite (WAL)    │                         │  │  ├─ Embedded SQLite          │  │
│  ├─ Hermes / MCP Agents │                         │  │  ├─ WebSocket Hibernation    │  │
│  └─ Loopback IPC        │                         │  │  └─ Alarms (TTL & retries)   │  │
└─────────────────────────┘                         │  └──────────────────────────────┘  │
                                                    └────────────────────────────────────┘
                                                                     ▲
                                                                     │ HTTPS / WSS
                                                    ┌────────────────┴───────────────────┐
                                                    │  Dashboard / CLI / Hosted MCP      │
                                                    └────────────────────────────────────┘
```

## Coordination Model

1. **One Durable Object per private network**: `env.NETWORK_HUB.getByName(networkId)` ensures strong consistency for devices, sessions, policies, and message delivery within a network while horizontally isolating separate networks.
2. **Embedded SQLite storage**: All durable state (`network_meta`, `pairing_codes`, `devices`, `sessions`, `messages`) is stored synchronously in Durable Object SQLite (`new_sqlite_classes: ["NetworkHub"]`).
3. **WebSocket Hibernation**:
   - Connections are accepted via `this.ctx.acceptWebSocket(server, tags)` with tags `device:<deviceId>` and `admin`.
   - Connection metadata is persisted via `ws.serializeAttachment(...)` so hibernation eviction never loses authentication or routing context.
   - `this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` answers daemon heartbeats at the edge without waking the Durable Object.
4. **Durable Object Alarms**: `alarm()` enforces message TTL expiration and retries unacknowledged `persisted` deliveries at-least-once when devices are online.

## Local Daemon Responsibilities

- **Local SQLite persistence (`bun:sqlite` WAL)**: Persists incoming messages (`inbox_messages`, deduplicated by `message_id`) before acknowledging `received` and before invoking native runtimes. Persists outgoing operations in `outbox_queue` when offline and flushes automatically on reconnect.
- **Session identity preservation**: Native sessions receive deterministic IDs (`deriveStableSessionId(deviceId, runtime, nativeSessionId)`) so sessions retain their network identity across daemon or IDE restarts.
- **Zero-LLM overhead**: The daemon runs no AI models itself; it coordinates native runtimes only when messages arrive and policy permits.
