import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "agent-network",
		compatibilityDate: "2026-11-17",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.ts",
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: ["/v1/*", "/health", "/llms.txt", "/.well-known/*"],
		},
		observability: {
			enabled: true,
			traces: {
				enabled: true,
			},
		},
		env: {
			ENVIRONMENT: bindings.text("production"),
			DEFAULT_MESSAGE_TTL_SECONDS: bindings.text("86400"),
			PAIRING_CODE_TTL_SECONDS: bindings.text("600"),
			MESSAGE_RETENTION_SECONDS: bindings.text("604800"),
			NETWORK_HUB: bindings.durableObject({
				worker: "agent-network",
				exportName: "NetworkHub",
			}),
			AUTH_RATE_LIMITER: bindings.rateLimit({
				namespace: "1001",
				simple: { limit: 20, period: 60 },
			}),
			MESSAGE_RATE_LIMITER: bindings.rateLimit({
				namespace: "1002",
				simple: { limit: 120, period: 60 },
			}),
			CF_VERSION_METADATA: bindings.versionMetadata(),
			ATTACHMENTS: bindings.r2({ name: "agent-network-attachments" }),
			ANALYTICS: bindings.analyticsEngineDataset({ name: "agent_network_events" }),
		},
		exports: {
			NetworkHub: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
