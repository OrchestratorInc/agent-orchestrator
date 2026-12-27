import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { CookiesSetDetails } from "electron";
import { createSigninSelection, type ReadBrowserCookies } from "./browser-signins";
export type { CloudSigninSite, CloudSigninsPrepared } from "./browser-signins";
import type { ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { parseCloudBaseUrl } from "./cloud-cp-proxy";

export const CLOUD_SIGNINS_PREPARE_CHANNEL = "cloudSignins:prepare";
export const CLOUD_SIGNINS_SEND_CHANNEL = "cloudSignins:send";
export const CLOUD_SIGNINS_DISCARD_CHANNEL = "cloudSignins:discard";
export const CLOUD_SIGNINS_CLEAR_CHANNEL = "cloudSignins:clear";

const ID = /^[\w-]{1,128}$/;

export type CloudSigninsSaved = { sites: number; cookies: number; sessions: number; failed: number };

type WireCookie = {
	name: string;
	value: string;
	domain: string;
	path: string;
	secure: boolean;
	httpOnly: boolean;
	sameSite: "" | "Strict" | "Lax" | "None";
	expires: number;
};

export type CloudSigninsDeps = {
	readCookies: ReadBrowserCookies;
	controlPlaneUrl: ControlPlaneUrlResolver;
	getToken: () => Promise<string | null>;
	trustedSender: (sender: unknown) => boolean;
	fetch?: typeof fetch;
	now?: () => number;
};

const SAME_SITE: Record<string, WireCookie["sameSite"]> = { strict: "Strict", lax: "Lax", no_restriction: "None" };

function wireCookie(cookie: CookiesSetDetails): WireCookie {
	return {
		name: cookie.name!,
		value: cookie.value ?? "",
		domain: cookie.domain ?? new URL(cookie.url).hostname,
		path: cookie.path || "/",
		secure: cookie.secure === true,
		httpOnly: cookie.httpOnly === true,
		sameSite: SAME_SITE[cookie.sameSite ?? ""] ?? "",
		expires: cookie.expirationDate ?? 0,
	};
}

function target(input: unknown): { orgId: string; projectId: string } {
	const { orgId, projectId } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
	if (typeof orgId !== "string" || typeof projectId !== "string" || !ID.test(orgId) || !ID.test(projectId)) {
		throw new AoError("CLOUD_SIGNINS_NOT_CLOUD", "Not a Cloud project.");
	}
	return { orgId, projectId };
}

export function createCloudSignins(deps: CloudSigninsDeps) {
	const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
	const selection = createSigninSelection(deps.readCookies, deps.now);
	const call = async (method: string, path: string, body?: unknown): Promise<Response> => {
		const configured = await deps.controlPlaneUrl();
		if (!configured) throw new AoError("CLOUD_NOT_CONFIGURED", "No Orchestrator Cloud control plane is configured.");
		const base = parseCloudBaseUrl(configured).href;
		const token = await deps.getToken().catch(() => null);
		if (!token) throw new AoError("CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud, then try again.");
		return fetchImpl(`${base.replace(/\/+$/, "")}/api/cloud/v1/orgs/${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
			...(body ? { body: JSON.stringify(body) } : {}),
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
		});
	};

	const save = async (input: unknown, body?: { sites: number; cookies: WireCookie[] }): Promise<CloudSigninsSaved> => {
		const { orgId, projectId } = target(input);
		const response = await call(body ? "PUT" : "DELETE", `${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/browser-signins`, body);
		const answer = (await response.json().catch(() => null)) as { sites?: number; cookies?: number; sessions?: string[]; message?: string } | null;
		if (!response.ok) throw new AoError("CLOUD_SIGNINS_REFUSED", answer?.message || `Orchestrator Cloud answered ${response.status}.`);
		if (!answer || !Array.isArray(answer.sessions ?? [])) throw new AoError("CLOUD_SIGNINS_UNCONFIRMED", "Orchestrator Cloud did not confirm the change. Try again.");
		const sessions = (answer?.sessions ?? []).filter((id) => ID.test(id));
		const refreshed = await Promise.all(sessions.map((id) =>
			call("POST", `${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(id)}/agent-browser/signins/refresh`)
				.then((reply) => reply.ok || reply.status === 409, () => false)));
		return { sites: answer?.sites ?? 0, cookies: answer?.cookies ?? 0, sessions: sessions.length, failed: refreshed.filter((ok) => !ok).length };
	};

	return {
		prepare: selection.prepare,
		discard: () => selection.discard(),
		async send(input: unknown): Promise<CloudSigninsSaved> {
			const { sites, cookies, token } = selection.select(input);
			const saved = await save(input, { sites: sites.length, cookies: cookies.map(wireCookie) });
			selection.discard(token);
			return saved;
		},
		clear(input: unknown): Promise<CloudSigninsSaved> {
			return save(input);
		},
	};
}

export function registerCloudSigninsIpc(
	ipcMain: { handle(channel: string, handler: (event: unknown, input: unknown) => unknown): void },
	deps: CloudSigninsDeps,
): void {
	const signins = createCloudSignins(deps);
	const guard = <T>(run: (input: unknown) => T) => (event: unknown, input: unknown): T => {
		const { sender, senderFrame } = (event ?? {}) as { sender?: unknown; senderFrame?: { parent: unknown } | null };
		if (!senderFrame || senderFrame.parent !== null || !deps.trustedSender(sender)) {
			throw new AoError("CLOUD_SIGNINS_UNTRUSTED_SENDER", "Browser sign-ins are only available from the app window.");
		}
		return run(input);
	};
	ipcMain.handle(CLOUD_SIGNINS_PREPARE_CHANNEL, guard((input) => signins.prepare(input)));
	ipcMain.handle(CLOUD_SIGNINS_SEND_CHANNEL, guard((input) => signins.send(input)));
	ipcMain.handle(CLOUD_SIGNINS_DISCARD_CHANNEL, guard(() => signins.discard()));
	ipcMain.handle(CLOUD_SIGNINS_CLEAR_CHANNEL, guard((input) => signins.clear(input)));
}
