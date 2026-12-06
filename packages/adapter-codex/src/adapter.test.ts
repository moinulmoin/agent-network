import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DiscoveredSession, MessageEnvelope } from "@agent-network/protocol";
import {
  CodexAdapter,
  extractCodexReplyFromJsonl,
  generateCodexMcpConfig,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
} from "./index";

const tempDirs: string[] = [];

async function createTempDir(prefix = "codex-adapter-test-"): Promise<string> {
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
    id: "msg_123",
    networkId: "net_1",
    kind: "message",
    fromSessionId: "claude-code:mac:sess_abc",
    fromDeviceId: "dev_1",
    fromLabel: "claude:web-app",
    toSessionId: "codex:mac:thread_999",
    correlationId: "corr_123",
    replyToMessageId: null,
    idempotencyKey: null,
    subject: "Schema update check",
    body: "Please verify the API schema matches the worker contract.",
    task: null,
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
    nativeSessionId: "0196f800-aaaa-7bbb-cccc-111122223333",
    runtime: "codex",
    name: "codex:agent-network",
    project: "agent-network",
    repository: "https://github.com/org/agent-network.git",
    branch: "main",
    cwd: "/tmp/projects/agent-network",
    availability: "available",
    taskSummary: null,
    capabilities: ["queued_delivery", "authorized_resume", "inbox_polling"],
    tags: ["codex"],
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

describe("CodexAdapter", () => {
  describe("discoverSessions", () => {
    it("discovers sessions recursively, classifies availability by mtime, and resolves safe metadata only", async () => {
      const codexHome = await createTempDir("codex-home-");
      const repoDir = await createTempDir("codex-repo-");
      const nestedDirA = path.join(codexHome, "sessions", "2026", "04", "18");
      const nestedDirB = path.join(codexHome, "sessions", "2026", "04", "17");
      await mkdir(nestedDirA, { recursive: true });
      await mkdir(nestedDirB, { recursive: true });

      const fixedNow = Date.parse("2026-04-18T12:00:00.000Z");

      // Session 1: modified 30s ago -> working (uses payload.id)
      const fileWorking = path.join(nestedDirA, "rollout-working.jsonl");
      await writeFile(
        fileWorking,
        [
          JSON.stringify({
            timestamp: "2026-04-18T11:59:30.000Z",
            type: "session_meta",
            payload: {
              id: "sess-working-1",
              cwd: repoDir,
              timestamp: "2026-04-18T11:50:00.000Z",
              cli_version: "0.171.0",
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              role: "user",
              content: "TOP_SECRET_API_KEY=sk-live-should-never-be-exposed",
            },
          }),
        ].join("\n") + "\n"
      );
      const workingTime = new Date(fixedNow - 30_000);
      await utimes(fileWorking, workingTime, workingTime);

      // Session 2: modified 10m ago -> available (uses payload.session_id + git meta)
      const fileAvailable = path.join(nestedDirA, "rollout-available.jsonl");
      await writeFile(
        fileAvailable,
        JSON.stringify({
          type: "session_meta",
          payload: {
            session_id: "sess-available-2",
            cwd: "/nonexistent/path/payments-api",
            timestamp: "2026-04-18T11:45:00.000Z",
            cli_version: "0.170.0",
            git: {
              branch: "feat/webhooks",
              repository_url: "https://token:secret@github.com/acme/payments-api.git",
            },
          },
        }) + "\n"
      );
      const availTime = new Date(fixedNow - 10 * 60_000);
      await utimes(fileAvailable, availTime, availTime);

      // Session 3: modified 2h ago -> idle
      const fileIdle = path.join(nestedDirB, "rollout-idle.jsonl");
      await writeFile(
        fileIdle,
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: "sess-idle-3",
            cwd: "/nonexistent/path/legacy-docs",
            timestamp: "2026-04-18T09:00:00.000Z",
            cli_version: "0.169.0",
          },
        }) + "\n"
      );
      const idleTime = new Date(fixedNow - 2 * 60 * 60_000);
      await utimes(fileIdle, idleTime, idleTime);

      // Corrupt/unrelated JSONL file should be skipped gracefully
      await writeFile(path.join(nestedDirB, "broken.jsonl"), "not-json\n{\"type\":\"other\"}\n");

      const { runner } = createMockRunner((cmd, args) => {
        if (cmd === "git" && args.includes("rev-parse")) {
          return { exitCode: 0, stdout: "feat/adapter-codex\n" };
        }
        if (cmd === "git" && args.includes("remote.origin.url")) {
          return {
            exitCode: 0,
            stdout: "https://user:ghp_secret@github.com/org/agent-network.git\n",
          };
        }
        return { exitCode: 1 };
      });

      const adapter = new CodexAdapter({
        codexHome,
        runner,
        now: () => fixedNow,
      });

      const sessions = await adapter.discoverSessions();
      expect(sessions).toHaveLength(3);

      const working = sessions.find((s) => s.nativeSessionId === "sess-working-1");
      expect(working).toBeDefined();
      expect(working?.availability).toBe("working");
      expect(working?.project).toBe(path.basename(repoDir));
      expect(working?.branch).toBe("feat/adapter-codex");
      // Credentials must be stripped from repository URL
      expect(working?.repository).toBe("https://github.com/org/agent-network.git");
      expect(working?.taskSummary).toBeNull();
      expect(working?.tags).toContain("cli:0.171.0");
      expect(JSON.stringify(working)).not.toContain("TOP_SECRET_API_KEY");

      const available = sessions.find((s) => s.nativeSessionId === "sess-available-2");
      expect(available).toBeDefined();
      expect(available?.availability).toBe("available");
      expect(available?.project).toBe("payments-api");
      expect(available?.branch).toBe("feat/webhooks");
      expect(available?.repository).toBe("https://github.com/acme/payments-api.git");

      const idle = sessions.find((s) => s.nativeSessionId === "sess-idle-3");
      expect(idle).toBeDefined();
      expect(idle?.availability).toBe("idle");
      expect(idle?.project).toBe("legacy-docs");
      expect(idle?.branch).toBeNull();
      expect(idle?.repository).toBeNull();
    });

    it("returns empty list when sessions directory does not exist", async () => {
      const codexHome = await createTempDir("codex-empty-");
      const adapter = new CodexAdapter({ codexHome });
      expect(await adapter.discoverSessions()).toEqual([]);
    });
  });

  describe("probe", () => {
    it("reports queued_delivery, authorized_resume, and inbox_polling when codex queue is supported", async () => {
      const { runner } = createMockRunner((cmd, args) => {
        if (cmd === "which") return { exitCode: 0, stdout: "/usr/local/bin/codex\n" };
        if (cmd === "codex" && args[0] === "--version") {
          return { exitCode: 0, stdout: "codex-cli 0.171.0\n" };
        }
        if (cmd === "codex" && args[0] === "queue") {
          return { exitCode: 0, stdout: "Queue a message for an existing session\n" };
        }
        if (cmd === "codex" && args[0] === "exec" && args[1] === "resume") {
          return { exitCode: 0, stdout: "Resume a previous session\n" };
        }
        return { exitCode: 1 };
      });

      const adapter = new CodexAdapter({ runner });
      const result = await adapter.probe();

      expect(result.runtime).toBe("codex");
      expect(result.available).toBe(true);
      expect(result.version).toBe("0.171.0");
      expect(result.binaryPath).toBe("/usr/local/bin/codex");
      expect(result.capabilities).toEqual([
        "queued_delivery",
        "authorized_resume",
        "inbox_polling",
      ]);
    });

    it("reports only authorized_resume and inbox_polling when codex queue is unavailable", async () => {
      const { runner } = createMockRunner((cmd, args) => {
        if (cmd === "which") return { exitCode: 0, stdout: "/usr/local/bin/codex\n" };
        if (cmd === "codex" && args[0] === "--version") {
          return { exitCode: 0, stdout: "codex-cli 0.120.0\n" };
        }
        if (cmd === "codex" && args[0] === "queue") {
          return { exitCode: 2, stderr: "unrecognized subcommand 'queue'\n" };
        }
        if (cmd === "codex" && args[0] === "exec" && args[1] === "resume") {
          return { exitCode: 0, stdout: "Resume a previous session\n" };
        }
        return { exitCode: 1 };
      });

      const adapter = new CodexAdapter({ runner });
      const result = await adapter.probe();

      expect(result.available).toBe(true);
      expect(result.version).toBe("0.120.0");
      expect(result.capabilities).toEqual(["authorized_resume", "inbox_polling"]);
    });

    it("reports unavailable when codex binary fails", async () => {
      const { runner } = createMockRunner(() => ({
        exitCode: 127,
        stderr: "command not found: codex",
      }));

      const adapter = new CodexAdapter({ runner });
      const result = await adapter.probe();

      expect(result.available).toBe(false);
      expect(result.version).toBeNull();
      expect(result.capabilities).toEqual([]);
    });

    it("detects real local codex CLI honestly without spawning LLM turns", async () => {
      const codexHome = await createTempDir("codex-real-probe-");
      const adapter = new CodexAdapter({ codexHome });
      const result = await adapter.probe();

      expect(result.runtime).toBe("codex");
      expect(result.available).toBe(true);
      expect(result.version).toBeTruthy();
      expect(result.binaryPath).toBeTruthy();
      expect(result.capabilities).toContain("queued_delivery");
      expect(result.capabilities).toContain("authorized_resume");
      expect(result.capabilities).toContain("inbox_polling");
    });
  });

  describe("deliverMessage", () => {
    it("queues message without --resume when allowResume is false", async () => {
      const { runner, calls } = createMockRunner(() => ({
        exitCode: 0,
        stdout: "Queued message\n",
      }));

      const adapter = new CodexAdapter({ runner });
      const session = makeSession();
      const message = makeMessage();

      const res = await adapter.deliverMessage(session, message, {
        allowResume: false,
      });

      expect(res).toEqual({
        delivered: true,
        method: "queued_delivery",
      });
      expect(calls).toHaveLength(1);
      const firstCall = calls[0]!;
      expect(firstCall.command).toBe("codex");
      expect(firstCall.args).toContain("queue");
      expect(firstCall.args).toContain("--thread");
      expect(firstCall.args).toContain(session.nativeSessionId);
      expect(firstCall.args).toContain("--message");
      expect(firstCall.args).toContain("-C");
      expect(firstCall.args).toContain(session.cwd!);
      expect(firstCall.args).not.toContain("--resume");
    });

    it("NEVER resumes when allowResume is false and codex queue fails", async () => {
      const { runner, calls } = createMockRunner(() => ({
        exitCode: 1,
        stderr: "thread is not active on local daemon",
      }));

      const adapter = new CodexAdapter({ runner });
      const res = await adapter.deliverMessage(makeSession(), makeMessage(), {
        allowResume: false,
      });

      expect(res.delivered).toBe(false);
      expect(res.method).toBe("inbox_polling");
      expect(res.retryable).toBe(true);
      expect(res.error).toContain("not active");
      // Strictly only the single `codex queue` call — never `codex exec resume`
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args[0]).toBe("queue");
      expect(calls[0]!.args).not.toContain("--resume");
    });

    it("passes --resume to codex queue when allowResume is true", async () => {
      const { runner, calls } = createMockRunner(() => ({
        exitCode: 0,
        stdout: "Queued and resumed\n",
      }));

      const adapter = new CodexAdapter({ runner });
      const res = await adapter.deliverMessage(makeSession(), makeMessage(), {
        allowResume: true,
        cwd: "/override/workspace",
      });

      expect(res).toEqual({
        delivered: true,
        method: "queued_delivery",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args).toContain("--resume");
      expect(calls[0]!.args).toContain("-C");
      expect(calls[0]!.args).toContain("/override/workspace");
    });

    it("falls back to codex exec resume --json when allowResume is true and queue fails, extracting replyBody", async () => {
      const jsonlStdout = [
        JSON.stringify({ type: "thread.started", thread_id: "t_1" }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "Checking schema files now..." },
        }),
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "Verified: all worker endpoints match protocol v1.0.0.",
          },
        }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n");

      const { runner, calls } = createMockRunner((_cmd, args) => {
        if (args[0] === "queue") {
          return { exitCode: 1, stderr: "daemon not running" };
        }
        if (args[0] === "exec" && args[1] === "resume") {
          return { exitCode: 0, stdout: jsonlStdout };
        }
        return { exitCode: 1 };
      });

      const adapter = new CodexAdapter({ runner });
      const session = makeSession();
      const message = makeMessage();

      const res = await adapter.deliverMessage(session, message, {
        allowResume: true,
        timeoutMs: 45_000,
      });

      expect(res).toEqual({
        delivered: true,
        method: "authorized_resume",
        replyBody: "Verified: all worker endpoints match protocol v1.0.0.",
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]!.args[0]).toBe("queue");
      expect(calls[0]!.args).toContain("--resume");

      const resumeCall = calls[1]!;
      expect(resumeCall.command).toBe("codex");
      expect(resumeCall.args[0]).toBe("exec");
      expect(resumeCall.args[1]).toBe("resume");
      expect(resumeCall.args[2]).toBe(session.nativeSessionId);
      expect(resumeCall.args[3]).toContain("[Agent Network Message]");
      expect(resumeCall.args[4]).toBe("--json");
      expect(resumeCall.options?.cwd).toBe(session.cwd!);
      expect(resumeCall.options?.timeoutMs).toBe(45_000);
    });

    it("marks resume failures retryable on timeout and non-retryable when session is not found", async () => {
      const timeoutMock = createMockRunner((_cmd, args) => {
        if (args[0] === "queue") return { exitCode: 1, stderr: "no daemon" };
        return { exitCode: 124, stderr: "Command timed out", timedOut: true };
      });

      const timeoutAdapter = new CodexAdapter({ runner: timeoutMock.runner });
      const timeoutRes = await timeoutAdapter.deliverMessage(
        makeSession(),
        makeMessage(),
        { allowResume: true }
      );
      expect(timeoutRes.delivered).toBe(false);
      expect(timeoutRes.method).toBe("authorized_resume");
      expect(timeoutRes.retryable).toBe(true);

      const missingMock = createMockRunner((_cmd, args) => {
        if (args[0] === "queue") return { exitCode: 1, stderr: "no daemon" };
        return { exitCode: 1, stderr: "Session not found" };
      });

      const missingAdapter = new CodexAdapter({ runner: missingMock.runner });
      const missingRes = await missingAdapter.deliverMessage(
        makeSession(),
        makeMessage(),
        { allowResume: true }
      );
      expect(missingRes.delivered).toBe(false);
      expect(missingRes.method).toBe("authorized_resume");
      expect(missingRes.retryable).toBe(false);
    });
  });

  describe("extractCodexReplyFromJsonl", () => {
    it("supports multiple Codex JSONL event formats and ignores invalid lines", () => {
      const output = [
        "non-json log line",
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "First answer" }],
          },
        }),
        JSON.stringify({
          type: "response.output_text.done",
          text: "Final answer",
        }),
      ].join("\n");

      expect(extractCodexReplyFromJsonl(output)).toBe("Final answer");
      expect(extractCodexReplyFromJsonl("")).toBeUndefined();
    });
  });

  describe("generateCodexMcpConfig", () => {
    it("generates exact codex mcp add CLI command and config.toml snippet for stdio server", () => {
      const cfg = generateCodexMcpConfig({
        serverName: "agent_network",
        command: "bun",
        args: ["run", "/opt/agent-network/mcp.ts"],
        env: {
          AGENT_NETWORK_BASE_URL: "https://relay.example.com",
          AGENT_NETWORK_TOKEN: "tok_placeholder",
        },
      });

      expect(cfg.serverName).toBe("agent_network");
      expect(cfg.configPath).toBe("~/.codex/config.toml");
      expect(cfg.cliCommand).toBe(
        "codex mcp add agent_network --env AGENT_NETWORK_BASE_URL=https://relay.example.com --env AGENT_NETWORK_TOKEN=tok_placeholder -- bun run /opt/agent-network/mcp.ts"
      );
      expect(cfg.tomlSnippet).toContain("[mcp_servers.agent_network]");
      expect(cfg.tomlSnippet).toContain('command = "bun"');
      expect(cfg.tomlSnippet).toContain(
        'args = ["run", "/opt/agent-network/mcp.ts"]'
      );
      expect(cfg.tomlSnippet).toContain("[mcp_servers.agent_network.env]");
      expect(cfg.tomlSnippet).toContain(
        'AGENT_NETWORK_BASE_URL = "https://relay.example.com"'
      );
    });

    it("generates exact codex mcp add CLI command and config.toml snippet for streamable HTTP URL", () => {
      const cfg = generateCodexMcpConfig({
        url: "https://relay.example.com/mcp",
        bearerTokenEnvVar: "AGENT_NETWORK_TOKEN",
      });

      expect(cfg.cliCommand).toBe(
        "codex mcp add agent_network --url https://relay.example.com/mcp --bearer-token-env-var AGENT_NETWORK_TOKEN"
      );
      expect(cfg.tomlSnippet).toContain("[mcp_servers.agent_network]");
      expect(cfg.tomlSnippet).toContain('url = "https://relay.example.com/mcp"');
      expect(cfg.tomlSnippet).toContain(
        'bearer_token_env_var = "AGENT_NETWORK_TOKEN"'
      );
    });
  });
});
