import { useMemo, useState } from "react";
import type {
  AgentSession,
  DeliveryState,
  MessageEnvelope,
  MessageKind,
} from "@agent-network/protocol";
import type { AgentNetworkClient } from "@agent-network/sdk";
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Search,
  ShieldAlert,
  X,
  XCircle,
} from "lucide-react";
import {
  DELIVERY_STATE_META,
  MESSAGE_KIND_LABELS,
  copyToClipboard,
  extractErrorMessage,
  formatRelativeTime,
  formatShortTime,
} from "../utils/format";

interface ActivityViewProps {
  client: AgentNetworkClient;
  messages: MessageEnvelope[];
  sessionsById: Map<string, AgentSession>;
  onMessageUpserted: (message: MessageEnvelope) => void;
  onSelectSession: (sessionId: string) => void;
}

const LIFECYCLE_STEPS = [
  { step: 1, label: "Persisted" },
  { step: 2, label: "Received" },
  { step: 3, label: "Submitted" },
  { step: 4, label: "Responded" },
] as const;

type StateFilter = "all" | "active" | "awaiting_approval" | "responded" | "issues";

function DeliveryProgression({ msg }: { msg: MessageEnvelope }) {
  const isTerminalFailure =
    msg.deliveryState === "rejected" ||
    msg.deliveryState === "failed" ||
    msg.deliveryState === "expired";
  const isAwaiting = msg.deliveryState === "awaiting_approval";

  const reachedStep = (() => {
    if (msg.respondedAt || msg.deliveryState === "responded") return 4;
    if (msg.submittedAt || msg.deliveryState === "submitted") return 3;
    if (msg.receivedAt || msg.deliveryState === "received" || isAwaiting) return 2;
    return 1;
  })();

  return (
    <div className="lifecycle-bar" aria-label={`Delivery state: ${msg.deliveryState}`}>
      {LIFECYCLE_STEPS.map((item, index) => {
        const isDone = !isTerminalFailure && reachedStep >= item.step;
        const isCurrent =
          (!isTerminalFailure && reachedStep === item.step) ||
          (isAwaiting && item.step === 2);
        const isHeld = isAwaiting && item.step === 2;
        return (
          <div key={item.step} className="lifecycle-node">
            <span
              className={`lifecycle-step ${isDone ? "is-done" : ""} ${
                isCurrent ? "is-current" : ""
              } ${isHeld ? "is-held" : ""}`}
            >
              <span className="lifecycle-num mono">{item.step}</span>
              <span>{isHeld ? "Awaiting Approval" : item.label}</span>
            </span>
            {index < LIFECYCLE_STEPS.length - 1 && (
              <span
                className={`lifecycle-sep ${
                  !isTerminalFailure && reachedStep > item.step ? "is-done" : ""
                }`}
                aria-hidden="true"
              >
                ·
              </span>
            )}
          </div>
        );
      })}
      {isTerminalFailure && (
        <span className="lifecycle-terminal">
          · {DELIVERY_STATE_META[msg.deliveryState].label}
        </span>
      )}
    </div>
  );
}

export function ActivityView({
  client,
  messages,
  sessionsById,
  onMessageUpserted,
  onSelectSession,
}: ActivityViewProps) {
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | MessageKind>("all");
  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);

  const sortedMessages = useMemo(
    () =>
      [...messages].sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
      ),
    [messages]
  );

  const pendingApprovals = useMemo(
    () => sortedMessages.filter((m) => m.deliveryState === "awaiting_approval"),
    [sortedMessages]
  );

  const filteredMessages = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortedMessages.filter((msg) => {
      if (kindFilter !== "all" && msg.kind !== kindFilter) return false;
      if (stateFilter === "awaiting_approval" && msg.deliveryState !== "awaiting_approval") {
        return false;
      }
      if (stateFilter === "responded" && msg.deliveryState !== "responded") {
        return false;
      }
      if (
        stateFilter === "active" &&
        !["persisted", "received", "awaiting_approval", "submitted"].includes(
          msg.deliveryState
        )
      ) {
        return false;
      }
      if (
        stateFilter === "issues" &&
        !["rejected", "failed", "expired"].includes(msg.deliveryState)
      ) {
        return false;
      }
      if (q) {
        const fromSession = msg.fromSessionId
          ? sessionsById.get(msg.fromSessionId)?.name ?? ""
          : "";
        const toSession = sessionsById.get(msg.toSessionId)?.name ?? "";
        const hay = [
          msg.id,
          msg.correlationId,
          msg.fromLabel,
          fromSession,
          toSession,
          msg.toSessionId,
          msg.subject ?? "",
          msg.body,
          msg.task?.title ?? "",
          msg.task?.instructions ?? "",
          msg.result?.summary ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sortedMessages, search, kindFilter, stateFilter, sessionsById]);

  function resolveSessionLabel(sessionId: string | null, fallback: string): string {
    if (!sessionId) return fallback;
    return sessionsById.get(sessionId)?.name ?? sessionId;
  }

  function toggleExpanded(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleCopy(text: string, key: string) {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(key);
      window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1600);
    }
  }

  async function handleApprove(messageId: string) {
    setDecidingId(messageId);
    setActionError(null);
    try {
      const updated = await client.approveMessage(messageId);
      onMessageUpserted(updated);
    } catch (err) {
      setActionError(extractErrorMessage(err));
    } finally {
      setDecidingId(null);
    }
  }

  async function handleReject(messageId: string) {
    setDecidingId(messageId);
    setActionError(null);
    try {
      const reason = rejectReasons[messageId]?.trim();
      const updated = await client.rejectMessage(
        messageId,
        reason || "Rejected by operator"
      );
      onMessageUpserted(updated);
      setRejectReasons((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    } catch (err) {
      setActionError(extractErrorMessage(err));
    } finally {
      setDecidingId(null);
    }
  }

  function formatTimestampCell(label: string, iso: string | null) {
    return (
      <div className="meta-kv">
        <span className="meta-k">{label}</span>
        <span className="meta-v mono">{iso ? formatShortTime(iso) : "—"}</span>
      </div>
    );
  }

  return (
    <section className="panel-stack">
      {actionError && (
        <div className="alert-banner alert-rose" role="alert">
          <AlertCircle size={16} />
          <span>{actionError}</span>
        </div>
      )}

      {/* Highlighted Pending Approvals Section */}
      {pendingApprovals.length > 0 && (
        <div className="approvals-panel">
          <div className="approvals-header">
            <div className="approvals-title-group">
              <div className="approvals-icon">
                <ShieldAlert size={16} />
              </div>
              <div>
                <h2 className="approvals-title">
                  Pending Approvals
                  <span className="approvals-count mono">{pendingApprovals.length}</span>
                </h2>
                <p className="approvals-subtitle">
                  These deliveries are paused by recipient session policy and require
                  explicit authorization before submission.
                </p>
              </div>
            </div>
          </div>

          <div className="approvals-list">
            {pendingApprovals.map((msg) => {
              const fromName = resolveSessionLabel(msg.fromSessionId, msg.fromLabel);
              const toName = resolveSessionLabel(msg.toSessionId, msg.toSessionId);
              const busy = decidingId === msg.id;

              return (
                <div key={msg.id} className="approval-card">
                  <div className="approval-card-main">
                    <div className="approval-route">
                      <span className="kind-pill">{MESSAGE_KIND_LABELS[msg.kind]}</span>
                      <span className="route-actor">{fromName}</span>
                      <ArrowRight size={13} className="muted-icon" />
                      <button
                        type="button"
                        className="route-link"
                        onClick={() => onSelectSession(msg.toSessionId)}
                      >
                        {toName}
                      </button>
                      <span className="muted-xs mono">
                        {formatRelativeTime(msg.createdAt)}
                      </span>
                    </div>

                    {(msg.task?.title || msg.subject) && (
                      <div className="approval-subject">
                        {msg.task?.title ?? msg.subject}
                      </div>
                    )}
                    <p className="approval-body">
                      {msg.task?.instructions || msg.body}
                    </p>
                  </div>

                  <div className="approval-controls">
                    <input
                      type="text"
                      className="input input-compact approval-reason-input"
                      value={rejectReasons[msg.id] ?? ""}
                      onChange={(e) =>
                        setRejectReasons((prev) => ({
                          ...prev,
                          [msg.id]: e.target.value,
                        }))
                      }
                      placeholder="Optional rejection reason..."
                      disabled={busy}
                    />
                    <div className="approval-buttons">
                      <button
                        type="button"
                        className="btn btn-emerald btn-sm"
                        disabled={busy}
                        onClick={() => handleApprove(msg.id)}
                      >
                        {busy ? (
                          <Loader2 size={14} className="spin" />
                        ) : (
                          <CheckCircle2 size={14} />
                        )}
                        Approve
                      </button>
                      <button
                        type="button"
                        className="btn btn-rose-outline btn-sm"
                        disabled={busy}
                        onClick={() => handleReject(msg.id)}
                      >
                        <XCircle size={14} />
                        Reject
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Activity Feed Toolbar */}
      <div className="toolbar">
        <div className="toolbar-row">
          <div className="search-field">
            <Search size={15} className="search-icon" />
            <input
              type="text"
              className="input search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search messages, correlation IDs, agents, payloads..."
            />
            {search && (
              <button
                type="button"
                className="icon-btn-inline"
                onClick={() => setSearch("")}
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>

          <div className="filter-selects">
            <select
              className="select select-plain"
              aria-label="Filter by message kind"
              value={kindFilter}
              onChange={(e) =>
                setKindFilter(e.target.value as "all" | MessageKind)
              }
            >
              <option value="all">All kinds</option>
              <option value="message">Message</option>
              <option value="task_request">Task Request</option>
              <option value="reply">Reply</option>
              <option value="task_result">Task Result</option>
            </select>

            <select
              className="select select-plain"
              aria-label="Filter by delivery state"
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value as StateFilter)}
            >
              <option value="all">All states</option>
              <option value="active">In progress</option>
              <option value="awaiting_approval">Awaiting approval</option>
              <option value="responded">Responded</option>
              <option value="issues">Rejected / Failed / Expired</option>
            </select>
          </div>
        </div>
      </div>

      {/* Live Chronological Feed */}
      {filteredMessages.length === 0 ? (
        <div className="empty-card">
          <div className="empty-icon-wrap">
            <Activity size={20} />
          </div>
          <h3 className="empty-title">No network activity yet</h3>
          <p className="empty-desc">
            {messages.length === 0
              ? "Messages, task requests, replies, and delivery state transitions will appear here in real time."
              : "No messages match your current filters."}
          </p>
        </div>
      ) : (
        <div className="activity-feed-card">
          {filteredMessages.map((msg) => {
            const fromName = resolveSessionLabel(msg.fromSessionId, msg.fromLabel);
            const toName = resolveSessionLabel(msg.toSessionId, msg.toSessionId);
            const stateMeta = DELIVERY_STATE_META[msg.deliveryState as DeliveryState];
            const isExpanded = expandedIds.has(msg.id);

            return (
              <div
                key={msg.id}
                className={`activity-row ${
                  msg.deliveryState === "awaiting_approval" ? "is-attention" : ""
                }`}
              >
                <div className="activity-row-head">
                  <div className="activity-route-line">
                    <span className="kind-pill">{MESSAGE_KIND_LABELS[msg.kind]}</span>
                    {msg.fromSessionId && sessionsById.has(msg.fromSessionId) ? (
                      <button
                        type="button"
                        className="route-link"
                        onClick={() => onSelectSession(msg.fromSessionId!)}
                      >
                        {fromName}
                      </button>
                    ) : (
                      <span className="route-actor">{fromName}</span>
                    )}
                    <ArrowRight size={13} className="muted-icon" />
                    {sessionsById.has(msg.toSessionId) ? (
                      <button
                        type="button"
                        className="route-link"
                        onClick={() => onSelectSession(msg.toSessionId)}
                      >
                        {toName}
                      </button>
                    ) : (
                      <span className="route-actor mono">{toName}</span>
                    )}
                  </div>

                  <div className="activity-head-right">
                    <span className={`status-pill ${stateMeta.toneClass}`}>
                      <span className="status-dot" />
                      {stateMeta.label}
                    </span>
                    <span
                      className="muted-xs mono"
                      title={msg.createdAt}
                    >
                      {formatRelativeTime(msg.createdAt)}
                    </span>
                  </div>
                </div>

                {(msg.task?.title || msg.subject) && (
                  <div className="activity-subject">
                    {msg.task?.title ?? msg.subject}
                    {msg.task && (
                      <span className={`priority-tag priority-${msg.task.priority}`}>
                        {msg.task.priority}
                      </span>
                    )}
                  </div>
                )}

                <p className={`activity-preview ${isExpanded ? "is-expanded" : ""}`}>
                  {msg.body || msg.task?.instructions || msg.result?.summary}
                </p>

                <div className="activity-row-bottom">
                  <DeliveryProgression msg={msg} />

                  <div className="activity-meta-controls">
                    <button
                      type="button"
                      className="copy-chip-subtle mono"
                      onClick={() => handleCopy(msg.correlationId, `corr-${msg.id}`)}
                      title={`Copy correlation ID: ${msg.correlationId}`}
                    >
                      <span>corr:{msg.correlationId.slice(0, 10)}</span>
                      {copiedId === `corr-${msg.id}` ? (
                        <Check size={11} />
                      ) : (
                        <Copy size={11} />
                      )}
                    </button>

                    <button
                      type="button"
                      className="btn-link btn-link-xs"
                      onClick={() => toggleExpanded(msg.id)}
                    >
                      {isExpanded ? (
                        <>
                          Hide details <ChevronUp size={13} />
                        </>
                      ) : (
                        <>
                          Inspect <ChevronDown size={13} />
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="activity-details">
                    <div className="meta-kv-grid">
                      <div className="meta-kv">
                        <span className="meta-k">Message ID</span>
                        <span className="meta-v mono">{msg.id}</span>
                      </div>
                      <div className="meta-kv">
                        <span className="meta-k">Correlation ID</span>
                        <span className="meta-v mono">{msg.correlationId}</span>
                      </div>
                      <div className="meta-kv">
                        <span className="meta-k">Attempts</span>
                        <span className="meta-v mono">{msg.deliveryAttempts}</span>
                      </div>
                      {formatTimestampCell("Persisted", msg.persistedAt)}
                      {formatTimestampCell("Received", msg.receivedAt)}
                      {formatTimestampCell("Submitted", msg.submittedAt)}
                      {formatTimestampCell("Responded", msg.respondedAt)}
                    </div>

                    {msg.task && (
                      <div className="payload-block">
                        <div className="section-eyebrow">Task Payload</div>
                        <p className="payload-text">{msg.task.instructions}</p>
                        {msg.task.acceptanceCriteria.length > 0 && (
                          <ul className="criteria-list">
                            {msg.task.acceptanceCriteria.map((c, idx) => (
                              <li key={idx}>{c}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                    {msg.result && (
                      <div className="payload-block">
                        <div className="section-eyebrow">
                          Task Result ({msg.result.status})
                        </div>
                        <p className="payload-text">{msg.result.summary}</p>
                        {msg.result.artifacts.length > 0 && (
                          <div className="artifact-list">
                            {msg.result.artifacts.map((art, idx) => (
                              <div key={idx} className="artifact-item">
                                <span className="mono">{art.name}</span>
                                <span className="kind-pill">{art.kind}</span>
                                {art.reference && (
                                  <span className="muted-xs mono">{art.reference}</span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {msg.error && (
                      <div className="error-callout">{msg.error}</div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
