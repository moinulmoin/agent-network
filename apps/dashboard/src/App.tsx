import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ServerWsFrameSchema,
  type AgentSession,
  type Device,
  type MessageEnvelope,
  type NetworkOverview,
} from "@agent-network/protocol";
import { AgentNetworkClient } from "@agent-network/sdk";
import {
  Activity,
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Laptop,
  LogOut,
  Network,
  RefreshCw,
  Users,
  X,
} from "lucide-react";
import { ActivityView } from "./components/ActivityView";
import { AgentList } from "./components/AgentList";
import { ConnectView, type ConnectResult } from "./components/ConnectView";
import { DevicesView } from "./components/DevicesView";
import { SessionDrawer } from "./components/SessionDrawer";
import {
  clearStoredToken,
  copyToClipboard,
  extractErrorMessage,
  loadStoredConnection,
  saveStoredConnection,
  type StoredConnection,
} from "./utils/format";

type ActiveTab = "agents" | "activity" | "devices";
type WsStatus = "connecting" | "live" | "reconnecting" | "disconnected";

const MAX_RECENT_MESSAGES = 250;

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  const index = items.findIndex((x) => x.id === item.id);
  if (index === -1) {
    return [item, ...items];
  }
  const next = items.slice();
  next[index] = item;
  return next;
}

function upsertMessage(
  messages: MessageEnvelope[],
  message: MessageEnvelope
): MessageEnvelope[] {
  const next = upsertById(messages, message);
  next.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return next.slice(0, MAX_RECENT_MESSAGES);
}

export function App() {
  const [initialConnection] = useState<StoredConnection>(() =>
    loadStoredConnection()
  );
  const [connection, setConnection] = useState<StoredConnection | null>(null);
  const [bootstrapping, setBootstrapping] = useState<boolean>(() =>
    Boolean(
      initialConnection.relayUrl &&
        initialConnection.networkId &&
        initialConnection.token
    )
  );
  const [overview, setOverview] = useState<NetworkOverview | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>("agents");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [wsStatus, setWsStatus] = useState<WsStatus>("disconnected");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [newAdminTokenBanner, setNewAdminTokenBanner] = useState<string | null>(
    null
  );
  const [copiedBannerToken, setCopiedBannerToken] = useState(false);

  // Subtle ticker so relative timestamps stay current
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const client = useMemo(() => {
    if (!connection) return null;
    return new AgentNetworkClient({
      baseUrl: connection.relayUrl,
      networkId: connection.networkId,
      token: connection.token,
    });
  }, [connection]);

  // Attempt auto-reconnect if a token was persisted in sessionStorage/localStorage
  useEffect(() => {
    if (
      !initialConnection.relayUrl ||
      !initialConnection.networkId ||
      !initialConnection.token
    ) {
      setBootstrapping(false);
      return;
    }

    let cancelled = false;
    const autoClient = new AgentNetworkClient({
      baseUrl: initialConnection.relayUrl,
      networkId: initialConnection.networkId,
      token: initialConnection.token,
    });

    autoClient
      .getOverview()
      .then((data) => {
        if (!cancelled) {
          setConnection(initialConnection);
          setOverview(data);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setConnection(null);
          setOverview(null);
        }
      })
      .finally(() => {
        if (!cancelled) setBootstrapping(false);
      });

    return () => {
      cancelled = true;
    };
  }, [initialConnection]);

  const handleSessionUpdated = useCallback((session: AgentSession) => {
    setOverview((prev) =>
      prev ? { ...prev, sessions: upsertById(prev.sessions, session) } : prev
    );
  }, []);

  const handleDeviceUpdated = useCallback((device: Device) => {
    setOverview((prev) =>
      prev ? { ...prev, devices: upsertById(prev.devices, device) } : prev
    );
  }, []);

  const handleMessageUpserted = useCallback((message: MessageEnvelope) => {
    setOverview((prev) =>
      prev
        ? {
            ...prev,
            recentMessages: upsertMessage(prev.recentMessages, message),
          }
        : prev
    );
  }, []);

  const handleRefresh = useCallback(async () => {
    if (!client) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const next = await client.getOverview();
      setOverview(next);
    } catch (err) {
      setRefreshError(extractErrorMessage(err));
    } finally {
      setRefreshing(false);
    }
  }, [client]);

  // Real-time WebSocket connection with 25s "ping" heartbeat and automatic reconnect
  const reconnectAttemptRef = useRef(0);
  useEffect(() => {
    if (!client) {
      setWsStatus("disconnected");
      return;
    }

    let closedByCleanup = false;
    let ws: WebSocket | null = null;
    let heartbeatTimer: number | null = null;
    let reconnectTimer: number | null = null;

    function clearTimers() {
      if (heartbeatTimer !== null) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function connectSocket() {
      if (closedByCleanup || !client) return;
      setWsStatus(reconnectAttemptRef.current === 0 ? "connecting" : "reconnecting");

      const activeClient = client;
      activeClient
        .createWsTicket()
        .then(({ ticket }) => {
          if (closedByCleanup) return;
          try {
            ws = new WebSocket(activeClient.getWebSocketUrlWithTicket(ticket));
          } catch {
            scheduleReconnect();
            return;
          }
          attachSocketHandlers(activeClient);
        })
        .catch(() => {
          scheduleReconnect();
        });
    }

    function attachSocketHandlers(client: AgentNetworkClient) {
      if (!ws) return;

      ws.addEventListener("open", () => {
        if (closedByCleanup) {
          ws?.close();
          return;
        }
        const wasReconnecting = reconnectAttemptRef.current > 0;
        reconnectAttemptRef.current = 0;
        setWsStatus("live");

        // Re-sync overview after a reconnect so no missed frames are dropped
        if (wasReconnecting) {
          client
            .getOverview()
            .then((fresh) => {
              if (!closedByCleanup) setOverview(fresh);
            })
            .catch(() => {
              // ignore transient resync error
            });
        }

        clearTimers();
        heartbeatTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send("ping");
          }
        }, 25_000);
      });

      ws.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        if (event.data === "pong" || event.data === "ping") return;

        let raw: unknown;
        try {
          raw = JSON.parse(event.data);
        } catch {
          return;
        }

        const parsed = ServerWsFrameSchema.safeParse(raw);
        if (!parsed.success) return;
        const frame = parsed.data;

        switch (frame.type) {
          case "welcome":
            setWsStatus("live");
            break;
          case "session.updated":
            handleSessionUpdated(frame.session);
            break;
          case "device.updated":
            handleDeviceUpdated(frame.device);
            break;
          case "device.revoked":
            setOverview((prev) =>
              prev
                ? {
                    ...prev,
                    devices: prev.devices.map((d) =>
                      d.id === frame.deviceId
                        ? {
                            ...d,
                            status: "revoked",
                            revokedAt: d.revokedAt ?? new Date().toISOString(),
                          }
                        : d
                    ),
                  }
                : prev
            );
            break;
          case "message.status_update":
            handleMessageUpserted(frame.message);
            break;
          case "message.deliver":
            handleMessageUpserted(frame.message);
            break;
          case "error":
            setRefreshError(`${frame.code}: ${frame.message}`);
            break;
        }
      });

      ws.addEventListener("close", () => {
        clearTimers();
        if (!closedByCleanup) {
          scheduleReconnect();
        }
      });

      ws.addEventListener("error", () => {
        // close event will follow and trigger reconnect
      });
    }

    function scheduleReconnect() {
      if (closedByCleanup) return;
      setWsStatus("reconnecting");
      reconnectAttemptRef.current += 1;
      const delayMs = Math.min(15_000, 1000 * 2 ** (reconnectAttemptRef.current - 1));
      reconnectTimer = window.setTimeout(() => {
        connectSocket();
      }, delayMs);
    }

    connectSocket();

    return () => {
      closedByCleanup = true;
      clearTimers();
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore close errors
        }
      }
    };
  }, [client, handleDeviceUpdated, handleMessageUpserted, handleSessionUpdated]);

  function handleConnected(result: ConnectResult) {
    saveStoredConnection(result.connection);
    setConnection(result.connection);
    setOverview(result.overview);
    setActiveTab("agents");
    setSelectedSessionId(null);
    setRefreshError(null);
    setNewAdminTokenBanner(result.newlyCreatedAdminToken ?? null);
  }

  function handleDisconnect() {
    clearStoredToken();
    setConnection(null);
    setOverview(null);
    setSelectedSessionId(null);
    setWsStatus("disconnected");
    setRefreshError(null);
    setNewAdminTokenBanner(null);
  }

  const sessionsById = useMemo(() => {
    const map = new Map<string, AgentSession>();
    if (!overview) return map;
    for (const s of overview.sessions) {
      map.set(s.id, s);
    }
    return map;
  }, [overview]);

  const devicesById = useMemo(() => {
    const map = new Map<string, Device>();
    if (!overview) return map;
    for (const d of overview.devices) {
      map.set(d.id, d);
    }
    return map;
  }, [overview]);

  if (bootstrapping) {
    return (
      <div className="connect-shell">
        <div className="loading-card">
          <div className="brand-mark-lg">
            <Network size={20} />
          </div>
          <p className="muted-sm">Reconnecting to {initialConnection.networkId}...</p>
        </div>
      </div>
    );
  }

  if (!connection || !client || !overview) {
    return (
      <ConnectView
        initialConnection={loadStoredConnection()}
        onConnected={handleConnected}
      />
    );
  }

  const connectedDeviceCount = overview.devices.filter(
    (d) => d.status === "online"
  ).length;
  const pendingApprovalCount = overview.recentMessages.filter(
    (m) => m.deliveryState === "awaiting_approval"
  ).length;
  const selectedSession = selectedSessionId
    ? sessionsById.get(selectedSessionId) ?? null
    : null;

  return (
    <div className="app-shell">
      <header className="top-header">
        <div className="header-inner">
          <div className="header-left">
            <div className="brand-lockup">
              <div className="brand-mark" aria-hidden="true">
                <Network size={16} strokeWidth={2.2} />
              </div>
              <span className="brand-name">Agent Network</span>
            </div>

            <span className="header-divider" aria-hidden="true" />

            <div className="network-identity">
              <span className="network-display-name">{overview.displayName}</span>
              <span className="network-id-pill mono">{overview.networkId}</span>
            </div>
          </div>

          <div className="header-right">
            <div
              className={`ws-pill ws-${wsStatus}`}
              title={`WebSocket status: ${wsStatus}`}
            >
              <span className="ws-dot" />
              <span>
                {wsStatus === "live"
                  ? "Live"
                  : wsStatus === "reconnecting"
                  ? "Reconnecting"
                  : "Connecting"}
              </span>
            </div>

            <button
              type="button"
              className="device-count-badge"
              onClick={() => setActiveTab("devices")}
              title="View paired devices"
            >
              <Laptop size={13} />
              <span className="mono">{connectedDeviceCount} connected</span>
            </button>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleRefresh}
              disabled={refreshing}
              title="Refresh network overview"
            >
              <RefreshCw size={14} className={refreshing ? "spin" : ""} />
              <span className="hide-sm">Refresh</span>
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleDisconnect}
              title="Disconnect from network"
            >
              <LogOut size={14} />
              <span className="hide-sm">Disconnect</span>
            </button>
          </div>
        </div>
      </header>

      <main className="main-container">
        {newAdminTokenBanner && (
          <div className="token-callout">
            <div className="token-callout-left">
              <KeyRound size={16} className="token-callout-icon" />
              <div>
                <div className="token-callout-title">
                  Network created — save your admin token
                </div>
                <p className="token-callout-desc">
                  This admin token is shown once during bootstrap. Store it safely for
                  CLI, remote MCP, or future console sign-ins.
                </p>
                <div className="token-callout-code mono">{newAdminTokenBanner}</div>
              </div>
            </div>
            <div className="token-callout-actions">
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={async () => {
                  const ok = await copyToClipboard(newAdminTokenBanner);
                  if (ok) {
                    setCopiedBannerToken(true);
                    window.setTimeout(() => setCopiedBannerToken(false), 1800);
                  }
                }}
              >
                {copiedBannerToken ? <Check size={13} /> : <Copy size={13} />}
                {copiedBannerToken ? "Copied" : "Copy Token"}
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setNewAdminTokenBanner(null)}
                aria-label="Dismiss token notice"
              >
                <X size={15} />
              </button>
            </div>
          </div>
        )}

        {refreshError && (
          <div className="alert-banner alert-rose" role="alert">
            <AlertCircle size={15} />
            <span>{refreshError}</span>
            <button
              type="button"
              className="icon-btn-inline ml-auto"
              onClick={() => setRefreshError(null)}
              aria-label="Dismiss error"
            >
              <X size={14} />
            </button>
          </div>
        )}

        <div className="nav-bar">
          <div className="segmented-control" role="tablist" aria-label="Console sections">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "agents"}
              className={`segment-btn ${activeTab === "agents" ? "is-active" : ""}`}
              onClick={() => setActiveTab("agents")}
            >
              <Users size={14} />
              <span>Agents</span>
              <span className="tab-badge mono">{overview.sessions.length}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "activity"}
              className={`segment-btn ${activeTab === "activity" ? "is-active" : ""}`}
              onClick={() => setActiveTab("activity")}
            >
              <Activity size={14} />
              <span>Activity &amp; Approvals</span>
              {pendingApprovalCount > 0 ? (
                <span className="tab-badge tab-badge-amber mono">
                  {pendingApprovalCount}
                </span>
              ) : (
                <span className="tab-badge mono">
                  {overview.recentMessages.length}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "devices"}
              className={`segment-btn ${activeTab === "devices" ? "is-active" : ""}`}
              onClick={() => setActiveTab("devices")}
            >
              <Laptop size={14} />
              <span>Devices &amp; Pairing</span>
              <span className="tab-badge mono">{overview.devices.length}</span>
            </button>
          </div>

          <div className="nav-summary muted-xs mono">
            {overview.sessions.filter((s) => s.availability === "working").length}{" "}
            working ·{" "}
            {overview.sessions.filter((s) => s.availability === "available").length}{" "}
            available
          </div>
        </div>

        {activeTab === "agents" && (
          <AgentList
            sessions={overview.sessions}
            devices={overview.devices}
            selectedSessionId={selectedSessionId}
            onSelectSession={(id) => setSelectedSessionId(id)}
            onGoToDevices={() => setActiveTab("devices")}
          />
        )}

        {activeTab === "activity" && (
          <ActivityView
            client={client}
            messages={overview.recentMessages}
            sessionsById={sessionsById}
            onMessageUpserted={handleMessageUpserted}
            onSelectSession={(id) => {
              setSelectedSessionId(id);
            }}
          />
        )}

        {activeTab === "devices" && (
          <DevicesView
            client={client}
            devices={overview.devices}
            sessions={overview.sessions}
            onDeviceUpdated={handleDeviceUpdated}
          />
        )}
      </main>

      {selectedSession && (
        <SessionDrawer
          client={client}
          session={selectedSession}
          device={devicesById.get(selectedSession.deviceId) ?? null}
          recentMessages={overview.recentMessages}
          sessionsById={sessionsById}
          onClose={() => setSelectedSessionId(null)}
          onSessionUpdated={handleSessionUpdated}
          onMessageUpserted={handleMessageUpserted}
        />
      )}
    </div>
  );
}
