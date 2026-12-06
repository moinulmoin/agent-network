import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DiscoveredSession, MessageEnvelope } from "@agent-network/protocol";
import {
  ClaudeAdapter,
  generateClaudeMcpConfig,
  parseClaudeResumeOutput,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
} from "./index";

const tempDirs: string[] = [];

async function createTempDir(prefix = "claude-adapter-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeMessage(overrides: Partial<MessageEnvelope> = {}): MessageEnvelope {
  const now = "2026-04-18T12:00:00.000Z";
  return {
    id: "msg_456",
    networkId: "net_1",
    kind: "task_request",
    fromSessionId: "codex:mac:thread_1",
    fromDeviceId: "dev_1",
    fromLabel: "codex:backend",
    toSessionId: "claude-code:mac:sess_999",
    correlationId: "corr_456",
    replyToMessageId: null,
    idempotencyKey: null,
    subject: "Review migration",
    body: "Please inspect the SQL migration.",
    task: {
      title: "Review SQL migration",
      instructions: "Verify foreign keys and indexes.",
      acceptanceCriteria: ["No full table lock", "Indexes match query predicates"],
      priority: "high",
      context: {},
      constraints: ["Do not apply migration"],
    },
    result: null,
    deliveryState: "persisted",
    deliveryAttempts: 0,
    error: null,
    ttlSeconds: 3600,
    expiresAt: "2026-04-18T13:00:00.000Z",
    createdAt: now,
    updatedAt: now,
    persistedAt: now,
    receivedAt: null,
    submittedAt: null,
    respondedAt: null,
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<DiscoveredSession> = {}
): DiscoveredSession {
  return {
    nativeSessionId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
    runtime: "claude-code",
    name: "tidy-otter",
    project: "agent-network",
    repository: "https://github.com/org/agent-network.git",
    branch: "main",
    cwd: "/tmp/projects/agent-network",
    availability: "idle",
    taskSummary: null,
    capabilities: ["authorized_resume", "inbox_polling"],
    tags: ["claude-code"],
    lastActivityAt: "2026-04-18T12:00:00.000Z",
    ...overrides,
  };
}

interface RecordedCall {
  command: string;
  args: string[];
  options?: CommandRunOptions;
}

function createMockRunner(
  handler: (
    command: string,
    args: string[],
    options?: CommandRunOptions
  ) => Partial<CommandRunResult> | Promise<Partial<CommandRunResult>>
): { runner: CommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = async (command, args, options) => {
    calls.push({ command, args, options });
    const partial = await handler(command, args, options);
    return {
      exitCode: partial.exitCode ?? 0,
      stdout: partial.stdout ?? "",
      stderr: partial.stderr ?? "",
      timedOut: partial.timedOut ?? false,
    };
  };
  return { runner, calls };
}

describe("ClaudeAdapter", () => {
  describe("discoverSessions", () => {
    it("merges active sessions from claude agents --json with recent projects/*.jsonl files", async () => {
      const claudeHome = await createTempDir("claude-home-");
      const repoDir = await createTempDir("claude-repo-");
      const projA = path.join(claudeHome, "projects", "-tmp-repo-a");
      const projB = path.join(claudeHome, "projects", "-tmp-repo-b");
      await mkdir(projA, { recursive: true });
      await mkdir(projB, { recursive: true });

      const fixedNow = Date.parse("2026-04-18T12:00:00.000Z");

      // Session 1: exists in both projects/ AND claude agents --json (active/working)
      const file1 = path.join(projA, "sess-active-1.jsonl");
      await writeFile(
        file1,
        [
          JSON.stringify({
            type: "user",
            sessionId: "sess-active-1",
            cwd: repoDir,
            gitBranch: "feat/claude-adapter",
            slug: "clever-fox",
            timestamp: "2026-04-18T11:55:00.000Z",
            message: {
              role: "user",
              content: "SECRET_TOKEN=ghp_never_leak_this",
            },
          }),
        ].join("\n") + "\n"
      );
      const t1 = new Date(fixedNow - 60_000);
      await utimes(file1, t1, t1);

      // Session 2: exists only in projects/ (idle)
      const file2 = path.join(projB, "sess-idle-2.jsonl");
      await writeFile(
        file2,
        [
          JSON.stringify({ type: "queue-operation", timestamp: "2026-04-18T10:00:00.000Z" }),
          JSON.stringify({
            type: "assistant",
            sessionId: "sess-idle-2",
            cwd: "/nonexistent/workspace/dashboard-ui",
            gitBranch: "main",
            slug: "quiet-owl",
            timestamp: "2026-04-18T10:05:00.000Z",
          }),
        ].join("\n") + "\n"
      );
      const t2 = new Date(fixedNow - 2 * 60 * 60_000);
      await utimes(file2, t2, t2);

      // Active sessions returned by `claude agents --json`
      const agentsJson = JSON.stringify([
        {
          sessionId: "sess-active-1",
          status: "running",
          cwd: repoDir,
          updatedAt: "2026-04-18T11:59:45.000Z",
        },
        {
          id: "sess-live-only-3",
          name: "bg-watcher",
          status: "waiting",
          cwd: "/nonexistent/workspace/worker-api",
          branch: "release/v1",
          updatedAt: "2026-04-18T11:59:50.000Z",
          supportsLiveDelivery: true,
        },
        {
          id: "sess-completed-ignore",
          status: "completed",
        },
      ]);

      const { runner } = createMockRunner((cmd, args) => {
        if (cmd === "claude" && args[0] === "agents" && args[1] === "--json") {
          return { exitCode: 0, stdout: agentsJson };
        }
        if (cmd === "git" && args.includes("rev-parse")) {
          return { exitCode: 0, stdout: "feat/claude-adapter\n" };
        }
        if (cmd === "git" && args.includes("remote.origin.url")) {
          return {
            exitCode: 0,
            stdout: "https://x-access-token:secret@github.com/org/agent-network.git\n",
          };
        }
        return { exitCode: 1 };
      });

      const adapter = new ClaudeAdapter({
        claudeHome,
        runner,
        now: () => fixedNow,
      });

      const sessions = await adapter.discoverSessions();
      expect(sessions).toHaveLength(3);

      // Active working session comes first and merges metadata from jsonl
      const active1 = sessions.find((s) => s.nativeSessionId === "sess-active-1");
      expect(active1).toBeDefined();
      expect(active1?.availability).toBe("working");
      expect(active1?.name).toBe("clever-fox");
      expect(active1?.project).toBe(path.basename(repoDir));
      expect(active1?.branch).toBe("feat/claude-adapter");
      expect(active1?.repository).toBe("https://github.com/org/agent-network.git");
      expect(active1?.capabilities).toEqual(["authorized_resume", "inbox_polling"]);
      expect(active1?.taskSummary).toBeNull();
      expect(JSON.stringify(active1)).not.toContain("SECRET_TOKEN");

      // Active-only session that supports live delivery
      const live3 = sessions.find((s) => s.nativeSessionId === "sess-live-only-3");
      expect(live3).toBeDefined();
      expect(live3?.availability).toBe("available");
      expect(live3?.project).toBe("worker-api");
      expect(live3?.branch).toBe("release/v1");
      expect(live3?.capabilities).toEqual([
        "live_delivery",
        "authorized_resume",
        "inbox_polling",
      ]);

      // Idle session from projects/
      const idle2 = sessions.find((s) => s.nativeSessionId === "sess-idle-2");
      expect(idle2).toBeDefined();
      expect(idle2?.availability).toBe("idle");
      expect(idle2?.name).toBe("quiet-owl");
      expect(idle2?.project).toBe("dashboard-ui");
      expect(idle2?.branch).toBe("main");
      expect(idle2?.capabilities).toEqual(["authorized_resume", "inbox_polling"]);
    });

    it("respects maxSessions and handles missing directories gracefully", async () => {
      const claudeHome = await createTempDir("claude-cap-");
      const projDir = path.join(claudeHome, "projects", "-tmp-many");
      await mkdir(projDir, { recursive: true });

      for (let i = 0; i < 5; i++) {
        const file = path.join(projDir, `sess-${i}.jsonl`);
        await writeFile(
          file,
          JSON.stringify({
            sessionId: `sess-${i}`,
            cwd: `/tmp/proj-${i}`,
            timestamp: `2026-04-18T10:0${i}:00.000Z`,
          }) + "\n"
        );
      }

      const { runner } = createMockRunner(() => ({ exitCode: 1 }));
      const adapter = new ClaudeAdapter({
        claudeHome,
        runner,
        maxSessions: 2,
        enableGitLookup: false,
      });

      const sessions = await adapter.discoverSessions();
      expect(sessions).toHaveLength(2);
    });
  });

  describe("probe", () => {
    it("reports honest capabilities without live_delivery when no active session supports it", async () => {
      const { runner } = createMockRunner((cmd, args) => {
        if (cmd === "which") return { exitCode: 0, stdout: "/usr/local/bin/claude\n" };
        if (cmd === "claude" && args[0] === "--version") {
          return { exitCode: 0, stdout: "2.1.331 (Claude Code)\n" };
        }
        if (cmd === "claude" && args[0] === "agents" && args[1] === "--help") {
          return { exitCode: 0, stdout: "Usage: claude agents [options]\n" };
        }
        if (cmd === "claude" && args[0] === "agents" && args[1] === "--json") {
          return { exitCode: 0, stdout: "[]\n" };
        }
        return { exitCode: 1 };
      });

      const adapter = new ClaudeAdapter({ runner });
      const probe = await adapter.probe();

      expect(probe.runtime).toBe("claude-code");
      expect(probe.available).toBe(true);
      expect(probe.version).toBe("2.1.331");
      expect(probe.binaryPath).toBe("/usr/local/bin/claude");
      expect(probe.capabilities).toEqual(["authorized_resume", "inbox_polling"]);
    });

    it("includes live_delivery only when an active session explicitly reports support", async () => {
      const { runner } = createMockRunner((cmd, args) => {
        if (cmd === "which") return { exitCode: 0, stdout: "/usr/local/bin/claude\n" };
        if (cmd === "claude" && args[0] === "--version") {
          return { exitCode: 0, stdout: "2.1.331 (Claude Code)\n" };
        }
        if (cmd === "claude" && args[0] === "agents" && args[1] === "--help") {
          return { exitCode: 0, stdout: "Usage: claude agents [options]\n" };
        }
        if (cmd === "claude" && args[0] === "agents" && args[1] === "--json") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { id: "live-1", status: "active", supportsLiveDelivery: true },
            ]),
          };
        }
        return { exitCode: 1 };
      });

      const adapter = new ClaudeAdapter({ runner });
      const probe = await adapter.probe();

      expect(probe.capabilities).toEqual([
        "live_delivery",
        "authorized_resume",
        "inbox_polling",
      ]);
    });

    it("reports unavailable when claude CLI is missing", async () => {
      const { runner } = createMockRunner(() => ({
        exitCode: 127,
        stderr: "claude: command not found",
      }));

      const adapter = new ClaudeAdapter({ runner });
      const probe = await adapter.probe();

      expect(probe.available).toBe(false);
      expect(probe.version).toBeNull();
      expect(probe.capabilities).toEqual([]);
    });

    it("detects real local claude CLI honestly without spawning LLM turns", async () => {
      const claudeHome = await createTempDir("claude-real-probe-");
      const adapter = new ClaudeAdapter({ claudeHome });
      const probe = await adapter.probe();

      expect(probe.runtime).toBe("claude-code");
      expect(probe.available).toBe(true);
      expect(probe.version).toBeTruthy();
      expect(probe.binaryPath).toBeTruthy();
      expect(probe.capabilities).toContain("authorized_resume");
      expect(probe.capabilities).toContain("inbox_polling");
    });
  });

  describe("deliverMessage", () => {
    it("NEVER invokes claude -p --resume when allowResume is false", async () => {
      const { runner, calls } = createMockRunner(() => ({
        exitCode: 0,
        stdout: '{"result":"should never run"}',
      }));

      const adapter = new ClaudeAdapter({ runner });
      const res = await adapter.deliverMessage(makeSession(), makeMessage(), {
        allowResume: false,
      });

      expect(calls).toHaveLength(0);
      expect(res).toEqual({
        delivered: false,
        method: "inbox_polling",
        retryable: false,
        error:
          "Session resume is disabled by policy; message remains in inbox for MCP/CLI polling",
      });
    });

    it("invokes claude -p --resume --output-format json when allowResume is true and extracts replyBody", async () => {
      const { runner, calls } = createMockRunner(() => ({
        exitCode: 0,
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Migration looks clean: all foreign keys are indexed.",
          session_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
        }),
      }));

      const adapter = new ClaudeAdapter({ runner });
      const session = makeSession();
      const message = makeMessage();

      const res = await adapter.deliverMessage(session, message, {
        allowResume: true,
        timeoutMs: 60_000,
      });

      expect(res).toEqual({
        delivered: true,
        method: "authorized_resume",
        replyBody: "Migration looks clean: all foreign keys are indexed.",
      });
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.command).toBe("claude");
      expect(call.args[0]).toBe("-p");
      expect(call.args[1]).toBe("--resume");
      expect(call.args[2]).toBe(session.nativeSessionId);
      expect(call.args[3]).toBe("--output-format");
      expect(call.args[4]).toBe("json");
      expect(call.args[5]).toContain("[Agent Network Message]");
      expect(call.args[5]).toContain("Task: Review SQL migration [priority: high]");
      expect(call.options?.cwd).toBe(session.cwd!);
      expect(call.options?.timeoutMs).toBe(60_000);
    });

    it("handles JSON error result, timeouts (retryable), and missing sessions (non-retryable)", async () => {
      const jsonErrMock = createMockRunner(() => ({
        exitCode: 0,
        stdout: JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: "No conversation found with session ID xyz",
        }),
      }));
      const jsonErrAdapter = new ClaudeAdapter({ runner: jsonErrMock.runner });
      const jsonErrRes = await jsonErrAdapter.deliverMessage(
        makeSession(),
        makeMessage(),
        { allowResume: true }
      );
      expect(jsonErrRes.delivered).toBe(false);
      expect(jsonErrRes.method).toBe("authorized_resume");
      expect(jsonErrRes.retryable).toBe(false);
      expect(jsonErrRes.error).toContain("No conversation found");

      const timeoutMock = createMockRunner(() => ({
        exitCode: 124,
        stderr: "Command timed out after 1000ms",
        timedOut: true,
      }));
      const timeoutAdapter = new ClaudeAdapter({ runner: timeoutMock.runner });
      const timeoutRes = await timeoutAdapter.deliverMessage(
        makeSession(),
        makeMessage(),
        { allowResume: true, timeoutMs: 1000 }
      );
      expect(timeoutRes.delivered).toBe(false);
      expect(timeoutRes.method).toBe("authorized_resume");
      expect(timeoutRes.retryable).toBe(true);
    });
  });

  describe("parseClaudeResumeOutput", () => {
    it("parses single JSON object and multi-line JSON fallback", () => {
      const single = parseClaudeResumeOutput(
        JSON.stringify({ type: "result", is_error: false, result: "Done." })
      );
      expect(single).toEqual({ isError: false, result: "Done." });

      const multi = parseClaudeResumeOutput(
        [
          "warning: something",
          JSON.stringify({ type: "result", is_error: false, result: "Final." }),
        ].join("\n")
      );
      expect(multi).toEqual({ isError: false, result: "Final." });
    });
  });

  describe("generateClaudeMcpConfig", () => {
    it("generates exact claude mcp add CLI command and .mcp.json snippet for stdio server", () => {
      const cfg = generateClaudeMcpConfig({
        serverName: "agent-network",
        scope: "project",
        command: "bun",
        args: ["run", "/opt/agent-network/mcp.ts"],
        env: {
          AGENT_NETWORK_BASE_URL: "https://relay.example.com",
        },
      });

      expect(cfg.serverName).toBe("agent-network");
      expect(cfg.configPath).toBe(".mcp.json");
      expect(cfg.cliCommand).toBe(
        "claude mcp add --scope project agent-network -e AGENT_NETWORK_BASE_URL=https://relay.example.com -- bun run /opt/agent-network/mcp.ts"
      );
      const parsed = JSON.parse(cfg.mcpJsonSnippet);
      expect(parsed).toEqual({
        mcpServers: {
          "agent-network": {
            type: "stdio",
            command: "bun",
            args: ["run", "/opt/agent-network/mcp.ts"],
            env: {
              AGENT_NETWORK_BASE_URL: "https://relay.example.com",
            },
          },
        },
      });
    });

    it("generates exact claude mcp add CLI command and .mcp.json snippet for HTTP server", () => {
      const cfg = generateClaudeMcpConfig({
        serverName: "agent-network",
        transport: "http",
        scope: "user",
        url: "https://relay.example.com/mcp",
        headers: {
          Authorization: "Bearer ${AGENT_NETWORK_TOKEN}",
        },
      });

      expect(cfg.cliCommand).toBe(
        "claude mcp add --scope user --transport http agent-network https://relay.example.com/mcp --header 'Authorization: Bearer ${AGENT_NETWORK_TOKEN}'"
      );
      const parsed = JSON.parse(cfg.mcpJsonSnippet);
      expect(parsed.mcpServers["agent-network"]).toEqual({
        type: "http",
        url: "https://relay.example.com/mcp",
        headers: {
          Authorization: "Bearer ${AGENT_NETWORK_TOKEN}",
        },
      });
    });
  });
});
