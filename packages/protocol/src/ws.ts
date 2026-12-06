import { z } from "zod";
import {
  AgentSessionSchema,
  DeliveryStateSchema,
  DeviceSchema,
  MessageEnvelopeSchema,
} from "./schemas";
import { UpsertSessionInputSchema } from "./operations";

export const ClientWsFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.sync"),
    sessions: z.array(UpsertSessionInputSchema),
  }),
  z.object({
    type: z.literal("session.heartbeat"),
    sessionIds: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    type: z.literal("message.ack_received"),
    messageId: z.string().min(1),
  }),
  z.object({
    type: z.literal("message.awaiting_approval"),
    messageId: z.string().min(1),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("message.ack_submitted"),
    messageId: z.string().min(1),
    deliveryMethod: z.string().max(64).optional(),
  }),
  z.object({
    type: z.literal("message.ack_failed"),
    messageId: z.string().min(1),
    error: z.string().max(1000),
    retryable: z.boolean().default(false),
  }),
  z.object({
    type: z.literal("message.reply"),
    messageId: z.string().min(1),
    fromSessionId: z.string().min(1),
    body: z.string().min(1).max(64_000),
    idempotencyKey: z.string().min(1).max(128).optional(),
  }),
]);
export type ClientWsFrame = z.infer<typeof ClientWsFrameSchema>;

export const ServerWsFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    networkId: z.string(),
    deviceId: z.string().nullable(),
    role: z.enum(["device", "admin"]),
    serverTime: z.string().datetime(),
  }),
  z.object({
    type: z.literal("message.deliver"),
    message: MessageEnvelopeSchema,
    allowResume: z.boolean(),
    requireApproval: z.boolean(),
  }),
  z.object({
    type: z.literal("message.status_update"),
    messageId: z.string(),
    deliveryState: DeliveryStateSchema,
    message: MessageEnvelopeSchema,
  }),
  z.object({
    type: z.literal("session.updated"),
    session: AgentSessionSchema,
  }),
  z.object({
    type: z.literal("device.updated"),
    device: DeviceSchema,
  }),
  z.object({
    type: z.literal("device.revoked"),
    deviceId: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);
export type ServerWsFrame = z.infer<typeof ServerWsFrameSchema>;
