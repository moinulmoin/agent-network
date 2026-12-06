import { useEffect, useMemo, useState, type FormEvent } from "react";
import type {
  AgentSession,
  Device,
  ExposedMetadataPolicy,
  MessageEnvelope,
  SessionPolicy,
  TaskPayload,
} from "@agent-network/protocol";
import type { AgentNetworkClient } from "@agent-network/sdk";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ClipboardList,
  Copy,
  CornerDownRight,
  GitBranch,
  Loader2,
  MessageSquare,
  Send,
  Shield,
  Sliders,
  X,
  XCircle,
} from "lucide-react";
import {
  AVAILABILITY_META,
  CAPABILITY_LABELS,
  DELIVERY_STATE_META,
  MESSAGE_KIND_LABELS,
  copyToClipboard,
  extractErrorMessage,
  formatRelativeTime,
  formatShortTime,
  getRuntimeVisual,
} from "../utils/format";

interface SessionDrawerProps {
  client: AgentNetworkClient;
  session: AgentSession;
  device: Device | null;
  recentMessages: MessageEnvelope[];
  sessionsById: Map<string, AgentSession>;
  onClose: () => void;
  onSessionUpdated: (session: AgentSession) => void;
  onMessageUpserted: (message: MessageEnvelope) => void;
}

type ComposerMode = "message" | "task";

const METADATA_FIELDS: Array<{ key: keyof ExposedMetadataPolicy; label: string }> = [
  { key: "project", label: "Project" },
  { key: "repository", label: "Repository" },
  { key: "branch", label: "Branch" },
  { key: "taskSummary", label: "Task summary" },
  { key: "machine", label: "Machine" },
];

export function SessionDrawer({
  client,
  session,
  device,
  recentMessages,
  sessionsById,
  onClose,
  onSessionUpdated,
  onMessageUpserted,
}: SessionDrawerProps) {
  const [copiedId, setCopiedId] = useState(false);
  const [policyExpanded, setPolicyExpanded] = useState(true);
  const [policySaving, setPolicySaving] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policySavedNotice, setPolicySavedNotice] = useState(false);

  // Composer state
  const [composerMode, setComposerMode] = useState<ComposerMode>("message");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskInstructions, setTaskInstructions] = useState("");
  const [taskPriority, setTaskPriority] = useState<TaskPayload["priority"]>("normal");
  const [taskCriteriaText, setTaskCriteriaText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendSuccess, setSendSuccess] = useState<string | null>(null);

  // Session inbox & timeline state
  const [inboxMessages, setInboxMessages] = useState<MessageEnvelope[]>([]);
  const [loadingInbox, setLoadingInbox] = useState(false);

  // Inline reply state
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");
  const [replySending, setReplySending] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  // Inline approval action state
  const [decidingMessageId, setDecidingMessageId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadingInbox(true);
    setSendError(null);
    setSendSuccess(null);
    setPolicyError(null);
    setReplyingToId(null);
    setReplyBody("");

    client
      .checkInbox({
        sessionId: session.id,
        includeTerminal: true,
        limit: 50,
      })
      .then((res) => {
        if (!cancelled) {
          setInboxMessages(res.messages);
        }
      })
      .catch(() => {
        // Fallback smoothly to network recentMessages if inbox call fails
      })
      .finally(() => {
        if (!cancelled) setLoadingInbox(false);
      });

    return () => {
      cancelled = true;
    };
  }, [client, session.id]);

  // Close drawer on Escape key
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const timelineMessages = useMemo(() => {
    const map = new Map<string, MessageEnvelope>();
    for (const msg of inboxMessages) {
      map.set(msg.id, msg);
    }
    for (const msg of recentMessages) {
      if (msg.toSessionId === session.id || msg.fromSessionId === session.id) {
        const existing = map.get(msg.id);
        if (
          !existing ||
          Date.parse(msg.updatedAt) >= Date.parse(existing.updatedAt)
        ) {
          map.set(msg.id, msg);
        }
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
    );
  }, [inboxMessages, recentMessages, session.id]);

  async function handleCopySessionId() {
    const ok = await copyToClipboard(session.id);
    if (ok) {
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1600);
    }
  }

  async function patchPolicy(patch: Partial<SessionPolicy>) {
    setPolicySaving(true);
    setPolicyError(null);
    setPolicySavedNotice(false);
    try {
      const updated = await client.updateSessionPolicy(session.id, patch);
      onSessionUpdated(updated);
      setPolicySavedNotice(true);
      window.setTimeout(() => setPolicySavedNotice(false), 1800);
    } catch (err) {
      setPolicyError(extractErrorMessage(err));
    } finally {
      setPolicySaving(false);
    }
  }

  async function handleSendMessage(e: FormEvent) {
    e.preventDefault();
    if (!body.trim()) return;
    setSending(true);
    setSendError(null);
    setSendSuccess(null);
    try {
      const res = await client.sendMessage({
        toSessionId: session.id,
        fromLabel: "dashboard",
        subject: subject.trim() || undefined,
        body: body.trim(),
      });
      onMessageUpserted(res.message);
      setInboxMessages((prev) => [
        res.message,
        ...prev.filter((m) => m.id !== res.message.id),
      ]);
      setSubject("");
      setBody("");
      setSendSuccess("Message persisted and dispatched.");
      window.setTimeout(() => setSendSuccess(null), 2600);
    } catch (err) {
      setSendError(extractErrorMessage(err));
    } finally {
      setSending(false);
    }
  }

  async function handleRequestTask(e: FormEvent) {
    e.preventDefault();
    if (!taskTitle.trim() || !taskInstructions.trim()) return;
    setSending(true);
    setSendError(null);
    setSendSuccess(null);
    const acceptanceCriteria = taskCriteriaText
      .split("\n")
      .map((line) => line.replace(/^[-*•]\s*/, "").trim())
      .filter(Boolean);

    try {
      const res = await client.requestTask({
        toSessionId: session.id,
        fromLabel: "dashboard",
        task: {
          title: taskTitle.trim(),
          instructions: taskInstructions.trim(),
          priority: taskPriority,
          acceptanceCriteria,
          context: {},
          constraints: [],
        },
      });
      onMessageUpserted(res.message);
      setInboxMessages((prev) => [
        res.message,
        ...prev.filter((m) => m.id !== res.message.id),
      ]);
      setTaskTitle("");
      setTaskInstructions("");
      setTaskCriteriaText("");
      setTaskPriority("normal");
      setSendSuccess("Task request persisted and dispatched.");
      window.setTimeout(() => setSendSuccess(null), 2600);
    } catch (err) {
      setSendError(extractErrorMessage(err));
    } finally {
      setSending(false);
    }
  }

  async function handleSendReply(e: FormEvent, messageId: string) {
    e.preventDefault();
    if (!replyBody.trim()) return;
    setReplySending(true);
    setReplyError(null);
    try {
      const res = await client.reply({
        messageId,
        fromLabel: "dashboard",
        body: replyBody.trim(),
      });
      onMessageUpserted(res.originalMessage);
      onMessageUpserted(res.replyMessage);
      setInboxMessages((prev) => {
        const next = prev.filter(
          (m) => m.id !== res.originalMessage.id && m.id !== res.replyMessage.id
        );
        return [res.replyMessage, res.originalMessage, ...next];
      });
      setReplyingToId(null);
      setReplyBody("");
    } catch (err) {
      setReplyError(extractErrorMessage(err));
    } finally {
      setReplySending(false);
    }
  }

  async function handleApprovalDecision(
    messageId: string,
    action: "approve" | "reject"
  ) {
    setDecidingMessageId(messageId);
    try {
      const updated =
        action === "approve"
          ? await client.approveMessage(messageId)
          : await client.rejectMessage(messageId, "Rejected from dashboard");
      onMessageUpserted(updated);
      setInboxMessages((prev) =>
        prev.map((m) => (m.id === updated.id ? updated : m))
      );
    } catch (err) {
      setSendError(extractErrorMessage(err));
    } finally {
      setDecidingMessageId(null);
    }
  }

  const visual = getRuntimeVisual(session.runtime);
  const status = AVAILABILITY_META[session.availability];
  const machineLabel =
    session.machineName || device?.name || device?.hostname || session.deviceId;

  return (
    <div className="drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        className="drawer-panel"
        onClick={(e) => e.stopPropagation()}
        aria-label={`Session inspector for ${session.name}`}
      >
        <div className="drawer-header">
          <div className="drawer-header-main">
            <div className={`monogram-badge ${visual.toneClass}`}>
              <span>{visual.monogram}</span>
              <span className={`monogram-dot ${status.toneClass}`} />
            </div>
            <div className="drawer-title-group">
              <div className="drawer-title-row">
                <h2 className="drawer-title">{session.name}</h2>
                <span className={`status-pill ${status.toneClass}`}>
                  <span className="status-dot" />
                  {status.label}
                </span>
              </div>
              <div className="drawer-subtitle">
                <span>{visual.label}</span>
                <span className="dot-sep">·</span>
                <span>{session.project || "No project"}</span>
                <span className="dot-sep">·</span>
                <span>{machineLabel}</span>
              </div>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close session drawer"
          >
            <X size={18} />
          </button>
        </div>

        <div className="drawer-body">
          {/* Identity & Metadata strip */}
          <div className="drawer-meta-bar">
            <button
              type="button"
              className="copy-chip mono"
              onClick={handleCopySessionId}
              title="Copy session ID"
            >
              <span>{session.id}</span>
              {copiedId ? <Check size={12} /> : <Copy size={12} />}
            </button>
            {session.repository && (
              <span className="code-pill mono">{session.repository}</span>
            )}
            {session.branch && (
              <span className="code-pill mono">
                <GitBranch size={11} />
                {session.branch}
              </span>
            )}
          </div>

          {session.taskSummary && (
            <div className="drawer-summary-box">
              <div className="section-eyebrow">Current Task</div>
              <p className="drawer-summary-text">{session.taskSummary}</p>
            </div>
          )}

          {/* Capabilities */}
          <div className="drawer-section">
            <div className="section-header-row">
              <span className="section-eyebrow">Delivery Capabilities</span>
              <span className="muted-xs mono">
                Seen {formatRelativeTime(session.lastSeenAt)}
              </span>
            </div>
            <div className="cap-list">
              {session.capabilities.length > 0 ? (
                session.capabilities.map((cap) => (
                  <span key={cap} className="cap-badge mono">
                    {CAPABILITY_LABELS[cap] ?? cap}
                  </span>
                ))
              ) : (
                <span className="muted-xs">No capabilities reported</span>
              )}
            </div>
          </div>

          {/* Live Policy Controls */}
          <div className="drawer-card">
            <button
              type="button"
              className="drawer-card-toggle"
              onClick={() => setPolicyExpanded((v) => !v)}
            >
              <span className="drawer-card-heading">
                <Shield size={14} />
                Session Policy Controls
              </span>
              <span className="drawer-card-status">
                {policySaving && (
                  <span className="muted-xs inline-flex-center">
                    <Loader2 size={12} className="spin" />
                    Saving
                  </span>
                )}
                {policySavedNotice && !policySaving && (
                  <span className="saved-pill">Saved</span>
                )}
                <Sliders size={13} className="muted-icon" />
              </span>
            </button>

            {policyExpanded && (
              <div className="policy-body">
                {policyError && (
                  <div className="alert-banner alert-rose alert-compact">
                    <AlertCircle size={14} />
                    <span>{policyError}</span>
                  </div>
                )}

                <div className="policy-row">
                  <label className="policy-label" htmlFor="policy-allow-contact">
                    <span>Allow Contact From</span>
                    <span className="policy-sub">Who can send messages to this agent</span>
                  </label>
                  <select
                    id="policy-allow-contact"
                    className="select select-compact"
                    value={session.policy.allowContactFrom}
                    disabled={policySaving}
                    onChange={(e) =>
                      patchPolicy({
                        allowContactFrom: e.target
                          .value as SessionPolicy["allowContactFrom"],
                      })
                    }
                  >
                    <option value="all">All network agents</option>
                    <option value="same_project">Same project only</option>
                    <option value="same_machine">Same machine only</option>
                    <option value="allowlist">Explicit allowlist</option>
                  </select>
                </div>

                <div className="policy-row">
                  <div className="policy-label">
                    <span>Allow Authorized Resume</span>
                    <span className="policy-sub">
                      Permit daemon to wake idle/offline session
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={session.policy.allowResume}
                    disabled={policySaving}
                    className={`switch ${session.policy.allowResume ? "is-on" : ""}`}
                    onClick={() =>
                      patchPolicy({ allowResume: !session.policy.allowResume })
                    }
                  >
                    <span className="switch-thumb" />
                  </button>
                </div>

                <div className="policy-row">
                  <div className="policy-label">
                    <span>Require Approval</span>
                    <span className="policy-sub">
                      Hold inbound deliveries until approved in console
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={session.policy.requireApproval}
                    disabled={policySaving}
                    className={`switch ${session.policy.requireApproval ? "is-on" : ""}`}
                    onClick={() =>
                      patchPolicy({
                        requireApproval: !session.policy.requireApproval,
                      })
                    }
                  >
                    <span className="switch-thumb" />
                  </button>
                </div>

                <div className="metadata-toggles">
                  <div className="section-eyebrow">Exposed Metadata</div>
                  <div className="metadata-chip-grid">
                    {METADATA_FIELDS.map(({ key, label }) => {
                      const active = session.policy.exposedMetadata[key];
                      return (
                        <button
                          key={key}
                          type="button"
                          disabled={policySaving}
                          className={`meta-toggle-chip ${active ? "is-on" : ""}`}
                          onClick={() =>
                            patchPolicy({
                              exposedMetadata: {
                                ...session.policy.exposedMetadata,
                                [key]: !active,
                              },
                            })
                          }
                        >
                          <span className="meta-toggle-dot" />
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Quick Composer */}
          <div className="drawer-card">
            <div className="composer-header">
              <div className="segmented-control segmented-compact" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={composerMode === "message"}
                  className={`segment-btn ${composerMode === "message" ? "is-active" : ""}`}
                  onClick={() => {
                    setComposerMode("message");
                    setSendError(null);
                  }}
                >
                  <MessageSquare size={13} />
                  Send Message
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={composerMode === "task"}
                  className={`segment-btn ${composerMode === "task" ? "is-active" : ""}`}
                  onClick={() => {
                    setComposerMode("task");
                    setSendError(null);
                  }}
                >
                  <ClipboardList size={13} />
                  Request Task
                </button>
              </div>
            </div>

            {sendError && (
              <div className="alert-banner alert-rose alert-compact">
                <AlertCircle size={14} />
                <span>{sendError}</span>
              </div>
            )}
            {sendSuccess && (
              <div className="alert-banner alert-emerald alert-compact">
                <CheckCircle2 size={14} />
                <span>{sendSuccess}</span>
              </div>
            )}

            {composerMode === "message" ? (
              <form className="composer-form" onSubmit={handleSendMessage}>
                <input
                  type="text"
                  className="input input-compact"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Subject (optional)"
                />
                <textarea
                  className="textarea"
                  rows={3}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder={`Message ${session.name}...`}
                  required
                />
                <div className="composer-actions">
                  <span className="muted-xs">
                    {session.policy.requireApproval
                      ? "Will enter awaiting approval"
                      : "Direct queued / live delivery"}
                  </span>
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={sending || !body.trim()}
                  >
                    {sending ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Send size={13} />
                    )}
                    {sending ? "Sending..." : "Send Message"}
                  </button>
                </div>
              </form>
            ) : (
              <form className="composer-form" onSubmit={handleRequestTask}>
                <div className="composer-grid-2">
                  <input
                    type="text"
                    className="input input-compact"
                    value={taskTitle}
                    onChange={(e) => setTaskTitle(e.target.value)}
                    placeholder="Task title"
                    required
                  />
                  <select
                    className="select select-compact"
                    aria-label="Task priority"
                    value={taskPriority}
                    onChange={(e) =>
                      setTaskPriority(e.target.value as TaskPayload["priority"])
                    }
                  >
                    <option value="low">Priority: Low</option>
                    <option value="normal">Priority: Normal</option>
                    <option value="high">Priority: High</option>
                    <option value="urgent">Priority: Urgent</option>
                  </select>
                </div>
                <textarea
                  className="textarea"
                  rows={3}
                  value={taskInstructions}
                  onChange={(e) => setTaskInstructions(e.target.value)}
                  placeholder="Detailed instructions for the agent..."
                  required
                />
                <textarea
                  className="textarea textarea-sm"
                  rows={2}
                  value={taskCriteriaText}
                  onChange={(e) => setTaskCriteriaText(e.target.value)}
                  placeholder="Acceptance criteria (one per line, optional)"
                />
                <div className="composer-actions">
                  <span className="muted-xs">Structured task_request envelope</span>
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={
                      sending || !taskTitle.trim() || !taskInstructions.trim()
                    }
                  >
                    {sending ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <ClipboardList size={13} />
                    )}
                    {sending ? "Dispatching..." : "Request Task"}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Session Message Timeline */}
          <div className="drawer-section">
            <div className="section-header-row">
              <span className="section-eyebrow">
                Session Message Timeline ({timelineMessages.length})
              </span>
              {loadingInbox && (
                <span className="muted-xs inline-flex-center">
                  <Loader2 size={12} className="spin" />
                  Syncing
                </span>
              )}
            </div>

            {timelineMessages.length === 0 ? (
              <div className="timeline-empty">
                No messages for this session yet. Send a message or task request above.
              </div>
            ) : (
              <div className="timeline-list">
                {timelineMessages.map((msg) => {
                  const stateMeta = DELIVERY_STATE_META[msg.deliveryState];
                  const isInbound = msg.toSessionId === session.id;
                  const peerId = isInbound ? msg.fromSessionId : msg.toSessionId;
                  const peerSession = peerId ? sessionsById.get(peerId) : null;
                  const peerName = isInbound
                    ? peerSession?.name || msg.fromLabel
                    : peerSession?.name || msg.toSessionId;
                  const isReplying = replyingToId === msg.id;

                  return (
                    <div key={msg.id} className="timeline-item">
                      <div className="timeline-item-top">
                        <div className="timeline-item-meta">
                          <span className="kind-pill">
                            {MESSAGE_KIND_LABELS[msg.kind]}
                          </span>
                          <span className="timeline-direction">
                            {isInbound ? `From ${peerName}` : `To ${peerName}`}
                          </span>
                        </div>
                        <span className={`status-pill ${stateMeta.toneClass}`}>
                          <span className="status-dot" />
                          {stateMeta.label}
                        </span>
                      </div>

                      {(msg.subject || msg.task?.title) && (
                        <div className="timeline-subject">
                          {msg.task?.title ?? msg.subject}
                          {msg.task && (
                            <span className={`priority-tag priority-${msg.task.priority}`}>
                              {msg.task.priority}
                            </span>
                          )}
                        </div>
                      )}

                      {msg.body && <p className="timeline-body">{msg.body}</p>}

                      {msg.task && msg.task.acceptanceCriteria.length > 0 && (
                        <ul className="criteria-list">
                          {msg.task.acceptanceCriteria.map((criterion, idx) => (
                            <li key={idx}>{criterion}</li>
                          ))}
                        </ul>
                      )}

                      {msg.result && (
                        <div className="result-callout">
                          <span className="result-status-tag">
                            Result: {msg.result.status}
                          </span>
                          <p className="timeline-body">{msg.result.summary}</p>
                        </div>
                      )}

                      {msg.error && (
                        <div className="error-callout">{msg.error}</div>
                      )}

                      <div className="timeline-item-footer">
                        <span
                          className="muted-xs mono"
                          title={msg.createdAt}
                        >
                          {formatShortTime(msg.createdAt)} · {msg.id.slice(0, 12)}
                        </span>
                        <div className="timeline-actions">
                          {msg.deliveryState === "awaiting_approval" && (
                            <>
                              <button
                                type="button"
                                className="btn btn-emerald btn-xs"
                                disabled={decidingMessageId === msg.id}
                                onClick={() =>
                                  handleApprovalDecision(msg.id, "approve")
                                }
                              >
                                <CheckCircle2 size={12} />
                                Approve
                              </button>
                              <button
                                type="button"
                                className="btn btn-rose-ghost btn-xs"
                                disabled={decidingMessageId === msg.id}
                                onClick={() =>
                                  handleApprovalDecision(msg.id, "reject")
                                }
                              >
                                <XCircle size={12} />
                                Reject
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn-link btn-link-xs"
                            onClick={() => {
                              setReplyingToId(isReplying ? null : msg.id);
                              setReplyBody("");
                              setReplyError(null);
                            }}
                          >
                            <CornerDownRight size={12} />
                            {isReplying ? "Cancel" : "Reply"}
                          </button>
                        </div>
                      </div>

                      {isReplying && (
                        <form
                          className="inline-reply-form"
                          onSubmit={(e) => handleSendReply(e, msg.id)}
                        >
                          {replyError && (
                            <div className="alert-banner alert-rose alert-compact">
                              <AlertCircle size={13} />
                              <span>{replyError}</span>
                            </div>
                          )}
                          <textarea
                            className="textarea textarea-sm"
                            rows={2}
                            value={replyBody}
                            onChange={(e) => setReplyBody(e.target.value)}
                            placeholder="Write an inline reply..."
                            required
                            autoFocus
                          />
                          <div className="inline-reply-actions">
                            <button
                              type="submit"
                              className="btn btn-primary btn-xs"
                              disabled={replySending || !replyBody.trim()}
                            >
                              {replySending ? "Sending..." : "Send Reply"}
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
