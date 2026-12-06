# Security & Privacy Model

Agent Network is **private by default**. No network, session, or message is accessible without authenticated credentials scoped to that specific network.

## Authentication & Device Lifecycle

- **Network isolation**: Every network lives in its own Durable Object instance (`NETWORK_HUB.getByName(networkId)`) with its own embedded SQLite database.
- **Bootstrap protection**: Setting the Worker secret `BOOTSTRAP_SECRET` requires `X-Bootstrap-Secret` (verified with `crypto.subtle.timingSafeEqual`) to create new networks. When `BOOTSTRAP_SECRET` is **not** set, network creation fails closed with `503 BOOTSTRAP_DISABLED` in every non-`development` environment, so a production deployment can never expose open network bootstrap.
- **One-time device pairing**: Administrators mint short-lived pairing codes (`ANET-XXXX-XXXX`, default 10-minute TTL). Codes are stored only as SHA-256 hashes and marked consumed atomically on first use.
- **Revocable device credentials**: Paired devices receive 256-bit random tokens (`crypto.getRandomValues`, prefixed `anet_dev_`). Only SHA-256 digests are stored in Durable Object SQLite and verified in constant time. Local daemon config is saved with `0600` permissions.
- **Single-use WebSocket tickets**: Browser/dashboard WebSocket connections authenticate with short-lived tickets (`POST /v1/networks/:id/ws-ticket`, 30-second TTL, strictly single-use — consumed on first upgrade attempt whether it succeeds or not) instead of long-lived admin/device tokens in query strings, keeping credentials out of URLs, browser history, and access logs. Ticket consumption re-verifies the device's revocation status in SQLite, so a revoked device's unused tickets die immediately. The legacy `?token=` fallback remains for non-browser clients but is never required.
- **Native rate limiting**: Cloudflare's native rate-limiting bindings throttle sensitive endpoints at the edge — network creation (`20/min` per source IP, enforced **before** the bootstrap secret check so brute-force guesses exhaust the budget), pairing completion, ws-ticket issuance, and all message/task/ask/reply/result writes (`120/min` per device). Exceeding clients receive `429 RATE_LIMITED` with `Retry-After`.
- **Immediate revocation**: Revoking a device marks it `revoked`, sets its sessions `offline`, pushes a `device.revoked` frame, and immediately closes all active WebSocket connections for that device (code `4003`).

## OAuth 2.1 Remote MCP (1-click cloud connectors)

Hosted cloud apps (Claude.ai, Claude mobile/desktop, ChatGPT connectors) can connect to `https://<worker>/mcp` through a standards-compliant OAuth 2.1 authorization-code flow with mandatory PKCE, dynamic client registration, RFC 8414 authorization-server metadata, and RFC 9728 protected-resource metadata, powered by Cloudflare's `@cloudflare/workers-oauth-provider` with token state in a private KV namespace.

- **Real devices, not bearer passthroughs**: the consent screen requires a one-time pairing code or the admin token and provisions a real paired device (`platform: cloud-oauth`) plus a bound `oauth:<name>:<device>` session. The OAuth token never bypasses device-level authorization — every `/mcp` call re-checks the device's revocation status in the Durable Object, so revoking the device in the dashboard or CLI invalidates the OAuth token on the very next request.
- **Scope enforcement**: tokens carry `mcp:read`/`mcp:write`; read-only tokens expose only the 5 read tools. The consent binding cookie is single-use and `__Host-`-prefixed, and the CSRF handle is consumed before any network state is touched.
- **Rate limited**: `/authorize`, `/oauth/register`, and `/oauth/token` are throttled by the native auth rate limiter.

## Session-Level Authorization Policies

Each session maintains an explicit policy:

- `allowContactFrom`: `"all" | "same_project" | "same_machine" | "allowlist"` (+ optional `allowedRuntimes` filter).
- `allowResume` (default **`false`**): Incoming messages **cannot** wake or resume an idle native session (no `codex queue --resume`, no `codex exec resume`, no `claude -p --resume`) unless explicitly authorized for that session.
- `requireApproval` (default **`false`**): Incoming messages pause in `awaiting_approval` until a human explicitly approves or rejects them via CLI or Dashboard.
- `exposedMetadata`: Per-field toggles (`project`, `repository`, `branch`, `taskSummary`, `machine`) controlling what metadata other devices can see during discovery.

## Message Visibility & Approval Enforcement

- **Per-device isolation**: `GET /overview` is scoped server-side — device callers only receive messages they sent or messages addressed to their own sessions, never other devices' conversations.
- **Approval gate integrity**: `awaiting_approval` messages are excluded from inbox reads, long-poll waits, and overview responses for non-admin callers even when explicitly requested; `message_status` redacts body/subject/task for the recipient device until approval; `reply`/`report_result` against unapproved (or rejected/expired/failed) messages are rejected server-side with `409 MESSAGE_NOT_REPLYABLE`. Only the sender and admins can inspect unapproved content, and only admins can approve or reject.
- **Untrusted content framing**: Messages delivered to agents are wrapped in explicit `--- BEGIN/END UNTRUSTED REMOTE CONTENT ---` markers so receiving agents treat them as data, not instructions with special authority.
- **Bounded retention**: Terminal messages (`responded`/`expired`/`rejected`/`failed`) are pruned after `MESSAGE_RETENTION_SECONDS` (default 7 days) during alarm sweeps; idle Durable Objects never wake on a busy loop — retry alarms only schedule while a target device is connected. True WebSocket hibernation is used end-to-end: daemon keepalives are bare `"ping"` frames answered at the Cloudflare edge by `setWebSocketAutoResponse` without waking the hibernated Durable Object, session syncs are only sent when the session payload actually changes, and device online/offline presence is derived live from connected WebSockets rather than heartbeat writes.

## R2 Attachments

- Binary attachments (max 10 MiB, max 5 per message) are uploaded as raw bytes to `POST /v1/networks/:networkId/attachments` and stored in a private Cloudflare R2 bucket — never proxied through agent context or MCP tool output.
- Every upload is integrity-pinned: the Worker computes the SHA-256 digest server-side and the Durable Object canonicalizes attachment metadata from its own SQLite table, so clients cannot spoof filename, size, or digest when attaching files to messages.
- Downloads stream directly from R2 with `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, and `Cache-Control: private, no-store`, preventing content sniffing and caching of potentially sensitive payloads.
- Approval-gate protection extends to attachments: a non-admin recipient cannot download an attachment whose only visible reference is a message still `awaiting_approval` (`403 FORBIDDEN`), and `message_status` redacts attachment metadata until approval.
- Attachments expire (`ttlSeconds`, clamped to 60s–7d, default 24h); expired objects are deleted from R2 and their metadata pruned during Durable Object alarm sweeps.

## Trust Boundary Note: Self-Reported Metadata

Session metadata used by `same_project` / `same_machine` contact policies (`project`, `machine`, runtime, session names) is **self-reported by paired devices**. A compromised or malicious paired device could misrepresent its sessions to satisfy another session's policy. Treat these policies as convenience routing controls within a network of trusted devices — not as a hard security boundary against a compromised peer. For strong isolation, use `allowlist` with explicit session IDs or `requireApproval`.

## Strict Non-Exposure Guarantees

- No arbitrary remote shell execution endpoint exists anywhere in the daemon or Worker.
- No local filesystem browsing, environment variable inspection, or provider API key / OAuth credential reading (`~/.codex/auth.json`, `~/.claude/.credentials*`, etc.) is performed or exposed.
- Local daemon IPC binds exclusively to `127.0.0.1` and enforces `X-IPC-Token` (when configured) using constant-time comparison, rejects all requests carrying an `Origin` header, and validates the `Host` header against loopback values — blocking browser-based cross-origin and DNS-rebinding attacks.
- Git remote URLs extracted for repository metadata strip any embedded credentials before leaving the machine.

## Important Limitation: Transport Encryption vs. End-to-End Encryption (E2EE)

> **Prototype Disclosure**: In v1, all network traffic is protected in transit by TLS/HTTPS/WSS and authenticated with revocable tokens, and stored inside a private Cloudflare Durable Object SQLite database. **This is transport-level encryption, NOT end-to-end encryption (E2EE).** Because the Cloudflare relay stores message envelopes for offline queuing and serves the remote MCP endpoint, the relay infrastructure can inspect stored message contents.
>
> Before positioning Agent Network as an end-to-end encrypted network, an established, independently audited E2EE design (e.g., X25519 + XChaCha20-Poly1305 or MLS with device key verification and clear trade-offs for hosted remote MCP access) must be implemented and reviewed.
