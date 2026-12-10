import { createHash } from "node:crypto";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { CloudConnectors } from "../../../packages/cloud-client/src/types";
import type { ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { parseCloudBaseUrl } from "./cloud-cp-proxy";

export const CLOUD_CONNECTORS_STATUS_CHANNEL = "cloudConnectors:status";
export const CLOUD_CONNECTORS_SYNC_CHANNEL = "cloudConnectors:sync";
export const CLOUD_CONNECTORS_STOP_CHANNEL = "cloudConnectors:stop";

export const CLOUD_CONNECTORS_RESYNC_MS = 10 * 60 * 1_000;

export type { CloudConnectors };

export type CloudConnectorsDeps = {
	daemonUrl: () => string | null;
	controlPlaneUrl: ControlPlaneUrlResolver;
	getToken: () => Promise<string | null>;
	trustedSender: (sender: unknown) => boolean;
	fetch?: typeof fetch;
};

function isCloudConnectors(value: unknown): value is CloudConnectors {
	const body = value as Partial<CloudConnectors> | null;
	return typeof body === "object" && body !== null && typeof body.saved === "boolean" && Array.isArray(body.connectors);
}

export function createCloudConnectors(deps: CloudConnectorsDeps) {
	const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
	let sent: string | undefined;
	let saved = false;
	let known = false;

	const call = async (method: string, body?: string): Promise<CloudConnectors> => {
		const configured = await deps.controlPlaneUrl();
		if (!configured) throw new AoError("CLOUD_NOT_CONFIGURED", "No Orchestrator Cloud control plane is configured.");
		const token = await deps.getToken().catch(() => null);
		if (!token) throw new AoError("CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud, then try again.");
		const base = parseCloudBaseUrl(configured).href.replace(/\/+$/, "");
		const response = await fetchImpl(`${base}/api/cloud/v1/me/connectors`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
			...(body ? { body } : {}),
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
		});
		const answer = (await response.json().catch(() => null)) as unknown;
		if (response.status === 404 || response.status === 405) throw new AoError("CLOUD_CONNECTORS_UNSUPPORTED", "Orchestrator Cloud does not take connectors yet.");
		if (!response.ok) {
			const message = (answer as { message?: unknown } | null)?.message;
			throw new AoError("CLOUD_CONNECTORS_REFUSED", typeof message === "string" && message ? message : `Orchestrator Cloud answered ${response.status}.`);
		}
		if (!isCloudConnectors(answer)) throw new AoError("CLOUD_CONNECTORS_UNCONFIRMED", "Orchestrator Cloud did not confirm the connectors. Try again.");
		saved = answer.saved;
		known = true;
		return answer;
	};

	const exported = async (): Promise<string> => {
		const daemon = deps.daemonUrl();
		if (!daemon) throw new AoError("DAEMON_NOT_READY", "AO is still starting. Try again in a moment.");
		const response = await fetchImpl(`${daemon}/api/v1/desktop/connectors/cloud`, { signal: AbortSignal.timeout(60_000) });
		const body = (await response.json().catch(() => null)) as { connectors?: unknown; message?: unknown } | null;
		if (!response.ok || !Array.isArray(body?.connectors)) {
			throw new AoError("CONNECTORS_EXPORT_FAILED", typeof body?.message === "string" ? body.message : "The connectors could not be read.");
		}
		return JSON.stringify({ connectors: body.connectors });
	};

	const sync = async (): Promise<CloudConnectors> => {
		const body = await exported();
		const result = await call("PUT", body);
		sent = createHash("sha256").update(body).digest("hex");
		return result;
	};

	return {
		status: () => call("GET"),
		sync,
		async stop(): Promise<CloudConnectors> {
			const result = await call("DELETE");
			sent = undefined;
			return result;
		},
		async resync(): Promise<boolean> {
			if (!known) await call("GET");
			if (!saved) return false;
			const body = await exported();
			const hash = createHash("sha256").update(body).digest("hex");
			if (hash === sent) return false;
			await call("PUT", body);
			sent = hash;
			return true;
		},
	};
}

export function registerCloudConnectorsIpc(
	ipcMain: { handle(channel: string, handler: (event: unknown) => unknown): void },
	deps: CloudConnectorsDeps,
	timers: { setInterval: typeof setInterval } = { setInterval },
): ReturnType<typeof createCloudConnectors> {
	const connectors = createCloudConnectors(deps);
	const guard = <T>(run: () => T) => (event: unknown): T => {
		const { sender, senderFrame } = (event ?? {}) as { sender?: unknown; senderFrame?: { parent: unknown } | null };
		if (!senderFrame || senderFrame.parent !== null || !deps.trustedSender(sender)) {
			throw new AoError("CLOUD_CONNECTORS_UNTRUSTED_SENDER", "Cloud connectors are only available from the app window.");
		}
		return run();
	};
	ipcMain.handle(CLOUD_CONNECTORS_STATUS_CHANNEL, guard(() => connectors.status()));
	ipcMain.handle(CLOUD_CONNECTORS_SYNC_CHANNEL, guard(() => connectors.sync()));
	ipcMain.handle(CLOUD_CONNECTORS_STOP_CHANNEL, guard(() => connectors.stop()));
	const timer = timers.setInterval(() => {
		void connectors.resync().catch(() => undefined);
	}, CLOUD_CONNECTORS_RESYNC_MS);
	(timer as { unref?: () => void }).unref?.();
	return connectors;
}
