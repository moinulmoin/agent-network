import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type MessageEnvelope, formatMessageForAgent } from "@agent-network/protocol";

export interface ChannelBridgeOptions {
  ipcUrl: string;
  ipcToken?: string;
  sessionId?: string;
  server: McpServer;
  fetchImpl?: typeof fetch;
  logger?: (msg: string) => void;
}

export interface ChannelBridgeHandle {
  stop: () => void;
  connected: Promise<void>;
}

/**
 * Bridges the local daemon's SSE event stream into Claude Code channel
 * notifications, giving the agent real-time push of incoming network messages.
 */
export function startChannelBridge(options: ChannelBridgeOptions): ChannelBridgeHandle {
  const { ipcUrl, ipcToken, sessionId, server } = options;
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const log = options.logger ?? (() => {});

  let stopped = false;
  let abortController: AbortController | null = null;
  let markConnected: () => void = () => {};
  let everConnected = false;
  const connected = new Promise<void>((resolve) => {
    markConnected = resolve;
  });

  const eventsUrl = `${ipcUrl}/events?channel=true&replay=true${
    sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""
  }`;

  async function pushNotification(msg: MessageEnvelope): Promise<void> {
    await server.server.notification({
      method: "notifications/claude/channel",
      params: {
        content: formatMessageForAgent(msg),
        meta: {
          message_id: msg.id,
          from: msg.fromLabel,
          ...(msg.fromSessionId ? { from_session_id: msg.fromSessionId } : {}),
          to_session_id: msg.toSessionId,
          kind: msg.kind,
          correlation_id: msg.correlationId,
          ...(msg.subject ? { subject: msg.subject } : {}),
        },
      },
    });
  }

  async function consumeStream(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];

    const dispatch = async () => {
      if (eventName === "message" && dataLines.length > 0) {
        try {
          const msg = JSON.parse(dataLines.join("\n")) as MessageEnvelope;
          await pushNotification(msg);
        } catch (err) {
          log(`channel bridge: failed to dispatch event: ${String(err)}`);
        }
      }
      eventName = "";
      dataLines = [];
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);
        if (line === "") {
          await dispatch();
        } else if (line.startsWith(":")) {
          // comment / keepalive
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
  }

  async function loop(): Promise<void> {
    let backoffMs = 500;
    while (!stopped) {
      abortController = new AbortController();
      try {
        const headers: Record<string, string> = {};
        if (ipcToken) headers["X-IPC-Token"] = ipcToken;
        const res = await fetchFn(eventsUrl, {
          headers,
          signal: abortController.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`IPC events stream returned HTTP ${res.status}`);
        }
        backoffMs = 500;
        if (!everConnected) {
          everConnected = true;
          markConnected();
        }
        await consumeStream(res.body);
      } catch (err) {
        if (stopped) return;
        log(`channel bridge: stream error: ${String(err)}`);
      }
      if (stopped) return;
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(10_000, backoffMs * 2);
    }
  }

  void loop();

  return {
    connected,
    stop: () => {
      stopped = true;
      abortController?.abort();
      markConnected();
    },
  };
}
