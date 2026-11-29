import { useMemo } from "react";
import { create } from "zustand";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";

/** A comment on an artifact that has not gone to the agent yet. */
export type PendingArtifactComment = {
	id: string;
	place: ArtifactCommentPlace;
	feedback: string;
	createdAt: string;
};

type PendingArtifact = { name: string; comments: PendingArtifactComment[] };

/** Sends one message to the session's agent, as the artifact's view would. */
export type ArtifactCommentSender = (message: string) => Promise<void>;

/** The artifact open in a session's viewer, whose comments the chat sends along with a message. */
export type FocusedArtifact = { key: string; path: string; name: string; send: ArtifactCommentSender };

const STORAGE_KEY = "ao.artifactComments.pending";

/** One artifact of one session, on one host. */
export function artifactCommentsKey(sessionId: string, path: string, hostId?: string): string {
	return [hostId ?? "", sessionId, path].join("\u0000");
}

/** One session, on one host. */
export function artifactCommentsSessionKey(sessionId: string, hostId?: string): string {
	return [hostId ?? "", sessionId].join("\u0000");
}

function isPlace(value: unknown): value is ArtifactCommentPlace {
	if (!value || typeof value !== "object") return false;
	const place = value as Record<string, unknown>;
	if (place.kind === "selection") return typeof place.quote === "string";
	if (place.kind === "line") return typeof place.line === "number" && (place.code === undefined || typeof place.code === "string");
	if (place.kind === "media") {
		const anchor = place.anchor as Record<string, unknown> | null;
		return Boolean(anchor) && typeof anchor === "object" && (anchor!.kind === "image" || anchor!.kind === "video");
	}
	if (place.kind === "described") return typeof place.where === "string";
	return place.kind === "file";
}

function readPending(): Record<string, PendingArtifact> {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
		if (!saved || typeof saved !== "object") return {};
		const pending: Record<string, PendingArtifact> = {};
		for (const [key, value] of Object.entries(saved as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const { name, comments } = value as { name?: unknown; comments?: unknown };
			if (typeof name !== "string" || !Array.isArray(comments)) continue;
			const valid = comments.filter((comment): comment is PendingArtifactComment =>
				Boolean(comment) && typeof comment === "object"
				&& typeof comment.id === "string" && typeof comment.feedback === "string"
				&& typeof comment.createdAt === "string" && isPlace(comment.place));
			if (valid.length > 0) pending[key] = { name, comments: valid };
		}
		return pending;
	} catch {
		return {};
	}
}

function savePending(pending: Record<string, PendingArtifact>): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
	} catch {}
}

type ArtifactCommentsState = {
	/** Unsent comments per artifact, kept across restarts until the agent has them or they are removed. */
	pending: Record<string, PendingArtifact>;
	/**
	 * The ids of comments whose send is in flight, per artifact. Not saved: the
	 * comments stay in `pending` (and on disk) until the send is accepted, so a
	 * restart mid-send brings them back; while listed here they are in no other
	 * send and not shown.
	 */
	sending: Record<string, readonly string[]>;
	/** The artifact each session's viewer shows, by session key. Not saved. */
	focused: Record<string, FocusedArtifact | undefined>;
	/**
	 * Every view holding a session's chat focus, oldest first; the newest one
	 * is `focused`. When it closes the one under it takes the focus back.
	 */
	focusStack: Record<string, readonly { token: symbol; artifact: FocusedArtifact }[]>;
	/** The artifact whose review list is open, if any. Not saved. */
	reviewOpenFor: string | null;
	/** The artifact in comment mode, where a click picks a part of the page to comment on. Not saved. */
	pickingFor: string | null;
	setPicking: (key: string | null) => void;
	/** The comment whose popover is open, beside where it is. Not saved. */
	shown: { key: string; id: string } | null;
	setShown: (shown: { key: string; id: string } | null) => void;
	/** Saves a comment on the file's list; returns its id. */
	add: (key: string, name: string, comment: Omit<PendingArtifactComment, "id" | "createdAt">) => string;
	remove: (key: string, id: string) => void;
	/** Marks comments as on their way: out of view and out of any other send, still saved. */
	markSending: (key: string, ids: readonly string[]) => void;
	/** Their send failed: back in view, to send again. */
	unmarkSending: (key: string, ids: readonly string[]) => void;
	/** Their send was accepted: gone for good. */
	settle: (key: string, ids: readonly string[]) => void;
	clear: (key: string) => void;
	/** Holds the session's chat focus for `artifact` while the view that holds `token` shows. */
	holdFocus: (sessionKey: string, token: symbol, artifact: FocusedArtifact) => void;
	releaseFocus: (sessionKey: string, token: symbol) => void;
	setReviewOpen: (key: string | null) => void;
};

function withComments(pending: Record<string, PendingArtifact>, key: string, name: string, comments: PendingArtifactComment[]): Record<string, PendingArtifact> {
	const { [key]: _previous, ...rest } = pending;
	const next = comments.length > 0 ? { ...rest, [key]: { name, comments } } : rest;
	savePending(next);
	return next;
}

function withoutIds(list: readonly string[] | undefined, ids: readonly string[]): readonly string[] {
	return (list ?? []).filter((id) => !ids.includes(id));
}

function withSending(sending: Record<string, readonly string[]>, key: string, ids: readonly string[]): Record<string, readonly string[]> {
	const { [key]: _previous, ...rest } = sending;
	return ids.length > 0 ? { ...rest, [key]: ids } : rest;
}

function topOf(stack: readonly { artifact: FocusedArtifact }[] | undefined): FocusedArtifact | undefined {
	return stack?.[stack.length - 1]?.artifact;
}

export const useArtifactCommentsStore = create<ArtifactCommentsState>((set) => ({
	pending: readPending(),
	sending: {},
	focused: {},
	focusStack: {},
	reviewOpenFor: null,
	pickingFor: null,
	setPicking: (key) => set({ pickingFor: key }),
	shown: null,
	setShown: (shown) => set({ shown }),
	add: (key, name, comment) => {
		const id = crypto.randomUUID();
		set((state) => ({
			pending: withComments(state.pending, key, name, [
				...(state.pending[key]?.comments ?? []),
				{ ...comment, id, createdAt: new Date().toISOString() },
			]),
		}));
		return id;
	},
	remove: (key, id) => set((state) => {
		const artifact = state.pending[key];
		if (!artifact) return {};
		return { pending: withComments(state.pending, key, artifact.name, artifact.comments.filter((comment) => comment.id !== id)) };
	}),
	markSending: (key, ids) => set((state) => ({ sending: withSending(state.sending, key, [...(state.sending[key] ?? []), ...ids.filter((id) => !state.sending[key]?.includes(id))]) })),
	unmarkSending: (key, ids) => set((state) => ({ sending: withSending(state.sending, key, withoutIds(state.sending[key], ids)) })),
	settle: (key, ids) => set((state) => {
		const artifact = state.pending[key];
		const sending = withSending(state.sending, key, withoutIds(state.sending[key], ids));
		if (!artifact) return { sending };
		return { sending, pending: withComments(state.pending, key, artifact.name, artifact.comments.filter((comment) => !ids.includes(comment.id))) };
	}),
	clear: (key) => set((state) => {
		// Comments on their way are the send's to settle; the rest go.
		const artifact = state.pending[key];
		const inFlight = state.sending[key] ?? [];
		return {
			pending: withComments(state.pending, key, artifact?.name ?? "", (artifact?.comments ?? []).filter((comment) => inFlight.includes(comment.id))),
			reviewOpenFor: state.reviewOpenFor === key ? null : state.reviewOpenFor,
		};
	}),
	holdFocus: (sessionKey, token, artifact) => set((state) => {
		const current = state.focusStack[sessionKey] ?? [];
		const index = current.findIndex((entry) => entry.token === token);
		const unchanged = index >= 0 && current[index]!.artifact.key === artifact.key && current[index]!.artifact.send === artifact.send && current[index]!.artifact.name === artifact.name;
		if (unchanged) return {};
		// A view already holding focus keeps its place; a new one goes on top.
		const stack = index >= 0 ? current.map((entry, at) => (at === index ? { token, artifact } : entry)) : [...current, { token, artifact }];
		return { focusStack: { ...state.focusStack, [sessionKey]: stack }, focused: { ...state.focused, [sessionKey]: topOf(stack) } };
	}),
	releaseFocus: (sessionKey, token) => set((state) => {
		const current = state.focusStack[sessionKey];
		if (!current?.some((entry) => entry.token === token)) return {};
		const stack = current.filter((entry) => entry.token !== token);
		return { focusStack: { ...state.focusStack, [sessionKey]: stack }, focused: { ...state.focused, [sessionKey]: topOf(stack) } };
	}),
	setReviewOpen: (key) => set({ reviewOpenFor: key }),
}));

/** The comments on one artifact that can be sent now: saved, and not already on their way. */
export function unsentArtifactComments(state: Pick<ArtifactCommentsState, "pending" | "sending">, key: string): PendingArtifactComment[] {
	const inFlight = state.sending[key] ?? [];
	return (state.pending[key]?.comments ?? []).filter((comment) => !inFlight.includes(comment.id));
}

const NO_COMMENTS: readonly PendingArtifactComment[] = [];
const NO_IDS: readonly string[] = [];

/** The unsent comments on one artifact, oldest first, leaving out those on their way. */
export function usePendingArtifactComments(key: string | null): readonly PendingArtifactComment[] {
	const comments = useArtifactCommentsStore((state) => (key ? state.pending[key]?.comments : undefined) ?? NO_COMMENTS);
	const inFlight = useArtifactCommentsStore((state) => (key ? state.sending[key] : undefined) ?? NO_IDS);
	return useMemo(() => (inFlight.length === 0 ? comments : comments.filter((comment) => !inFlight.includes(comment.id))), [comments, inFlight]);
}
