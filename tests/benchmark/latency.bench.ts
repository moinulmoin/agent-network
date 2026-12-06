import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createAgentNetworkMcpServer,
  startChannelBridge,
} from "@agent-network/mcp";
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
import { AgentNetworkClient } from "@agent-network/sdk";
import { runCli } from "../../apps/cli/src/index";
import { saveDaemonConfig, type DaemonConfig } from "../../apps/daemon/src/config";
import { AgentDaemon } from "../../apps/daemon/src/daemon";
import { startLocalWorker, waitForCondition } from "../helpers/worker-harness";

interface Stats {
  name: string;
  samples: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  targetP50Ms: number;
  pass: boolean;
}

function summarize(name: string, values: number[], targetP50Ms: number): Stats {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
  const p50Ms = Number(pick(0.5).toFixed(2));
  const p95Ms = Number(pick(0.95).toFixed(2));
  const maxMs = Number(sorted[sorted.length - 1]!.toFixed(2));
  return {
    name,
    samples: sorted.length,
    p50Ms,
    p95Ms,
    maxMs,
    targetP50Ms,
    pass: p50Ms <= targetP50Ms,
  };
}

class InstantReplyAdapter implements AgentAdapter {
  readonly runtime = "codex" as const;
  readonly session: DiscoveredSession;

  constructor(nativeSessionId: string) {
    this.session = {
      nativeSessionId,
      runtime: "codex",
      name: `Bench ${nativeSessionId}`,
      project: "BenchProject",
      repository: null,
      branch: "main",
      cwd: "/tmp",
      availability: "available",
      taskSummary: "Benchmark responder",
      capabilities: ["queued_delivery", "inbox_polling"],
      tags: ["bench"],
      lastActivityAt: new Date().toISOString(),
    };
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      runtime: this.runtime,
      available: true,
      version: "bench",
      binaryPath: "/bin/true",
      capabilities: ["queued_delivery", "inbox_polling"],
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
    _options: DeliveryOptions
  ): Promise<DeliveryResult> {
    return {
      delivered: true,
      method: "queued_delivery",
      replyBody: `ack:${message.body}`,
    };
  }
}

const ITERATIONS = Number(process.env.BENCH_ITERATIONS || "15");

async function main(): Promise<void> {
  const tempDir = mkdtempSync(join(tmpdir(), "anet-bench-"));
  const worker = await startLocalWorker();

  let daemonA: AgentDaemon | null = null;
  let daemonB: AgentDaemon | null = null;
  let bridgeStop: (() => void) | null = null;

  try {
    const netId = `bench-${crypto.randomUUID().slice(0, 8)}`;
    const created = await AgentNetworkClient.createNetwork(worker.url, {
      networkId: netId,
      displayName: "Benchmark Network",
      ownerName: "Bench",
    });
    const admin = new AgentNetworkClient({
      baseUrl: worker.url,
      networkId: netId,
      token: created.adminToken,
    });

    const pair = async (name: string): Promise<DaemonConfig> => {
      const pc = await admin.createPairingCode({ deviceNameHint: name });
      const paired = await AgentNetworkClient.completePairing(worker.url, netId, {
        code: pc.code,
        deviceName: name,
        platform: "darwin",
        daemonVersion: "0.1.0",
      });
      return {
        relayUrl: worker.url,
        networkId: netId,
        deviceId: paired.device.id,
        deviceName: name,
        deviceToken: paired.deviceToken,
        ipcHost: "127.0.0.1",
        ipcPort: 0,
        ipcToken: `ipc_${crypto.randomUUID().replace(/-/g, "")}`,
        pollIntervalMs: 60_000,
        heartbeatIntervalMs: 60_000,
        enableCodex: false,
        enableClaude: false,
      };
    };

    const configA = await pair("Machine-A");
    const configB = await pair("Machine-B");

    const responderAdapter = new InstantReplyAdapter("responder-native-1");
    daemonA = new AgentDaemon({
      config: configA,
      dbPath: join(tempDir, "a.sqlite"),
      adapters: [],
      logger: () => {},
    });
    daemonB = new AgentDaemon({
      config: configB,
      dbPath: join(tempDir, "b.sqlite"),
      adapters: [responderAdapter],
      logger: () => {},
    });

    await daemonA.start();
    await daemonB.start();
    await waitForCondition(() => daemonA!.isConnected && daemonB!.isConnected, 8000);

    // Register sessions on A for wait/channel/hook benchmarks
    const senderSessionId = `${configA.deviceId}:sender`;
    const waitSessionId = `${configA.deviceId}:waiter`;
    const channelSessionId = `${configA.deviceId}:claude-channel`;
    const hookNativeId = "claude-hook-native-1";
    const hookSessionId = deriveStableSessionId(configA.deviceId, "claude-code", hookNativeId);

    for (const [id, runtime] of [
      [senderSessionId, "mcp-generic"],
      [waitSessionId, "mcp-generic"],
      [channelSessionId, "claude-code"],
      [hookSessionId, "claude-code"],
    ] as const) {
      await daemonA.registerManualSession({
        id,
        nativeSessionId: id === hookSessionId ? hookNativeId : null,
        runtime,
        name: id,
        availability: "available",
        capabilities: ["inbox_polling"],
        tags: [],
      });
    }

    const responderSessionId = deriveStableSessionId(
      configB.deviceId,
      "codex",
      "responder-native-1"
    );
    await waitForCondition(async () => {
      const { agents } = await admin.listAgents();
      return agents.some((a) => a.id === responderSessionId);
    }, 5000);

    const clientA = new AgentNetworkClient({
      baseUrl: worker.url,
      networkId: netId,
      token: configA.deviceToken,
    });
    const clientB = new AgentNetworkClient({
      baseUrl: worker.url,
      networkId: netId,
      token: configB.deviceToken,
    });

    // Save configA with actual bound ipcPort for the CLI hook benchmark
    const actualIpcPortA = Number(new URL(daemonA.ipcUrl!).port);
    const cfgPathA = join(tempDir, "config-a.json");
    saveDaemonConfig({ ...configA, ipcPort: actualIpcPortA }, cfgPathA);

    // ---- 1. Relay wait_for_messages wakeup latency ----
    const waitLatencies: number[] = [];
    let cursor = new Date().toISOString();
    for (let i = 0; i < ITERATIONS + 2; i++) {
      const waitPromise = clientA.waitForMessages({
        sessionId: waitSessionId,
        since: cursor,
        timeoutMs: 5000,
      });
      await Bun.sleep(15);
      const t0 = performance.now();
      await clientB.sendMessage({
        toSessionId: waitSessionId,
        fromSessionId: responderSessionId,
        body: `wait-ping-${i}`,
      });
      const res = await waitPromise;
      const elapsed = performance.now() - t0;
      if (res.messages.length === 0) throw new Error("wait_for_messages timed out unexpectedly");
      cursor = res.nextCursor ?? res.messages[res.messages.length - 1]!.createdAt;
      if (i >= 2) waitLatencies.push(elapsed);
    }

    // ---- 2. Relay ask_agent 1-call round-trip (send -> WS push -> reply -> ask wakes) ----
    const askLatencies: number[] = [];
    for (let i = 0; i < ITERATIONS + 2; i++) {
      const t0 = performance.now();
      const res = await clientA.askAgent({
        toSessionId: responderSessionId,
        fromSessionId: senderSessionId,
        body: `q-${i}`,
        timeoutMs: 5000,
      });
      const elapsed = performance.now() - t0;
      if (!res.reply || res.reply.body !== `ack:q-${i}`) {
        throw new Error(`ask_agent unexpected reply: ${JSON.stringify(res)}`);
      }
      if (res.message.deliveryState !== "responded") {
        throw new Error(`ask_agent expected responded state, got ${res.message.deliveryState}`);
      }
      if (i >= 2) askLatencies.push(elapsed);
    }

    // ---- 3. End-to-end live push into Claude Code Channel (send -> DO -> WS -> Daemon -> SSE -> MCP notification) ----
    const mcpServer = createAgentNetworkMcpServer({
      client: clientA,
      defaultFromSessionId: channelSessionId,
      enableClaudeChannel: true,
    });
    const mcpClient = new Client({ name: "bench-claude", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    let pendingChannelResolve: ((id: string) => void) | null = null;
    mcpClient.fallbackNotificationHandler = async (notif) => {
      if (notif.method === "notifications/claude/channel") {
        const meta = (notif.params as { meta?: Record<string, string> } | undefined)?.meta;
        pendingChannelResolve?.(meta?.message_id ?? "");
      }
    };
    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    const bridge = startChannelBridge({
      ipcUrl: daemonA.ipcUrl!,
      ipcToken: configA.ipcToken,
      sessionId: channelSessionId,
      server: mcpServer,
    });
    bridgeStop = bridge.stop;
    await bridge.connected;
    await Bun.sleep(20);

    const channelLatencies: number[] = [];
    for (let i = 0; i < ITERATIONS + 2; i++) {
      const received = new Promise<string>((resolve) => {
        pendingChannelResolve = resolve;
      });
      const t0 = performance.now();
      const sent = await clientB.sendMessage({
        toSessionId: channelSessionId,
        fromSessionId: responderSessionId,
        body: `channel-push-${i}`,
      });
      const gotId = await received;
      const elapsed = performance.now() - t0;
      if (gotId !== sent.message.id) {
        throw new Error(`channel pushed wrong id: ${gotId} !== ${sent.message.id}`);
      }
      if (i >= 2) channelLatencies.push(elapsed);
    }
    bridge.stop();
    bridgeStop = null;
    await mcpClient.close();
    await mcpServer.close();

    // ---- 4. Local daemon IPC /wait wakeup latency ----
    const ipcWaitLatencies: number[] = [];
    for (let i = 0; i < ITERATIONS + 2; i++) {
      const ipcPromise = fetch(
        `${daemonA.ipcUrl}/wait/${encodeURIComponent(waitSessionId)}?timeoutMs=5000&unsurfacedOnly=true&markSurfaced=true`,
        { headers: { "X-IPC-Token": configA.ipcToken! } }
      ).then((r) => r.json() as Promise<{ messages: unknown[]; timedOut: boolean }>);
      await Bun.sleep(15);
      const t0 = performance.now();
      await clientB.sendMessage({
        toSessionId: waitSessionId,
        fromSessionId: responderSessionId,
        body: `ipc-wait-${i}`,
      });
      const res = await ipcPromise;
      const elapsed = performance.now() - t0;
      if (res.timedOut || res.messages.length === 0) {
        throw new Error("local IPC /wait timed out unexpectedly");
      }
      if (i >= 2) ipcWaitLatencies.push(elapsed);
    }

    // ---- 5. Claude Code hook (`agent-net hook claude`) execution latency ----
    const hookLatencies: number[] = [];
    for (let i = 0; i < ITERATIONS + 2; i++) {
      await clientB.sendMessage({
        toSessionId: hookSessionId,
        fromSessionId: responderSessionId,
        body: `hook-msg-${i}`,
      });
      await waitForCondition(
        () =>
          daemonA!.store.listInboxForSession(hookSessionId, 10, { unsurfacedOnly: true })
            .length > 0,
        3000,
        5
      );
      const out: string[] = [];
      const t0 = performance.now();
      const code = await runCli(["hook", "claude", "--config", cfgPathA], {
        stdin: JSON.stringify({
          session_id: hookNativeId,
          hook_event_name: "PostToolUse",
        }),
        stdout: (s) => out.push(s),
        stderr: () => {},
      });
      const elapsed = performance.now() - t0;
      if (code !== 0 || out.length === 0) {
        throw new Error(`hook claude failed or returned empty: code=${code}`);
      }
      if (i >= 2) hookLatencies.push(elapsed);
    }

    const results: Stats[] = [
      summarize("Relay wait_for_messages wakeup", waitLatencies, 100),
      summarize("Relay ask_agent 1-call round-trip", askLatencies, 100),
      summarize("End-to-end Claude Channel push", channelLatencies, 300),
      summarize("Local daemon IPC /wait wakeup", ipcWaitLatencies, 100),
      summarize("Claude hook (agent-net hook claude)", hookLatencies, 50),
    ];

    console.log("\n=== Agent Network Latency Benchmark ===");
    console.log(
      `${"Benchmark".padEnd(38)} ${"N".padStart(3)}  ${"p50".padStart(8)}  ${"p95".padStart(8)}  ${"max".padStart(8)}  ${"target".padStart(9)}  status`
    );
    console.log("-".repeat(88));
    for (const r of results) {
      console.log(
        `${r.name.padEnd(38)} ${String(r.samples).padStart(3)}  ${(r.p50Ms + "ms").padStart(8)}  ${(r.p95Ms + "ms").padStart(8)}  ${(r.maxMs + "ms").padStart(8)}  ${("<=" + r.targetP50Ms + "ms").padStart(9)}  ${r.pass ? "PASS" : "FAIL"}`
      );
    }
    console.log("");

    const failed = results.filter((r) => !r.pass);
    if (failed.length > 0) {
      console.error(`Benchmark failed ${failed.length} target(s).`);
      process.exitCode = 1;
    }
  } finally {
    bridgeStop?.();
    await daemonA?.stop();
    await daemonB?.stop();
    await worker.stop();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
