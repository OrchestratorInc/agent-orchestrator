import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCloudCp } from "../../hooks/useCloudCp";
import { CloudCpError } from "../../lib/cloud-cp";
import {
	ARTIFACT_COMMENTS_POLL_INTERVAL_MS,
	type ArtifactComment,
	type ArtifactCommentAnchor,
	type ArtifactCommentsSnapshot,
	type ArtifactCommentThread,
	type ArtifactCommentThreadStatus,
} from "../../../shared/artifact-comments";

/** How often an open panel asks whether anything changed. */
const ARTIFACT_COMMENTS_POLL_MS = ARTIFACT_COMMENTS_POLL_INTERVAL_MS;

/** `readAt`: when the read began, so what it lacks was not there then. */
type Cached = { snapshot: ArtifactCommentsSnapshot; etag: string | null; readAt: number };

export const artifactCommentsQueryKey = (baseUrl: string, userId: string, slug: string) =>
	["artifact-share-comments", baseUrl, userId, slug] as const;

/** A write shown before the control plane has it. */
type PendingWrite =
	| { kind: "thread"; clientId: string; anchor: ArtifactCommentAnchor; body: string; at: string }
	| { kind: "reply"; clientId: string; threadId: string; body: string; at: string }
	| { kind: "status"; clientId: string; threadId: string; status: ArtifactCommentThreadStatus };

export class ArtifactCommentEditConflictError extends Error {
	constructor(readonly reason: "changed" | "deleted" | "unverified") {
		super(`Artifact comment edit conflict: ${reason}`);
		this.name = "ArtifactCommentEditConflictError";
	}
}

/** Marks a comment or thread that only exists on this screen so far. */
const PENDING_ID_PREFIX = "pending:";

export function isPendingId(id: string): boolean {
	return id.startsWith(PENDING_ID_PREFIX);
}

function withPending(snapshot: ArtifactCommentsSnapshot, pending: readonly PendingWrite[]): ArtifactCommentsSnapshot {
	if (pending.length === 0) return snapshot;
	const you = { id: snapshot.you.userId, name: "" };
	// A poll that lands before a write's response already has its row: no second copy.
	const saved = new Set(snapshot.threads.flatMap((thread) => thread.comments.map((comment) => comment.clientId)));
	let threads = snapshot.threads;
	for (const write of pending) {
		if (write.kind !== "status" && saved.has(write.clientId)) continue;
		if (write.kind === "thread") {
			const threadId = PENDING_ID_PREFIX + write.clientId;
			const comment: ArtifactComment = { id: threadId, threadId, author: you, clientId: write.clientId, body: write.body, createdAt: write.at, editedAt: null, deleted: false };
			threads = [...threads, {
				id: threadId, version: snapshot.version, status: "open", anchor: write.anchor, createdAt: write.at, updatedAt: write.at,
				resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0, comments: [comment],
			}];
		} else if (write.kind === "reply") {
			const comment: ArtifactComment = { id: PENDING_ID_PREFIX + write.clientId, threadId: write.threadId, author: you, clientId: write.clientId, body: write.body, createdAt: write.at, editedAt: null, deleted: false };
			threads = threads.map((thread) => thread.id === write.threadId ? { ...thread, comments: [...thread.comments, comment] } : thread);
		} else {
			threads = threads.map((thread) => thread.id === write.threadId ? { ...thread, status: write.status } : thread);
		}
	}
	return { ...snapshot, threads };
}

function replaceThread(snapshot: ArtifactCommentsSnapshot, next: ArtifactCommentThread): ArtifactCommentsSnapshot {
	const known = snapshot.threads.some((thread) => thread.id === next.id);
	return { ...snapshot, threads: known ? snapshot.threads.map((thread) => thread.id === next.id ? next : thread) : [...snapshot.threads, next] };
}

/** Whether an error means the link is gone or no longer opens for this person. */
function isLostAccess(error: unknown): boolean {
	return error instanceof CloudCpError && error.status === 404;
}

/**
 * One published link's comments for the signed-in person: every version's
 * threads (the snapshot's version is the current one), read with its ETag so
 * an unchanged read is a 304.
 * Read once when a published file opens (the header count) and again when
 * the window regains focus; while `panelOpen`, also every 30 seconds while
 * the document is visible, and right after each of this person's writes.
 * Opening the panel adds an observer, which reads at once (nothing is ever
 * fresh), so there is no separate read for it.
 * Nothing streams. Writes show at once and are replaced by the saved row.
 */
export function useArtifactComments(slug: string | null, { panelOpen = false, enabled = true }: { panelOpen?: boolean; enabled?: boolean } = {}) {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const key = useMemo(() => artifactCommentsQueryKey(baseUrl, userId, slug ?? ""), [baseUrl, slug, userId]);
	const query = useQuery({
		queryKey: key,
		enabled: enabled && ready && Boolean(slug),
		staleTime: 0,
		refetchOnWindowFocus: true,
		refetchInterval: panelOpen ? ARTIFACT_COMMENTS_POLL_MS : false,
		refetchIntervalInBackground: false,
		retry: (count, error) => !isLostAccess(error) && count < 1,
		queryFn: async ({ signal }): Promise<Cached> => {
			const previous = queryClient.getQueryData<Cached>(key);
			const readAt = Date.now();
			const result = await client.listArtifactShareComments(slug!, { signal, allVersions: true, ...(previous?.etag ? { etag: previous.etag } : {}) });
			if (result.notModified) {
				// Same snapshot: nothing downstream redraws.
				if (previous) return { ...previous, readAt };
				const fresh = await client.listArtifactShareComments(slug!, { signal, allVersions: true });
				if (fresh.notModified) throw new CloudCpError("The control plane answered 304 to a first read.", { status: 304 });
				return { snapshot: fresh.snapshot, etag: fresh.etag, readAt };
			}
			return { snapshot: result.snapshot, etag: result.etag, readAt };
		},
	});

	const [pending, setPending] = useState<PendingWrite[]>([]);
	useEffect(() => setPending([]), [slug]);
	const snapshot = useMemo(
		() => query.data ? withPending(query.data.snapshot, pending) : undefined,
		[pending, query.data],
	);

	const patch = useCallback((update: (snapshot: ArtifactCommentsSnapshot) => ArtifactCommentsSnapshot) => {
		queryClient.setQueryData<Cached>(key, (current) => current ? { ...current, snapshot: update(current.snapshot) } : current);
	}, [key, queryClient]);

	/** Runs a write with its optimistic copy shown, then reads the new snapshot. */
	const write = useCallback(async <T>(optimistic: PendingWrite | null, run: () => Promise<T>, apply: (result: T) => void): Promise<T> => {
		if (optimistic) setPending((current) => [...current, optimistic]);
		try {
			const result = await run();
			apply(result);
			return result;
		} finally {
			if (optimistic) setPending((current) => current.filter((item) => item.clientId !== optimistic.clientId));
			void queryClient.invalidateQueries({ queryKey: key, exact: true });
		}
	}, [key, queryClient]);

	const actions = useMemo(() => ({
		/** On `version`, or the current one. `allowed` runs first, with the thread already shown; it is not created when that throws. */
		createThread: (anchor: ArtifactCommentAnchor, body: string, clientId: string, version = query.data?.snapshot.version ?? 1, allowed?: () => Promise<void>) => {
			return write(
				{ kind: "thread", clientId, anchor, body, at: new Date().toISOString() },
				async () => {
					await allowed?.();
					return client.createArtifactShareThread(slug!, { version, anchor, body, clientId });
				},
				(thread) => patch((current) => replaceThread(current, thread)),
			);
		},
		reply: (threadId: string, body: string, clientId: string) => write(
			{ kind: "reply", clientId, threadId, body, at: new Date().toISOString() },
			() => client.replyArtifactShareThread(slug!, threadId, { body, clientId }),
			(comment) => patch((current) => ({
				...current,
				threads: current.threads.map((thread) => thread.id === threadId && !thread.comments.some((item) => item.id === comment.id || item.clientId === comment.clientId)
					? { ...thread, comments: [...thread.comments, comment] }
					: thread),
			})),
		),
		setStatus: (threadId: string, status: ArtifactCommentThreadStatus) => write(
			{ kind: "status", clientId: crypto.randomUUID(), threadId, status },
			() => client.setArtifactShareThreadStatus(slug!, threadId, status),
			(thread) => patch((current) => replaceThread(current, thread)),
		),
		edit: async (commentId: string, body: string, expectedBody?: string) => {
			if (expectedBody !== undefined) {
				const readAt = Date.now();
				let fresh: Awaited<ReturnType<typeof client.listArtifactShareComments>>;
				try {
					fresh = await client.listArtifactShareComments(slug!, { allVersions: true });
				} catch {
					throw new ArtifactCommentEditConflictError("unverified");
				}
				if (fresh.notModified) throw new ArtifactCommentEditConflictError("unverified");
				queryClient.setQueryData<Cached>(key, { snapshot: fresh.snapshot, etag: fresh.etag, readAt });
				const current = fresh.snapshot.threads.flatMap((thread) => thread.comments).find((comment) => comment.id === commentId);
				if (!current || current.deleted) throw new ArtifactCommentEditConflictError("deleted");
				if (current.body !== expectedBody) throw new ArtifactCommentEditConflictError("changed");
			}
			return write(
				null,
				() => client.editArtifactShareComment(slug!, commentId, { body }),
				(comment) => patch((current) => ({
					...current,
					threads: current.threads.map((thread) => ({ ...thread, comments: thread.comments.map((item) => item.id === comment.id ? comment : item) })),
				})),
			);
		},
		remove: (commentId: string) => write(null, () => client.deleteArtifactShareComment(slug!, commentId), () => undefined),
		markSent: (threadId: string) => write(
			null,
			() => client.markArtifactShareThreadSent(slug!, threadId),
			(thread) => patch((current) => replaceThread(current, thread)),
		),
	}), [client, key, patch, query.data?.snapshot.version, queryClient, slug, write]);

	const openCount = snapshot?.threads.filter((thread) => thread.status === "open").length ?? 0;
	return {
		baseUrl,
		client,
		snapshot,
		openCount,
		// The last read of the link failed; with nothing read before, until one succeeds, also while it is tried again.
		unreachable: query.isError || (!query.data && query.errorUpdateCount > 0),
		// The read has every version's threads: a control plane from before ?versions=all sends only the current one's.
		allVersions: /-all"?$/.test(query.data?.etag ?? ""),
		/** When the last read the link answered began, with a change or not. */
		readAt: query.data?.readAt,
		refetch: query.refetch,
		...actions,
	};
}

export type ArtifactCommentsState = ReturnType<typeof useArtifactComments>;
