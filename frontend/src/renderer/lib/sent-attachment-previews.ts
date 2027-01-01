/**
 * In-memory copies of files the user just sent, by staged path.
 *
 * A sent message names its files by their staged workspace path, so its tiles
 * read them back from the daemon. Right after a send that read is still in
 * flight, and the tiles drew empty under a bubble that was already there. The
 * composer holds the bytes when it sends, so it leaves an object URL here and
 * the tiles show that first: the local echo, the steer row, the queued row and
 * the daemon's own message that replaces them all draw the same picture at once.
 *
 * An entry stops being handed out after a few minutes, long enough for the
 * daemon's copy to replace the echo, and its URL is revoked once no mounted
 * tile still shows it. A tile keeps the URL it mounted with, so nothing reloads
 * or flickers under the reader; one mounted later reads the daemon's copy. A
 * local copy that fails to draw, or was revoked before its tile could hold it,
 * hands the tile over to the daemon's copy too.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

/** How long a new tile is given the local copy. */
const HANDOUT_MS = 5 * 60_000;
/** The most bytes kept at once; the oldest entries go first past it. */
const MAX_HELD_BYTES = 256 * 1024 * 1024;
/** Base64 bigger than this is not decoded on the send path; the daemon's copy is used. */
const MAX_DECODE_CHARS = 24 * 1024 * 1024;

type Entry = {
	id: string;
	url: string;
	bytes: number;
	users: number;
	retired: boolean;
	/** Every key it is handed out under; one file can show in two places, such as a new chat's page and then its session. */
	keys: Set<string>;
	/** The bytes it was made from, so the same file registered again shares this URL instead of loading anew. */
	blob: Blob;
	timer?: ReturnType<typeof setTimeout>;
};

const entries = new Map<string, Entry>();
let nextEntryId = 0;

/**
 * A scoped entry belongs to one session's tiles. A new chat's files are named
 * attachment-1.png, attachment-2.png… in every session, so they are kept per
 * session; staged chat files have unique names and stay unscoped.
 */
function entryKey(path: string, scope?: string): string {
	return scope === undefined ? path : `${scope}\u0000${path}`;
}

export type SentAttachmentSource = {
	path: string;
	mimeType: string;
	bytes: number;
	/** The picked file, when the composer still has it: no copy is made. */
	file?: Blob;
	/** Base64 without the data: prefix, when the file itself is gone. */
	data?: string;
};

/** The bytes of a file the composer holds as base64, or undefined when too big to decode on the send path. */
export function decodeSentAttachment(data: string, mimeType: string): Blob | undefined {
	if (data.length > MAX_DECODE_CHARS) return undefined;
	try {
		const binary = atob(data);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
		return new Blob([bytes], { type: mimeType });
	} catch {
		return undefined;
	}
}

function drop(entry: Entry): void {
	if (entry.timer !== undefined) clearTimeout(entry.timer);
	for (const key of entry.keys) if (entries.get(key) === entry) entries.delete(key);
	entry.keys.clear();
	URL.revokeObjectURL(entry.url);
}

function retire(entry: Entry): void {
	entry.retired = true;
	if (entry.users === 0) drop(entry);
}

/** Stop handing this entry out under one key; with no key left it retires. */
function unbind(key: string, entry: Entry): void {
	if (entries.get(key) === entry) entries.delete(key);
	entry.keys.delete(key);
	if (entry.keys.size === 0) retire(entry);
}

function liveEntries(): Entry[] {
	return [...new Set(entries.values())].filter((entry) => !entry.retired);
}

/**
 * Keep local copies of these files for the message about to show them. With a
 * `scope` (the session whose tiles show them) a newer copy replaces an older one
 * under the same name, since that name is reused from session to session. A
 * file already held (the same Blob) shares its URL, so its picture never reloads.
 */
export function rememberSentAttachments(sources: readonly SentAttachmentSource[], scope?: string): void {
	// Test DOMs have no object URLs; the tiles then read the daemon's copy as before.
	if (typeof URL.createObjectURL !== "function") return;
	for (const source of sources) {
		const key = entryKey(source.path, scope);
		const existing = entries.get(key);
		// An unscoped name is unique, so one already held is this file: no need to decode it again.
		if (existing && !existing.retired && scope === undefined) continue;
		const blob = source.file ?? (source.data ? decodeSentAttachment(source.data, source.mimeType) : undefined);
		if (existing && !existing.retired) {
			if (existing.blob === blob) continue;
			unbind(key, existing);
		}
		if (!blob) continue;
		const shared = liveEntries().find((entry) => entry.blob === blob);
		if (shared) {
			shared.keys.add(key);
			entries.set(key, shared);
			continue;
		}
		const entry: Entry = { id: `sent-attachment-${++nextEntryId}`, url: URL.createObjectURL(blob), bytes: blob.size || source.bytes, users: 0, retired: false, keys: new Set([key]), blob };
		entry.timer = setTimeout(() => retire(entry), HANDOUT_MS);
		entries.set(key, entry);
	}
	const live = liveEntries();
	let held = live.reduce((total, entry) => total + entry.bytes, 0);
	// Map order is insertion order, so this retires the oldest first.
	for (const entry of live) {
		if (held <= MAX_HELD_BYTES) break;
		held -= entry.bytes;
		retire(entry);
	}
}

function liveEntry(path: string | undefined, scope?: string): { key: string; url: string } | undefined {
	if (!path) return undefined;
	for (const key of scope === undefined ? [path] : [entryKey(path, scope), path]) {
		const entry = entries.get(key);
		if (entry && !entry.retired) return { key, url: entry.url };
	}
	return undefined;
}

/** The local copy of a staged file, while one is handed out: this session's own first, then a shared one. */
export function sentAttachmentPreview(path: string | undefined, scope?: string): string | undefined {
	return liveEntry(path, scope)?.url;
}

/** The local copy this tile draws, the same under a file's upload placeholder and its staged path, so the tile keeps its node when its message names the staged file. */
export function sentAttachmentIdentity(path: string, scope?: string): string | undefined {
	for (const key of scope === undefined ? [path] : [entryKey(path, scope), path]) {
		const entry = entries.get(key);
		if (entry) return entry.id;
	}
	return undefined;
}

/** Count a tile as showing this URL; undefined when the URL is no longer live. */
function hold(key: string, url: string): (() => void) | undefined {
	const entry = entries.get(key);
	if (!entry || entry.url !== url) return undefined;
	entry.users++;
	return () => {
		entry.users--;
		if (entry.retired && entry.users === 0) drop(entry);
	};
}

export type SentAttachmentPreview = {
	/** The local copy, until it fails; the tile then reads the daemon's copy. */
	url: string | undefined;
	/** Call when the local copy fails to load. Undefined once the tile has no local copy. */
	onError: (() => void) | undefined;
};

/**
 * The local copy of a staged file for a tile, kept for as long as the tile is
 * mounted. Read once per path, so the source never swaps under a drawn tile,
 * except once, to the daemon's copy, if the local one fails.
 */
export function useSentAttachmentPreview(path: string | undefined, scope?: string): SentAttachmentPreview {
	const found = useMemo(() => liveEntry(path, scope), [path, scope]);
	const url = found?.url;
	const key = found?.key;
	// The URL that failed rather than a flag, so a new path gets its own attempt.
	const [failed, setFailed] = useState<string>();
	const live = url !== undefined && url !== failed ? url : undefined;
	// Keyed on the live URL, so a tile that gave up its local copy also lets it go.
	useEffect(() => {
		if (!key || !live) return undefined;
		const release = hold(key, live);
		// Revoked between this render and now (retired with no other tile holding it).
		if (!release) setFailed(live);
		return release;
	}, [key, live]);
	const onError = useCallback(() => {
		if (url) setFailed(url);
	}, [url]);
	return { url: live, onError: live ? onError : undefined };
}

/** Test seam: forget every entry. */
export function resetSentAttachmentPreviewsForTest(): void {
	for (const entry of new Set(entries.values())) drop(entry);
}
