import { listRemoteHosts } from "../lib/remote-host-list";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fitHostLabel } from "../../../../packages/shared/hosts/host-label";
import { appI18n } from "../i18n";
import { aoBridge } from "../lib/bridge";
import { adoptHostLabel, connectHost, connectedHosts, disconnectHost, showHostLabel, shownHostLabels, subscribeConnectedHosts } from "../lib/host-clients";
import { useCloudSession } from "../lib/cloud-session";
import { publishSavedRemoteHosts } from "../lib/saved-remote-hosts";
import { useSettings } from "./useSettings";
import { useUiStore } from "../stores/ui-store";
import { checksSayUnreachable, countFailedCheck, IDENTITY_CHANGED_MESSAGE, LOCAL_NOT_READY_MESSAGE, type FailedChecks } from "../../shared/remote-host-health";

const HOSTS_CHANGED_EVENT = "ao:remote-hosts-changed";
const HOST_CHECK_EVENT = "ao:remote-host-check";
const RETRY_TICK_MS = 500;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const HIDDEN_RETRY_MS = 30_000;
const ACCOUNT_SYNC_MS = 30_000;
const MISSED_CHECK_RETRY_MS = 3_000;
const CONNECTED_CHECK_MS = 10_000;
const NO_HOSTS: RemoteHost[] = [];

function isOfflineError(error: unknown): boolean {
	return error instanceof Error && error.message.endsWith(" is offline");
}

function isLocalNotReady(error: unknown): boolean {
	return error instanceof Error && error.message.endsWith(LOCAL_NOT_READY_MESSAGE);
}

function isUnlinked(error: unknown): boolean {
	return error instanceof Error && error.message.endsWith(" is unlinked");
}

function failureReasonOf(error: unknown): RemoteHost["failureReason"] {
	if (isUnlinked(error) || (error instanceof Error && error.message.endsWith(" is unauthorized"))) return "unauthorized";
	if (error instanceof Error && error.message.endsWith(" is incompatible")) return "incompatible";
	return undefined;
}

/** The host itself was refused. Other errors, such as an edit during the check, say nothing about it. */
function isRefusal(error: unknown): boolean {
	return failureReasonOf(error) !== undefined || (error instanceof Error && error.message.endsWith(IDENTITY_CHANGED_MESSAGE));
}

/**
 * The reason a connect failed, without Electron's "Error invoking remote
 * method '…': Error: " wrapper, so it can be shown to the user.
 */
export function connectErrorMessage(error: unknown): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return raw.replace(/^Error invoking remote method '[^']*':\s*/, "").replace(/^(?:[A-Za-z]*Error:\s*)+/, "").trim();
}

function sameHost(a: RemoteHost, b: RemoteHost): boolean {
	return a.hostId === b.hostId && a.label === b.label && a.url === b.url && a.status === b.status && a.failureReason === b.failureReason && a.unlinked === b.unlinked
		&& a.unreachable === b.unreachable && a.error === b.error && a.missedCheck === b.missedCheck
		&& a.cantReach === b.cantReach && a.wasConnected === b.wasConnected && a.localNotReady === b.localNotReady;
}

/**
 * `next`, keeping each host and the list itself from `previous` where nothing
 * changed. An offline machine is retried every few seconds and every attempt
 * rebuilt the list, so the shell, the sidebar and every reader of its context
 * re-rendered each time although the machine was still offline.
 */
export function keepUnchangedHosts(previous: RemoteHost[], next: RemoteHost[]): RemoteHost[] {
	let changed = previous.length !== next.length;
	const kept = next.map((host, index) => {
		const before = previous[index];
		if (before && sameHost(before, host)) return before;
		changed = true;
		return host;
	});
	return changed ? kept : previous;
}

export function retryDelayMs(attempt: number, random = Math.random()): number {
	const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt);
	return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

type RetrySchedule = Map<string, { attempt: number; at: number }>;

function scheduleRetry(retries: RetrySchedule, hostId: string): void {
	const attempt = (retries.get(hostId)?.attempt ?? -1) + 1;
	retries.set(hostId, { attempt, at: Date.now() + (document.hidden ? HIDDEN_RETRY_MS : retryDelayMs(attempt)) });
}

export function requestRemoteHostsRefresh(): void {
	window.dispatchEvent(new Event(HOSTS_CHANGED_EVENT));
}

export function requestRemoteHostCheck(hostId: string): void {
	window.dispatchEvent(new CustomEvent<string>(HOST_CHECK_EVENT, { detail: hostId }));
}

const HEALTH_ERRORS = {
	offline: "remote.hostOffline",
	unauthorized: "remote.hostUnauthorized",
	"not-a-daemon": "remote.hostNotDaemon",
	incompatible: "remote.hostIncompatible",
} as const;

let renames = 0;
const latestRename = new Map<string, number>();
const unsettledRenames = new Map<string, { id: number; label: string }[]>();
const renamesSettledListeners = new Set<() => void>();
const renameChains = new Map<string, Set<string>>();
/** Saved renames by host id, with the names the machine had along the way: the next list showing none of them ends the shown one. */
const savedRenames = new Map<string, ReadonlySet<string>>();

/**
 * Renames a machine as Settings does: on the account when it is listed there,
 * so every device shows the name, else on this computer only. The new name
 * shows everywhere at once; a failure puts the old one back and says so.
 */
export async function renameRemoteHost(host: Pick<RemoteHost, "hostId" | "label" | "url">, name: string): Promise<boolean> {
	const label = fitHostLabel(name);
	if (!label || label === host.label) return false;
	const id = ++renames;
	latestRename.set(host.hostId, id);
	if (!unsettledRenames.has(host.hostId)) renameChains.set(host.hostId, new Set([host.label]));
	const chain = renameChains.get(host.hostId) ?? new Set([host.label]);
	chain.add(label);
	unsettledRenames.set(host.hostId, [...unsettledRenames.get(host.hostId) ?? [], { id, label }]);
	savedRenames.delete(host.hostId);
	showHostLabel(host.hostId, label);
	const settle = () => {
		const rest = (unsettledRenames.get(host.hostId) ?? []).filter((entry) => entry.id !== id);
		if (rest.length) unsettledRenames.set(host.hostId, rest);
		else {
			unsettledRenames.delete(host.hostId);
			renameChains.delete(host.hostId);
			for (const listener of renamesSettledListeners) listener();
		}
		return rest.at(-1);
	};
	try {
		if (!await aoBridge.remotes.rename(host.url, label)) {
			const health = await aoBridge.remotes.update(host.url, { label });
			if (health !== "online") throw new Error(appI18n.t(HEALTH_ERRORS[health]));
			await disconnectHost(host.hostId);
		}
		settle();
		if (latestRename.get(host.hostId) === id) savedRenames.set(host.hostId, new Set([...chain].filter((name) => name !== label)));
		requestRemoteHostsRefresh();
		return true;
	} catch (error) {
		const pending = settle();
		if (latestRename.get(host.hostId) === id) {
			if (pending) latestRename.set(host.hostId, pending.id);
			showHostLabel(host.hostId, pending?.label);
			useUiStore.getState().showGlobalToast(appI18n.t("shell.renameFailed", { name: label }), connectErrorMessage(error) || undefined, "error");
		}
		return false;
	}
}

export type RemoteHost = {
	hostId: string;
	label: string;
	url: string;
	status: "connecting" | "connected" | "offline";
	failureReason?: "unauthorized" | "incompatible";
	/** Refused because it was signed out of this account, or unlinked from it. */
	unlinked?: true;
	/** The last connect found nothing answering at the host's address. */
	unreachable?: boolean;
	/** Why the last connect failed, when it failed for another reason. */
	error?: string;
	/** Still connected, but its last check went unanswered. answering: the connection carried traffic lately. silent: it did not. */
	missedCheck?: "answering" | "silent";
	/** Not connected, and its checks went unanswered for long enough to say it can't be reached. It is still retried. */
	cantReach?: true;
	/** Not connected now, but it was since the app started. */
	wasConnected?: true;
	/** Orchestrator on this computer was not ready to check it, which says nothing about the host. */
	localNotReady?: true;
};

type SavedHost = Pick<RemoteHost, "hostId" | "url">;

type RefreshOptions = {
	/**
	 * A background re-sync: a machine already known to be offline stays shown as
	 * offline, with its reason, while it is checked again, instead of flickering
	 * to "connecting" every sync. A refresh someone asked for shows "connecting".
	 */
	quiet?: boolean;
	/** Keeps a connect already under way to the same address instead of starting it over. */
	join?: boolean;
};

/**
 * listed: hosts holds the saved list, not the empty one before the first read.
 * settled: the host-list attempt has concluded — disabled, listed, or failed
 * while signed out. Consumers that must wait for remote workspace data (the session
 * deep-link gate) settle on this instead of restating the enable rule, so the
 * two can never drift apart.
 */
export function useRemoteHosts(): { hosts: RemoteHost[]; listed: boolean; settled: boolean; refresh: (options?: RefreshOptions) => Promise<void>; retryNow: () => Promise<void> } {
	const remoteHostsEnabled = useUiStore((state) => state.remoteHosts);
	const { status, session } = useCloudSession();
	const accountId = session?.user.id ?? "";
	const { settings } = useSettings();
	const cloudBaseUrl = settings?.cloudControlPlaneUrl ?? "";
	const enabled = remoteHostsEnabled && status !== "loading";
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;
	const accountRef = useRef(accountId);
	accountRef.current = accountId;
	const previousAccount = useRef(accountId);
	const [hosts, setHosts] = useState<RemoteHost[]>([]);
	const [listed, setListed] = useState(false);
	const listedRef = useRef(listed);
	listedRef.current = listed;
	const [listFailed, setListFailed] = useState(false);
	const hostsRef = useRef(hosts);
	hostsRef.current = hosts;
	const retries = useRef<RetrySchedule>(new Map());
	const inFlight = useRef(new Set<string>());
	const savedHostUrls = useRef(new Map<string, string>());
	const refreshGeneration = useRef(0);
	/** Ends the connects under way: another account, or machines turned off. */
	const connectEpoch = useRef(0);
	const latestAttempt = useRef(new Map<string, number>());
	const failedChecks = useRef(new Map<string, FailedChecks>());
	const everConnected = useRef(new Set<string>());
	const lastCheckedAt = useRef(new Map<string, number>());
	const lastPassed = useRef(new Map<string, number>());
	const refusals = useRef(new Map<string, unknown>());
	const running = useRef(new Map<string, { url: string; connected: Promise<boolean> }>());

	const connectOnce = useCallback(async (saved: SavedHost, epoch: number, account: string): Promise<boolean> => {
		const id = (latestAttempt.current.get(saved.hostId) ?? 0) + 1;
		latestAttempt.current.set(saved.hostId, id);
		lastCheckedAt.current.set(saved.hostId, Date.now());
		const current = () => enabledRef.current && accountRef.current === account && connectEpoch.current === epoch
			&& latestAttempt.current.get(saved.hostId) === id;
		const shouldAdopt = () => current() && savedHostUrls.current.get(saved.hostId) === saved.url;
		const settle = (change: Partial<RemoteHost>) => setHosts((list) => keepUnchangedHosts(list, list.map((host) => {
			if (host.hostId !== saved.hostId || host.url !== saved.url) return host;
			// The last attempt's reasons go; only this attempt's stay.
			const { failureReason: _reason, unlinked: _unlinked, unreachable: _unreachable, error: _error, missedCheck: _missed, cantReach: _cantReach, wasConnected: _was, localNotReady: _local, ...rest } = host;
			return { ...rest, ...change };
		})));
		const live = () => hostsRef.current.some((host) => host.hostId === saved.hostId && host.url === saved.url && host.status === "connected")
			&& connectedHosts().includes(saved.hostId);
		const showMissedCheck = (missedCheck: "answering" | "silent") => {
			retries.current.set(saved.hostId, { attempt: -1, at: Date.now() + MISSED_CHECK_RETRY_MS });
			settle({ status: "connected", missedCheck });
		};
		// Overlapped by a newer check that has not passed: its failure still shows, but only the newer one may disconnect.
		const overlapped = () => !current() && enabledRef.current && accountRef.current === account
			&& savedHostUrls.current.get(saved.hostId) === saved.url && (lastPassed.current.get(saved.hostId) ?? 0) < id;
		const passed = () => {
			lastPassed.current.set(saved.hostId, id);
			failedChecks.current.delete(saved.hostId);
			refusals.current.delete(saved.hostId);
		};
		try {
			const connected = await connectHost(saved.url, saved.hostId, shouldAdopt);
			if (!shouldAdopt()) {
				if (savedHostUrls.current.get(saved.hostId) !== saved.url) await aoBridge.remotes.disconnect(saved.url);
				else if (overlapped() && !connected.missedCheck) passed();
				else if (overlapped() && live()) showMissedCheck("answering");
				return false;
			}
			const refusal = refusals.current.get(saved.hostId);
			if (connected.missedCheck && refusal) throw refusal;
			failedChecks.current.delete(saved.hostId);
			everConnected.current.add(saved.hostId);
			if (connected.missedCheck) {
				showMissedCheck("answering");
				return true;
			}
			passed();
			retries.current.delete(saved.hostId);
			settle({ hostId: connected.hostId, status: "connected" });
			return true;
		} catch (caught) {
			const unanswered = isOfflineError(caught);
			if (unanswered && overlapped() && live()) {
				failedChecks.current.set(saved.hostId, countFailedCheck(failedChecks.current.get(saved.hostId)));
				showMissedCheck("silent");
				return false;
			}
			if (isRefusal(caught) && overlapped()) refusals.current.set(saved.hostId, caught);
			if (!current()) return false;
			// A refusal the newer check could not confirm or clear still counts.
			const refusal = refusals.current.get(saved.hostId);
			const error = unanswered ? refusal ?? caught : caught;
			refusals.current.delete(saved.hostId);
			const offline = isOfflineError(error);
			if (offline) failedChecks.current.set(saved.hostId, countFailedCheck(failedChecks.current.get(saved.hostId)));
			else failedChecks.current.delete(saved.hostId);
			const cantReach = checksSayUnreachable(failedChecks.current.get(saved.hostId));
			// Unanswered checks over a relay are not proof the host is gone, so a live connection outlasts several.
			if (offline && !cantReach && live()) {
				showMissedCheck("silent");
				return true;
			}
			const localNotReady = isLocalNotReady(error);
			if (unanswered || localNotReady || error === refusal) scheduleRetry(retries.current, saved.hostId);
			else retries.current.delete(saved.hostId);
			// A failed reconnect must not leave the old proxy marked connected.
			try { await disconnectHost(saved.hostId); } catch { /* Keep the offline state visible. */ }
			if (!current()) return false;
			const failureReason = failureReasonOf(error);
			const message = failureReason || offline || localNotReady ? "" : connectErrorMessage(error);
			settle({
				status: "offline",
				...(everConnected.current.has(saved.hostId) ? { wasConnected: true } : {}),
				...(failureReason ? { failureReason } : {}),
				...(isUnlinked(error) ? { unlinked: true } : {}),
				...(offline ? { unreachable: true } : {}),
				...(cantReach ? { cantReach: true } : {}),
				...(localNotReady ? { localNotReady: true } : {}),
				...(message ? { error: message } : {}),
			});
			return false;
		}
	}, []);
	const attempt = useCallback((saved: SavedHost, account: string): Promise<boolean> => {
		const entry = { url: saved.url, connected: connectOnce(saved, connectEpoch.current, account) };
		running.current.set(saved.hostId, entry);
		return entry.connected.finally(() => {
			if (running.current.get(saved.hostId) === entry) running.current.delete(saved.hostId);
		});
	}, [connectOnce]);

	const attemptOnce = useCallback((host: SavedHost) => {
		if (inFlight.current.has(host.hostId)) return Promise.resolve();
		inFlight.current.add(host.hostId);
		return attempt(host, accountRef.current).then(() => undefined).finally(() => inFlight.current.delete(host.hostId));
	}, [attempt]);

	const refresh = useCallback(async ({ quiet = false, join = false }: RefreshOptions = {}) => {
		if (!enabledRef.current) return;
		const generation = ++refreshGeneration.current;
		const current = () => enabledRef.current && accountRef.current === accountId && refreshGeneration.current === generation;
		const track = (saved: readonly SavedHost[]) => {
			for (const [hostId, url] of savedHostUrls.current) {
				if (saved.some((host) => host.hostId === hostId && host.url === url)) continue;
				failedChecks.current.delete(hostId);
				refusals.current.delete(hostId);
				retries.current.delete(hostId);
			}
			savedHostUrls.current = new Map(saved.map((host) => [host.hostId, host.url]));
		};
		const show = (saved: Awaited<ReturnType<typeof listRemoteHosts>>) => {
			track(saved);
			setHosts((previous) => keepUnchangedHosts(previous, saved.map((host): RemoteHost => {
				const before = previous.find((entry) => entry.hostId === host.hostId && entry.url === host.url);
				if (before?.status === "connected") return { ...host, status: "connected", ...(before.missedCheck ? { missedCheck: before.missedCheck } : {}) };
				if (quiet && before?.status === "offline") {
					return {
						...host, status: "offline",
						...(before.wasConnected ? { wasConnected: true } : {}),
						...(before.cantReach ? { cantReach: true } : {}),
						...(before.localNotReady ? { localNotReady: true } : {}),
						...(before.failureReason ? { failureReason: before.failureReason } : {}),
						...(before.unlinked ? { unlinked: true } : {}),
						...(before.unreachable ? { unreachable: true } : {}),
						...(before.error ? { error: before.error } : {}),
					};
				}
				return { ...host, status: "connecting", ...(everConnected.current.has(host.hostId) ? { wasConnected: true } : {}) };
			})));
		};
		const connect = async (host: SavedHost): Promise<boolean> => {
			const under = early.get(host.hostId) ?? (join ? running.current.get(host.hostId) : undefined);
			// One that fails may have used what this refresh replaced, so it is tried again.
			if (under?.url === host.url && await under.connected) return true;
			return current() && attempt(host, accountId);
		};
		let saved: Awaited<ReturnType<typeof listRemoteHosts>>;
		try { saved = await listRemoteHosts(); }
		catch (error) {
			if (accountId) throw error;
			if (current()) setListFailed(true);
			return;
		}
		const early = new Map<string, { url: string; connected: Promise<boolean> }>();
		if (cloudBaseUrl && accountId) {
			if (!listedRef.current && current()) {
				// The machines saved here connect while the account's list is read.
				show(saved);
				for (const host of saved) early.set(host.hostId, { url: host.url, connected: connect(host) });
			}
			try {
				await aoBridge.remotes.syncAccountHosts(accountId);
				saved = await listRemoteHosts();
			} catch { /* Cloud outage must not hide locally paired machines. */ }
		}
		if (!current()) return;
		// Before the disconnects, so a removed machine that connects meanwhile is let go too.
		track(saved);
		await Promise.all(connectedHosts().filter((hostId) => !saved.some((host) => host.hostId === hostId)).map(disconnectHost));
		if (!current()) return;
		show(saved);
		setListed(true);
		await Promise.all(saved.map(connect));
	}, [attempt, cloudBaseUrl, accountId]);

	const retryFailingNow = useCallback(() => {
		const due = hostsRef.current.filter((host) => (host.status === "offline" || host.missedCheck) && retries.current.has(host.hostId) && !inFlight.current.has(host.hostId));
		for (const host of due) retries.current.delete(host.hostId);
		return Promise.all(due.map(attemptOnce)).then(() => undefined);
	}, [attemptOnce]);
	const retryNow = useCallback(async () => {
		for (const retry of retries.current.values()) retry.attempt = -1;
		await refresh();
	}, [refresh]);

	useEffect(() => {
		if (previousAccount.current !== accountId) {
			previousAccount.current = accountId;
			refreshGeneration.current++;
			connectEpoch.current++;
			setHosts([]);
			setListed(false);
			setListFailed(false);
			failedChecks.current.clear();
			refusals.current.clear();
			everConnected.current.clear();
			for (const hostId of connectedHosts()) void disconnectHost(hostId);
		}
		if (enabled) {
			void refresh({ join: true });
			return;
		}
		refreshGeneration.current++;
		connectEpoch.current++;
		setHosts([]);
		setListed(false);
		setListFailed(false);
		retries.current.clear();
		failedChecks.current.clear();
		refusals.current.clear();
		everConnected.current.clear();
		savedHostUrls.current.clear();
		for (const hostId of connectedHosts()) void disconnectHost(hostId);
	}, [enabled, refresh]);
	useEffect(() => {
		if (!enabled) return;
		const timer = setInterval(() => {
			const now = Date.now();
			for (const host of hostsRef.current) {
				const retry = retries.current.get(host.hostId);
				if (retry && retry.at <= now && (host.status === "offline" || host.missedCheck)) void attemptOnce(host);
				else if (host.status === "connected" && !host.missedCheck && !document.hidden && now - (lastCheckedAt.current.get(host.hostId) ?? 0) >= CONNECTED_CHECK_MS) void attemptOnce(host);
			}
			const gone = (host: RemoteHost) => host.status === "offline" && !host.cantReach && checksSayUnreachable(failedChecks.current.get(host.hostId), now);
			if (hostsRef.current.some(gone)) setHosts((list) => list.map((host) => gone(host) ? { ...host, cantReach: true } : host));
		}, RETRY_TICK_MS);
		const onVisible = () => { if (!document.hidden) void retryFailingNow(); };
		const onOnline = () => { void retryFailingNow(); };
		const onCheck = (event: Event) => {
			const host = hostsRef.current.find((entry) => entry.hostId === (event as CustomEvent<string>).detail);
			if (host?.status === "connected") void attemptOnce(host);
		};
		window.addEventListener("focus", onVisible);
		document.addEventListener("visibilitychange", onVisible);
		window.addEventListener("online", onOnline);
		window.addEventListener(HOST_CHECK_EVENT, onCheck);
		return () => {
			clearInterval(timer);
			window.removeEventListener("focus", onVisible);
			document.removeEventListener("visibilitychange", onVisible);
			window.removeEventListener("online", onOnline);
			window.removeEventListener(HOST_CHECK_EVENT, onCheck);
		};
	}, [enabled, attemptOnce, retryFailingNow]);
	useEffect(() => {
		if (!enabled) return;
		const onChanged = () => { void refresh(); };
		window.addEventListener(HOSTS_CHANGED_EVENT, onChanged);
		return () => window.removeEventListener(HOSTS_CHANGED_EVENT, onChanged);
	}, [enabled, refresh]);
	useEffect(() => {
		if (!enabled || !cloudBaseUrl || !accountId) return;
		const timer = setInterval(() => { if (!document.hidden) void refresh({ quiet: true }); }, ACCOUNT_SYNC_MS);
		return () => clearInterval(timer);
	}, [enabled, cloudBaseUrl, accountId, refresh]);

	const shownLabels = useSyncExternalStore(subscribeConnectedHosts, shownHostLabels);
	const named = useMemo(() => {
		if (shownLabels.size === 0) return hosts;
		const next = hosts.map((host) => {
			const label = shownLabels.get(host.hostId);
			return label === undefined || label === host.label ? host : { ...host, label };
		});
		return next.some((host, index) => host !== hosts[index]) ? next : hosts;
	}, [hosts, shownLabels]);
	const [renamesSettled, setRenamesSettled] = useState(0);
	useEffect(() => {
		const bump = () => setRenamesSettled((count) => count + 1);
		renamesSettledListeners.add(bump);
		return () => { renamesSettledListeners.delete(bump); };
	}, []);
	// A rename's name stays shown until the saved list carries it, or a newer name once it is saved.
	useEffect(() => {
		for (const host of hosts) {
			if (unsettledRenames.has(host.hostId)) continue;
			const stale = savedRenames.get(host.hostId);
			if (shownLabels.get(host.hostId) !== host.label && (stale === undefined || stale.has(host.label))) continue;
			savedRenames.delete(host.hostId);
			adoptHostLabel(host.hostId, host.label);
		}
	}, [hosts, renamesSettled, shownLabels]);
	const visible = enabled ? named : NO_HOSTS;
	// Searching across machines reads which saved machines exist and which are
	// down from this snapshot, without starting connections of its own.
	useEffect(() => publishSavedRemoteHosts(visible), [visible]);

	return {
		hosts: visible,
		listed: enabled && listed,
		// Concluded, per the doc comment above.
		settled: !remoteHostsEnabled || listed || (status === "unauthenticated" && listFailed),
		refresh,
		retryNow,
	};
}
