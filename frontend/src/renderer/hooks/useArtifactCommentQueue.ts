import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import type { FileAnnotationTarget } from "../../shared/file-annotations";
import type { ActiveFileAnnotationTarget, FileAnnotationModel } from "../components/WorkspaceDiffView";
import { sendErrorMessage, type SessionMessageSender } from "../components/artifact-comments/ArtifactChatDock";
import { sendFileNotes } from "../components/artifact-comments/send-file-notes";
import { heldArtifactNoteIds } from "../components/chat/ArtifactNotesCards";
import { artifactCommentsKey, threadNoteText, useArtifactCommentsStore, useArtifactThreads, type PendingArtifactComment } from "../stores/artifact-comments-store";
import { useUiStore } from "../stores/ui-store";

/** An artifact beyond its path, as the views that list it know it. */
export type ArtifactIdentity = {
	/** Kept across renames; unset for a file AO does not track yet. */
	id?: string;
	/** Paths the file had before, most recent first. */
	previousPaths?: readonly string[];
	/** The file's current version (its last change), stamped on each new comment. */
	version?: string;
	/** Another file was renamed from this one's path: comments kept under the path may be that file's. */
	pathShared?: boolean;
};

/** What follows adding a comment: nothing, the chat box, or sending it now. */
export type ArtifactCommentThen = "note" | "chat" | "send";

/** What a comment box was opened on, in the words the agent gets. */
function artifactCommentPlace(target: FileAnnotationTarget): ArtifactCommentPlace {
	if (target.quote != null) return { kind: "selection", quote: target.quote };
	// A picked element with no text is told by what it is, not found again by its text.
	if (target.element != null) return { kind: "described", where: target.element };
	if (target.side !== "file" || target.line != null) {
		const line = target.newLine ?? target.line;
		if (line != null) {
			const endLine = target.endLine != null && target.endLine > line ? target.endLine : undefined;
			return { kind: "line", line, ...(endLine === undefined ? {} : { endLine }), ...(target.lineText != null ? { code: target.lineText } : {}) };
		}
	}
	return { kind: "file" };
}

/** Threads a Send N that did not finish got to the agent, with the text it has: the next one skips them. */
const deliveredThreads = new Map<string, string>();

/** The comment threads on one unpublished artifact; `comments` is each open thread's place and first comment. */
export function useArtifactCommentQueue({ artifact, canSend = true, hostId, name, onSent, path, sendMessage, sessionId }: {
	/** Who the file is beyond its path: its identity, which a rename keeps, and its version. */
	artifact?: ArtifactIdentity;
	/** The session takes messages: unset for an archived or deleted one, whose comments stay here. */
	canSend?: boolean;
	hostId?: string;
	name: string;
	/** Runs once every comment asked for was sent, as the Artifacts page opens the session. */
	onSent?: () => void;
	path: string;
	/** A cloud session's send; unset, the daemon's. */
	sendMessage?: SessionMessageSender;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const artifactId = artifact?.id || undefined;
	const key = artifactCommentsKey(sessionId, path, hostId, artifactId);
	const threads = useArtifactThreads(key);
	const comments = useMemo(() => threads.filter((thread) => !thread.resolvedAt).map((thread): PendingArtifactComment => ({
		id: thread.id, place: thread.place, feedback: thread.comments[0]?.body ?? "", createdAt: thread.createdAt, ...(thread.stamp ? { stamp: thread.stamp } : {}),
	})), [threads]);
	const stamp = artifact?.version;
	// Comments kept before AO tracked the file, or on a path it was renamed from, move to the file's own list.
	const previousPaths = (artifact?.previousPaths ?? []).join("\u0000");
	const pathShared = Boolean(artifact?.pathShared);
	useEffect(() => {
		const from = [...(pathShared ? [] : [path]), ...(previousPaths ? previousPaths.split("\u0000") : [])].map((other) => artifactCommentsKey(sessionId, other, hostId));
		useArtifactCommentsStore.getState().adopt(key, { sessionId, hostId, artifactId, path, name }, artifactId ? from : []);
	}, [artifactId, hostId, key, name, path, pathShared, previousPaths, sessionId]);

	const owner = useMemo(() => ({ sessionId, hostId, artifactId, path, name }), [artifactId, hostId, name, path, sessionId]);
	/** "tooLong" when a thread is too long for a message; "waiting" when an earlier message carries one. */
	const send = useCallback(async (threadIds?: readonly string[]) => {
		const store = useArtifactCommentsStore.getState();
		const open = (store.pending[key]?.threads ?? []).filter((thread) => !thread.resolvedAt && (!threadIds || threadIds.includes(thread.id)));
		// A thread a chat message carries now, or holds for its retry, is not added again: it would reach the agent twice.
		const held = heldArtifactNoteIds(sessionId, hostId);
		const going = new Set((store.pending[key]?.comments ?? []).filter((note) => note.threadId && (store.sending.includes(note.id) || held.has(note.id))).map((note) => note.threadId));
		const idle = open.filter((thread) => !going.has(thread.id));
		const unsent = threadIds ? idle : idle.filter((thread) => deliveredThreads.get(thread.id) !== threadNoteText(thread));
		// With every thread delivered, sending again means all of them.
		for (const thread of unsent.length > 0 || going.size > 0 ? unsent : idle) store.addThreadToChat(key, thread.id, undefined, held);
		// Only the open threads' notes: one put in the chat box before its thread was resolved stays there.
		const openIds = new Set(open.map((thread) => thread.id));
		const notes = new Map((useArtifactCommentsStore.getState().pending[key]?.comments ?? []).filter((note) => note.threadId && openIds.has(note.threadId)).map((note) => [note.id, note]));
		const outcome = await sendFileNotes(key, owner, sendMessage, t("remote.sendFailed"), new Set(notes.keys()), threadIds ? undefined : (ids) => {
			for (const id of ids) deliveredThreads.set(notes.get(id)!.threadId!, notes.get(id)!.feedback);
		});
		const finished = outcome.left === 0 && outcome.held === 0;
		if (finished && !threadIds) for (const id of openIds) deliveredThreads.delete(id);
		if (finished && outcome.sent > 0) onSent?.();
		return outcome.left > 0 ? "tooLong" : outcome.held > 0 ? "waiting" : outcome.sent > 0 ? "sent" : "tooLong";
	}, [hostId, key, onSent, owner, sendMessage, sessionId, t]);

	/** `then`: "chat" also puts the thread in the chat box; "send" sends it to the agent now. */
	const addAt = useCallback((place: ArtifactCommentPlace, feedback: string, then: ArtifactCommentThen = "note") => {
		if (place.kind === "file" && !feedback.trim()) return;
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place, body: feedback.trim(), ...(stamp ? { stamp } : {}) });
		if (!id) return;
		// A session that takes no messages has a chat box that never sends: the thread stays on the file alone.
		if (then === "chat" && canSend) store.addThreadToChat(key, id);
		if (then !== "send" || !canSend) return;
		const { showGlobalToast } = useUiStore.getState();
		void send([id]).then(
			(outcome) => (outcome === "sent" ? showGlobalToast(t("browser.sent"), undefined, "success") : showGlobalToast(t(sendOutcomeKey(outcome)), undefined, "error")),
			(error: unknown) => showGlobalToast(sendErrorMessage(error, t), undefined, "error"),
		);
	}, [canSend, key, owner, send, stamp, t]);
	const add = useCallback((target: FileAnnotationTarget, feedback: string, then: ArtifactCommentThen = "note") => addAt(artifactCommentPlace(target), feedback, then), [addAt]);

	return { key, owner, comments, threads, add, addAt, canSend, send };
}

export type ArtifactCommentQueue = ReturnType<typeof useArtifactCommentQueue>;

/** What to say when a send left threads in the chat box. */
export function sendOutcomeKey(outcome: "tooLong" | "waiting"): "artifactComments.local.tooLong" | "artifactComments.local.waiting" {
	return outcome === "waiting" ? "artifactComments.local.waiting" : "artifactComments.local.tooLong";
}

/** Comment boxes as note boxes: a comment becomes a thread on the file; Escape drops the box's text. */
export function useQueuedArtifactAnnotation(annotation: FileAnnotationModel, queue: ArtifactCommentQueue, enabled = true): FileAnnotationModel {
	const { add, canSend } = queue;
	return useMemo<FileAnnotationModel>(() => {
		if (!enabled) return annotation;
		const keep = (target: ActiveFileAnnotationTarget, text: string, then: ArtifactCommentThen = "note") => {
			add(target, text, then);
			annotation.cancel(target);
		};
		return {
			...annotation,
			add: (target, text) => keep(target, text),
			addToChat: (target, text) => keep(target, text, "chat"),
			sendInChat: (target, text) => keep(target, text, "send"),
			sendInChatDisabled: !canSend,
			// Every way a box would send leaves its note on the file instead.
			submit: async (target, text) => {
				if (target) {
					keep(target, text ?? annotation.draftFor(target));
					return;
				}
				// Every written box; an empty one opened last is not a note yet.
				for (const open of annotation.targets) {
					const draft = annotation.draftFor(open);
					if (draft.trim()) keep(open, draft);
				}
			},
		};
	}, [add, annotation, canSend, enabled]);
}
