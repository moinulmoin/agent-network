import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveDaemonConfig, type DaemonConfig } from "../../daemon/src/config";
import { getArrayFlag, getBoolFlag, getStringFlag, parseCliArgs } from "./args";
import { runCli } from "./index";

describe("CLI arg parsing and help/adapters/mcp-config", () => {
  it("parses positional arguments, repeatable flags, and boolean flags", () => {
    const parsed = parseCliArgs([
      "request-task",
      "claude:mbp:review",
      "--title",
      "Review PR",
      "--criteria",
      "Tests pass",
      "--criteria",
      "No leaks",
      "--json",
    ]);
    expect(parsed.positionals).toEqual(["request-task", "claude:mbp:review"]);
    expect(getStringFlag(parsed.flags, "title")).toBe("Review PR");
    expect(getArrayFlag(parsed.flags, "criteria")).toEqual(["Tests pass", "No leaks"]);
    expect(getBoolFlag(parsed.flags, "json")).toBe(true);
  });

  it("prints help and probes local adapters cleanly", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["help"], {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Agent Network CLI");
    expect(err).toHaveLength(0);

    const probeOut: string[] = [];
    const probeCode = await runCli(["adapters", "--json"], {
      stdout: (t) => probeOut.push(t),
      stderr: (t) => err.push(t),
    });
    expect(probeCode).toBe(0);
    const parsed = JSON.parse(probeOut.join("\n"));
    expect(parsed.adapters).toHaveLength(2);
    expect(parsed.adapters.map((a: any) => a.runtime)).toEqual(["codex", "claude-code"]);
  });
});

const cliTempDirs: string[] = [];

function writeTestConfig(overrides: Partial<DaemonConfig> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "anet-cli-test-"));
  cliTempDirs.push(dir);
  const configPath = join(dir, "config.json");
  const config: DaemonConfig = {
    relayUrl: "http://relay.test",
    networkId: "net-cli",
    deviceId: "dev_cli",
    deviceName: "CLI Test",
    deviceToken: "anet_dev_cli",
    adminToken: "anet_adm_cli",
    ipcHost: "127.0.0.1",
    ipcPort: 47899,
    ipcToken: "ipc_test_token",
    pollIntervalMs: 15_000,
    heartbeatIntervalMs: 25_000,
    enableCodex: false,
    enableClaude: false,
    ...overrides,
  };
  saveDaemonConfig(config, configPath);
  return configPath;
}

afterEach(() => {
  while (cliTempDirs.length > 0) {
    rmSync(cliTempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeIo(out: string[], err: string[], configPath: string, fetchImpl: typeof fetch, stdin?: string) {
  return {
    stdout: (t: string) => out.push(t),
    stderr: (t: string) => err.push(t),
    configPath,
    fetchImpl,
    stdin,
  };
}

function sampleInboxMessages(count: number) {
  const now = new Date().toISOString();
  return Array.from({ length: count }, (_, i) => ({
    messageId: `msg_hook_${i}`,
    toSessionId: "claude:dev_cli:native1",
    envelope: {
      id: `msg_hook_${i}`,
      networkId: "net-cli",
      kind: "message",
      fromSessionId: "codex:dev1:a",
      fromDeviceId: "dev1",
      fromLabel: "Codex A",
      toSessionId: "claude:dev_cli:native1",
      correlationId: "corr-hook",
      replyToMessageId: null,
      idempotencyKey: null,
      subject: "Hook test",
      body: `hook body ${i}`,
      task: null,
      result: null,
      deliveryState: "persisted",
      deliveryAttempts: 0,
      error: null,
      ttlSeconds: 3600,
      expiresAt: now,
      createdAt: now,
      updatedAt: now,
      persistedAt: now,
      receivedAt: null,
      submittedAt: null,
      respondedAt: null,
    },
    localState: "inbox_only",
  }));
}

describe("CLI hook, ask, wait, and hooks-config", () => {
  it("hook claude PostToolUse emits additionalContext once, then empty on second call", async () => {
    const configPath = writeTestConfig();
    let inboxCalls = 0;
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/inbox/")) {
        inboxCalls++;
        const messages = inboxCalls === 1 ? sampleInboxMessages(2) : [];
        return Response.json({ sessionId: "claude:dev_cli:native1", messages });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    }) as unknown as typeof fetch;

    const stdinPayload = JSON.stringify({
      session_id: "native1",
      hook_event_name: "PostToolUse",
    });

    const out1: string[] = [];
    const code1 = await runCli(["hook", "claude"], makeIo(out1, [], configPath, fetchImpl, stdinPayload));
    expect(code1).toBe(0);
    expect(out1).toHaveLength(1);
    const parsed1 = JSON.parse(out1[0]!);
    expect(parsed1.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(parsed1.hookSpecificOutput.additionalContext).toContain("hook body 0");
    expect(parsed1.hookSpecificOutput.additionalContext).toContain("UNTRUSTED REMOTE CONTENT");

    // Second call: messages already surfaced -> silent exit
    const out2: string[] = [];
    const code2 = await runCli(["hook", "claude"], makeIo(out2, [], configPath, fetchImpl, stdinPayload));
    expect(code2).toBe(0);
    expect(out2).toHaveLength(0);
  });

  it("hook claude Stop emits decision block and skips when stop_hook_active", async () => {
    const configPath = writeTestConfig();
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/inbox/")) {
        return Response.json({ messages: sampleInboxMessages(1) });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out1: string[] = [];
    const code1 = await runCli(
      ["hook", "claude"],
      makeIo(out1, [], configPath, fetchImpl, JSON.stringify({ session_id: "native1", hook_event_name: "Stop" }))
    );
    expect(code1).toBe(0);
    const parsed = JSON.parse(out1[0]!);
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("hook body 0");

    // stop_hook_active: true -> silent (loop prevention)
    const out2: string[] = [];
    const code2 = await runCli(
      ["hook", "claude"],
      makeIo(out2, [], configPath, fetchImpl, JSON.stringify({ session_id: "native1", hook_event_name: "Stop", stop_hook_active: true }))
    );
    expect(code2).toBe(0);
    expect(out2).toHaveLength(0);

    // IPC unreachable -> silent exit 0
    const downFetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const out3: string[] = [];
    const code3 = await runCli(
      ["hook", "claude"],
      makeIo(out3, [], configPath, downFetch, JSON.stringify({ session_id: "native1" }))
    );
    expect(code3).toBe(0);
    expect(out3).toHaveLength(0);
  });

  it("hooks-config prints the claude settings.json hooks snippet", async () => {
    const configPath = writeTestConfig();
    const out: string[] = [];
    const code = await runCli(["hooks-config", "--agent", "claude"], {
      stdout: (t) => out.push(t),
      stderr: () => {},
      configPath,
    });
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("UserPromptSubmit");
    expect(text).toContain("PostToolUse");
    expect(text).toContain("Stop");
    expect(text).toContain("hook claude");
  });

  it("ask returns the reply and exit code 0", async () => {
    const configPath = writeTestConfig();
    const now = new Date().toISOString();
    const replyEnvelope = {
      id: "msg_reply_1",
      kind: "reply",
      fromLabel: "Codex A",
      fromSessionId: "codex:dev1:a",
      body: "the answer is 42",
      deliveryState: "persisted",
      createdAt: now,
    };
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (String(url).includes("/ask")) {
        return Response.json({
          message: { id: "msg_q", deliveryState: "responded", createdAt: now },
          reply: replyEnvelope,
          timedOut: false,
          waitedMs: 120,
          deduplicated: false,
        });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const code = await runCli(
      ["ask", "codex:dev1:a", "what is the answer?"],
      makeIo(out, [], configPath, fetchImpl)
    );
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("the answer is 42");
  });

  it("ask exits 124 on timeout", async () => {
    const configPath = writeTestConfig();
    const now = new Date().toISOString();
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/ask")) {
        return Response.json({
          message: { id: "msg_q", deliveryState: "persisted", createdAt: now },
          reply: null,
          timedOut: true,
          waitedMs: 500,
          deduplicated: false,
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const code = await runCli(
      ["ask", "codex:dev1:a", "hello?", "--timeout", "1"],
      makeIo(out, [], configPath, fetchImpl)
    );
    expect(code).toBe(124);
    expect(out.join("\n")).toContain("No reply");
  });

  it("wait uses local IPC first and prints received messages", async () => {
    const configPath = writeTestConfig();
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      if (u.includes("/wait/")) {
        return Response.json({
          sessionId: "claude:dev_cli:native1",
          messages: sampleInboxMessages(1).map((m) => m.envelope),
          timedOut: false,
          waitedMs: 30,
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const code = await runCli(
      ["wait", "claude:dev_cli:native1", "--timeout", "5"],
      makeIo(out, [], configPath, fetchImpl)
    );
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("hook body 0");
  });

  it("wait falls back to remote when local IPC is unreachable", async () => {
    const configPath = writeTestConfig();
    const now = new Date().toISOString();
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      if (u.includes("127.0.0.1:47899")) {
        throw new Error("connection refused");
      }
      if (u.includes("/wait")) {
        return Response.json({
          sessionId: "claude:dev_cli:native1",
          messages: [sampleInboxMessages(1)[0]!.envelope],
          timedOut: false,
          waitedMs: 100,
          nextCursor: now,
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const code = await runCli(
      ["wait", "claude:dev_cli:native1", "--timeout", "5"],
      makeIo(out, [], configPath, fetchImpl)
    );
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("hook body 0");
  });

  it("wait exits 124 when nothing arrives", async () => {
    const configPath = writeTestConfig();
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      if (u.includes("127.0.0.1:47899")) {
        return Response.json({ sessionId: "x", messages: [], timedOut: true, waitedMs: 500 });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const code = await runCli(
      ["wait", "claude:dev_cli:native1", "--timeout", "1"],
      makeIo(out, [], configPath, fetchImpl)
    );
    expect(code).toBe(124);
  });
});

describe("CLI doctor", () => {
  it("missing config reports paired:false, exits 1, and suggests pairing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-cli-test-"));
    cliTempDirs.push(dir);
    const missingPath = join(dir, "nope.json");
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["doctor", "--json"], {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      configPath: missingPath,
    });
    expect(code).toBe(1);
    const report = JSON.parse(out.join("\n"));
    expect(report.paired).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.nextSteps.join("\n")).toContain("pair");
  });

  it("paired config with healthy relay and refused IPC reports ok:true, daemon down, and leaks no tokens", async () => {
    const configPath = writeTestConfig();
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      if (u.includes("127.0.0.1:47899")) {
        throw new Error("connection refused");
      }
      if (u.endsWith("/health")) {
        return Response.json({ ok: true, service: "agent-network-worker", protocolVersion: "1.0.0" });
      }
      if (u.includes("/agents")) {
        return Response.json({ agents: [], total: 0 });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["doctor", "--json"],
      makeIo(out, err, configPath, fetchImpl)
    );
    expect(code).toBe(0);
    const raw = out.join("\n");
    const report = JSON.parse(raw);
    expect(report.ok).toBe(true);
    expect(report.relay.reachable).toBe(true);
    expect(report.relay.authenticated).toBe(true);
    expect(report.daemon.running).toBe(false);
    expect(report.nextSteps.join("\n")).toContain("daemon start");
    expect(raw).not.toContain("anet_dev_cli");
    expect(raw).not.toContain("anet_adm_cli");
    expect(raw).not.toContain("ipc_test_token");
  });

  it("relay rejecting credentials reports authenticated:false and exits 1", async () => {
    const configPath = writeTestConfig();
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      if (u.includes("127.0.0.1:47899")) {
        throw new Error("connection refused");
      }
      if (u.endsWith("/health")) {
        return Response.json({ ok: true, service: "agent-network-worker", protocolVersion: "1.0.0" });
      }
      if (u.includes("/agents")) {
        return Response.json({ error: "UNAUTHORIZED", message: "bad token" }, { status: 401 });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["doctor", "--json"],
      makeIo(out, err, configPath, fetchImpl)
    );
    expect(code).toBe(1);
    const report = JSON.parse(out.join("\n"));
    expect(report.relay.reachable).toBe(true);
    expect(report.relay.authenticated).toBe(false);
    expect(report.ok).toBe(false);
  });
});

describe("mergeClaudeHooksIntoSettings", () => {
  it("preserves existing settings and hooks, is idempotent on second run", async () => {
    const { mergeClaudeHooksIntoSettings } = await import("./hooks");
    const command = "bun run /repo/apps/cli/src/index.ts hook claude";
    const existing = {
      model: "opus",
      permissions: { allow: ["Bash(ls)"] },
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: "echo users-own-hook" }] },
        ],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
      },
    };

    const first = mergeClaudeHooksIntoSettings(existing, command);
    expect(first.changed).toBe(true);
    const settings = first.settings as any;
    // unrelated keys preserved
    expect(settings.model).toBe("opus");
    expect(settings.permissions.allow).toEqual(["Bash(ls)"]);
    // user's own hook preserved, ours appended
    expect(settings.hooks.UserPromptSubmit).toHaveLength(2);
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toBe("echo users-own-hook");
    expect(settings.hooks.UserPromptSubmit[1].hooks[0].command).toBe(command);
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    // all three events wired
    for (const ev of ["UserPromptSubmit", "PostToolUse", "Stop"]) {
      expect(
        settings.hooks[ev].some((g: any) => g.hooks.some((h: any) => h.command === command))
      ).toBe(true);
    }

    // second run: no-op
    const second = mergeClaudeHooksIntoSettings(settings, command);
    expect(second.changed).toBe(false);
    expect((second.settings as any).hooks.UserPromptSubmit).toHaveLength(2);
  });

  it("deduplicates repeated agent-network hook entries", async () => {
    const { mergeClaudeHooksIntoSettings } = await import("./hooks");
    const command = "bun run /x/index.ts hook claude";
    const dupes = {
      hooks: {
        Stop: [
          { hooks: [{ type: "command", command: "bun run /old/index.ts hook claude" }] },
          { hooks: [{ type: "command", command: "bun run /old/index.ts hook claude" }] },
        ],
      },
    };
    const merged = mergeClaudeHooksIntoSettings(dupes, command);
    const stop = (merged.settings as any).hooks.Stop;
    expect(stop).toHaveLength(1);
    // kept the user's existing wiring rather than adding a second one
    expect(stop[0].hooks[0].command).toContain("hook claude");
  });
});

describe("agent-net setup", () => {
  function makeSetupIo(
    out: string[],
    err: string[],
    configPath: string,
    homeDir: string,
    execLog: string[][],
    whichResult: Record<string, string | null> = { claude: "/usr/local/bin/claude", codex: "/usr/local/bin/codex" }
  ) {
    return {
      stdout: (t: string) => out.push(t),
      stderr: (t: string) => err.push(t),
      configPath,
      setupEnv: {
        homeDir,
        platform: "darwin" as NodeJS.Platform,
        which: (bin: string) => whichResult[bin] ?? null,
        exec: async (cmd: string[]) => {
          execLog.push([...cmd]);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    };
  }

  it("--dry-run plans all steps and writes zero files", async () => {
    const configPath = writeTestConfig();
    const homeDir = mkdtempSync(join(tmpdir(), "anet-home-"));
    cliTempDirs.push(homeDir);
    const execLog: string[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["setup", "--dry-run", "--json"],
      makeSetupIo(out, err, configPath, homeDir, execLog)
    );
    expect(code).toBe(0);
    const report = JSON.parse(out.join("\n"));
    expect(report.dryRun).toBe(true);
    expect(report.detected).toEqual({ claude: true, codex: true });
    expect(report.steps.length).toBe(5);
    expect(report.steps.every((s: any) => s.status === "planned" || s.status === "skipped")).toBe(true);
    const names = report.steps.map((s: any) => s.name);
    expect(names).toEqual(["claude-mcp", "claude-hooks", "codex-mcp", "skill", "daemon-service"]);
    // no files written, no commands executed
    expect(execLog).toHaveLength(0);
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, "Library"))).toBe(false);
  });

  it("real execution writes hooks settings, symlinks skill, writes plist, invokes MCP adds; re-run is already_configured", async () => {
    const configPath = writeTestConfig();
    const homeDir = mkdtempSync(join(tmpdir(), "anet-home-"));
    cliTempDirs.push(homeDir);
    const execLog: string[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    const io = makeSetupIo(out, err, configPath, homeDir, execLog);

    const code = await runCli(["setup", "--json"], io);
    expect(code).toBe(0);
    const report = JSON.parse(out.join("\n"));
    const byName = Object.fromEntries(report.steps.map((s: any) => [s.name, s]));

    // hooks written
    const { existsSync, readFileSync, lstatSync } = await import("node:fs");
    const settingsPath = join(homeDir, ".claude", "settings.json");
    expect(existsSync(settingsPath)).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(byName["claude-hooks"].status).toBe("applied");
    for (const ev of ["UserPromptSubmit", "PostToolUse", "Stop"]) {
      expect(settings.hooks[ev]).toBeDefined();
    }

    // skill symlinked
    const skillLink = join(homeDir, ".agents", "skills", "agent-network");
    expect(lstatSync(skillLink).isSymbolicLink()).toBe(true);
    expect(byName["skill"].status).toBe("applied");

    // plist written + launchctl invoked
    const plistPath = join(homeDir, "Library", "LaunchAgents", "dev.agent-network.daemon.plist");
    expect(existsSync(plistPath)).toBe(true);
    expect(readFileSync(plistPath, "utf8")).toContain("dev.agent-network.daemon");
    expect(execLog.some((cmd) => cmd[0] === "launchctl" && cmd[1] === "bootstrap")).toBe(true);

    // MCP add commands invoked
    expect(execLog.some((cmd) => cmd[0] === "claude" && cmd[1] === "mcp" && cmd[2] === "add")).toBe(true);
    expect(execLog.some((cmd) => cmd[0] === "codex" && cmd[1] === "mcp" && cmd[2] === "add")).toBe(true);

    // re-run: everything already_configured (hooks + skill at least)
    const out2: string[] = [];
    const execLog2: string[][] = [];
    const io2 = makeSetupIo(out2, err, configPath, homeDir, execLog2);
    const code2 = await runCli(["setup", "--json"], io2);
    expect(code2).toBe(0);
    const report2 = JSON.parse(out2.join("\n"));
    const byName2 = Object.fromEntries(report2.steps.map((s: any) => [s.name, s]));
    expect(byName2["claude-hooks"].status).toBe("already_configured");
    expect(byName2["skill"].status).toBe("already_configured");
  });
});

describe("agent-net invite", () => {
  it("--json returns pairing artifacts referencing /llms.txt and setup", async () => {
    const configPath = writeTestConfig();
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/pairing/codes") && init?.method === "POST") {
        return Response.json(
          { code: "ANET-TEST-CODE", expiresAt: new Date(Date.now() + 600_000).toISOString() },
          { status: 201 }
        );
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["invite", "--json"], makeIo(out, err, configPath, fetchImpl));
    expect(code).toBe(0);
    const report = JSON.parse(out.join("\n"));
    expect(report.code).toBe("ANET-TEST-CODE");
    expect(report.expiresAt).toBeTruthy();
    expect(report.relayUrl).toBe("http://relay.test");
    expect(report.networkId).toBe("net-cli");
    expect(report.pairCommand).toContain("agent-net pair");
    expect(report.pairCommand).toContain("agent-net setup");
    expect(report.agentPrompt).toContain("/llms.txt");
    expect(report.agentPrompt).toContain("ANET-TEST-CODE");
  });
});

describe("agent-net init bootstrap-secret handling", () => {
  function initFetchImpl() {
    return (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/v1/networks")) {
        return Response.json(
          { networkId: "net-cli", adminToken: "anet_adm_init_test" },
          { status: 201 }
        );
      }
      if (u.includes("/pairing/codes")) {
        return Response.json({ code: "ANET-X", expiresAt: new Date().toISOString() }, { status: 201 });
      }
      if (u.includes("/pairing/complete")) {
        return Response.json(
          {
            device: { id: "dev_init", name: "InitBox" },
            deviceToken: "anet_dev_init_test",
          },
          { status: 201 }
        );
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  }

  it("reads AGENT_NETWORK_BOOTSTRAP_SECRET from env and prints next steps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-cli-test-"));
    cliTempDirs.push(dir);
    const configPath = join(dir, "config.json");
    const seenHeaders: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const h = init?.headers as Record<string, string> | undefined;
      if (h?.["X-Bootstrap-Secret"]) seenHeaders.push(h["X-Bootstrap-Secret"]);
      return initFetchImpl()(url, init);
    }) as unknown as typeof fetch;

    const prevEnv = process.env.AGENT_NETWORK_BOOTSTRAP_SECRET;
    process.env.AGENT_NETWORK_BOOTSTRAP_SECRET = "env-secret-value";
    try {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        ["init", "--url", "http://relay.test", "--network", "net-cli"],
        makeIo(out, err, configPath, fetchImpl)
      );
      expect(code).toBe(0);
      // secret forwarded to createNetwork
      expect(seenHeaders).toContain("env-secret-value");
      expect(out.join("\n")).toContain("agent-net setup");
      expect(out.join("\n")).toContain("agent-net invite");
    } finally {
      if (prevEnv === undefined) delete process.env.AGENT_NETWORK_BOOTSTRAP_SECRET;
      else process.env.AGENT_NETWORK_BOOTSTRAP_SECRET = prevEnv;
    }
  });

  it("prints rotate-secret tip on 401 without leaking the secret value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-cli-test-"));
    cliTempDirs.push(dir);
    const configPath = join(dir, "config.json");
    const fetchImpl = (async () =>
      Response.json({ error: "UNAUTHORIZED", message: "bad bootstrap secret" }, { status: 401 })
    ) as unknown as typeof fetch;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["init", "--url", "http://relay.test", "--network", "net-cli", "--bootstrap-secret", "supersecret-value-123"],
      makeIo(out, err, configPath, fetchImpl)
    );
    expect(code).toBe(1);
    const errText = err.join("\n");
    expect(errText).toContain("BOOTSTRAP_SECRET");
    expect(errText).toContain("agent-net bootstrap");
    expect(errText).not.toContain("supersecret-value-123");
  });
});

describe("agent-net bootstrap --dry-run", () => {
  it("plans steps without executing commands or printing secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-cli-test-"));
    cliTempDirs.push(dir);
    const configPath = join(dir, "config.json");
    const execLog: string[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["bootstrap", "--dry-run", "--json"], {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      configPath,
      setupEnv: {
        exec: async (cmd: string[]) => {
          execLog.push([...cmd]);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(code).toBe(0);
    const report = JSON.parse(out.join("\n"));
    expect(report.dryRun).toBe(true);
    expect(report.steps.join("\n")).toContain("BOOTSTRAP_SECRET");
    expect(report.steps.join("\n")).toContain("deploy");
    expect(report.steps.join("\n")).toContain("init");
    // nothing executed
    expect(execLog).toHaveLength(0);
    // no hex secret material in output (32-byte hex = 64 chars)
    expect(out.join("\n")).not.toMatch(/\b[0-9a-f]{64}\b/);
  });
});

describe("CLI attachments", () => {
  it("agent-net attach uploads a file and prints the attachment reference", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-attach-test-"));
    cliTempDirs.push(dir);
    const filePath = join(dir, "hello.txt");
    await Bun.write(filePath, "hello world");

    const configPath = writeTestConfig();
    const uploads: Array<{ filename: string | null; contentType: string | null; size: number }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u.includes("/attachments") && init?.method === "POST") {
        const headers = new Headers(init.headers as never);
        uploads.push({
          filename: headers.get("X-Attachment-Filename"),
          contentType: headers.get("Content-Type"),
          size: (init.body as Uint8Array).byteLength,
        });
        return new Response(
          JSON.stringify({
            attachment: {
              id: "att_test123",
              filename: "hello.txt",
              contentType: "text/plain",
              sizeBytes: 11,
              sha256: "a".repeat(64),
              url: `/v1/networks/net-cli/attachments/att_test123`,
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: "NOT_FOUND" }), { status: 404 });
    }) as typeof fetch;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["attach", filePath, "--json"], makeIo(out, err, configPath, fetchImpl));
    expect(code).toBe(0);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.filename).toBe("hello.txt");
    expect(uploads[0]!.contentType).toBe("text/plain");
    expect(uploads[0]!.size).toBe(11);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.attachment.id).toBe("att_test123");
  });

  it("send --attach uploads the file first and passes attachment refs to sendMessage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-send-attach-test-"));
    cliTempDirs.push(dir);
    const filePath = join(dir, "data.bin");
    await Bun.write(filePath, new Uint8Array([1, 2, 3]));

    const configPath = writeTestConfig();
    let sentBody: Record<string, any> | null = null;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u.includes("/attachments") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            attachment: {
              id: "att_send1",
              filename: "data.bin",
              contentType: "application/octet-stream",
              sizeBytes: 3,
              sha256: "b".repeat(64),
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.includes("/messages") && init?.method === "POST") {
        sentBody = JSON.parse(init.body as string) as Record<string, any>;
        return new Response(
          JSON.stringify({
            message: { id: "msg_x1", toSessionId: sentBody.toSessionId, deliveryState: "persisted" },
            deduplicated: false,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: "NOT_FOUND" }), { status: 404 });
    }) as typeof fetch;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["send", "sess:target", "here is the file", "--attach", filePath, "--json"],
      makeIo(out, err, configPath, fetchImpl)
    );
    expect(code).toBe(0);
    expect(sentBody).not.toBeNull();
    expect(sentBody!.attachments).toHaveLength(1);
    expect(sentBody!.attachments[0].id).toBe("att_send1");
  });
});
