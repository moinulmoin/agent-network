import {
  type AdapterProbeResult,
  type AgentAdapter,
  type ClientWsFrame,
  type DiscoveredSession,
  type MessageEnvelope,
  ServerWsFrameSchema,
  type UpsertSessionInput,
  UpsertSessionInputSchema,
  deriveStableSessionId,
} from "@agent-network/protocol";
import { createClaudeAdapter } from "@agent-network/adapter-claude";
import { createCodexAdapter } from "@agent-network/adapter-codex";
import { AgentNetworkClient } from "@agent-network/sdk";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { DaemonConfig } from "./config";
import { getDefaultDbPath } from "./config";
import { DaemonStore, type LocalSessionRecord, type OutboxOperation } from "./store";

export interface AgentDaemonOptions {
  config: DaemonConfig;
  dbPath?: string;
  adapters?: AgentAdapter[];
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocket;
  logger?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  startIpc?: boolean;
}

const LocalRegisterSchema = UpsertSessionInputSchema.extend({
  cwd: z.string().nullable().optional(),
});

const OutboxSendBodySchema = z.object({
  operation: z.enum(["send_message", "reply", "request_task", "report_result"]),
  payload: z.record(z.string(), z.unknown()),
});

interface LocalEventSubscriber {
  id: string;
  sessionId: string | null; // null = all local sessions
  isChannel: boolean;
  onMessage: (message: MessageEnvelope) => void;
}

function timingSafeEqualString(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export class AgentDaemon {
  readonly config: DaemonConfig;
  readonly store: DaemonStore;
  readonly client: AgentNetworkClient;
  private readonly adapters: Map<string, AgentAdapter> = new Map();
  private readonly wsFactory: (url: string, headers: Record<string, string>) => WebSocket;
  private readonly log: (
    level: "info" | "warn" | "error",
    msg: string,
    data?: Record<string, unknown>
  ) => void;
  private readonly startIpc: boolean;

  private ws: WebSocket | null = null;
  private ipcServer: ReturnType<typeof Bun.serve> | null = null;
  private stopped = false;
  private revoked = false;
  private connected = false;
  private connectedAt: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastSyncedFingerprint: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private flushingOutbox = false;
  private readonly eventSubscribers = new Set<LocalEventSubscriber>();

  constructor(options: AgentDaemonOptions) {
    this.config = options.config;
    this.store = new DaemonStore(options.dbPath ?? getDefaultDbPath(options.config));
    this.client = new AgentNetworkClient({
      baseUrl: options.config.relayUrl,
      networkId: options.config.networkId,
      token: options.config.deviceToken,
      fetchImpl: options.fetchImpl,
    });
    this.startIpc = options.startIpc ?? true;

    this.log =
      options.logger ??
      ((level, msg, data) => {
        console.log(
          JSON.stringify({
            level,
            component: "daemon",
            message: msg,
            timestamp: new Date().toISOString(),
            ...data,
          })
        );
      });

    this.wsFactory =
      options.webSocketFactory ??
      ((url, headers) => {
        // Bun's WebSocket constructor accepts `{ headers }` as second argument
        const BunWS = WebSocket as unknown as new (
          url: string,
          init?: { headers?: Record<string, string> }
        ) => WebSocket;
        return new BunWS(url, { headers });
      });

    if (options.adapters) {
      for (const adapter of options.adapters) {
        this.adapters.set(adapter.runtime, adapter);
      }
    } else {
      if (options.config.enableCodex) {
        const codex = createCodexAdapter();
        this.adapters.set(codex.runtime, codex);
      }
      if (options.config.enableClaude) {
        const claude = createClaudeAdapter();
        this.adapters.set(claude.runtime, claude);
      }
    }
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get isRevoked(): boolean {
    return this.revoked;
  }

  get ipcUrl(): string | null {
    if (!this.ipcServer) return null;
    return `http://${this.config.ipcHost}:${this.ipcServer.port}`;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.revoked = false;

    if (this.startIpc) {
      this.startIpcServer();
    }

    await this.discoverAndRecordSessions();
    this.connectWebSocket();

    this.heartbeatTimer = setInterval(() => {
      if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          // "ping" is answered at the Cloudflare edge via setWebSocketAutoResponse
          // without waking the hibernated Durable Object — no frames here.
          this.ws.send("ping");
        } catch {
          // Will trigger reconnect on close
        }
      }
    }, this.config.heartbeatIntervalMs);

    this.pollTimer = setInterval(() => {
      void this.discoverAndSync().catch((err) => {
        this.log("warn", "session_discovery_failed", { error: String(err) });
      });
    }, this.config.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "Daemon stopping");
      } catch {
        // Ignore close error
      }
      this.ws = null;
    }
    this.connected = false;
    if (this.ipcServer) {
      this.ipcServer.stop(true);
      this.ipcServer = null;
    }
    this.eventSubscribers.clear();
    this.store.close();
  }

  async probeAdapters(): Promise<AdapterProbeResult[]> {
    const results: AdapterProbeResult[] = [];
    for (const adapter of this.adapters.values()) {
      results.push(await adapter.probe());
    }
    return results;
  }

  async discoverAndRecordSessions(): Promise<LocalSessionRecord[]> {
    const nowIso = new Date().toISOString();

    for (const adapter of this.adapters.values()) {
      try {
        const discovered = await adapter.discoverSessions();
        for (const item of discovered) {
          const id = deriveStableSessionId(
            this.config.deviceId,
            item.runtime,
            item.nativeSessionId
          );
          this.store.upsertSession({
            id,
            nativeSessionId: item.nativeSessionId,
            runtime: item.runtime,
            name: item.name,
            project: item.project,
            repository: item.repository,
            branch: item.branch,
            cwd: item.cwd,
            availability: item.availability,
            taskSummary: item.taskSummary,
            capabilities: item.capabilities,
            tags: item.tags,
            policy: null,
            manual: false,
            updatedAt: nowIso,
          });
        }
      } catch (err) {
        this.log("warn", "adapter_discovery_error", {
          runtime: adapter.runtime,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return this.store.listSessions();
  }

  async registerManualSession(
    input: UpsertSessionInput & { cwd?: string | null }
  ): Promise<LocalSessionRecord> {
    const parsed = LocalRegisterSchema.parse(input);
    const record: LocalSessionRecord = {
      id: parsed.id,
      nativeSessionId: parsed.nativeSessionId ?? null,
      runtime: parsed.runtime,
      name: parsed.name,
      project: parsed.project ?? null,
      repository: parsed.repository ?? null,
      branch: parsed.branch ?? null,
      cwd: parsed.cwd ?? null,
      availability: parsed.availability,
      taskSummary: parsed.taskSummary ?? null,
      capabilities: parsed.capabilities,
      tags: parsed.tags,
      policy: parsed.policy ?? null,
      manual: true,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertSession(record);
    await this.syncSessionsToRelay();
    return record;
  }

  async discoverAndSync(): Promise<LocalSessionRecord[]> {
    const sessions = await this.discoverAndRecordSessions();
    await this.syncSessionsToRelay();
    return sessions;
  }

  async syncSessionsToRelay(force = false): Promise<void> {
    const sessions = this.store.listSessions();
    if (sessions.length === 0) return;

    const payload: UpsertSessionInput[] = sessions.map((s) => ({
      id: s.id,
      nativeSessionId: s.nativeSessionId,
      runtime: s.runtime,
      name: s.name,
      project: s.project,
      repository: s.repository,
      branch: s.branch,
      availability: s.availability,
      taskSummary: s.taskSummary,
      capabilities: s.capabilities,
      tags: s.tags,
      policy: s.policy ?? undefined,
    }));

    // Diff-based hibernation-safe sync: once policies are cleared locally after
    // the first successful sync, the steady-state payload has policy stripped,
    // so fingerprint that effective payload. Unchanged sessions never wake the DO.
    const effectivePayload = payload.map((entry) => ({ ...entry, policy: undefined }));
    const fingerprint = JSON.stringify(
      [...effectivePayload].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    );
    if (!force && this.lastSyncedFingerprint === fingerprint) return;

    // Once a session's initial policy has been synced to the relay, ownership
    // of the policy moves to the relay (dashboard/CLI edits); clearing the local
    // copy ensures periodic syncs never clobber remote policy updates.
    const clearSyncedPolicies = () => {
      for (const s of sessions) {
        if (s.policy) {
          this.store.clearSessionPolicy(s.id);
        }
      }
    };

    if (this.connected && this.sendWsFrame({ type: "session.sync", sessions: payload })) {
      clearSyncedPolicies();
      this.lastSyncedFingerprint = fingerprint;
      return;
    }

    try {
      await this.client.syncSessions(payload);
      clearSyncedPolicies();
      this.lastSyncedFingerprint = fingerprint;
    } catch (err) {
      this.log("warn", "http_session_sync_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private sendWsFrame(frame: ClientWsFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private connectWebSocket(): void {
    if (this.stopped || this.revoked) return;

    const url = this.client.getWebSocketUrl(false);
    const ws = this.wsFactory(url, {
      Authorization: `Bearer ${this.config.deviceToken}`,
    });
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.connected = true;
      this.connectedAt = new Date().toISOString();
      this.reconnectAttempts = 0;
      this.log("info", "ws_connected", {
        networkId: this.config.networkId,
        deviceId: this.config.deviceId,
      });
      this.lastSyncedFingerprint = null;
      void this.syncSessionsToRelay(true);
      void this.flushOutbox();
    });

    ws.addEventListener("message", (event) => {
      const data = typeof event.data === "string" ? event.data : "";
      if (!data || data === "pong") return;
      void this.handleServerFrame(data).catch((err) => {
        this.log("error", "ws_frame_handler_error", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    ws.addEventListener("close", (event) => {
      this.connected = false;
      this.connectedAt = null;
      if (this.ws === ws) {
        this.ws = null;
      }
      if (event.code === 4003) {
        this.revoked = true;
        this.log("error", "device_revoked", { reason: event.reason });
        return;
      }
      this.log("warn", "ws_closed", {
        code: event.code,
        reason: event.reason,
      });
      this.scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      this.log("warn", "ws_error", {});
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const baseDelay = Math.min(30_000, 500 * 2 ** this.reconnectAttempts);
    const jitter = Math.floor(Math.random() * 250);
    this.reconnectAttempts++;
    const delayMs = baseDelay + jitter;
    this.log("info", "ws_reconnect_scheduled", {
      attempt: this.reconnectAttempts,
      delayMs,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, delayMs);
  }

  private async handleServerFrame(rawText: string): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return;
    }

    const parsed = ServerWsFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.log("warn", "unknown_ws_frame", { rawText: rawText.slice(0, 200) });
      return;
    }

    const frame = parsed.data;
    switch (frame.type) {
      case "welcome":
        this.log("info", "relay_welcome", {
          networkId: frame.networkId,
          deviceId: frame.deviceId,
        });
        break;
      case "device.revoked":
        this.revoked = true;
        this.log("error", "device_revoked_frame", { reason: frame.reason });
        break;
      case "message.deliver":
        await this.handleIncomingDelivery(
          frame.message,
          frame.allowResume,
          frame.requireApproval
        );
        break;
      case "error":
        this.log("warn", "relay_error_frame", {
          code: frame.code,
          message: frame.message,
        });
        break;
      default:
        break;
    }
  }

  async handleIncomingDelivery(
    message: MessageEnvelope,
    allowResume: boolean,
    requireApproval: boolean
  ): Promise<void> {
    // 1. Persist first & deduplicate by messageId
    const { record, alreadyExists } = this.store.persistIncomingMessage(message, {
      allowResume,
      requireApproval,
    });

    if (alreadyExists) {
      // Never double-submit to native runtimes; re-ACK our persisted milestone!
      if (record.localState === "submitted" || record.localState === "responded") {
        this.sendOrQueueAck(message.id, "submitted");
        return;
      }
      if (record.localState === "awaiting_approval" && requireApproval) {
        this.sendOrQueueAck(message.id, "awaiting_approval");
        return;
      }
      if (record.localState === "inbox_only") {
        this.sendOrQueueAck(message.id, "received");
        return;
      }
    }

    // 2. Immediately ACK Stage 2: Received
    this.sendOrQueueAck(message.id, "received");

    // 3. Respect approval gate
    if (requireApproval) {
      this.store.updateInboxState(message.id, "awaiting_approval");
      this.sendOrQueueAck(message.id, "awaiting_approval", {
        reason: "Waiting for human approval before native agent submission",
      });
      return;
    }

    // 3.5 Live local subscribers (SSE channels / waiters) get first shot at the message;
    // a connected channel consumer counts as successful delivery and avoids
    // spawning a duplicate headless native invocation.
    const { channelDelivered } = this.emitLocalIncoming(message);
    if (channelDelivered > 0) {
      this.store.updateInboxState(message.id, "submitted", { incrementAttempts: true });
      this.store.markInboxSurfaced([message.id]);
      this.sendOrQueueAck(message.id, "submitted");
      return;
    }

    // 4. Find local session & runtime adapter
    const localSession = this.store.getSession(message.toSessionId);
    if (!localSession) {
      this.store.updateInboxState(message.id, "inbox_only", {
        error: "Target session not registered locally; retained in inbox",
      });
      return;
    }

    const adapter = this.adapters.get(localSession.runtime);
    if (!adapter || !localSession.nativeSessionId) {
      // Generic MCP / inbox-polling session — keep in durable inbox
      this.store.updateInboxState(message.id, "inbox_only");
      return;
    }

    const discoveredView: DiscoveredSession = {
      nativeSessionId: localSession.nativeSessionId,
      runtime: localSession.runtime,
      name: localSession.name,
      project: localSession.project,
      repository: localSession.repository,
      branch: localSession.branch,
      cwd: localSession.cwd,
      availability: localSession.availability,
      taskSummary: localSession.taskSummary,
      capabilities: localSession.capabilities,
      tags: localSession.tags,
      lastActivityAt: localSession.updatedAt,
    };

    try {
      const result = await adapter.deliverMessage(discoveredView, message, {
        allowResume,
        cwd: localSession.cwd,
      });

      if (result.delivered) {
        this.store.updateInboxState(message.id, "submitted", {
          incrementAttempts: true,
        });
        this.sendOrQueueAck(message.id, "submitted");

        // If native runtime produced an immediate reply body, publish Stage 4: Responded
        if (result.replyBody && result.replyBody.trim().length > 0) {
          this.store.updateInboxState(message.id, "responded");
          await this.sendOrQueueOutbox("reply", {
            messageId: message.id,
            fromSessionId: localSession.id,
            body: result.replyBody.trim(),
            idempotencyKey: `auto-reply:${message.id}`,
          });
        }
      } else if (result.method === "inbox_polling") {
        // Honest fallback: session didn't allow resume or isn't live; stay in inbox
        this.store.updateInboxState(message.id, "inbox_only", {
          incrementAttempts: true,
          error: result.error ?? null,
        });
      } else {
        this.store.updateInboxState(message.id, "failed", {
          incrementAttempts: true,
          error: result.error ?? "Delivery failed",
        });
        if (
          !this.sendWsFrame({
            type: "message.ack_failed",
            messageId: message.id,
            error: result.error ?? "Delivery failed",
            retryable: Boolean(result.retryable),
          })
        ) {
          this.store.enqueueOutbox("ack", {
            messageId: message.id,
            state: "failed",
            error: result.error ?? "Delivery failed",
          });
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.store.updateInboxState(message.id, "failed", {
        incrementAttempts: true,
        error: errMsg,
      });
      this.sendWsFrame({
        type: "message.ack_failed",
        messageId: message.id,
        error: errMsg,
        retryable: true,
      });
    }
  }

  subscribeToEvents(sub: Omit<LocalEventSubscriber, "id">): () => void {
    const subscriber: LocalEventSubscriber = {
      id: crypto.randomUUID(),
      ...sub,
    };
    this.eventSubscribers.add(subscriber);
    return () => {
      this.eventSubscribers.delete(subscriber);
    };
  }

  emitLocalIncoming(message: MessageEnvelope): { notified: number; channelDelivered: number } {
    let notified = 0;
    let channelDelivered = 0;
    for (const sub of [...this.eventSubscribers]) {
      if (sub.sessionId !== null && sub.sessionId !== message.toSessionId) continue;
      notified++;
      if (sub.isChannel) channelDelivered++;
      try {
        sub.onMessage(message);
      } catch {
        // A broken subscriber must never affect delivery or other subscribers
      }
    }
    return { notified, channelDelivered };
  }

  sendOrQueueAck(
    messageId: string,
    state: "received" | "awaiting_approval" | "submitted",
    details?: { reason?: string }
  ): void {
    const frame: ClientWsFrame =
      state === "received"
        ? { type: "message.ack_received", messageId }
        : state === "submitted"
          ? { type: "message.ack_submitted", messageId }
          : {
              type: "message.awaiting_approval",
              messageId,
              reason: details?.reason,
            };

    if (!this.sendWsFrame(frame)) {
      this.store.enqueueOutbox("ack", {
        messageId,
        state,
        reason: details?.reason,
      });
    }
  }

  async sendOrQueueOutbox(
    operation: OutboxOperation,
    payload: Record<string, unknown>
  ): Promise<{ queued: boolean; outboxId: string; result?: unknown }> {
    const rec = this.store.enqueueOutbox(operation, payload);
    if (this.connected) {
      try {
        const result = await this.executeOutboxItem(operation, payload);
        this.store.markOutboxSent(rec.id);
        return { queued: false, outboxId: rec.id, result };
      } catch (err) {
        this.store.markOutboxFailed(
          rec.id,
          err instanceof Error ? err.message : String(err)
        );
        return { queued: true, outboxId: rec.id };
      }
    }
    return { queued: true, outboxId: rec.id };
  }

  async flushOutbox(): Promise<number> {
    if (this.flushingOutbox) return 0;
    this.flushingOutbox = true;
    let flushed = 0;
    try {
      const pending = this.store.listPendingOutbox(100);
      for (const item of pending) {
        try {
          await this.executeOutboxItem(item.operation, item.payload);
          this.store.markOutboxSent(item.id);
          flushed++;
        } catch (err) {
          this.store.markOutboxFailed(
            item.id,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    } finally {
      this.flushingOutbox = false;
    }
    return flushed;
  }

  private async executeOutboxItem(
    operation: OutboxOperation,
    payload: Record<string, unknown>
  ): Promise<unknown> {
    switch (operation) {
      case "send_message":
        return this.client.sendMessage(payload as any);
      case "reply":
        return this.client.reply(payload as any);
      case "request_task":
        return this.client.requestTask(payload as any);
      case "report_result":
        return this.client.reportResult(payload as any);
      case "ack":
        return this.client.ackMessage(
          String(payload.messageId),
          payload.state as any,
          {
            error: typeof payload.error === "string" ? payload.error : undefined,
            reason: typeof payload.reason === "string" ? payload.reason : undefined,
          }
        );
    }
  }

  private startIpcServer(): void {
    const daemon = this;
    this.ipcServer = Bun.serve({
      hostname: this.config.ipcHost,
      port: this.config.ipcPort,
      async fetch(req) {
        // Refuse cross-origin browser requests / DNS-rebinding attacks:
        // browsers always send Origin on cross-origin fetches, and a malicious
        // website cannot reach the loopback IPC server without one.
        if (req.headers.has("origin")) {
          return Response.json({ error: "FORBIDDEN" }, { status: 403 });
        }
        if (
          daemon.config.ipcHost === "127.0.0.1" ||
          daemon.config.ipcHost === "localhost"
        ) {
          const host = req.headers.get("host");
          if (host && !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
            return Response.json({ error: "FORBIDDEN" }, { status: 403 });
          }
        }

        if (daemon.config.ipcToken) {
          const provided = req.headers.get("X-IPC-Token");
          if (!provided || !timingSafeEqualString(provided, daemon.config.ipcToken)) {
            return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
          }
        }

        const url = new URL(req.url);
        try {
          if (req.method === "GET" && url.pathname === "/health") {
            return Response.json({
              ok: true,
              connected: daemon.connected,
              revoked: daemon.revoked,
              connectedAt: daemon.connectedAt,
              networkId: daemon.config.networkId,
              deviceId: daemon.config.deviceId,
              deviceName: daemon.config.deviceName,
              sessionsCount: daemon.store.listSessions().length,
              pendingOutboxCount: daemon.store.listPendingOutbox(1000).length,
            });
          }

          if (req.method === "GET" && url.pathname === "/sessions") {
            return Response.json({ sessions: daemon.store.listSessions() });
          }

          if (req.method === "POST" && url.pathname === "/sessions/register") {
            const body = await req.json();
            const session = await daemon.registerManualSession(body as any);
            return Response.json({ session }, { status: 201 });
          }

          if (req.method === "POST" && url.pathname === "/sessions/discover") {
            const sessions = await daemon.discoverAndSync();
            return Response.json({ sessions });
          }

          if (req.method === "GET" && url.pathname === "/adapters") {
            const probes = await daemon.probeAdapters();
            return Response.json({ adapters: probes });
          }

          const inboxMatch = url.pathname.match(/^\/inbox\/(.+)$/);
          if (req.method === "GET" && inboxMatch) {
            const sessionId = decodeURIComponent(inboxMatch[1]!);
            const limit = url.searchParams.get("limit")
              ? Number(url.searchParams.get("limit"))
              : 50;
            const messages = daemon.store.listInboxForSession(sessionId, limit, {
              unsurfacedOnly: url.searchParams.get("unsurfacedOnly") === "true",
              since: url.searchParams.get("since") ?? undefined,
            });
            if (url.searchParams.get("markSurfaced") === "true") {
              daemon.store.markInboxSurfaced(messages.map((m) => m.messageId));
            }
            return Response.json({ sessionId, messages });
          }

          const waitMatch = url.pathname.match(/^\/wait\/(.+)$/);
          if (req.method === "GET" && waitMatch) {
            const sessionId = decodeURIComponent(waitMatch[1]!);
            const timeoutMs = Math.min(
              25_000,
              Math.max(100, Number(url.searchParams.get("timeoutMs")) || 20_000)
            );
            const since = url.searchParams.get("since") ?? undefined;
            const unsurfacedOnly = url.searchParams.get("unsurfacedOnly") === "true";
            const markSurfaced = url.searchParams.get("markSurfaced") === "true";
            const limit = url.searchParams.get("limit")
              ? Number(url.searchParams.get("limit"))
              : 50;
            const startedAt = Date.now();

            const queryLocal = () =>
              daemon.store.listInboxForSession(sessionId, limit, {
                unsurfacedOnly,
                since,
              });

            let messages = queryLocal();
            if (messages.length === 0) {
              await new Promise<void>((resolveWait) => {
                let settled = false;
                const finish = () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  unsubscribe();
                  req.signal.removeEventListener("abort", finish);
                  resolveWait();
                };
                const unsubscribe = daemon.subscribeToEvents({
                  sessionId,
                  isChannel: false,
                  onMessage: () => finish(),
                });
                const timer = setTimeout(finish, timeoutMs);
                req.signal.addEventListener("abort", finish);
              });
              messages = queryLocal();
            }

            if (markSurfaced && messages.length > 0) {
              daemon.store.markInboxSurfaced(messages.map((m) => m.messageId));
            }
            return Response.json({
              sessionId,
              messages,
              timedOut: messages.length === 0,
              waitedMs: Date.now() - startedAt,
            });
          }

          if (req.method === "GET" && url.pathname === "/events") {
            const sessionFilter = url.searchParams.get("sessionId");
            const isChannel = url.searchParams.get("channel") === "true";
            const replay = url.searchParams.get("replay") === "true";

            let unsubscribe: (() => void) | null = null;
            let keepalive: ReturnType<typeof setInterval> | null = null;

            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                const encoder = new TextEncoder();
                const send = (chunk: string) => {
                  try {
                    controller.enqueue(encoder.encode(chunk));
                  } catch {
                    // stream already closed
                  }
                };
                send(": connected\n\n");

                if (replay) {
                  const sessions = sessionFilter
                    ? [sessionFilter]
                    : daemon.store.listSessions().map((sess) => sess.id);
                  const replayedIds: string[] = [];
                  for (const sid of sessions) {
                    const unsurfaced = daemon.store.listInboxForSession(sid, 50, {
                      unsurfacedOnly: true,
                    });
                    for (const rec of unsurfaced) {
                      replayedIds.push(rec.messageId);
                      send(`event: message\ndata: ${JSON.stringify(rec.envelope)}\n\n`);
                    }
                  }
                  if (replayedIds.length > 0) {
                    daemon.store.markInboxSurfaced(replayedIds);
                    if (isChannel) {
                      for (const id of replayedIds) {
                        daemon.store.updateInboxState(id, "submitted", {
                          incrementAttempts: true,
                        });
                        daemon.sendOrQueueAck(id, "submitted");
                      }
                    }
                  }
                }

                unsubscribe = daemon.subscribeToEvents({
                  sessionId: sessionFilter,
                  isChannel,
                  onMessage: (message) => {
                    send(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
                  },
                });

                keepalive = setInterval(() => send(": keepalive\n\n"), 15_000);

                const cleanup = () => {
                  if (keepalive) clearInterval(keepalive);
                  keepalive = null;
                  unsubscribe?.();
                  unsubscribe = null;
                  try {
                    controller.close();
                  } catch {
                    // already closed
                  }
                };
                req.signal.addEventListener("abort", cleanup, { once: true });
              },
              cancel() {
                if (keepalive) clearInterval(keepalive);
                keepalive = null;
                unsubscribe?.();
                unsubscribe = null;
              },
            });

            return new Response(stream, {
              headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
              },
            });
          }

          if (req.method === "POST" && url.pathname === "/outbox/send") {
            const body = OutboxSendBodySchema.parse(await req.json());
            const result = await daemon.sendOrQueueOutbox(
              body.operation,
              body.payload
            );
            return Response.json(result, { status: result.queued ? 202 : 200 });
          }

          return Response.json({ error: "NOT_FOUND" }, { status: 404 });
        } catch (err) {
          return Response.json(
            {
              error: "IPC_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
            { status: 400 }
          );
        }
      },
    });
    this.log("info", "ipc_listening", {
      host: this.config.ipcHost,
      port: this.ipcServer.port,
    });
  }
}
