import { useSyncExternalStore } from "react";
import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import {
	ARTIFACT_COMMENT_EMPTY_TEXT_HASH,
	ARTIFACT_COMMENT_MAX_BODY_LENGTH,
	ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH,
	imageCommentAnchor,
	videoCommentAnchor,
	type ArtifactCommentAnchor,
} from "../../../shared/artifact-comments";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { useArtifactCommentsStore, type LocalArtifactThread } from "../../stores/artifact-comments-store";
import { artifactCommentsKind } from "./ArtifactComments";

/** The whole published page: where a thread goes when its place has no element on the page yet. */
const WHOLE_PAGE = { path: "body", tag: "body", textHash: ARTIFACT_COMMENT_EMPTY_TEXT_HASH } as const;

/** The text a place points at, as the first comment quotes it on the whole page. */
function placeText(place: ArtifactCommentPlace): string | null {
	switch (place.kind) {
		case "selection": return place.quote;
		case "line": return place.code ?? null;
		case "described": return place.where;
		default: return null;
	}
}

/** The whole of a published file: a picture's page shows comments on the picture only, a video's at a moment only. */
function wholeFileAnchor(path: string, excerpt: string): ArtifactCommentAnchor {
	switch (artifactCommentsKind(path)) {
		case "image": return imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 });
		case "video": return videoCommentAnchor(0);
		default: return { ...WHOLE_PAGE, excerpt };
	}
}

/** Non-media threads go on the whole published file, quoting their place: it has no element to name yet. */
export function publishedThreadStart(thread: LocalArtifactThread, emptyText: string, path: string): { anchor: ArtifactCommentAnchor; body: string } {
	const first = thread.comments[0]?.body.trim() || emptyText;
	if (thread.place.kind === "media") return { anchor: thread.place.anchor, body: first };
	const quoted = placeText(thread.place)?.trim();
	const excerpt = (quoted ?? first).slice(0, ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH);
	return { anchor: wholeFileAnchor(path, excerpt), body: quoted ? withQuote(quoted, first) : first };
}

// The quote is shortened, never the comment, to fit the body limit.
function withQuote(quote: string, comment: string): string {
	const block = (text: string) => `> ${text.replace(/\n/g, "\n> ")}\n\n`;
	const room = ARTIFACT_COMMENT_MAX_BODY_LENGTH - comment.length;
	if (block(quote).length <= room) return block(quote) + comment;
	let kept = quote;
	while (kept && block(`${kept}…`).length > room) kept = kept.slice(0, -Math.max(1, block(`${kept}…`).length - room)).trimEnd();
	return kept ? block(`${kept}…`) + comment : comment;
}

/** A comment's id for one version of the page: the same on every retry, its own on each version. */
async function versionClientId(id: string, version: number): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${id}\u0000${version}`)));
	hash[6] = (hash[6]! & 0x0f) | 0x50;
	hash[8] = (hash[8]! & 0x3f) | 0x80;
	const hex = [...hash.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `partial`: of the `failed`, those with some of their comments on the page already. */
type CarryOutcome = { carried: number; failed: number; partial: number };

// Moves still running, by the file's threads key: one outlives the popover that started it.
const runningCarries = new Map<string, Promise<CarryOutcome>>();
const runningListeners = new Set<() => void>();

function setRunning(key: string, run: Promise<CarryOutcome> | undefined): void {
	if (run) runningCarries.set(key, run);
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

/** One move per file: a second would take a thread the first just moved for a deleted one, and unpublish it. */
export function carryLocalThreads(client: CloudCpClient, linkId: string, key: string, emptyText: string): Promise<CarryOutcome> {
	const running = runningCarries.get(key);
	if (running) return running;
	const run = carryThreads(client, linkId, key, emptyText).finally(() => setRunning(key, undefined));
	setRunning(key, run);
	return run;
}

/** Safe to retry: each write's id comes from the thread and page version, so the server keeps one copy. */
async function carryThreads(client: CloudCpClient, linkId: string, key: string, emptyText: string): Promise<CarryOutcome> {
	const artifact = useArtifactCommentsStore.getState().pending[key];
	const threads = (artifact?.threads ?? []).filter((thread) => !thread.resolvedAt);
	if (!artifact || threads.length === 0) return { carried: 0, failed: 0, partial: 0 };
	const listed = await client.listArtifactShareComments(linkId);
	const version = listed.notModified ? 1 : listed.snapshot.version;
	const current = (id: string) => useArtifactCommentsStore.getState().pending[key]?.threads?.find((item) => item.id === id);
	let carried = 0;
	let failed = 0;
	let partial = 0;
	for (const listed of threads) {
		// Deleted or resolved since the list was read: not published.
		const thread = current(listed.id);
		if (!thread || thread.resolvedAt) continue;
		const made: string[] = [];
		try {
			const { anchor, body } = publishedThreadStart(thread, emptyText, artifact.path);
			const created = await client.createArtifactShareThread(linkId, { version, anchor, body, clientId: await versionClientId(thread.id, version) });
			if (created.version !== version) throw new AoError("ARTIFACT_THREAD_OTHER_VERSION", "The thread is on another version.");
			// A retry gets back what an earlier try made: text edited here since then is brought over.
			const root = created.comments[0];
			if (root) made.push(root.id);
			if (root && root.body.trim() !== body.trim()) await client.editArtifactShareComment(linkId, root.id, { body });
			for (const reply of thread.comments.slice(1)) {
				const posted = await client.replyArtifactShareThread(linkId, created.id, { body: reply.body, clientId: await versionClientId(reply.id, version) });
				made.push(posted.id);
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
			useArtifactCommentsStore.getState().removeThreadKeepingNotes(key, thread.id);
			carried += 1;
		} catch {
			failed += 1;
			if (made.length > 0) partial += 1;
		}
	}
	return { carried, failed, partial };
}
