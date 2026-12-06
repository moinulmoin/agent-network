import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AgentAvailability,
  AgentRuntime,
  DeliveryCapability,
  MessageEnvelope,
  SessionPolicyPatch,
} from "@agent-network/protocol";

export interface LocalSessionRecord {
  id: string;
  nativeSessionId: string | null;
  runtime: AgentRuntime;
  name: string;
  project: string | null;
  repository: string | null;
  branch: string | null;
  cwd: string | null;
  availability: AgentAvailability;
  taskSummary: string | null;
  capabilities: DeliveryCapability[];
  tags: string[];
  policy: SessionPolicyPatch | null;
  manual: boolean;
  updatedAt: string;
}

export type LocalInboxState =
  | "received"
  | "awaiting_approval"
  | "submitted"
  | "inbox_only"
  | "responded"
  | "failed";

export interface LocalInboxRecord {
  messageId: string;
  toSessionId: string;
  envelope: MessageEnvelope;
  localState: LocalInboxState;
  allowResume: boolean;
  requireApproval: boolean;
  deliveryAttempts: number;
  lastError: string | null;
  receivedAt: string;
  submittedAt: string | null;
  surfacedAt: string | null;
  updatedAt: string;
}

export type OutboxOperation =
  | "send_message"
  | "reply"
  | "request_task"
  | "report_result"
  | "ack";

export interface OutboxRecord {
  id: string;
  operation: OutboxOperation;
  payload: Record<string, unknown>;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export class DaemonStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
    this.migrateSchema();
  }

  private migrateSchema(): void {
    const cols = this.db
      .prepare("PRAGMA table_info(inbox_messages)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "surfaced_at")) {
      this.db.exec("ALTER TABLE inbox_messages ADD COLUMN surfaced_at TEXT");
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS local_sessions (
        id TEXT PRIMARY KEY,
        native_session_id TEXT,
        runtime TEXT NOT NULL,
        name TEXT NOT NULL,
        project TEXT,
        repository TEXT,
        branch TEXT,
        cwd TEXT,
        availability TEXT NOT NULL,
        task_summary TEXT,
        capabilities_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        policy_json TEXT,
        manual INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbox_messages (
        message_id TEXT PRIMARY KEY,
        to_session_id TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        local_state TEXT NOT NULL,
        allow_resume INTEGER NOT NULL DEFAULT 0,
        require_approval INTEGER NOT NULL DEFAULT 0,
        delivery_attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        received_at TEXT NOT NULL,
        submitted_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_inbox_session_state
        ON inbox_messages(to_session_id, local_state);

      CREATE TABLE IF NOT EXISTS outbox_queue (
        id TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_pending
        ON outbox_queue(sent_at, created_at);
    `);
  }

  close(): void {
    this.db.close();
  }

  // ---- Local Sessions ----

  upsertSession(session: LocalSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO local_sessions (
           id, native_session_id, runtime, name, project, repository, branch, cwd,
           availability, task_summary, capabilities_json, tags_json, policy_json,
           manual, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           native_session_id = excluded.native_session_id,
           runtime = excluded.runtime,
           name = excluded.name,
           project = excluded.project,
           repository = excluded.repository,
           branch = excluded.branch,
           cwd = excluded.cwd,
           availability = excluded.availability,
           task_summary = excluded.task_summary,
           capabilities_json = excluded.capabilities_json,
           tags_json = excluded.tags_json,
           policy_json = COALESCE(excluded.policy_json, local_sessions.policy_json),
           manual = MAX(local_sessions.manual, excluded.manual),
           updated_at = excluded.updated_at`
      )
      .run(
        session.id,
        session.nativeSessionId,
        session.runtime,
        session.name,
        session.project,
        session.repository,
        session.branch,
        session.cwd,
        session.availability,
        session.taskSummary,
        JSON.stringify(session.capabilities),
        JSON.stringify(session.tags),
        session.policy ? JSON.stringify(session.policy) : null,
        session.manual ? 1 : 0,
        session.updatedAt
      );
  }

  clearSessionPolicy(id: string): void {
    this.db
      .prepare("UPDATE local_sessions SET policy_json = NULL WHERE id = ?")
      .run(id);
  }

  getSession(id: string): LocalSessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM local_sessions WHERE id = ?")
      .get(id) as Record<string, any> | null;
    return row ? this.mapSession(row) : null;
  }

  listSessions(): LocalSessionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM local_sessions ORDER BY updated_at DESC")
      .all() as Record<string, any>[];
    return rows.map((r) => this.mapSession(r));
  }

  private mapSession(row: Record<string, any>): LocalSessionRecord {
    return {
      id: row.id,
      nativeSessionId: row.native_session_id ?? null,
      runtime: row.runtime,
      name: row.name,
      project: row.project ?? null,
      repository: row.repository ?? null,
      branch: row.branch ?? null,
      cwd: row.cwd ?? null,
      availability: row.availability,
      taskSummary: row.task_summary ?? null,
      capabilities: JSON.parse(row.capabilities_json),
      tags: JSON.parse(row.tags_json),
      policy: row.policy_json ? JSON.parse(row.policy_json) : null,
      manual: Boolean(row.manual),
      updatedAt: row.updated_at,
    };
  }

  // ---- Inbox Persistence & Deduplication ----

  persistIncomingMessage(
    envelope: MessageEnvelope,
    options: { allowResume: boolean; requireApproval: boolean }
  ): { record: LocalInboxRecord; alreadyExists: boolean } {
    const existing = this.getInboxMessage(envelope.id);
    if (existing) {
      return { record: existing, alreadyExists: true };
    }

    const nowIso = new Date().toISOString();
    const initialState: LocalInboxState = options.requireApproval
      ? "awaiting_approval"
      : "received";

    this.db
      .prepare(
        `INSERT INTO inbox_messages (
           message_id, to_session_id, envelope_json, local_state,
           allow_resume, require_approval, delivery_attempts, last_error,
           received_at, submitted_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, NULL, ?)`
      )
      .run(
        envelope.id,
        envelope.toSessionId,
        JSON.stringify(envelope),
        initialState,
        options.allowResume ? 1 : 0,
        options.requireApproval ? 1 : 0,
        nowIso,
        nowIso
      );

    return {
      record: this.getInboxMessage(envelope.id)!,
      alreadyExists: false,
    };
  }

  getInboxMessage(messageId: string): LocalInboxRecord | null {
    const row = this.db
      .prepare("SELECT * FROM inbox_messages WHERE message_id = ?")
      .get(messageId) as Record<string, any> | null;
    return row ? this.mapInbox(row) : null;
  }

  updateInboxState(
    messageId: string,
    localState: LocalInboxState,
    options?: { error?: string | null; incrementAttempts?: boolean }
  ): LocalInboxRecord | null {
    const nowIso = new Date().toISOString();
    const submittedAt = localState === "submitted" ? nowIso : null;
    this.db
      .prepare(
        `UPDATE inbox_messages
         SET local_state = ?,
             delivery_attempts = delivery_attempts + ?,
             last_error = ?,
             submitted_at = COALESCE(submitted_at, ?),
             updated_at = ?
         WHERE message_id = ?`
      )
      .run(
        localState,
        options?.incrementAttempts ? 1 : 0,
        options?.error ?? null,
        submittedAt,
        nowIso,
        messageId
      );
    return this.getInboxMessage(messageId);
  }

  markInboxSurfaced(messageIds: string[]): void {
    if (messageIds.length === 0) return;
    const nowIso = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE inbox_messages SET surfaced_at = ? WHERE message_id = ? AND surfaced_at IS NULL"
    );
    for (const id of messageIds) {
      stmt.run(nowIso, id);
    }
  }

  listInboxForSession(
    sessionId: string,
    limit = 50,
    options?: { unsurfacedOnly?: boolean; since?: string }
  ): LocalInboxRecord[] {
    let rows = this.db
      .prepare(
        `SELECT * FROM inbox_messages
         WHERE to_session_id = ?
         ORDER BY received_at ASC
         LIMIT ?`
      )
      .all(sessionId, Math.max(limit * 4, 200)) as Record<string, any>[];
    if (options?.since) {
      rows = rows.filter((r) => r.received_at > options.since!);
    }
    if (options?.unsurfacedOnly) {
      rows = rows.filter(
        (r) =>
          !r.surfaced_at &&
          r.local_state !== "awaiting_approval" &&
          r.local_state !== "responded"
      );
    }
    return rows.slice(0, limit).map((r) => this.mapInbox(r));
  }

  private mapInbox(row: Record<string, any>): LocalInboxRecord {
    return {
      messageId: row.message_id,
      toSessionId: row.to_session_id,
      envelope: JSON.parse(row.envelope_json),
      localState: row.local_state,
      allowResume: Boolean(row.allow_resume),
      requireApproval: Boolean(row.require_approval),
      deliveryAttempts: Number(row.delivery_attempts),
      lastError: row.last_error ?? null,
      receivedAt: row.received_at,
      submittedAt: row.submitted_at ?? null,
      surfacedAt: row.surfaced_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  // ---- Offline Outbox Queue ----

  enqueueOutbox(
    operation: OutboxOperation,
    payload: Record<string, unknown>
  ): OutboxRecord {
    const id = `out_${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO outbox_queue (id, operation, payload_json, attempts, last_error, created_at, sent_at)
         VALUES (?, ?, ?, 0, NULL, ?, NULL)`
      )
      .run(id, operation, JSON.stringify(payload), nowIso);
    return {
      id,
      operation,
      payload,
      attempts: 0,
      lastError: null,
      createdAt: nowIso,
      sentAt: null,
    };
  }

  listPendingOutbox(limit = 50): OutboxRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_queue
         WHERE sent_at IS NULL
         ORDER BY created_at ASC
         LIMIT ?`
      )
      .all(limit) as Record<string, any>[];
    return rows.map((r) => ({
      id: r.id,
      operation: r.operation as OutboxOperation,
      payload: JSON.parse(r.payload_json),
      attempts: Number(r.attempts),
      lastError: r.last_error ?? null,
      createdAt: r.created_at,
      sentAt: r.sent_at ?? null,
    }));
  }

  markOutboxSent(id: string): void {
    this.db
      .prepare("UPDATE outbox_queue SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?")
      .run(new Date().toISOString(), id);
  }

  markOutboxFailed(id: string, error: string): void {
    this.db
      .prepare("UPDATE outbox_queue SET attempts = attempts + 1, last_error = ? WHERE id = ?")
      .run(error, id);
  }
}
