import {
  type AgentSession,
  type AttachmentRef,
  type AskAgentInput,
  type AskAgentOutput,
  type CheckInboxInput,
  type CheckInboxOutput,
  type CompletePairingInput,
  type CompletePairingOutput,
  type CreateNetworkInput,
  type CreateNetworkOutput,
  type CreatePairingCodeInput,
  type CreatePairingCodeOutput,
  type DeliveryState,
  type Device,
  type GetAgentOutput,
  type ListAgentsInput,
  type ListAgentsOutput,
  type MessageEnvelope,
  type MessageStatusOutput,
  type NetworkOverview,
  type ReplyInput,
  type ReplyOutput,
  type ReportResultInput,
  type ReportResultOutput,
  type RequestTaskInput,
  type RequestTaskOutput,
  type SendMessageInput,
  type SendMessageOutput,
  type UpdateSessionPolicyInput,
  type UpsertSessionInput,
  type WaitForMessagesInput,
  type WaitForMessagesOutput,
} from "@agent-network/protocol";

export interface AgentNetworkClientOptions {
  baseUrl: string;
  networkId: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export class AgentNetworkApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(status: number, code: string, message: string, requestId?: string) {
    super(message);
    this.name = "AgentNetworkApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

async function handleJsonResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!res.ok) {
        throw new AgentNetworkApiError(res.status, "HTTP_ERROR", text);
      }
    }
  }
  if (!res.ok) {
    throw new AgentNetworkApiError(
      res.status,
      typeof parsed.error === "string" ? parsed.error : "HTTP_ERROR",
      typeof parsed.message === "string" ? parsed.message : `HTTP ${res.status}`,
      typeof parsed.requestId === "string" ? parsed.requestId : undefined
    );
  }
  return parsed as T;
}

export class AgentNetworkClient {
  readonly baseUrl: string;
  readonly networkId: string;
  readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: AgentNetworkClientOptions) {
    this.baseUrl = trimTrailingSlash(options.baseUrl);
    this.networkId = options.networkId;
    this.token = options.token;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  static async createNetwork(
    baseUrl: string,
    input: CreateNetworkInput,
    options?: { bootstrapSecret?: string; fetchImpl?: typeof fetch }
  ): Promise<CreateNetworkOutput> {
    const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (options?.bootstrapSecret) {
      headers["X-Bootstrap-Secret"] = options.bootstrapSecret;
    }
    const res = await fetchFn(`${trimTrailingSlash(baseUrl)}/v1/networks`, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
    });
    return handleJsonResponse<CreateNetworkOutput>(res);
  }

  static async completePairing(
    baseUrl: string,
    networkId: string,
    input: CompletePairingInput,
    fetchImpl?: typeof fetch
  ): Promise<CompletePairingOutput> {
    const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
    const res = await fetchFn(
      `${trimTrailingSlash(baseUrl)}/v1/networks/${encodeURIComponent(networkId)}/pairing/complete`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }
    );
    return handleJsonResponse<CompletePairingOutput>(res);
  }

  createWsTicket(): Promise<{ ticket: string; expiresAt: string }> {
    return this.request("POST", "/ws-ticket", {});
  }

  getWebSocketUrlWithTicket(ticket: string): string {
    const wsBase = this.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    return `${wsBase}/v1/networks/${encodeURIComponent(this.networkId)}/ws?ticket=${encodeURIComponent(ticket)}`;
  }

  getWebSocketUrl(includeQueryToken = false): string {
    const wsBase = this.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    const path = `${wsBase}/v1/networks/${encodeURIComponent(this.networkId)}/ws`;
    return includeQueryToken ? `${path}?token=${encodeURIComponent(this.token)}` : path;
  }

  getRemoteMcpUrl(options?: boolean | { readOnly?: boolean; sessionId?: string }): string {
    const base = `${this.baseUrl}/v1/networks/${encodeURIComponent(this.networkId)}/mcp`;
    const readOnly = typeof options === "boolean" ? options : options?.readOnly ?? false;
    const sessionId = typeof options === "object" ? options.sessionId : undefined;
    const params = new URLSearchParams();
    if (readOnly) params.set("mode", "readonly");
    if (sessionId) params.set("session", sessionId);
    const suffix = params.toString();
    return suffix ? `${base}?${suffix}` : base;
  }

  private async request<T>(
    method: string,
    subpath: string,
    body?: unknown
  ): Promise<T> {
    const url = subpath.startsWith("/health")
      ? `${this.baseUrl}${subpath}`
      : `${this.baseUrl}/v1/networks/${encodeURIComponent(this.networkId)}${subpath}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await this.fetchFn(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return handleJsonResponse<T>(res);
  }

  health(): Promise<{ ok: boolean; service: string; protocolVersion: string }> {
    return this.request("GET", "/health");
  }

  async uploadAttachment(
    data: Uint8Array | ArrayBuffer | Blob | string,
    options: { filename: string; contentType?: string; ttlSeconds?: number }
  ): Promise<AttachmentRef> {
    let bytes: Uint8Array;
    if (typeof data === "string") {
      bytes = new TextEncoder().encode(data);
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (typeof Blob !== "undefined" && data instanceof Blob) {
      bytes = new Uint8Array(await data.arrayBuffer());
    } else {
      bytes = data as Uint8Array;
    }
    const params = new URLSearchParams();
    if (options.ttlSeconds !== undefined) params.set("ttlSeconds", String(options.ttlSeconds));
    const qs = params.toString();
    const url = `${this.baseUrl}/v1/networks/${encodeURIComponent(this.networkId)}/attachments${qs ? `?${qs}` : ""}`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": options.contentType ?? "application/octet-stream",
        "X-Attachment-Filename": options.filename,
      },
      body: bytes as unknown as NonNullable<RequestInit["body"]>,
    });
    const out = await handleJsonResponse<{ attachment: AttachmentRef }>(res);
    return out.attachment;
  }

  async downloadAttachment(
    attachmentId: string
  ): Promise<{ data: ArrayBuffer; contentType: string; filename: string }> {
    const url = `${this.baseUrl}/v1/networks/${encodeURIComponent(this.networkId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const res = await this.fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      let message = `Request failed with status ${res.status}`;
      let code = "ATTACHMENT_ERROR";
      try {
        const body = (await res.json()) as { error?: string; message?: string };
        if (body.error) code = body.error;
        if (body.message) message = body.message;
      } catch {
        // ignore parse failure
      }
      throw new AgentNetworkApiError(res.status, code, message);
    }
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = /filename="([^"]+)"/.exec(disposition);
    return {
      data: await res.arrayBuffer(),
      contentType: res.headers.get("Content-Type") ?? "application/octet-stream",
      filename: match?.[1] ?? "attachment.bin",
    };
  }

  // ---- Control Plane ----

  createPairingCode(
    input: Partial<CreatePairingCodeInput> = {}
  ): Promise<CreatePairingCodeOutput> {
    return this.request("POST", "/pairing/codes", input);
  }

  async listDevices(): Promise<Device[]> {
    const res = await this.request<{ devices: Device[] }>("GET", "/devices");
    return res.devices;
  }

  async revokeDevice(deviceId: string): Promise<Device> {
    const res = await this.request<{ device: Device }>(
      "POST",
      `/devices/${encodeURIComponent(deviceId)}/revoke`,
      {}
    );
    return res.device;
  }

  async syncSessions(
    sessions: UpsertSessionInput[],
    deviceId?: string
  ): Promise<AgentSession[]> {
    const res = await this.request<{ sessions: AgentSession[] }>(
      "POST",
      "/sessions/sync",
      { sessions, deviceId }
    );
    return res.sessions;
  }

  async updateSessionPolicy(
    sessionId: string,
    patch: UpdateSessionPolicyInput
  ): Promise<AgentSession> {
    const res = await this.request<{ session: AgentSession }>(
      "PATCH",
      `/sessions/${encodeURIComponent(sessionId)}/policy`,
      patch
    );
    return res.session;
  }

  getOverview(): Promise<NetworkOverview> {
    return this.request("GET", "/overview");
  }

  async ackMessage(
    messageId: string,
    state: DeliveryState,
    details?: { error?: string; reason?: string }
  ): Promise<MessageEnvelope> {
    const res = await this.request<{ message: MessageEnvelope }>(
      "POST",
      `/messages/${encodeURIComponent(messageId)}/ack`,
      { state, ...details }
    );
    return res.message;
  }

  async approveMessage(messageId: string): Promise<MessageEnvelope> {
    const res = await this.request<{ message: MessageEnvelope }>(
      "POST",
      `/messages/${encodeURIComponent(messageId)}/approve`,
      {}
    );
    return res.message;
  }

  async rejectMessage(
    messageId: string,
    reason?: string
  ): Promise<MessageEnvelope> {
    const res = await this.request<{ message: MessageEnvelope }>(
      "POST",
      `/messages/${encodeURIComponent(messageId)}/reject`,
      reason ? { reason } : {}
    );
    return res.message;
  }

  // ---- 8 Protocol Operations ----

  listAgents(input: Partial<ListAgentsInput> = {}): Promise<ListAgentsOutput> {
    const qs = new URLSearchParams();
    if (input.runtime) qs.set("runtime", input.runtime);
    if (input.project) qs.set("project", input.project);
    if (input.availability) qs.set("availability", input.availability);
    if (input.deviceId) qs.set("deviceId", input.deviceId);
    if (input.includeOffline !== undefined) {
      qs.set("includeOffline", String(input.includeOffline));
    }
    if (input.search) qs.set("search", input.search);
    if (input.limit !== undefined) qs.set("limit", String(input.limit));
    if (input.cursor) qs.set("cursor", input.cursor);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request("GET", `/agents${suffix}`);
  }

  getAgent(sessionId: string): Promise<GetAgentOutput> {
    return this.request("GET", `/agents/${encodeURIComponent(sessionId)}`);
  }

  sendMessage(
    input: Omit<SendMessageInput, "ttlSeconds"> & { ttlSeconds?: number }
  ): Promise<SendMessageOutput> {
    return this.request("POST", "/messages", input);
  }

  checkInbox(
    input: Omit<CheckInboxInput, "limit" | "includeTerminal"> & {
      limit?: number;
      includeTerminal?: boolean;
    }
  ): Promise<CheckInboxOutput> {
    const qs = new URLSearchParams();
    if (input.states && input.states.length > 0) {
      qs.set("states", input.states.join(","));
    }
    if (input.limit !== undefined) qs.set("limit", String(input.limit));
    if (input.includeTerminal !== undefined) {
      qs.set("includeTerminal", String(input.includeTerminal));
    }
    if (input.cursor) qs.set("cursor", input.cursor);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request(
      "GET",
      `/agents/${encodeURIComponent(input.sessionId)}/inbox${suffix}`
    );
  }

  reply(
    input: Omit<ReplyInput, "ttlSeconds"> & { ttlSeconds?: number }
  ): Promise<ReplyOutput> {
    const { messageId, ...rest } = input;
    return this.request(
      "POST",
      `/messages/${encodeURIComponent(messageId)}/reply`,
      rest
    );
  }

  messageStatus(messageId: string): Promise<MessageStatusOutput> {
    return this.request("GET", `/messages/${encodeURIComponent(messageId)}`);
  }

  requestTask(
    input: Omit<RequestTaskInput, "ttlSeconds"> & { ttlSeconds?: number }
  ): Promise<RequestTaskOutput> {
    return this.request("POST", "/tasks", input);
  }

  reportResult(
    input: Omit<ReportResultInput, "ttlSeconds"> & { ttlSeconds?: number }
  ): Promise<ReportResultOutput> {
    const { taskMessageId, ...rest } = input;
    return this.request(
      "POST",
      `/tasks/${encodeURIComponent(taskMessageId)}/result`,
      rest
    );
  }

  waitForMessages(
    input: Omit<WaitForMessagesInput, "timeoutMs" | "limit" | "autoAckReceived"> & {
      timeoutMs?: number;
      limit?: number;
      autoAckReceived?: boolean;
    }
  ): Promise<WaitForMessagesOutput> {
    const qs = new URLSearchParams();
    if (input.since) qs.set("since", input.since);
    if (input.correlationId) qs.set("correlationId", input.correlationId);
    if (input.replyToMessageId) qs.set("replyToMessageId", input.replyToMessageId);
    if (input.timeoutMs !== undefined) qs.set("timeoutMs", String(input.timeoutMs));
    if (input.limit !== undefined) qs.set("limit", String(input.limit));
    if (input.autoAckReceived !== undefined) {
      qs.set("autoAckReceived", String(input.autoAckReceived));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.request(
      "GET",
      `/agents/${encodeURIComponent(input.sessionId)}/wait${suffix}`
    );
  }

  askAgent(
    input: Omit<AskAgentInput, "timeoutMs" | "ttlSeconds"> & {
      timeoutMs?: number;
      ttlSeconds?: number;
    }
  ): Promise<AskAgentOutput> {
    return this.request("POST", "/ask", input);
  }
}
