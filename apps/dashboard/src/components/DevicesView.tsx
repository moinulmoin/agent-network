import { useEffect, useMemo, useState, type FormEvent } from "react";
import type {
  AgentSession,
  CreatePairingCodeOutput,
  Device,
} from "@agent-network/protocol";
import type { AgentNetworkClient } from "@agent-network/sdk";
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  Key,
  Laptop,
  Link2,
  Loader2,
  Plus,
  ShieldOff,
  Terminal,
} from "lucide-react";
import {
  DEVICE_STATUS_META,
  copyToClipboard,
  extractErrorMessage,
  formatCountdown,
  formatRelativeTime,
} from "../utils/format";

interface DevicesViewProps {
  client: AgentNetworkClient;
  devices: Device[];
  sessions: AgentSession[];
  onDeviceUpdated: (device: Device) => void;
}

export function DevicesView({
  client,
  devices,
  sessions,
  onDeviceUpdated,
}: DevicesViewProps) {
  const [deviceNameHint, setDeviceNameHint] = useState("");
  const [ttlSeconds, setTtlSeconds] = useState(600);
  const [pairing, setPairing] = useState<CreatePairingCodeOutput | null>(null);
  const [creatingCode, setCreatingCode] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Tick every second while an active pairing code is displayed
  useEffect(() => {
    if (!pairing) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [pairing]);

  const sessionCountByDevice = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of sessions) {
      counts.set(s.deviceId, (counts.get(s.deviceId) ?? 0) + 1);
    }
    return counts;
  }, [sessions]);

  const sortedDevices = useMemo(() => {
    const order = { online: 0, offline: 1, revoked: 2 };
    return [...devices].sort((a, b) => {
      const diff = order[a.status] - order[b.status];
      if (diff !== 0) return diff;
      return Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
    });
  }, [devices]);

  async function handleCopy(text: string, key: string) {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1700);
    }
  }

  async function handleCreatePairingCode(e: FormEvent) {
    e.preventDefault();
    setCreatingCode(true);
    setPairingError(null);
    try {
      const result = await client.createPairingCode({
        deviceNameHint: deviceNameHint.trim() || undefined,
        ttlSeconds,
      });
      setPairing(result);
    } catch (err) {
      setPairingError(extractErrorMessage(err));
    } finally {
      setCreatingCode(false);
    }
  }

  async function handleRevokeDevice(deviceId: string) {
    setRevokingId(deviceId);
    setRevokeError(null);
    try {
      const updated = await client.revokeDevice(deviceId);
      onDeviceUpdated(updated);
      setConfirmRevokeId(null);
    } catch (err) {
      setRevokeError(extractErrorMessage(err));
    } finally {
      setRevokingId(null);
    }
  }

  const pairCommand = pairing
    ? `agent-net pair --url ${client.baseUrl} --network ${client.networkId} --code ${pairing.code}`
    : "";

  const countdown = pairing ? formatCountdown(pairing.expiresAt, nowMs) : null;
  const isExpired = countdown === "Expired";

  const fullMcpUrl = client.getRemoteMcpUrl(false);
  const readonlyMcpUrl = client.getRemoteMcpUrl(true);

  return (
    <section className="devices-layout">
      {/* Left column: Paired Devices */}
      <div className="panel-stack">
        <div className="section-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Paired Devices</h2>
              <p className="card-subtitle">
                Machines authenticated to run local agent daemons in this network.
              </p>
            </div>
            <span className="count-chip mono">
              {devices.filter((d) => d.status === "online").length}/{devices.length}{" "}
              online
            </span>
          </div>

          {revokeError && (
            <div className="alert-banner alert-rose alert-compact">
              <AlertCircle size={14} />
              <span>{revokeError}</span>
            </div>
          )}

          {sortedDevices.length === 0 ? (
            <div className="empty-inline">
              <Laptop size={18} className="muted-icon" />
              <p>
                No devices paired yet. Generate a one-time pairing code on the right to
                connect your first machine.
              </p>
            </div>
          ) : (
            <div className="device-list">
              {sortedDevices.map((device) => {
                const statusMeta = DEVICE_STATUS_META[device.status];
                const agentCount = sessionCountByDevice.get(device.id) ?? 0;
                const isConfirming = confirmRevokeId === device.id;
                const isRevoking = revokingId === device.id;

                return (
                  <div
                    key={device.id}
                    className={`device-row ${
                      device.status === "revoked" ? "is-revoked" : ""
                    }`}
                  >
                    <div className="device-row-main">
                      <div className="device-title-line">
                        <Laptop size={15} className="device-icon" />
                        <span className="device-name">{device.name}</span>
                        <span className={`status-pill ${statusMeta.toneClass}`}>
                          <span className="status-dot" />
                          {statusMeta.label}
                        </span>
                      </div>

                      <div className="device-meta-line mono">
                        <span>{device.platform}</span>
                        {device.hostname && (
                          <>
                            <span className="dot-sep">·</span>
                            <span>{device.hostname}</span>
                          </>
                        )}
                        <span className="dot-sep">·</span>
                        <span>daemon v{device.daemonVersion}</span>
                        <span className="dot-sep">·</span>
                        <span>
                          {agentCount} {agentCount === 1 ? "session" : "sessions"}
                        </span>
                      </div>

                      <div className="device-timestamps">
                        <span>Last seen {formatRelativeTime(device.lastSeenAt)}</span>
                        <span className="dot-sep">·</span>
                        <span className="mono">{device.id}</span>
                      </div>
                    </div>

                    <div className="device-row-actions">
                      {device.status === "revoked" ? (
                        <span className="muted-xs">
                          Revoked{" "}
                          {device.revokedAt
                            ? formatRelativeTime(device.revokedAt)
                            : ""}
                        </span>
                      ) : isConfirming ? (
                        <div className="confirm-revoke-box">
                          <span className="confirm-text">Revoke access?</span>
                          <button
                            type="button"
                            className="btn btn-rose btn-xs"
                            disabled={isRevoking}
                            onClick={() => handleRevokeDevice(device.id)}
                          >
                            {isRevoking ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              "Confirm"
                            )}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={isRevoking}
                            onClick={() => setConfirmRevokeId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-rose-ghost btn-sm"
                          onClick={() => setConfirmRevokeId(device.id)}
                        >
                          <ShieldOff size={14} />
                          Revoke Device
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Remote MCP Endpoint Card */}
        <div className="section-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Remote MCP Endpoints</h2>
              <p className="card-subtitle">
                Connect remote AI clients and assistants directly to this network via
                Streamable HTTP MCP.
              </p>
            </div>
            <Link2 size={16} className="muted-icon" />
          </div>

          <div className="mcp-list">
            <div className="mcp-item">
              <div className="mcp-item-head">
                <span className="mcp-label">Full MCP Endpoint</span>
                <span className="micro-tag micro-slate">Read &amp; Write</span>
              </div>
              <p className="mcp-desc">
                Exposes all 8 protocol operations including messaging, task requests,
                and replies.
              </p>
              <div className="copy-code-bar">
                <code className="mono">{fullMcpUrl}</code>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => handleCopy(fullMcpUrl, "mcp-full")}
                >
                  {copiedKey === "mcp-full" ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === "mcp-full" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            <div className="mcp-item">
              <div className="mcp-item-head">
                <span className="mcp-label">Read-Only MCP Endpoint</span>
                <span className="micro-tag micro-emerald">
                  ChatGPT Pro Read-Only Compatible
                </span>
              </div>
              <p className="mcp-desc">
                Restricts tools to discovery &amp; status inspection (
                <code className="mono">?mode=readonly</code>) for ChatGPT Pro read-only
                connectors and auditing clients.
              </p>
              <div className="copy-code-bar">
                <code className="mono">{readonlyMcpUrl}</code>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => handleCopy(readonlyMcpUrl, "mcp-ro")}
                >
                  {copiedKey === "mcp-ro" ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === "mcp-ro" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            <div className="mcp-auth-note">
              <Key size={13} />
              <span>
                Authenticate MCP requests with header{" "}
                <code className="mono">Authorization: Bearer &lt;token&gt;</code>
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Right column: Pair New Machine */}
      <div className="panel-stack">
        <div className="section-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Pair New Machine</h2>
              <p className="card-subtitle">
                Issue a short-lived one-time code to link a new laptop, desktop, or
                remote workstation.
              </p>
            </div>
            <Terminal size={16} className="muted-icon" />
          </div>

          {pairingError && (
            <div className="alert-banner alert-rose alert-compact">
              <AlertCircle size={14} />
              <span>{pairingError}</span>
            </div>
          )}

          <form className="form-stack" onSubmit={handleCreatePairingCode}>
            <div className="field">
              <label className="field-label" htmlFor="pair-device-hint">
                Device Name Hint <span className="muted">(optional)</span>
              </label>
              <input
                id="pair-device-hint"
                type="text"
                className="input"
                value={deviceNameHint}
                onChange={(e) => setDeviceNameHint(e.target.value)}
                placeholder="e.g. MacBook Pro · Studio"
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="pair-ttl">
                Code Expiration
              </label>
              <select
                id="pair-ttl"
                className="select select-plain"
                value={ttlSeconds}
                onChange={(e) => setTtlSeconds(Number(e.target.value))}
              >
                <option value={300}>5 minutes</option>
                <option value={600}>10 minutes (recommended)</option>
                <option value={1800}>30 minutes</option>
                <option value={3600}>1 hour</option>
              </select>
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-full"
              disabled={creatingCode}
            >
              {creatingCode ? (
                <Loader2 size={14} className="spin" />
              ) : (
                <Plus size={15} />
              )}
              {creatingCode ? "Generating Code..." : "Generate Pairing Code"}
            </button>
          </form>

          {pairing && (
            <div className="pairing-result">
              <div className="pairing-code-box">
                <div className="pairing-code-top">
                  <span className="section-eyebrow">One-Time Pairing Code</span>
                  <span
                    className={`countdown-badge mono ${
                      isExpired ? "is-expired" : ""
                    }`}
                  >
                    <Clock size={12} />
                    {isExpired ? "Expired" : `${countdown} remaining`}
                  </span>
                </div>

                <div className="pairing-code-value-row">
                  <code className="pairing-code-text mono">{pairing.code}</code>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => handleCopy(pairing.code, "pair-code")}
                  >
                    {copiedKey === "pair-code" ? (
                      <Check size={13} />
                    ) : (
                      <Copy size={13} />
                    )}
                    {copiedKey === "pair-code" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>

              <div className="pairing-cli-box">
                <div className="pairing-cli-top">
                  <span className="section-eyebrow">Run on target machine</span>
                  <button
                    type="button"
                    className="btn-link btn-link-xs"
                    onClick={() => handleCopy(pairCommand, "pair-cmd")}
                  >
                    {copiedKey === "pair-cmd" ? <Check size={12} /> : <Copy size={12} />}
                    {copiedKey === "pair-cmd" ? "Copied command" : "Copy command"}
                  </button>
                </div>
                <pre className="cli-block mono">
                  <code>{pairCommand}</code>
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
