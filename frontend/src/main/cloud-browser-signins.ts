import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { CookiesSetDetails } from "electron";
import { getDomain } from "tldts";
import type { BrowserImportWarning } from "../shared/browser-profile-import";
import { noControlPlaneMessage, type ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { parseCloudBaseUrl } from "./cloud-cp-proxy";

export const CLOUD_SIGNINS_PREPARE_CHANNEL = "cloudSignins:prepare";
export const CLOUD_SIGNINS_SEND_CHANNEL = "cloudSignins:send";
export const CLOUD_SIGNINS_DISCARD_CHANNEL = "cloudSignins:discard";
export const CLOUD_SIGNINS_CLEAR_CHANNEL = "cloudSignins:clear";

const HOLD_MS = 10 * 60 * 1_000;
const ID = /^[\w-]{1,128}$/;

export type CloudSigninSite = { site: string; cookies: number };
export type CloudSigninsPrepared = { token: string; sites: CloudSigninSite[]; warnings: BrowserImportWarning[] };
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
	readCookies: (sourceId: unknown, profileIds: unknown, signal: AbortSignal) => Promise<{ cookies: CookiesSetDetails[]; warnings: BrowserImportWarning[] }>;
	controlPlaneUrl: ControlPlaneUrlResolver;
	getToken: () => Promise<string | null>;
	trustedSender: (sender: unknown) => boolean;
	fetch?: typeof fetch;
	now?: () => number;
};

const SAME_SITE: Record<string, WireCookie["sameSite"]> = { strict: "Strict", lax: "Lax", no_restriction: "None" };

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

function loopback(host: string): boolean {
	const bare = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (bare === "localhost" || bare.endsWith(".localhost")) return true;
	const family = isIP(bare);
	return family !== 0 && LOOPBACK.check(bare, family === 4 ? "ipv4" : "ipv6");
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
		throw new AoError("CLOUD_SIGNINS_NOT_CLOUD", "Not a Cloud project.");
	}
	return { orgId, projectId };
}

export function createCloudSignins(deps: CloudSigninsDeps) {
	const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
	const now = deps.now ?? Date.now;
	let held: { token: string; sites: Map<string, WireCookie[]>; until: number } | undefined;
	let reading: AbortController | undefined;
	const drop = (): void => {
		reading?.abort();
		reading = undefined;
		held = undefined;
	};

	const call = async (method: string, path: string, body?: unknown): Promise<Response> => {
		const configured = await deps.controlPlaneUrl();
		if (!configured) throw new AoError("CLOUD_NOT_CONFIGURED", noControlPlaneMessage(configured));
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
		async prepare(input: unknown): Promise<CloudSigninsPrepared> {
			const { sourceId, profileIds } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			drop();
			const controller = new AbortController();
			reading = controller;
			const { cookies, warnings } = await deps.readCookies(sourceId, profileIds, controller.signal);
			if (controller.signal.aborted) throw new AoError("CLOUD_SIGNINS_CANCELLED", "Reading the sign-ins was cancelled.");
			reading = undefined;
			const sites = groupBySite(cookies);
			const token = randomUUID();
			held = { token, sites, until: now() + HOLD_MS };
			setTimeout(() => {
				if (held?.token === token) drop();
			}, HOLD_MS).unref?.();
			return {
				token,
				sites: [...sites].map(([site, cookies]) => ({ site, cookies: cookies.length })).sort((a, b) => a.site.localeCompare(b.site)),
				warnings,
			};
		},
		discard(): void {
			drop();
		},
		async send(input: unknown): Promise<CloudSigninsSaved> {
			const { token, sites } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			const current = held;
			if (!current || current.token !== token || current.until < now()) {
				drop();
				throw new AoError("CLOUD_SIGNINS_EXPIRED", "The sign-ins were read too long ago. Read them again.");
			}
			const picked = Array.isArray(sites) ? [...new Set(sites.filter((site): site is string => current.sites.has(site as string)))] : [];
			if (picked.length === 0) throw new AoError("CLOUD_SIGNINS_NONE_TICKED", "Tick at least one site.");
			const cookies = picked.flatMap((site) => current.sites.get(site)!);
			const saved = await save(input, { sites: picked.length, cookies });
			if (held === current) drop();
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
