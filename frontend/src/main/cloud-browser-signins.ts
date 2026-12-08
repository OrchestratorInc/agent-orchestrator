import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { CookiesSetDetails } from "electron";
import { getDomain } from "tldts";
import type { ControlPlaneUrlResolver } from "./cloud-control-plane-url";

export const CLOUD_SIGNINS_PREPARE_CHANNEL = "cloudSignins:prepare";
export const CLOUD_SIGNINS_SEND_CHANNEL = "cloudSignins:send";
export const CLOUD_SIGNINS_DISCARD_CHANNEL = "cloudSignins:discard";
export const CLOUD_SIGNINS_CLEAR_CHANNEL = "cloudSignins:clear";

const HOLD_MS = 10 * 60 * 1_000;
const ID = /^[\w-]{1,128}$/;

export type CloudSigninSite = { site: string; cookies: number };
export type CloudSigninsPrepared = { token: string; sites: CloudSigninSite[] };
export type CloudSigninsSaved = { sites: number; cookies: number; sessions: number };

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
	readCookies: (sourceId: unknown, profileIds: unknown) => Promise<CookiesSetDetails[]>;
	controlPlaneUrl: ControlPlaneUrlResolver;
	getToken: () => Promise<string | null>;
	trustedSender: (sender: unknown) => boolean;
	fetch?: typeof fetch;
	now?: () => number;
};

const SAME_SITE: Record<string, WireCookie["sameSite"]> = { strict: "Strict", lax: "Lax", no_restriction: "None" };

function loopback(host: string): boolean {
	const bare = host.replace(/^\[|\]$/g, "");
	if (bare === "localhost" || bare.endsWith(".localhost")) return true;
	if (isIP(bare) === 4) return bare.startsWith("127.");
	return isIP(bare) === 6 && /^(?:0*:)*:?0*1$/.test(bare);
}

export function groupBySite(cookies: CookiesSetDetails[]): Map<string, WireCookie[]> {
	const sites = new Map<string, WireCookie[]>();
	for (const cookie of cookies) {
		const domain = cookie.domain ?? new URL(cookie.url).hostname;
		const host = domain.replace(/^\./, "");
		if (!cookie.name || !host || loopback(host)) continue;
		const site = getDomain(host, { allowPrivateDomains: true }) ?? host;
		const list = sites.get(site) ?? [];
		list.push({
			name: cookie.name,
			value: cookie.value ?? "",
			domain,
			path: cookie.path || "/",
			secure: cookie.secure === true,
			httpOnly: cookie.httpOnly === true,
			sameSite: SAME_SITE[cookie.sameSite ?? ""] ?? "",
			expires: cookie.expirationDate ?? 0,
		});
		sites.set(site, list);
	}
	return sites;
}

function target(input: unknown): { orgId: string; projectId: string } {
	const { orgId, projectId } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
	if (typeof orgId !== "string" || typeof projectId !== "string" || !ID.test(orgId) || !ID.test(projectId)) {
		throw new Error("Not a Cloud project.");
	}
	return { orgId, projectId };
}

export function createCloudSignins(deps: CloudSigninsDeps) {
	const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
	const now = deps.now ?? Date.now;
	let held: { token: string; sites: Map<string, WireCookie[]>; until: number } | undefined;

	const call = async (method: string, path: string, body?: unknown): Promise<Response> => {
		const base = await deps.controlPlaneUrl();
		if (!base) throw new Error("No Orchestrator Cloud control plane is configured.");
		const token = await deps.getToken().catch(() => null);
		if (!token) throw new Error("Sign in to Orchestrator Cloud, then try again.");
		return fetchImpl(`${base.replace(/\/+$/, "")}/api/cloud/v1/orgs/${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
			...(body ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(60_000),
		});
	};

	const save = async (input: unknown, body?: { sites: number; cookies: WireCookie[] }): Promise<CloudSigninsSaved> => {
		const { orgId, projectId } = target(input);
		const response = await call(body ? "PUT" : "DELETE", `${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/browser-signins`, body);
		const answer = (await response.json().catch(() => null)) as { sites?: number; cookies?: number; sessions?: string[]; message?: string } | null;
		if (!response.ok) throw new Error(answer?.message || `Orchestrator Cloud answered ${response.status}.`);
		const sessions = (answer?.sessions ?? []).filter((id) => ID.test(id));
		await Promise.allSettled(sessions.map((id) =>
			call("POST", `${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(id)}/agent-browser/signins/refresh`)));
		return { sites: answer?.sites ?? 0, cookies: answer?.cookies ?? 0, sessions: sessions.length };
	};

	return {
		async prepare(input: unknown): Promise<CloudSigninsPrepared> {
			const { sourceId, profileIds } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			held = undefined;
			const sites = groupBySite(await deps.readCookies(sourceId, profileIds));
			held = { token: randomUUID(), sites, until: now() + HOLD_MS };
			return {
				token: held.token,
				sites: [...sites].map(([site, cookies]) => ({ site, cookies: cookies.length })).sort((a, b) => a.site.localeCompare(b.site)),
			};
		},
		discard(): void {
			held = undefined;
		},
		async send(input: unknown): Promise<CloudSigninsSaved> {
			const { token, sites } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			const current = held;
			if (!current || current.token !== token || current.until < now()) {
				held = undefined;
				throw new Error("The sign-ins were read too long ago. Read them again.");
			}
			const picked = Array.isArray(sites) ? [...new Set(sites.filter((site): site is string => current.sites.has(site as string)))] : [];
			if (picked.length === 0) throw new Error("Tick at least one site.");
			const cookies = picked.flatMap((site) => current.sites.get(site)!);
			const saved = await save(input, { sites: picked.length, cookies });
			held = undefined;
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
			throw new Error("Browser sign-ins are only available from the app window.");
		}
		return run(input);
	};
	ipcMain.handle(CLOUD_SIGNINS_PREPARE_CHANNEL, guard((input) => signins.prepare(input)));
	ipcMain.handle(CLOUD_SIGNINS_SEND_CHANNEL, guard((input) => signins.send(input)));
	ipcMain.handle(CLOUD_SIGNINS_DISCARD_CHANNEL, guard(() => signins.discard()));
	ipcMain.handle(CLOUD_SIGNINS_CLEAR_CHANNEL, guard((input) => signins.clear(input)));
}
