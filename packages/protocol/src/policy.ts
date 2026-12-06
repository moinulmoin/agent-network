import type { AgentSession, SessionPolicy } from "./schemas";

export interface ContactCheckResult {
  allowed: boolean;
  reason?: string;
}

export function evaluateContactPolicy(
  target: AgentSession,
  sender: AgentSession | null,
  isAdmin: boolean
): ContactCheckResult {
  if (isAdmin) {
    return { allowed: true };
  }

  const policy: SessionPolicy = target.policy;

  if (sender && sender.id === target.id) {
    return { allowed: true };
  }

  if (policy.allowedRuntimes.length > 0) {
    if (!sender || !policy.allowedRuntimes.includes(sender.runtime)) {
      return {
        allowed: false,
        reason: `Target session restricts contact to runtimes: ${policy.allowedRuntimes.join(", ")}`,
      };
    }
  }

  switch (policy.allowContactFrom) {
    case "all":
      return { allowed: true };
    case "same_project":
      if (!sender || !sender.project || !target.project || sender.project !== target.project) {
        return {
          allowed: false,
          reason: "Target session only accepts messages from agents in the same project",
        };
      }
      return { allowed: true };
    case "same_machine":
      if (!sender || sender.deviceId !== target.deviceId) {
        return {
          allowed: false,
          reason: "Target session only accepts messages from agents on the same machine",
        };
      }
      return { allowed: true };
    case "allowlist":
      if (!sender || !policy.allowedSessionIds.includes(sender.id)) {
        return {
          allowed: false,
          reason: "Sender session is not on the target session's allowlist",
        };
      }
      return { allowed: true };
  }
}

export function applyMetadataExposure(
  session: AgentSession,
  viewerIsOwnerOrAdmin: boolean
): AgentSession {
  if (viewerIsOwnerOrAdmin) return session;
  const exposed = session.policy.exposedMetadata;
  return {
    ...session,
    project: exposed.project ? session.project : null,
    repository: exposed.repository ? session.repository : null,
    branch: exposed.branch ? session.branch : null,
    taskSummary: exposed.taskSummary ? session.taskSummary : null,
    machineName: exposed.machine ? session.machineName : null,
  };
}
