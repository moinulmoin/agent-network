import { DurableObject } from "cloudflare:workers";
import {
  type AgentSession,
  type AskAgentInput,
  type AskAgentOutput,
  type CheckInboxInput,
  type CheckInboxOutput,
  ClientWsFrameSchema,
  type CompletePairingInput,
  type CompletePairingOutput,
  type CreateNetworkInput,
  type CreateNetworkOutput,
  type CreatePairingCodeInput,
  type CreatePairingCodeOutput,
  DEFAULT_SESSION_POLICY,
  type DeliveryState,
  type Device,
  type GetAgentOutput,
  type ListAgentsInput,
  type ListAgentsOutput,
  type MessageEnvelope,
  type MessageStatusOutput,
  type NetworkOverview,
  type ReplyInput,
  type ReplyOutput,
  type ReportResultInput,
  type ReportResultOutput,
  type RequestTaskInput,
  type RequestTaskOutput,
  type SendMessageInput,
  type SendMessageOutput,
  type ServerWsFrame,
  type SessionPolicy,
  type SessionPolicyPatch,
  SessionPolicySchema,
  TERMINAL_DELIVERY_STATES,
  type UpdateSessionPolicyInput,
  type WaitForMessagesInput,
  type WaitForMessagesOutput,
  type UpsertSessionInput,
  applyMetadataExposure,
  canTransitionDeliveryState,
  evaluateContactPolicy,
} from "@agent-network/protocol";
import {
  generatePairingCode,
  generateSecureToken,
  sha256Hex,
  timingSafeEqualHashHex,
} from "./crypto";
import type { AuthContext, WorkerEnv, WsAttachment } from "./types";

interface NetworkMetaRow extends Record<string, SqlStorageValue> {
  id: number;
  network_id: string;
  display_name: string;
  owner_name: string;
  admin_token_hash: string;
  created_at: string;
}

interface DeviceRow extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  platform: string;
  hostname: string | null;
  daemon_version: string;
  token_hash: string;
  status: string;
  last_seen_at: string;
  created_at: string;
  revoked_at: string | null;
}

interface SessionRow extends Record<string, SqlStorageValue> {
  id: string;
  device_id: string;
  native_session_id: string | null;
  runtime: string;
  name: string;
  project: string | null;
  repository: string | null;
  branch: string | null;
  availability: string;
  task_summary: string | null;
  capabilities_json: string;
  tags_json: string;
  policy_json: string;
  registered_at: string;
  last_seen_at: string;
}

interface MessageRow extends Record<string, SqlStorageValue> {
  id: string;
  kind: string;
  from_session_id: string | null;
  from_device_id: string | null;
  from_label: string;
  to_session_id: string;
  correlation_id: string;
  reply_to_message_id: string | null;
  idempotency_key: string | null;
  subject: string | null;
  body: string;
  task_json: string | null;
  result_json: string | null;
  delivery_state: string;
  approval_status: string;
  delivery_attempts: number;
  error: string | null;
  ttl_seconds: number;
  expires_at: string;
  created_at: string;
  updated_at: string;
  persisted_at: string;
  received_at: string | null;
  submitted_at: string | null;
  responded_at: string | null;
  last_delivery_attempt_at: string | null;
  attachments_json: string | null;
}

interface AttachmentRow extends Record<string, SqlStorageValue> {
  id: string;
  r2_key: string;
  owner_device_id: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  expires_at: string;
}

interface PairingCodeRow extends Record<string, SqlStorageValue> {
  code_hash: string;
  device_name_hint: string | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

export class HubHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly userMessage: string;

  constructor(status: number, code: string, message: string) {
    super(`HubHttpError:${status}:${code}:${message}`);
    this.status = status;
    this.code = code;
    this.userMessage = message;
  }
}

interface PendingWaiter {
  id: string;
  sessionId?: string;
  replyToMessageId?: string;
  correlationId?: string;
  resolve: (message: MessageEnvelope) => void;
}

function mergeSessionPolicy(
  current: SessionPolicy,
  patch?: SessionPolicyPatch
): SessionPolicy {
  if (!patch) return current;
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "exposedMetadata") continue;
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  const exposed: Record<string, unknown> = { ...current.exposedMetadata };
  if (patch.exposedMetadata) {
    for (const [key, value] of Object.entries(patch.exposedMetadata)) {
      if (value !== undefined) {
        exposed[key] = value;
      }
    }
  }
  merged.exposedMetadata = exposed;
  return SessionPolicySchema.parse(merged);
}

const RETRY_INTERVAL_MS = 15_000;
const MAX_DELIVERY_ATTEMPTS = 20;

export class NetworkHub extends DurableObject<WorkerEnv> {
  private readonly sql: SqlStorage;
  private readonly waiters = new Set<PendingWaiter>();

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    // Allow ping/pong heartbeats without waking a hibernated Durable Object
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );

    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS network_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        network_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        admin_token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash TEXT PRIMARY KEY,
        device_name_hint TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        hostname TEXT,
        daemon_version TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        native_session_id TEXT,
        runtime TEXT NOT NULL,
        name TEXT NOT NULL,
        project TEXT,
        repository TEXT,
        branch TEXT,
        availability TEXT NOT NULL,
        task_summary TEXT,
        capabilities_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        FOREIGN KEY (device_id) REFERENCES devices(id)
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(device_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_runtime ON sessions(runtime);
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        from_session_id TEXT,
        from_device_id TEXT,
        from_label TEXT NOT NULL,
        to_session_id TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        reply_to_message_id TEXT,
        idempotency_key TEXT,
        subject TEXT,
        body TEXT NOT NULL,
        task_json TEXT,
        result_json TEXT,
        delivery_state TEXT NOT NULL,
        approval_status TEXT NOT NULL DEFAULT 'not_required',
        delivery_attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        ttl_seconds INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        persisted_at TEXT NOT NULL,
        received_at TEXT,
        submitted_at TEXT,
        responded_at TEXT,
        last_delivery_attempt_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_messages_to_state ON messages(to_session_id, delivery_state);
      CREATE INDEX IF NOT EXISTS idx_messages_correlation ON messages(correlation_id);
      CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to_message_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages(expires_at, delivery_state);
      CREATE INDEX IF NOT EXISTS idx_messages_session_state_created ON messages(to_session_id, delivery_state, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_terminal_updated ON messages(delivery_state, updated_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedup
        ON messages(COALESCE(from_session_id, from_device_id, 'admin'), idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        r2_key TEXT NOT NULL,
        owner_device_id TEXT,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_attachments_expires ON attachments(expires_at);
    `);

    // Safe migration for existing DO SQLite databases: add attachments_json
    const messageColumns = this.sql
      .exec<{ name: string }>("PRAGMA table_info(messages)")
      .toArray()
      .map((col) => col.name);
    if (!messageColumns.includes("attachments_json")) {
      this.sql.exec("ALTER TABLE messages ADD COLUMN attachments_json TEXT");
    }
  }

  private getMeta(): NetworkMetaRow | null {
    const rows = this.sql
      .exec<NetworkMetaRow>("SELECT * FROM network_meta WHERE id = 1")
      .toArray();
    return rows[0] ?? null;
  }

  private requireMeta(): NetworkMetaRow {
    const meta = this.getMeta();
    if (!meta) {
      throw new HubHttpError(404, "NETWORK_NOT_FOUND", "Network has not been initialized");
    }
    return meta;
  }

  private mapDevice(row: DeviceRow, networkId: string): Device {
    // Derive live presence from the Hibernatable WebSocket API — accurate across
    // DO hibernation with zero periodic heartbeat writes.
    const status: Device["status"] =
      row.status === "revoked"
        ? "revoked"
        : this.ctx.getWebSockets(`device:${row.id}`).length > 0
          ? "online"
          : "offline";
    return {
      id: row.id,
      networkId,
      name: row.name,
      platform: row.platform,
      hostname: row.hostname,
      daemonVersion: row.daemon_version,
      status,
      lastSeenAt: row.last_seen_at,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    };
  }

  private mapSession(
    row: SessionRow,
    networkId: string,
    machineName: string | null,
    queuedCount: number
  ): AgentSession {
    let policy = DEFAULT_SESSION_POLICY;
    try {
      policy = SessionPolicySchema.parse(JSON.parse(row.policy_json));
    } catch {
      policy = DEFAULT_SESSION_POLICY;
    }

    return {
      id: row.id,
      networkId,
      deviceId: row.device_id,
      nativeSessionId: row.native_session_id,
      runtime: row.runtime as AgentSession["runtime"],
      name: row.name,
      project: row.project,
      repository: row.repository,
      branch: row.branch,
      machineName,
      availability: row.availability as AgentSession["availability"],
      taskSummary: row.task_summary,
      capabilities: JSON.parse(row.capabilities_json) as AgentSession["capabilities"],
      tags: JSON.parse(row.tags_json) as string[],
      policy,
      queuedCount,
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  private mapMessage(row: MessageRow, networkId: string): MessageEnvelope {
    return {
      id: row.id,
      networkId,
      kind: row.kind as MessageEnvelope["kind"],
      fromSessionId: row.from_session_id,
      fromDeviceId: row.from_device_id,
      fromLabel: row.from_label,
      toSessionId: row.to_session_id,
      correlationId: row.correlation_id,
      replyToMessageId: row.reply_to_message_id,
      idempotencyKey: row.idempotency_key,
      subject: row.subject,
      body: row.body,
      task: row.task_json ? JSON.parse(row.task_json) : null,
      result: row.result_json ? JSON.parse(row.result_json) : null,
      ...(row.attachments_json
        ? { attachments: JSON.parse(row.attachments_json) as MessageEnvelope["attachments"] }
        : {}),
      deliveryState: row.delivery_state as DeliveryState,
      deliveryAttempts: row.delivery_attempts,
      error: row.error,
      ttlSeconds: row.ttl_seconds,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      persistedAt: row.persisted_at,
      receivedAt: row.received_at,
      submittedAt: row.submitted_at,
      respondedAt: row.responded_at,
    };
  }

  private getQueuedCounts(): Map<string, number> {
    const rows = this.sql
      .exec<{ to_session_id: string; cnt: number }>(
        `SELECT to_session_id, COUNT(*) as cnt
         FROM messages
         WHERE delivery_state IN ('persisted', 'received', 'awaiting_approval')
         GROUP BY to_session_id`
      )
      .toArray();
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(row.to_session_id, Number(row.cnt));
    }
    return map;
  }

  private getDeviceNameMap(): Map<string, string> {
    const rows = this.sql
      .exec<{ id: string; name: string }>("SELECT id, name FROM devices")
      .toArray();
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.id, row.name);
    }
    return map;
  }

  private loadSessionById(sessionId: string, networkId: string): AgentSession | null {
    const rows = this.sql
      .exec<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId)
      .toArray();
    const row = rows[0];
    if (!row) return null;

    const dev = this.sql
      .exec<{ name: string }>("SELECT name FROM devices WHERE id = ?", row.device_id)
      .toArray()[0];
    const cnt = this.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) as cnt FROM messages
         WHERE to_session_id = ? AND delivery_state IN ('persisted', 'received', 'awaiting_approval')`,
        row.id
      )
      .toArray()[0];

    return this.mapSession(row, networkId, dev?.name ?? null, Number(cnt?.cnt ?? 0));
  }

  private sendFrame(ws: WebSocket, frame: ServerWsFrame): boolean {
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private broadcastToTag(tag: string, frame: ServerWsFrame): number {
    const sockets = this.ctx.getWebSockets(tag);
    let sent = 0;
    for (const ws of sockets) {
      if (this.sendFrame(ws, frame)) sent++;
    }
    return sent;
  }

  private broadcastAdmins(frame: ServerWsFrame): void {
    this.broadcastToTag("admin", frame);
  }

  private wakeMatchingWaiters(message: MessageEnvelope): void {
    if (message.deliveryState === "awaiting_approval") {
      return; // never wake on unapproved messages
    }
    for (const w of [...this.waiters]) {
      const matchesSession = !w.sessionId || message.toSessionId === w.sessionId;
      const matchesReply = !w.replyToMessageId || message.replyToMessageId === w.replyToMessageId;
      const matchesCorrelation = !w.correlationId || message.correlationId === w.correlationId;
      if (matchesSession && matchesReply && matchesCorrelation) {
        this.waiters.delete(w);
        w.resolve(message);
      }
    }
  }

  private levenshtein(a: string, b: string): number {
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const curr = [i];
      for (let j = 1; j <= n; j++) {
        curr[j] = Math.min(
          prev[j]! + 1,
          curr[j - 1]! + 1,
          prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
        );
      }
      prev = curr;
    }
    return prev[n]!;
  }

  private suggestSimilarSessionIds(missingId: string, limit = 3): string[] {
    const rows = this.sql
      .exec<{ id: string; name: string }>("SELECT id, name FROM sessions")
      .toArray();
    if (rows.length === 0) return [];

    const needle = missingId.toLowerCase();
    const needleTokens = new Set(needle.split(/[^a-z0-9]+/).filter(Boolean));

    const scored = rows.map((row) => {
      const idLower = row.id.toLowerCase();
      const nameLower = row.name.toLowerCase();
      let score = 0;
      if (idLower.includes(needle) || needle.includes(idLower)) score += 3;
      if (nameLower.includes(needle)) score += 2;
      const idTokens = new Set(idLower.split(/[^a-z0-9]+/).filter(Boolean));
      let overlap = 0;
      for (const t of needleTokens) {
        if (idTokens.has(t)) overlap++;
      }
      score += overlap;
      const dist = this.levenshtein(needle, idLower);
      const similarity = 1 - dist / Math.max(needle.length, idLower.length, 1);
      if (similarity > 0.5) score += similarity * 2;
      return { id: row.id, score };
    });

    return scored
      .filter((sc) => sc.score >= 1)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((sc) => sc.id);
  }

  private async scheduleNextAlarm(): Promise<void> {
    const earliestExpiry = this.sql
      .exec<{ expires_at: string }>(
        `SELECT MIN(expires_at) as expires_at FROM messages
         WHERE delivery_state NOT IN ('responded', 'expired', 'rejected', 'failed')`
      )
      .toArray()[0]?.expires_at;

    // Only busy-loop retry while at least one target device is actually connected;
    // offline-device queues wait for the TTL-expiry alarm or the next device connect.
    const retryDeviceIds = this.sql
      .exec<{ device_id: string }>(
        `SELECT DISTINCT s.device_id as device_id FROM messages m
         JOIN sessions s ON s.id = m.to_session_id
         WHERE m.delivery_state = 'persisted'
           AND (m.approval_status = 'not_required' OR m.approval_status = 'approved')
           AND m.delivery_attempts < ?`,
        MAX_DELIVERY_ATTEMPTS
      )
      .toArray();

    const hasConnectedRetryTarget = retryDeviceIds.some(
      (row) => this.ctx.getWebSockets(`device:${row.device_id}`).length > 0
    );

    const earliestAttachmentExpiry = this.sql
      .exec<{ expires_at: string }>("SELECT MIN(expires_at) as expires_at FROM attachments")
      .toArray()[0]?.expires_at;

    let nextAt: number | null = null;
    for (const candidate of [earliestExpiry, earliestAttachmentExpiry]) {
      if (!candidate) continue;
      const expiryMs = Date.parse(candidate);
      if (Number.isNaN(expiryMs)) continue;
      nextAt = nextAt === null ? expiryMs : Math.min(nextAt, expiryMs);
    }
    if (hasConnectedRetryTarget) {
      const retryAt = Date.now() + RETRY_INTERVAL_MS;
      nextAt = nextAt === null ? retryAt : Math.min(nextAt, retryAt);
    }

    if (nextAt !== null) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, nextAt));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private sweepExpiredMessages(): number {
    const meta = this.getMeta();
    if (!meta) return 0;
    const nowIso = new Date().toISOString();

    const expiredRows = this.sql
      .exec<MessageRow>(
        `SELECT * FROM messages
         WHERE expires_at <= ?
           AND delivery_state NOT IN ('responded', 'expired', 'rejected', 'failed')`,
        nowIso
      )
      .toArray();

    for (const row of expiredRows) {
      this.sql.exec(
        `UPDATE messages
         SET delivery_state = 'expired', updated_at = ?, error = COALESCE(error, 'Message TTL expired')
         WHERE id = ?`,
        nowIso,
        row.id
      );
      const updated = this.mapMessage(
        { ...row, delivery_state: "expired", updated_at: nowIso, error: row.error ?? "Message TTL expired" },
        meta.network_id
      );
      this.notifyStatusUpdate(updated);
    }

    const retentionSeconds = Number(this.env.MESSAGE_RETENTION_SECONDS || "604800");
    if (Number.isFinite(retentionSeconds) && retentionSeconds > 0) {
      const retentionCutoffIso = new Date(Date.now() - retentionSeconds * 1000).toISOString();
      this.sql.exec(
        `DELETE FROM messages
         WHERE delivery_state IN ('responded', 'expired', 'rejected', 'failed')
           AND updated_at <= ?`,
        retentionCutoffIso
      );
    }

    return expiredRows.length;
  }

  private notifyStatusUpdate(message: MessageEnvelope): void {
    const frame: ServerWsFrame = {
      type: "message.status_update",
      messageId: message.id,
      deliveryState: message.deliveryState,
      message,
    };
    this.broadcastAdmins(frame);
    if (message.fromDeviceId) {
      this.broadcastToTag(`device:${message.fromDeviceId}`, frame);
    }
  }

  private attemptDeliverToDevice(
    message: MessageEnvelope,
    targetSession: AgentSession,
    requireApproval: boolean
  ): boolean {
    const sockets = this.ctx.getWebSockets(`device:${targetSession.deviceId}`);
    if (sockets.length === 0) return false;

    const frame: ServerWsFrame = {
      type: "message.deliver",
      message,
      allowResume: targetSession.policy.allowResume,
      requireApproval,
    };

    let pushed = false;
    for (const ws of sockets) {
      if (this.sendFrame(ws, frame)) {
        pushed = true;
      }
    }

    if (pushed) {
      const nowIso = new Date().toISOString();
      this.sql.exec(
        `UPDATE messages
         SET delivery_attempts = delivery_attempts + 1, last_delivery_attempt_at = ?, updated_at = ?
         WHERE id = ?`,
        nowIso,
        nowIso,
        message.id
      );
    }

    return pushed;
  }

  private flushPendingForDevice(deviceId: string, networkId: string): void {
    this.sweepExpiredMessages();

    const rows = this.sql
      .exec<MessageRow>(
        `SELECT m.* FROM messages m
         JOIN sessions s ON s.id = m.to_session_id
         WHERE s.device_id = ?
           AND m.delivery_state = 'persisted'
           AND (m.approval_status = 'not_required' OR m.approval_status = 'approved')
         ORDER BY m.created_at ASC
         LIMIT 100`,
        deviceId
      )
      .toArray();

    for (const row of rows) {
      const target = this.loadSessionById(row.to_session_id, networkId);
      if (!target) continue;
      const envelope = this.mapMessage(row, networkId);
      this.attemptDeliverToDevice(envelope, target, false);
    }
  }

  // ---- Control Plane RPC ----

  async initializeNetwork(
    input: CreateNetworkInput
  ): Promise<CreateNetworkOutput> {
    const existing = this.getMeta();
    if (existing) {
      throw new HubHttpError(409, "NETWORK_EXISTS", `Network '${input.networkId}' already exists`);
    }

    const adminToken = generateSecureToken("anet_adm", 32);
    const adminTokenHash = await sha256Hex(adminToken);
    const nowIso = new Date().toISOString();

    this.sql.exec(
      `INSERT INTO network_meta (id, network_id, display_name, owner_name, admin_token_hash, created_at)
       VALUES (1, ?, ?, ?, ?, ?)`,
      input.networkId,
      input.displayName,
      input.ownerName,
      adminTokenHash,
      nowIso
    );

    return {
      networkId: input.networkId,
      displayName: input.displayName,
      adminToken,
      createdAt: nowIso,
    };
  }

  private readonly wsTickets = new Map<string, { caller: AuthContext; expiresAtMs: number }>();

  async isDeviceActive(deviceId: string): Promise<boolean> {
    const row = this.sql
      .exec<{ status: string }>("SELECT status FROM devices WHERE id = ?", deviceId)
      .toArray()[0];
    return Boolean(row && row.status !== "revoked");
  }

  async registerAttachment(
    input: {
      id: string;
      r2Key: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
      ttlSeconds: number;
    },
    caller: AuthContext
  ): Promise<import("@agent-network/protocol").AttachmentRef> {
    this.requireMeta();
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + input.ttlSeconds * 1000).toISOString();
    this.sql.exec(
      `INSERT INTO attachments (id, r2_key, owner_device_id, filename, content_type, size_bytes, sha256, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.r2Key,
      caller.deviceId ?? null,
      input.filename,
      input.contentType,
      input.sizeBytes,
      input.sha256,
      nowIso,
      expiresAt
    );
    await this.scheduleNextAlarm();
    return {
      id: input.id,
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      expiresAt,
    };
  }

  async getAttachmentForRead(
    attachmentId: string,
    caller: AuthContext
  ): Promise<{ r2Key: string; filename: string; contentType: string; sizeBytes: number; sha256: string }> {
    const nowIso = new Date().toISOString();
    const row = this.sql
      .exec<AttachmentRow>("SELECT * FROM attachments WHERE id = ?", attachmentId)
      .toArray()[0];
    if (!row) {
      throw new HubHttpError(404, "ATTACHMENT_NOT_FOUND", `Attachment '${attachmentId}' not found`);
    }
    if (row.expires_at <= nowIso) {
      throw new HubHttpError(410, "ATTACHMENT_EXPIRED", `Attachment '${attachmentId}' has expired`);
    }

    if (caller.role !== "admin" && row.owner_device_id !== caller.deviceId) {
      // Approval-gate safety: if every reference visible to this device is in an
      // awaiting_approval message, the attachment content is still unapproved.
      const candidates = this.sql
        .exec<{ attachments_json: string | null; delivery_state: string; target_device_id: string | null; from_device_id: string | null }>(
          `SELECT m.attachments_json, m.delivery_state, s.device_id as target_device_id, m.from_device_id
           FROM messages m
           LEFT JOIN sessions s ON s.id = m.to_session_id
           WHERE m.attachments_json LIKE ?`,
          `%"${attachmentId}"%`
        )
        .toArray();
      let awaitingForDevice = false;
      let visibleForDevice = false;
      for (const candidate of candidates) {
        if (!candidate.attachments_json) continue;
        let refs: Array<{ id?: string }> = [];
        try {
          refs = JSON.parse(candidate.attachments_json) as Array<{ id?: string }>;
        } catch {
          continue;
        }
        if (!refs.some((ref) => ref.id === attachmentId)) continue;
        const involvesDevice =
          candidate.target_device_id === caller.deviceId ||
          candidate.from_device_id === caller.deviceId;
        if (!involvesDevice) continue;
        if (candidate.delivery_state === "awaiting_approval") {
          awaitingForDevice = true;
        } else {
          visibleForDevice = true;
        }
      }
      if (awaitingForDevice && !visibleForDevice) {
        throw new HubHttpError(
          403,
          "FORBIDDEN",
          "Attachment belongs to a message awaiting administrator approval"
        );
      }
      if (!visibleForDevice) {
        throw new HubHttpError(403, "FORBIDDEN", "Attachment is not accessible to this device");
      }
    }

    return {
      r2Key: row.r2_key,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
    };
  }

  async createWsTicket(caller: AuthContext): Promise<{ ticket: string; expiresAt: string }> {
    const nowMs = Date.now();
    for (const [key, entry] of this.wsTickets) {
      if (entry.expiresAtMs <= nowMs) this.wsTickets.delete(key);
    }
    const ticket = generateSecureToken("anet_wst", 24);
    const expiresAtMs = nowMs + 30_000;
    this.wsTickets.set(ticket, { caller, expiresAtMs });
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  async consumeWsTicket(ticket: string): Promise<AuthContext | null> {
    const entry = this.wsTickets.get(ticket);
    this.wsTickets.delete(ticket);
    if (!entry || entry.expiresAtMs <= Date.now()) return null;
    if (entry.caller.role === "device" && entry.caller.deviceId) {
      const row = this.sql
        .exec<{ status: string }>("SELECT status FROM devices WHERE id = ?", entry.caller.deviceId)
        .toArray()[0];
      if (!row || row.status === "revoked") return null;
    }
    return entry.caller;
  }

  async authenticateToken(token: string): Promise<AuthContext | null> {
    const meta = this.getMeta();
    if (!meta || !token) return null;

    const hash = await sha256Hex(token);
    if (timingSafeEqualHashHex(hash, meta.admin_token_hash)) {
      return {
        networkId: meta.network_id,
        role: "admin",
        deviceId: null,
      };
    }

    const deviceRow = this.sql
      .exec<DeviceRow>(
        "SELECT * FROM devices WHERE token_hash = ? AND status != 'revoked'",
        hash
      )
      .toArray()[0];

    if (!deviceRow || !timingSafeEqualHashHex(hash, deviceRow.token_hash)) {
      return null;
    }

    return {
      networkId: meta.network_id,
      role: "device",
      deviceId: deviceRow.id,
    };
  }

  async createPairingCode(
    input: CreatePairingCodeInput
  ): Promise<CreatePairingCodeOutput> {
    this.requireMeta();
    const code = generatePairingCode();
    const codeHash = await sha256Hex(code);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expiresAt = new Date(now + input.ttlSeconds * 1000).toISOString();

    this.sql.exec(
      `INSERT INTO pairing_codes (code_hash, device_name_hint, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, NULL)`,
      codeHash,
      input.deviceNameHint ?? null,
      nowIso,
      expiresAt
    );

    return { code, expiresAt };
  }

  async completePairing(
    input: CompletePairingInput
  ): Promise<CompletePairingOutput> {
    const meta = this.requireMeta();
    const normalized = input.code.trim().toUpperCase();
    const codeHash = await sha256Hex(normalized);
    const nowIso = new Date().toISOString();

    const row = this.sql
      .exec<PairingCodeRow>(
        "SELECT * FROM pairing_codes WHERE code_hash = ?",
        codeHash
      )
      .toArray()[0];

    if (!row || !timingSafeEqualHashHex(codeHash, row.code_hash)) {
      throw new HubHttpError(401, "INVALID_PAIRING_CODE", "Pairing code is invalid");
    }
    if (row.used_at) {
      throw new HubHttpError(409, "PAIRING_CODE_USED", "Pairing code has already been used");
    }
    if (row.expires_at <= nowIso) {
      throw new HubHttpError(410, "PAIRING_CODE_EXPIRED", "Pairing code has expired");
    }

    const deviceId = `dev_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const deviceToken = generateSecureToken("anet_dev", 32);
    const tokenHash = await sha256Hex(deviceToken);

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?",
        nowIso,
        codeHash
      );
      this.sql.exec(
        `INSERT INTO devices (id, name, platform, hostname, daemon_version, token_hash, status, last_seen_at, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, 'offline', ?, ?, NULL)`,
        deviceId,
        input.deviceName,
        input.platform,
        input.hostname ?? null,
        input.daemonVersion,
        tokenHash,
        nowIso,
        nowIso
      );
    });

    const device: Device = {
      id: deviceId,
      networkId: meta.network_id,
      name: input.deviceName,
      platform: input.platform,
      hostname: input.hostname ?? null,
      daemonVersion: input.daemonVersion,
      status: "offline",
      lastSeenAt: nowIso,
      createdAt: nowIso,
      revokedAt: null,
    };

    this.broadcastAdmins({ type: "device.updated", device });
    return { device, deviceToken };
  }

  async listDevices(): Promise<Device[]> {
    const meta = this.requireMeta();
    const rows = this.sql
      .exec<DeviceRow>("SELECT * FROM devices ORDER BY created_at DESC")
      .toArray();
    return rows.map((row) => this.mapDevice(row, meta.network_id));
  }

  async revokeDevice(deviceId: string): Promise<Device> {
    const meta = this.requireMeta();
    const row = this.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", deviceId)
      .toArray()[0];
    if (!row) {
      throw new HubHttpError(404, "DEVICE_NOT_FOUND", `Device '${deviceId}' not found`);
    }

    const nowIso = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE devices SET status = 'revoked', revoked_at = ?, last_seen_at = ? WHERE id = ?",
        nowIso,
        nowIso,
        deviceId
      );
      this.sql.exec(
        "UPDATE sessions SET availability = 'offline', last_seen_at = ? WHERE device_id = ?",
        nowIso,
        deviceId
      );
    });

    const sockets = this.ctx.getWebSockets(`device:${deviceId}`);
    for (const ws of sockets) {
      this.sendFrame(ws, {
        type: "device.revoked",
        deviceId,
        reason: "Device credentials revoked by administrator",
      });
      try {
        ws.close(4003, "Device revoked");
      } catch {
        // Ignore already-closed sockets
      }
    }

    const updated = this.mapDevice(
      { ...row, status: "revoked", revoked_at: nowIso, last_seen_at: nowIso },
      meta.network_id
    );
    this.broadcastAdmins({ type: "device.updated", device: updated });
    return updated;
  }

  async upsertSessions(
    deviceId: string,
    sessions: UpsertSessionInput[]
  ): Promise<AgentSession[]> {
    const meta = this.requireMeta();
    const device = this.sql
      .exec<DeviceRow>(
        "SELECT * FROM devices WHERE id = ? AND status != 'revoked'",
        deviceId
      )
      .toArray()[0];
    if (!device) {
      throw new HubHttpError(404, "DEVICE_NOT_FOUND", `Active device '${deviceId}' not found`);
    }

    const nowIso = new Date().toISOString();
    const results: AgentSession[] = [];

    this.ctx.storage.transactionSync(() => {
      for (const input of sessions) {
      const existing = this.sql
        .exec<SessionRow>("SELECT * FROM sessions WHERE id = ?", input.id)
        .toArray()[0];

      if (existing && existing.device_id !== deviceId) {
        throw new HubHttpError(
          403,
          "SESSION_OWNERSHIP_CONFLICT",
          `Session '${input.id}' is owned by another device`
        );
      }

      const existingPolicy = existing
        ? SessionPolicySchema.parse(JSON.parse(existing.policy_json))
        : DEFAULT_SESSION_POLICY;
      const mergedPolicy = mergeSessionPolicy(existingPolicy, input.policy);

      if (existing) {
        this.sql.exec(
          `UPDATE sessions SET
             native_session_id = ?,
             runtime = ?,
             name = ?,
             project = ?,
             repository = ?,
             branch = ?,
             availability = ?,
             task_summary = ?,
             capabilities_json = ?,
             tags_json = ?,
             policy_json = ?,
             last_seen_at = ?
           WHERE id = ?`,
          input.nativeSessionId ?? existing.native_session_id,
          input.runtime,
          input.name,
          input.project !== undefined ? input.project : existing.project,
          input.repository !== undefined ? input.repository : existing.repository,
          input.branch !== undefined ? input.branch : existing.branch,
          input.availability,
          input.taskSummary !== undefined ? input.taskSummary : existing.task_summary,
          JSON.stringify(input.capabilities),
          JSON.stringify(input.tags),
          JSON.stringify(mergedPolicy),
          nowIso,
          input.id
        );
      } else {
        this.sql.exec(
          `INSERT INTO sessions (
             id, device_id, native_session_id, runtime, name, project, repository, branch,
             availability, task_summary, capabilities_json, tags_json, policy_json,
             registered_at, last_seen_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.id,
          deviceId,
          input.nativeSessionId ?? null,
          input.runtime,
          input.name,
          input.project ?? null,
          input.repository ?? null,
          input.branch ?? null,
          input.availability,
          input.taskSummary ?? null,
          JSON.stringify(input.capabilities),
          JSON.stringify(input.tags),
          JSON.stringify(mergedPolicy),
          nowIso,
          nowIso
        );
      }

    }

    this.sql.exec(
      "UPDATE devices SET last_seen_at = ? WHERE id = ?",
      nowIso,
      deviceId
    );
    });

    for (const input of sessions) {
      const session = this.loadSessionById(input.id, meta.network_id);
      if (session) {
        results.push(session);
        this.broadcastAdmins({ type: "session.updated", session });
      }
    }

    return results;
  }

  async updateSessionPolicy(
    sessionId: string,
    patch: UpdateSessionPolicyInput,
    caller: AuthContext
  ): Promise<AgentSession> {
    const meta = this.requireMeta();
    const existing = this.sql
      .exec<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId)
      .toArray()[0];
    if (!existing) {
      throw new HubHttpError(404, "SESSION_NOT_FOUND", `Session '${sessionId}' not found`);
    }
    if (caller.role !== "admin" && existing.device_id !== caller.deviceId) {
      throw new HubHttpError(403, "FORBIDDEN", "Only the owning device or network admin can update session policy");
    }

    const currentPolicy = SessionPolicySchema.parse(JSON.parse(existing.policy_json));
    const nextPolicy = mergeSessionPolicy(currentPolicy, patch);
    const nowIso = new Date().toISOString();

    this.sql.exec(
      "UPDATE sessions SET policy_json = ?, last_seen_at = ? WHERE id = ?",
      JSON.stringify(nextPolicy),
      nowIso,
      sessionId
    );

    const updated = this.loadSessionById(sessionId, meta.network_id)!;
    this.broadcastAdmins({ type: "session.updated", session: updated });
    return updated;
  }

  // ---- 8 Protocol Operations ----

  async listAgents(
    input: ListAgentsInput,
    caller: AuthContext
  ): Promise<ListAgentsOutput> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const rows = this.sql
      .exec<SessionRow>("SELECT * FROM sessions ORDER BY last_seen_at DESC")
      .toArray();
    const deviceNames = this.getDeviceNameMap();
    const queuedCounts = this.getQueuedCounts();

    const searchLower = input.search?.trim().toLowerCase();
    const agents: AgentSession[] = [];

    for (const row of rows) {
      if (!input.includeOffline && row.availability === "offline") continue;
      if (input.runtime && row.runtime !== input.runtime) continue;
      if (input.project && row.project !== input.project) continue;
      if (input.availability && row.availability !== input.availability) continue;
      if (input.deviceId && row.device_id !== input.deviceId) continue;

      const raw = this.mapSession(
        row,
        meta.network_id,
        deviceNames.get(row.device_id) ?? null,
        queuedCounts.get(row.id) ?? 0
      );
      const visible = applyMetadataExposure(
        raw,
        caller.role === "admin" || caller.deviceId === raw.deviceId
      );

      if (searchLower) {
        const hay = [
          visible.id,
          visible.name,
          visible.runtime,
          visible.project ?? "",
          visible.repository ?? "",
          visible.branch ?? "",
          visible.taskSummary ?? "",
          visible.machineName ?? "",
          ...visible.tags,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }

      agents.push(visible);
    }

    const connectedDevices = Number(
      this.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) as cnt FROM devices WHERE status = 'online'")
        .toArray()[0]?.cnt ?? 0
    );

    const total = agents.length;
    let page = agents;
    let offset = 0;
    if (input.cursor && input.cursor.startsWith("offset:")) {
      const parsed = Number.parseInt(input.cursor.slice("offset:".length), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        offset = parsed;
      }
    }
    let nextCursor: string | null = null;
    if (input.limit !== undefined) {
      page = agents.slice(offset, offset + input.limit);
      if (offset + input.limit < total) {
        nextCursor = `offset:${offset + input.limit}`;
      }
    } else if (offset > 0) {
      page = agents.slice(offset);
    }

    return {
      agents: page,
      total,
      connectedDevices,
      nextCursor,
    };
  }

  async getAgent(sessionId: string, caller: AuthContext): Promise<GetAgentOutput> {
    const meta = this.requireMeta();
    const session = this.loadSessionById(sessionId, meta.network_id);
    if (!session) {
      const suggestions = this.suggestSimilarSessionIds(sessionId);
      const hint = suggestions.length > 0 ? `. Did you mean: ${suggestions.join(", ")}?` : "";
      throw new HubHttpError(404, "SESSION_NOT_FOUND", `Agent session '${sessionId}' not found${hint}`);
    }

    const isOwnerOrAdmin =
      caller.role === "admin" || caller.deviceId === session.deviceId;
    const deviceRow = this.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", session.deviceId)
      .toArray()[0];

    const recentMessagesCount = Number(
      this.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) as cnt FROM messages WHERE to_session_id = ? OR from_session_id = ?",
          sessionId,
          sessionId
        )
        .toArray()[0]?.cnt ?? 0
    );

    return {
      agent: applyMetadataExposure(session, isOwnerOrAdmin),
      device: deviceRow ? this.mapDevice(deviceRow, meta.network_id) : null,
      recentMessagesCount,
    };
  }

  private async persistAndRouteMessage(
    params: {
      kind: MessageEnvelope["kind"];
      toSessionId: string;
      fromSessionId: string | null;
      fromLabel: string;
      subject: string | null;
      body: string;
      task: MessageEnvelope["task"];
      result: MessageEnvelope["result"];
      correlationId: string;
      replyToMessageId: string | null;
      idempotencyKey: string | null;
      ttlSeconds: number;
      deferWake?: boolean;
      inSameTx?: (messageId: string, nowIso: string) => void;
      attachments?: import("@agent-network/protocol").AttachmentRef[];
    },
    caller: AuthContext
  ): Promise<{ message: MessageEnvelope; deduplicated: boolean }> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const target = this.loadSessionById(params.toSessionId, meta.network_id);
    if (!target) {
      const suggestions = this.suggestSimilarSessionIds(params.toSessionId);
      const hint = suggestions.length > 0 ? `. Did you mean: ${suggestions.join(", ")}?` : "";
      throw new HubHttpError(
        404,
        "TARGET_SESSION_NOT_FOUND",
        `Target session '${params.toSessionId}' not found${hint}`
      );
    }

    const sender = params.fromSessionId
      ? this.loadSessionById(params.fromSessionId, meta.network_id)
      : null;

    if (params.fromSessionId && caller.role === "device") {
      if (!sender || sender.deviceId !== caller.deviceId) {
        throw new HubHttpError(
          403,
          "INVALID_SENDER_SESSION",
          "Device cannot spoof a fromSessionId owned by another device"
        );
      }
    }

    const contactCheck = evaluateContactPolicy(
      target,
      sender,
      caller.role === "admin"
    );
    if (!contactCheck.allowed) {
      throw new HubHttpError(
        403,
        "POLICY_DENIED",
        contactCheck.reason ?? "Contact denied by target session policy"
      );
    }

    const dedupActor = params.fromSessionId ?? caller.deviceId ?? "admin";
    if (params.idempotencyKey) {
      const existing = this.sql
        .exec<MessageRow>(
          `SELECT * FROM messages
           WHERE COALESCE(from_session_id, from_device_id, 'admin') = ?
             AND idempotency_key = ?`,
          dedupActor,
          params.idempotencyKey
        )
        .toArray()[0];
      if (existing) {
        return {
          message: this.mapMessage(existing, meta.network_id),
          deduplicated: true,
        };
      }
    }

    // Validate & canonicalize attachments from the attachments table so clients
    // can never spoof filename/size/sha256 metadata.
    let canonicalAttachments: import("@agent-network/protocol").AttachmentRef[] | null = null;
    if (params.attachments && params.attachments.length > 0) {
      const nowCheckIso = new Date().toISOString();
      canonicalAttachments = [];
      for (const ref of params.attachments) {
        const attRow = this.sql
          .exec<AttachmentRow>("SELECT * FROM attachments WHERE id = ?", ref.id)
          .toArray()[0];
        if (!attRow || attRow.expires_at <= nowCheckIso) {
          throw new HubHttpError(
            400,
            "INVALID_ATTACHMENT",
            `Attachment '${ref.id}' is unknown or expired`
          );
        }
        if (caller.role !== "admin" && attRow.owner_device_id !== caller.deviceId) {
          throw new HubHttpError(
            403,
            "FORBIDDEN",
            "Cannot attach a file uploaded by another device"
          );
        }
        canonicalAttachments.push({
          id: attRow.id,
          filename: attRow.filename,
          contentType: attRow.content_type,
          sizeBytes: attRow.size_bytes,
          sha256: attRow.sha256,
          expiresAt: attRow.expires_at,
          url: `/v1/networks/${meta.network_id}/attachments/${attRow.id}`,
        });
      }
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expiresAt = new Date(now + params.ttlSeconds * 1000).toISOString();
    const id = `msg_${crypto.randomUUID()}`;

    const needsApproval =
      target.policy.requireApproval &&
      caller.role !== "admin" &&
      params.kind !== "reply" &&
      params.kind !== "task_result";
    const initialState: DeliveryState = needsApproval
      ? "awaiting_approval"
      : "persisted";
    const approvalStatus = needsApproval ? "pending" : "not_required";

    this.ctx.storage.transactionSync(() => {
    this.sql.exec(
      `INSERT INTO messages (
         id, kind, from_session_id, from_device_id, from_label, to_session_id,
         correlation_id, reply_to_message_id, idempotency_key, subject, body,
         task_json, result_json, delivery_state, approval_status, delivery_attempts,
         error, ttl_seconds, expires_at, created_at, updated_at, persisted_at,
         received_at, submitted_at, responded_at, last_delivery_attempt_at, attachments_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)`,
      id,
      params.kind,
      params.fromSessionId,
      caller.deviceId,
      params.fromLabel,
      params.toSessionId,
      params.correlationId,
      params.replyToMessageId,
      params.idempotencyKey,
      params.subject,
      params.body,
      params.task ? JSON.stringify(params.task) : null,
      params.result ? JSON.stringify(params.result) : null,
      initialState,
      approvalStatus,
      params.ttlSeconds,
      expiresAt,
      nowIso,
      nowIso,
      nowIso,
      canonicalAttachments ? JSON.stringify(canonicalAttachments) : null
    );
    params.inSameTx?.(id, nowIso);
    });

    const row = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", id)
      .toArray()[0]!;
    let envelope = this.mapMessage(row, meta.network_id);

    if (!needsApproval) {
      const pushed = this.attemptDeliverToDevice(envelope, target, false);
      if (pushed) {
        const refreshed = this.sql
          .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", id)
          .toArray()[0]!;
        envelope = this.mapMessage(refreshed, meta.network_id);
      }
    }

    this.notifyStatusUpdate(envelope);
    if (!needsApproval && !params.deferWake) {
      this.wakeMatchingWaiters(envelope);
    }
    await this.scheduleNextAlarm();
    return { message: envelope, deduplicated: false };
  }

  async sendMessage(
    input: SendMessageInput,
    caller: AuthContext
  ): Promise<SendMessageOutput> {
    return this.persistAndRouteMessage(
      {
        kind: "message",
        toSessionId: input.toSessionId,
        fromSessionId: input.fromSessionId ?? null,
        fromLabel:
          input.fromLabel ??
          input.fromSessionId ??
          (caller.role === "admin" ? "network-admin" : caller.deviceId ?? "agent"),
        subject: input.subject ?? null,
        body: input.body,
        task: null,
        result: null,
        correlationId: input.correlationId ?? `corr_${crypto.randomUUID()}`,
        replyToMessageId: null,
        idempotencyKey: input.idempotencyKey ?? null,
        ttlSeconds: input.ttlSeconds,
        attachments: input.attachments,
      },
      caller
    );
  }

  async requestTask(
    input: RequestTaskInput,
    caller: AuthContext
  ): Promise<RequestTaskOutput> {
    return this.persistAndRouteMessage(
      {
        kind: "task_request",
        toSessionId: input.toSessionId,
        fromSessionId: input.fromSessionId ?? null,
        fromLabel:
          input.fromLabel ??
          input.fromSessionId ??
          (caller.role === "admin" ? "network-admin" : caller.deviceId ?? "agent"),
        subject: input.task.title,
        body: input.task.instructions,
        task: input.task,
        result: null,
        correlationId: input.correlationId ?? `corr_${crypto.randomUUID()}`,
        replyToMessageId: null,
        idempotencyKey: input.idempotencyKey ?? null,
        ttlSeconds: input.ttlSeconds,
        attachments: input.attachments,
      },
      caller
    );
  }

  async checkInbox(
    input: CheckInboxInput,
    caller: AuthContext
  ): Promise<CheckInboxOutput> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const session = this.loadSessionById(input.sessionId, meta.network_id);
    if (!session) {
      throw new HubHttpError(404, "SESSION_NOT_FOUND", `Session '${input.sessionId}' not found`);
    }
    if (caller.role === "device" && session.deviceId !== caller.deviceId) {
      throw new HubHttpError(
        403,
        "FORBIDDEN",
        "Devices may only inspect inboxes for their own sessions"
      );
    }

    const useStatesFilter = Boolean(input.states && input.states.length > 0);
    const excludeTerminal = !input.includeTerminal && !useStatesFilter;
    const conditions = ["to_session_id = ?", "(? IS NULL OR created_at > ?)"];
    const params: (string | number | null)[] = [input.sessionId, input.cursor ?? null, input.cursor ?? null];
    // Unapproved message bodies are never exposed to non-admin callers,
    // even if they explicitly request the awaiting_approval state.
    if (caller.role !== "admin") {
      conditions.push("delivery_state != 'awaiting_approval'");
    }
    if (useStatesFilter) {
      conditions.push(`delivery_state IN (${input.states!.map(() => "?").join(", ")})`);
      params.push(...input.states!);
    } else if (excludeTerminal) {
      conditions.push("delivery_state NOT IN ('responded', 'expired', 'rejected', 'failed')");
    }
    params.push(input.limit + 1);
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT * FROM messages
         WHERE ${conditions.join("\n           AND ")}
         ORDER BY created_at ASC
         LIMIT ?`,
        ...params
      )
      .toArray();

    const limited = rows.slice(0, input.limit);
    const hasMore = rows.length > input.limit;
    const last = limited[limited.length - 1];

    return {
      sessionId: input.sessionId,
      messages: limited.map((r) => this.mapMessage(r, meta.network_id)),
      nextCursor: hasMore && last ? last.created_at : null,
    };
  }

  async replyToMessage(
    input: ReplyInput,
    caller: AuthContext
  ): Promise<ReplyOutput> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const originalRow = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", input.messageId)
      .toArray()[0];
    if (!originalRow) {
      throw new HubHttpError(404, "MESSAGE_NOT_FOUND", `Message '${input.messageId}' not found`);
    }
    if (
      originalRow.delivery_state === "awaiting_approval" ||
      originalRow.delivery_state === "rejected" ||
      originalRow.delivery_state === "expired" ||
      originalRow.delivery_state === "failed"
    ) {
      throw new HubHttpError(
        409,
        "MESSAGE_NOT_REPLYABLE",
        `Cannot reply to a message in '${originalRow.delivery_state}' state`
      );
    }

    const targetRecipientSessionId =
      originalRow.from_session_id ?? originalRow.to_session_id;
    const senderSessionId = input.fromSessionId ?? originalRow.to_session_id;

    if (caller.role === "device") {
      const owned = this.loadSessionById(originalRow.to_session_id, meta.network_id);
      if (!owned || owned.deviceId !== caller.deviceId) {
        throw new HubHttpError(
          403,
          "FORBIDDEN",
          "Only the recipient session's device or an admin can reply to this message"
        );
      }
    }

    const { message: replyMessage } = await this.persistAndRouteMessage(
      {
        kind: "reply",
        toSessionId: targetRecipientSessionId,
        fromSessionId: senderSessionId,
        fromLabel: input.fromLabel ?? senderSessionId,
        subject: originalRow.subject ? `Re: ${originalRow.subject}` : null,
        body: input.body,
        task: null,
        result: null,
        correlationId: originalRow.correlation_id,
        replyToMessageId: originalRow.id,
        idempotencyKey: input.idempotencyKey ?? null,
        ttlSeconds: input.ttlSeconds,
        deferWake: true,
        attachments: input.attachments,
        inSameTx: (_messageId, txNowIso) => {
          this.sql.exec(
            `UPDATE messages
             SET delivery_state = 'responded',
                 responded_at = COALESCE(responded_at, ?),
                 submitted_at = COALESCE(submitted_at, ?),
                 received_at = COALESCE(received_at, ?),
                 updated_at = ?
             WHERE id = ?`,
            txNowIso,
            txNowIso,
            txNowIso,
            txNowIso,
            originalRow.id
          );
        },
      },
      caller
    );

    const updatedOriginal = this.mapMessage(
      this.sql
        .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", originalRow.id)
        .toArray()[0]!,
      meta.network_id
    );
    this.notifyStatusUpdate(updatedOriginal);
    this.wakeMatchingWaiters(replyMessage);

    return {
      replyMessage,
      originalMessage: updatedOriginal,
    };
  }

  async reportResult(
    input: ReportResultInput,
    caller: AuthContext
  ): Promise<ReportResultOutput> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const taskRow = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", input.taskMessageId)
      .toArray()[0];
    if (!taskRow) {
      throw new HubHttpError(
        404,
        "MESSAGE_NOT_FOUND",
        `Task message '${input.taskMessageId}' not found`
      );
    }
    if (taskRow.kind !== "task_request") {
      throw new HubHttpError(
        400,
        "NOT_A_TASK_REQUEST",
        "Can only report results for task_request messages"
      );
    }
    if (
      taskRow.delivery_state === "awaiting_approval" ||
      taskRow.delivery_state === "rejected" ||
      taskRow.delivery_state === "expired" ||
      taskRow.delivery_state === "failed"
    ) {
      throw new HubHttpError(
        409,
        "MESSAGE_NOT_REPLYABLE",
        `Cannot report a result for a message in '${taskRow.delivery_state}' state`
      );
    }

    if (caller.role === "device") {
      const owned = this.loadSessionById(taskRow.to_session_id, meta.network_id);
      if (!owned || owned.deviceId !== caller.deviceId) {
        throw new HubHttpError(
          403,
          "FORBIDDEN",
          "Only the assigned session's device or an admin can report task results"
        );
      }
    }

    const targetRecipientSessionId =
      taskRow.from_session_id ?? taskRow.to_session_id;
    const senderSessionId = input.fromSessionId ?? taskRow.to_session_id;

    const { message: resultMessage } = await this.persistAndRouteMessage(
      {
        kind: "task_result",
        toSessionId: targetRecipientSessionId,
        fromSessionId: senderSessionId,
        fromLabel: input.fromLabel ?? senderSessionId,
        subject: taskRow.subject ? `Result: ${taskRow.subject}` : "Task result",
        body: input.result.summary,
        task: null,
        result: input.result,
        correlationId: taskRow.correlation_id,
        replyToMessageId: taskRow.id,
        idempotencyKey: input.idempotencyKey ?? null,
        ttlSeconds: input.ttlSeconds,
        deferWake: true,
        attachments: input.attachments,
        inSameTx: (_messageId, txNowIso) => {
          this.sql.exec(
            `UPDATE messages
             SET delivery_state = 'responded',
                 responded_at = COALESCE(responded_at, ?),
                 submitted_at = COALESCE(submitted_at, ?),
                 received_at = COALESCE(received_at, ?),
                 updated_at = ?
             WHERE id = ?`,
            txNowIso,
            txNowIso,
            txNowIso,
            txNowIso,
            taskRow.id
          );
        },
      },
      caller
    );

    const updatedTask = this.mapMessage(
      this.sql
        .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", taskRow.id)
        .toArray()[0]!,
      meta.network_id
    );
    this.notifyStatusUpdate(updatedTask);
    this.wakeMatchingWaiters(resultMessage);

    return {
      resultMessage,
      taskMessage: updatedTask,
    };
  }

  async getMessageStatus(
    messageId: string,
    caller: AuthContext
  ): Promise<MessageStatusOutput> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const row = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
      .toArray()[0];
    if (!row) {
      throw new HubHttpError(404, "MESSAGE_NOT_FOUND", `Message '${messageId}' not found`);
    }

    if (caller.role === "device") {
      const target = this.loadSessionById(row.to_session_id, meta.network_id);
      const isParticipant =
        row.from_device_id === caller.deviceId ||
        target?.deviceId === caller.deviceId;
      if (!isParticipant) {
        throw new HubHttpError(403, "FORBIDDEN", "Not authorized to inspect this message");
      }
    }

    const replyRows = this.sql
      .exec<MessageRow>(
        "SELECT * FROM messages WHERE reply_to_message_id = ? ORDER BY created_at ASC",
        messageId
      )
      .toArray();

    let message = this.mapMessage(row, meta.network_id);
    if (
      caller.role === "device" &&
      row.delivery_state === "awaiting_approval" &&
      row.from_device_id !== caller.deviceId
    ) {
      // Recipient device inspecting an unapproved incoming message must not
      // exfiltrate the unapproved prompt content.
      message = {
        ...message,
        body: "[Awaiting administrator approval]",
        subject: null,
        task: null,
        attachments: undefined,
      };
    }

    return {
      message,
      replies: replyRows.map((r) => this.mapMessage(r, meta.network_id)),
    };
  }

  async recordRetryableFailure(
    messageId: string,
    error: string,
    caller: AuthContext
  ): Promise<void> {
    const row = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
      .toArray()[0];
    if (!row) {
      throw new HubHttpError(404, "MESSAGE_NOT_FOUND", `Message '${messageId}' not found`);
    }

    const target = this.loadSessionById(row.to_session_id, this.requireMeta().network_id);
    if (caller.role === "device" && target?.deviceId !== caller.deviceId) {
      throw new HubHttpError(403, "FORBIDDEN", "Only the destination device can report delivery failures");
    }

    if (TERMINAL_DELIVERY_STATES.has(row.delivery_state as DeliveryState)) {
      return;
    }

    const nowIso = new Date().toISOString();
    this.sql.exec(
      "UPDATE messages SET error = ?, updated_at = ? WHERE id = ?",
      error,
      nowIso,
      messageId
    );
    await this.scheduleNextAlarm();
  }

  async ackMessageState(
    messageId: string,
    nextState: DeliveryState,
    details: { error?: string; reason?: string } | undefined,
    caller: AuthContext
  ): Promise<MessageEnvelope> {
    const meta = this.requireMeta();
    const row = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
      .toArray()[0];
    if (!row) {
      throw new HubHttpError(404, "MESSAGE_NOT_FOUND", `Message '${messageId}' not found`);
    }

    const target = this.loadSessionById(row.to_session_id, meta.network_id);
    if (caller.role === "device" && target?.deviceId !== caller.deviceId) {
      throw new HubHttpError(403, "FORBIDDEN", "Only the destination device can acknowledge delivery");
    }

    const currentState = row.delivery_state as DeliveryState;
    if (caller.role !== "admin" && currentState === "awaiting_approval") {
      throw new HubHttpError(
        403,
        "FORBIDDEN",
        "Cannot acknowledge a message awaiting administrator approval"
      );
    }
    if (!canTransitionDeliveryState(currentState, nextState)) {
      return this.mapMessage(row, meta.network_id);
    }

    const nowIso = new Date().toISOString();
    const receivedAt =
      nextState === "received" || nextState === "submitted" || nextState === "responded"
        ? row.received_at ?? nowIso
        : row.received_at;
    const submittedAt =
      nextState === "submitted" || nextState === "responded"
        ? row.submitted_at ?? nowIso
        : row.submitted_at;
    const respondedAt =
      nextState === "responded" ? row.responded_at ?? nowIso : row.responded_at;

    this.sql.exec(
      `UPDATE messages
       SET delivery_state = ?,
           received_at = ?,
           submitted_at = ?,
           responded_at = ?,
           error = COALESCE(?, error),
           updated_at = ?
       WHERE id = ?`,
      nextState,
      receivedAt,
      submittedAt,
      respondedAt,
      details?.error ?? details?.reason ?? null,
      nowIso,
      messageId
    );

    const updated = this.mapMessage(
      this.sql
        .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
        .toArray()[0]!,
      meta.network_id
    );
    this.notifyStatusUpdate(updated);
    return updated;
  }

  async approveMessage(
    messageId: string,
    caller: AuthContext
  ): Promise<MessageEnvelope> {
    if (caller.role !== "admin") {
      throw new HubHttpError(403, "FORBIDDEN", "Only network administrators can approve gated messages");
    }
    const meta = this.requireMeta();
    const row = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
      .toArray()[0];
    if (!row) {
      throw new HubHttpError(404, "MESSAGE_NOT_FOUND", `Message '${messageId}' not found`);
    }
    if (row.delivery_state !== "awaiting_approval") {
      return this.mapMessage(row, meta.network_id);
    }

    const nowIso = new Date().toISOString();
    const refreshed = this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE messages
         SET approval_status = 'approved', delivery_state = 'persisted', updated_at = ?
         WHERE id = ?`,
        nowIso,
        messageId
      );
      return this.sql
        .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
        .toArray()[0]!;
    });
    const envelope = this.mapMessage(refreshed, meta.network_id);
    const target = this.loadSessionById(envelope.toSessionId, meta.network_id);
    if (target) {
      this.attemptDeliverToDevice(envelope, target, false);
    }
    this.notifyStatusUpdate(envelope);
    this.wakeMatchingWaiters(envelope);
    await this.scheduleNextAlarm();
    return envelope;
  }

  async rejectMessage(
    messageId: string,
    reason: string | undefined,
    caller: AuthContext
  ): Promise<MessageEnvelope> {
    if (caller.role !== "admin") {
      throw new HubHttpError(403, "FORBIDDEN", "Only network administrators can reject gated messages");
    }
    const meta = this.requireMeta();
    const row = this.sql
      .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
      .toArray()[0];
    if (!row) {
      throw new HubHttpError(404, "MESSAGE_NOT_FOUND", `Message '${messageId}' not found`);
    }

    const nowIso = new Date().toISOString();
    const updatedRow = this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE messages
         SET approval_status = 'rejected', delivery_state = 'rejected', error = ?, updated_at = ?
         WHERE id = ?`,
        reason ?? "Rejected by administrator",
        nowIso,
        messageId
      );
      return this.sql
        .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", messageId)
        .toArray()[0]!;
    });
    const updated = this.mapMessage(updatedRow, meta.network_id);
    this.notifyStatusUpdate(updated);
    return updated;
  }

  async getOverview(caller: AuthContext): Promise<NetworkOverview> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const devices = await this.listDevices();
    const { agents } = await this.listAgents({ includeOffline: true }, caller);

    let recentRows: MessageRow[];
    if (caller.role === "admin") {
      recentRows = this.sql
        .exec<MessageRow>(
          "SELECT * FROM messages ORDER BY created_at DESC LIMIT 100"
        )
        .toArray();
    } else {
      // Device callers only see messages they sent or approved/normal messages
      // addressed to their own sessions — never other devices' conversations
      // and never unapproved incoming message bodies.
      recentRows = this.sql
        .exec<MessageRow>(
          `SELECT m.* FROM messages m
           LEFT JOIN sessions s ON s.id = m.to_session_id
           WHERE (m.from_device_id = ? OR s.device_id = ?)
             AND NOT (m.delivery_state = 'awaiting_approval' AND COALESCE(m.from_device_id, '') != ?)
           ORDER BY m.created_at DESC
           LIMIT 100`,
          caller.deviceId ?? "",
          caller.deviceId ?? "",
          caller.deviceId ?? ""
        )
        .toArray();
    }

    return {
      networkId: meta.network_id,
      displayName: meta.display_name,
      devices,
      sessions: agents,
      recentMessages: recentRows.map((r) => this.mapMessage(r, meta.network_id)),
    };
  }

  async validateSessionBinding(
    sessionId: string,
    caller: AuthContext
  ): Promise<AgentSession> {
    const meta = this.requireMeta();
    const session = this.loadSessionById(sessionId, meta.network_id);
    if (!session) {
      const suggestions = this.suggestSimilarSessionIds(sessionId);
      const hint = suggestions.length > 0 ? `. Did you mean: ${suggestions.join(", ")}?` : "";
      throw new HubHttpError(404, "SESSION_NOT_FOUND", `Session '${sessionId}' not found${hint}`);
    }
    if (caller.role === "device" && session.deviceId !== caller.deviceId) {
      throw new HubHttpError(
        403,
        "FORBIDDEN",
        "Devices may only bind MCP sessions for their own sessions"
      );
    }
    return session;
  }

  async waitForMessages(
    input: WaitForMessagesInput,
    caller: AuthContext
  ): Promise<WaitForMessagesOutput> {
    const meta = this.requireMeta();
    this.sweepExpiredMessages();

    const session = this.loadSessionById(input.sessionId, meta.network_id);
    if (!session) {
      const suggestions = this.suggestSimilarSessionIds(input.sessionId);
      const hint = suggestions.length > 0 ? `. Did you mean: ${suggestions.join(", ")}?` : "";
      throw new HubHttpError(404, "SESSION_NOT_FOUND", `Session '${input.sessionId}' not found${hint}`);
    }
    if (caller.role === "device" && session.deviceId !== caller.deviceId) {
      throw new HubHttpError(
        403,
        "FORBIDDEN",
        "Devices may only wait on inboxes for their own sessions"
      );
    }

    const startedAt = Date.now();

    const queryMatching = (): MessageEnvelope[] => {
      // awaiting_approval rows are never returned here, even to admins.
      const conditions = ["to_session_id = ?", "delivery_state != 'awaiting_approval'"];
      const params: (string | number | null)[] = [input.sessionId];
      if (input.since) {
        conditions.push("created_at > ?");
        params.push(input.since);
      }
      if (input.correlationId) {
        conditions.push("correlation_id = ?");
        params.push(input.correlationId);
      }
      if (input.replyToMessageId) {
        conditions.push("reply_to_message_id = ?");
        params.push(input.replyToMessageId);
      } else {
        conditions.push("delivery_state NOT IN ('responded', 'expired', 'rejected', 'failed')");
      }
      params.push(input.limit);
      return this.sql
        .exec<MessageRow>(
          `SELECT * FROM messages
           WHERE ${conditions.join("\n             AND ")}
           ORDER BY created_at ASC
           LIMIT ?`,
          ...params
        )
        .toArray()
        .map((r) => this.mapMessage(r, meta.network_id));
    };

    const maybeAutoAck = (envelopes: MessageEnvelope[]): MessageEnvelope[] => {
      if (!input.autoAckReceived) return envelopes;
      const nowIso = new Date().toISOString();
      return envelopes.map((envelope) => {
        if (envelope.deliveryState !== "persisted") return envelope;
        this.sql.exec(
          `UPDATE messages
           SET delivery_state = 'received',
               received_at = COALESCE(received_at, ?),
               updated_at = ?
           WHERE id = ?`,
          nowIso,
          nowIso,
          envelope.id
        );
        const updated: MessageEnvelope = {
          ...envelope,
          deliveryState: "received",
          receivedAt: envelope.receivedAt ?? nowIso,
          updatedAt: nowIso,
        };
        this.notifyStatusUpdate(updated);
        return updated;
      });
    };

    const immediate = queryMatching();
    if (immediate.length > 0) {
      const messages = maybeAutoAck(immediate);
      return {
        sessionId: input.sessionId,
        messages,
        timedOut: false,
        waitedMs: Date.now() - startedAt,
        nextCursor: messages[messages.length - 1]!.createdAt,
      };
    }

    let woken: MessageEnvelope | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const waiter: PendingWaiter = {
      id: crypto.randomUUID(),
      sessionId: input.sessionId,
      correlationId: input.correlationId,
      replyToMessageId: input.replyToMessageId,
      resolve: (message) => {
        woken = message;
      },
    };

    try {
      await new Promise<void>((resolvePromise) => {
        waiter.resolve = (message) => {
          woken = message;
          resolvePromise();
        };
        this.waiters.add(waiter);
        timer = setTimeout(() => resolvePromise(), input.timeoutMs);
      });
    } finally {
      this.waiters.delete(waiter);
      if (timer) clearTimeout(timer);
    }

    if (woken !== null) {
      let messages = queryMatching();
      if (messages.length === 0) {
        messages = [woken];
      }
      messages = maybeAutoAck(messages);
      return {
        sessionId: input.sessionId,
        messages,
        timedOut: false,
        waitedMs: Date.now() - startedAt,
        nextCursor: messages[messages.length - 1]?.createdAt ?? null,
      };
    }

    return {
      sessionId: input.sessionId,
      messages: [],
      timedOut: true,
      waitedMs: Date.now() - startedAt,
      nextCursor: input.since ?? null,
    };
  }

  async askAgent(
    input: AskAgentInput,
    caller: AuthContext
  ): Promise<AskAgentOutput> {
    const meta = this.requireMeta();
    const startedAt = Date.now();

    const { message, deduplicated } = await this.sendMessage(
      {
        toSessionId: input.toSessionId,
        fromSessionId: input.fromSessionId,
        fromLabel: input.fromLabel,
        subject: input.subject,
        body: input.body,
        idempotencyKey: input.idempotencyKey,
        ttlSeconds: input.ttlSeconds,
        attachments: input.attachments,
      },
      caller
    );

    if (message.deliveryState === "awaiting_approval") {
      return {
        message,
        reply: null,
        timedOut: false,
        waitedMs: Date.now() - startedAt,
        deduplicated,
      };
    }

    const loadLatestMessage = (): MessageEnvelope => {
      const row = this.sql
        .exec<MessageRow>("SELECT * FROM messages WHERE id = ?", message.id)
        .toArray()[0];
      return row ? this.mapMessage(row, meta.network_id) : message;
    };

    const findReply = (): MessageEnvelope | null => {
      const row = this.sql
        .exec<MessageRow>(
          "SELECT * FROM messages WHERE reply_to_message_id = ? ORDER BY created_at DESC LIMIT 1",
          message.id
        )
        .toArray()[0];
      return row ? this.mapMessage(row, meta.network_id) : null;
    };

    const existingReply = findReply();
    if (existingReply) {
      return {
        message: loadLatestMessage(),
        reply: existingReply,
        timedOut: false,
        waitedMs: Date.now() - startedAt,
        deduplicated,
      };
    }

    let reply: MessageEnvelope | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const waiter: PendingWaiter = {
      id: crypto.randomUUID(),
      replyToMessageId: message.id,
      resolve: (m) => {
        reply = m;
      },
    };

    try {
      await new Promise<void>((resolvePromise) => {
        waiter.resolve = (m) => {
          reply = m;
          resolvePromise();
        };
        this.waiters.add(waiter);
        timer = setTimeout(() => resolvePromise(), input.timeoutMs);
      });
    } finally {
      this.waiters.delete(waiter);
      if (timer) clearTimeout(timer);
    }

    if (reply === null) {
      reply = findReply();
    }

    return {
      message: loadLatestMessage(),
      reply,
      timedOut: reply === null,
      waitedMs: Date.now() - startedAt,
      deduplicated,
    };
  }

  // ---- Hibernatable WebSocket Handler ----

  override async fetch(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const url = new URL(request.url);
    const authHeader = request.headers.get("Authorization");
    let auth: AuthContext | null = null;
    if (authHeader?.startsWith("Bearer ")) {
      auth = await this.authenticateToken(authHeader.slice(7).trim());
    }
    if (!auth) {
      const ticketParam = url.searchParams.get("ticket")?.trim();
      if (ticketParam) {
        auth = await this.consumeWsTicket(ticketParam);
      }
    }
    if (!auth) {
      const tokenParam = url.searchParams.get("token")?.trim();
      if (tokenParam) {
        auth = await this.authenticateToken(tokenParam);
      }
    }
    if (!auth) {
      return Response.json(
        { error: "UNAUTHORIZED", message: "Missing or invalid WebSocket authentication" },
        { status: 401 }
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    const tags =
      auth.role === "admin"
        ? ["admin"]
        : [`device:${auth.deviceId}`];
    this.ctx.acceptWebSocket(server, tags);

    const nowIso = new Date().toISOString();
    const attachment: WsAttachment = {
      networkId: auth.networkId,
      role: auth.role,
      deviceId: auth.deviceId,
      connectedAt: nowIso,
    };
    server.serializeAttachment(attachment);

    if (auth.role === "device" && auth.deviceId) {
      this.sql.exec(
        "UPDATE devices SET status = 'online', last_seen_at = ? WHERE id = ?",
        nowIso,
        auth.deviceId
      );
      const devRow = this.sql
        .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", auth.deviceId)
        .toArray()[0];
      if (devRow) {
        this.broadcastAdmins({
          type: "device.updated",
          device: this.mapDevice(devRow, auth.networkId),
        });
      }
    }

    this.sendFrame(server, {
      type: "welcome",
      networkId: auth.networkId,
      deviceId: auth.deviceId,
      role: auth.role,
      serverTime: nowIso,
    });

    if (auth.role === "device" && auth.deviceId) {
      this.flushPendingForDevice(auth.deviceId, auth.networkId);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(
    ws: WebSocket,
    rawMessage: string | ArrayBuffer
  ): Promise<void> {
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    if (!attachment) {
      ws.close(4001, "Missing session attachment");
      return;
    }

    const text =
      typeof rawMessage === "string"
        ? rawMessage
        : new TextDecoder().decode(rawMessage);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      this.sendFrame(ws, {
        type: "error",
        code: "INVALID_JSON",
        message: "WebSocket frame must be valid JSON",
      });
      return;
    }

    const parsed = ClientWsFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sendFrame(ws, {
        type: "error",
        code: "INVALID_FRAME",
        message: parsed.error.issues[0]?.message ?? "Invalid frame schema",
      });
      return;
    }

    const caller: AuthContext = {
      networkId: attachment.networkId,
      role: attachment.role,
      deviceId: attachment.deviceId,
    };

    try {
      const frame = parsed.data;
      switch (frame.type) {
        case "session.sync": {
          if (!attachment.deviceId) {
            throw new HubHttpError(403, "FORBIDDEN", "Only device connections can sync sessions");
          }
          await this.upsertSessions(attachment.deviceId, frame.sessions);
          this.flushPendingForDevice(attachment.deviceId, attachment.networkId);
          break;
        }
        case "session.heartbeat": {
          if (attachment.deviceId) {
            const nowIso = new Date().toISOString();
            this.sql.exec(
              "UPDATE devices SET last_seen_at = ?, status = 'online' WHERE id = ?",
              nowIso,
              attachment.deviceId
            );
            if (frame.sessionIds && frame.sessionIds.length > 0) {
              for (const sid of frame.sessionIds) {
                this.sql.exec(
                  "UPDATE sessions SET last_seen_at = ? WHERE id = ? AND device_id = ?",
                  nowIso,
                  sid,
                  attachment.deviceId
                );
              }
            }
          }
          break;
        }
        case "message.ack_received": {
          await this.ackMessageState(frame.messageId, "received", undefined, caller);
          break;
        }
        case "message.awaiting_approval": {
          await this.ackMessageState(
            frame.messageId,
            "awaiting_approval",
            { reason: frame.reason },
            caller
          );
          break;
        }
        case "message.ack_submitted": {
          await this.ackMessageState(frame.messageId, "submitted", undefined, caller);
          break;
        }
        case "message.ack_failed": {
          if (!frame.retryable) {
            await this.ackMessageState(
              frame.messageId,
              "failed",
              { error: frame.error },
              caller
            );
          } else {
            await this.recordRetryableFailure(frame.messageId, frame.error, caller);
          }
          break;
        }
        case "message.reply": {
          await this.replyToMessage(
            {
              messageId: frame.messageId,
              fromSessionId: frame.fromSessionId,
              body: frame.body,
              idempotencyKey: frame.idempotencyKey,
              ttlSeconds: Number(this.env.DEFAULT_MESSAGE_TTL_SECONDS || "86400"),
            },
            caller
          );
          break;
        }
      }
    } catch (error) {
      const code = error instanceof HubHttpError ? error.code : "INTERNAL_ERROR";
      const message = error instanceof Error ? error.message : "Failed to process frame";
      this.sendFrame(ws, { type: "error", code, message });
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    this.handleSocketDisconnect(ws);
    if (
      code >= 1000 &&
      code < 5000 &&
      code !== 1004 &&
      code !== 1005 &&
      code !== 1006 &&
      code !== 1015
    ) {
      try {
        ws.close(code, reason);
      } catch {
        // Already closed
      }
    } else {
      try {
        ws.close();
      } catch {
        // Already closed
      }
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.handleSocketDisconnect(ws);
  }

  private handleSocketDisconnect(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    if (!attachment || attachment.role !== "device" || !attachment.deviceId) {
      return;
    }

    const remaining = this.ctx
      .getWebSockets(`device:${attachment.deviceId}`)
      .filter((s) => s !== ws);
    if (remaining.length > 0) return;

    const nowIso = new Date().toISOString();
    const devRow = this.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", attachment.deviceId)
      .toArray()[0];
    if (!devRow || devRow.status === "revoked") return;

    this.sql.exec(
      "UPDATE devices SET status = 'offline', last_seen_at = ? WHERE id = ?",
      nowIso,
      attachment.deviceId
    );
    this.sql.exec(
      "UPDATE sessions SET availability = 'offline', last_seen_at = ? WHERE device_id = ?",
      nowIso,
      attachment.deviceId
    );

    this.broadcastAdmins({
      type: "device.updated",
      device: this.mapDevice(
        { ...devRow, status: "offline", last_seen_at: nowIso },
        attachment.networkId
      ),
    });

    const sessions = this.sql
      .exec<SessionRow>("SELECT * FROM sessions WHERE device_id = ?", attachment.deviceId)
      .toArray();
    for (const s of sessions) {
      const mapped = this.loadSessionById(s.id, attachment.networkId);
      if (mapped) {
        this.broadcastAdmins({ type: "session.updated", session: mapped });
      }
    }

    // Back off any 15s retry alarm now that this device is offline
    this.ctx.waitUntil(this.scheduleNextAlarm());
  }

  // ---- Durable Object Alarm for TTL Expiration & At-Least-Once Retries ----

  override async alarm(): Promise<void> {
    const meta = this.getMeta();
    if (!meta) return;

    this.sweepExpiredMessages();

    const cutoffIso = new Date(Date.now() - RETRY_INTERVAL_MS).toISOString();
    const retryRows = this.sql
      .exec<MessageRow>(
        `SELECT * FROM messages
         WHERE delivery_state = 'persisted'
           AND (approval_status = 'not_required' OR approval_status = 'approved')
           AND delivery_attempts < ?
           AND (last_delivery_attempt_at IS NULL OR last_delivery_attempt_at <= ?)
         ORDER BY created_at ASC
         LIMIT 50`,
        MAX_DELIVERY_ATTEMPTS,
        cutoffIso
      )
      .toArray();

    for (const row of retryRows) {
      const target = this.loadSessionById(row.to_session_id, meta.network_id);
      if (!target) continue;
      this.attemptDeliverToDevice(this.mapMessage(row, meta.network_id), target, false);
    }

    // R2 attachment retention: delete expired objects from R2 and prune their rows
    const nowIso = new Date().toISOString();
    const expiredAttachments = this.sql
      .exec<AttachmentRow>(
        "SELECT * FROM attachments WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT 50",
        nowIso
      )
      .toArray();
    if (expiredAttachments.length > 0) {
      const keys = expiredAttachments.map((att) => att.r2_key);
      try {
        await this.env.ATTACHMENTS?.delete(keys);
      } catch {
        // R2 cleanup failure must not break the alarm; rows are retried next sweep
      }
      const ids = expiredAttachments.map((att) => att.id);
      this.ctx.storage.transactionSync(() => {
        for (const attId of ids) {
          this.sql.exec("DELETE FROM attachments WHERE id = ? AND expires_at <= ?", attId, nowIso);
        }
      });
    }

    await this.scheduleNextAlarm();
  }
}
