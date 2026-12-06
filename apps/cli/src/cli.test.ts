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
