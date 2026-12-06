import {
  AuthorizationError,
  OAuthAuthorizationServer,
} from "@cloudflare/workers-oauth-provider";
import { html } from "hono/html";
import { HubHttpError, type NetworkHub } from "./network-hub";
import { handleRemoteMcpRequest } from "./mcp-handler";
import type { WorkerEnv } from "./types";

export interface OAuthMcpProps {
  networkId: string;
  deviceId: string;
  sessionId: string;
  readOnly: boolean;
}

export const OAUTH_SCOPES = ["mcp:read", "mcp:write"] as const;

const serverCache = new Map<string, OAuthAuthorizationServer<WorkerEnv>>();

export function getOAuthServer(origin: string): OAuthAuthorizationServer<WorkerEnv> {
  let server = serverCache.get(origin);
  if (!server) {
    server = new OAuthAuthorizationServer<WorkerEnv>({
      issuer: origin,
      resources: [`${origin}/mcp`],
      scopesSupported: [...OAUTH_SCOPES],
      clientIdMetadataDocumentEnabled: true,
      clientRegistrationEndpoint: "/oauth/register",
    });
    serverCache.set(origin, server);
  }
  return server;
}

export function handleProtectedResourceMetadata(request: Request): Response {
  const origin = new URL(request.url).origin;
  return new Response(
    JSON.stringify({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: [...OAUTH_SCOPES],
      bearer_methods_supported: ["header"],
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=300",
      },
    }
  );
}

interface ConsentDetails {
  clientName: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
  scope: string[];
}

function renderConsentPage(options: {
  handle: string;
  details: ConsentDetails;
  error?: string;
}): string {
  const { handle, details, error } = options;
  const defaultSession = (details.clientName || "cloud-agent")
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .slice(0, 60) || "cloud-agent";
  const writeRequested = details.scope.includes("mcp:write");
  return (
    "<!doctype html>" +
    (html`
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>Connect to Agent Network</title>
          <style>
            :root { color-scheme: dark; }
            body { margin: 0; font-family: -apple-system, system-ui, sans-serif; background: #0b0e14; color: #e6e9ef; display: flex; justify-content: center; padding: 2rem 1rem; }
            .card { background: #151a23; border: 1px solid #262d3a; border-radius: 12px; max-width: 460px; width: 100%; padding: 1.75rem; }
            h1 { font-size: 1.25rem; margin: 0 0 0.25rem; }
            .sub { color: #9aa4b5; font-size: 0.875rem; margin-bottom: 1.25rem; }
            .warn { background: #2a2113; border: 1px solid #6b5518; color: #f0c869; border-radius: 8px; padding: 0.625rem 0.75rem; font-size: 0.8rem; margin-bottom: 1rem; }
            .error { background: #33171a; border: 1px solid #7a2e33; color: #f0929a; border-radius: 8px; padding: 0.625rem 0.75rem; font-size: 0.8rem; margin-bottom: 1rem; }
            label { display: block; font-size: 0.8rem; color: #9aa4b5; margin: 0.875rem 0 0.25rem; }
            input[type="text"], input[type="password"] { width: 100%; box-sizing: border-box; background: #0b0e14; border: 1px solid #333c4d; color: #e6e9ef; border-radius: 8px; padding: 0.55rem 0.7rem; font-size: 0.9rem; }
            .scopes { margin-top: 0.875rem; }
            .scope-row { display: flex; align-items: center; gap: 0.5rem; font-size: 0.875rem; padding: 0.25rem 0; }
            .scope-row small { color: #9aa4b5; }
            .buttons { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
            button { flex: 1; border-radius: 8px; border: none; padding: 0.65rem 1rem; font-size: 0.9rem; font-weight: 600; cursor: pointer; }
            .approve { background: #4f7cff; color: #fff; }
            .approve:hover { background: #6389ff; }
            .deny { background: transparent; color: #9aa4b5; border: 1px solid #333c4d; }
            .deny:hover { color: #e6e9ef; }
            .host { color: #7ea2ff; font-weight: 600; }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>Connect ${details.clientName}</h1>
            <div class="sub">
              Tokens will be sent to <span class="host">${details.redirectHost}</span>
            </div>
            ${details.redirectIsLoopback
              ? html`<div class="warn">This redirect goes to a local app on your device — any local process could be listening, whatever name the client claims.</div>`
              : null}
            ${error ? html`<div class="error">${error}</div>` : null}
            <form method="post">
              <input type="hidden" name="handle" value="${handle}" />
              <label for="networkId">Network ID</label>
              <input type="text" id="networkId" name="networkId" value="personal" required />
              <label for="credential">Pairing code or admin token</label>
              <input type="password" id="credential" name="credential" placeholder="ANET-XXXX-XXXX or anet_adm_..." required />
              <label for="sessionName">Session name</label>
              <input type="text" id="sessionName" name="sessionName" value="${defaultSession}" required />
              <div class="scopes">
                <label class="scope-row" style="margin:0">
                  <input type="checkbox" name="scope" value="mcp:read" checked disabled />
                  <span>mcp:read <small>— list agents, read messages (always included)</small></span>
                </label>
                <label class="scope-row">
                  <input type="checkbox" name="scope" value="mcp:write" ${writeRequested ? "checked" : ""} />
                  <span>mcp:write <small>— send messages &amp; tasks to your agents</small></span>
                </label>
              </div>
              <div class="buttons">
                <button type="submit" name="decision" value="deny" class="deny" formnovalidate>Deny</button>
                <button type="submit" name="decision" value="approve" class="approve">Approve &amp; Connect</button>
              </div>
            </form>
          </div>
        </body>
      </html>
    ` as unknown as string)
  );
}

export async function handleAuthorizeRequest(
  request: Request,
  env: WorkerEnv,
  rateLimitCheck: () => Promise<Response | null>
): Promise<Response> {
  if (!env.OAUTH_KV) {
    return Response.json(
      { error: "OAUTH_NOT_CONFIGURED", message: "OAuth KV is not configured on this relay" },
      { status: 501 }
    );
  }
  const origin = new URL(request.url).origin;
  const oauth = getOAuthServer(origin).getOAuthApi(env);

  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      const page = renderConsentPage({ handle: consent.handle, details });
      const headers = new Headers(consent.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      return new Response(page, { status: 200, headers });
    }

    // POST — consent form submission
    const limited = await rateLimitCheck();
    if (limited) return limited;

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    const decision = String(form.get("decision") ?? "");
    const networkId = String(form.get("networkId") ?? "").trim();
    const credential = String(form.get("credential") ?? "").trim();
    const sessionName = String(form.get("sessionName") ?? "").trim();
    const scopes = form.getAll("scope").map(String);

    if (decision !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const selectedScopes = scopes.filter((s): s is (typeof OAUTH_SCOPES)[number] =>
      (OAUTH_SCOPES as readonly string[]).includes(s)
    );
    if (!selectedScopes.includes("mcp:read")) {
      selectedScopes.unshift("mcp:read");
    }

    // Verify the binding cookie + single-use handle BEFORE touching any DO state
    const approved = await oauth.approveConsent(request, handle, { scope: selectedScopes });
    const details = await oauth.describeConsent(approved.request);

    const reRenderWithError = async (message: string): Promise<Response> => {
      const retry = await oauth.beginConsent(approved.request);
      const retryDetails = await oauth.describeConsent(approved.request);
      const page = renderConsentPage({ handle: retry.handle, details: retryDetails, error: message });
      const headers = new Headers(retry.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      return new Response(page, { status: 400, headers });
    };

    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(networkId)) {
      return reRenderWithError("Invalid network ID — lowercase letters, numbers, dashes and underscores only.");
    }
    if (!credential) {
      return reRenderWithError("A pairing code or admin token is required.");
    }
    if (sessionName.length < 1 || sessionName.length > 80) {
      return reRenderWithError("Session name must be between 1 and 80 characters.");
    }

    const hub = env.NETWORK_HUB.getByName(networkId) as DurableObjectStub<NetworkHub>;

    let deviceId: string;
    try {
      if (credential.startsWith("anet_adm_")) {
        const auth = await hub.authenticateToken(credential);
        if (!auth || auth.role !== "admin") {
          return reRenderWithError("Invalid admin token for this network.");
        }
        const { code } = await hub.createPairingCode({ deviceNameHint: sessionName, ttlSeconds: 60 });
        const paired = await hub.completePairing({
          code,
          deviceName: sessionName,
          platform: "cloud-oauth",
          daemonVersion: "oauth-mcp",
        });
        deviceId = paired.device.id;
      } else {
        try {
          const paired = await hub.completePairing({
            code: credential,
            deviceName: sessionName,
            platform: "cloud-oauth",
            daemonVersion: "oauth-mcp",
          });
          deviceId = paired.device.id;
        } catch (err) {
          if (err instanceof HubHttpError || (err instanceof Error && err.message.startsWith("HubHttpError:"))) {
            const match = err.message.match(/^(?:HubHttpError:\d+:[A-Z_]+:)?(.+)$/);
            return reRenderWithError(match?.[1] ?? "Pairing failed");
          }
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof HubHttpError) {
        return reRenderWithError(err.userMessage);
      }
      throw err;
    }

    const slug =
      sessionName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 32) || "agent";
    const sessionId = `oauth:${slug}:${deviceId.slice(-6)}`;
    await hub.upsertSessions(deviceId, [
      {
        id: sessionId,
        runtime: "mcp-generic",
        name: sessionName,
        availability: "available",
        capabilities: ["inbox_polling", "live_delivery"],
        tags: ["cloud", "oauth"],
      },
    ]);

    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: `${networkId}/${deviceId}`,
      metadata: { networkId, deviceId, sessionId, clientName: details.clientName },
      scope: approved.request.scope,
      props: {
        networkId,
        deviceId,
        sessionId,
        readOnly: !approved.request.scope.includes("mcp:write"),
      } satisfies OAuthMcpProps,
    });

    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (err) {
    if (err instanceof AuthorizationError) {
      if (err.redirectTo) {
        return new Response(null, { status: 302, headers: { Location: err.redirectTo } });
      }
      return new Response(`Authorization error: ${err.description || err.code}`, {
        status: 400,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    throw err;
  }
}

export async function handleOAuthMcpRequest(
  request: Request,
  env: WorkerEnv,
  recordMetricFn: (event: string, networkId: string, detail: string) => void
): Promise<Response> {
  const origin = new URL(request.url).origin;
  const resourceMetadata = `${origin}/.well-known/oauth-protected-resource`;
  if (!env.OAUTH_KV) {
    return Response.json(
      { error: "OAUTH_NOT_CONFIGURED", message: "OAuth KV is not configured on this relay" },
      { status: 501 }
    );
  }

  const authHeader = request.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return Response.json(
      { error: "UNAUTHORIZED", message: "OAuth Bearer token required" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}", scope="mcp:read"`,
        },
      }
    );
  }

  const oauth = getOAuthServer(origin);
  const validated = await oauth.validateToken<OAuthMcpProps>(`${origin}/mcp`, token, env);
  if (!validated || !validated.props) {
    return Response.json(
      { error: "UNAUTHORIZED", message: "Invalid or expired OAuth token" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadata}"`,
        },
      }
    );
  }

  if (!validated.scope.includes("mcp:read")) {
    return Response.json(
      { error: "INSUFFICIENT_SCOPE", message: "The mcp:read scope is required" },
      {
        status: 403,
        headers: {
          "WWW-Authenticate": `Bearer error="insufficient_scope", scope="mcp:read"`,
        },
      }
    );
  }

  const props = validated.props;
  const hub = env.NETWORK_HUB.getByName(props.networkId) as DurableObjectStub<NetworkHub>;
  const active = await hub.isDeviceActive(props.deviceId);
  if (!active) {
    return Response.json(
      { error: "DEVICE_REVOKED", message: "Device has been revoked" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadata}"`,
        },
      }
    );
  }

  const readOnly = Boolean(props.readOnly) || !validated.scope.includes("mcp:write");
  recordMetricFn("mcp.oauth_call", props.networkId, readOnly ? "readonly" : "full");

  return handleRemoteMcpRequest(
    request,
    hub,
    { networkId: props.networkId, role: "device", deviceId: props.deviceId },
    { readOnly, boundSessionId: props.sessionId }
  );
}
