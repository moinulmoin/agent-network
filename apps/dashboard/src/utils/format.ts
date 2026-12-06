import type {
  AgentAvailability,
  AgentRuntime,
  DeliveryCapability,
  DeliveryState,
  DeviceStatus,
  MessageKind,
} from "@agent-network/protocol";

export interface StoredConnection {
  relayUrl: string;
  networkId: string;
  token: string;
  rememberToken: boolean;
}

const STORAGE_KEYS = {
  relayUrl: "agent-network.relayUrl",
  networkId: "agent-network.networkId",
  rememberToken: "agent-network.rememberToken",
  token: "agent-network.token",
} as const;

function inferRelayUrlFromOrigin(): string {
  if (typeof window === "undefined") return "http://127.0.0.1:8787";
  const { protocol, hostname, port, origin } = window.location;
  const isViteDev =
    (hostname === "localhost" || hostname === "127.0.0.1") && port === "5173";
  if (protocol === "http:" || protocol === "https:") {
    return isViteDev ? "http://127.0.0.1:8787" : origin;
  }
  return "http://127.0.0.1:8787";
}

export function getDefaultRelayUrl(): string {
  if (typeof window !== "undefined") {
    const saved = window.localStorage.getItem(STORAGE_KEYS.relayUrl);
    if (saved) return saved;
  }
  return inferRelayUrlFromOrigin();
}

export function loadStoredConnection(): StoredConnection {
  const defaultRelay = inferRelayUrlFromOrigin();
  if (typeof window === "undefined") {
    return {
      relayUrl: defaultRelay,
      networkId: "",
      token: "",
      rememberToken: false,
    };
  }
  const relayUrl = window.localStorage.getItem(STORAGE_KEYS.relayUrl) ?? defaultRelay;
  const networkId = window.localStorage.getItem(STORAGE_KEYS.networkId) ?? "";
  const rememberToken = window.localStorage.getItem(STORAGE_KEYS.rememberToken) === "true";
  const sessionToken = window.sessionStorage.getItem(STORAGE_KEYS.token) ?? "";
  const localToken = rememberToken
    ? window.localStorage.getItem(STORAGE_KEYS.token) ?? ""
    : "";
  return {
    relayUrl,
    networkId,
    token: sessionToken || localToken,
    rememberToken,
  };
}

export function saveStoredConnection(conn: StoredConnection): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEYS.relayUrl, conn.relayUrl.trim());
  window.localStorage.setItem(STORAGE_KEYS.networkId, conn.networkId.trim());
  window.localStorage.setItem(STORAGE_KEYS.rememberToken, String(conn.rememberToken));
  window.sessionStorage.setItem(STORAGE_KEYS.token, conn.token.trim());
  if (conn.rememberToken) {
    window.localStorage.setItem(STORAGE_KEYS.token, conn.token.trim());
  } else {
    window.localStorage.removeItem(STORAGE_KEYS.token);
  }
}

export function clearStoredToken(): void {
  if (typeof window === "undefined") return;
  window.sessionStorage.removeItem(STORAGE_KEYS.token);
  window.localStorage.removeItem(STORAGE_KEYS.token);
}

export interface RuntimeVisual {
  monogram: string;
  label: string;
  toneClass: string;
}

export const RUNTIME_VISUALS: Record<AgentRuntime, RuntimeVisual> = {
  codex: { monogram: "C", label: "Codex", toneClass: "runtime-codex" },
  "claude-code": { monogram: "C", label: "Claude Code", toneClass: "runtime-claude" },
  hermes: { monogram: "H", label: "Hermes", toneClass: "runtime-hermes" },
  amp: { monogram: "A", label: "Amp", toneClass: "runtime-amp" },
  pi: { monogram: "P", label: "Pi", toneClass: "runtime-pi" },
  opencode: { monogram: "O", label: "OpenCode", toneClass: "runtime-opencode" },
  "mcp-generic": { monogram: "M", label: "MCP", toneClass: "runtime-mcp" },
  custom: { monogram: "X", label: "Custom", toneClass: "runtime-custom" },
};

export function getRuntimeVisual(runtime: AgentRuntime): RuntimeVisual {
  return RUNTIME_VISUALS[runtime] ?? RUNTIME_VISUALS.custom;
}

export const AVAILABILITY_META: Record<
  AgentAvailability,
  { label: string; toneClass: string; rank: number }
> = {
  working: { label: "Working", toneClass: "tone-amber", rank: 0 },
  available: { label: "Available", toneClass: "tone-emerald", rank: 1 },
  busy: { label: "Busy", toneClass: "tone-amber", rank: 2 },
  idle: { label: "Idle", toneClass: "tone-slate", rank: 3 },
  offline: { label: "Offline", toneClass: "tone-slate-muted", rank: 4 },
};

export const DEVICE_STATUS_META: Record<
  DeviceStatus,
  { label: string; toneClass: string }
> = {
  online: { label: "Online", toneClass: "tone-emerald" },
  offline: { label: "Offline", toneClass: "tone-slate" },
  revoked: { label: "Revoked", toneClass: "tone-rose" },
};

export const DELIVERY_STATE_META: Record<
  DeliveryState,
  { label: string; toneClass: string; step: number }
> = {
  persisted: { label: "Persisted", toneClass: "tone-slate", step: 1 },
  received: { label: "Received", toneClass: "tone-indigo", step: 2 },
  awaiting_approval: { label: "Awaiting Approval", toneClass: "tone-amber", step: 2 },
  submitted: { label: "Submitted", toneClass: "tone-indigo", step: 3 },
  responded: { label: "Responded", toneClass: "tone-emerald", step: 4 },
  rejected: { label: "Rejected", toneClass: "tone-rose", step: 0 },
  expired: { label: "Expired", toneClass: "tone-slate-muted", step: 0 },
  failed: { label: "Failed", toneClass: "tone-rose", step: 0 },
};

export const CAPABILITY_LABELS: Record<DeliveryCapability, string> = {
  live_delivery: "Live Delivery",
  queued_delivery: "Queued Delivery",
  inbox_polling: "Inbox Polling",
  authorized_resume: "Authorized Resume",
};

export const MESSAGE_KIND_LABELS: Record<MessageKind, string> = {
  message: "Message",
  reply: "Reply",
  task_request: "Task Request",
  task_result: "Task Result",
};

export function formatRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "—";
  const diffSec = Math.round((nowMs - ts) / 1000);
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const remainingMs = Date.parse(expiresAtIso) - nowMs;
  if (Number.isNaN(remainingMs) || remainingMs <= 0) return "Expired";
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }
}

export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return "An unexpected error occurred.";
}
