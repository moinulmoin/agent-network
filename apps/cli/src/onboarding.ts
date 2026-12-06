import { execFile } from "node:child_process";
import { homedir, platform as osPlatform } from "node:os";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { generateClaudeMcpConfig } from "@agent-network/adapter-claude";
import { generateCodexMcpConfig } from "@agent-network/adapter-codex";
import { AgentNetworkClient } from "@agent-network/sdk";
import {
  type DaemonConfig,
  generateLaunchdPlist,
  generateSystemdUnit,
  loadDaemonConfig,
} from "../../daemon/src/config";
import { getBoolFlag, getStringFlag } from "./args";
import { buildClaudeHooksConfig, mergeClaudeHooksIntoSettings } from "./hooks";
import type { CliContext, CliIo } from "./index";

export interface SetupEnv {
  homeDir?: string;
  platform?: NodeJS.Platform;
  which?: (bin: string) => string | null;
  exec?: (
    cmd: string[],
    opts?: { cwd?: string; stdin?: string }
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export async function readMaskedSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  process.stderr.write(prompt);
  return new Promise((resolvePromise) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let buf = "";
    const cleanup = () => {
      stdin.setRawMode?.(wasRaw ?? false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
    };
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        const ch = String.fromCharCode(byte);
        if (ch === "\r" || ch === "\n") {
          cleanup();
          resolvePromise(buf);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          resolvePromise("");
          return;
        }
        if (ch === "\u007f") {
          buf = buf.slice(0, -1);
          continue;
        }
        buf += ch;
      }
    };
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

function defaultExec(
  cmd: string[],
  opts?: { cwd?: string; stdin?: string }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      cmd[0]!,
      cmd.slice(1),
      { cwd: opts?.cwd, timeout: 120_000 },
      (error, stdout, stderr) => {
        resolvePromise({
          exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      }
    ).stdin?.end(opts?.stdin);
  });
}

function defaultWhich(bin: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function makeClient(cfg: DaemonConfig, useAdmin: boolean, fetchImpl?: typeof fetch): AgentNetworkClient {
  const token = useAdmin && cfg.adminToken ? cfg.adminToken : cfg.deviceToken;
  return new AgentNetworkClient({
    baseUrl: cfg.relayUrl,
    networkId: cfg.networkId,
    token,
    fetchImpl,
  });
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

interface DoctorReport {
  ok: boolean;
  configPath: string;
  paired: boolean;
  relay: {
    url: string;
    networkId: string;
    reachable: boolean;
    authenticated: boolean;
    protocolVersion: string | null;
    error: string | null;
  } | null;
  device: { id: string; name: string } | null;
  daemon: {
    running: boolean;
    connected: boolean | null;
    ipcUrl: string | null;
    error: string | null;
  };
  adapters: Array<{ runtime: string; available: boolean; version: string | null }> | null;
  self: { sessionId: string | null; source: "flag" | "env" | null; registered: boolean | null };
  localSessions: Array<{ id: string; runtime: string; name: string }>;
  nextSteps: string[];
}

export async function runDoctorCommand(ctx: CliContext): Promise<number> {
  const { io, flags, configPath, asJson, useAdmin } = ctx;

  const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((_res, rej) => setTimeout(() => rej(new Error("timeout")), ms)),
    ]);

  const report: DoctorReport = {
    ok: false,
    configPath,
    paired: false,
    relay: null,
    device: null,
    daemon: { running: false, connected: null, ipcUrl: null, error: null },
    adapters: null,
    self: { sessionId: null, source: null, registered: null },
    localSessions: [],
    nextSteps: [],
  };

  const cfg = loadDaemonConfig(configPath);
  const fetchFn = io.fetchImpl ?? fetch;
  report.paired = Boolean(cfg?.deviceToken && cfg?.networkId && cfg?.relayUrl);

  if (!cfg) {
    report.nextSteps.push(
      "Pair this machine first: bun run cli pair --url <relay> --network <id> --code <ANET-code from network owner>"
    );
  } else {
    report.device = { id: cfg.deviceId, name: cfg.deviceName };
    report.relay = {
      url: cfg.relayUrl,
      networkId: cfg.networkId,
      reachable: false,
      authenticated: false,
      protocolVersion: null,
      error: null,
    };
    const client = makeClient(cfg, useAdmin, io.fetchImpl);
    try {
      const health = await withTimeout(client.health(), 3000);
      report.relay.reachable = Boolean(health?.ok);
      report.relay.protocolVersion = health?.protocolVersion ?? null;
    } catch (err) {
      report.relay.error = err instanceof Error ? err.message : String(err);
    }
    if (report.relay.reachable) {
      try {
        await withTimeout(client.listAgents({ limit: 1 }), 3000);
        report.relay.authenticated = true;
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 403) {
          report.relay.authenticated = false;
          report.relay.error = "credentials rejected (401/403); re-pair or check token";
        } else {
          report.relay.error = err instanceof Error ? err.message : String(err);
        }
      }
    }

    const ipcBase = `http://${cfg.ipcHost}:${cfg.ipcPort}`;
    report.daemon.ipcUrl = ipcBase;
    try {
      const headers: Record<string, string> = {};
      if (cfg.ipcToken) headers["X-IPC-Token"] = cfg.ipcToken;
      const res = await fetchFn(`${ipcBase}/health`, {
        headers,
        signal: AbortSignal.timeout(800),
      });
      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown>;
        report.daemon.running = true;
        report.daemon.connected = Boolean(data.connected);
      } else {
        report.daemon.error = `IPC health returned HTTP ${res.status}`;
      }
    } catch (err) {
      report.daemon.error = err instanceof Error ? err.message : String(err);
    }

    if (report.daemon.running) {
      try {
        const headers: Record<string, string> = {};
        if (cfg.ipcToken) headers["X-IPC-Token"] = cfg.ipcToken;
        const [adaptersRes, sessionsRes] = await Promise.all([
          fetchFn(`${ipcBase}/adapters`, { headers, signal: AbortSignal.timeout(1500) }),
          fetchFn(`${ipcBase}/sessions`, { headers, signal: AbortSignal.timeout(1500) }),
        ]);
        if (adaptersRes.ok) {
          const data = (await adaptersRes.json()) as {
            adapters?: Array<{ runtime: string; available: boolean; version: string | null }>;
          };
          report.adapters = (data.adapters ?? []).map((a) => ({
            runtime: a.runtime,
            available: a.available,
            version: a.version,
          }));
        }
        if (sessionsRes.ok) {
          const data = (await sessionsRes.json()) as {
            sessions?: Array<{ id: string; runtime: string; name: string }>;
          };
          report.localSessions = (data.sessions ?? [])
            .slice(0, 20)
            .map((sess) => ({ id: sess.id, runtime: sess.runtime, name: sess.name }));
        }
      } catch {
        // adapters/sessions stay null/empty
      }
    }

    const flagSession = getStringFlag(flags, "session");
    const envSession = process.env.AGENT_NETWORK_SESSION_ID;
    if (flagSession) {
      report.self = { sessionId: flagSession, source: "flag", registered: null };
    } else if (envSession) {
      report.self = { sessionId: envSession, source: "env", registered: null };
    }
    if (report.self.sessionId && report.relay.authenticated) {
      try {
        await withTimeout(client.getAgent(report.self.sessionId), 3000);
        report.self.registered = true;
      } catch (err) {
        const status = (err as { status?: number })?.status;
        report.self.registered = status === 404 ? false : null;
      }
    }

    if (!report.paired) {
      report.nextSteps.push(
        "Config exists but is incomplete; re-run: bun run cli pair --url <relay> --network <id> --code <ANET-code from network owner>"
      );
    }
    if (!report.relay.reachable) {
      report.nextSteps.push(
        `Relay ${cfg.relayUrl} is unreachable (${report.relay.error ?? "no response"}). Check the URL, network access, and that the Worker is deployed.`
      );
    } else if (!report.relay.authenticated) {
      report.nextSteps.push(
        "Relay reachable but credentials were rejected. Re-pair this device: bun run cli pair --url " +
          cfg.relayUrl +
          " --network " +
          cfg.networkId +
          " --code <new ANET-code>"
      );
    }
    if (!report.daemon.running) {
      report.nextSteps.push("Start the local daemon: bun run cli daemon start");
    }
    if (!report.self.sessionId) {
      const hint =
        report.localSessions.length > 0
          ? `Match your native thread in localSessions (${report.localSessions.slice(0, 3).map((x) => x.id).join(", ")}${report.localSessions.length > 3 ? ", …" : ""}), or`
          : "";
      report.nextSteps.push(
        `No self session configured. ${hint} register an inbox-only identity: bun run cli register --id inbox-${crypto.randomUUID().slice(0, 8)} --runtime mcp-generic --name "<label>" — then export AGENT_NETWORK_SESSION_ID=<id>`
      );
    } else if (report.self.registered === false) {
      report.nextSteps.push(
        `Session '${report.self.sessionId}' is not registered on the relay. Register it: bun run cli register --id ${report.self.sessionId} --runtime mcp-generic --name "<label>"`
      );
    }
    report.nextSteps.push(
      "Wire your client: bun run cli mcp-config --agent claude --session <id> (add --channel for live push) or bun run cli mcp-config --agent codex --session <id>",
      "Claude Code hook fallback: bun run cli hooks-config --agent claude"
    );

    report.ok = report.paired && report.relay.reachable && report.relay.authenticated;
  }

  if (asJson) {
    io.stdout(JSON.stringify(report, null, 2));
  } else {
    const check = (ok: boolean | null, label: string) =>
      `${ok === null ? "-" : ok ? "✓" : "✗"} ${label}`;
    const lines: string[] = [`Agent Network doctor — ${configPath}`];
    lines.push(
      check(report.paired, `paired${report.device ? ` as ${report.device.name} (${report.device.id})` : ""}`)
    );
    if (report.relay) {
      lines.push(
        check(
          report.relay.reachable,
          `relay ${report.relay.url}/${report.relay.networkId} reachable${report.relay.protocolVersion ? ` (protocol v${report.relay.protocolVersion})` : ""}`
        )
      );
      lines.push(check(report.relay.authenticated, "credentials accepted"));
    }
    lines.push(
      check(
        report.daemon.running,
        `daemon running${report.daemon.running ? ` (connected=${report.daemon.connected})` : report.daemon.error ? ` — ${report.daemon.error}` : ""}`
      )
    );
    if (report.adapters) {
      for (const a of report.adapters) {
        lines.push(check(a.available, `adapter ${a.runtime}${a.version ? ` v${a.version}` : ""}`));
      }
    }
    lines.push(
      check(
        report.self.sessionId ? report.self.registered : null,
        `self session ${report.self.sessionId ?? "(none configured)"}${report.self.source ? ` [${report.self.source}]` : ""}`
      )
    );
    if (report.localSessions.length > 0) {
      lines.push(`  local sessions: ${report.localSessions.map((x) => x.id).join(", ")}`);
    }
    lines.push("", "Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`  - ${step}`);
    }
    io.stdout(lines.join("\n"));
  }
  return report.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
// invite
// ---------------------------------------------------------------------------

export async function runInviteCommand(ctx: CliContext): Promise<number> {
  const { io, flags, configPath, output } = ctx;
  const cfg = loadDaemonConfig(configPath);
  if (!cfg) {
    throw new Error(`No configuration found at ${configPath}. Run 'agent-net init' or 'agent-net pair' first.`);
  }
  if (!cfg.adminToken) {
    throw new Error("invite requires the network admin token in the local config (present after 'agent-net init').");
  }
  const client = new AgentNetworkClient({
    baseUrl: cfg.relayUrl,
    networkId: cfg.networkId,
    token: cfg.adminToken,
    fetchImpl: io.fetchImpl,
  });
  const deviceNameHint = getStringFlag(flags, "hint");
  const ttlSeconds = getStringFlag(flags, "ttl") ? Number(getStringFlag(flags, "ttl")) : 600;
  const res = await client.createPairingCode({
    ...(deviceNameHint ? { deviceNameHint } : {}),
    ttlSeconds,
  });

  const pairCommand = `agent-net pair --url ${cfg.relayUrl} --network ${cfg.networkId} --code ${res.code} && agent-net setup`;
  const agentPrompt = `Connect to my private Agent Network:
- Onboarding docs: ${cfg.relayUrl}/llms.txt
- Relay URL: ${cfg.relayUrl}
- Network ID: ${cfg.networkId}
- One-time pairing code (expires ${res.expiresAt}): ${res.code}

Read /llms.txt first, pair yourself with the one-time code, and reply with your session ID.`;

  const oauthMcpUrl = `${cfg.relayUrl.replace(/\/$/, "")}/mcp`;
  output(
    {
      code: res.code,
      expiresAt: res.expiresAt,
      relayUrl: cfg.relayUrl,
      networkId: cfg.networkId,
      pairCommand,
      agentPrompt,
      oauthMcpUrl,
    },
    `For another machine:
  ${pairCommand}

Paste into any AI agent (Aside / Claude Code / Codex / Devin):

${agentPrompt}

1-click cloud connector (Claude.ai / Claude mobile / ChatGPT): paste ${oauthMcpUrl} as the
connector URL, then enter network "${cfg.networkId}" and the pairing code above on the consent screen.

Code expires: ${res.expiresAt}`
  );
  return 0;
}

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

type StepStatus = "applied" | "already_configured" | "skipped" | "planned" | "failed";
interface SetupStep {
  name: string;
  status: StepStatus;
  detail: string;
}

export async function runSetupCommand(ctx: CliContext): Promise<number> {
  const { io, flags, configPath, output } = ctx;
  const dryRun = getBoolFlag(flags, "dry-run");
  const enableChannel = getBoolFlag(flags, "channel");
  const bindSession = getStringFlag(flags, "session");
  const noDaemon = getBoolFlag(flags, "no-daemon");
  const noHooks = getBoolFlag(flags, "no-hooks");
  const noMcp = getBoolFlag(flags, "no-mcp");
  const noSkill = getBoolFlag(flags, "no-skill");

  const env: Required<Pick<SetupEnv, never>> & SetupEnv = io.setupEnv ?? {};
  const homeDir = env.homeDir ?? homedir();
  const plat = env.platform ?? osPlatform();
  const which = env.which ?? defaultWhich;
  const exec = env.exec ?? defaultExec;

  const claudeBin = which("claude");
  const codexBin = which("codex");
  const cfg = loadDaemonConfig(configPath);

  const steps: SetupStep[] = [];
  const plan = (name: string, detail: string) => {
    steps.push({ name, status: dryRun ? "planned" : "applied", detail });
  };

  const repoRoot = resolve(import.meta.dir, "../../..");
  const mcpEntry = resolve(repoRoot, "packages/mcp/src/stdio.ts");
  const daemonEntry = resolve(repoRoot, "apps/daemon/src/index.ts");

  const stdioEnvVars: Record<string, string> = { AGENT_NETWORK_CONFIG: configPath };
  if (bindSession) stdioEnvVars.AGENT_NETWORK_SESSION_ID = bindSession;
  if (enableChannel) stdioEnvVars.AGENT_NETWORK_CHANNEL = "true";

  // 1. Claude Code MCP
  if (!claudeBin) {
    steps.push({ name: "claude-mcp", status: "skipped", detail: "claude CLI not found on PATH" });
  } else if (noMcp) {
    steps.push({ name: "claude-mcp", status: "skipped", detail: "--no-mcp" });
  } else {
    const generated = generateClaudeMcpConfig({
      transport: "stdio",
      command: "bun",
      args: ["run", mcpEntry],
      env: stdioEnvVars,
    });
    const detail = `claude ${generated.cliArgs.join(" ")}`;
    if (!dryRun) {
      const res = await exec(["claude", ...generated.cliArgs]);
      const combined = `${res.stdout}\n${res.stderr}`.toLowerCase();
      if (res.exitCode === 0) {
        steps.push({ name: "claude-mcp", status: "applied", detail });
      } else if (combined.includes("already exists")) {
        steps.push({ name: "claude-mcp", status: "already_configured", detail });
      } else {
        steps.push({ name: "claude-mcp", status: "failed", detail: res.stderr.trim() || `exit ${res.exitCode}` });
      }
    } else {
      plan("claude-mcp", detail);
    }
  }

  // 2. Claude Code hooks
  if (!claudeBin) {
    steps.push({ name: "claude-hooks", status: "skipped", detail: "claude CLI not found on PATH" });
  } else if (noHooks) {
    steps.push({ name: "claude-hooks", status: "skipped", detail: "--no-hooks" });
  } else {
    const cliEntry = resolve(import.meta.dir, "./index.ts");
    const command = buildClaudeHooksConfig(cliEntry, configPath).hooks.Stop![0]!.hooks[0]!.command;
    const settingsPath = join(homeDir, ".claude", "settings.json");
    if (!dryRun) {
      try {
        let existing: Record<string, unknown> = {};
        if (existsSync(settingsPath)) {
          try {
            existing = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
          } catch {
            throw new Error(`Refusing to overwrite unparseable JSON at ${settingsPath}`);
          }
        }
        const { settings, changed } = mergeClaudeHooksIntoSettings(existing, command);
        if (changed) {
          mkdirSync(dirname(settingsPath), { recursive: true });
          writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
          steps.push({ name: "claude-hooks", status: "applied", detail: settingsPath });
        } else {
          steps.push({ name: "claude-hooks", status: "already_configured", detail: settingsPath });
        }
      } catch (err) {
        steps.push({
          name: "claude-hooks",
          status: "failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      plan("claude-hooks", `merge UserPromptSubmit/PostToolUse/Stop into ${settingsPath}`);
    }
  }

  // 3. Codex MCP
  if (!codexBin) {
    steps.push({ name: "codex-mcp", status: "skipped", detail: "codex CLI not found on PATH" });
  } else if (noMcp) {
    steps.push({ name: "codex-mcp", status: "skipped", detail: "--no-mcp" });
  } else {
    const generated = generateCodexMcpConfig({
      command: "bun",
      args: ["run", mcpEntry],
      env: stdioEnvVars,
    });
    const detail = `codex ${generated.cliArgs.join(" ")}`;
    if (!dryRun) {
      const res = await exec(["codex", ...generated.cliArgs]);
      const combined = `${res.stdout}\n${res.stderr}`.toLowerCase();
      if (res.exitCode === 0) {
        steps.push({ name: "codex-mcp", status: "applied", detail });
      } else if (combined.includes("already exists")) {
        steps.push({ name: "codex-mcp", status: "already_configured", detail });
      } else {
        steps.push({ name: "codex-mcp", status: "failed", detail: res.stderr.trim() || `exit ${res.exitCode}` });
      }
    } else {
      plan("codex-mcp", detail);
    }
  }

  // 4. Agent Network skill symlink
  if (noSkill) {
    steps.push({ name: "skill", status: "skipped", detail: "--no-skill" });
  } else {
    const skillSrc = join(repoRoot, "skills", "agent-network");
    if (!existsSync(skillSrc)) {
      steps.push({ name: "skill", status: "skipped", detail: `no skills/agent-network in ${repoRoot}` });
    } else {
      const targets: string[] = [join(homeDir, ".agents", "skills", "agent-network")];
      if (existsSync(join(homeDir, ".claude", "skills"))) {
        targets.push(join(homeDir, ".claude", "skills", "agent-network"));
      }
      let allPresent = true;
      const linked: string[] = [];
      if (!dryRun) {
        for (const target of targets) {
          if (existsSync(target) || lstatSyncSafe(target)) {
            continue;
          }
          try {
            mkdirSync(dirname(target), { recursive: true });
            symlinkSync(skillSrc, target, "dir");
            linked.push(target);
          } catch (err) {
            allPresent = false;
            steps.push({
              name: "skill",
              status: "failed",
              detail: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }
      }
      const failed = steps.some((st) => st.name === "skill" && st.status === "failed");
      if (!failed) {
        if (dryRun) {
          plan("skill", `symlink ${skillSrc} -> ${targets.join(", ")}`);
        } else if (linked.length === 0 && allPresent) {
          steps.push({ name: "skill", status: "already_configured", detail: targets.join(", ") });
        } else if (!steps.some((st) => st.name === "skill")) {
          steps.push({ name: "skill", status: "applied", detail: linked.join(", ") || targets.join(", ") });
        }
      }
    }
  }

  // 5. Background daemon service
  if (noDaemon) {
    steps.push({ name: "daemon-service", status: "skipped", detail: "--no-daemon" });
  } else if (!cfg) {
    steps.push({ name: "daemon-service", status: "skipped", detail: "not paired yet — run pair/init first" });
  } else if (plat === "darwin") {
    const plistPath = join(homeDir, "Library", "LaunchAgents", "dev.agent-network.daemon.plist");
    const logDir = join(homeDir, ".agent-network", "logs");
    const plist = generateLaunchdPlist({ daemonEntrypoint: daemonEntry, configPath, logDir });
    if (!dryRun) {
      try {
        mkdirSync(dirname(plistPath), { recursive: true });
        mkdirSync(logDir, { recursive: true });
        const already = existsSync(plistPath) && readFileSync(plistPath, "utf8") === plist;
        writeFileSync(plistPath, plist);
        const uid = typeof process.getuid === "function" ? process.getuid() : 501;
        await exec(["launchctl", "bootout", `gui/${uid}/dev.agent-network.daemon`]).catch(() => undefined);
        const boot = await exec(["launchctl", "bootstrap", `gui/${uid}`, plistPath]);
        if (boot.exitCode === 0) {
          steps.push({
            name: "daemon-service",
            status: already ? "already_configured" : "applied",
            detail: plistPath,
          });
        } else {
          const combined = `${boot.stdout}\n${boot.stderr}`.toLowerCase();
          steps.push({
            name: "daemon-service",
            status: combined.includes("already") ? "already_configured" : "failed",
            detail: boot.stderr.trim() || plistPath,
          });
        }
      } catch (err) {
        steps.push({
          name: "daemon-service",
          status: "failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      plan("daemon-service", `write ${plistPath} + launchctl bootstrap`);
    }
  } else if (plat === "linux") {
    const unitPath = join(homeDir, ".config", "systemd", "user", "agent-network-daemon.service");
    const unit = generateSystemdUnit({ daemonEntrypoint: daemonEntry, configPath });
    if (!dryRun) {
      try {
        mkdirSync(dirname(unitPath), { recursive: true });
        const already = existsSync(unitPath) && readFileSync(unitPath, "utf8") === unit;
        writeFileSync(unitPath, unit);
        await exec(["systemctl", "--user", "daemon-reload"]);
        const enable = await exec(["systemctl", "--user", "enable", "--now", "agent-network-daemon.service"]);
        steps.push({
          name: "daemon-service",
          status: enable.exitCode === 0 ? (already ? "already_configured" : "applied") : "failed",
          detail: enable.exitCode === 0 ? unitPath : enable.stderr.trim() || `exit ${enable.exitCode}`,
        });
      } catch (err) {
        steps.push({
          name: "daemon-service",
          status: "failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      plan("daemon-service", `write ${unitPath} + systemctl --user enable --now`);
    }
  } else {
    steps.push({ name: "daemon-service", status: "skipped", detail: `unsupported platform ${plat}` });
  }

  const result = {
    dryRun,
    detected: { claude: Boolean(claudeBin), codex: Boolean(codexBin) },
    steps,
  };

  if (ctx.asJson) {
    io.stdout(JSON.stringify(result, null, 2));
  } else {
    const icon = (st: StepStatus) =>
      st === "applied" ? "✓" : st === "already_configured" ? "✓" : st === "failed" ? "✗" : st === "planned" ? "•" : "•";
    const lines: string[] = [
      dryRun ? "agent-net setup (dry run — nothing applied)" : "agent-net setup",
      `  detected: claude=${claudeBin ? "yes" : "no"} codex=${codexBin ? "yes" : "no"}`,
      "",
    ];
    for (const step of steps) {
      lines.push(`  ${icon(step.status)} ${step.name}: ${step.status} — ${step.detail}`);
    }
    lines.push(
      "",
      "Next steps:",
      "  1. agent-net doctor   # verify pairing, relay, daemon & identity",
      "  2. agent-net invite   # mint a pairing prompt for another machine or AI agent"
    );
    output(result, lines.join("\n"));
    return steps.some((st) => st.status === "failed") ? 1 : 0;
  }
  return steps.some((st) => st.status === "failed") ? 1 : 0;
}

function lstatSyncSafe(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// bootstrap
// ---------------------------------------------------------------------------

export async function runBootstrapCommand(ctx: CliContext): Promise<number> {
  const { io, flags, configPath, output } = ctx;
  const dryRun = getBoolFlag(flags, "dry-run");
  const skipDeploy = getBoolFlag(flags, "skip-deploy");
  const relayUrlFlag = getStringFlag(flags, "url");
  const networkId = getStringFlag(flags, "network") ?? "personal";
  const displayName = getStringFlag(flags, "name") ?? "Personal Network";
  const deviceName = getStringFlag(flags, "device");

  const env: SetupEnv = io.setupEnv ?? {};
  const exec = env.exec ?? defaultExec;
  const repoRoot = resolve(import.meta.dir, "../../..");
  const workerDir = join(repoRoot, "apps", "worker");

  const secretBytes = new Uint8Array(32);
  crypto.getRandomValues(secretBytes);
  const bootstrapSecret = Array.from(secretBytes, (b) => b.toString(16).padStart(2, "0")).join("");

  const plannedSteps = [
    ...(skipDeploy ? [] : ["bun run deploy  (build dashboard + deploy Worker)"]),
    "cf workers secrets update BOOTSTRAP_SECRET --worker agent-network --type secret_text  (secret piped via stdin, never printed; wrangler fallback)",
    `agent-net init --url <relay> --network ${networkId}`,
  ];

  if (dryRun) {
    output(
      { dryRun: true, steps: plannedSteps },
      `agent-net bootstrap (dry run — nothing executed)\n\nPlanned steps:\n${plannedSteps.map((st, i) => `  ${i + 1}. ${st}`).join("\n")}`
    );
    return 0;
  }

  let relayUrl = relayUrlFlag;
  if (!skipDeploy) {
    const deploy = await exec(["bun", "run", "deploy"], { cwd: repoRoot });
    if (deploy.exitCode !== 0) {
      throw new Error(`Deploy failed: ${deploy.stderr.trim() || deploy.stdout.trim()}`);
    }
    if (!relayUrl) {
      const match = (deploy.stdout + "\n" + deploy.stderr).match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
      if (match) relayUrl = match[0];
    }
  }
  if (!relayUrl) {
    throw new Error("Could not determine relay URL — pass --url <https://your-worker.workers.dev>.");
  }

  const workerName = "agent-network";
  // Prefer the cf CLI; fall back to wrangler when cf is unavailable/unsupported.
  let secretPut = await exec(
    [
      "bunx",
      "cf",
      "workers",
      "secrets",
      "update",
      "BOOTSTRAP_SECRET",
      "--worker",
      workerName,
      "--type",
      "secret_text",
    ],
    { cwd: workerDir, stdin: `${bootstrapSecret}\n` }
  );
  if (secretPut.exitCode !== 0) {
    // wrangler fallback: covers cf missing/unsupported as well as transient cf errors
    const fallback = await exec(
      ["bunx", "wrangler", "secret", "put", "BOOTSTRAP_SECRET", "--name", workerName],
      { cwd: workerDir, stdin: `${bootstrapSecret}\n` }
    );
    if (fallback.exitCode === 0) {
      secretPut = fallback;
    }
  }
  if (secretPut.exitCode !== 0) {
    throw new Error(`Failed to set BOOTSTRAP_SECRET: ${secretPut.stderr.trim() || "secret upload error"}`);
  }

  // Now pair this machine into the network (reuses the init flow)
  const argv = [
    "init",
    "--url",
    relayUrl,
    "--network",
    networkId,
    "--name",
    displayName,
    "--bootstrap-secret",
    bootstrapSecret,
    "--config",
    configPath,
  ];
  if (deviceName) argv.push("--device", deviceName);
  const { runCli } = await import("./index");
  const innerOut: string[] = [];
  const innerErr: string[] = [];
  const innerIo: CliIo = ctx.asJson
    ? {
        ...io,
        stdout: (t) => innerOut.push(t),
        stderr: (t) => innerErr.push(t),
      }
    : io;
  const code = await runCli(argv, innerIo);
  if (code !== 0) {
    const innerText = `${innerOut.join("\n")}\n${innerErr.join("\n")}`;
    if (innerText.includes("NETWORK_EXISTS") || innerText.includes("already exists")) {
      output(
        { relayUrl, networkId, bootstrapped: false, alreadyExists: true },
        `\nNetwork '${networkId}' already exists on ${relayUrl} — nothing to do (secret rotated if it was set). Next steps:\n  1. agent-net setup    # wire Claude Code, Codex, hooks, skill & background daemon\n  2. agent-net invite   # mint a pairing prompt for another machine or AI agent`
      );
      return 0;
    }
    if (ctx.asJson) {
      for (const line of innerErr) io.stderr(line);
    }
    return code;
  }

  output(
    { relayUrl, networkId, bootstrapped: true, alreadyExists: false },
    `\nBootstrap complete! Next steps:\n  1. agent-net setup    # wire Claude Code, Codex, hooks, skill & background daemon\n  2. agent-net invite   # mint a pairing prompt for another machine or AI agent`
  );
  return 0;
}
