import { fitHostLabel } from "../../shared/hosts/host-label";
import { clearPreviousAccount, getAccountAccessToken, loadAccount, loadPreviousAccount, type Account } from "./account";
import { ignoredAccountHosts, moveIgnoredAccountHosts, mutateAccountHosts } from "./accountHostPreferences";
import { endpointKindForHost } from "./connectionFields";
import { forgetPairedHost } from "./disconnect";
import { noteRequestAnswered } from "./answeredRequests";
import { endpointBaseUrl, type Endpoint } from "./endpoints";
import { loadHosts, saveHost, updateHost, type Host, type HostMetadata, type HostNaming } from "./hosts";
import { isQuickTunnelHost } from "./staleTunnel";
import { isAbortError, request } from "./request";

export { ignoreAccountHost, unignoreAccountHost } from "./accountHostPreferences";

const CONTROL_PLANE = (process.env.EXPO_PUBLIC_AO_CLOUD_API_BASE_URL || "https://api.aoagents.dev").replace(/\/$/, "");
type AccountHost = { hostId: string; label: string; url: string; token: string };

// Tunnels are a quick tunnel's name or AO Cloud's fixed address,
// h-<20 hex>.<zone>, over https (see isTunnelHost). Anything else, a custom
// domain included, is kept beside the pairing's tunnel rather than in its place.
function endpoint(raw: string): Endpoint | null {
	try {
		const url = new URL(raw);
		if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password) return null;
		return {
			kind: endpointKindForHost(url.hostname, url.protocol === "https:"),
			host: url.hostname,
			port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
			secure: url.protocol === "https:",
		};
	} catch { return null; }
}

let syncGeneration = 0;
let pendingSync: { accountId: string; controller: AbortController; promise: Promise<void> } | undefined;

export function cancelAccountHostSync(): void {
	syncGeneration++;
	pendingSync?.controller.abort();
	pendingSync = undefined;
}

/** Import only account-owned machines; never replace a manual pairing token. */
export function syncAccountHosts(account: Account): Promise<void> {
	if (pendingSync?.accountId === account.id) return pendingSync.promise;
	cancelAccountHostSync();
	const generation = syncGeneration;
	const controller = new AbortController();
	const current = async () => (await loadAccount())?.id === account.id && generation === syncGeneration;
	const promise = (async () => {
		if (await current()) await performSync(account, controller.signal, current);
	})().catch((error: unknown) => {
		// Cancelled (sign-out, the app leaving the foreground): not a failure.
		if (controller.signal.aborted && isAbortError(error)) return;
		throw error;
	}).finally(() => {
		if (pendingSync?.promise === promise) pendingSync = undefined;
	});
	pendingSync = { accountId: account.id, controller, promise };
	return promise;
}

/** Sends a new name, marked for its account when it was saved, now. */
export async function shareHostName(): Promise<void> {
	const account = await loadAccount();
	if (!account) return;
	// A sync already running may have read the names before this one was saved.
	const running = pendingSync;
	if (running?.accountId === account.id) {
		await running.promise.catch(() => {});
		if (running.controller.signal.aborted) return;
	}
	await syncAccountHosts(account);
}

/** The latest rename wins: one waiting on this phone, else one made on the account since the last sync. */
function syncedName(existing: HostMetadata | undefined, listed: string, accountId: string): HostNaming {
	const label = listed.trim();
	if (!existing) return { name: label || listed, accountLabel: label || undefined };
	if (!label) return { name: existing.name, accountLabel: existing.accountLabel, nameUnsentTo: existing.nameUnsentTo };
	if (existing.nameUnsentTo === accountId) {
		return { name: existing.name, accountLabel: label, nameUnsentTo: fitHostLabel(existing.name) === label ? undefined : accountId };
	}
	// Without a tracked label, only an account machine's name may be a stale copy.
	const renamed = fitHostLabel(existing.name) !== label &&
		(existing.accountLabel === undefined ? Boolean(existing.accountUserId) : existing.accountLabel !== label);
	return renamed ? { name: label, accountLabel: label, nameUnsentTo: undefined } : { name: existing.name, accountLabel: label, nameUnsentTo: existing.nameUnsentTo };
}

async function syncFetch(url: string, init: RequestInit, timeoutMs: number, signal: AbortSignal): Promise<{ ok: boolean; status: number; body: unknown }> {
	const startedAt = Date.now();
	// Cancellation and the timeout cover reading the body too.
	return request(url, { ...init, timeoutMs, signal }, async (response) => {
		noteRequestAnswered(startedAt);
		const body: unknown = response.ok && init.method !== "PUT" ? await response.json() : undefined;
		return { ok: response.ok, status: response.status, body };
	});
}

// A session from the previous WorkOS environment tagged this phone's account
// machines with that environment's user ID. The control plane links both users
// to one AO account, so the listing still has those machines: retag them in
// place, keeping the phone's name, icon and endpoints, and carry the hidden set
// over. Otherwise the stale-ID cleanup below would unpair every one of them and
// re-import them without their local preferences. Only the same email counts
// as the same person.
async function adoptPreviousAccount(account: Account, listed: Set<string>, current: () => Promise<boolean>): Promise<void> {
	const previous = await loadPreviousAccount();
	if (!previous || previous.id === account.id) return;
	if (previous.email.trim().toLowerCase() === account.email.trim().toLowerCase()) {
		const adopted = await mutateAccountHosts(async () => {
			if (!await current()) return false;
			await moveIgnoredAccountHosts(previous.id, account.id);
			for (const host of await loadHosts()) {
				if (host.accountUserId === previous.id && listed.has(host.id)) await saveHost({ ...host, accountUserId: account.id, nameUnsentTo: host.nameUnsentTo && account.id });
			}
			return true;
		});
		if (!adopted) return;
	}
	await clearPreviousAccount(previous.id);
}

async function performSync(account: Account, signal: AbortSignal, current: () => Promise<boolean>): Promise<void> {
	const access = await getAccountAccessToken();
	if (!access || !await current()) return;
	const response = await syncFetch(`${CONTROL_PLANE}/api/cloud/v1/me/hosts`, {
		headers: { Authorization: `Bearer ${access}`, Accept: "application/json" },
	}, 10_000, signal);
	if (!response.ok) throw new Error(`Could not load your account's machines (${response.status}).`);
	const { hosts, hostKeys } = response.body as { hosts: AccountHost[]; hostKeys?: boolean };
	if (!await current()) return;
	await adoptPreviousAccount(account, new Set(hosts.map((item) => item.hostId)), current);
	if (!await current()) return;
	const paired = await loadHosts();
	for (const manual of paired.filter((host) => !host.accountUserId && host.id && !hosts.some((item) => item.hostId === host.id))) {
		for (const address of manual.endpoints) {
			if (!await current()) return;
			if ((await ignoredAccountHosts(account.id)).has(manual.id)) break;
			try {
				const base = endpointBaseUrl(address);
				const identity = await syncFetch(`${base}/api/v1/identity`, {}, 5_000, signal);
				if (!identity.ok) continue;
				const found = identity.body as { hostId?: string };
				if (found.hostId !== manual.id) continue;
				if (!await current() || (await ignoredAccountHosts(account.id)).has(manual.id)) break;
				const claim = await syncFetch(`${base}/api/v1/remote-host/account-token`, {
					method: "POST", headers: { Authorization: `Bearer ${manual.token}`, "X-AO-Expected-Host-ID": manual.id, "X-AO-Account-ID": account.id },
				}, 5_000, signal);
				if (!claim.ok) continue;
				const issued = claim.body as { hostId?: string; token?: string; hostKey?: string };
				if (issued.hostId !== manual.id || !/^[0-9a-f]{64}$/.test(issued.token ?? "")) continue;
				const item = { hostId: manual.id, label: fitHostLabel(manual.name), url: base, token: issued.token! };
				if (!await current() || (await ignoredAccountHosts(account.id)).has(manual.id)) break;
				const saved = await syncFetch(`${CONTROL_PLANE}/api/cloud/v1/me/hosts/${encodeURIComponent(manual.id)}`, {
					method: "PUT", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
					// The machine's host key, only where AO Cloud says it takes one: it then needs the machine's own signature.
					body: JSON.stringify({ label: item.label, url: item.url, token: item.token, hostKey: hostKeys === true ? issued.hostKey : undefined }),
				}, 10_000, signal);
				if (saved.ok) hosts.push(item);
				break;
			} catch { /* This endpoint may be offline; another endpoint can work. */ }
		}
	}
	if (!await current()) return;
	const ignored = await ignoredAccountHosts(account.id);
	const visible = hosts.filter((item) => !ignored.has(item.hostId));
	const ids = new Set(visible.map((item) => item.hostId));
	for (const old of await loadHosts()) {
		if (!await current()) return;
		if (old.accountUserId && (old.accountUserId !== account.id || !ids.has(old.id))) await forgetPairedHost(old, { ignoreAccount: false });
	}
	for (const unsent of await loadHosts()) {
		const item = visible.find((candidate) => candidate.hostId === unsent.id);
		const label = fitHostLabel(unsent.name);
		if (!item || unsent.nameUnsentTo !== account.id || !label || label === item.label.trim()) continue;
		if (!await current()) return;
		try {
			// A changed token would make AO Cloud replace the machine's tunnel.
			const saved = await syncFetch(`${CONTROL_PLANE}/api/cloud/v1/me/hosts/${encodeURIComponent(item.hostId)}`, {
				method: "PUT", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
				body: JSON.stringify({ label, url: item.url, token: item.token }),
			}, 10_000, signal);
			if (saved.ok) item.label = label;
		} catch { /* The name stays queued for the next sync. */ }
	}
	for (const item of visible) {
		await mutateAccountHosts(async () => {
			if (!await current() || (await ignoredAccountHosts(account.id)).has(item.hostId)) return;
			const address = endpoint(item.url);
			if (!address || !/^h_[0-9a-f-]{36}$/.test(item.hostId) || !/^[0-9a-f]{64}$/.test(item.token)) return;
			const existing = (await loadHosts()).find((host) => host.id === item.hostId);
			if (!await current()) return;
			const namingOf = (saved: HostMetadata | undefined) => syncedName(saved, item.label, account.id);
			const naming = namingOf(existing);
			const nameCurrent = !!existing && existing.name === naming.name && existing.accountLabel === naming.accountLabel && existing.nameUnsentTo === naming.nameUnsentTo;
			if (existing && !existing.accountUserId) {
				// Keep the original pairing password and private-network endpoints,
				// but accept the host's newly published quick-tunnel address. A
				// fixed address goes beside the pairing's tunnel, not in its place:
				// a listing the machine no longer updates, after a new password or
				// a link to another account, keeps a fixed address nothing serves.
				const endpointsOf = (saved: HostMetadata) => [address, ...saved.endpoints.filter((candidate) =>
					address.kind === "tunnel" && isQuickTunnelHost(address.host) ? candidate.kind !== "tunnel" : JSON.stringify(candidate) !== JSON.stringify(address))];
				if (!nameCurrent || JSON.stringify(endpointsOf(existing)) !== JSON.stringify(existing.endpoints)) {
					await updateHost(item.hostId, (saved) => ({ ...namingOf(saved), endpoints: endpointsOf(saved) }));
				}
				return;
			}
			// Connecting saves the machine's advertised routes beside the listed
			// address. Keep them while that address is still one of them: resetting
			// to the listed address alone restarted the connection on every sync.
			const routesCurrent = !!existing && existing.accountUserId === account.id && existing.token === item.token &&
				existing.endpoints.some((candidate) => JSON.stringify(candidate) === JSON.stringify(address));
			if (routesCurrent) {
				if (!nameCurrent) await updateHost(item.hostId, namingOf);
				return;
			}
			await saveHost({
				// The icon is a phone preference and survives rotated credentials and routes.
				id: item.hostId, ...naming, platform: existing?.platform ?? "unknown",
				appearance: existing?.appearance,
				endpoints: [address], token: item.token,
				lastConnected: existing?.lastConnected ?? 0,
				accountUserId: account.id,
			} satisfies Host, namingOf);
		});
	}
}

export async function clearAccountHosts(): Promise<void> {
	cancelAccountHostSync();
	await mutateAccountHosts(async () => {});
	for (const host of await loadHosts()) if (host.accountUserId) await forgetPairedHost(host, { ignoreAccount: false });
}
