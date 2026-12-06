import { useMemo, useState } from "react";
import type {
  AgentAvailability,
  AgentRuntime,
  AgentSession,
  Device,
} from "@agent-network/protocol";
import {
  ChevronRight,
  GitBranch,
  Inbox,
  Laptop,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  AVAILABILITY_META,
  RUNTIME_VISUALS,
  formatRelativeTime,
  getRuntimeVisual,
} from "../utils/format";

interface AgentListProps {
  sessions: AgentSession[];
  devices: Device[];
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onGoToDevices: () => void;
}

const STATUS_FILTERS: Array<{ value: "all" | AgentAvailability; label: string }> = [
  { value: "all", label: "All" },
  { value: "working", label: "Working" },
  { value: "available", label: "Available" },
  { value: "busy", label: "Busy" },
  { value: "idle", label: "Idle" },
  { value: "offline", label: "Offline" },
];

export function AgentList({
  sessions,
  devices,
  selectedSessionId,
  onSelectSession,
  onGoToDevices,
}: AgentListProps) {
  const [search, setSearch] = useState("");
  const [runtimeFilter, setRuntimeFilter] = useState<"all" | AgentRuntime>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | AgentAvailability>("all");

  const deviceById = useMemo(() => {
    const map = new Map<string, Device>();
    for (const device of devices) {
      map.set(device.id, device);
    }
    return map;
  }, [devices]);

  const availableProjects = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      if (s.project) set.add(s.project);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [sessions]);

  const availableRuntimes = useMemo(() => {
    const set = new Set<AgentRuntime>();
    for (const s of sessions) {
      set.add(s.runtime);
    }
    return Array.from(set);
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions
      .filter((s) => {
        if (runtimeFilter !== "all" && s.runtime !== runtimeFilter) return false;
        if (projectFilter !== "all" && s.project !== projectFilter) return false;
        if (statusFilter !== "all" && s.availability !== statusFilter) return false;
        if (q) {
          const deviceName = deviceById.get(s.deviceId)?.name ?? "";
          const haystack = [
            s.name,
            s.id,
            s.runtime,
            s.project ?? "",
            s.repository ?? "",
            s.branch ?? "",
            s.machineName ?? "",
            deviceName,
            s.taskSummary ?? "",
            ...s.tags,
          ]
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const rankDiff =
          AVAILABILITY_META[a.availability].rank -
          AVAILABILITY_META[b.availability].rank;
        if (rankDiff !== 0) return rankDiff;
        if (b.queuedCount !== a.queuedCount) return b.queuedCount - a.queuedCount;
        return Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
      });
  }, [sessions, search, runtimeFilter, projectFilter, statusFilter, deviceById]);

  const hasFilters =
    search.trim() !== "" ||
    runtimeFilter !== "all" ||
    projectFilter !== "all" ||
    statusFilter !== "all";

  function resetFilters() {
    setSearch("");
    setRuntimeFilter("all");
    setProjectFilter("all");
    setStatusFilter("all");
  }

  return (
    <section className="panel-stack">
      <div className="toolbar">
        <div className="toolbar-row">
          <div className="search-field">
            <Search size={15} className="search-icon" />
            <input
              type="text"
              className="input search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search agents, projects, branches, machines..."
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
            <div className="select-wrap">
              <SlidersHorizontal size={13} className="select-prefix-icon" />
              <select
                className="select"
                aria-label="Filter by runtime"
                value={runtimeFilter}
                onChange={(e) =>
                  setRuntimeFilter(e.target.value as "all" | AgentRuntime)
                }
              >
                <option value="all">All runtimes</option>
                {availableRuntimes.map((rt) => (
                  <option key={rt} value={rt}>
                    {RUNTIME_VISUALS[rt].label}
                  </option>
                ))}
              </select>
            </div>

            <div className="select-wrap">
              <select
                className="select select-plain"
                aria-label="Filter by project"
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
              >
                <option value="all">All projects</option>
                {availableProjects.map((proj) => (
                  <option key={proj} value={proj}>
                    {proj}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="toolbar-row toolbar-pills">
          <div className="pill-group" role="group" aria-label="Filter by status">
            {STATUS_FILTERS.map((f) => {
              const count =
                f.value === "all"
                  ? sessions.length
                  : sessions.filter((s) => s.availability === f.value).length;
              return (
                <button
                  key={f.value}
                  type="button"
                  className={`filter-pill ${statusFilter === f.value ? "is-active" : ""}`}
                  onClick={() => setStatusFilter(f.value)}
                >
                  <span>{f.label}</span>
                  <span className="pill-count mono">{count}</span>
                </button>
              );
            })}
          </div>
          {hasFilters && (
            <button
              type="button"
              className="btn-link"
              onClick={resetFilters}
            >
              Reset filters
            </button>
          )}
        </div>
      </div>

      {filteredSessions.length === 0 ? (
        <div className="empty-card">
          <div className="empty-icon-wrap">
            <Laptop size={20} />
          </div>
          {sessions.length === 0 ? (
            <>
              <h3 className="empty-title">No agent sessions connected yet</h3>
              <p className="empty-desc">
                Pair a machine running the local daemon to register Codex, Claude Code,
                Hermes, Amp, or custom MCP sessions into this network.
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={onGoToDevices}
              >
                Pair a Machine
              </button>
            </>
          ) : (
            <>
              <h3 className="empty-title">No matching agents</h3>
              <p className="empty-desc">
                Try clearing one of your search or status filters to see all{" "}
                {sessions.length} registered sessions.
              </p>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={resetFilters}
              >
                Clear Filters
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="agent-list-card">
          {filteredSessions.map((session) => {
            const visual = getRuntimeVisual(session.runtime);
            const status = AVAILABILITY_META[session.availability];
            const device = deviceById.get(session.deviceId);
            const machineLabel =
              session.machineName || device?.name || device?.hostname || session.deviceId;
            const isSelected = selectedSessionId === session.id;

            return (
              <button
                key={session.id}
                type="button"
                className={`agent-row ${isSelected ? "is-selected" : ""}`}
                onClick={() => onSelectSession(session.id)}
              >
                <div className="agent-row-left">
                  <div className={`monogram-badge ${visual.toneClass}`}>
                    <span>{visual.monogram}</span>
                    <span
                      className={`monogram-dot ${status.toneClass}`}
                      aria-hidden="true"
                    />
                  </div>

                  <div className="agent-info">
                    <div className="agent-title-line">
                      <span className="agent-name">{session.name}</span>
                      <span className="runtime-tag">{visual.label}</span>
                      {session.policy.requireApproval && (
                        <span className="micro-tag micro-amber">Approval gated</span>
                      )}
                    </div>

                    <div className="agent-subtitle">
                      <span>{session.project || "Unassigned project"}</span>
                      <span className="dot-sep" aria-hidden="true">
                        ·
                      </span>
                      <span>{machineLabel}</span>
                    </div>

                    {session.taskSummary && (
                      <p className="agent-summary">{session.taskSummary}</p>
                    )}

                    {(session.repository || session.branch) && (
                      <div className="agent-meta-pills">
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
                    )}
                  </div>
                </div>

                <div className="agent-row-right">
                  <div className="agent-badges">
                    {session.queuedCount > 0 && (
                      <span className="queued-badge mono">
                        <Inbox size={12} />
                        {session.queuedCount} queued
                      </span>
                    )}
                    <span className={`status-pill ${status.toneClass}`}>
                      <span className="status-dot" />
                      {status.label}
                    </span>
                  </div>
                  <div className="agent-row-meta">
                    <span className="muted-xs mono">
                      {formatRelativeTime(session.lastSeenAt)}
                    </span>
                    <ChevronRight size={15} className="row-chevron" />
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
