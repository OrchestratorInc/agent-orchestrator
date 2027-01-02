import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { getDomain } from "tldts";
import type { BrowserImportWarning } from "../shared/browser-profile-import";
import { storageBytes, type CookiePartitionKey, type LocalStorageOrigin, type SigninCookie } from "./browser-local-storage";
import type { ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { parseCloudBaseUrl } from "./cloud-cp-proxy";

export const CLOUD_SIGNINS_PREPARE_CHANNEL = "cloudSignins:prepare";
export const CLOUD_SIGNINS_SEND_CHANNEL = "cloudSignins:send";
export const CLOUD_SIGNINS_DISCARD_CHANNEL = "cloudSignins:discard";
export const CLOUD_SIGNINS_CLEAR_CHANNEL = "cloudSignins:clear";
export const CLOUD_SIGNINS_STATUS_CHANNEL = "cloudSignins:status";
export const CLOUD_SIGNINS_KEEP_CHANNEL = "cloudSignins:keep";

const HOLD_MS = 10 * 60 * 1_000;
const ID = /^[\w-]{1,128}$/;
const MAX_STORAGE_ORIGINS = 1_000;
const MAX_STORAGE_BYTES = 16 * 1024 * 1024;
// Orchestrator Cloud reads at most 32 MB of request body. Escaping can make
// site data much larger as JSON than as text, so the body is measured as sent.
const MAX_BODY_BYTES = 31 * 1024 * 1024;

export type CloudSigninSite = { site: string; cookies: number; origins: number };
export type CloudSigninsPrepared = { token: string; sites: CloudSigninSite[]; warnings: BrowserImportWarning[] };
export type CloudSigninsSaved = {
	sites: number;
	cookies: number;
	origins: number;
	sessions: number;
	failed: number;
	skippedOrigins: number;
	siteDataRefused: boolean;
	partitionedDropped: boolean;
};
export type CloudSigninsStatus = { keepFromSessions: boolean | null; saved?: boolean };
export type CloudSigninsKept = { keepFromSessions: boolean; sessions: number; failed: number };

type WireCookie = {
	name: string;
	value: string;
	domain: string;
	path: string;
	secure: boolean;
	httpOnly: boolean;
	sameSite: "" | "Strict" | "Lax" | "None";
	expires: number;
	partitionKey?: CookiePartitionKey;
};

type SiteSignins = { cookies: WireCookie[]; storage: LocalStorageOrigin[] };

type SigninsBody = { sites: number; cookies: WireCookie[]; storage?: LocalStorageOrigin[] };

export type CloudSigninsDeps = {
	readSignins: (sourceId: unknown, profileIds: unknown, signal: AbortSignal) => Promise<{ cookies: SigninCookie[]; storage: LocalStorageOrigin[]; warnings: BrowserImportWarning[] }>;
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

function siteOf(host: string): string {
	return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

export function groupBySite(cookies: SigninCookie[], storage: LocalStorageOrigin[] = []): Map<string, SiteSignins> {
	const sites = new Map<string, SiteSignins>();
	const entry = (site: string): SiteSignins => {
		const found = sites.get(site) ?? { cookies: [], storage: [] };
		sites.set(site, found);
		return found;
	};
	for (const cookie of cookies) {
		const domain = cookie.domain ?? new URL(cookie.url).hostname;
		const host = domain.replace(/^\./, "");
		if (!cookie.name || !host || loopback(host)) continue;
		if (cookie.partitionKey && (!cookie.secure || loopback(new URL(cookie.partitionKey.topLevelSite).hostname))) continue;
		entry(siteOf(host)).cookies.push({
			name: cookie.name,
			value: cookie.value ?? "",
			domain,
			path: cookie.path || "/",
			secure: cookie.secure === true,
			httpOnly: cookie.httpOnly === true,
			sameSite: SAME_SITE[cookie.sameSite ?? ""] ?? "",
			expires: cookie.expirationDate ?? 0,
			...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
		});
	}
	for (const origin of storage) {
		const host = new URL(origin.origin).hostname;
		if (origin.items.length === 0 || loopback(host)) continue;
		entry(siteOf(host)).storage.push(origin);
	}
	return sites;
}

function signinsBody(picked: SiteSignins[]): { body: SigninsBody; skippedOrigins: number } {
	const cookies: WireCookie[] = [];
	const storage: LocalStorageOrigin[] = [];
	let bytes = 0;
	let skippedOrigins = 0;
	for (const site of picked) cookies.push(...site.cookies);
	let encoded = Buffer.byteLength(JSON.stringify({ sites: picked.length, cookies, storage: [] }));
	let sites = 0;
	for (const site of picked) {
		let sent = site.cookies.length > 0;
		for (const origin of site.storage) {
			const size = storageBytes(origin.items);
			const json = Buffer.byteLength(JSON.stringify(origin)) + 1;
			if (storage.length >= MAX_STORAGE_ORIGINS || bytes + size > MAX_STORAGE_BYTES || encoded + json > MAX_BODY_BYTES) {
				skippedOrigins += 1;
				continue;
			}
			storage.push(origin);
			bytes += size;
			encoded += json;
			sent = true;
		}
		if (sent) sites += 1;
	}
	return { body: { sites, cookies, ...(storage.length > 0 ? { storage } : {}) }, skippedOrigins };
}

function cookiesOnly(picked: SiteSignins[]): SigninsBody {
	const kept = picked.map((site) => site.cookies.filter((cookie) => !cookie.partitionKey)).filter((cookies) => cookies.length > 0);
	return { sites: kept.length, cookies: kept.flat() };
}

function target(input: unknown): { orgId: string; projectId: string } {
	const { orgId, projectId } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
	if (typeof orgId !== "string" || typeof projectId !== "string" || !ID.test(orgId) || !ID.test(projectId)) {
		throw new AoError("CLOUD_SIGNINS_NOT_CLOUD", "Not a Cloud project.");
	}
	return { orgId, projectId };
}

const SAFE_STORAGE_MESSAGES: Record<string, string> = {
	BROWSER_SAFE_STORAGE_TIMEOUT: "Timed out waiting for macOS Safe Storage access. Read again and respond to the macOS prompt.",
	BROWSER_SAFE_STORAGE_DENIED: "macOS did not grant access to the browser's Safe Storage key. Read again and allow access.",
	BROWSER_SAFE_STORAGE_MISSING: "The browser's Safe Storage key was not found, so its cookies cannot be read.",
};

export function createCloudSignins(deps: CloudSigninsDeps) {
	const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
	const now = deps.now ?? Date.now;
	let held: { token: string; sites: Map<string, SiteSignins>; until: number } | undefined;
	let reading: AbortController | undefined;
	const drop = (): void => {
		reading?.abort();
		reading = undefined;
		held = undefined;
	};
	let changes: Promise<unknown> = Promise.resolve();
	const inOrder = <T>(change: () => Promise<T>): Promise<T> => {
		const next = changes.then(change, change);
		changes = next.catch(() => undefined);
		return next;
	};

	const keepVersions = new Map<string, number>();
	let versionsToken: string | undefined;
	const signedIn = async (): Promise<{ base: string; token: string }> => {
		const configured = await deps.controlPlaneUrl();
		if (!configured) throw new AoError("CLOUD_NOT_CONFIGURED", "No Orchestrator Cloud control plane is configured.");
		const base = parseCloudBaseUrl(configured).href;
		const token = await deps.getToken().catch(() => null);
		if (!token) throw new AoError("CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud, then try again.");
		if (token !== versionsToken) {
			keepVersions.clear();
			versionsToken = token;
		}
		return { base, token };
	};
	const call = async (method: string, path: string, body?: unknown): Promise<Response> => {
		const { base, token } = await signedIn();
		return fetchImpl(`${base.replace(/\/+$/, "")}/api/cloud/v1/orgs/${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
			...(body ? { body: JSON.stringify(body) } : {}),
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
		});
	};

	type Answer = {
		saved?: boolean;
		sites?: number;
		cookies?: number;
		storageOrigins?: number;
		keepFromSessions?: boolean;
		keepVersion?: number;
		sessions?: string[];
		message?: string;
	} | null;

	const remember = (orgId: string, projectId: string, answer: Answer): void => {
		const version = answer?.keepVersion;
		if (typeof version === "number" && Number.isSafeInteger(version) && version >= 0) keepVersions.set(`${orgId}/${projectId}`, version);
	};

	const refresh = async (orgId: string, answer: Answer): Promise<{ sessions: number; failed: number }> => {
		const sessions = (answer?.sessions ?? []).filter((id) => ID.test(id));
		const refreshed = await Promise.all(sessions.map((id) =>
			call("POST", `${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(id)}/agent-browser/signins/refresh`)
				.then((reply) => reply.ok || reply.status === 409, () => false)));
		return { sessions: sessions.length, failed: refreshed.filter((ok) => !ok).length };
	};

	const write = async (orgId: string, projectId: string, body?: SigninsBody, method = body ? "PUT" : "DELETE"): Promise<{ response: Response; answer: Answer }> => {
		const response = await call(method, `${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/browser-signins`, body);
		const answer = (await response.json().catch(() => null)) as Answer;
		if (response.ok) remember(orgId, projectId, answer);
		return { response, answer };
	};

	const predatesSiteData = async (orgId: string, projectId: string): Promise<boolean> => {
		const current = await write(orgId, projectId, undefined, "GET").catch(() => null);
		return Boolean(current?.response.ok && current.answer && current.answer.storageOrigins === undefined);
	};

	const save = async (input: unknown, picked?: SiteSignins[]): Promise<CloudSigninsSaved> => {
		const { orgId, projectId } = target(input);
		const prepared = picked ? signinsBody(picked) : undefined;
		if (prepared && prepared.body.cookies.length === 0 && !prepared.body.storage) {
			throw new AoError("CLOUD_SIGNINS_TOO_LARGE", "The site data of the ticked sites is too large to send, and they have no cookies. Tick fewer sites or ones with cookies.");
		}
		let { response, answer } = await write(orgId, projectId, prepared?.body);
		let retried = false;
		const hasStorage = Boolean(prepared?.body.storage);
		const hasPartitioned = Boolean(prepared?.body.cookies.some((cookie) => cookie.partitionKey));
		if (response.status === 400 && picked && (hasStorage || hasPartitioned) && (await predatesSiteData(orgId, projectId))) {
			const fallback = cookiesOnly(picked);
			if (fallback.cookies.length > 0) {
				const retry = await write(orgId, projectId, fallback);
				if (retry.response.ok) {
					({ response, answer } = retry);
					retried = true;
				}
			}
		}
		if (!response.ok) throw new AoError("CLOUD_SIGNINS_REFUSED", answer?.message || `Orchestrator Cloud answered ${response.status}.`);
		if (!answer || !Array.isArray(answer.sessions ?? [])) throw new AoError("CLOUD_SIGNINS_UNCONFIRMED", "Orchestrator Cloud did not confirm the change. Try again.");
		const { sessions, failed } = await refresh(orgId, answer);
		return {
			sites: answer?.sites ?? 0,
			cookies: answer?.cookies ?? 0,
			origins: answer?.storageOrigins ?? 0,
			sessions,
			failed,
			skippedOrigins: retried ? 0 : prepared?.skippedOrigins ?? 0,
			siteDataRefused: retried && hasStorage,
			partitionedDropped: retried && hasPartitioned,
		};
	};

	const setKeep = async (orgId: string, projectId: string, keep: boolean): Promise<CloudSigninsKept> => {
		const key = `${orgId}/${projectId}`;
		await signedIn();
		if (keep && !keepVersions.has(key)) {
			const { response, answer } = await write(orgId, projectId, undefined, "GET");
			if (!response.ok) throw new AoError("CLOUD_SIGNINS_REFUSED", answer?.message || `Orchestrator Cloud answered ${response.status}.`);
			if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
				throw new AoError("CLOUD_SIGNINS_UNCONFIRMED", "Orchestrator Cloud did not confirm the current sign-in state. Try again.");
			}
		}
		const version = keep ? keepVersions.get(key) : undefined;
		const response = await call("PUT", `${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/browser-signins/keep`, {
			keep,
			...(version === undefined ? {} : { version }),
		});
		const answer = (await response.json().catch(() => null)) as Answer;
		if (response.status === 404 || response.status === 405 || response.status === 501) {
			throw new AoError("CLOUD_SIGNINS_KEEP_UNSUPPORTED", "This Orchestrator Cloud cannot keep sign-ins from sessions yet.");
		}
		if (response.status === 409) {
			keepVersions.delete(key);
			throw new AoError("CLOUD_SIGNINS_KEEP_CHANGED", "Your sign-ins changed in the meantime, so keeping was not turned on. Try again.");
		}
		if (!response.ok) throw new AoError("CLOUD_SIGNINS_REFUSED", answer?.message || `Orchestrator Cloud answered ${response.status}.`);
		if (answer?.keepFromSessions !== keep) throw new AoError("CLOUD_SIGNINS_UNCONFIRMED", "Orchestrator Cloud did not confirm the change. Try again.");
		remember(orgId, projectId, answer);
		return { keepFromSessions: keep, ...(await refresh(orgId, answer)) };
	};

	return {
		async prepare(input: unknown): Promise<CloudSigninsPrepared> {
			const { sourceId, profileIds } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			drop();
			const controller = new AbortController();
			reading = controller;
			const { cookies, storage, warnings } = await deps.readSignins(sourceId, profileIds, controller.signal).catch((error: unknown) => {
				const code = error instanceof AoError ? error.code : "";
				const message = SAFE_STORAGE_MESSAGES[code];
				throw message ? new AoError(code, message, { cause: error }) : error;
			});
			if (controller.signal.aborted) throw new AoError("CLOUD_SIGNINS_CANCELLED", "Reading the sign-ins was cancelled.");
			reading = undefined;
			const sites = groupBySite(cookies, storage);
			const token = randomUUID();
			held = { token, sites, until: now() + HOLD_MS };
			setTimeout(() => {
				if (held?.token === token) drop();
			}, HOLD_MS).unref?.();
			return {
				token,
				sites: [...sites]
					.map(([site, signins]) => ({ site, cookies: signins.cookies.length, origins: signins.storage.length }))
					.sort((a, b) => a.site.localeCompare(b.site)),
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
			const saved = await inOrder(() => save(input, picked.map((site) => current.sites.get(site)!)));
			if (held === current) drop();
			return saved;
		},
		clear(input: unknown): Promise<CloudSigninsSaved> {
			return inOrder(() => save(input));
		},
		status(input: unknown): Promise<CloudSigninsStatus> {
			const { orgId, projectId } = target(input);
			return inOrder(async () => {
				const { response, answer } = await write(orgId, projectId, undefined, "GET");
				if (!response.ok) throw new AoError("CLOUD_SIGNINS_REFUSED", answer?.message || `Orchestrator Cloud answered ${response.status}.`);
				if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
					throw new AoError("CLOUD_SIGNINS_UNCONFIRMED", "Orchestrator Cloud did not say what sign-ins it holds. Try again.");
				}
				return {
					keepFromSessions: typeof answer?.keepFromSessions === "boolean" ? answer.keepFromSessions : null,
					...(typeof answer?.saved === "boolean" ? { saved: answer.saved } : {}),
				};
			});
		},
		async keep(input: unknown): Promise<CloudSigninsKept> {
			const { orgId, projectId } = target(input);
			const keep = (input as { keep?: unknown }).keep;
			if (typeof keep !== "boolean") throw new AoError("CLOUD_SIGNINS_KEEP_INVALID", "Say whether to keep sign-ins.");
			return inOrder(() => setKeep(orgId, projectId, keep));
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
	ipcMain.handle(CLOUD_SIGNINS_STATUS_CHANNEL, guard((input) => signins.status(input)));
	ipcMain.handle(CLOUD_SIGNINS_KEEP_CHANNEL, guard((input) => signins.keep(input)));
}
