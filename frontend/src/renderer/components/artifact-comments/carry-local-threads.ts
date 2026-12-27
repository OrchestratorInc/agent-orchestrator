import { useSyncExternalStore } from "react";
import type { ArtifactComment, ArtifactCommentAnchor, ArtifactCommentThread } from "../../../shared/artifact-comments";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { ELEMENT_SETTLED_MS, useArtifactCommentsStore, type LocalArtifactThread } from "../../stores/artifact-comments-store";
import { heldArtifactNoteIds } from "../chat/ArtifactNotesCards";
import { publishedThreadAsLocal, publishedThreadFor } from "./published-threads";

/** A thread's place on the link, and its first comment (the place alone has a stand-in text). */
export async function publishedThreadStart(thread: LocalArtifactThread, emptyText: string, path: string): Promise<{ anchor: ArtifactCommentAnchor; body: string }> {
	return publishedThreadFor(thread.place, path, thread.comments[0]?.body.trim() || emptyText);
}

/** The thread's place without where its element was picked, for a page that may hold another there. */
function withoutPath(thread: LocalArtifactThread): LocalArtifactThread {
	return thread.place.kind === "described" && thread.place.path ? { ...thread, place: { kind: "described", where: thread.place.where } } : thread;
}

/** A comment's id for one version of the page: the same on every retry, its own on each version. */
export async function versionClientId(id: string, version: number): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${id}\u0000${version}`)));
	hash[6] = (hash[6]! & 0x0f) | 0x50;
	hash[8] = (hash[8]! & 0x3f) | 0x80;
	const hex = [...hash.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `partial`: of the `failed`, those with some of their comments on the page already. */
type CarryOutcome = { carried: number; failed: number; partial: number };

// Moves still running, by the file's threads key: one outlives the popover that started it.
const runningCarries = new Map<string, { run: Promise<CarryOutcome>; all: boolean }>();
const runningListeners = new Set<() => void>();

function setRunning(key: string, running: { run: Promise<CarryOutcome>; all: boolean } | undefined): void {
	if (running) runningCarries.set(key, running);
	else runningCarries.delete(key);
	for (const listener of runningListeners) listener();
}

function subscribeRunning(listener: () => void): () => void {
	runningListeners.add(listener);
	return () => runningListeners.delete(listener);
}

/** Whether the file's threads are being moved, wherever that was started. */
export function useCarryingThreads(key: string): boolean {
	return useSyncExternalStore(subscribeRunning, () => runningCarries.has(key));
}

/** Which threads were written on the page the link serves; asked only when one is on an element, whose path holds on that page alone. */
export type OnPublishedPage = () => Promise<(thread: LocalArtifactThread) => boolean>;

/** Whether the link still serves what a publish put on it; asked once the version its threads go on is read. */
export type ServesPublished = () => Promise<boolean>;

/** Moves the file's open threads that `goes` picks (those written on the version published), or all of them. One move per file: a second would take a thread the first just moved for a deleted one, and unpublish it. It waits, so its result is of its own threads; two of all the threads are one move. `started`: only onto the copy each already has on the link, making none. */
export async function carryLocalThreads(client: CloudCpClient, linkId: string, key: string, emptyText: string, goes?: (thread: LocalArtifactThread) => boolean, onPage: OnPublishedPage = async () => goes ?? (() => false), servesIt?: ServesPublished, started = false): Promise<CarryOutcome> {
	for (let running = runningCarries.get(key); running; running = runningCarries.get(key)) {
		if (running.all && !goes) return running.run;
		await running.run.catch(() => undefined);
	}
	const run = carryThreads(client, linkId, key, emptyText, goes ?? (() => true), onPage, servesIt, started).finally(() => setRunning(key, undefined));
	setRunning(key, { run, all: !goes });
	return run;
}

/** The one of the link's `threads` made from the thread kept here as `id`, whichever version it was made on. */
export async function madeFromHere(id: string, threads: readonly ArtifactCommentThread[]): Promise<ArtifactCommentThread | undefined> {
	const there = threads.filter((thread) => thread.comments[0] && !thread.comments[0].deleted);
	const ids = new Map(await Promise.all([...new Set(there.map((thread) => thread.version))].map(async (at) => [at, await versionClientId(id, at)] as const)));
	return there.find((thread) => thread.comments[0]!.clientId === ids.get(thread.version));
}

/** Takes threads the link already has off this computer: ones it took while its answer was lost, or as the app closed. One changed here since stays, to move with its changes. */
async function dropThreadsOnLink(key: string, threads: readonly ArtifactCommentThread[]): Promise<void> {
	const { getState } = useArtifactCommentsStore;
	for (const { id } of getState().pending[key]?.threads ?? []) {
		const there = await madeFromHere(id, threads);
		const moved = there && publishedThreadAsLocal(there);
		const artifact = getState().pending[key];
		const kept = artifact?.threads?.find((thread) => thread.id === id);
		if (!moved || !kept || kept.resolvedAt || kept.comments.length > 1 || kept.comments[0]!.editedAt || getState().confirming.includes(id) || runningCarries.has(key)) continue;
		getState().moveThreadToLink(key, id, moved, heldArtifactNoteIds(artifact!.sessionId, artifact!.hostId));
	}
}

const finishing = new Set<string>();
/** Threads whose move to a link was tried again by itself since the app started: once each, or every read of the link would. */
const retried = new Set<string>();

/**
 * Finishes what the app closed, or lost the link, in the middle of: what was deleted here since is deleted on the link,
 * then the rest of each thread already there follows it. One that cannot be finished stays, and deleting it here still
 * deletes its copy. `readAt`: when the read of every version's threads began, if they were read. Whether anything
 * changed on the link.
 */
export async function finishMoves(client: CloudCpClient, linkId: string, key: string, threads: readonly ArtifactCommentThread[], readAt: number | undefined, emptyText: string, onPage?: OnPublishedPage): Promise<boolean> {
	if (finishing.has(linkId) || runningCarries.has(key)) return false;
	finishing.add(linkId);
	try {
		const { getState } = useArtifactCommentsStore;
		await dropThreadsOnLink(key, threads);
		let changed = false;
		for (const item of getState().deletedWhileMoving.filter(({ link }) => link === linkId)) {
			const there = await madeFromHere(item.threadId, threads);
			const ids = there ? await Promise.all(item.ids.map((id) => versionClientId(id, there.version))) : [];
			const left = there?.comments.filter((comment) => !comment.deleted && ids.includes(comment.clientId)) ?? [];
			try {
				// The first comment goes last: it finds the thread again if one is refused.
				for (const comment of left.reverse()) {
					await client.deleteArtifactShareComment(linkId, comment.id);
					changed = true;
				}
			} catch {
				continue;
			}
			// One not there may still have been on its way when the link was read.
			if (left.length === ids.length && there || (readAt !== undefined && readAt - item.at > ELEMENT_SETTLED_MS)) getState().forgetDeleted(item);
		}
		const begun = (getState().pending[key]?.threads ?? []).filter((thread) => thread.movingTo === linkId && !retried.has(`${linkId}\u0000${thread.id}`) && !thread.resolvedAt && !getState().confirming.includes(thread.id));
		const started = new Set((await Promise.all(begun.map(async ({ id }) => ((await madeFromHere(id, threads)) ? [id] : [])))).flat());
		if (started.size === 0) return changed;
		for (const id of started) retried.add(`${linkId}\u0000${id}`);
		await carryLocalThreads(client, linkId, key, emptyText, (thread) => started.has(thread.id), onPage, undefined, true).catch(() => undefined);
		return true;
	} finally {
		finishing.delete(linkId);
	}
}

/** Safe to retry: each write's id comes from the thread and page version, so the server keeps one copy. */
async function carryThreads(client: CloudCpClient, linkId: string, key: string, emptyText: string, goes: (thread: LocalArtifactThread) => boolean, onPage: OnPublishedPage, servesIt?: ServesPublished, started = false): Promise<CarryOutcome> {
	const artifact = useArtifactCommentsStore.getState().pending[key];
	// One the link is taking already goes on its own.
	const { confirming } = useArtifactCommentsStore.getState();
	const threads = (artifact?.threads ?? []).filter((thread) => !thread.resolvedAt && !confirming.includes(thread.id) && goes(thread));
	if (!artifact || threads.length === 0) return { carried: 0, failed: 0, partial: 0 };
	const readLink = async () => {
		const listed = await client.listArtifactShareComments(linkId, { allVersions: true });
		return listed.notModified ? { version: 1, threads: [] } : listed.snapshot;
	};
	let link = await readLink();
	let atPath: (thread: LocalArtifactThread) => boolean = () => false;
	if (threads.some((thread) => thread.place.kind === "described" && thread.place.path)) {
		const onIt = await onPage();
		const now = await readLink();
		// The answer is this version's only when the link was on it throughout.
		if (now.version === link.version) atPath = onIt;
		link = now;
	}
	// Republished from elsewhere meanwhile, that version is another's: the threads stay here.
	if (servesIt && !(await servesIt())) return { carried: 0, failed: threads.length, partial: 0 };
	const { version, threads: onLink } = link;
	const current = (id: string) => useArtifactCommentsStore.getState().pending[key]?.threads?.find((item) => item.id === id);
	let carried = 0;
	let failed = 0;
	let partial = 0;
	for (const listed of threads) {
		// Deleted or resolved since the list was read: not published.
		if (!current(listed.id) || current(listed.id)!.resolvedAt) continue;
		useArtifactCommentsStore.getState().setMovingTo(key, listed.id, linkId);
		const thread = current(listed.id)!;
		const made: string[] = [];
		try {
			const { anchor, body } = await publishedThreadStart(atPath(thread) ? thread : withoutPath(thread), emptyText, artifact.path);
			// Made by an earlier try on a version before this one, its answer lost: moved again, it would be there twice.
			const earlier = await madeFromHere(thread.id, started ? onLink : onLink.filter((item) => item.version < version));
			// Its copy was deleted on the link meanwhile: it is not put back.
			if (started && !earlier) continue;
			const created = earlier ?? await client.createArtifactShareThread(linkId, { version, anchor, body, clientId: await versionClientId(thread.id, version) });
			if (!earlier && created.version !== version) throw new AoError("ARTIFACT_THREAD_OTHER_VERSION", "The thread is on another version.");
			// A retry gets back what an earlier try made: text edited here since then is brought over.
			const root = created.comments[0];
			if (root) made.push(root.id);
			if (root && root.body.trim() !== body.trim()) await client.editArtifactShareComment(linkId, root.id, { body });
			const replies: ArtifactComment[] = [];
			for (const reply of thread.comments.slice(1)) {
				const posted = await client.replyArtifactShareThread(linkId, created.id, { body: reply.body, clientId: await versionClientId(reply.id, created.version) });
				made.push(posted.id);
				replies.push({ ...posted, body: reply.body });
				if (posted.body.trim() !== reply.body.trim()) await client.editArtifactShareComment(linkId, posted.id, { body: reply.body });
			}
			const now = current(thread.id);
			// Deleted while it went: its published copy goes too (a thread left with no comments goes with them).
			if (!now) {
				for (const id of made.reverse()) await client.deleteArtifactShareComment(linkId, id).catch(() => undefined);
				continue;
			}
			// Edited, replied to or resolved while it went: kept here, so that change is not lost.
			if (now !== thread) {
				failed += 1;
				partial += 1;
				continue;
			}
			// Replies others left there come last: a chat note of one comment finds it by its place among those from here.
			const others = created.comments.filter((comment) => !comment.deleted && !made.includes(comment.id));
			const moved = root && publishedThreadAsLocal({ ...created, anchor, comments: [{ ...root, body }, ...replies, ...others] });
			if (!moved) throw new AoError("ARTIFACT_THREAD_UNREADABLE", "The moved thread could not be read.");
			useArtifactCommentsStore.getState().moveThreadToLink(key, thread.id, moved, heldArtifactNoteIds(artifact.sessionId, artifact.hostId));
			carried += 1;
		} catch {
			failed += 1;
			if (made.length > 0) partial += 1;
		}
	}
	return { carried, failed, partial };
}
