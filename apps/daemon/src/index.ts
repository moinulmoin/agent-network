#!/usr/bin/env bun
import { getDefaultConfigPath, loadDaemonConfig } from "./config";
import { AgentDaemon } from "./daemon";

export * from "./config";
export * from "./store";
export * from "./daemon";

async function main() {
  const configPath = getDefaultConfigPath();
  const config = loadDaemonConfig(configPath);
  if (!config) {
    console.error(
      `No daemon configuration found at ${configPath}.\nRun 'agent-net init' or 'agent-net pair' first.`
    );
    process.exit(1);
  }

  const daemon = new AgentDaemon({ config });
  await daemon.start();

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Agent Network daemon fatal error:", err);
    process.exit(1);
  });
}
