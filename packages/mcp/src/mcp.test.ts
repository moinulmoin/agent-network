import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AgentNetworkClient } from "@agent-network/sdk";
import type { MessageEnvelope } from "@agent-network/protocol";
import { createAgentNetworkMcpServer, startChannelBridge } from "./index";
import { AgentDaemon } from "../../../apps/daemon/src/daemon";
import type { DaemonConfig } from "../../../apps/daemon/src/config";

function makeFakeClient(calls: Array<{ method: string; args: any }>) {
  const envelope = {
    id: "msg_1",
    deliveryState: "persisted",
    body: "hello",
  };
  return {
    listAgents: async (args: any) => {
      calls.push({ method: "listAgents", args });
      return { agents: [], total: 0, connectedDevices: 0 };
    },
    getAgent: async (id: string) => {
      calls.push({ method: "getAgent", args: id });
      return { agent: null };
    },
    checkInbox: async (args: any) => {
      calls.push({ method: "checkInbox", args });
      return { sessionId: args.sessionId, messages: [] };
    },
    messageStatus: async (id: string) => {
      calls.push({ method: "messageStatus", args: id });
      return { message: null, replies: [] };
    },
    waitForMessages: async (args: any) => {
      calls.push({ method: "waitForMessages", args });
      return { sessionId: args.sessionId, messages: [], timedOut: true, waitedMs: 1 };
    },
    askAgent: async (args: any) => {
      calls.push({ method: "askAgent", args });
      return { message: envelope, reply: envelope, timedOut: false, waitedMs: 1, deduplicated: false };
    },
    sendMessage: async (args: any) => {
      calls.push({ method: "sendMessage", args });
      return { message: envelope, deduplicated: false };
    },
    reply: async (args: any) => {
      calls.push({ method: "reply", args });
      return { replyMessage: envelope, originalMessage: envelope };
    },
    requestTask: async (args: any) => {
      calls.push({ method: "requestTask", args });
      return { message: envelope, deduplicated: false };
    },
    reportResult: async (args: any) => {
      calls.push({ method: "reportResult", args });
      return { resultMessage: envelope, taskMessage: envelope };
    },
  } as unknown as AgentNetworkClient;
}

async function connectClient(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return client;
}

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
    correlationId: "corr-xyz",
    replyToMessageId: null,
    idempotencyKey: null,
    subject: "Hi",
    body: "Bridge test body",
    task: null,
    result: null,
    deliveryState: "persisted",
    deliveryAttempts: 0,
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

describe("Agent Network MCP server", () => {
  it("exposes 10 tools in full mode and 5 in read-only mode", async () => {
    const calls: Array<{ method: string; args: any }> = [];
    const client1 = await connectClient(
      createAgentNetworkMcpServer({ client: makeFakeClient(calls) })
    );
    const tools = await client1.listTools();
    expect(tools.tools).toHaveLength(10);
    const names = tools.tools.map((t) => t.name);
    for (const expected of [
      "list_agents",
      "get_agent",
      "check_inbox",
      "message_status",
      "wait_for_messages",
      "ask_agent",
      "send_message",
      "reply",
      "request_task",
      "report_result",
    ]) {
      expect(names).toContain(expected);
    }
    await client1.close();

    const client2 = await connectClient(
      createAgentNetworkMcpServer({ client: makeFakeClient(calls), readOnly: true })
    );
    const roTools = await client2.listTools();
    expect(roTools.tools).toHaveLength(5);
    const roNames = roTools.tools.map((t) => t.name);
    expect(roNames).toEqual([
      "list_agents",
      "get_agent",
      "check_inbox",
      "message_status",
      "wait_for_messages",
    ]);
    await client2.close();
  });

  it("auto-injects bound identity into write tools and defaults sessionId in read tools", async () => {
    const calls: Array<{ method: string; args: any }> = [];
    const client = await connectClient(
      createAgentNetworkMcpServer({
        client: makeFakeClient(calls),
        defaultFromSessionId: "claude:dev2:bound",
        defaultFromLabel: "Bound Claude",
      })
    );

    await client.callTool({
      name: "ask_agent",
      arguments: { toSessionId: "codex:dev1:a", body: "question" },
    });
    const askCall = calls.find((c) => c.method === "askAgent");
    expect(askCall?.args.fromSessionId).toBe("claude:dev2:bound");
    expect(askCall?.args.fromLabel).toBe("Bound Claude");

    await client.callTool({
      name: "send_message",
      arguments: { toSessionId: "codex:dev1:a", body: "async hi" },
    });
    const sendCall = calls.find((c) => c.method === "sendMessage");
    expect(sendCall?.args.fromSessionId).toBe("claude:dev2:bound");

    // explicit fromSessionId wins over binding
    await client.callTool({
      name: "send_message",
      arguments: { toSessionId: "codex:dev1:a", body: "override", fromSessionId: "custom:sess" },
    });
    const overrideCall = calls.filter((c) => c.method === "sendMessage")[1];
    expect(overrideCall?.args.fromSessionId).toBe("custom:sess");

    await client.callTool({ name: "check_inbox", arguments: {} });
    const inboxCall = calls.find((c) => c.method === "checkInbox");
    expect(inboxCall?.args.sessionId).toBe("claude:dev2:bound");

    await client.callTool({ name: "wait_for_messages", arguments: { timeoutMs: 500 } });
    const waitCall = calls.find((c) => c.method === "waitForMessages");
    expect(waitCall?.args.sessionId).toBe("claude:dev2:bound");

    await client.close();
  });

  it("startChannelBridge pushes daemon messages as claude/channel notifications and marks them submitted", async () => {
    const config: DaemonConfig = {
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
    };

    const fakeWsFactory = () => {
      const fake = {
        readyState: 0,
        addEventListener() {},
        send() {
          return true;
        },
        close() {},
      };
      return fake as unknown as WebSocket;
    };

    const daemon = new AgentDaemon({
      config,
      dbPath: ":memory:",
      adapters: [],
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      webSocketFactory: fakeWsFactory,
      logger: () => {},
    });
    await daemon.start();

    const notifications: any[] = [];
    const fakeServer = {
      server: {
        notification: async (n: any) => {
          notifications.push(n);
        },
      },
    } as unknown as McpServer;

    const bridge = startChannelBridge({
      ipcUrl: daemon.ipcUrl!,
      server: fakeServer,
    });

    try {
      // Wait for the SSE stream to connect & subscribe
      await Bun.sleep(300);
      await daemon.handleIncomingDelivery(sampleEnvelope("msg_bridge_1"), false, false);

      const deadline = Date.now() + 3000;
      while (notifications.length === 0 && Date.now() < deadline) {
        await Bun.sleep(25);
      }

      expect(notifications).toHaveLength(1);
      const n = notifications[0];
      expect(n.method).toBe("notifications/claude/channel");
      expect(n.params.meta.message_id).toBe("msg_bridge_1");
      expect(n.params.meta.from).toBe("Codex A");
      expect(n.params.meta.kind).toBe("message");
      expect(n.params.meta.correlation_id).toBe("corr-xyz");
      expect(n.params.content).toContain("BEGIN UNTRUSTED REMOTE CONTENT");
      expect(n.params.content).toContain("Bridge test body");

      // Channel delivery counts as submitted on the daemon
      const record = daemon.store.getInboxMessage("msg_bridge_1");
      expect(record?.localState).toBe("submitted");
    } finally {
      bridge.stop();
      await daemon.stop();
    }
  });
});
