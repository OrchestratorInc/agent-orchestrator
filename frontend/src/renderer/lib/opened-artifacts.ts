/**
 * When this person last opened each artifact in the app, by savedArtifactKey, so
 * pickers can list what they looked at last first. Kept on this computer only
 * (localStorage, under the app's ~/.ao/electron profile): a key and a time,
 * never a file's name, path contents or link token.
 */

import { isPathKey, savedKeysByPath, type SavedArtifactFile } from "./artifacts";

const STORAGE_KEY = "ao.artifacts.opened.v1";
/** How many opens are kept; the oldest goes first. */
export const MAX_OPENED_ARTIFACTS = 50;

type Stored = Record<string, string>;

function storage(): Storage | undefined {
	try {
		return typeof window === "undefined" ? undefined : window.localStorage;
	} catch {
		return undefined;
	}
}

/** Each artifact's last open, as epoch milliseconds, by savedArtifactKey; read one with artifactOpenedAt. */
export function readOpenedArtifacts(): ReadonlyMap<string, number> {
	try {
		// A refused or broken storage only loses the ordering hint.
		const raw = storage()?.getItem(STORAGE_KEY);
		if (!raw) return new Map();
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
		const opened = new Map<string, number>();
		for (const [key, value] of Object.entries(parsed as Stored)) {
			const time = typeof value === "string" ? Date.parse(value) : NaN;
			if (Number.isFinite(time)) opened.set(key, time);
		}
		return opened;
	} catch {
		return new Map();
	}
}

/** Records that the artifact with this key was opened now (or at `at`). */
export function recordArtifactOpened(key: string, at: Date = new Date()): void {
	const store = storage();
	if (!store || !key) return;
	const entries = [...readOpenedArtifacts()].filter(([existing]) => existing !== key);
	entries.push([key, at.getTime()]);
	write(store, entries);
}

/**
 * Moves opens saved by path to their artifact's ID, so a new file at an old
 * name does not take them. Returns whether any moved.
 */
export function moveOpenedToArtifactIds(files: readonly SavedArtifactFile[]): boolean {
	const store = storage();
	const opened = readOpenedArtifacts();
	if (!store || ![...opened.keys()].some(isPathKey)) return false;
	const byPath = savedKeysByPath(files);
	const moved = new Map<string, number>();
	let changed = false;
	for (const [key, time] of opened) {
		const saved = byPath.get(key) ?? key;
		if (saved !== key) changed = true;
		moved.set(saved, Math.max(time, moved.get(saved) ?? 0));
	}
	if (changed) write(store, [...moved]);
	return changed;
}

function write(store: Storage, entries: [string, number][]): void {
	const kept = entries.sort((left, right) => right[1] - left[1]).slice(0, MAX_OPENED_ARTIFACTS);
	try {
		store.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept.map(([entryKey, time]) => [entryKey, new Date(time).toISOString()]))));
	} catch {
		// A full or refused storage only loses the ordering hint.
	}
}
