import { useMemo } from "react";
import { create } from "zustand";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import { isLocal } from "../lib/hosts";

/** A comment on an artifact that has not gone to the agent yet. */
export type PendingArtifactComment = {
	id: string;
	place: ArtifactCommentPlace;
	feedback: string;
	createdAt: string;
	/** The file's version (its last change) when the comment was written, to tell when the file has changed since. */
	stamp?: string;
	/** The thread on the file this note was added to chat from. */
	threadId?: string;
	/** The thread's comment it carries; unset: the whole thread. */
	commentId?: string;
};

/** One comment of a thread on an unpublished artifact: always the person's own. */
export type LocalThreadComment = {
	id: string;
	body: string;
	createdAt: string;
	editedAt?: string;
};

/** Kept until deleted, resolved or not; adding it to chat leaves it here. */
export type LocalArtifactThread = {
	id: string;
	place: ArtifactCommentPlace;
	/** The file's version when the thread was started. */
	stamp?: string;
	createdAt: string;
	/** Set while resolved. */
	resolvedAt?: string;
	/** Oldest first; the first is the thread's own comment, which may be empty (the place alone). */
	comments: LocalThreadComment[];
};

/** Which artifact a list of comments is on: its session, and the file as last seen. */
export type ArtifactCommentsOwner = {
	sessionId: string;
	/** The remote host the session runs on; unset for this computer's own and Cloud sessions. */
	hostId?: string;
	/** The artifact's identity, kept when its file is renamed; unset for a file AO does not track yet. */
	artifactId?: string;
	path: string;
	name: string;
};

/** One artifact's unsent comments, oldest first, its threads, and whose they are. */
export type PendingArtifact = ArtifactCommentsOwner & { comments: PendingArtifactComment[]; threads?: LocalArtifactThread[] };

const STORAGE_KEY = "ao.artifactComments.v2";
/** What the saved lists' `version` says: 3 since they hold threads. */
const SAVED_VERSION = 3;

/** No empty `threads` field: an entry without threads reads as it did before. */
function withThreadsField(entry: PendingArtifact): PendingArtifact {
	if (entry.threads && entry.threads.length > 0) return entry;
	const { threads: _none, ...rest } = entry;
	return rest;
}
/** Where comments were kept before they followed the artifact's identity: by session and path. */
const LEGACY_STORAGE_KEY = "ao.artifactComments.pending";

/** By the artifact's identity, which a rename keeps, or by path while AO does not track the file. */
export function artifactCommentsKey(sessionId: string, path: string, hostId?: string, artifactId?: string): string {
	return [artifactCommentsHost(hostId) ?? "", sessionId, artifactId ? `id:${artifactId}` : `path:${path}`].join("\u0000");
}

/** The host comments are kept under: none for this computer's own sessions, however a view names it. */
export function artifactCommentsHost(hostId: string | undefined): string | undefined {
	return hostId && !isLocal(hostId) ? hostId : undefined;
}

function isPlace(value: unknown): value is ArtifactCommentPlace {
	if (!value || typeof value !== "object") return false;
	const place = value as Record<string, unknown>;
	if (place.kind === "selection") return typeof place.quote === "string";
	if (place.kind === "line") return typeof place.line === "number" && (place.endLine === undefined || (typeof place.endLine === "number" && place.endLine > place.line)) && (place.code === undefined || typeof place.code === "string");
	if (place.kind === "media") {
		const anchor = place.anchor as Record<string, unknown> | null;
		return Boolean(anchor) && typeof anchor === "object" && (anchor!.kind === "image" || anchor!.kind === "video");
	}
	if (place.kind === "described") return typeof place.where === "string" && (place.path === undefined || typeof place.path === "string") && (place.signature === undefined || typeof place.signature === "string");
	return place.kind === "file";
}

function validComments(comments: unknown): PendingArtifactComment[] {
	if (!Array.isArray(comments)) return [];
	return comments.filter((comment): comment is PendingArtifactComment =>
		Boolean(comment) && typeof comment === "object"
		&& typeof comment.id === "string" && typeof comment.feedback === "string"
		&& typeof comment.createdAt === "string" && isPlace(comment.place)
		&& (comment.stamp === undefined || typeof comment.stamp === "string")
		&& (comment.threadId === undefined || typeof comment.threadId === "string")
		&& (comment.commentId === undefined || typeof comment.commentId === "string"));
}

function validThreads(threads: unknown): LocalArtifactThread[] {
	if (!Array.isArray(threads)) return [];
	return threads.flatMap((thread): LocalArtifactThread[] => {
		if (!thread || typeof thread !== "object" || typeof thread.id !== "string" || typeof thread.createdAt !== "string" || !isPlace(thread.place)) return [];
		const comments = Array.isArray(thread.comments) ? thread.comments.filter((comment: unknown): comment is LocalThreadComment => {
			const item = comment as Record<string, unknown> | null;
			return Boolean(item) && typeof item!.id === "string" && typeof item!.body === "string" && typeof item!.createdAt === "string";
		}) : [];
		if (comments.length === 0) return [];
		return [{
			id: thread.id, place: thread.place, createdAt: thread.createdAt, comments,
			...(typeof thread.stamp === "string" ? { stamp: thread.stamp } : {}),
			...(typeof thread.resolvedAt === "string" ? { resolvedAt: thread.resolvedAt } : {}),
		}];
	});
}

/** One thread per id, the first kept. */
function mergeThreads(kept: readonly LocalArtifactThread[], more: readonly LocalArtifactThread[]): LocalArtifactThread[] {
	const known = new Set<string>();
	return [...kept, ...more].filter((thread) => !known.has(thread.id) && Boolean(known.add(thread.id)));
}

/** Gives notes saved before threads existed a thread each: a pin on the file, still in the chat box. */
function threadNotes(entry: PendingArtifact): PendingArtifact {
	const loose = entry.comments.filter((comment) => !comment.threadId);
	if (loose.length === 0) return entry;
	const made = new Map(loose.map((comment) => [comment.id, { threadId: crypto.randomUUID(), commentId: crypto.randomUUID() }]));
	const threads = loose.map((comment): LocalArtifactThread => ({
		id: made.get(comment.id)!.threadId, place: comment.place, createdAt: comment.createdAt, ...(comment.stamp ? { stamp: comment.stamp } : {}),
		comments: [{ id: made.get(comment.id)!.commentId, body: comment.feedback, createdAt: comment.createdAt }],
	}));
	return {
		...entry,
		comments: entry.comments.map((comment) => (made.has(comment.id) ? { ...comment, ...made.get(comment.id) } : comment)),
		threads: [...(entry.threads ?? []), ...threads],
	};
}

/** `kept`, then the comments of `more` it lacks: one comment per id, the first kept. */
function mergeComments(kept: readonly PendingArtifactComment[], more: readonly PendingArtifactComment[]): PendingArtifactComment[] {
	const known = new Set<string>();
	return [...kept, ...more].filter((comment) => !known.has(comment.id) && Boolean(known.add(comment.id)));
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** The saved lists, as written by this version. */
function readSaved(raw: string): Record<string, PendingArtifact> {
	const saved: unknown = JSON.parse(raw);
	if (!saved || typeof saved !== "object") return {};
	const artifacts = (saved as { artifacts?: unknown }).artifacts;
	if (!artifacts || typeof artifacts !== "object") return {};
	const pending: Record<string, PendingArtifact> = {};
	for (const value of Object.values(artifacts as Record<string, unknown>)) {
		if (!value || typeof value !== "object") continue;
		const entry = value as Record<string, unknown>;
		if (typeof entry.sessionId !== "string" || !entry.sessionId || typeof entry.path !== "string" || !entry.path || typeof entry.name !== "string") continue;
		const comments = validComments(entry.comments);
		const threads = validThreads(entry.threads);
		if (comments.length === 0 && threads.length === 0) continue;
		const owner: ArtifactCommentsOwner = { sessionId: entry.sessionId, hostId: artifactCommentsHost(optionalString(entry.hostId)), artifactId: optionalString(entry.artifactId), path: entry.path, name: entry.name };
		// Keyed again from what it holds, so a hand-edited or stale key cannot misfile it.
		const key = artifactCommentsKey(owner.sessionId, owner.path, owner.hostId, owner.artifactId);
		pending[key] = withThreadsField({ ...owner, comments: mergeComments(pending[key]?.comments ?? [], comments), threads: mergeThreads(pending[key]?.threads ?? [], threads) });
	}
	// Saved before threads: each note gets one.
	const savedVersion = (saved as { version?: unknown }).version;
	if ((typeof savedVersion === "number" ? savedVersion : 0) < SAVED_VERSION && Object.keys(pending).length > 0) {
		for (const key of Object.keys(pending)) pending[key] = threadNotes(pending[key]!);
		threadedOnRead = true;
	}
	return pending;
}

/** Notes read from an earlier version were given threads: written back once, so their ids hold. */
let threadedOnRead = false;

/** The lists kept before comments followed the artifact's identity, keyed `host \0 session \0 path`. */
function readLegacy(raw: string): Record<string, PendingArtifact> {
	const saved: unknown = JSON.parse(raw);
	if (!saved || typeof saved !== "object") return {};
	const pending: Record<string, PendingArtifact> = {};
	for (const [legacyKey, value] of Object.entries(saved as Record<string, unknown>)) {
		const parts = legacyKey.split("\u0000");
		if (parts.length !== 3 || !parts[1] || !parts[2] || !value || typeof value !== "object") continue;
		const { name, comments } = value as { name?: unknown; comments?: unknown };
		const valid = validComments(comments);
		if (typeof name !== "string" || valid.length === 0) continue;
		const owner: ArtifactCommentsOwner = { sessionId: parts[1], hostId: artifactCommentsHost(parts[0]), path: parts[2], name };
		const key = artifactCommentsKey(owner.sessionId, owner.path, owner.hostId);
		// Keys could name this computer two ways: lists that meet keep all their comments.
		pending[key] = { ...owner, comments: mergeComments(pending[key]?.comments ?? [], valid) };
	}
	for (const key of Object.keys(pending)) pending[key] = threadNotes(pending[key]!);
	return pending;
}

function storage(): Storage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/** Moves lists kept by an earlier version once, deleting the old copy only after the new one is written. */
function readPending(): Record<string, PendingArtifact> {
	const store = storage();
	if (!store) return {};
	let pending: Record<string, PendingArtifact> = {};
	try {
		const raw = store.getItem(STORAGE_KEY);
		if (raw) pending = readSaved(raw);
		if (threadedOnRead) savePending(pending);
	} catch {}
	try {
		const legacy = store.getItem(LEGACY_STORAGE_KEY);
		if (legacy !== null) {
			const moved = readLegacy(legacy);
			for (const [key, entry] of Object.entries(moved)) {
				pending[key] = withThreadsField({ ...entry, ...pending[key], comments: mergeComments(pending[key]?.comments ?? [], entry.comments), threads: mergeThreads(pending[key]?.threads ?? [], entry.threads ?? []) });
			}
			// Gone once the lists it held are written in the new place: now, or at the next save that succeeds.
			legacyLeft = true;
			savePending(pending);
		}
	} catch {}
	// A thread edited or deleted while its note was on its way left the note's text as sent: nothing is on its way now.
	return Object.fromEntries(Object.entries(pending).flatMap(([key, entry]) => {
		const comments = freshNotes(entry.comments, entry.threads ?? [], []);
		return comments.length > 0 || entry.threads?.length ? [[key, { ...entry, comments }]] : [];
	}));
}

/** The earlier version's copy is still on disk, its lists already in memory. */
let legacyLeft = false;

let warnedUnsaved = false;

/** Writes the lists; false when they could not be (storage full or off), in which case they live on in memory. */
function savePending(pending: Record<string, PendingArtifact>): boolean {
	const store = storage();
	if (!store) return keptUnsaved("no storage");
	try {
		store.setItem(STORAGE_KEY, JSON.stringify({ version: SAVED_VERSION, artifacts: pending }));
		if (legacyLeft) {
			store.removeItem(LEGACY_STORAGE_KEY);
			legacyLeft = false;
		}
		return true;
	} catch (error) {
		return keptUnsaved(error);
	}
}

function keptUnsaved(reason: unknown): false {
	if (!warnedUnsaved) {
		warnedUnsaved = true;
		console.warn("Artifact comments could not be saved; they are kept until the app closes.", reason);
	}
	return false;
}

type ArtifactCommentsState = {
	/** Unsent comments per artifact, kept across restarts until the agent has them or they are removed. */
	pending: Record<string, PendingArtifact>;
	/** Comments being sent, hidden. Not saved: they stay in `pending` until accepted and survive a restart. */
	sending: readonly string[];
	/** The artifact in comment mode, where a click picks a part of the page to comment on. Not saved. */
	pickingFor: string | null;
	setPicking: (key: string | null) => void;
	/** By file, its open threads on text the shown file no longer has: outdated, with no pin. Not saved. */
	outdated: Record<string, readonly string[]>;
	setOutdated: (key: string, ids: readonly string[]) => void;
	/** The comment whose popover is open, beside where it is. Not saved. */
	shown: { key: string; id: string } | null;
	setShown: (shown: { key: string; id: string } | null) => void;
	/** A resolved thread for the file's thread list to open at. Not saved. */
	listed: { key: string; id: string } | null;
	setListed: (listed: { key: string; id: string } | null) => void;
	/** A pin's click: opens its thread, or closes it when it is the one open. */
	toggleShown: (key: string, id: string) => void;
	/** Saves a comment on the artifact's list; returns its id. */
	add: (key: string, owner: ArtifactCommentsOwner, comment: Omit<PendingArtifactComment, "id" | "createdAt">) => string;
	remove: (key: string, id: string) => void;
	/** Changes a saved comment's text. */
	update: (key: string, id: string, feedback: string) => void;
	/** Moves the list under `key` from where it was kept (an untracked or old path), with its path and name now. */
	adopt: (key: string, owner: ArtifactCommentsOwner, from: readonly string[]) => void;
	/** Renames tracked files' lists from the artifact list, so a file renamed while unviewed shows its new name. */
	follow: (sessionId: string, hostId: string | undefined, artifacts: readonly { id?: string; path: string; name: string }[]) => void;
	/** Marks comments as on their way: out of view and out of any other send, still saved. */
	markSending: (ids: readonly string[]) => void;
	/** Their send failed: back in view, to send again. */
	unmarkSending: (ids: readonly string[]) => void;
	/** Their send was accepted: gone for good, from whichever artifact holds them now. */
	settle: (ids: readonly string[]) => void;
	clear: (key: string) => void;
	/** Starts a thread on the artifact with its first comment (which may be empty: the place alone); returns its id. */
	addThread: (key: string, owner: ArtifactCommentsOwner, thread: { place: ArtifactCommentPlace; body: string; stamp?: string }) => string;
	/** Adds a comment at the end of a thread. */
	replyThread: (key: string, threadId: string, body: string) => void;
	/** Changes one of a thread's comments. */
	editThreadComment: (key: string, threadId: string, commentId: string, body: string) => void;
	/** Deletes one of a thread's comments; the first one takes the whole thread with it. */
	deleteThreadComment: (key: string, threadId: string, commentId: string) => void;
	setThreadResolved: (key: string, threadId: string, resolved: boolean) => void;
	/** Deletes a thread, and its note waiting in the chat box. */
	deleteThread: (key: string, threadId: string) => void;
	/** Takes a thread off this computer, as when it moved to a published page: its notes stay in the chat box as they are. */
	removeThreadKeepingNotes: (key: string, threadId: string) => void;
	/** Puts a thread in the chat box as a note for the next message; it stays on the file. */
	addThreadToChat: (key: string, threadId: string, commentId?: string, held?: ReadonlySet<string>) => void;
	/** Drops every comment on a session's artifacts, as when the session is deleted. */
	pruneSession: (sessionId: string, hostId?: string) => void;
	/** Drops a deleted file's comments; with `pathShared`, notes kept only by its path may be another's and stay. */
	pruneArtifact: (sessionId: string, path: string, hostId?: string, artifactId?: string, pathShared?: boolean) => void;
};

/** `pending` with `key`'s list set to `comments` (gone when empty), saved. */
function withComments(pending: Record<string, PendingArtifact>, key: string, owner: ArtifactCommentsOwner, comments: PendingArtifactComment[], threads: LocalArtifactThread[] = pending[key]?.threads ?? []): Record<string, PendingArtifact> {
	const { [key]: _previous, ...rest } = pending;
	const next = comments.length > 0 || threads.length > 0 ? { ...rest, [key]: withThreadsField({ ...ownerOf(owner), comments, threads }) } : rest;
	savePending(next);
	return next;
}

/** The text a note carries to chat: its comment's, or the whole thread's in order, the empty ones left out. */
export function threadNoteText(thread: LocalArtifactThread, commentId?: string): string {
	return thread.comments.filter((comment) => !commentId || comment.id === commentId).map((comment) => comment.body.trim()).filter(Boolean).join("\n\n");
}

/** Threads a Send N that did not finish got to the agent, with the text it has: the next one skips them. */
export const deliveredThreads = new Map<string, string>();

/** Counts notes sent any way toward their file's unfinished Send N, which ends once every open thread went. */
function countDelivered(pending: Record<string, PendingArtifact>, ids: readonly string[]): void {
	for (const { comments, threads = [] } of Object.values(pending)) {
		const open = threads.filter((thread) => !thread.resolvedAt);
		const sent = comments.filter((note) => note.threadId && ids.includes(note.id));
		if (sent.length === 0 || !open.some((thread) => deliveredThreads.has(thread.id))) continue;
		for (const thread of open) {
			if (sent.some((note) => note.threadId === thread.id && note.feedback === threadNoteText(thread))) deliveredThreads.set(thread.id, threadNoteText(thread));
		}
		if (open.every((thread) => deliveredThreads.get(thread.id) === threadNoteText(thread))) for (const thread of open) deliveredThreads.delete(thread.id);
	}
}

/** Applies `change` to the list's threads, updating the text of their notes waiting in the chat box. */
function changeThreads(state: ArtifactCommentsState, key: string, change: (threads: LocalArtifactThread[]) => LocalArtifactThread[]): Partial<ArtifactCommentsState> | ArtifactCommentsState {
	const artifact = state.pending[key];
	if (!artifact) return state;
	const before = artifact.threads ?? [];
	const threads = change(before);
	if (threads === before) return state;
	return { pending: withComments(state.pending, key, artifact, freshNotes(artifact.comments, threads, state.sending), threads), shown: shownAmong(state, key, threads) };
}

/** What is shown, or nothing once its thread is resolved or gone: an Escape would close a card that is not there. */
function shownAmong({ shown }: ArtifactCommentsState, key: string, threads: readonly LocalArtifactThread[]): ArtifactCommentsState["shown"] {
	return shown?.key === key && !threads.some((thread) => thread.id === shown.id && !thread.resolvedAt) ? null : shown;
}

/** Thread notes not on their way, with their thread's current text; a note whose thread or comment is gone is dropped. */
function freshNotes(notes: PendingArtifactComment[], threads: readonly LocalArtifactThread[], sending: readonly string[]): PendingArtifactComment[] {
	const byId = new Map(threads.map((thread) => [thread.id, thread]));
	return notes.flatMap((note) => {
		if (!note.threadId || sending.includes(note.id)) return [note];
		const thread = byId.get(note.threadId);
		if (!thread || (note.commentId && !thread.comments.some((item) => item.id === note.commentId))) return [];
		const feedback = threadNoteText(thread, note.commentId);
		return [feedback === note.feedback ? note : { ...note, feedback }];
	});
}

function ownerOf(entry: ArtifactCommentsOwner): ArtifactCommentsOwner {
	return { sessionId: entry.sessionId, hostId: artifactCommentsHost(entry.hostId), artifactId: entry.artifactId || undefined, path: entry.path, name: entry.name };
}

/** `pending` without the comments `ids`, wherever they are; the same object when none were there. */
function withoutComments(pending: Record<string, PendingArtifact>, ids: readonly string[]): Record<string, PendingArtifact> {
	if (ids.length === 0) return pending;
	let next = pending;
	for (const [key, entry] of Object.entries(pending)) {
		if (!entry.comments.some((comment) => ids.includes(comment.id))) continue;
		const kept = entry.comments.filter((comment) => !ids.includes(comment.id));
		const { [key]: _previous, ...rest } = next;
		next = kept.length > 0 || (entry.threads?.length ?? 0) > 0 ? { ...rest, [key]: { ...entry, comments: kept } } : rest;
	}
	if (next !== pending) savePending(next);
	return next;
}

/** The state without the lists `gone` picks, and what pointed at them; the same state when none match. */
function pruned(state: ArtifactCommentsState, gone: (entry: PendingArtifact) => boolean): ArtifactCommentsState | Partial<ArtifactCommentsState> {
	const goneKeys = new Set(Object.entries(state.pending).filter(([, entry]) => gone(entry)).map(([key]) => key));
	if (goneKeys.size === 0) return state;
	const goneIds = new Set([...goneKeys].flatMap((key) => state.pending[key]!.comments.map((comment) => comment.id)));
	const pending = Object.fromEntries(Object.entries(state.pending).filter(([key]) => !goneKeys.has(key)));
	savePending(pending);
	return {
		pending,
		sending: state.sending.filter((id) => !goneIds.has(id)),
		pickingFor: state.pickingFor && goneKeys.has(state.pickingFor) ? null : state.pickingFor,
		shown: state.shown && goneKeys.has(state.shown.key) ? null : state.shown,
		listed: state.listed && goneKeys.has(state.listed.key) ? null : state.listed,
	};
}

export const useArtifactCommentsStore = create<ArtifactCommentsState>((set, get) => ({
	pending: readPending(),
	sending: [],
	pickingFor: null,
	setPicking: (key) => set({ pickingFor: key }),
	outdated: {},
	setOutdated: (key, ids) => set((state) => {
		const before = state.outdated[key] ?? [];
		if (before.length === ids.length && before.every((id, index) => id === ids[index])) return state;
		const { [key]: _previous, ...rest } = state.outdated;
		return { outdated: ids.length > 0 ? { ...rest, [key]: ids } : rest };
	}),
	shown: null,
	setShown: (shown) => set({ shown }),
	listed: null,
	setListed: (listed) => set({ listed }),
	toggleShown: (key, id) => set((state) => ({ shown: state.shown?.key === key && state.shown.id === id ? null : { key, id } })),
	add: (key, owner, comment) => {
		const id = crypto.randomUUID();
		set((state) => ({
			pending: withComments(state.pending, key, owner, [
				...(state.pending[key]?.comments ?? []),
				{ ...comment, id, createdAt: new Date().toISOString() },
			]),
		}));
		return id;
	},
	remove: (key, id) => set((state) => {
		const artifact = state.pending[key];
		if (!artifact) return {};
		return { pending: withComments(state.pending, key, artifact, artifact.comments.filter((comment) => comment.id !== id)) };
	}),
	update: (key, id, feedback) => set((state) => {
		const artifact = state.pending[key];
		if (!artifact?.comments.some((comment) => comment.id === id && comment.feedback !== feedback)) return state;
		return { pending: withComments(state.pending, key, artifact, artifact.comments.map((comment) => (comment.id === id ? { ...comment, feedback } : comment))) };
	}),
	adopt: (key, owner, from) => set((state) => {
		const current = state.pending[key];
		const sources = from.filter((other) => other !== key && state.pending[other]?.sessionId === owner.sessionId);
		const fresh = ownerOf(owner);
		const renamed = Boolean(current) && (current!.path !== fresh.path || current!.name !== fresh.name || current!.artifactId !== fresh.artifactId);
		if (sources.length === 0 && !renamed) return state;
		const known = new Set((current?.comments ?? []).map((comment) => comment.id));
		// Written in order, whichever list each was kept on.
		const comments = [...(current?.comments ?? []), ...sources.flatMap((other) => state.pending[other]!.comments.filter((comment) => !known.has(comment.id)))]
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		const knownThreads = new Set((current?.threads ?? []).map((thread) => thread.id));
		const threads = [...(current?.threads ?? []), ...sources.flatMap((other) => (state.pending[other]!.threads ?? []).filter((thread) => !knownThreads.has(thread.id)))]
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		let pending = state.pending;
		for (const other of sources) {
			const { [other]: _moved, ...rest } = pending;
			pending = rest;
		}
		const moved: Partial<ArtifactCommentsState> = { pending: withComments(pending, key, fresh, comments, threads) };
		// What pointed at a moved list points at its new place.
		if (state.pickingFor && sources.includes(state.pickingFor)) moved.pickingFor = key;
		if (state.shown && sources.includes(state.shown.key)) moved.shown = { key, id: state.shown.id };
		if (state.listed && sources.includes(state.listed.key)) moved.listed = { key, id: state.listed.id };
		return moved;
	}),
	follow: (sessionId, hostId, artifacts) => set((state) => {
		const host = artifactCommentsHost(hostId);
		const byId = new Map(artifacts.flatMap((artifact) => artifact.id ? [[artifact.id, artifact] as const] : []));
		let pending = state.pending;
		for (const [key, entry] of Object.entries(state.pending)) {
			const now = entry.artifactId && entry.sessionId === sessionId && entry.hostId === host ? byId.get(entry.artifactId) : undefined;
			if (!now || (now.path === entry.path && now.name === entry.name)) continue;
			if (pending === state.pending) pending = { ...pending };
			pending[key] = { ...entry, path: now.path, name: now.name };
		}
		if (pending === state.pending) return state;
		savePending(pending);
		return { pending };
	}),
	markSending: (ids) => set((state) => {
		const added = ids.filter((id) => !state.sending.includes(id));
		return added.length > 0 ? { sending: [...state.sending, ...added] } : state;
	}),
	unmarkSending: (ids) => set((state) => {
		if (!state.sending.some((id) => ids.includes(id))) return state;
		const sending = state.sending.filter((id) => !ids.includes(id));
		// Back in the chat box after a failed send: what changed on their threads meanwhile applies now.
		let pending = state.pending;
		for (const [key, artifact] of Object.entries(state.pending)) {
			if (!artifact.comments.some((note) => ids.includes(note.id) && note.threadId)) continue;
			const comments = freshNotes(artifact.comments, artifact.threads ?? [], sending);
			if (comments.length !== artifact.comments.length || comments.some((note, at) => note !== artifact.comments[at])) pending = withComments(pending, key, artifact, comments);
		}
		return { sending, ...(pending === state.pending ? {} : { pending }) };
	}),
	settle: (ids) => {
		countDelivered(get().pending, ids);
		set((state) => {
			// Their threads stay on the file, and can go to chat again.
			const pending = withoutComments(state.pending, ids);
			const listed = state.sending.some((id) => ids.includes(id));
			if (pending === state.pending && !listed) return state;
			return { pending, sending: listed ? state.sending.filter((id) => !ids.includes(id)) : state.sending };
		});
	},
	clear: (key) => set((state) => {
		// Comments on their way are the send's to settle; the rest go.
		const artifact = state.pending[key];
		if (!artifact) return state;
		return { pending: withComments(state.pending, key, artifact, artifact.comments.filter((comment) => state.sending.includes(comment.id))) };
	}),
	addThread: (key, owner, { place, body, stamp }) => {
		const id = crypto.randomUUID();
		const at = new Date().toISOString();
		set((state) => ({
			pending: withComments(state.pending, key, state.pending[key] ?? owner, state.pending[key]?.comments ?? [], [
				...(state.pending[key]?.threads ?? []),
				{ id, place, createdAt: at, ...(stamp ? { stamp } : {}), comments: [{ id: crypto.randomUUID(), body, createdAt: at }] },
			]),
		}));
		return id;
	},
	replyThread: (key, threadId, body) => set((state) => changeThreads(state, key, (threads) => threads.map((thread) => (thread.id === threadId
		? { ...thread, comments: [...thread.comments, { id: crypto.randomUUID(), body, createdAt: new Date().toISOString() }] }
		: thread)))),
	editThreadComment: (key, threadId, commentId, body) => set((state) => changeThreads(state, key, (threads) => {
		const thread = threads.find((item) => item.id === threadId);
		if (!thread?.comments.some((comment) => comment.id === commentId && comment.body !== body)) return threads;
		const at = new Date().toISOString();
		return threads.map((item) => (item.id === threadId ? { ...item, comments: item.comments.map((comment) => (comment.id === commentId ? { ...comment, body, editedAt: at } : comment)) } : item));
	})),
	deleteThreadComment: (key, threadId, commentId) => set((state) => changeThreads(state, key, (threads) => {
		const thread = threads.find((item) => item.id === threadId);
		if (!thread?.comments.some((comment) => comment.id === commentId)) return threads;
		if (thread.comments[0]!.id === commentId) return threads.filter((item) => item.id !== threadId);
		return threads.map((item) => (item.id === threadId ? { ...item, comments: item.comments.filter((comment) => comment.id !== commentId) } : item));
	})),
	setThreadResolved: (key, threadId, resolved) => set((state) => changeThreads(state, key, (threads) => {
		const thread = threads.find((item) => item.id === threadId);
		if (!thread || Boolean(thread.resolvedAt) === resolved) return threads;
		return threads.map((item) => {
			if (item.id !== threadId) return item;
			if (resolved) return { ...item, resolvedAt: new Date().toISOString() };
			const { resolvedAt: _resolved, ...open } = item;
			return open;
		});
	})),
	deleteThread: (key, threadId) => set((state) => changeThreads(state, key, (threads) => (threads.some((thread) => thread.id === threadId) ? threads.filter((thread) => thread.id !== threadId) : threads))),
	removeThreadKeepingNotes: (key, threadId) => set((state) => {
		const artifact = state.pending[key];
		if (!artifact?.threads?.some((thread) => thread.id === threadId)) return state;
		const comments = artifact.comments.map((note) => {
			if (note.threadId !== threadId) return note;
			const { threadId: _thread, commentId: _comment, ...plain } = note;
			return plain;
		});
		const threads = artifact.threads.filter((thread) => thread.id !== threadId);
		return { pending: withComments(state.pending, key, artifact, comments, threads), shown: shownAmong(state, key, threads) };
	}),
	addThreadToChat: (key, threadId, commentId, held) => set((state) => {
		const artifact = state.pending[key];
		const thread = artifact?.threads?.find((item) => item.id === threadId);
		if (!artifact || !thread || (commentId && !thread.comments.some((comment) => comment.id === commentId))) return state;
		// Already in the chat box, the comment or its whole thread.
		if (artifact.comments.some((comment) => comment.threadId === threadId && (!comment.commentId || comment.commentId === commentId) && !state.sending.includes(comment.id))) return state;
		const note: PendingArtifactComment = {
			id: crypto.randomUUID(), place: thread.place, feedback: threadNoteText(thread, commentId), createdAt: new Date().toISOString(), threadId,
			...(commentId ? { commentId } : {}), ...(thread.stamp ? { stamp: thread.stamp } : {}),
		};
		// The thread replaces its own waiting comments, except one a chat message carries or holds for retry.
		const kept = commentId ? artifact.comments : artifact.comments.filter((comment) => comment.threadId !== threadId || !comment.commentId || state.sending.includes(comment.id) || held?.has(comment.id));
		return { pending: withComments(state.pending, key, artifact, [...kept, note]) };
	}),
	pruneSession: (sessionId, hostId) => set((state) => pruned(state, (entry) => entry.sessionId === sessionId && entry.hostId === artifactCommentsHost(hostId))),
	pruneArtifact: (sessionId, path, hostId, artifactId, pathShared = false) => set((state) => pruned(state, (entry) => entry.sessionId === sessionId && entry.hostId === artifactCommentsHost(hostId)
		// A tracked list is the file's anywhere; a path one, only if no other file was renamed from that path.
		&& (entry.artifactId ? entry.artifactId === (artifactId || undefined) || (!artifactId && entry.path === path) : !pathShared && entry.path === path))),
}));

const NO_COMMENTS: readonly PendingArtifactComment[] = [];

/** The unsent comments on one artifact, oldest first, leaving out those on their way. */
export function usePendingArtifactComments(key: string | null): readonly PendingArtifactComment[] {
	const comments = useArtifactCommentsStore((state) => (key ? state.pending[key]?.comments : undefined) ?? NO_COMMENTS);
	const inFlight = useArtifactCommentsStore((state) => state.sending);
	return useMemo(() => (inFlight.length === 0 ? comments : comments.filter((comment) => !inFlight.includes(comment.id))), [comments, inFlight]);
}

const NO_THREADS: readonly LocalArtifactThread[] = [];

/** All of one artifact's threads, open and resolved, oldest first. */
export function useArtifactThreads(key: string | null): readonly LocalArtifactThread[] {
	return useArtifactCommentsStore((state) => (key ? state.pending[key]?.threads : undefined) ?? NO_THREADS);
}

/** The ids of one artifact's thread comments waiting in the chat box. Once sent, a comment is not in it any more. */
export function useQueuedCommentIds(key: string | null): ReadonlySet<string> {
	const artifact = useArtifactCommentsStore((state) => (key ? state.pending[key] : undefined));
	return useMemo(() => queuedCommentIds(artifact), [artifact]);
}

export function queuedCommentIds(artifact: PendingArtifact | undefined): Set<string> {
	const ids = new Set<string>();
	const threads = new Map((artifact?.threads ?? []).map((thread) => [thread.id, thread]));
	for (const note of artifact?.comments ?? []) {
		if (!note.threadId) continue;
		for (const id of note.commentId ? [note.commentId] : threads.get(note.threadId)?.comments.map((comment) => comment.id) ?? []) ids.add(id);
	}
	return ids;
}
