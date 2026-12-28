import { browserProfilePartition } from "../shared/browser-profiles";
import { sessionBrowserPartition } from "./browser-host/utils";
import { expire, urlOf, type RepairCookie, type RepairSession } from "./browser-cookie-repair";

type ChangedListener = (event: unknown, cookie: RepairCookie, cause: string, removed: boolean) => void;

export type LiveCopySession = RepairSession & {
	cookies: RepairSession["cookies"] & {
		on(event: "changed", listener: ChangedListener): unknown;
		removeListener(event: "changed", listener: ChangedListener): unknown;
	};
};

export function isLoopbackCookieDomain(domain: string): boolean {
	const host = domain.replace(/^\./, "").replace(/^\[(.*)\]$/, "$1").toLowerCase();
	return host === "localhost" || host.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(host) || host === "::1";
}

function put(jar: RepairSession, cookie: RepairCookie): Promise<void> {
	return jar.cookies.set({
		url: urlOf(cookie),
		name: cookie.name,
		value: cookie.value,
		...(cookie.hostOnly ? {} : { domain: cookie.domain }),
		path: cookie.path || "/",
		secure: cookie.secure === true,
		httpOnly: cookie.httpOnly === true,
		...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
		...(cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}),
	});
}

export function startLiveCopy(deps: {
	profileIds(): string[];
	session(partition: string): LiveCopySession;
}): { setHosts(hostIds: string[]): Promise<void>; ready(): Promise<void>; stop(): void } {
	let hosts = new Set<string>();
	const listeners = new Map<string, ChangedListener>();
	const copying = new Map<string, Set<Set<string>>>();
	const initial = new Set<Promise<void>>();
	const ignore = () => undefined;
	const keyOf = (cookie: RepairCookie) => `${cookie.domain ?? ""}\0${cookie.path || "/"}\0${cookie.name}`;

	const copy = async (profileId: string, hostId: string) => {
		const target = deps.session(sessionBrowserPartition(profileId, hostId));
		const touched = new Set<string>();
		const active = copying.get(profileId) ?? new Set<Set<string>>();
		copying.set(profileId, active.add(touched));
		try {
			const cookies = await deps.session(browserProfilePartition(profileId)).cookies.get({}).catch(() => []);
			for (const cookie of cookies) {
				if (!hosts.has(hostId)) return;
				if (!isLoopbackCookieDomain(cookie.domain ?? "") && !touched.has(keyOf(cookie))) await put(target, cookie).catch(ignore);
			}
		} finally {
			active.delete(touched);
			if (active.size === 0) copying.delete(profileId);
		}
	};

	const listen = (profileId: string) => {
		const listener: ChangedListener = (_event, cookie, _cause, removed) => {
			if (isLoopbackCookieDomain(cookie.domain ?? "")) return;
			for (const touched of copying.get(profileId) ?? []) touched.add(keyOf(cookie));
			for (const hostId of hosts) {
				const target = deps.session(sessionBrowserPartition(profileId, hostId));
				void (removed ? expire(target, cookie) : put(target, cookie)).catch(ignore);
			}
		};
		listeners.set(profileId, listener);
		deps.session(browserProfilePartition(profileId)).cookies.on("changed", listener);
	};

	return {
		async setHosts(hostIds) {
			const added = hostIds.filter((hostId) => !hosts.has(hostId));
			hosts = new Set(hostIds);
			if (hosts.size === 0) return;
			const copies: Array<Promise<void>> = [];
			for (const profileId of deps.profileIds()) {
				const fresh = !listeners.has(profileId);
				if (fresh) listen(profileId);
				for (const hostId of fresh ? hostIds : added) {
					const copied = copy(profileId, hostId);
					initial.add(copied);
					void copied.finally(() => initial.delete(copied));
					copies.push(copied);
				}
			}
			await Promise.all(copies);
		},
		async ready() {
			await Promise.all(initial);
		},
		stop() {
			for (const [profileId, listener] of listeners) {
				deps.session(browserProfilePartition(profileId)).cookies.removeListener("changed", listener);
			}
			listeners.clear();
			hosts = new Set();
		},
	};
}
