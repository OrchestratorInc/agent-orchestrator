import { create } from "zustand";
import {
	isRecentStorageKey,
	readRecent,
	removeRecent,
	serializeRecent,
	upsertRecent,
	type RecentSharedArtifact,
} from "../lib/recently-opened-artifacts";

type RecentlyOpenedState = {
	/** The signed-in account's storage key (recentStorageKey); null while signed out. */
	key: string | null;
	/** That account's opened links, newest first. */
	entries: RecentSharedArtifact[];
	/** Reads an account's list; null shows none. */
	load: (key: string | null) => void;
	/**
	 * Saves an opened link to the account `key` names, which is the account it
	 * was opened for: one signed out or switched since keeps its own list.
	 * Returns what changed, or null when nothing could be saved.
	 */
	record: (key: string | null, entry: RecentSharedArtifact) => { added: boolean; evicted: boolean } | null;
	/** Removes one link; false, with the list as it was, when that could not be saved. */
	remove: (linkId: string) => boolean;
	/** Removes these links (the ones shown), keeping any others; returns how many left: none when that could not be saved. */
	clear: (linkIds: ReadonlySet<string>) => number;
};

function readStored(key: string): RecentSharedArtifact[] {
	try {
		return readRecent(window.localStorage.getItem(key));
	} catch {
		return [];
	}
}

/** Whether the list was saved: storage can be full or unavailable. */
function writeStored(key: string, entries: readonly RecentSharedArtifact[]): boolean {
	try {
		if (entries.length === 0) window.localStorage.removeItem(key);
		else window.localStorage.setItem(key, serializeRecent(entries));
		return true;
	} catch {
		return false;
	}
}

/**
 * The links someone else published that this person opened in the app, per
 * account, kept in this renderer's local storage (under ~/.ao/electron). Each
 * write reads the stored list first, so another window's opens are kept.
 */
export const useRecentlyOpenedStore = create<RecentlyOpenedState>((set, get) => ({
	key: null,
	entries: [],
	load: (key) => set({ key, entries: key ? readStored(key) : [] }),
	record: (key, entry) => {
		if (!key) return null;
		const result = upsertRecent(readStored(key), entry);
		if (!writeStored(key, result.entries)) return null;
		if (get().key === key) set({ entries: result.entries });
		return { added: result.added, evicted: result.evicted };
	},
	remove: (linkId) => {
		const { key } = get();
		if (!key) return false;
		const entries = removeRecent(readStored(key), linkId);
		if (!writeStored(key, entries)) return false;
		set({ entries });
		return true;
	},
	clear: (linkIds) => {
		const { key } = get();
		if (!key) return 0;
		const stored = readStored(key);
		const entries = stored.filter((entry) => !linkIds.has(entry.linkId));
		if (!writeStored(key, entries)) return 0;
		set({ entries });
		return stored.length - entries.length;
	},
}));

/** Another window changed a list: read this account's again. */
if (typeof window !== "undefined") {
	window.addEventListener("storage", (event) => {
		if (!isRecentStorageKey(event.key)) return;
		const { key } = useRecentlyOpenedStore.getState();
		if (key && (event.key === null || event.key === key)) useRecentlyOpenedStore.setState({ entries: readStored(key) });
	});
}
