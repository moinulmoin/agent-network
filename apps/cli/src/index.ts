#!/usr/bin/env bun
import { readFileSync, statSync } from "node:fs";
import { hostname, platform } from "node:os";
import { basename, extname, resolve } from "node:path";
import {
  createClaudeAdapter,
  generateClaudeMcpConfig,
} from "@agent-network/adapter-claude";
import {
  createCodexAdapter,
  generateCodexMcpConfig,
} from "@agent-network/adapter-codex";
import {
  type AgentRuntime,
  AgentRuntimeSchema,
  type UpdateSessionPolicyInput,
} from "@agent-network/protocol";
import { AgentNetworkClient } from "@agent-network/sdk";
import {
  type DaemonConfig,
  generateLaunchdPlist,
  generateSystemdUnit,
  getDefaultConfigPath,
  getDefaultMachineName,
  loadDaemonConfig,
  saveDaemonConfig,
} from "../../daemon/src/config";
import { AgentDaemon } from "../../daemon/src/daemon";
import {
  getArrayFlag,
  getBoolFlag,
  getOptionalBoolFlag,
  getStringFlag,
  parseCliArgs,
} from "./args";
import { runHookCommand, runHooksConfigCommand } from "./hooks";
import {
  readMaskedSecret,
  runBootstrapCommand,
  runDoctorCommand,
  runInviteCommand,
  runSetupCommand,
} from "./onboarding";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  configPath?: string;
  fetchImpl?: typeof fetch;
  stdin?: string;
  promptSecret?: (prompt: string) => Promise<string>;
  setupEnv?: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    which?: (bin: string) => string | null;
    exec?: (
      cmd: string[],
      opts?: { cwd?: string; stdin?: string }
    ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  };
}

export interface CliContext {
  io: CliIo;
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
  configPath: string;
  asJson: boolean;
  useAdmin: boolean;
  output: (data: unknown, humanText: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

const HELP_TEXT = `Agent Network CLI (agent-net)

Usage: agent-net <command> [options]

Setup & Devices:
  bootstrap [--url <relay>] [--network personal] [--name <display>] [--device <name>] [--skip-deploy] [--dry-run]
  init --url <relay> --network <id> [--name <display>] [--device <name>]
  setup [--dry-run] [--channel] [--session <id>] [--no-daemon] [--no-hooks] [--no-mcp] [--no-skill]
  invite [--hint <name>] [--ttl <seconds>]
  pairing-code [--hint <name>] [--ttl <seconds>]
  pair --url <relay> --network <id> --code <code> [--device <name>]
  devices
  revoke <deviceId>

Daemon & Integrations:
  daemon start | status | service
  adapters
  doctor [--session <id>]
  mcp-config [--agent codex|claude|generic] [--remote] [--readonly] [--session <id>] [--channel]
  hooks-config [--agent claude]
  hook claude [--event <name>] [--session <id>]
  register --id <id> --runtime <rt> --name <name> [--project <p>] [--summary <s>]
  policy <sessionId> [--allow-contact all|same_project|same_machine|allowlist] [--allow-resume true|false] [--require-approval true|false]

Protocol Operations (all 8 operations):
  list-agents [--runtime <rt>] [--project <p>] [--search <q>] [--online-only]
  get-agent <sessionId>
  attach <file> [--ttl <seconds>] [--json]
  send <toSessionId> <message> [--from <id>] [--subject <s>] [--idempotency-key <k>] [--ttl <sec>] [--attach <file>]
  inbox <sessionId> [--all] [--limit <n>]
  reply <messageId> <body> [--from <id>]
  status <messageId>
  request-task <toSessionId> --title <t> --instructions <i> [--priority <p>] [--criteria <c>] [--from <id>]
  report-result <taskMessageId> --status completed|failed|blocked|partial --summary <s> [--from <id>]
  ask <toSessionId> <message> [--from <id>] [--subject <s>] [--timeout <sec>] [--idempotency-key <k>]
  wait [sessionId] [--timeout <sec>] [--since <iso>] [--correlation-id <id>] [--reply-to <msgId>] [--follow] [--remote]
  approve <messageId>
  reject <messageId> [--reason <r>]

Global Flags:
  --json           Output machine-readable JSON
  --config <path>  Override config file path (default: ~/.agent-network/config.json)
  --admin          Use admin token when both admin and device tokens are stored
`;

function makeClient(
  config: DaemonConfig,
  useAdmin: boolean,
  fetchImpl?: typeof fetch
): AgentNetworkClient {
  const token = useAdmin && config.adminToken ? config.adminToken : config.deviceToken;
  return new AgentNetworkClient({
    baseUrl: config.relayUrl,
    networkId: config.networkId,
    token,
    fetchImpl,
  });
}

function requireConfig(configPath: string): DaemonConfig {
  const cfg = loadDaemonConfig(configPath);
  if (!cfg) {
    throw new Error(
      `No configuration found at ${configPath}. Run 'agent-net init' or 'agent-net pair' first.`
    );
  }
  return cfg;
}

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".csv": "text/csv",
  ".html": "text/html",
  ".js": "text/javascript",
  ".ts": "text/typescript",
  ".py": "text/x-python",
};

async function uploadFilesAsAttachments(
  client: AgentNetworkClient,
  files: string[],
  ttlSeconds?: number
): Promise<import("@agent-network/protocol").AttachmentRef[]> {
  const refs: import("@agent-network/protocol").AttachmentRef[] = [];
  for (const file of files) {
    const path = resolve(file);
    const stat = statSync(path);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${file}`);
    }
    if (stat.size > 10 * 1024 * 1024) {
      throw new Error(`File exceeds the 10 MiB attachment limit: ${file}`);
    }
    const data = readFileSync(path);
    const filename = basename(path);
    const contentType = MIME_BY_EXT[extname(filename).toLowerCase()] ?? "application/octet-stream";
    refs.push(
      await client.uploadAttachment(data, {
        filename,
        contentType,
        ttlSeconds,
      })
    );
  }
  return refs;
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const { positionals, flags } = parseCliArgs(argv);
  const cmd = positionals[0];
  const asJson = getBoolFlag(flags, "json");
  const configPath =
    getStringFlag(flags, "config") ?? io.configPath ?? getDefaultConfigPath();
  const useAdmin = getBoolFlag(flags, "admin");

  const output = (data: unknown, humanText: string) => {
    io.stdout(asJson ? JSON.stringify(data, null, 2) : humanText);
  };

  const ctx: CliContext = { io, flags, positionals, configPath, asJson, useAdmin, output };

  if (!cmd || cmd === "help" || getBoolFlag(flags, "help", "h")) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  try {
    switch (cmd) {
      case "init": {
        const relayUrl = getStringFlag(flags, "url") ?? "http://127.0.0.1:8787";
        const networkId = getStringFlag(flags, "network") ?? "personal";
        const displayName = getStringFlag(flags, "name") ?? "Personal Network";
        const deviceName = getStringFlag(flags, "device") ?? getDefaultMachineName();
        const isLocalRelay = /^https?:\/\/(127\.|localhost|\[::1\])/i.test(relayUrl);

        const BOOTSTRAP_TIP =
          "Tip: You can safely set or rotate BOOTSTRAP_SECRET anytime without affecting existing networks: cd apps/worker && bunx cf workers secrets update BOOTSTRAP_SECRET --worker agent-network --type secret_text (or run 'agent-net bootstrap' to do everything in one shot).";

        const promptForSecret = async (): Promise<string | undefined> => {
          const promptFn = io.promptSecret ?? readMaskedSecret;
          const entered = await promptFn("Bootstrap secret (input hidden): ");
          return entered.trim() ? entered.trim() : undefined;
        };

        let bootstrapSecret =
          getStringFlag(flags, "bootstrap-secret") ?? process.env.AGENT_NETWORK_BOOTSTRAP_SECRET;
        let prompted = false;
        if (!bootstrapSecret && !isLocalRelay) {
          bootstrapSecret = await promptForSecret();
          prompted = true;
        }

        let created: Awaited<ReturnType<typeof AgentNetworkClient.createNetwork>>;
        try {
          created = await AgentNetworkClient.createNetwork(
            relayUrl,
            { networkId, displayName, ownerName: deviceName },
            { bootstrapSecret, fetchImpl: io.fetchImpl }
          );
        } catch (err) {
          const status = (err as { status?: number })?.status;
          if ((status === 401 || status === 503) && !prompted) {
            const entered = await promptForSecret();
            if (entered) {
              try {
                created = await AgentNetworkClient.createNetwork(
                  relayUrl,
                  { networkId, displayName, ownerName: deviceName },
                  { bootstrapSecret: entered, fetchImpl: io.fetchImpl }
                );
              } catch (err2) {
                const msg = err2 instanceof Error ? err2.message : String(err2);
                throw new Error(`${msg}\n${BOOTSTRAP_TIP}`);
              }
            } else {
              const msg = err instanceof Error ? err.message : String(err);
              throw new Error(`${msg}\n${BOOTSTRAP_TIP}`);
            }
          } else if (status === 401 || status === 503) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`${msg}\n${BOOTSTRAP_TIP}`);
          } else {
            throw err;
          }
        }

        const adminClient = new AgentNetworkClient({
          baseUrl: relayUrl,
          networkId,
          token: created.adminToken,
          fetchImpl: io.fetchImpl,
        });
        const pairing = await adminClient.createPairingCode({
          deviceNameHint: deviceName,
          ttlSeconds: 600,
        });
        const paired = await AgentNetworkClient.completePairing(
          relayUrl,
          networkId,
          {
            code: pairing.code,
            deviceName,
            platform: platform(),
            hostname: hostname(),
            daemonVersion: "0.1.0",
          },
          io.fetchImpl
        );

        const ipcToken = `ipc_${crypto.randomUUID().replace(/-/g, "")}`;
        const config: DaemonConfig = {
          relayUrl,
          networkId,
          deviceId: paired.device.id,
          deviceName: paired.device.name,
          deviceToken: paired.deviceToken,
          adminToken: created.adminToken,
          ipcHost: "127.0.0.1",
          ipcPort: 47821,
          ipcToken,
          pollIntervalMs: 15_000,
          heartbeatIntervalMs: 25_000,
          enableCodex: true,
          enableClaude: true,
        };
        saveDaemonConfig(config, configPath);

        output(
          {
            networkId,
            displayName,
            device: paired.device,
            configPath,
          },
          `Initialized network '${displayName}' (${networkId})\nPaired device: ${paired.device.name} (${paired.device.id})\nSaved credentials to: ${configPath} (0600)\n\nNext steps:\n  1. agent-net setup    # wire Claude Code, Codex, hooks, skill & background daemon\n  2. agent-net invite   # mint a pairing prompt for another machine or AI agent`
        );
        return 0;
      }

      case "pairing-code": {
        const cfg = requireConfig(configPath);
        if (!cfg.adminToken) {
          throw new Error("Admin token is required in config to create pairing codes.");
        }
        const client = makeClient(cfg, true, io.fetchImpl);
        const hint = getStringFlag(flags, "hint");
        const ttl = Number(getStringFlag(flags, "ttl") ?? "600");
        const res = await client.createPairingCode({
          deviceNameHint: hint,
          ttlSeconds: ttl,
        });
        const pairCmd = `agent-net pair --url ${cfg.relayUrl} --network ${cfg.networkId} --code ${res.code}`;
        output(
          { ...res, command: pairCmd },
          `Pairing code: ${res.code}\nExpires at:   ${res.expiresAt}\n\nRun on the other machine:\n  ${pairCmd}`
        );
        return 0;
      }

      case "pair": {
        const relayUrl = getStringFlag(flags, "url");
        const networkId = getStringFlag(flags, "network");
        const code = getStringFlag(flags, "code");
        const deviceName = getStringFlag(flags, "device") ?? getDefaultMachineName();
        if (!relayUrl || !networkId || !code) {
          throw new Error("Required flags: --url <relay> --network <id> --code <code>");
        }
        const paired = await AgentNetworkClient.completePairing(
          relayUrl,
          networkId,
          {
            code,
            deviceName,
            platform: platform(),
            hostname: hostname(),
            daemonVersion: "0.1.0",
          },
          io.fetchImpl
        );
        const config: DaemonConfig = {
          relayUrl,
          networkId,
          deviceId: paired.device.id,
          deviceName: paired.device.name,
          deviceToken: paired.deviceToken,
          ipcHost: "127.0.0.1",
          ipcPort: 47821,
          ipcToken: `ipc_${crypto.randomUUID().replace(/-/g, "")}`,
          pollIntervalMs: 15_000,
          heartbeatIntervalMs: 25_000,
          enableCodex: true,
          enableClaude: true,
        };
        saveDaemonConfig(config, configPath);
        output(
          { device: paired.device, configPath },
          `Paired '${paired.device.name}' (${paired.device.id}) to network '${networkId}'.\nSaved credentials to: ${configPath}`
        );
        return 0;
      }

      case "devices": {
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const devices = await client.listDevices();
        const lines = devices.map(
          (d) => `${d.status.padEnd(8)}  ${d.id}  ${d.name} (${d.platform})  lastSeen=${d.lastSeenAt}`
        );
        output({ devices }, lines.length ? lines.join("\n") : "No devices paired.");
        return 0;
      }

      case "revoke": {
        const deviceId = positionals[1];
        if (!deviceId) throw new Error("Usage: agent-net revoke <deviceId>");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, true, io.fetchImpl);
        const device = await client.revokeDevice(deviceId);
        output({ device }, `Revoked device ${device.name} (${device.id}).`);
        return 0;
      }

      case "daemon": {
        const sub = positionals[1] ?? "status";
        const cfg = requireConfig(configPath);
        if (sub === "start") {
          const daemon = new AgentDaemon({ config: cfg });
          await daemon.start();
          io.stdout(
            `Agent Network daemon running for ${cfg.deviceName} (${cfg.deviceId}) on ${daemon.ipcUrl}`
          );
          await new Promise<void>((resolveStop) => {
            const stop = () => {
              void daemon.stop().finally(resolveStop);
            };
            process.on("SIGINT", stop);
            process.on("SIGTERM", stop);
          });
          return 0;
        }
        if (sub === "status") {
          const ipcUrl = `http://${cfg.ipcHost}:${cfg.ipcPort}/health`;
          const headers: Record<string, string> = {};
          if (cfg.ipcToken) headers["X-IPC-Token"] = cfg.ipcToken;
          const fetchFn = io.fetchImpl ?? fetch;
          const res = await fetchFn(ipcUrl, { headers });
          const data = (await res.json()) as Record<string, unknown>;
          output(
            data,
            `Daemon: ${data.connected ? "connected" : "disconnected"} | sessions=${data.sessionsCount} | pendingOutbox=${data.pendingOutboxCount}`
          );
          return 0;
        }
        if (sub === "service") {
          const daemonEntry = resolve(import.meta.dir, "../../daemon/src/index.ts");
          const unit =
            platform() === "darwin"
              ? generateLaunchdPlist({ daemonEntrypoint: daemonEntry, configPath })
              : generateSystemdUnit({ daemonEntrypoint: daemonEntry, configPath });
          output({ platform: platform(), unit }, unit);
          return 0;
        }
        throw new Error(`Unknown daemon subcommand '${sub}'. Use start | status | service.`);
      }

      case "doctor": {
        return await runDoctorCommand(ctx);
      }

      case "invite": {
        return await runInviteCommand(ctx);
      }

      case "setup": {
        return await runSetupCommand(ctx);
      }

      case "bootstrap": {
        return await runBootstrapCommand(ctx);
      }

      case "adapters": {
        const [codex, claude] = await Promise.all([
          createCodexAdapter().probe(),
          createClaudeAdapter().probe(),
        ]);
        const probes = [codex, claude];
        const lines = probes.map(
          (p) =>
            `${p.runtime.padEnd(12)} available=${String(p.available).padEnd(5)} version=${p.version ?? "-"} capabilities=[${p.capabilities.join(", ")}]`
        );
        output({ adapters: probes }, lines.join("\n"));
        return 0;
      }

      case "mcp-config": {
        const cfg = loadDaemonConfig(configPath);
        const agent = getStringFlag(flags, "agent") ?? "generic";
        const remote = getBoolFlag(flags, "remote");
        const readOnly = getBoolFlag(flags, "readonly");
        const bindSession = getStringFlag(flags, "session");
        const enableChannel = getBoolFlag(flags, "channel");
        const mcpEntry = resolve(import.meta.dir, "../../../packages/mcp/src/stdio.ts");
        const remoteUrl = cfg
          ? makeClient(cfg, useAdmin, io.fetchImpl).getRemoteMcpUrl({
              readOnly,
              sessionId: bindSession,
            })
          : "https://<your-worker>.workers.dev/v1/networks/<networkId>/mcp";
        const stdioEnv: Record<string, string> = { AGENT_NETWORK_CONFIG: configPath };
        if (bindSession) stdioEnv.AGENT_NETWORK_SESSION_ID = bindSession;
        if (enableChannel) stdioEnv.AGENT_NETWORK_CHANNEL = "true";
        if (readOnly) stdioEnv.AGENT_NETWORK_READONLY = "true";

        if (agent === "codex") {
          const generated = generateCodexMcpConfig(
            remote
              ? {
                  url: remoteUrl,
                  bearerTokenEnvVar: "AGENT_NETWORK_TOKEN",
                }
              : {
                  command: "bun",
                  args: ["run", mcpEntry],
                  env: stdioEnv,
                }
          );
          output(generated, `${generated.cliCommand}\n\n# ${generated.configPath}\n${generated.tomlSnippet}`);
          return 0;
        }

        if (agent === "claude") {
          const generated = generateClaudeMcpConfig(
            remote
              ? {
                  transport: "http",
                  url: remoteUrl,
                  headers: { Authorization: "Bearer ${AGENT_NETWORK_TOKEN}" },
                }
              : {
                  transport: "stdio",
                  command: "bun",
                  args: ["run", mcpEntry],
                  env: stdioEnv,
                }
          );
          const channelHint = enableChannel
            ? "\n\n# Live push (Claude Code channels) enabled. Launch Claude Code with:\n# claude --dangerously-load-development-channels server:agent-network"
            : "";
          output(
            generated,
            `${generated.cliCommand}\n\n# ${generated.configPath}\n${generated.mcpJsonSnippet}${channelHint}`
          );
          return 0;
        }

        const generic = remote
          ? { transport: "streamable-http", url: remoteUrl, auth: "Bearer <token>" }
          : {
              transport: "stdio",
              command: "bun",
              args: ["run", mcpEntry],
              env: stdioEnv,
            };
        output(generic, JSON.stringify(generic, null, 2));
        return 0;
      }

      case "register": {
        const cfg = requireConfig(configPath);
        const id = getStringFlag(flags, "id");
        const runtimeRaw = getStringFlag(flags, "runtime") ?? "mcp-generic";
        const name = getStringFlag(flags, "name");
        if (!id || !name) {
          throw new Error("Usage: agent-net register --id <id> --name <name> [--runtime mcp-generic] [--project <p>]");
        }
        const runtime = AgentRuntimeSchema.parse(runtimeRaw);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const sessions = await client.syncSessions(
          [
            {
              id,
              runtime,
              name,
              project: getStringFlag(flags, "project") ?? null,
              repository: getStringFlag(flags, "repo") ?? null,
              branch: getStringFlag(flags, "branch") ?? null,
              availability: (getStringFlag(flags, "availability") as any) ?? "available",
              taskSummary: getStringFlag(flags, "summary") ?? null,
              capabilities: ["inbox_polling"],
              tags: getArrayFlag(flags, "tag"),
            },
          ],
          cfg.deviceId
        );
        output({ session: sessions[0] }, `Registered session ${sessions[0]?.id} (${sessions[0]?.name}).`);
        return 0;
      }

      case "policy": {
        const sessionId = positionals[1];
        if (!sessionId) throw new Error("Usage: agent-net policy <sessionId> [options]");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const patch: UpdateSessionPolicyInput = {};
        const allowContact = getStringFlag(flags, "allow-contact");
        if (allowContact) patch.allowContactFrom = allowContact as any;
        const allowResume = getOptionalBoolFlag(flags, "allow-resume");
        if (allowResume !== undefined) patch.allowResume = allowResume;
        const requireApproval = getOptionalBoolFlag(flags, "require-approval");
        if (requireApproval !== undefined) patch.requireApproval = requireApproval;
        const allowedSessions = getArrayFlag(flags, "allow-session");
        if (allowedSessions.length > 0) patch.allowedSessionIds = allowedSessions;

        const session = await client.updateSessionPolicy(sessionId, patch);
        output(
          { session },
          `Updated policy for ${session.id}: contact=${session.policy.allowContactFrom}, allowResume=${session.policy.allowResume}, requireApproval=${session.policy.requireApproval}`
        );
        return 0;
      }

      // ---- 8 Protocol Operations ----

      case "list-agents": {
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const runtimeFlag = getStringFlag(flags, "runtime");
        const res = await client.listAgents({
          runtime: runtimeFlag ? (runtimeFlag as AgentRuntime) : undefined,
          project: getStringFlag(flags, "project"),
          availability: getStringFlag(flags, "availability") as any,
          search: getStringFlag(flags, "search"),
          includeOffline: !getBoolFlag(flags, "online-only"),
        });
        const lines = res.agents.map(
          (a) =>
            `[${a.availability.padEnd(9)}] ${a.name} (${a.id})\n  runtime=${a.runtime} project=${a.project ?? "-"} machine=${a.machineName ?? "-"} queued=${a.queuedCount}${a.taskSummary ? ` | ${a.taskSummary}` : ""}`
        );
        output(
          res,
          `${res.total} agents (${res.connectedDevices} devices online)\n${lines.join("\n")}`
        );
        return 0;
      }

      case "get-agent": {
        const sessionId = positionals[1];
        if (!sessionId) throw new Error("Usage: agent-net get-agent <sessionId>");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const res = await client.getAgent(sessionId);
        output(
          res,
          `${res.agent.name} (${res.agent.id})\nRuntime:      ${res.agent.runtime}\nAvailability: ${res.agent.availability}\nProject:      ${res.agent.project ?? "-"}\nMachine:      ${res.agent.machineName ?? "-"}\nCapabilities: ${res.agent.capabilities.join(", ")}\nPolicy:       contact=${res.agent.policy.allowContactFrom}, allowResume=${res.agent.policy.allowResume}, requireApproval=${res.agent.policy.requireApproval}`
        );
        return 0;
      }

      case "attach": {
        const file = positionals[1];
        if (!file) throw new Error("Usage: agent-net attach <file> [--ttl <seconds>] [--json]");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const ttl = getStringFlag(flags, "ttl") ? Number(getStringFlag(flags, "ttl")) : undefined;
        const refs = await uploadFilesAsAttachments(client, [file], ttl);
        const ref = refs[0]!;
        output(
          { attachment: ref },
          `Uploaded ${ref.filename} (${ref.sizeBytes} bytes) as ${ref.id} — expires ${ref.expiresAt ?? "never"}`
        );
        return 0;
      }

      case "send": {
        const toSessionId = positionals[1];
        const body = positionals.slice(2).join(" ") || getStringFlag(flags, "body");
        if (!toSessionId || !body) {
          throw new Error("Usage: agent-net send <toSessionId> <message>");
        }
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const attachFiles = getArrayFlag(flags, "attach");
        const attachments = attachFiles.length
          ? await uploadFilesAsAttachments(client, attachFiles)
          : undefined;
        const res = await client.sendMessage({
          toSessionId,
          body,
          fromSessionId: getStringFlag(flags, "from"),
          subject: getStringFlag(flags, "subject"),
          correlationId: getStringFlag(flags, "correlation-id"),
          idempotencyKey: getStringFlag(flags, "idempotency-key"),
          ttlSeconds: getStringFlag(flags, "ttl")
            ? Number(getStringFlag(flags, "ttl"))
            : undefined,
          attachments,
        });
        output(
          res,
          `Message ${res.message.id} -> ${res.message.toSessionId} [${res.message.deliveryState}]${res.deduplicated ? " (deduplicated)" : ""}`
        );
        return 0;
      }

      case "inbox": {
        const sessionId = positionals[1];
        if (!sessionId) throw new Error("Usage: agent-net inbox <sessionId>");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const res = await client.checkInbox({
          sessionId,
          includeTerminal: getBoolFlag(flags, "all"),
          limit: getStringFlag(flags, "limit")
            ? Number(getStringFlag(flags, "limit"))
            : 50,
        });
        const lines = res.messages.map(
          (m) =>
            `${m.id} [${m.deliveryState}] (${m.kind}) from=${m.fromLabel}\n  ${m.subject ? `${m.subject}: ` : ""}${m.body}`
        );
        output(
          res,
          lines.length ? lines.join("\n") : `Inbox empty for ${sessionId}.`
        );
        return 0;
      }

      case "reply": {
        const messageId = positionals[1];
        const body = positionals.slice(2).join(" ") || getStringFlag(flags, "body");
        if (!messageId || !body) {
          throw new Error("Usage: agent-net reply <messageId> <body>");
        }
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const res = await client.reply({
          messageId,
          body,
          fromSessionId: getStringFlag(flags, "from"),
          idempotencyKey: getStringFlag(flags, "idempotency-key"),
        });
        output(
          res,
          `Reply ${res.replyMessage.id} sent; original ${res.originalMessage.id} -> ${res.originalMessage.deliveryState}`
        );
        return 0;
      }

      case "status": {
        const messageId = positionals[1];
        if (!messageId) throw new Error("Usage: agent-net status <messageId>");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const res = await client.messageStatus(messageId);
        const m = res.message;
        output(
          res,
          `Message ${m.id} (${m.kind}) -> ${m.toSessionId}\nState:      ${m.deliveryState} (attempts: ${m.deliveryAttempts})\nPersisted:  ${m.persistedAt}\nReceived:   ${m.receivedAt ?? "-"}\nSubmitted:  ${m.submittedAt ?? "-"}\nResponded:  ${m.respondedAt ?? "-"}\nReplies:    ${res.replies.length}`
        );
        return 0;
      }

      case "request-task": {
        const toSessionId = positionals[1];
        const title = getStringFlag(flags, "title");
        const instructions = getStringFlag(flags, "instructions");
        if (!toSessionId || !title || !instructions) {
          throw new Error(
            "Usage: agent-net request-task <toSessionId> --title <t> --instructions <i>"
          );
        }
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const res = await client.requestTask({
          toSessionId,
          fromSessionId: getStringFlag(flags, "from"),
          idempotencyKey: getStringFlag(flags, "idempotency-key"),
          task: {
            title,
            instructions,
            priority: (getStringFlag(flags, "priority") as any) ?? "normal",
            acceptanceCriteria: getArrayFlag(flags, "criteria"),
            constraints: getArrayFlag(flags, "constraint"),
            context: {},
          },
        });
        output(
          res,
          `Task ${res.message.id} ("${title}") -> ${toSessionId} [${res.message.deliveryState}]`
        );
        return 0;
      }

      case "report-result": {
        const taskMessageId = positionals[1];
        const status = getStringFlag(flags, "status") as
          | "completed"
          | "failed"
          | "blocked"
          | "partial"
          | undefined;
        const summary = getStringFlag(flags, "summary");
        if (!taskMessageId || !status || !summary) {
          throw new Error(
            "Usage: agent-net report-result <taskMessageId> --status completed|failed|blocked|partial --summary <s>"
          );
        }
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const res = await client.reportResult({
          taskMessageId,
          fromSessionId: getStringFlag(flags, "from"),
          result: {
            status,
            summary,
            artifacts: [],
            details: {},
          },
        });
        output(
          res,
          `Reported ${status} result (${res.resultMessage.id}) for task ${res.taskMessage.id}`
        );
        return 0;
      }

      case "ask": {
        const toSessionId = positionals[1];
        const body = positionals.slice(2).join(" ") || getStringFlag(flags, "body");
        if (!toSessionId || !body) {
          throw new Error("Usage: agent-net ask <toSessionId> <message> [--timeout <sec>]");
        }
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const timeoutSec = getStringFlag(flags, "timeout")
          ? Number(getStringFlag(flags, "timeout"))
          : 60;
        const deadline = Date.now() + timeoutSec * 1000;
        const idempotencyKey =
          getStringFlag(flags, "idempotency-key") ?? `ask_${crypto.randomUUID()}`;
        const askAttachFiles = getArrayFlag(flags, "attach");
        const askAttachments = askAttachFiles.length
          ? await uploadFilesAsAttachments(client, askAttachFiles)
          : undefined;
        const baseInput = {
          toSessionId,
          body,
          fromSessionId: getStringFlag(flags, "from"),
          subject: getStringFlag(flags, "subject"),
          idempotencyKey,
          attachments: askAttachments,
        };

        let lastResult: Awaited<ReturnType<typeof client.askAgent>> | null = null;
        for (;;) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) break;
          lastResult = await client.askAgent({
            ...baseInput,
            timeoutMs: Math.min(20_000, Math.max(500, remainingMs)),
          });
          if (lastResult.reply !== null) break;
          if (lastResult.message.deliveryState === "awaiting_approval") break;
          if (Date.now() >= deadline) break;
        }

        const result = lastResult;
        if (!result) {
          output({ timedOut: true }, `No reply within ${timeoutSec}s.`);
          return 124;
        }
        if (result.reply) {
          output(
            result,
            `Reply from ${result.reply.fromLabel} (${result.reply.fromSessionId ?? "?"}):\n${result.reply.body}`
          );
          return 0;
        }
        if (result.message.deliveryState === "awaiting_approval") {
          output(
            result,
            `Message ${result.message.id} is awaiting administrator approval; reply will arrive after approval.`
          );
          return 0;
        }
        output(result, `No reply within ${timeoutSec}s (message ${result.message.id}).`);
        return 124;
      }

      case "wait": {
        const sessionId =
          positionals[1] ?? process.env.AGENT_NETWORK_SESSION_ID ?? undefined;
        if (!sessionId) {
          throw new Error(
            "Usage: agent-net wait <sessionId> (or set AGENT_NETWORK_SESSION_ID)"
          );
        }
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, useAdmin, io.fetchImpl);
        const timeoutSec = getStringFlag(flags, "timeout")
          ? Number(getStringFlag(flags, "timeout"))
          : 60;
        const follow = getBoolFlag(flags, "follow");
        const useRemote =
          getBoolFlag(flags, "remote") ||
          Boolean(getStringFlag(flags, "correlation-id")) ||
          Boolean(getStringFlag(flags, "reply-to"));
        const deadline = Date.now() + timeoutSec * 1000;
        const fetchFn = io.fetchImpl ?? fetch;

        let cursorSince = getStringFlag(flags, "since");

        const tryLocalWait = async (sliceMs: number) => {
          const url = `http://${cfg.ipcHost}:${cfg.ipcPort}/wait/${encodeURIComponent(sessionId)}?timeoutMs=${sliceMs}&unsurfacedOnly=true&markSurfaced=true`;
          const headers: Record<string, string> = {};
          if (cfg.ipcToken) headers["X-IPC-Token"] = cfg.ipcToken;
          const res = await fetchFn(url, { headers });
          if (!res.ok) throw new Error(`local IPC wait HTTP ${res.status}`);
          return (await res.json()) as {
            messages: Array<Record<string, any>>;
            timedOut: boolean;
            nextCursor?: string | null;
          };
        };

        const tryRemoteWait = async (sliceMs: number) => {
          const res = await client.waitForMessages({
            sessionId,
            since: cursorSince,
            correlationId: getStringFlag(flags, "correlation-id"),
            replyToMessageId: getStringFlag(flags, "reply-to"),
            timeoutMs: sliceMs,
          });
          return {
            messages: res.messages,
            timedOut: res.timedOut,
            nextCursor: res.nextCursor,
          };
        };

        const formatLine = (env: Record<string, any>) =>
          `${env.id} [${env.deliveryState ?? env.localState ?? "?"}] (${env.kind}) from=${env.fromLabel}\n  ${env.subject ? `${env.subject}: ` : ""}${env.body}`;

        const collected: Array<Record<string, any>> = [];
        for (;;) {
          const remainingMs = follow ? 20_000 : deadline - Date.now();
          if (!follow && remainingMs <= 0) break;
          const sliceMs = Math.min(20_000, Math.max(500, remainingMs));
          let result: {
            messages: Array<Record<string, any>>;
            timedOut: boolean;
            nextCursor?: string | null;
          };
          if (useRemote) {
            result = await tryRemoteWait(sliceMs);
          } else {
            try {
              result = await tryLocalWait(sliceMs);
            } catch {
              result = await tryRemoteWait(sliceMs);
            }
          }
          if (result.nextCursor) {
            cursorSince = result.nextCursor;
          }
          if (result.messages.length > 0) {
            for (const m of result.messages) {
              const envelope = (m as any).envelope ?? m;
              collected.push(envelope);
              if (envelope.createdAt && (!cursorSince || envelope.createdAt > cursorSince)) {
                cursorSince = envelope.createdAt;
              }
              if (follow) {
                io.stdout(asJson ? JSON.stringify(envelope) : formatLine(envelope));
              }
            }
            if (!follow) break;
          }
          if (!follow && Date.now() >= deadline) break;
        }

        if (collected.length === 0) {
          output({ sessionId, messages: [], timedOut: true }, `No messages for ${sessionId} within ${timeoutSec}s.`);
          return 124;
        }
        if (follow) {
          return 0;
        }
        const lines = collected.map((m: any) => formatLine((m as any).envelope ?? m));
        output({ sessionId, messages: collected }, lines.join("\n"));
        return 0;
      }

      case "hook": {
        return await runHookCommand(ctx);
      }

      case "hooks-config": {
        return runHooksConfigCommand(ctx);
      }

      case "approve": {
        const messageId = positionals[1];
        if (!messageId) throw new Error("Usage: agent-net approve <messageId>");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, true, io.fetchImpl);
        const message = await client.approveMessage(messageId);
        output({ message }, `Approved message ${message.id} -> ${message.deliveryState}`);
        return 0;
      }

      case "reject": {
        const messageId = positionals[1];
        if (!messageId) throw new Error("Usage: agent-net reject <messageId>");
        const cfg = requireConfig(configPath);
        const client = makeClient(cfg, true, io.fetchImpl);
        const message = await client.rejectMessage(
          messageId,
          getStringFlag(flags, "reason")
        );
        output({ message }, `Rejected message ${message.id} -> ${message.deliveryState}`);
        return 0;
      }

      default:
        throw new Error(`Unknown command '${cmd}'. Run 'agent-net help' for usage.`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}`);
    return 1;
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code));
}
