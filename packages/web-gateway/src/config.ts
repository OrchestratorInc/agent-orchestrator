import { AoError } from "../../shared/telemetry/ao-error";

export type GatewayEnv = {
	AO_CLOUD_ENV?: string;
	AO_CLOUD_CONTROL_PLANE_URL?: string;
	AO_WORKOS_API_URL?: string;
	AO_WORKOS_CLIENT_ID?: string;
	AO_WEB_ALLOW_INSECURE_HOSTS?: string;
};

export type GatewayConfig = {
	environment: "staging" | "production" | "custom";
	controlPlaneUrl: string;
	workosApiUrl: string;
	workosClientId: string;
	allowInsecureHosts: boolean;
};

const ENVIRONMENTS = {
	staging: {
		controlPlaneUrl: "https://staging-api.aoagents.dev",
		workosClientId: "client_01KZ3VRKC374HS91XGRDPT3671",
	},
	production: {
		controlPlaneUrl: "https://api.aoagents.dev",
		workosClientId: "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X",
	},
} as const;

const WORKOS_API_URL = "https://api.workos.com";

/** The loopback address WorkOS already sends the desktop's development builds back to, so a local gateway needs no setup. */
export const LOCAL_APP = "http://127.0.0.1:3000";
const LOCAL_CALLBACK_PATH = "/callback";
export const CALLBACK_PATHS = new Set(["/auth/callback", LOCAL_CALLBACK_PATH]);

/** Whether this address is a local gateway signing in to a real account, which works only at LOCAL_APP. */
export function signsInLocally(config: GatewayConfig, url: URL): boolean {
	return config.environment !== "custom" && isLoopbackHostname(url.hostname);
}

export function callbackUrl(config: GatewayConfig, url: URL): string {
	return signsInLocally(config, url) ? `${LOCAL_APP}${LOCAL_CALLBACK_PATH}` : `${url.origin}/auth/callback`;
}

export function isLoopbackHostname(hostname: string): boolean {
	return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
}

function serviceUrl(name: string, value: string): string {
	const url = new URL(value);
	const secure = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
	if (!secure || url.username || url.password || url.search || url.hash) throw new AoError("WEB_GATEWAY_MISCONFIGURED", `${name} must be an https URL`);
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** An unset or misspelled AO_CLOUD_ENV throws: a guess could send people to the wrong Cloud. */
export function readConfig(env: GatewayEnv): GatewayConfig {
	const allowInsecureHosts = env.AO_WEB_ALLOW_INSECURE_HOSTS === "1";
	if (env.AO_CLOUD_ENV === "custom") {
		if (!env.AO_CLOUD_CONTROL_PLANE_URL || !env.AO_WORKOS_CLIENT_ID) {
			throw new AoError("WEB_GATEWAY_MISCONFIGURED", "AO_CLOUD_ENV=custom needs AO_CLOUD_CONTROL_PLANE_URL and AO_WORKOS_CLIENT_ID");
		}
		return {
			environment: "custom",
			controlPlaneUrl: serviceUrl("AO_CLOUD_CONTROL_PLANE_URL", env.AO_CLOUD_CONTROL_PLANE_URL),
			workosApiUrl: serviceUrl("AO_WORKOS_API_URL", env.AO_WORKOS_API_URL ?? WORKOS_API_URL),
			workosClientId: env.AO_WORKOS_CLIENT_ID,
			allowInsecureHosts,
		};
	}
	if (env.AO_CLOUD_ENV !== "staging" && env.AO_CLOUD_ENV !== "production") {
		throw new AoError("WEB_GATEWAY_MISCONFIGURED", "AO_CLOUD_ENV must be staging, production or custom");
	}
	return {
		environment: env.AO_CLOUD_ENV,
		...ENVIRONMENTS[env.AO_CLOUD_ENV],
		workosApiUrl: WORKOS_API_URL,
		allowInsecureHosts: false,
	};
}
