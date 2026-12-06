import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  AskAgentInputSchema,
  CheckInboxInputSchema,
  GetAgentInputSchema,
  ListAgentsInputSchema,
  MessageStatusInputSchema,
  PROTOCOL_VERSION,
  ReplyInputSchema,
  ReportResultInputSchema,
  RequestTaskInputSchema,
  SendMessageInputSchema,
  WaitForMessagesInputSchema,
} from "@agent-network/protocol";
import { z } from "zod";
import { buildMcpInstructions } from "@agent-network/mcp";
import type { NetworkHub } from "./network-hub";
import type { AuthContext } from "./types";

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

const McpCheckInboxInputSchema = CheckInboxInputSchema.extend({
  sessionId: z.string().min(1).optional(),
});
const McpWaitForMessagesInputSchema = WaitForMessagesInputSchema.extend({
  sessionId: z.string().min(1).optional(),
});

export interface RemoteMcpOptions {
  readOnly: boolean;
  boundSessionId?: string;
}

export async function handleRemoteMcpRequest(
  request: Request,
  hub: DurableObjectStub<NetworkHub>,
  caller: AuthContext,
  options: RemoteMcpOptions | boolean
): Promise<Response> {
  // Backward-compatible boolean signature: true = readOnly
  const readOnly = typeof options === "boolean" ? options : options.readOnly;
  const boundSessionId = typeof options === "boolean" ? undefined : options.boundSessionId;

  const instructions = buildMcpInstructions({ boundSessionId });

  const server = new McpServer(
    {
      name: "agent-network",
      version: PROTOCOL_VERSION,
    },
    { instructions }
  );

  const requireSessionId = (sessionId: string | undefined, tool: string): string => {
    const resolved = sessionId ?? boundSessionId;
    if (!resolved) {
      throw new Error(
        `${tool}: sessionId is required (no session bound to this MCP endpoint; pass ?session=<id>)`
      );
    }
    return resolved;
  };

  const withBoundIdentity = <T extends { fromSessionId?: string; fromLabel?: string }>(
    parsed: T
  ): T => ({
    ...parsed,
    fromSessionId: parsed.fromSessionId ?? boundSessionId,
  });

  // Read-only tools (available in all modes, including ChatGPT Pro read-only connectors)
  server.registerTool(
    "list_agents",
    {
      description:
        "Discover agent sessions across machines in this network. Start here to find who to talk to.",
      inputSchema: ListAgentsInputSchema.shape,
    },
    async (args) => {
      const parsed = ListAgentsInputSchema.parse(args ?? {});
      const result = await hub.listAgents(parsed, caller);
      return jsonResult(result);
    }
  );

  server.registerTool(
    "get_agent",
    {
      description: "Get detailed metadata, capabilities, and policy for one agent session.",
      inputSchema: GetAgentInputSchema.shape,
    },
    async (args) => {
      const parsed = GetAgentInputSchema.parse(args);
      const result = await hub.getAgent(parsed.sessionId, caller);
      return jsonResult(result);
    }
  );

  server.registerTool(
    "check_inbox",
    {
      description:
        "Read pending messages for a session (defaults to the session bound to this endpoint).",
      inputSchema: McpCheckInboxInputSchema.shape,
    },
    async (args) => {
      const parsed = McpCheckInboxInputSchema.parse(args);
      const sessionId = requireSessionId(parsed.sessionId, "check_inbox");
      const result = await hub.checkInbox({ ...parsed, sessionId }, caller);
      return jsonResult(result);
    }
  );

  server.registerTool(
    "message_status",
    {
      description: "Check delivery state and replies for a message you sent or received.",
      inputSchema: MessageStatusInputSchema.shape,
    },
    async (args) => {
      const parsed = MessageStatusInputSchema.parse(args);
      const result = await hub.getMessageStatus(parsed.messageId, caller);
      return jsonResult(result);
    }
  );

  server.registerTool(
    "wait_for_messages",
    {
      description:
        "Long-poll (up to timeoutMs) for new incoming messages for a session (defaults to the bound session).",
      inputSchema: McpWaitForMessagesInputSchema.shape,
    },
    async (args) => {
      const parsed = McpWaitForMessagesInputSchema.parse(args);
      const sessionId = requireSessionId(parsed.sessionId, "wait_for_messages");
      const result = await hub.waitForMessages({ ...parsed, sessionId }, caller);
      return jsonResult(result);
    }
  );

  if (!readOnly) {
    server.registerTool(
      "ask_agent",
      {
        description:
          "Send a message to an agent and wait for its reply in one call. Preferred for synchronous Q&A.",
        inputSchema: AskAgentInputSchema.shape,
      },
      async (args) => {
        const parsed = AskAgentInputSchema.parse(args);
        const result = await hub.askAgent(withBoundIdentity(parsed), caller);
        return jsonResult(result);
      }
    );

    server.registerTool(
      "send_message",
      {
        description:
          "Send an async message to an agent session. Queued reliably if the target is offline.",
        inputSchema: SendMessageInputSchema.shape,
      },
      async (args) => {
        const parsed = SendMessageInputSchema.parse(args);
        const result = await hub.sendMessage(withBoundIdentity(parsed), caller);
        return jsonResult(result);
      }
    );

    server.registerTool(
      "reply",
      {
        description:
          "Reply to an incoming message (kind=message). Correlates the thread and marks the original responded.",
        inputSchema: ReplyInputSchema.shape,
      },
      async (args) => {
        const parsed = ReplyInputSchema.parse(args);
        const result = await hub.replyToMessage(withBoundIdentity(parsed), caller);
        return jsonResult(result);
      }
    );

    server.registerTool(
      "request_task",
      {
        description:
          "Delegate a structured task with instructions and acceptance criteria to another agent session.",
        inputSchema: RequestTaskInputSchema.shape,
      },
      async (args) => {
        const parsed = RequestTaskInputSchema.parse(args);
        const result = await hub.requestTask(withBoundIdentity(parsed), caller);
        return jsonResult(result);
      }
    );

    server.registerTool(
      "report_result",
      {
        description:
          "Report the outcome of a task_request you received (completed, failed, blocked, partial).",
        inputSchema: ReportResultInputSchema.shape,
      },
      async (args) => {
        const parsed = ReportResultInputSchema.parse(args);
        const result = await hub.reportResult(withBoundIdentity(parsed), caller);
        return jsonResult(result);
      }
    );
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
