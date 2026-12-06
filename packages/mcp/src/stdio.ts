#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgentNetworkClient } from "@agent-network/sdk";
import { createAgentNetworkMcpServer, startChannelBridge } from "./index";

interface LocalConfig {
  relayUrl?: string;
  networkId?: string;
  deviceToken?: string;
  adminToken?: string;
  ipcHost?: string;
  ipcPort?: number;
  ipcToken?: string;
}

function loadFallbackConfig(): LocalConfig {
  const configPath =
    process.env.AGENT_NETWORK_CONFIG ||
    join(homedir(), ".agent-network", "config.json");
  try {
    return JSON.parse(readFileSync(configPath, "utf8")) as LocalConfig;
  } catch {
    return {};
  }
}

function parseFlags(argv: string[]): { flags: Map<string, string | boolean> } {
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { flags };
}

async function main() {
  const { flags } = parseFlags(process.argv.slice(2));
  const fileConfig = loadFallbackConfig();
  const baseUrl =
    process.env.AGENT_NETWORK_URL || fileConfig.relayUrl || "http://127.0.0.1:8787";
  const networkId = process.env.AGENT_NETWORK_ID || fileConfig.networkId;
  const token =
    process.env.AGENT_NETWORK_TOKEN ||
    fileConfig.deviceToken ||
    fileConfig.adminToken;

  if (!networkId || !token) {
    console.error(
      "agent-network-mcp: missing AGENT_NETWORK_ID and AGENT_NETWORK_TOKEN (or ~/.agent-network/config.json)"
    );
    process.exit(1);
  }

  const sessionId =
    (typeof flags.get("session") === "string" ? (flags.get("session") as string) : undefined) ||
    process.env.AGENT_NETWORK_SESSION_ID ||
    undefined;
  const readOnly =
    flags.has("readonly") || process.env.AGENT_NETWORK_READONLY === "true";
  const enableClaudeChannel =
    flags.has("channel") || process.env.AGENT_NETWORK_CHANNEL === "true";

  const client = new AgentNetworkClient({ baseUrl, networkId, token });
  const server = createAgentNetworkMcpServer({
    client,
    defaultFromSessionId: sessionId,
    defaultFromLabel: process.env.AGENT_NETWORK_LABEL || undefined,
    readOnly,
    enableClaudeChannel,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  let bridge: { stop: () => void } | null = null;
  if (enableClaudeChannel) {
    const ipcHost = fileConfig.ipcHost || "127.0.0.1";
    const ipcPort = fileConfig.ipcPort || 47821;
    bridge = startChannelBridge({
      ipcUrl: `http://${ipcHost}:${ipcPort}`,
      ipcToken: fileConfig.ipcToken,
      sessionId,
      server,
      logger: (msg) => console.error(msg),
    });
  }

  const shutdown = () => {
    bridge?.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdin.on("end", shutdown);
}

main().catch((err) => {
  console.error("agent-network-mcp fatal error:", err);
  process.exit(1);
});
