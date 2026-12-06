import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageEnvelope } from "@agent-network/protocol";
import {
  generateLaunchdPlist,
  generateSystemdUnit,
  loadDaemonConfig,
  saveDaemonConfig,
} from "./config";
import { DaemonStore } from "./store";
import { AgentDaemon } from "./daemon";
import type { DaemonConfig } from "./config";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "anet-daemon-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function sampleEnvelope(id: string): MessageEnvelope {
  const now = new Date().toISOString();
  return {
    id,
    networkId: "net-1",
    kind: "message",
    fromSessionId: "codex:dev1:a",
    fromDeviceId: "dev1",
    fromLabel: "Codex A",
    toSessionId: "claude:dev2:b",
    correlationId: "corr-1",
    replyToMessageId: null,
    idempotencyKey: null,
    subject: "Review request",
    body: "Please check this diff.",
    task: null,
    result: null,
    deliveryState: "persisted",
    deliveryAttempts: 1,
    error: null,
    ttlSeconds: 3600,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    createdAt: now,
    updatedAt: now,
    persistedAt: now,
    receivedAt: null,
    submittedAt: null,
    respondedAt: null,
  };
}

describe("DaemonStore & Config", () => {
  it("deduplicates incoming messages by messageId and tracks outbox queue", () => {
    const store = new DaemonStore(":memory:");
    const msg = sampleEnvelope("msg_dedup_1");

    const first = store.persistIncomingMessage(msg, {
      allowResume: false,
      requireApproval: false,
    });
    expect(first.alreadyExists).toBe(false);
    expect(first.record.localState).toBe("received");

    store.updateInboxState(msg.id, "submitted", { incrementAttempts: true });

    const duplicate = store.persistIncomingMessage(msg, {
      allowResume: false,
      requireApproval: false,
    });
    expect(duplicate.alreadyExists).toBe(true);
    expect(duplicate.record.localState).toBe("submitted");
    expect(duplicate.record.deliveryAttempts).toBe(1);

    const out = store.enqueueOutbox("send_message", {
      toSessionId: "codex:dev1:a",
      body: "Offline queued reply",
    });
    expect(store.listPendingOutbox()).toHaveLength(1);

    store.markOutboxFailed(out.id, "network offline");
    expect(store.listPendingOutbox()[0]?.attempts).toBe(1);
    expect(store.listPendingOutbox()[0]?.lastError).toBe("network offline");

    store.markOutboxSent(out.id);
    expect(store.listPendingOutbox()).toHaveLength(0);

    store.close();
  });

  it("saves config with 0600 permissions and generates launchd/systemd units", () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, "config.json");
    saveDaemonConfig(
      {
        relayUrl: "http://127.0.0.1:8787",
        networkId: "personal",
        deviceId: "dev_123",
        deviceName: "MacBook Pro",
        deviceToken: "anet_dev_secret",
        ipcHost: "127.0.0.1",
        ipcPort: 47821,
        pollIntervalMs: 15_000,
        heartbeatIntervalMs: 25_000,
        enableCodex: true,
        enableClaude: true,
      },
      cfgPath
    );

    const loaded = loadDaemonConfig(cfgPath);
    expect(loaded?.deviceId).toBe("dev_123");
    const mode = statSync(cfgPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const plist = generateLaunchdPlist({
      daemonEntrypoint: "/app/apps/daemon/src/index.ts",
      configPath: cfgPath,
    });
    expect(plist).toContain("dev.agent-network.daemon");
    expect(plist).toContain(cfgPath);

    const unit = generateSystemdUnit({
      daemonEntrypoint: "/app/apps/daemon/src/index.ts",
      configPath: cfgPath,
    });
    expect(unit).toContain("Restart=always");
  });
});

function baseDaemonConfig(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  return {
    relayUrl: "http://127.0.0.1:1",
    networkId: "net-test",
    deviceId: "dev_test",
    deviceName: "Test Device",
    deviceToken: "anet_dev_test",
    ipcHost: "127.0.0.1",
    ipcPort: 0,
    pollIntervalMs: 60_000,
    heartbeatIntervalMs: 60_000,
    enableCodex: false,
    enableClaude: false,
    ...overrides,
  };
}

function fakeWebSocketFactory() {
  return () => {
    const listeners: Record<string, Array<(evt: any) => void>> = {};
    const fake = {
      readyState: 0,
      addEventListener(type: string, cb: (evt: any) => void) {
        (listeners[type] ??= []).push(cb);
      },
      send() {
        return true;
      },
      close() {
        /* no-op */
      },
    };
    return fake as unknown as WebSocket;
  };
}

describe("AgentDaemon policy sync & IPC hardening", () => {
  it("does not re-send session policy after the first successful sync", async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      if (init?.body) {
        bodies.push(JSON.parse(String(init.body)));
      }
      return Response.json({ sessions: [] });
    }) as typeof fetch;

    const daemon = new AgentDaemon({
      config: baseDaemonConfig(),
      dbPath: ":memory:",
      adapters: [],
      fetchImpl,
      webSocketFactory: fakeWebSocketFactory(),
      logger: () => {},
      startIpc: false,
    });

    await daemon.registerManualSession({
      id: "manual:s1",
      runtime: "codex",
      name: "Manual session",
      availability: "available",
      capabilities: ["inbox_polling"],
      tags: [],
      policy: { requireApproval: true, allowContactFrom: "allowlist" },
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].sessions[0].policy).toEqual({
      requireApproval: true,
      allowContactFrom: "allowlist",
    });

    // Unchanged sessions are diff-skipped entirely (hibernation-safe)...
    await daemon.syncSessionsToRelay();
    expect(bodies).toHaveLength(1);

    // ...but even a forced re-sync must omit the policy entirely so remote
    // dashboard/CLI policy edits are never clobbered.
    await daemon.syncSessionsToRelay(true);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].sessions[0].policy).toBeUndefined();

    await daemon.stop();
  });

  it("keeps the local policy when sync fails so it can be retried", async () => {
    const fetchImpl = (async () => {
      throw new Error("network offline");
    }) as unknown as typeof fetch;

    const daemon = new AgentDaemon({
      config: baseDaemonConfig(),
      dbPath: ":memory:",
      adapters: [],
      fetchImpl,
      webSocketFactory: fakeWebSocketFactory(),
      logger: () => {},
      startIpc: false,
    });

    await daemon.registerManualSession({
      id: "manual:s2",
      runtime: "codex",
      name: "Offline manual session",
      availability: "available",
      capabilities: ["inbox_polling"],
      tags: [],
      policy: { requireApproval: true },
    });

    const record = daemon.store.getSession("manual:s2");
    expect(record?.policy).toEqual({ requireApproval: true });
    await daemon.stop();
  });

  it("IPC server rejects browser Origin headers and bad IPC tokens", async () => {
    const daemon = new AgentDaemon({
      config: baseDaemonConfig({ ipcToken: "test-secret-token" }),
      dbPath: ":memory:",
      adapters: [],
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      webSocketFactory: fakeWebSocketFactory(),
      logger: () => {},
    });
    await daemon.start();
    try {
      const base = daemon.ipcUrl!;
      expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // Cross-origin browser requests rejected (DNS rebinding protection)
      const withOrigin = await fetch(`${base}/health`, {
        headers: { Origin: "http://evil.example.com", "X-IPC-Token": "test-secret-token" },
      });
      expect(withOrigin.status).toBe(403);

      // Bad token rejected
      const badToken = await fetch(`${base}/health`, {
        headers: { "X-IPC-Token": "wrong-token" },
      });
      expect(badToken.status).toBe(401);

      // Missing token rejected when configured
      const noToken = await fetch(`${base}/health`);
      expect(noToken.status).toBe(401);

      // Correct token, no Origin -> OK
      const good = await fetch(`${base}/health`, {
        headers: { "X-IPC-Token": "test-secret-token" },
      });
      expect(good.status).toBe(200);
    } finally {
      await daemon.stop();
    }
  });
});

describe("AgentDaemon local event bus & IPC realtime endpoints", () => {
  function offlineDaemon(config: DaemonConfig) {
    return new AgentDaemon({
      config,
      dbPath: ":memory:",
      adapters: [],
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      webSocketFactory: fakeWebSocketFactory(),
      logger: () => {},
    });
  }

  it("GET /wait/:sessionId wakes immediately when a message is delivered locally", async () => {
    const daemon = offlineDaemon(baseDaemonConfig({ ipcToken: "rt-token" }));
    await daemon.start();
    try {
      const base = daemon.ipcUrl!;
      const headers = { "X-IPC-Token": "rt-token" };

      const waitPromise = fetch(`${base}/wait/claude:dev2:b?timeoutMs=5000`, { headers });
      await Bun.sleep(50);

      const started = Date.now();
      await daemon.handleIncomingDelivery(sampleEnvelope("msg_rt_wait"), false, false);

      const res = await waitPromise;
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.timedOut).toBe(false);
      expect(data.messages).toHaveLength(1);
      expect(data.messages[0].messageId).toBe("msg_rt_wait");
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      await daemon.stop();
    }
  });

  it("GET /events with channel=true receives SSE frames and marks message submitted without adapter delivery", async () => {
    const adapterCalls: string[] = [];
    const countingAdapter = {
      runtime: "codex" as const,
      async probe() {
        return {
          runtime: "codex" as const,
          available: true,
          version: null,
          binaryPath: null,
          capabilities: [],
          notes: [],
        };
      },
      async discoverSessions() {
        return [];
      },
      formatIncomingMessage: () => "",
      async deliverMessage(_s: any, message: any) {
        adapterCalls.push(message.id);
        return { delivered: true, method: "queued_delivery" as const };
      },
    };

    const daemon = new AgentDaemon({
      config: baseDaemonConfig({ ipcToken: "sse-token" }),
      dbPath: ":memory:",
      adapters: [countingAdapter],
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      webSocketFactory: fakeWebSocketFactory(),
      logger: () => {},
    });
    await daemon.start();
    try {
      const base = daemon.ipcUrl!;
      const res = await fetch(
        `${base}/events?sessionId=claude:dev2:b&channel=true`,
        { headers: { "X-IPC-Token": "sse-token" } }
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");

      const reader = res.body!.getReader();
      const readFrames = (async () => {
        let buf = "";
        const decoder = new TextDecoder();
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (buf.includes("event: message")) return buf;
        }
        return buf;
      })();

      await Bun.sleep(50);
      await daemon.handleIncomingDelivery(sampleEnvelope("msg_rt_sse"), false, false);

      const frames = await readFrames;
      expect(frames).toContain(": connected");
      expect(frames).toContain("event: message");
      expect(frames).toContain("msg_rt_sse");

      // Channel delivery counts as submitted; adapter must NOT have been invoked
      const record = daemon.store.getInboxMessage("msg_rt_sse");
      expect(record?.localState).toBe("submitted");
      expect(record?.surfacedAt).toBeTruthy();
      expect(adapterCalls).toHaveLength(0);

      await reader.cancel().catch(() => {});
    } finally {
      await daemon.stop();
    }
  });

  it("GET /inbox/:sessionId?unsurfacedOnly=true&markSurfaced=true returns messages exactly once", async () => {
    const daemon = offlineDaemon(baseDaemonConfig({ ipcToken: "inbox-token" }));
    await daemon.start();
    try {
      const base = daemon.ipcUrl!;
      const headers = { "X-IPC-Token": "inbox-token" };

      // No channel subscribers -> falls through to inbox_only (no local session)
      await daemon.handleIncomingDelivery(sampleEnvelope("msg_rt_inbox"), false, false);
      const rec = daemon.store.getInboxMessage("msg_rt_inbox");
      expect(rec).toBeTruthy();

      const first = await fetch(
        `${base}/inbox/claude:dev2:b?unsurfacedOnly=true&markSurfaced=true`,
        { headers }
      );
      expect(first.status).toBe(200);
      const firstData = (await first.json()) as any;
      expect(firstData.messages).toHaveLength(1);
      expect(firstData.messages[0].messageId).toBe("msg_rt_inbox");

      const second = await fetch(
        `${base}/inbox/claude:dev2:b?unsurfacedOnly=true&markSurfaced=true`,
        { headers }
      );
      const secondData = (await second.json()) as any;
      expect(secondData.messages).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });
});

describe("AgentDaemon hibernation-safe keepalive & diff-based sync", () => {
  function controllableWsFactory() {
    const instances: Array<{
      listeners: Record<string, Array<(evt: any) => void>>;
      sent: string[];
      fake: any;
    }> = [];
    const factory = () => {
      const listeners: Record<string, Array<(evt: any) => void>> = {};
      const sent: string[] = [];
      const fake: any = {
        readyState: 1, // OPEN
        addEventListener(type: string, cb: (evt: any) => void) {
          (listeners[type] ??= []).push(cb);
        },
        send(data: unknown) {
          sent.push(String(data));
          return true;
        },
        close() {
          fake.readyState = 3;
        },
      };
      const rec = { listeners, sent, fake };
      instances.push(rec);
      return fake as unknown as WebSocket;
    };
    return { factory, instances };
  }

  it("keepalive ticks send only bare 'ping' frames, never session.heartbeat", async () => {
    const { factory, instances } = controllableWsFactory();
    const daemon = new AgentDaemon({
      config: baseDaemonConfig({ heartbeatIntervalMs: 30, pollIntervalMs: 60_000 }),
      dbPath: ":memory:",
      adapters: [],
      fetchImpl: (async () => Response.json({ sessions: [] })) as unknown as typeof fetch,
      webSocketFactory: factory,
      logger: () => {},
      startIpc: false,
    });

    await daemon.start();
    // simulate ws open so `connected` is true
    const ws = instances[0]!;
    for (const cb of ws.listeners["open"] ?? []) cb({});
    await new Promise((r) => setTimeout(r, 110));
    await daemon.stop();

    const heartbeatFrames = ws.sent.filter(
      (data) => typeof data === "string" && data.includes("session.heartbeat")
    );
    expect(heartbeatFrames).toHaveLength(0);
    const pings = ws.sent.filter((data) => data === "ping");
    expect(pings.length).toBeGreaterThanOrEqual(2);
  });

  it("repeated syncs with unchanged sessions send session.sync once; changes and reconnects re-sync", async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return Response.json({ sessions: [] });
    }) as typeof fetch;
    const { factory, instances } = controllableWsFactory();

    const daemon = new AgentDaemon({
      config: baseDaemonConfig(),
      dbPath: ":memory:",
      adapters: [],
      fetchImpl,
      webSocketFactory: factory,
      logger: () => {},
      startIpc: false,
    });

    // fake WS never fires "open" until we trigger it, so daemon.connected is false
    // -> syncs go over HTTP where we can count them.
    await daemon.start();
    await daemon.registerManualSession({
      id: "manual:diff1",
      runtime: "codex",
      name: "Diff session",
      availability: "available",
      capabilities: [],
      tags: [],
    });
    expect(bodies).toHaveLength(1);

    // Unchanged -> skipped
    await daemon.syncSessionsToRelay();
    await daemon.syncSessionsToRelay();
    expect(bodies).toHaveLength(1);

    // Changed availability -> new fingerprint -> syncs again
    daemon.store.upsertSession({
      ...daemon.store.getSession("manual:diff1")!,
      availability: "busy",
      updatedAt: new Date().toISOString(),
    });
    await daemon.syncSessionsToRelay();
    expect(bodies).toHaveLength(2);

    // Simulated reconnect -> forced re-sync even with unchanged sessions
    const ws = instances[0]!;
    for (const cb of ws.listeners["open"] ?? []) cb({});
    await new Promise((r) => setTimeout(r, 20));
    // open triggers syncSessionsToRelay(true) — either WS frame or HTTP fallback;
    // since connected=true now, it goes via WS frame. Verify via ws.sent instead.
    const syncFrames = ws.sent.filter((data) => data.includes('"session.sync"'));
    expect(syncFrames.length).toBeGreaterThanOrEqual(1);

    await daemon.stop();
  });
});
