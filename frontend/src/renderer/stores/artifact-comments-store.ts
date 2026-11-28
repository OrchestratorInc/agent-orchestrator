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
	/** Unsent comments per artifact, kept across restarts until they are sent or removed. */
	pending: Record<string, PendingArtifact>;
	/** The artifact each session's viewer shows, by session key. Not saved. */
	focused: Record<string, FocusedArtifact | undefined>;
	/** The artifact whose review list is open, if any. Not saved. */
	reviewOpenFor: string | null;
	add: (key: string, name: string, comment: Omit<PendingArtifactComment, "id" | "createdAt">) => void;
	/** Puts comments back where they were, as after a send that failed. */
	restore: (key: string, name: string, comments: PendingArtifactComment[]) => void;
	remove: (key: string, id: string) => void;
	/** Takes the comments out of the list, as a send starts. */
	take: (key: string, ids: readonly string[]) => void;
	clear: (key: string) => void;
	setFocused: (sessionKey: string, artifact: FocusedArtifact | undefined) => void;
	setReviewOpen: (key: string | null) => void;
};

function withComments(pending: Record<string, PendingArtifact>, key: string, name: string, comments: PendingArtifactComment[]): Record<string, PendingArtifact> {
	const { [key]: _previous, ...rest } = pending;
	const next = comments.length > 0 ? { ...rest, [key]: { name, comments } } : rest;
	savePending(next);
	return next;
}

export const useArtifactCommentsStore = create<ArtifactCommentsState>((set) => ({
	pending: readPending(),
	focused: {},
	reviewOpenFor: null,
	add: (key, name, comment) => set((state) => ({
		pending: withComments(state.pending, key, name, [
			...(state.pending[key]?.comments ?? []),
			{ ...comment, id: crypto.randomUUID(), createdAt: new Date().toISOString() },
		]),
	})),
	restore: (key, name, comments) => set((state) => {
		const current = state.pending[key]?.comments ?? [];
		const missing = comments.filter((comment) => !current.some((item) => item.id === comment.id));
		const merged = [...missing, ...current].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		return { pending: withComments(state.pending, key, name, merged) };
	}),
	remove: (key, id) => set((state) => {
		const artifact = state.pending[key];
		if (!artifact) return {};
		return { pending: withComments(state.pending, key, artifact.name, artifact.comments.filter((comment) => comment.id !== id)) };
	}),
	take: (key, ids) => set((state) => {
		const artifact = state.pending[key];
		if (!artifact) return {};
		return { pending: withComments(state.pending, key, artifact.name, artifact.comments.filter((comment) => !ids.includes(comment.id))) };
	}),
	clear: (key) => set((state) => ({
		pending: withComments(state.pending, key, state.pending[key]?.name ?? "", []),
		reviewOpenFor: state.reviewOpenFor === key ? null : state.reviewOpenFor,
	})),
	setFocused: (sessionKey, artifact) => set((state) => {
		const current = state.focused[sessionKey];
		if (current === artifact || (current && artifact && current.key === artifact.key && current.send === artifact.send && current.name === artifact.name)) return {};
		return { focused: { ...state.focused, [sessionKey]: artifact } };
	}),
	setReviewOpen: (key) => set({ reviewOpenFor: key }),
}));

const NO_COMMENTS: readonly PendingArtifactComment[] = [];

/** The unsent comments on one artifact, oldest first. */
export function usePendingArtifactComments(key: string | null): readonly PendingArtifactComment[] {
	return useArtifactCommentsStore((state) => (key ? state.pending[key]?.comments : undefined) ?? NO_COMMENTS);
}
