import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const DaemonConfigSchema = z.object({
  relayUrl: z.string().url(),
  networkId: z.string().min(1),
  deviceId: z.string().min(1),
  deviceName: z.string().min(1),
  deviceToken: z.string().min(1),
  adminToken: z.string().min(1).optional(),
  dataDir: z.string().min(1).optional(),
  ipcHost: z.string().default("127.0.0.1"),
  ipcPort: z.number().int().min(0).max(65535).default(47821),
  ipcToken: z.string().min(1).optional(),
  pollIntervalMs: z.number().int().min(1000).default(15_000),
  heartbeatIntervalMs: z.number().int().min(5000).default(25_000),
  enableCodex: z.boolean().default(true),
  enableClaude: z.boolean().default(true),
});
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

export function getDefaultConfigDir(): string {
  return process.env.AGENT_NETWORK_HOME || join(homedir(), ".agent-network");
}

export function getDefaultConfigPath(): string {
  return (
    process.env.AGENT_NETWORK_CONFIG ||
    join(getDefaultConfigDir(), "config.json")
  );
}

export function getDefaultDbPath(config?: Partial<DaemonConfig>): string {
  const dir = config?.dataDir || getDefaultConfigDir();
  return join(dir, "daemon.sqlite");
}

export function loadDaemonConfig(configPath = getDefaultConfigPath()): DaemonConfig | null {
  if (!existsSync(configPath)) return null;
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  return DaemonConfigSchema.parse(raw);
}

export function saveDaemonConfig(
  config: DaemonConfig,
  configPath = getDefaultConfigPath()
): void {
  const validated = DaemonConfigSchema.parse(config);
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Ignore on filesystems that don't support chmod
  }
}

export function getDefaultMachineName(): string {
  const host = hostname().replace(/\.local$/i, "");
  return host || `${platform()}-machine`;
}

export function generateLaunchdPlist(options: {
  bunPath?: string;
  daemonEntrypoint: string;
  configPath?: string;
  logDir?: string;
}): string {
  const bunPath = options.bunPath ?? process.execPath;
  const configPath = options.configPath ?? getDefaultConfigPath();
  const logDir = options.logDir ?? join(getDefaultConfigDir(), "logs");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.agent-network.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bunPath}</string>
    <string>run</string>
    <string>${options.daemonEntrypoint}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENT_NETWORK_CONFIG</key>
    <string>${configPath}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${join(logDir, "daemon.out.log")}</string>
  <key>StandardErrorPath</key>
  <string>${join(logDir, "daemon.err.log")}</string>
</dict>
</plist>
`;
}

export function generateSystemdUnit(options: {
  bunPath?: string;
  daemonEntrypoint: string;
  configPath?: string;
}): string {
  const bunPath = options.bunPath ?? process.execPath;
  const configPath = options.configPath ?? getDefaultConfigPath();
  return `[Unit]
Description=Agent Network Local Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${bunPath} run ${options.daemonEntrypoint}
Environment=AGENT_NETWORK_CONFIG=${configPath}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
}
