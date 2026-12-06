import { z } from "zod";
import {
  AgentAvailabilitySchema,
  AgentRuntimeSchema,
  AgentSessionSchema,
  DeliveryCapabilitySchema,
  DeliveryStateSchema,
  DeviceSchema,
  MessageEnvelopeSchema,
  SessionPolicyPatchSchema,
  TaskPayloadSchema,
  TaskResultPayloadSchema,
  AttachmentRefSchema,
} from "./schemas";

// 1. list_agents
export const ListAgentsInputSchema = z.object({
  runtime: AgentRuntimeSchema.optional(),
  project: z.string().min(1).optional(),
  availability: AgentAvailabilitySchema.optional(),
  deviceId: z.string().min(1).optional(),
  includeOffline: z.boolean().default(true),
  search: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).optional(),
});
export type ListAgentsInput = z.infer<typeof ListAgentsInputSchema>;

export const ListAgentsOutputSchema = z.object({
  agents: z.array(AgentSessionSchema),
  total: z.number().int().nonnegative(),
  connectedDevices: z.number().int().nonnegative(),
  nextCursor: z.string().nullable().optional(),
});
export type ListAgentsOutput = z.infer<typeof ListAgentsOutputSchema>;

// 2. get_agent
export const GetAgentInputSchema = z.object({
  sessionId: z.string().min(1),
});
export type GetAgentInput = z.infer<typeof GetAgentInputSchema>;

export const GetAgentOutputSchema = z.object({
  agent: AgentSessionSchema,
  device: DeviceSchema.nullable(),
  recentMessagesCount: z.number().int().nonnegative(),
});
export type GetAgentOutput = z.infer<typeof GetAgentOutputSchema>;

// 3. send_message
export const SendMessageInputSchema = z.object({
  toSessionId: z.string().min(1),
  fromSessionId: z.string().min(1).optional(),
  fromLabel: z.string().min(1).max(160).optional(),
  subject: z.string().max(240).optional(),
  body: z.string().min(1).max(64_000),
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  correlationId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  ttlSeconds: z.number().int().min(30).max(604_800).default(86_400),
});
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

export const SendMessageOutputSchema = z.object({
  message: MessageEnvelopeSchema,
  deduplicated: z.boolean().default(false),
});
export type SendMessageOutput = z.infer<typeof SendMessageOutputSchema>;

// 4. check_inbox
export const CheckInboxInputSchema = z.object({
  sessionId: z.string().min(1),
  states: z.array(DeliveryStateSchema).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  includeTerminal: z.boolean().default(false),
  cursor: z.string().min(1).optional(),
});
export type CheckInboxInput = z.infer<typeof CheckInboxInputSchema>;

export const CheckInboxOutputSchema = z.object({
  sessionId: z.string().min(1),
  messages: z.array(MessageEnvelopeSchema),
  nextCursor: z.string().nullable().optional(),
});
export type CheckInboxOutput = z.infer<typeof CheckInboxOutputSchema>;

// 5. reply
export const ReplyInputSchema = z.object({
  messageId: z.string().min(1),
  fromSessionId: z.string().min(1).optional(),
  fromLabel: z.string().min(1).max(160).optional(),
  body: z.string().min(1).max(64_000),
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  ttlSeconds: z.number().int().min(30).max(604_800).default(86_400),
});
export type ReplyInput = z.infer<typeof ReplyInputSchema>;

export const ReplyOutputSchema = z.object({
  replyMessage: MessageEnvelopeSchema,
  originalMessage: MessageEnvelopeSchema,
});
export type ReplyOutput = z.infer<typeof ReplyOutputSchema>;

// 6. message_status
export const MessageStatusInputSchema = z.object({
  messageId: z.string().min(1),
});
export type MessageStatusInput = z.infer<typeof MessageStatusInputSchema>;

export const MessageStatusOutputSchema = z.object({
  message: MessageEnvelopeSchema,
  replies: z.array(MessageEnvelopeSchema),
});
export type MessageStatusOutput = z.infer<typeof MessageStatusOutputSchema>;

// 7. request_task
export const RequestTaskInputSchema = z.object({
  toSessionId: z.string().min(1),
  fromSessionId: z.string().min(1).optional(),
  fromLabel: z.string().min(1).max(160).optional(),
  task: TaskPayloadSchema,
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  correlationId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  ttlSeconds: z.number().int().min(30).max(604_800).default(86_400),
});
export type RequestTaskInput = z.infer<typeof RequestTaskInputSchema>;

export const RequestTaskOutputSchema = z.object({
  message: MessageEnvelopeSchema,
  deduplicated: z.boolean().default(false),
});
export type RequestTaskOutput = z.infer<typeof RequestTaskOutputSchema>;

// 8. report_result
export const ReportResultInputSchema = z.object({
  taskMessageId: z.string().min(1),
  fromSessionId: z.string().min(1).optional(),
  fromLabel: z.string().min(1).max(160).optional(),
  result: TaskResultPayloadSchema,
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  ttlSeconds: z.number().int().min(30).max(604_800).default(86_400),
});
export type ReportResultInput = z.infer<typeof ReportResultInputSchema>;

export const ReportResultOutputSchema = z.object({
  resultMessage: MessageEnvelopeSchema,
  taskMessage: MessageEnvelopeSchema,
});
export type ReportResultOutput = z.infer<typeof ReportResultOutputSchema>;

// Control-plane schemas (networks, pairing, sessions, policies, approvals)
export const CreateNetworkInputSchema = z.object({
  networkId: z
    .string()
    .min(3)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-_]*$/, "networkId must be lowercase alphanumeric/hyphen/underscore"),
  displayName: z.string().min(1).max(120).default("Personal Network"),
  ownerName: z.string().min(1).max(120).default("Owner"),
});
export type CreateNetworkInput = z.infer<typeof CreateNetworkInputSchema>;

export const CreateNetworkOutputSchema = z.object({
  networkId: z.string(),
  displayName: z.string(),
  adminToken: z.string(),
  createdAt: z.string().datetime(),
});
export type CreateNetworkOutput = z.infer<typeof CreateNetworkOutputSchema>;

export const CreatePairingCodeInputSchema = z.object({
  deviceNameHint: z.string().min(1).max(120).optional(),
  ttlSeconds: z.number().int().min(60).max(3600).default(600),
});
export type CreatePairingCodeInput = z.infer<typeof CreatePairingCodeInputSchema>;

export const CreatePairingCodeOutputSchema = z.object({
  code: z.string(),
  expiresAt: z.string().datetime(),
});
export type CreatePairingCodeOutput = z.infer<typeof CreatePairingCodeOutputSchema>;

export const CompletePairingInputSchema = z.object({
  code: z.string().min(4).max(64),
  deviceName: z.string().min(1).max(120),
  platform: z.string().min(1).max(64).default("darwin"),
  hostname: z.string().min(1).max(128).optional(),
  daemonVersion: z.string().min(1).max(32).default("0.1.0"),
});
export type CompletePairingInput = z.infer<typeof CompletePairingInputSchema>;

export const CompletePairingOutputSchema = z.object({
  device: DeviceSchema,
  deviceToken: z.string(),
});
export type CompletePairingOutput = z.infer<typeof CompletePairingOutputSchema>;

export const UpsertSessionInputSchema = z.object({
  id: z.string().min(1).max(128),
  nativeSessionId: z.string().min(1).max(128).nullable().optional(),
  runtime: AgentRuntimeSchema,
  name: z.string().min(1).max(160),
  project: z.string().max(160).nullable().optional(),
  repository: z.string().max(240).nullable().optional(),
  branch: z.string().max(160).nullable().optional(),
  availability: AgentAvailabilitySchema.default("available"),
  taskSummary: z.string().max(500).nullable().optional(),
  capabilities: z.array(DeliveryCapabilitySchema).default(["inbox_polling"]),
  tags: z.array(z.string().max(64)).default([]),
  policy: SessionPolicyPatchSchema.optional(),
});
export type UpsertSessionInput = z.infer<typeof UpsertSessionInputSchema>;

export const UpdateSessionPolicyInputSchema = SessionPolicyPatchSchema;
export type UpdateSessionPolicyInput = z.infer<typeof UpdateSessionPolicyInputSchema>;

export const ApprovalDecisionInputSchema = z.object({
  reason: z.string().max(500).optional(),
});
export type ApprovalDecisionInput = z.infer<typeof ApprovalDecisionInputSchema>;

export const NetworkOverviewSchema = z.object({
  networkId: z.string(),
  displayName: z.string(),
  devices: z.array(DeviceSchema),
  sessions: z.array(AgentSessionSchema),
  recentMessages: z.array(MessageEnvelopeSchema),
});
export type NetworkOverview = z.infer<typeof NetworkOverviewSchema>;

// 9. wait_for_messages (long-poll)
export const WaitForMessagesInputSchema = z.object({
  sessionId: z.string().min(1),
  since: z.string().datetime().optional(),
  correlationId: z.string().min(1).optional(),
  replyToMessageId: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(100).max(25_000).default(20_000),
  limit: z.number().int().min(1).max(50).default(20),
  autoAckReceived: z.boolean().default(true),
});
export type WaitForMessagesInput = z.infer<typeof WaitForMessagesInputSchema>;

export const WaitForMessagesOutputSchema = z.object({
  sessionId: z.string().min(1),
  messages: z.array(MessageEnvelopeSchema),
  timedOut: z.boolean(),
  waitedMs: z.number().int().nonnegative(),
  nextCursor: z.string().datetime().nullable().default(null),
});
export type WaitForMessagesOutput = z.infer<typeof WaitForMessagesOutputSchema>;

// 10. ask_agent (send + wait-for-reply)
export const AskAgentInputSchema = z.object({
  toSessionId: z.string().min(1),
  fromSessionId: z.string().min(1).optional(),
  fromLabel: z.string().min(1).max(160).optional(),
  subject: z.string().max(240).optional(),
  body: z.string().min(1).max(64_000),
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  timeoutMs: z.number().int().min(500).max(25_000).default(20_000),
  idempotencyKey: z.string().min(1).max(128).optional(),
  ttlSeconds: z.number().int().min(30).max(604_800).default(86_400),
});
export type AskAgentInput = z.infer<typeof AskAgentInputSchema>;

export const AskAgentOutputSchema = z.object({
  message: MessageEnvelopeSchema,
  reply: MessageEnvelopeSchema.nullable(),
  timedOut: z.boolean(),
  waitedMs: z.number().int().nonnegative(),
  deduplicated: z.boolean().default(false),
});
export type AskAgentOutput = z.infer<typeof AskAgentOutputSchema>;
