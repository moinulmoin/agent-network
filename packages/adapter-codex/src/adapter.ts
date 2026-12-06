import { open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatMessageForAgent,
  type AdapterProbeResult,
  type AgentAdapter,
  type AgentAvailability,
  type DeliveryCapability,
  type DeliveryOptions,
  type DeliveryResult,
  type DiscoveredSession,
  type MessageEnvelope,
} from "@agent-network/protocol";
import { defaultCommandRunner, type CommandRunner } from "./runner";

const WORKING_WINDOW_MS = 2 * 60 * 1000;
const AVAILABLE_WINDOW_MS = 30 * 60 * 1000;
const METADATA_READ_BYTES = 64 * 1024;
const MAX_METADATA_LINES = 20;

export interface CodexAdapterOptions {
  codexHome?: string;
  binary?: string;
  runner?: CommandRunner;
  maxSessions?: number;
  now?: () => number;
  probeTimeoutMs?: number;
  queueTimeoutMs?: number;
  resumeTimeoutMs?: number;
  gitLookupTimeoutMs?: number;
  enableGitLookup?: boolean;
}

interface ParsedCodexMeta {
  nativeSessionId: string;
  cwd: string | null;
  timestamp: string | null;
  cliVersion: string | null;
  sessionName: string | null;
  gitBranch: string | null;
  gitRepository: string | null;
}

interface GitInfo {
  branch: string | null;
  repository: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeRepositoryUrl(raw: string | null): string | null {
  if (!raw) return null;
  // Strip any embedded credentials (e.g. https://user:token@host/org/repo.git)
  return raw.replace(/^(https?:\/\/)[^@\s/]+@/i, "$1");
}

function parseVersion(output: string): string | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?/);
  return match ? match[0] : trimmed.split(/\r?\n/)[0] ?? null;
}

function classifyAvailability(ageMs: number): AgentAvailability {
  if (ageMs <= WORKING_WINDOW_MS) return "working";
  if (ageMs <= AVAILABLE_WINDOW_MS) return "available";
  return "idle";
}

async function readLeadingLines(
  filePath: string,
  maxBytes = METADATA_READ_BYTES,
  maxLines = MAX_METADATA_LINES
): Promise<string[]> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    if (bytesRead === 0) return [];
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const lines = text.split(/\r?\n/);
    // Drop the last element if we hit maxBytes and likely truncated mid-line
    if (bytesRead === maxBytes && lines.length > 1) {
      lines.pop();
    }
    return lines.filter((line) => line.trim().length > 0).slice(0, maxLines);
  } finally {
    await handle.close();
  }
}

export function parseCodexSessionMetaLines(lines: string[]): ParsedCodexMeta | null {
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    const record = asRecord(parsed);
    if (!record || record.type !== "session_meta") {
      continue;
    }

    const payload = asRecord(record.payload) ?? record;
    const nativeSessionId =
      asNonEmptyString(payload.id) ?? asNonEmptyString(payload.session_id);
    if (!nativeSessionId) {
      continue;
    }

    const git = asRecord(payload.git);
    return {
      nativeSessionId,
      cwd: asNonEmptyString(payload.cwd),
      timestamp:
        asNonEmptyString(payload.timestamp) ?? asNonEmptyString(record.timestamp),
      cliVersion: asNonEmptyString(payload.cli_version),
      sessionName:
        asNonEmptyString(payload.name) ?? asNonEmptyString(payload.session_name),
      gitBranch: git ? asNonEmptyString(git.branch) : null,
      gitRepository: git
        ? sanitizeRepositoryUrl(
            asNonEmptyString(git.repository_url) ?? asNonEmptyString(git.repository)
          )
        : null,
    };
  }
  return null;
}

export function extractCodexReplyFromJsonl(stdout: string): string | undefined {
  const lines = stdout.split(/\r?\n/);
  let latestReply: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    const record = asRecord(parsed);
    if (!record) continue;

    // Format 1: { type: "item.completed", item: { type: "agent_message" | "message", text | content } }
    if (record.type === "item.completed") {
      const item = asRecord(record.item);
      if (item) {
        if (item.type === "agent_message") {
          const text = asNonEmptyString(item.text);
          if (text) latestReply = text;
        } else if (
          item.type === "message" &&
          (item.role === "assistant" || item.role === undefined)
        ) {
          const text = extractMessageContentText(item.content) ?? asNonEmptyString(item.text);
          if (text) latestReply = text;
        }
      }
      continue;
    }

    // Format 2: { type: "agent_message", message | text }
    if (record.type === "agent_message") {
      const text =
        asNonEmptyString(record.message) ?? asNonEmptyString(record.text);
      if (text) latestReply = text;
      continue;
    }

    // Format 3: { msg: { type: "agent_message", message: "..." } }
    const msg = asRecord(record.msg);
    if (msg && msg.type === "agent_message") {
      const text = asNonEmptyString(msg.message) ?? asNonEmptyString(msg.text);
      if (text) latestReply = text;
      continue;
    }

    // Format 4: { type: "response.output_text.done", text: "..." }
    if (record.type === "response.output_text.done") {
      const text = asNonEmptyString(record.text);
      if (text) latestReply = text;
      continue;
    }

    // Format 5: { type: "message", role: "assistant", content: ... }
    if (record.type === "message" && record.role === "assistant") {
      const text = extractMessageContentText(record.content);
      if (text) latestReply = text;
    }
  }

  return latestReply;
}

function extractMessageContentText(content: unknown): string | null {
  const direct = asNonEmptyString(content);
  if (direct) return direct;

  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    const rec = asRecord(part);
    if (!rec) continue;
    if (
      rec.type === "output_text" ||
      rec.type === "text" ||
      rec.type === undefined
    ) {
      const text = asNonEmptyString(rec.text);
      if (text) parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

function isNonRetryableResumeError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("not found") ||
    lower.includes("no such session") ||
    lower.includes("unknown session") ||
    lower.includes("invalid session") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication")
  );
}

async function collectJsonlFiles(dir: string): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const info = await stat(fullPath);
          results.push({ filePath: fullPath, mtimeMs: info.mtimeMs });
        } catch {
          // Skip unreadable or concurrently deleted files
        }
      }
    }
  }

  await walk(dir);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

export class CodexAdapter implements AgentAdapter {
  readonly runtime = "codex" as const;

  private readonly codexHome: string;
  private readonly binary: string;
  private readonly runner: CommandRunner;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly probeTimeoutMs: number;
  private readonly queueTimeoutMs: number;
  private readonly resumeTimeoutMs: number;
  private readonly gitLookupTimeoutMs: number;
  private readonly enableGitLookup: boolean;
  private cachedProbe: AdapterProbeResult | null = null;

  constructor(options: CodexAdapterOptions = {}) {
    this.codexHome =
      options.codexHome ??
      process.env.CODEX_HOME ??
      path.join(os.homedir(), ".codex");
    this.binary = options.binary ?? "codex";
    this.runner = options.runner ?? defaultCommandRunner;
    this.maxSessions = options.maxSessions ?? 50;
    this.now = options.now ?? (() => Date.now());
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
    this.queueTimeoutMs = options.queueTimeoutMs ?? 15_000;
    this.resumeTimeoutMs = options.resumeTimeoutMs ?? 120_000;
    this.gitLookupTimeoutMs = options.gitLookupTimeoutMs ?? 2_000;
    this.enableGitLookup = options.enableGitLookup ?? true;
  }

  async probe(): Promise<AdapterProbeResult> {
    const notes: string[] = [];

    const whichResult = await this.runner("which", [this.binary], {
      timeoutMs: this.probeTimeoutMs,
    });
    const binaryPath =
      whichResult.exitCode === 0 ? asNonEmptyString(whichResult.stdout) : null;

    const versionResult = await this.runner(this.binary, ["--version"], {
      timeoutMs: this.probeTimeoutMs,
    });

    if (versionResult.exitCode !== 0) {
      const reason =
        asNonEmptyString(versionResult.stderr) ??
        asNonEmptyString(versionResult.stdout) ??
        `exit code ${versionResult.exitCode}`;
      notes.push(`Codex CLI not available (${reason})`);
      const result: AdapterProbeResult = {
        runtime: this.runtime,
        available: false,
        version: null,
        binaryPath,
        capabilities: [],
        notes,
      };
      this.cachedProbe = result;
      return result;
    }

    const version = parseVersion(versionResult.stdout || versionResult.stderr);
    notes.push(
      `Detected Codex CLI${version ? ` ${version}` : ""}${binaryPath ? ` at ${binaryPath}` : ""}`
    );

    const [queueHelp, resumeHelp] = await Promise.all([
      this.runner(this.binary, ["queue", "--help"], {
        timeoutMs: this.probeTimeoutMs,
      }),
      this.runner(this.binary, ["exec", "resume", "--help"], {
        timeoutMs: this.probeTimeoutMs,
      }),
    ]);

    const supportsQueue = queueHelp.exitCode === 0;
    const supportsExecResume = resumeHelp.exitCode === 0;

    const capabilities: DeliveryCapability[] = [];
    if (supportsQueue) {
      capabilities.push("queued_delivery", "authorized_resume", "inbox_polling");
      notes.push("Supports `codex queue` for queued delivery and optional authorized resume");
    } else if (supportsExecResume) {
      capabilities.push("authorized_resume", "inbox_polling");
      notes.push(
        "`codex queue` not supported by this CLI version; falling back to `codex exec resume` when authorized"
      );
    } else {
      capabilities.push("inbox_polling");
      notes.push(
        "Neither `codex queue` nor `codex exec resume` detected; only inbox polling is available"
      );
    }

    const result: AdapterProbeResult = {
      runtime: this.runtime,
      available: true,
      version,
      binaryPath,
      capabilities,
      notes,
    };
    this.cachedProbe = result;
    return result;
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    const sessionsDir = path.join(this.codexHome, "sessions");
    const files = await collectJsonlFiles(sessionsDir);
    if (files.length === 0) {
      return [];
    }

    const gitCache = new Map<string, GitInfo>();
    const discovered = new Map<string, DiscoveredSession>();
    const nowMs = this.now();
    const defaultCapabilities: DeliveryCapability[] = this.cachedProbe
      ? this.cachedProbe.available
        ? [...this.cachedProbe.capabilities]
        : ["inbox_polling"]
      : ["queued_delivery", "authorized_resume", "inbox_polling"];

    for (const file of files) {
      if (discovered.size >= this.maxSessions) {
        break;
      }

      let lines: string[];
      try {
        lines = await readLeadingLines(file.filePath);
      } catch {
        continue;
      }

      const meta = parseCodexSessionMetaLines(lines);
      if (!meta) {
        continue;
      }

      if (discovered.has(meta.nativeSessionId)) {
        continue;
      }

      const project = meta.cwd ? asNonEmptyString(path.basename(meta.cwd)) : null;

      let repository = meta.gitRepository;
      let branch = meta.gitBranch;
      if (meta.cwd && this.enableGitLookup && (!repository || !branch)) {
        const gitInfo = await this.lookupGitInfo(meta.cwd, gitCache);
        repository = repository ?? gitInfo.repository;
        branch = branch ?? gitInfo.branch;
      }

      const ageMs = Math.max(0, nowMs - file.mtimeMs);
      const availability = classifyAvailability(ageMs);
      const lastActivityAt = new Date(file.mtimeMs).toISOString();

      const tags = ["codex"];
      if (meta.cliVersion) {
        tags.push(`cli:${meta.cliVersion}`);
      }

      const name =
        meta.sessionName ??
        (project
          ? `codex:${project}`
          : `codex:${meta.nativeSessionId.slice(0, 8)}`);

      discovered.set(meta.nativeSessionId, {
        nativeSessionId: meta.nativeSessionId,
        runtime: this.runtime,
        name,
        project,
        repository,
        branch,
        cwd: meta.cwd,
        availability,
        taskSummary: null,
        capabilities: [...defaultCapabilities],
        tags,
        lastActivityAt,
      });
    }

    return Array.from(discovered.values()).sort((a, b) =>
      b.lastActivityAt.localeCompare(a.lastActivityAt)
    );
  }

  async deliverMessage(
    session: DiscoveredSession,
    message: MessageEnvelope,
    options: DeliveryOptions
  ): Promise<DeliveryResult> {
    const formatted = this.formatIncomingMessage(message);
    const effectiveCwd = options.cwd ?? session.cwd ?? null;

    const queueArgs: string[] = [
      "queue",
      "--thread",
      session.nativeSessionId,
      "--message",
      formatted,
    ];

    // CRITICAL POLICY GUARD: never pass --resume unless explicitly authorized
    if (options.allowResume === true) {
      queueArgs.push("--resume");
    }

    if (effectiveCwd) {
      queueArgs.push("-C", effectiveCwd);
    }

    const queueResult = await this.runner(this.binary, queueArgs, {
      cwd: effectiveCwd ?? undefined,
      env: { CODEX_HOME: this.codexHome },
      timeoutMs: options.timeoutMs ?? this.queueTimeoutMs,
    });

    if (queueResult.exitCode === 0) {
      return {
        delivered: true,
        method: "queued_delivery",
      };
    }

    const queueError =
      asNonEmptyString(queueResult.stderr) ??
      asNonEmptyString(queueResult.stdout) ??
      `codex queue failed with exit code ${queueResult.exitCode}`;

    // CRITICAL POLICY GUARD: never fall back to codex exec resume when allowResume is false
    if (options.allowResume !== true) {
      return {
        delivered: false,
        method: "inbox_polling",
        retryable: true,
        error: `${queueError}; session resume is disabled by policy`,
      };
    }

    const resumeArgs = [
      "exec",
      "resume",
      session.nativeSessionId,
      formatted,
      "--json",
    ];

    const resumeResult = await this.runner(this.binary, resumeArgs, {
      cwd: effectiveCwd ?? undefined,
      env: { CODEX_HOME: this.codexHome },
      timeoutMs: options.timeoutMs ?? this.resumeTimeoutMs,
    });

    if (resumeResult.exitCode === 0) {
      const replyBody = extractCodexReplyFromJsonl(resumeResult.stdout);
      return {
        delivered: true,
        method: "authorized_resume",
        ...(replyBody !== undefined ? { replyBody } : {}),
      };
    }

    const resumeError =
      asNonEmptyString(resumeResult.stderr) ??
      asNonEmptyString(resumeResult.stdout) ??
      `codex exec resume failed with exit code ${resumeResult.exitCode}`;

    return {
      delivered: false,
      method: "authorized_resume",
      retryable: resumeResult.timedOut || !isNonRetryableResumeError(resumeError),
      error: resumeError,
    };
  }

  formatIncomingMessage(message: MessageEnvelope): string {
    return formatMessageForAgent(message);
  }

  private async lookupGitInfo(
    cwd: string,
    cache: Map<string, GitInfo>
  ): Promise<GitInfo> {
    const cached = cache.get(cwd);
    if (cached) return cached;

    const empty: GitInfo = { branch: null, repository: null };

    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        cache.set(cwd, empty);
        return empty;
      }
    } catch {
      cache.set(cwd, empty);
      return empty;
    }

    const [branchRes, repoRes] = await Promise.all([
      this.runner("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
        timeoutMs: this.gitLookupTimeoutMs,
      }),
      this.runner("git", ["-C", cwd, "config", "--get", "remote.origin.url"], {
        timeoutMs: this.gitLookupTimeoutMs,
      }),
    ]);

    const rawBranch =
      branchRes.exitCode === 0 ? asNonEmptyString(branchRes.stdout) : null;
    const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;

    const repository =
      repoRes.exitCode === 0
        ? sanitizeRepositoryUrl(asNonEmptyString(repoRes.stdout))
        : null;

    const result: GitInfo = { branch, repository };
    cache.set(cwd, result);
    return result;
  }
}

export function createCodexAdapter(options?: CodexAdapterOptions): CodexAdapter {
  return new CodexAdapter(options);
}
