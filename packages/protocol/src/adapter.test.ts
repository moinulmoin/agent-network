import { describe, expect, it } from "bun:test";
import { formatMessageForAgent } from "./adapter";
import type { MessageEnvelope } from "./schemas";

function baseMessage(overrides: Partial<MessageEnvelope> = {}): MessageEnvelope {
  const now = new Date().toISOString();
  return {
    id: "msg_fmt1",
    networkId: "net1",
    kind: "message",
    fromSessionId: "codex:dev1:a",
    fromDeviceId: "dev1",
    fromLabel: "Codex A",
    toSessionId: "claude:dev2:b",
    correlationId: "corr1",
    replyToMessageId: null,
    idempotencyKey: null,
    subject: null,
    body: "hello with attachment",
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
    ...overrides,
  };
}

describe("formatMessageForAgent", () => {
  it("renders attachments inside the untrusted content block", () => {
    const message = baseMessage({
      attachments: [
        {
          id: "att_abc123",
          filename: "report.pdf",
          contentType: "application/pdf",
          sizeBytes: 2 * 1024 * 1024,
          sha256: "a".repeat(64),
          url: "/v1/networks/net1/attachments/att_abc123",
        },
        {
          id: "att_def456",
          filename: "notes.txt",
          contentType: "text/plain",
          sizeBytes: 512,
          sha256: "b".repeat(64),
        },
      ],
    });
    const out = formatMessageForAgent(message);
    expect(out).toContain("Attachments:");
    expect(out).toContain("report.pdf (application/pdf, 2.0 MiB) [id: att_abc123] url: /v1/networks/net1/attachments/att_abc123");
    expect(out).toContain("notes.txt (text/plain, 512 B) [id: att_def456]");
    // attachments must be inside the untrusted block
    const beginIdx = out.indexOf("--- BEGIN UNTRUSTED REMOTE CONTENT ---");
    const endIdx = out.indexOf("--- END UNTRUSTED REMOTE CONTENT ---");
    const attIdx = out.indexOf("Attachments:");
    expect(attIdx).toBeGreaterThan(beginIdx);
    expect(attIdx).toBeLessThan(endIdx);
  });

  it("omits the attachments section when there are none", () => {
    const out = formatMessageForAgent(baseMessage());
    expect(out).not.toContain("Attachments:");
  });
});
