import type { HostId } from "./hosts";

/**
 * The saved remote AO machines and whether each is connected, as the shell's
 * useRemoteHosts last saw them.
 *
 * useRemoteHosts owns connecting (and reconnecting) to every saved machine and
 * runs once, in the shell. Anything else that only needs to know which saved
 * machines exist and which are down reads this snapshot instead of calling the
 * hook again, which would start a second set of connections.
 */
export type SavedRemoteHost = {
	hostId: HostId;
	label: string;
	status: "connecting" | "connected" | "offline";
	/** Why its connection ended, when the machine said: a refused password or an AO this desktop cannot talk to. */
	failureReason?: "unauthorized" | "incompatible";
	/** Refused because it was signed out of this account, or unlinked from it. */
	unlinked?: true;
	/** The last connect found nothing answering at its address. */
	unreachable?: boolean;
	/** What went wrong on the last connect, when it fits none of the reasons above. */
	error?: string;
	/** Orchestrator on this computer was not ready to check it. */
	localNotReady?: true;
	/** Still connected, but its last check went unanswered: while the connection still carried traffic, or in silence. */
	missedCheck?: "answering" | "silent";
};

const listeners = new Set<() => void>();
let snapshot: readonly SavedRemoteHost[] = [];

export function savedRemoteHosts(): readonly SavedRemoteHost[] {
	return snapshot;
}

export function subscribeSavedRemoteHosts(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Replaces the snapshot; listeners hear only about a real change. */
export function publishSavedRemoteHosts(hosts: readonly SavedRemoteHost[]): void {
	const same = hosts.length === snapshot.length && hosts.every((host, index) => {
		const previous = snapshot[index];
		return previous?.hostId === host.hostId && previous.label === host.label && previous.status === host.status
			&& previous.failureReason === host.failureReason && previous.unlinked === host.unlinked && Boolean(previous.unreachable) === Boolean(host.unreachable) && previous.error === host.error && previous.localNotReady === host.localNotReady && previous.missedCheck === host.missedCheck;
	});
	if (same) return;
	snapshot = hosts.map(({ hostId, label, status, failureReason, unlinked, unreachable, error, localNotReady, missedCheck }) => ({
		hostId, label, status, ...(failureReason ? { failureReason } : {}), ...(unlinked ? { unlinked } : {}), ...(unreachable ? { unreachable: true } : {}), ...(error ? { error } : {}), ...(localNotReady ? { localNotReady } : {}), ...(missedCheck ? { missedCheck } : {}),
	}));
	for (const listener of listeners) listener();
}
