import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentNetworkMcpServer } from "@agent-network/mcp";
import { deriveStableSessionId, SendMessageOutputSchema } from "@agent-network/protocol";
import { AgentNetworkClient } from "@agent-network/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebSocket } from "ws";
import { AgentDaemon } from "../../apps/daemon/src/daemon";
import { DaemonConfigSchema } from "../../apps/daemon/src/config";
import { createCodexAdapter, defaultCommandRunner } from "../../packages/adapter-codex/src";
import { startLocalWorker, waitForCondition } from "../helpers/worker-harness";

interface CodexEvent {
  id?: number;
  method?: string;
  error?: { message: string };
  result?: { thread?: { id: string } };
  params?: {
    threadId?: string;
    item?: { type: string; content?: { type: string; text?: string }[] };
  };
}

test.skipIf(process.env.ANET_REAL_CODEX !== "1")(
  "MCP send pushes a user message into a real Codex thread without --resume or inbox polling",
  async () => {
    const binary = Bun.which("codex");
    if (!binary) throw new Error("This opt-in smoke test requires the Codex CLI on PATH");

    // Keep the socket path short and isolate all Codex state and provider credentials.
    const home = mkdtempSync("/tmp/anet-codex-");
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: { message: "Model calls are disabled in this test" } }, { status: 401 }),
    });
    writeFileSync(join(home, "config.toml"), `
model_provider = "anet_smoke"

[model_providers.anet_smoke]
name = "Agent Network smoke test"
base_url = "${new URL("/v1", provider.url).href}"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
    };
    const socket = join(home, "app-server-control", "app-server-control.sock");
    const codex = Bun.spawn([binary, "app-server", "--listen", "unix://"], {
      cwd: home, env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    let observer: WebSocket | undefined;
    let worker: Awaited<ReturnType<typeof startLocalWorker>> | undefined;
    let daemon: AgentDaemon | undefined;
    let server: ReturnType<typeof createAgentNetworkMcpServer> | undefined;
    let mcp: Client | undefined;
    try {
      await waitForCondition(() => existsSync(socket));
      observer = new WebSocket(`ws+unix://${socket}:/`);
      const peer = observer;
      const events: CodexEvent[] = [];
      peer.on("message", (data) => events.push(JSON.parse(data.toString()) as CodexEvent));
      await new Promise<void>((resolve, reject) => {
        peer.once("open", resolve);
        peer.on("error", reject);
      });
      let nextId = 0;
      const rpc = async (method: string, params: object) => {
        const id = ++nextId;
        peer.send(JSON.stringify({ id, method, params }));
        await waitForCondition(() => events.some((event) => event.id === id));
        const response = events.find((event) => event.id === id);
        if (!response?.result || response.error) {
          throw new Error(`${method}: ${response?.error?.message ?? "missing result"}`);
        }
        return response.result;
      };
      await rpc("initialize", {
        clientInfo: { name: "agent-network-smoke", version: "0.1" },
        capabilities: { experimentalApi: true },
      });
      peer.send(JSON.stringify({ method: "initialized" }));
      const { thread } = await rpc("thread/start", {
        cwd: home, approvalPolicy: "never", sandbox: "read-only", ephemeral: false,
      });
      if (!thread) throw new Error("Codex did not start a test thread");

      // A fresh thread needs its first turn before it has a discoverable rollout file.
      await rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Initialize the smoke-test thread.", text_elements: [] }] });
      await waitForCondition(() => events.some((event) => event.method === "turn/completed" && event.params?.threadId === thread.id));

      worker = await startLocalWorker();
      const networkId = `native-${crypto.randomUUID().slice(0, 8)}`;
      const { adminToken } = await AgentNetworkClient.createNetwork(worker.url, {
        networkId, displayName: "Native smoke test", ownerName: "Test",
      });
      const admin = new AgentNetworkClient({ baseUrl: worker.url, networkId, token: adminToken });
      const { code } = await admin.createPairingCode();
      const { device, deviceToken } = await AgentNetworkClient.completePairing(worker.url, networkId, {
        code, deviceName: "Test machine", platform: process.platform, daemonVersion: "0.1.0",
      });
      const client = new AgentNetworkClient({ baseUrl: worker.url, networkId, token: deviceToken });
      const adapter = createCodexAdapter({
        binary, codexHome: home, enableGitLookup: false,
        runner: (command, args, options) =>
          defaultCommandRunner(command, args, {
            ...options,
            env: { ...env, CODEX_HOME: undefined, ...options?.env },
          }),
      });
      daemon = new AgentDaemon({
        config: DaemonConfigSchema.parse({
          relayUrl: worker.url, networkId, deviceId: device.id, deviceName: device.name, deviceToken,
        }),
        adapters: [adapter],
        dbPath: ":memory:",
        startIpc: false,
        logger: () => {},
      });
      await daemon.start();
      const targetId = deriveStableSessionId(device.id, "codex", thread.id);
      const sourceId = "smoke-sender";
      await daemon.registerManualSession({
        id: sourceId, runtime: "mcp-generic", name: "MCP sender", availability: "available",
        capabilities: ["inbox_polling"], tags: [],
      });
      await waitForCondition(async () => {
        const { agents } = await client.listAgents();
        return [sourceId, targetId].every((id) => agents.some((agent) => agent.id === id));
      });
      expect((await client.getAgent(targetId)).agent.policy.allowResume).toBe(false);

      server = createAgentNetworkMcpServer({ client, defaultFromSessionId: sourceId });
      mcp = new Client({ name: "smoke-sender", version: "0.1" });
      const [fromClient, fromServer] = InMemoryTransport.createLinkedPair();
      await server.connect(fromServer);
      await mcp.connect(fromClient);

      const body = `Agent Network push smoke test ${crypto.randomUUID()}`;
      const sent = await mcp.callTool({ name: "send_message", arguments: { toSessionId: targetId, body } });
      const { message } = SendMessageOutputSchema.parse(JSON.parse((sent.content as { text: string }[])[0]!.text));
      await waitForCondition(() => events.some((event) =>
        event.method === "item/completed" && event.params?.threadId === thread.id &&
        event.params.item?.type === "userMessage" &&
        event.params.item.content?.some((item) => item.type === "text" && item.text?.includes(body) && item.text.includes(message.id)),
      ));
      await waitForCondition(async () => (await client.messageStatus(message.id)).message.deliveryState === "submitted");
    } finally {
      await mcp?.close();
      await server?.close();
      await daemon?.stop();
      await worker?.stop();
      observer?.terminate();
      if (codex.exitCode === null) codex.kill("SIGKILL");
      await codex.exited;
      await provider.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  },
  45_000,
);
