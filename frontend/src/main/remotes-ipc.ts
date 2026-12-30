import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { probeRemote, type RemoteHealth } from "./remote-request";
import {
	applyRemoteChanges,
	readRemotes,
	removeRemote,
	updateRemote,
	type RemoteChanges,
	type RemoteEntry,
} from "./remotes-store";

// What the renderer is allowed to see. The password stays in the main process.
export type LendState = "connected" | "unreachable";

export type RemoteHostView = {
	hostId: string;
	label: string;
	url: string;
	lend?: { browser?: boolean; screen?: boolean; movedTo?: { name: string; at: string }; state?: LendState };
};

export function toHostViews(entries: RemoteEntry[], lendState: (hostId: string) => LendState | undefined = () => undefined): RemoteHostView[] {
	return entries.map(({ hostId, label, url, lend }) => {
		const state = lend?.browser || lend?.screen ? lendState(hostId ?? "") : undefined;
		return { hostId: hostId ?? "", label, url, ...(lend ? { lend: { ...lend, ...(state ? { state } : {}) } } : {}) };
	});
}

export async function findRemote(path: string, url: string, hostId?: string): Promise<RemoteEntry> {
	const entry = (await readRemotes(path)).find((candidate) => candidate.url === url && (!hostId || candidate.hostId === hostId));
	if (!entry) throw new AoError("SAVED_REMOTE_NOT_FOUND", "no saved host for this address");
	return entry;
}

// Whatever is serving this url must stop: after an edit it holds a stale
// address or password, after a removal it is an open door with no doorman.
// Called unconditionally — dropping a host that was never connected is a no-op.
type Disconnect = (url: string) => Promise<void>;

/**
 * Edit a saved host in place. Probes before saving exactly as adding does — an
 * edit is how a host gets fixed, and one that lands somewhere unreachable only
 * looks fixed.
 */
export async function updateSavedRemote(
	path: string,
	url: string,
	changes: RemoteChanges,
	disconnect: Disconnect,
	probe: (entry: RemoteEntry) => Promise<RemoteHealth> = probeRemote,
	commit: (write: () => Promise<void>) => Promise<void> = (write) => write(),
): Promise<RemoteHealth> {
	const health = await probe(applyRemoteChanges(await findRemote(path, url), changes));
	if (health !== "online") return health;
	await commit(async () => {
		await updateRemote(path, url, changes);
		await disconnect(url);
	});
	return health;
}

/** Forget a saved host. */
export async function removeSavedRemote(path: string, url: string, disconnect: Disconnect): Promise<void> {
	await removeRemote(path, url);
	await disconnect(url);
}
