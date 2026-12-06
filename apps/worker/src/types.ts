import type { NetworkHub } from "./network-hub";

export interface WorkerEnv {
  NETWORK_HUB: DurableObjectNamespace<NetworkHub>;
  ENVIRONMENT: string;
  DEFAULT_MESSAGE_TTL_SECONDS: string;
  PAIRING_CODE_TTL_SECONDS: string;
  MESSAGE_RETENTION_SECONDS?: string;
  BOOTSTRAP_SECRET?: string;
}

export interface AuthContext {
  networkId: string;
  role: "admin" | "device";
  deviceId: string | null;
}

export interface WsAttachment {
  networkId: string;
  role: "admin" | "device";
  deviceId: string | null;
  connectedAt: string;
}
