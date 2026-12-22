

const HOSTS_CHANGED_EVENT = "ao:remote-hosts-changed";
const HOST_CHECK_EVENT = "ao:remote-host-check";
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 10_000;
const NO_HOSTS: RemoteHost[] = [];

/**
 * The reason a connect failed, without Electron's "Error invoking remote
 * method '…': Error: " wrapper, so it can be shown to the user.
 */
export function connectErrorMessage(error: unknown): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return raw.replace(/^Error invoking remote method '[^']*':\s*/, "").replace(/^(?:[A-Za-z]*Error:\s*)+/, "").trim();
}

function sameHost(a: RemoteHost, b: RemoteHost): boolean {
	return a.hostId === b.hostId && a.label === b.label && a.url === b.url && a.status === b.status && a.failureReason === b.failureReason
		&& a.unreachable === b.unreachable && a.error === b.error;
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

export function requestRemoteHostsRefresh(): void {
	window.dispatchEvent(new Event(HOSTS_CHANGED_EVENT));
}

export function requestRemoteHostCheck(hostId: string): void {
	window.dispatchEvent(new CustomEvent<string>(HOST_CHECK_EVENT, { detail: hostId }));
}

export type RemoteHost = {
	hostId: string;
	label: string;
	url: string;
	status: "connecting" | "connected" | "offline";
	failureReason?: "unauthorized" | "incompatible";
	/** The last connect found nothing answering at the host's address. */
	unreachable?: boolean;
	/** Why the last connect failed, when it failed for another reason. */
	error?: string;
};

type RefreshOptions = {
	/**
	 * A background re-sync: a machine already known to be offline stays shown as
	 * offline, with its reason, while it is checked again, instead of flickering
	 * to "connecting" every sync. A refresh someone asked for shows "connecting".
	 */
	quiet?: boolean;
};

/**
 * listed: hosts holds the saved list, not the empty one before the first read.
 * settled: the host-list attempt has concluded — disabled, signed out, or
 * listed. Consumers that must wait for remote workspace data (the session
 * deep-link gate) settle on this instead of restating the enable rule, so the
 * two can never drift apart.
 */
export function useRemoteHosts(): { hosts: RemoteHost[]; listed: boolean; settled: boolean; refresh: (options?: RefreshOptions) => Promise<void>; retryNow: () => Promise<void> } {
	return { hosts: NO_HOSTS, listed: false, settled: true, refresh: async () => {}, retryNow: async () => {} };
}
