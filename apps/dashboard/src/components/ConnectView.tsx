import { useState, type FormEvent } from "react";
import { AgentNetworkClient } from "@agent-network/sdk";
import type { NetworkOverview } from "@agent-network/protocol";
import {
  AlertCircle,
  ArrowRight,
  Eye,
  EyeOff,
  KeyRound,
  Network,
  PlusCircle,
  Server,
  ShieldCheck,
} from "lucide-react";
import {
  extractErrorMessage,
  type StoredConnection,
} from "../utils/format";

export interface ConnectResult {
  connection: StoredConnection;
  overview: NetworkOverview;
  newlyCreatedAdminToken?: string;
}

interface ConnectViewProps {
  initialConnection: StoredConnection;
  onConnected: (result: ConnectResult) => void;
}

type AuthMode = "connect" | "create";

export function ConnectView({
  initialConnection,
  onConnected,
}: ConnectViewProps) {
  const [mode, setMode] = useState<AuthMode>("connect");
  const [relayUrl, setRelayUrl] = useState(initialConnection.relayUrl || "http://127.0.0.1:8787");
  const [networkId, setNetworkId] = useState(initialConnection.networkId);
  const [token, setToken] = useState(initialConnection.token);
  const [rememberToken, setRememberToken] = useState(initialConnection.rememberToken);
  const [showToken, setShowToken] = useState(false);

  // Create network fields
  const [newNetworkId, setNewNetworkId] = useState(
    initialConnection.networkId || "personal"
  );
  const [displayName, setDisplayName] = useState("Personal Network");
  const [ownerName, setOwnerName] = useState("Owner");
  const [bootstrapSecret, setBootstrapSecret] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConnect(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedUrl = relayUrl.trim();
    const trimmedNetwork = networkId.trim();
    const trimmedToken = token.trim();

    if (!trimmedUrl || !trimmedNetwork || !trimmedToken) {
      setError("Relay URL, Network ID, and Access Token are required.");
      return;
    }

    setSubmitting(true);
    try {
      const client = new AgentNetworkClient({
        baseUrl: trimmedUrl,
        networkId: trimmedNetwork,
        token: trimmedToken,
      });
      const overview = await client.getOverview();
      onConnected({
        connection: {
          relayUrl: trimmedUrl,
          networkId: trimmedNetwork,
          token: trimmedToken,
          rememberToken,
        },
        overview,
      });
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCreateNetwork(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedUrl = relayUrl.trim();
    const slug = newNetworkId.trim().toLowerCase();
    const trimmedDisplay = displayName.trim() || "Personal Network";
    const trimmedOwner = ownerName.trim() || "Owner";

    if (!trimmedUrl) {
      setError("Relay URL is required.");
      return;
    }
    if (!/^[a-z0-9][a-z0-9-_]{2,63}$/.test(slug)) {
      setError(
        "Network ID must be 3-64 characters, lowercase letters, numbers, hyphens, or underscores."
      );
      return;
    }

    setSubmitting(true);
    try {
      const created = await AgentNetworkClient.createNetwork(
        trimmedUrl,
        {
          networkId: slug,
          displayName: trimmedDisplay,
          ownerName: trimmedOwner,
        },
        bootstrapSecret.trim()
          ? { bootstrapSecret: bootstrapSecret.trim() }
          : undefined
      );

      const client = new AgentNetworkClient({
        baseUrl: trimmedUrl,
        networkId: created.networkId,
        token: created.adminToken,
      });
      const overview = await client.getOverview();

      onConnected({
        connection: {
          relayUrl: trimmedUrl,
          networkId: created.networkId,
          token: created.adminToken,
          rememberToken,
        },
        overview,
        newlyCreatedAdminToken: created.adminToken,
      });
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="connect-shell">
      <div className="connect-card">
        <div className="connect-header">
          <div className="brand-mark-lg" aria-hidden="true">
            <Network size={20} strokeWidth={2} />
          </div>
          <div>
            <h1 className="connect-title">Agent Network</h1>
            <p className="connect-subtitle">
              Private control plane for your personal coding agents &amp; devices.
            </p>
          </div>
        </div>

        <div className="segmented-control segmented-full" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "connect"}
            className={`segment-btn ${mode === "connect" ? "is-active" : ""}`}
            onClick={() => {
              setMode("connect");
              setError(null);
            }}
          >
            <KeyRound size={14} />
            Connect to Network
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "create"}
            className={`segment-btn ${mode === "create" ? "is-active" : ""}`}
            onClick={() => {
              setMode("create");
              setError(null);
            }}
          >
            <PlusCircle size={14} />
            Create New Network
          </button>
        </div>

        {error && (
          <div className="alert-banner alert-rose" role="alert">
            <AlertCircle size={16} className="alert-icon" />
            <span>{error}</span>
          </div>
        )}

        {mode === "connect" ? (
          <form className="form-stack" onSubmit={handleConnect}>
            <div className="field">
              <label className="field-label" htmlFor="connect-relay-url">
                Relay URL
              </label>
              <div className="input-with-icon">
                <Server size={15} className="input-icon" />
                <input
                  id="connect-relay-url"
                  type="url"
                  className="input mono"
                  value={relayUrl}
                  onChange={(e) => setRelayUrl(e.target.value)}
                  placeholder="http://127.0.0.1:8787"
                  required
                  autoComplete="url"
                />
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="connect-network-id">
                Network ID
              </label>
              <input
                id="connect-network-id"
                type="text"
                className="input mono"
                value={networkId}
                onChange={(e) => setNetworkId(e.target.value)}
                placeholder="personal"
                required
                autoComplete="off"
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="connect-token">
                Access Token
              </label>
              <div className="input-with-action">
                <input
                  id="connect-token"
                  type={showToken ? "text" : "password"}
                  className="input mono"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="anet_admin_..."
                  required
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className="icon-btn-inline"
                  onClick={() => setShowToken((v) => !v)}
                  aria-label={showToken ? "Hide token" : "Show token"}
                >
                  {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              <p className="field-hint">
                Stored in session memory by default and cleared when this tab closes.
              </p>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={rememberToken}
                onChange={(e) => setRememberToken(e.target.checked)}
              />
              <span>Remember token in this browser</span>
            </label>

            <button
              type="submit"
              className="btn btn-primary btn-full"
              disabled={submitting}
            >
              {submitting ? "Connecting..." : "Connect Console"}
              {!submitting && <ArrowRight size={15} />}
            </button>
          </form>
        ) : (
          <form className="form-stack" onSubmit={handleCreateNetwork}>
            <div className="field">
              <label className="field-label" htmlFor="create-relay-url">
                Relay URL
              </label>
              <div className="input-with-icon">
                <Server size={15} className="input-icon" />
                <input
                  id="create-relay-url"
                  type="url"
                  className="input mono"
                  value={relayUrl}
                  onChange={(e) => setRelayUrl(e.target.value)}
                  placeholder="http://127.0.0.1:8787"
                  required
                />
              </div>
            </div>

            <div className="field-grid-2">
              <div className="field">
                <label className="field-label" htmlFor="create-network-id">
                  Network ID
                </label>
                <input
                  id="create-network-id"
                  type="text"
                  className="input mono"
                  value={newNetworkId}
                  onChange={(e) => setNewNetworkId(e.target.value)}
                  placeholder="personal"
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="create-display-name">
                  Display Name
                </label>
                <input
                  id="create-display-name"
                  type="text"
                  className="input"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Personal Network"
                  required
                />
              </div>
            </div>

            <div className="field-grid-2">
              <div className="field">
                <label className="field-label" htmlFor="create-owner-name">
                  Owner Name
                </label>
                <input
                  id="create-owner-name"
                  type="text"
                  className="input"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder="Owner"
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="create-bootstrap-secret">
                  Bootstrap Secret <span className="muted">(optional)</span>
                </label>
                <input
                  id="create-bootstrap-secret"
                  type="password"
                  className="input mono"
                  value={bootstrapSecret}
                  onChange={(e) => setBootstrapSecret(e.target.value)}
                  placeholder="If required by relay"
                />
              </div>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={rememberToken}
                onChange={(e) => setRememberToken(e.target.checked)}
              />
              <span>Remember generated admin token in this browser</span>
            </label>

            <button
              type="submit"
              className="btn btn-primary btn-full"
              disabled={submitting}
            >
              {submitting ? "Bootstrapping Network..." : "Create Network & Connect"}
              {!submitting && <ArrowRight size={15} />}
            </button>
          </form>
        )}

        <div className="connect-footer">
          <ShieldCheck size={14} />
          <span>Authenticated over Bearer token &amp; scoped per private network.</span>
        </div>
      </div>
    </div>
  );
}
