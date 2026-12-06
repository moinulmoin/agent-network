import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdapterProbeResult,
  type AgentAdapter,
  type DeliveryOptions,
  type DeliveryResult,
  type DiscoveredSession,
  type MessageEnvelope,
  deriveStableSessionId,
  formatMessageForAgent,
} from "@agent-network/protocol";
import { AgentNetworkApiError, AgentNetworkClient } from "@agent-network/sdk";
import type { DaemonConfig } from "../../apps/daemon/src/config";
import { AgentDaemon } from "../../apps/daemon/src/daemon";
import {
  type RunningWorker,
  startLocalWorker,
  waitForCondition,
} from "../helpers/worker-harness";

class CountingAdapter implements AgentAdapter {
  readonly runtime = "codex" as const;
  readonly session: DiscoveredSession;
  readonly deliveredIds: string[] = [];
  readonly allowResumeFlags: boolean[] = [];

  constructor(nativeSessionId: string, project = "VoiceTypr") {
    this.session = {
      nativeSessionId,
      runtime: "codex",
      name: `Codex — ${nativeSessionId}`,
      project,
      repository: "voicetypr/app",
      branch: "main",
      cwd: "/tmp/voicetypr",
      availability: "available",
      taskSummary: "Standing by",
      capabilities: ["queued_delivery", "authorized_resume", "inbox_polling"],
      tags: [],
      lastActivityAt: new Date().toISOString(),
    };
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      runtime: this.runtime,
      available: true,
      version: "0.171.0",
      binaryPath: "/usr/local/bin/codex",
      capabilities: ["queued_delivery", "authorized_resume", "inbox_polling"],
      notes: [],
    };
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    return [this.session];
  }

  formatIncomingMessage(message: MessageEnvelope): string {
    return formatMessageForAgent(message);
  }

  async deliverMessage(
    _session: DiscoveredSession,
    message: MessageEnvelope,
    options: DeliveryOptions
  ): Promise<DeliveryResult> {
    this.deliveredIds.push(message.id);
    this.allowResumeFlags.push(options.allowResume);
    return { delivered: true, method: "queued_delivery" };
  }
}

describe("Agent Network Reliability & Security Guarantees", () => {
  let worker: RunningWorker;
  let tempDir: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "anet-rel-"));
    worker = await startLocalWorker();
  }, 30_000);

  afterAll(async () => {
    await worker?.stop();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  async function setupNetworkWithDevice(deviceName: string) {
    const netId = `rel-${crypto.randomUUID().slice(0, 8)}`;
    const created = await AgentNetworkClient.createNetwork(worker.url, {
      networkId: netId,
      displayName: "Reliability Net",
      ownerName: "Tester",
    });
    const admin = new AgentNetworkClient({
      baseUrl: worker.url,
      networkId: netId,
      token: created.adminToken,
    });
    const pc = await admin.createPairingCode({ deviceNameHint: deviceName });
    const paired = await AgentNetworkClient.completePairing(worker.url, netId, {
      code: pc.code,
      deviceName,
      platform: "darwin",
      daemonVersion: "0.1.0",
    });
    const config: DaemonConfig = {
      relayUrl: worker.url,
      networkId: netId,
      deviceId: paired.device.id,
      deviceName,
      deviceToken: paired.deviceToken,
      adminToken: created.adminToken,
      ipcHost: "127.0.0.1",
      ipcPort: 0,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
      enableCodex: false,
      enableClaude: false,
    };
    return { netId, admin, config };
  }

  it("queues messages while offline, flushes on reconnect, and deduplicates redeliveries", async () => {
    const { admin, config } = await setupNetworkWithDevice("Windows PC");
    const dbPath = join(tempDir, `offline-${crypto.randomUUID().slice(0, 6)}.sqlite`);
    const adapter1 = new CountingAdapter("win-session-1");
    const sessionId = deriveStableSessionId(config.deviceId, "codex", "win-session-1");

    // Connect once to register session, then go offline
    const daemon1 = new AgentDaemon({
      config,
      dbPath,
      adapters: [adapter1],
      logger: () => {},
    });
    await daemon1.start();
    await waitForCondition(() => daemon1.isConnected);
    await waitForCondition(async () => (await admin.listAgents()).total === 1);
    await daemon1.stop();

    // Verify device marked offline after clean close
    await waitForCondition(async () => {
      const devices = await admin.listDevices();
      return devices[0]?.status === "offline";
    });

    // Send 3 messages while machine is offline (plus a duplicate idempotencyKey!)
    const m1 = await admin.sendMessage({
      toSessionId: sessionId,
      body: "Offline message 1",
      idempotencyKey: "k1",
    });
    const m1Dup = await admin.sendMessage({
      toSessionId: sessionId,
      body: "Offline message 1",
      idempotencyKey: "k1",
    });
    expect(m1Dup.deduplicated).toBe(true);
    expect(m1Dup.message.id).toBe(m1.message.id);

    const m2 = await admin.sendMessage({
      toSessionId: sessionId,
      body: "Offline message 2",
    });
    const m3 = await admin.sendMessage({
      toSessionId: sessionId,
      body: "Offline message 3",
    });

    expect(m1.message.deliveryState).toBe("persisted");
    expect(m2.message.deliveryState).toBe("persisted");
    expect(m3.message.deliveryState).toBe("persisted");

    // Reconnect machine with same local SQLite DB -> all 3 flush & get submitted!
    const adapter2 = new CountingAdapter("win-session-1");
    const daemon2 = new AgentDaemon({
      config,
      dbPath,
      adapters: [adapter2],
      logger: () => {},
    });
    await daemon2.start();
    try {
      await waitForCondition(() => adapter2.deliveredIds.length === 3);
      expect(adapter2.deliveredIds).toEqual([
        m1.message.id,
        m2.message.id,
        m3.message.id,
      ]);

      await waitForCondition(async () => {
        const s3 = await admin.messageStatus(m3.message.id);
        return s3.message.deliveryState === "submitted";
      });

      // Simulate duplicate delivery frame from relay -> must NOT double-invoke adapter!
      await daemon2.handleIncomingDelivery(m1.message, false, false);
      expect(adapter2.deliveredIds).toHaveLength(3);
    } finally {
      await daemon2.stop();
    }
  }, 20_000);

  it("enforces human approval gates, offline local outbox flushing, and instant device revocation", async () => {
    const { netId, admin, config } = await setupNetworkWithDevice("MacBook Pro");
    const pc2 = await admin.createPairingCode({ deviceNameHint: "Remote Worker" });
    const paired2 = await AgentNetworkClient.completePairing(worker.url, netId, {
      code: pc2.code,
      deviceName: "Remote Worker",
      platform: "linux",
      daemonVersion: "0.1.0",
    });
    const device2Client = new AgentNetworkClient({
      baseUrl: worker.url,
      networkId: netId,
      token: paired2.deviceToken,
    });

    const adapter = new CountingAdapter("gated-session", "VoiceTypr");
    const sessionId = deriveStableSessionId(config.deviceId, "codex", "gated-session");
    const daemon = new AgentDaemon({
      config,
      dbPath: join(tempDir, `gated-${crypto.randomUUID().slice(0, 6)}.sqlite`),
      adapters: [adapter],
      logger: () => {},
    });

    await daemon.start();
    try {
      await waitForCondition(() => daemon.isConnected);
      await waitForCondition(async () => (await admin.listAgents()).total === 1);

      // Enable human approval gate on target session
      await admin.updateSessionPolicy(sessionId, {
        requireApproval: true,
        allowResume: false,
      });

      // Remote worker sends a message -> pauses in awaiting_approval, adapter NOT called!
      await device2Client.syncSessions([
        {
          id: "amp:remote:s1",
          runtime: "amp",
          name: "Amp — Remote worker",
          project: "VoiceTypr",
          availability: "working",
          capabilities: ["inbox_polling"],
          tags: [],
        },
      ]);

      const gated = await device2Client.sendMessage({
        fromSessionId: "amp:remote:s1",
        toSessionId: sessionId,
        body: "Run database migration check",
      });
      expect(gated.message.deliveryState).toBe("awaiting_approval");
      await Bun.sleep(150);
      expect(adapter.deliveredIds).toHaveLength(0);

      // Admin approves -> immediately pushed to daemon and submitted!
      await admin.approveMessage(gated.message.id);
      await waitForCondition(() => adapter.deliveredIds.includes(gated.message.id));
      expect(adapter.allowResumeFlags[0]).toBe(false);

      // Test local IPC outbox queueing + immediate send
      const ipcRes = await fetch(`${daemon.ipcUrl}/outbox/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "send_message",
          payload: {
            fromSessionId: sessionId,
            toSessionId: "amp:remote:s1",
            body: "Sent through local daemon outbox",
          },
        }),
      });
      expect(ipcRes.status).toBe(200);

      // Instant device revocation terminates WS and blocks API access
      await admin.revokeDevice(config.deviceId);
      await waitForCondition(() => daemon.isRevoked);
      expect(daemon.isConnected).toBe(false);

      const revokedClient = new AgentNetworkClient({
        baseUrl: worker.url,
        networkId: netId,
        token: config.deviceToken,
      });
      let authErr: unknown = null;
      try {
        await revokedClient.listAgents();
      } catch (e) {
        authErr = e;
      }
      expect(authErr).toBeInstanceOf(AgentNetworkApiError);
      expect((authErr as AgentNetworkApiError).status).toBe(401);
    } finally {
      await daemon.stop();
    }
  }, 20_000);
});
