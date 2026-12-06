import { useSyncExternalStore } from "react";

/**
 * How a local session's diffs read: the Files review's view menu writes these
 * and every local diff follows them. Remembered on this machine.
 */
export type DiffViewOptions = {
	/** Off, a long line stays on one line and its file scrolls sideways. */
	wrap: boolean;
	/** Marks the words that changed inside a changed line. */
	words: boolean;
	/** Leaves out changes that are only spaces or tabs. */
	ignoreWhitespace: boolean;
	/** Draws settled review threads on their lines too, not just open ones. */
	resolvedComments: boolean;
};

const STORAGE_KEY = "ao.files.viewOptions";
export const DEFAULT_DIFF_VIEW_OPTIONS: DiffViewOptions = { wrap: false, words: true, ignoreWhitespace: false, resolvedComments: false };

function read(): DiffViewOptions {
	try {
		const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<Record<keyof DiffViewOptions, unknown>> | null;
		const next = { ...DEFAULT_DIFF_VIEW_OPTIONS };
		for (const key of Object.keys(next) as (keyof DiffViewOptions)[]) {
			const value = saved?.[key];
			if (typeof value === "boolean") next[key] = value;
		}
		return next;
	} catch {
		return DEFAULT_DIFF_VIEW_OPTIONS;
	}
}

let current: DiffViewOptions | undefined;
const listeners = new Set<() => void>();

function snapshot(): DiffViewOptions {
	current ??= read();
	return current;
}

export function setDiffViewOption<K extends keyof DiffViewOptions>(key: K, value: DiffViewOptions[K]): void {
	current = { ...snapshot(), [key]: value };
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
	} catch {
		// The choice still holds until the window closes.
	}
	for (const listener of listeners) listener();
}

/** Drops what was read, so a test starts from storage again. */
export function resetDiffViewOptionsForTests(): void {
	current = undefined;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useDiffViewOptions(): DiffViewOptions {
	return useSyncExternalStore(subscribe, snapshot);
}
