import { z } from "zod";

export const PROTOCOL_VERSION = "1.0.0" as const;

export const AgentRuntimeSchema = z.enum([
  "codex",
  "claude-code",
  "mcp-generic",
  "hermes",
  "amp",
  "pi",
  "opencode",
  "custom",
]);
export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;

export const AgentAvailabilitySchema = z.enum([
  "available",
  "working",
  "idle",
  "busy",
  "offline",
]);
export type AgentAvailability = z.infer<typeof AgentAvailabilitySchema>;

export const DeliveryCapabilitySchema = z.enum([
  "live_delivery",
  "queued_delivery",
  "inbox_polling",
  "authorized_resume",
]);
export type DeliveryCapability = z.infer<typeof DeliveryCapabilitySchema>;

export const DeliveryStateSchema = z.enum([
  "persisted",
  "received",
  "awaiting_approval",
  "submitted",
  "responded",
  "expired",
  "rejected",
  "failed",
]);
export type DeliveryState = z.infer<typeof DeliveryStateSchema>;

export const TERMINAL_DELIVERY_STATES = new Set<DeliveryState>([
  "responded",
  "expired",
  "rejected",
  "failed",
]);

const DELIVERY_RANK: Record<DeliveryState, number> = {
  persisted: 1,
  received: 2,
  awaiting_approval: 3,
  submitted: 4,
  responded: 5,
  rejected: 5,
  expired: 5,
  failed: 5,
};

export function canTransitionDeliveryState(
  from: DeliveryState,
  to: DeliveryState
): boolean {
  if (from === to) return true;
  if (TERMINAL_DELIVERY_STATES.has(from)) return false;
  if (to === "expired" || to === "failed" || to === "rejected") return true;
  if (from === "awaiting_approval" && (to === "received" || to === "submitted")) {
    return true;
  }
  return DELIVERY_RANK[to] > DELIVERY_RANK[from];
}

export const MessageKindSchema = z.enum([
  "message",
  "reply",
  "task_request",
  "task_result",
]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const ExposedMetadataPolicySchema = z.object({
  project: z.boolean().default(true),
  repository: z.boolean().default(true),
  branch: z.boolean().default(true),
  taskSummary: z.boolean().default(true),
  machine: z.boolean().default(true),
});
export type ExposedMetadataPolicy = z.infer<typeof ExposedMetadataPolicySchema>;

export const SessionPolicySchema = z.object({
  allowContactFrom: z
    .enum(["all", "same_project", "same_machine", "allowlist"])
    .default("all"),
  allowedSessionIds: z.array(z.string().min(1)).default([]),
  allowedRuntimes: z.array(AgentRuntimeSchema).default([]),
  allowResume: z.boolean().default(false),
  requireApproval: z.boolean().default(false),
  exposedMetadata: ExposedMetadataPolicySchema.default({
    project: true,
    repository: true,
    branch: true,
    taskSummary: true,
    machine: true,
  }),
});
export type SessionPolicy = z.infer<typeof SessionPolicySchema>;

export const DEFAULT_SESSION_POLICY: SessionPolicy = SessionPolicySchema.parse({});

export const ExposedMetadataPolicyPatchSchema = z.object({
  project: z.boolean().optional(),
  repository: z.boolean().optional(),
  branch: z.boolean().optional(),
  taskSummary: z.boolean().optional(),
  machine: z.boolean().optional(),
});
export type ExposedMetadataPolicyPatch = z.infer<typeof ExposedMetadataPolicyPatchSchema>;

export const SessionPolicyPatchSchema = z.object({
  allowContactFrom: z
    .enum(["all", "same_project", "same_machine", "allowlist"])
    .optional(),
  allowedSessionIds: z.array(z.string().min(1)).optional(),
  allowedRuntimes: z.array(AgentRuntimeSchema).optional(),
  allowResume: z.boolean().optional(),
  requireApproval: z.boolean().optional(),
  exposedMetadata: ExposedMetadataPolicyPatchSchema.optional(),
});
export type SessionPolicyPatch = z.infer<typeof SessionPolicyPatchSchema>;


export const DeviceStatusSchema = z.enum(["online", "offline", "revoked"]);
export type DeviceStatus = z.infer<typeof DeviceStatusSchema>;

export const DeviceSchema = z.object({
  id: z.string().min(1),
  networkId: z.string().min(1),
  name: z.string().min(1).max(120),
  platform: z.string().min(1).max(64),
  hostname: z.string().min(1).max(128).nullable().default(null),
  daemonVersion: z.string().min(1).max(32).default("0.1.0"),
  status: DeviceStatusSchema,
  lastSeenAt: z.string().datetime(),
  createdAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable().default(null),
});
export type Device = z.infer<typeof DeviceSchema>;

export const AgentSessionSchema = z.object({
  id: z.string().min(1),
  networkId: z.string().min(1),
  deviceId: z.string().min(1),
  nativeSessionId: z.string().min(1).nullable().default(null),
  runtime: AgentRuntimeSchema,
  name: z.string().min(1).max(160),
  project: z.string().max(160).nullable().default(null),
  repository: z.string().max(240).nullable().default(null),
  branch: z.string().max(160).nullable().default(null),
  machineName: z.string().max(120).nullable().default(null),
  availability: AgentAvailabilitySchema,
  taskSummary: z.string().max(500).nullable().default(null),
  capabilities: z.array(DeliveryCapabilitySchema).default(["inbox_polling"]),
  tags: z.array(z.string().max(64)).default([]),
  policy: SessionPolicySchema.default(DEFAULT_SESSION_POLICY),
  queuedCount: z.number().int().nonnegative().default(0),
  registeredAt: z.string().datetime(),
  lastSeenAt: z.string().datetime(),
});
export type AgentSession = z.infer<typeof AgentSessionSchema>;

export const JsonPrimitiveSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type JsonPrimitive = z.infer<typeof JsonPrimitiveSchema>;

export const JsonValueSchema = z.union([
  JsonPrimitiveSchema,
  z.array(JsonPrimitiveSchema),
  z.record(z.string(), JsonPrimitiveSchema),
]);
export type JsonValue = z.infer<typeof JsonValueSchema>;

export const TaskPayloadSchema = z.object({
  title: z.string().min(1).max(200),
  instructions: z.string().min(1).max(32_000),
  acceptanceCriteria: z.array(z.string().max(500)).default([]),
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
  context: z.record(z.string(), JsonValueSchema).default({}),
  constraints: z.array(z.string().max(500)).default([]),
});
export type TaskPayload = z.infer<typeof TaskPayloadSchema>;

export const TaskResultPayloadSchema = z.object({
  status: z.enum(["completed", "failed", "blocked", "partial"]),
  summary: z.string().min(1).max(32_000),
  artifacts: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        kind: z.string().min(1).max(64).default("text"),
        reference: z.string().max(1000).optional(),
        content: z.string().max(32_000).optional(),
      })
    )
    .default([]),
  details: z.record(z.string(), JsonValueSchema).default({}),
});
export type TaskResultPayload = z.infer<typeof TaskResultPayloadSchema>;

export const AttachmentRefSchema = z.object({
  id: z.string().min(1).max(128),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative().max(10 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.string().datetime().optional(),
  url: z.string().min(1).max(1000).optional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const MessageEnvelopeSchema = z.object({
  id: z.string().min(1),
  networkId: z.string().min(1),
  kind: MessageKindSchema,
  fromSessionId: z.string().min(1).nullable().default(null),
  fromDeviceId: z.string().min(1).nullable().default(null),
  fromLabel: z.string().min(1).max(160).default("network-client"),
  toSessionId: z.string().min(1),
  correlationId: z.string().min(1),
  replyToMessageId: z.string().min(1).nullable().default(null),
  idempotencyKey: z.string().min(1).max(128).nullable().default(null),
  subject: z.string().max(240).nullable().default(null),
  body: z.string().max(64_000),
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  task: TaskPayloadSchema.nullable().default(null),
  result: TaskResultPayloadSchema.nullable().default(null),
  deliveryState: DeliveryStateSchema,
  deliveryAttempts: z.number().int().nonnegative().default(0),
  error: z.string().max(1000).nullable().default(null),
  ttlSeconds: z.number().int().positive().max(604_800).default(86_400),
  expiresAt: z.string().datetime(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  persistedAt: z.string().datetime(),
  receivedAt: z.string().datetime().nullable().default(null),
  submittedAt: z.string().datetime().nullable().default(null),
  respondedAt: z.string().datetime().nullable().default(null),
});
export type MessageEnvelope = z.infer<typeof MessageEnvelopeSchema>;
