import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { CookiesSetDetails } from "electron";
import { getDomain } from "tldts";
import type { BrowserImportWarning } from "../shared/browser-profile-import";

const HOLD_MS = 10 * 60 * 1_000;

export type CloudSigninSite = { site: string; cookies: number };
export type CloudSigninsPrepared = { token: string; sites: CloudSigninSite[]; warnings: BrowserImportWarning[] };
export type ReadBrowserCookies = (sourceId: unknown, profileIds: unknown, signal: AbortSignal) => Promise<{ cookies: CookiesSetDetails[]; warnings: BrowserImportWarning[] }>;

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

function loopback(host: string): boolean {
	const bare = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (bare === "localhost" || bare.endsWith(".localhost")) return true;
	const family = isIP(bare);
	return family !== 0 && LOOPBACK.check(bare, family === 4 ? "ipv4" : "ipv6");
}

export function groupBySite(cookies: CookiesSetDetails[]): Map<string, CookiesSetDetails[]> {
	const sites = new Map<string, CookiesSetDetails[]>();
	for (const cookie of cookies) {
		const domain = cookie.domain ?? new URL(cookie.url).hostname;
		const host = domain.replace(/^\./, "");
		if (!cookie.name || !host || loopback(host)) continue;
		const site = getDomain(host, { allowPrivateDomains: true }) ?? host;
		const list = sites.get(site) ?? [];
		list.push(cookie);
		sites.set(site, list);
	}
	return sites;
}

export function createSigninSelection(readCookies: ReadBrowserCookies, now = Date.now) {
	let held: { token: string; sites: Map<string, CookiesSetDetails[]>; until: number } | undefined;
	let reading: AbortController | undefined;
	const drop = (): void => {
		reading?.abort();
		reading = undefined;
		held = undefined;
	};

	return {
		async prepare(input: unknown, allowSite?: (site: string) => boolean): Promise<CloudSigninsPrepared> {
			const { sourceId, profileIds } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			drop();
			const controller = new AbortController();
			reading = controller;
			const { cookies, warnings } = await readCookies(sourceId, profileIds, controller.signal);
			if (controller.signal.aborted) throw new AoError("CLOUD_SIGNINS_CANCELLED", "Reading the sign-ins was cancelled.");
			reading = undefined;
			const sites = groupBySite(cookies);
			if (allowSite) {
				for (const site of sites.keys()) if (!allowSite(site)) sites.delete(site);
			}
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
		discard(token?: string): void {
			if (!token || held?.token === token) drop();
		},
		select(input: unknown) {
			const { token, sites } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			const current = held;
			if (!current || current.token !== token || current.until < now()) {
				drop();
				throw new AoError("CLOUD_SIGNINS_EXPIRED", "The sign-ins were read too long ago. Read them again.");
			}
			const picked = Array.isArray(sites) ? [...new Set(sites.filter((site): site is string => current.sites.has(site as string)))] : [];
			if (picked.length === 0) throw new AoError("CLOUD_SIGNINS_NONE_TICKED", "Tick at least one site.");
			const cookies = picked.flatMap((site) => current.sites.get(site)!);
			return { sites: picked, cookies, token: current.token };
		},
	};
}
