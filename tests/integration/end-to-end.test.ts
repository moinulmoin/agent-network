import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentNetworkMcpServer } from "@agent-network/mcp";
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
import { loadDaemonConfig } from "../../apps/daemon/src/config";
import { AgentDaemon } from "../../apps/daemon/src/daemon";
import {
  type RunningWorker,
  startLocalWorker,
  waitForCondition,
} from "../helpers/worker-harness";

class MockRuntimeAdapter implements AgentAdapter {
  readonly runtime: DiscoveredSession["runtime"];
  readonly sessions: DiscoveredSession[];
  readonly deliveries: Array<{ session: DiscoveredSession; message: MessageEnvelope; options: DeliveryOptions }> = [];
  private readonly responder?: (msg: MessageEnvelope) => string | undefined;

  constructor(
    runtime: DiscoveredSession["runtime"],
    sessions: DiscoveredSession[],
    responder?: (msg: MessageEnvelope) => string | undefined
  ) {
    this.runtime = runtime;
    this.sessions = sessions;
    this.responder = responder;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      runtime: this.runtime,
      available: true,
      version: "test-1.0",
      binaryPath: `/usr/local/bin/${this.runtime}`,
      capabilities: ["queued_delivery", "authorized_resume", "inbox_polling"],
      notes: ["mock adapter"],
    };
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    return this.sessions;
  }

  formatIncomingMessage(message: MessageEnvelope): string {
    return formatMessageForAgent(message);
  }

  async deliverMessage(
    session: DiscoveredSession,
    message: MessageEnvelope,
    options: DeliveryOptions
  ): Promise<DeliveryResult> {
    this.deliveries.push({ session, message, options });
    const replyBody = this.responder?.(message);
    return {
      delivered: true,
      method: options.allowResume ? "authorized_resume" : "queued_delivery",
      replyBody,
    };
  }
}

describe("Agent Network End-to-End Integration", () => {
  let worker: RunningWorker;
  let tempDir: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "anet-e2e-"));
    worker = await startLocalWorker();
  }, 30_000);

  afterAll(async () => {
    await worker?.stop();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("connects two real daemons via Cloudflare Worker DO, runs CLI + MCP + cross-agent review flow", async () => {
    const netId = `e2e-${crypto.randomUUID().slice(0, 8)}`;
    const cfgA = join(tempDir, "machine-a.json");
    const cfgB = join(tempDir, "machine-b.json");

    // 1. Initialize network & pair Machine A via CLI
    const initOut: string[] = [];
    const initCode = await runCli(
      [
        "init",
        "--url",
        worker.url,
        "--network",
        netId,
        "--name",
        "Personal Network",
        "--device",
        "MacBook Pro",
        "--config",
        cfgA,
        "--json",
      ],
      { stdout: (s) => initOut.push(s), stderr: (s) => console.error(s) }
    );
    expect(initCode).toBe(0);
    const configA = loadDaemonConfig(cfgA)!;
    expect(configA.adminToken).toBeTruthy();

    // 2. Mint pairing code via CLI and pair Machine B
    const pcOut: string[] = [];
    expect(
      await runCli(["pairing-code", "--hint", "Linux VPS", "--config", cfgA, "--json"], {
        stdout: (s) => pcOut.push(s),
        stderr: (s) => console.error(s),
      })
    ).toBe(0);
    const pairingCode = JSON.parse(pcOut.join("\n")).code as string;

    const pairOut: string[] = [];
    expect(
      await runCli(
        [
          "pair",
          "--url",
          worker.url,
          "--network",
          netId,
          "--code",
          pairingCode,
          "--device",
          "Linux VPS",
          "--config",
          cfgB,
          "--json",
        ],
        { stdout: (s) => pairOut.push(s), stderr: (s) => console.error(s) }
      )
    ).toBe(0);
    const configB = loadDaemonConfig(cfgB)!;

    // 3. Start both real daemons with Codex/Claude on Machine A and Hermes on Machine B
    const nowIso = new Date().toISOString();
    const codexAdapter = new MockRuntimeAdapter("codex", [
      {
        nativeSessionId: "codex-vt-backend",
        runtime: "codex",
        name: "Codex — VoiceTypr backend",
        project: "VoiceTypr",
        repository: "voicetypr/app",
        branch: "feat/dictation",
        cwd: "/tmp/voicetypr",
        availability: "working",
        taskSummary: "Implementing dictation improvements",
        capabilities: ["queued_delivery", "authorized_resume", "inbox_polling"],
        tags: ["backend"],
        lastActivityAt: nowIso,
      },
    ]);
    const claudeAdapter = new MockRuntimeAdapter(
      "claude-code",
      [
        {
          nativeSessionId: "claude-vt-review",
          runtime: "claude-code",
          name: "Claude Code — VoiceTypr review",
          project: "VoiceTypr",
          repository: "voicetypr/app",
          branch: "feat/dictation",
          cwd: "/tmp/voicetypr",
          availability: "available",
          taskSummary: "Ready for code review",
          capabilities: ["authorized_resume", "inbox_polling"],
          tags: ["reviewer"],
          lastActivityAt: nowIso,
        },
      ],
      (msg) => `Reviewed "${msg.subject ?? "request"}": LGTM, buffer checks look clean.`
    );

    const daemonA = new AgentDaemon({
      config: { ...configA, ipcPort: 0 },
      dbPath: join(tempDir, "daemon-a.sqlite"),
      adapters: [codexAdapter, claudeAdapter],
      logger: () => {},
    });
    const daemonB = new AgentDaemon({
      config: { ...configB, ipcPort: 0 },
      dbPath: join(tempDir, "daemon-b.sqlite"),
      adapters: [],
      logger: () => {},
    });

    await daemonA.start();
    await daemonB.start();

    try {
      await waitForCondition(() => daemonA.isConnected && daemonB.isConnected);

      // Register Hermes session on Linux VPS via daemonB
      await daemonB.registerManualSession({
        id: "hermes:vps:main",
        runtime: "hermes",
        name: "Hermes — Main assistant",
        project: "Personal",
        availability: "available",
        taskSummary: "Monitoring assigned tasks",
        capabilities: ["inbox_polling"],
        tags: ["assistant"],
      });

      const codexSessionId = deriveStableSessionId(
        configA.deviceId,
        "codex",
        "codex-vt-backend"
      );
      const claudeSessionId = deriveStableSessionId(
        configA.deviceId,
        "claude-code",
        "claude-vt-review"
      );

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

      // Wait until all 3 sessions are synced to Cloudflare DO
      await waitForCondition(async () => {
        const res = await clientA.listAgents();
        return res.total === 3;
      });

      // Authorize resume on Claude session so it responds automatically
      await clientA.updateSessionPolicy(claudeSessionId, { allowResume: true });

      // 4. Codex sends review request to Claude -> delivered over WS -> auto-replied!
      const sent = await clientA.sendMessage({
        fromSessionId: codexSessionId,
        toSessionId: claudeSessionId,
        subject: "VoiceTypr dictation PR",
        body: "Please review my streaming dictation ring buffer implementation.",
      });

      await waitForCondition(async () => {
        const st = await clientA.messageStatus(sent.message.id);
        return st.message.deliveryState === "responded";
      });

      const finalStatus = await clientA.messageStatus(sent.message.id);
      expect(finalStatus.message.persistedAt).toBeTruthy();
      expect(finalStatus.message.receivedAt).toBeTruthy();
      expect(finalStatus.message.submittedAt).toBeTruthy();
      expect(finalStatus.message.respondedAt).toBeTruthy();
      expect(finalStatus.replies).toHaveLength(1);
      expect(finalStatus.replies[0]?.body).toContain("LGTM");
      expect(claudeAdapter.deliveries).toHaveLength(1);
      expect(claudeAdapter.deliveries[0]?.options.allowResume).toBe(true);

      // 5. Test @agent-network/mcp end-to-end with official MCP Client
      const mcpServer = createAgentNetworkMcpServer({
        client: clientB,
        defaultFromSessionId: "hermes:vps:main",
        defaultFromLabel: "Hermes",
      });
      const mcpClient = new Client({ name: "test-mcp-client", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([
        mcpServer.connect(serverTransport),
        mcpClient.connect(clientTransport),
      ]);

      const tools = await mcpClient.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        "ask_agent",
        "check_inbox",
        "get_agent",
        "list_agents",
        "message_status",
        "reply",
        "report_result",
        "request_task",
        "send_message",
        "wait_for_messages",
      ]);

      // Hermes uses MCP `list_agents` to find VoiceTypr agents
      const listRes = await mcpClient.callTool({
        name: "list_agents",
        arguments: { project: "VoiceTypr" },
      });
      const listJson = JSON.parse((listRes.content as any)[0].text);
      expect(listJson.total).toBe(2);

      // Hermes uses MCP `request_task` to ask Codex for release readiness
      const taskRes = await mcpClient.callTool({
        name: "request_task",
        arguments: {
          toSessionId: codexSessionId,
          task: {
            title: "Release readiness check",
            instructions: "Confirm tests and dictation latency benchmarks before release.",
            priority: "high",
            acceptanceCriteria: ["All unit tests pass"],
          },
        },
      });
      const taskJson = JSON.parse((taskRes.content as any)[0].text);
      const taskMsgId = taskJson.message.id as string;

      // Codex reports structured result via CLI `report-result`
      const cliOut: string[] = [];
      const cliCode = await runCli(
        [
          "report-result",
          taskMsgId,
          "--from",
          codexSessionId,
          "--status",
          "completed",
          "--summary",
          "Dictation tests green; latency p95 is 42ms. Ready for release.",
          "--config",
          cfgA,
          "--json",
        ],
        { stdout: (s) => cliOut.push(s), stderr: (s) => console.error(s) }
      );
      expect(cliCode).toBe(0);

      // Hermes checks status via MCP `message_status`
      const statusRes = await mcpClient.callTool({
        name: "message_status",
        arguments: { messageId: taskMsgId },
      });
      const statusJson = JSON.parse((statusRes.content as any)[0].text);
      expect(statusJson.message.deliveryState).toBe("responded");
      expect(statusJson.replies[0]?.result?.status).toBe("completed");

      await mcpClient.close();
      await mcpServer.close();
    } finally {
      await daemonA.stop();
      await daemonB.stop();
    }
  }, 25_000);
});
