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

const METADATA_READ_BYTES = 64 * 1024;
const MAX_METADATA_LINES = 30;
const RESUME_DISABLED_ERROR =
  "Session resume is disabled by policy; message remains in inbox for MCP/CLI polling";

export interface ClaudeAdapterOptions {
  claudeHome?: string;
  binary?: string;
  runner?: CommandRunner;
  maxSessions?: number;
  now?: () => number;
  probeTimeoutMs?: number;
  agentsTimeoutMs?: number;
  resumeTimeoutMs?: number;
  gitLookupTimeoutMs?: number;
  enableGitLookup?: boolean;
}

interface ParsedClaudeFileMeta {
  sessionId: string;
  cwd: string | null;
  gitBranch: string | null;
  slug: string | null;
  timestamp: string | null;
}

interface ParsedActiveAgent {
  nativeSessionId: string;
  name: string | null;
  cwd: string | null;
  gitBranch: string | null;
  availability: AgentAvailability;
  lastActivityAt: string | null;
  supportsLiveDelivery: boolean;
}

interface GitInfo {
  branch: string | null;
  repository: string | null;
}

interface ParsedClaudeResumeOutput {
  isError: boolean;
  result?: string;
  error?: string;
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
  return raw.replace(/^(https?:\/\/)[^@\s/]+@/i, "$1");
}

function parseVersion(output: string): string | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?/);
  return match ? match[0] : trimmed.split(/\r?\n/)[0] ?? null;
}

function classifyActiveStatus(rawStatus: string | null): AgentAvailability {
  if (!rawStatus) return "available";
  const lower = rawStatus.toLowerCase();
  if (
    lower.includes("work") ||
    lower.includes("run") ||
    lower.includes("busy") ||
    lower.includes("progress") ||
    lower.includes("stream")
  ) {
    return "working";
  }
  if (
    lower.includes("wait") ||
    lower.includes("ready") ||
    lower.includes("avail") ||
    lower.includes("active") ||
    lower.includes("open") ||
    lower.includes("idle")
  ) {
    return "available";
  }
  return "available";
}

function parseIsoTimestamp(value: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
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
    if (bytesRead === maxBytes && lines.length > 1) {
      lines.pop();
    }
    return lines.filter((line) => line.trim().length > 0).slice(0, maxLines);
  } finally {
    await handle.close();
  }
}

export function parseClaudeSessionMetaLines(
  lines: string[]
): ParsedClaudeFileMeta | null {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let slug: string | null = null;
  let timestamp: string | null = null;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    const record = asRecord(parsed);
    if (!record) continue;

    // Extract ONLY safe metadata fields; never touch message/prompt/content payloads.
    sessionId =
      sessionId ??
      asNonEmptyString(record.sessionId) ??
      asNonEmptyString(record.session_id);
    cwd = cwd ?? asNonEmptyString(record.cwd);
    gitBranch =
      gitBranch ??
      asNonEmptyString(record.gitBranch) ??
      asNonEmptyString(record.git_branch);
    slug = slug ?? asNonEmptyString(record.slug);
    timestamp = timestamp ?? parseIsoTimestamp(asNonEmptyString(record.timestamp));

    if (sessionId && cwd && gitBranch && slug && timestamp) {
      break;
    }
  }

  if (!sessionId) {
    return null;
  }

  return {
    sessionId,
    cwd,
    gitBranch,
    slug,
    timestamp,
  };
}

export function parseClaudeAgentsJson(stdout: string): ParsedActiveAgent[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  let items: unknown[] = [];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else {
    const rec = asRecord(parsed);
    if (rec && Array.isArray(rec.sessions)) {
      items = rec.sessions;
    } else if (rec && Array.isArray(rec.agents)) {
      items = rec.agents;
    }
  }

  const results: ParsedActiveAgent[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;

    const nativeSessionId =
      asNonEmptyString(rec.sessionId) ??
      asNonEmptyString(rec.session_id) ??
      asNonEmptyString(rec.id);
    if (!nativeSessionId) continue;

    const status =
      asNonEmptyString(rec.status) ?? asNonEmptyString(rec.state);
    if (status && ["completed", "stopped", "exited", "closed", "offline"].includes(status.toLowerCase())) {
      continue;
    }

    const cwd =
      asNonEmptyString(rec.cwd) ??
      asNonEmptyString(rec.workingDirectory) ??
      asNonEmptyString(rec.projectPath);
    const gitBranch =
      asNonEmptyString(rec.gitBranch) ??
      asNonEmptyString(rec.git_branch) ??
      asNonEmptyString(rec.branch);
    const name =
      asNonEmptyString(rec.slug) ??
      asNonEmptyString(rec.name) ??
      asNonEmptyString(rec.title);
    const lastActivityAt =
      parseIsoTimestamp(asNonEmptyString(rec.lastActivityAt)) ??
      parseIsoTimestamp(asNonEmptyString(rec.updatedAt)) ??
      parseIsoTimestamp(asNonEmptyString(rec.startedAt)) ??
      parseIsoTimestamp(asNonEmptyString(rec.timestamp));

    const supportsLiveDelivery =
      rec.supportsLiveDelivery === true ||
      rec.liveDelivery === true ||
      (Array.isArray(rec.capabilities) && rec.capabilities.includes("live_delivery"));

    results.push({
      nativeSessionId,
      name,
      cwd,
      gitBranch,
      availability: classifyActiveStatus(status),
      lastActivityAt,
      supportsLiveDelivery,
    });
  }

  return results;
}

export function parseClaudeResumeOutput(
  stdout: string
): ParsedClaudeResumeOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const tryParseObject = (raw: string): ParsedClaudeResumeOutput | null => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    const rec = asRecord(parsed);
    if (!rec) return null;

    const isError = rec.is_error === true || rec.subtype === "error";
    const result = asNonEmptyString(rec.result) ?? undefined;
    const error =
      asNonEmptyString(rec.error) ??
      (isError ? result : undefined);

    if (result !== undefined || error !== undefined || rec.type === "result") {
      return {
        isError,
        ...(result !== undefined ? { result } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }
    return null;
  };

  const whole = tryParseObject(trimmed);
  if (whole) return whole;

  // Fallback for multi-line JSON output: pick the last result object
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const candidate = tryParseObject(line.trim());
    if (candidate) return candidate;
  }

  return null;
}

function isNonRetryableResumeError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("not found") ||
    lower.includes("no conversation found") ||
    lower.includes("no such session") ||
    lower.includes("invalid session") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication")
  );
}

async function collectProjectJsonlFiles(
  projectsDir: string
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  let projectDirs;
  try {
    projectDirs = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: Array<{ filePath: string; mtimeMs: number }> = [];

  for (const dirEntry of projectDirs) {
    if (!dirEntry.isDirectory()) continue;
    const projectPath = path.join(projectsDir, dirEntry.name);
    let entries;
    try {
      entries = await readdir(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(projectPath, entry.name);
      try {
        const info = await stat(fullPath);
        files.push({ filePath: fullPath, mtimeMs: info.mtimeMs });
      } catch {
        // Skip unreadable files
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly runtime = "claude-code" as const;

  private readonly claudeHome: string;
  private readonly binary: string;
  private readonly runner: CommandRunner;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly probeTimeoutMs: number;
  private readonly agentsTimeoutMs: number;
  private readonly resumeTimeoutMs: number;
  private readonly gitLookupTimeoutMs: number;
  private readonly enableGitLookup: boolean;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.claudeHome =
      options.claudeHome ??
      process.env.CLAUDE_HOME ??
      path.join(os.homedir(), ".claude");
    this.binary = options.binary ?? "claude";
    this.runner = options.runner ?? defaultCommandRunner;
    this.maxSessions = options.maxSessions ?? 25;
    this.now = options.now ?? (() => Date.now());
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
    this.agentsTimeoutMs = options.agentsTimeoutMs ?? 10_000;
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
      notes.push(`Claude Code CLI not available (${reason})`);
      return {
        runtime: this.runtime,
        available: false,
        version: null,
        binaryPath,
        capabilities: [],
        notes,
      };
    }

    const version = parseVersion(versionResult.stdout || versionResult.stderr);
    notes.push(
      `Detected Claude Code CLI${version ? ` ${version}` : ""}${binaryPath ? ` at ${binaryPath}` : ""}`
    );

    const agentsHelp = await this.runner(this.binary, ["agents", "--help"], {
      timeoutMs: this.probeTimeoutMs,
    });
    const supportsAgentsCmd = agentsHelp.exitCode === 0;

    if (supportsAgentsCmd) {
      notes.push("Supports `claude agents --json` for active session discovery");
    } else {
      notes.push(
        "`claude agents` command unavailable; discovery relies on ~/.claude/projects session files"
      );
    }

    const capabilities: DeliveryCapability[] = [
      "authorized_resume",
      "inbox_polling",
    ];
    notes.push(
      "Delivery uses inbox polling by default; `claude -p --resume` is only invoked when allowResume is explicitly enabled"
    );

    // Honestly check whether any currently active session advertises live delivery
    if (supportsAgentsCmd) {
      const activeResult = await this.runner(this.binary, ["agents", "--json"], {
        timeoutMs: this.agentsTimeoutMs,
      });
      if (activeResult.exitCode === 0) {
        const activeSessions = parseClaudeAgentsJson(activeResult.stdout);
        if (activeSessions.some((session) => session.supportsLiveDelivery)) {
          capabilities.unshift("live_delivery");
          notes.push("One or more active sessions reported live delivery support");
        }
      }
    }

    return {
      runtime: this.runtime,
      available: true,
      version,
      binaryPath,
      capabilities,
      notes,
    };
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    const gitCache = new Map<string, GitInfo>();
    const activeById = new Map<string, ParsedActiveAgent>();

    const agentsResult = await this.runner(this.binary, ["agents", "--json"], {
      timeoutMs: this.agentsTimeoutMs,
    });
    if (agentsResult.exitCode === 0) {
      for (const agent of parseClaudeAgentsJson(agentsResult.stdout)) {
        activeById.set(agent.nativeSessionId, agent);
      }
    }

    const projectsDir = path.join(this.claudeHome, "projects");
    const files = await collectProjectJsonlFiles(projectsDir);

    const merged = new Map<string, DiscoveredSession>();

    // Populate from project JSONL files (capped at maxSessions)
    for (const file of files) {
      if (merged.size >= this.maxSessions) {
        break;
      }

      let lines: string[];
      try {
        lines = await readLeadingLines(file.filePath);
      } catch {
        continue;
      }

      const meta = parseClaudeSessionMetaLines(lines);
      if (!meta || merged.has(meta.sessionId)) {
        continue;
      }

      const active = activeById.get(meta.sessionId);
      const cwd = active?.cwd ?? meta.cwd;
      const project = cwd ? asNonEmptyString(path.basename(cwd)) : null;

      let branch = active?.gitBranch ?? meta.gitBranch;
      let repository: string | null = null;
      if (cwd && this.enableGitLookup) {
        const gitInfo = await this.lookupGitInfo(cwd, gitCache);
        repository = gitInfo.repository;
        branch = branch ?? gitInfo.branch;
      }

      const fileMtimeIso = new Date(file.mtimeMs).toISOString();
      const lastActivityAt =
        active?.lastActivityAt ??
        (meta.timestamp && meta.timestamp > fileMtimeIso
          ? meta.timestamp
          : fileMtimeIso);

      const availability: AgentAvailability = active
        ? active.availability
        : "idle";

      const capabilities: DeliveryCapability[] = active?.supportsLiveDelivery
        ? ["live_delivery", "authorized_resume", "inbox_polling"]
        : ["authorized_resume", "inbox_polling"];

      const name =
        active?.name ??
        meta.slug ??
        (project ? `claude:${project}` : `claude:${meta.sessionId.slice(0, 8)}`);

      const tags = ["claude-code"];
      if (active) {
        tags.push("active");
      }

      merged.set(meta.sessionId, {
        nativeSessionId: meta.sessionId,
        runtime: this.runtime,
        name,
        project,
        repository,
        branch,
        cwd,
        availability,
        taskSummary: null,
        capabilities,
        tags,
        lastActivityAt,
      });
    }

    // Add any active sessions from `claude agents --json` that were not in projects/
    for (const active of activeById.values()) {
      if (merged.has(active.nativeSessionId)) {
        continue;
      }

      const cwd = active.cwd;
      const project = cwd ? asNonEmptyString(path.basename(cwd)) : null;
      let branch = active.gitBranch;
      let repository: string | null = null;

      if (cwd && this.enableGitLookup) {
        const gitInfo = await this.lookupGitInfo(cwd, gitCache);
        repository = gitInfo.repository;
        branch = branch ?? gitInfo.branch;
      }

      const capabilities: DeliveryCapability[] = active.supportsLiveDelivery
        ? ["live_delivery", "authorized_resume", "inbox_polling"]
        : ["authorized_resume", "inbox_polling"];

      const name =
        active.name ??
        (project
          ? `claude:${project}`
          : `claude:${active.nativeSessionId.slice(0, 8)}`);

      merged.set(active.nativeSessionId, {
        nativeSessionId: active.nativeSessionId,
        runtime: this.runtime,
        name,
        project,
        repository,
        branch,
        cwd,
        availability: active.availability,
        taskSummary: null,
        capabilities,
        tags: ["claude-code", "active"],
        lastActivityAt: active.lastActivityAt ?? new Date(this.now()).toISOString(),
      });
    }

    const rankAvailability = (availability: AgentAvailability): number => {
      if (availability === "working") return 0;
      if (availability === "available") return 1;
      return 2;
    };

    const sorted = Array.from(merged.values()).sort((a, b) => {
      const rankDiff =
        rankAvailability(a.availability) - rankAvailability(b.availability);
      if (rankDiff !== 0) return rankDiff;
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
    });

    return sorted.slice(0, Math.max(this.maxSessions, activeById.size));
  }

  async deliverMessage(
    session: DiscoveredSession,
    message: MessageEnvelope,
    options: DeliveryOptions
  ): Promise<DeliveryResult> {
    // CRITICAL POLICY GUARD: never invoke `claude -p --resume` when allowResume is false
    if (options.allowResume !== true) {
      return {
        delivered: false,
        method: "inbox_polling",
        retryable: false,
        error: RESUME_DISABLED_ERROR,
      };
    }

    const formatted = this.formatIncomingMessage(message);
    const effectiveCwd = options.cwd ?? session.cwd ?? null;

    const args = [
      "-p",
      "--resume",
      session.nativeSessionId,
      "--output-format",
      "json",
      formatted,
    ];

    const runResult = await this.runner(this.binary, args, {
      cwd: effectiveCwd ?? undefined,
      timeoutMs: options.timeoutMs ?? this.resumeTimeoutMs,
    });

    const parsedOutput = parseClaudeResumeOutput(runResult.stdout);

    if (runResult.exitCode === 0) {
      if (parsedOutput?.isError) {
        const errorMsg =
          parsedOutput.error ?? "Claude Code returned an error response";
        return {
          delivered: false,
          method: "authorized_resume",
          retryable: !isNonRetryableResumeError(errorMsg),
          error: errorMsg,
        };
      }

      const replyBody = parsedOutput?.result;
      return {
        delivered: true,
        method: "authorized_resume",
        ...(replyBody !== undefined ? { replyBody } : {}),
      };
    }

    const errorMessage =
      parsedOutput?.error ??
      asNonEmptyString(runResult.stderr) ??
      asNonEmptyString(runResult.stdout) ??
      `claude -p --resume failed with exit code ${runResult.exitCode}`;

    return {
      delivered: false,
      method: "authorized_resume",
      retryable: runResult.timedOut || !isNonRetryableResumeError(errorMessage),
      error: errorMessage,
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

export function createClaudeAdapter(
  options?: ClaudeAdapterOptions
): ClaudeAdapter {
  return new ClaudeAdapter(options);
}
