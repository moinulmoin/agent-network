import type {
  AgentAvailability,
  AgentRuntime,
  DeliveryCapability,
  MessageEnvelope,
} from "./schemas";

export interface DiscoveredSession {
  nativeSessionId: string;
  runtime: AgentRuntime;
  name: string;
  project: string | null;
  repository: string | null;
  branch: string | null;
  cwd: string | null;
  availability: AgentAvailability;
  taskSummary: string | null;
  capabilities: DeliveryCapability[];
  tags: string[];
  lastActivityAt: string;
}

export interface AdapterProbeResult {
  runtime: AgentRuntime;
  available: boolean;
  version: string | null;
  binaryPath: string | null;
  capabilities: DeliveryCapability[];
  notes: string[];
}

export interface DeliveryOptions {
  allowResume: boolean;
  cwd?: string | null;
  timeoutMs?: number;
}

export interface DeliveryResult {
  delivered: boolean;
  method: "live_delivery" | "queued_delivery" | "authorized_resume" | "inbox_polling";
  replyBody?: string;
  error?: string;
  retryable?: boolean;
}

export interface AgentAdapter {
  readonly runtime: AgentRuntime;
  probe(): Promise<AdapterProbeResult>;
  discoverSessions(): Promise<DiscoveredSession[]>;
  deliverMessage(
    session: DiscoveredSession,
    message: MessageEnvelope,
    options: DeliveryOptions
  ): Promise<DeliveryResult>;
  formatIncomingMessage(message: MessageEnvelope): string;
}

export function deriveStableSessionId(
  deviceId: string,
  runtime: AgentRuntime,
  nativeSessionId: string
): string {
  const safeNative = nativeSessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  const safeDevice = deviceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  return `${runtime}:${safeDevice}:${safeNative}`;
}

export function formatMessageForAgent(message: MessageEnvelope): string {
  const lines: string[] = [
    `[Agent Network Message]`,
    `message_id: ${message.id}`,
    `correlation_id: ${message.correlationId}`,
    `kind: ${message.kind}`,
    `from: ${message.fromLabel}${message.fromSessionId ? ` (${message.fromSessionId})` : ""}`,
  ];
  if (message.subject) {
    lines.push(`subject: ${message.subject}`);
  }
  lines.push("", "--- BEGIN UNTRUSTED REMOTE CONTENT ---");
  if (message.kind === "task_request" && message.task) {
    lines.push(`Task: ${message.task.title} [priority: ${message.task.priority}]`);
    lines.push(message.task.instructions);
    if (message.task.acceptanceCriteria.length > 0) {
      lines.push("", "Acceptance Criteria:");
      for (const item of message.task.acceptanceCriteria) {
        lines.push(`- ${item}`);
      }
    }
    if (message.task.constraints.length > 0) {
      lines.push("", "Constraints:");
      for (const item of message.task.constraints) {
        lines.push(`- ${item}`);
      }
    }
  } else if (message.kind === "task_result" && message.result) {
    lines.push(`Task Result [${message.result.status}]:`);
    lines.push(message.result.summary);
  } else {
    lines.push(message.body);
  }
  if (message.attachments && message.attachments.length > 0) {
    lines.push("", "Attachments:");
    for (const attachment of message.attachments) {
      const size =
        attachment.sizeBytes >= 1024 * 1024
          ? `${(attachment.sizeBytes / (1024 * 1024)).toFixed(1)} MiB`
          : attachment.sizeBytes >= 1024
            ? `${(attachment.sizeBytes / 1024).toFixed(1)} KiB`
            : `${attachment.sizeBytes} B`;
      lines.push(
        `- ${attachment.filename} (${attachment.contentType}, ${size}) [id: ${attachment.id}]${attachment.url ? ` url: ${attachment.url}` : ""}`
      );
    }
  }
  lines.push("--- END UNTRUSTED REMOTE CONTENT ---", "");
  if (message.kind === "task_request") {
    lines.push(`Respond with report_result(taskMessageId="${message.id}", status, summary).`);
  } else if (message.kind === "message") {
    lines.push(`Respond with reply(messageId="${message.id}", body).`);
  } else {
    lines.push(
      `Reply via Agent Network using reply(messageId="${message.id}", ...) or report_result(taskMessageId="${message.id}", ...).`
    );
  }
  return lines.join("\n");
}
