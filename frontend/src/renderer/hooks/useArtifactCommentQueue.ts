import { useCallback, useEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import type { FileAnnotationTarget } from "../../shared/file-annotations";
import { fileAnnotationKey, type ActiveFileAnnotationTarget, type FileAnnotationModel } from "../components/WorkspaceDiffView";
import { sendErrorMessage, type SessionMessageSender } from "../components/artifact-comments/ArtifactChatDock";
import type { ArtifactThreadActions, Viewer } from "../components/artifact-comments/ArtifactCommentsPanel";
import { carryLocalThreads, finishMoves, madeFromHere, versionClientId } from "../components/artifact-comments/carry-local-threads";
import { publishedThreadAsLocal, publishedThreadFor, publishedThreadShown } from "../components/artifact-comments/published-threads";
import { sendFileNotes } from "../components/artifact-comments/send-file-notes";
import { isPendingId, useArtifactComments } from "../components/artifact-comments/useArtifactComments";
import { heldArtifactNoteIds } from "../components/chat/ArtifactNotesCards";
import { ARTIFACT_COMMENTS_POLL_INTERVAL_MS, editArtifactBodyQuote, readArtifactBodyQuote, type ArtifactCommentThread } from "../../shared/artifact-comments";
import { onPublishedPage, shownRevision, type PublishedFile } from "../lib/published-revision";
import { artifactCommentsKey, deliveredThreads, forgetDelivered, forgetLinkThreads, markDelivered, noteThreadId, threadNoteText, useArtifactCommentsStore, useArtifactThreads, withKeptText, type LocalArtifactThread, type PendingArtifactComment } from "../stores/artifact-comments-store";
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
	/** The file as it is published, to tell whether its link holds the version shown. */
	publishedFile?: PublishedFile;
};

/** What follows adding a comment: nothing, the chat box, or sending it now. */
export type ArtifactCommentThen = "note" | "chat" | "send";

/** What a comment box was opened on, in the words the agent gets. */
function artifactCommentPlace(target: FileAnnotationTarget): ArtifactCommentPlace {
	if (target.quote != null) return { kind: "selection", quote: target.quote };
	if (target.element != null) return { kind: "described", where: target.element, ...(target.elementPath ? { path: target.elementPath } : {}), ...(target.elementSignature ? { signature: target.elementSignature } : {}), ...(target.elementLinkText !== undefined ? { linkText: target.elementLinkText } : {}) };
	if (target.side !== "file" || target.line != null) {
		const line = target.newLine ?? target.line;
		if (line != null) {
			const endLine = target.endLine != null && target.endLine > line ? target.endLine : undefined;
			return { kind: "line", line, ...(endLine === undefined ? {} : { endLine }), ...(target.lineText != null ? { code: target.lineText } : {}) };
		}
	}
	return { kind: "file" };
}

/** A published file's threads, on its link rather than here. */
export type PublishedThreads = {
	thread: (id: string) => ArtifactCommentThread | undefined;
	actions: ArtifactThreadActions;
	viewer: Viewer;
	/** The file's threads still only on this computer, open or resolved: listed among the link's. */
	onlyHere: ReadonlySet<string>;
	/** How many of them are open, and putting those on the link. */
	keptHere: number;
	moveHere: () => Promise<{ failed: number; partial: number }>;
};

/** The comment threads on one artifact, kept here or, once published, on its link; `comments` is each open thread's place and first comment. */
export function useArtifactCommentQueue({ artifact, canSend: sessionTakesMessages = true, hostId, name, noFeedback = false, onSent, path, publishedSlug = null, publishedWithoutComments = false, sendMessage, sessionId }: {
	/** Who the file is beyond its path: its identity, which a rename keeps, and its version. */
	artifact?: ArtifactIdentity;
	/** The session takes messages: unset for an archived or deleted one, whose comments stay here. */
	canSend?: boolean;
	hostId?: string;
	name: string;
	/** Takes no new comments, as a file not registered as an artifact; the ones it has stay in use. */
	noFeedback?: boolean;
	/** Runs once every comment asked for was sent, as the Artifacts page opens the session. */
	onSent?: () => void;
	path: string;
	/** The file's published link: its threads are the link's, for everyone it is shared with. */
	publishedSlug?: string | null;
	/** The file is published on a link that takes no comments, as a PDF's: its threads stay on this computer. */
	publishedWithoutComments?: boolean;
	/** A cloud session's send; unset, the daemon's. */
	sendMessage?: SessionMessageSender;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const artifactId = artifact?.id || undefined;
	const key = artifactCommentsKey(sessionId, path, hostId, artifactId);
	const keptThreads = useArtifactThreads(key);
	const confirming = useArtifactCommentsStore((state) => state.confirming);
	// One the link is still taking shows as the link's.
	const localThreads = useMemo(() => (publishedSlug && confirming.length > 0 ? keptThreads.filter((thread) => !confirming.includes(thread.id)) : keptThreads), [confirming, keptThreads, publishedSlug]);
	const link = useArtifactComments(publishedSlug, { panelOpen: true, enabled: Boolean(publishedSlug) });
	const snapshot = publishedSlug ? link.snapshot : undefined;
	const elements = useArtifactCommentsStore((state) => state.elements);
	const linkThreads = useMemo(() => (snapshot?.threads ?? []).flatMap((thread) => {
		const read = publishedThreadAsLocal(thread);
		return read ? withKeptText(read, elements[read.id]?.text) : [];
	}), [elements, snapshot]);
	// Threads still only on this computer follow the link's, to read, change and send, until they are moved to it.
	const threads = useMemo(() => (publishedSlug ? [...linkThreads, ...localThreads] : localThreads), [linkThreads, localThreads, publishedSlug]);
	const linkThreadsRef = useRef(linkThreads);
	linkThreadsRef.current = linkThreads;
	// The link's line threads: the file shown may differ from any published version, so their line may hold other text now.
	const checkedLines = useMemo(() => new Set((snapshot?.threads ?? []).filter((thread) => thread.anchor.kind === "lines" && thread.anchor.excerpt).map((thread) => thread.id)), [snapshot]);
	// The chat box's notes of link threads follow each read of the link.
	const { allVersions, readAt } = link;
	useEffect(() => {
		if (snapshot) useArtifactCommentsStore.getState().syncSharedNotes(key, linkThreads, allVersions, readAt);
	}, [allVersions, key, linkThreads, readAt, snapshot]);
	useEffect(() => {
		if (!publishedSlug) forgetLinkThreads(key);
	}, [key, publishedSlug]);
	const stamp = artifact?.version;
	const publishedFile = artifact?.publishedFile;
	const { baseUrl } = link;
	const queryClient = useQueryClient();
	const version = snapshot?.version;
	// A link thread's element is found by its path only on the page it was picked on: the version shown, when the link serves that.
	const onElements = useMemo(() => new Set((snapshot?.threads ?? []).filter((thread) => thread.version === version && !isPendingId(thread.id) && thread.anchor.path !== "body").map((thread) => thread.id)), [snapshot, version]);
	const revisionKey = useCallback((at: number | undefined) => ["artifact-shown-revision", baseUrl, publishedSlug, at, stamp, publishedFile?.fingerprint], [baseUrl, publishedFile?.fingerprint, publishedSlug, stamp]);
	const { data: revision } = useQuery({
		queryKey: revisionKey(version),
		queryFn: () => shownRevision(baseUrl, publishedSlug!, publishedFile!, stamp),
		enabled: Boolean(publishedSlug && publishedFile) && linkThreads.some((thread) => !thread.resolvedAt && onElements.has(thread.id) && thread.place.kind === "described"),
		// A script or data file the page uses can change while the page does not: the answer is asked again, and not kept once the file is closed.
		staleTime: 0,
		gcTime: 0,
		refetchInterval: (query) => (query.state.data === "changed" ? false : ARTIFACT_COMMENTS_POLL_INTERVAL_MS),
	});
	// A link thread's card closes once the thread is resolved or gone, so Escape is not spent on it; one
	// asked for while already resolved (a chat note's) opens in the thread list instead.
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const lastShown = useRef<string | null>(null);
	useEffect(() => {
		if (!publishedSlug || !shownId) {
			lastShown.current = shownId;
			return;
		}
		const thread = threads.find((item) => item.id === shownId);
		if (!snapshot && !thread) {
			// A link thread asked for while the link cannot be read has no card to show: Escape is not spent on it.
			if (link.unreachable) useArtifactCommentsStore.getState().setShown(null);
			return;
		}
		const asked = shownId !== lastShown.current;
		lastShown.current = shownId;
		if (thread && !thread.resolvedAt) return;
		const store = useArtifactCommentsStore.getState();
		store.setShown(null);
		if (asked && thread) store.setListed({ key, id: shownId });
	}, [key, link.unreachable, publishedSlug, shownId, snapshot, threads]);
	// Only a published file's owner sends its threads, everyone's, to the agent. Until the link is read
	// (or while it cannot be), the session's owner, who alone sees its link here, still sends what is kept here.
	const canSend = sessionTakesMessages && (!publishedSlug || !snapshot || snapshot.you.isOwner);
	const canSendRef = useRef(canSend);
	canSendRef.current = canSend;
	const ownIds = useMemo(() => new Set(localThreads.map((thread) => thread.id)), [localThreads]);
	const placeShown = useCallback((thread: LocalArtifactThread): ArtifactCommentPlace => {
		const { id, place } = thread;
		if (place.kind !== "described" || ownIds.has(id) || (revision === "published" && onElements.has(id))) return place;
		// On another version its path may lead elsewhere: one from this computer is found again by what it was picked by.
		const element = elements[id];
		return { kind: "described", where: place.where, ...(element?.path ? { path: element.path, signature: element.signature } : {}) };
	}, [elements, onElements, ownIds, revision]);
	const comments = useMemo(() => threads.filter((thread) => !thread.resolvedAt).map((thread): PendingArtifactComment => ({
		id: thread.id,
		place: placeShown(thread),
		feedback: thread.comments[0]?.body ?? "", createdAt: thread.createdAt, ...(thread.stamp ? { stamp: thread.stamp } : {}),
	})), [placeShown, threads]);
	// Comments kept before AO tracked the file, or on a path it was renamed from, move to the file's own list.
	const previousPaths = (artifact?.previousPaths ?? []).join("\u0000");
	const pathShared = Boolean(artifact?.pathShared);
	useEffect(() => {
		const from = [...(pathShared ? [] : [path]), ...(previousPaths ? previousPaths.split("\u0000") : [])].map((other) => artifactCommentsKey(sessionId, other, hostId));
		useArtifactCommentsStore.getState().adopt(key, { sessionId, hostId, artifactId, path, name }, artifactId ? from : []);
	}, [artifactId, hostId, key, name, path, pathShared, previousPaths, sessionId]);

	// Comment mode ends once the file takes no new comments.
	useEffect(() => {
		if (noFeedback && useArtifactCommentsStore.getState().pickingFor === key) useArtifactCommentsStore.getState().setPicking(null);
	}, [key, noFeedback]);

	const owner = useMemo(() => ({ sessionId, hostId, artifactId, path, name }), [artifactId, hostId, name, path, sessionId]);
	const { markSent } = link;
	/** "tooLong" when a thread is too long for a message; "waiting" when an earlier message carries one. `made`: threads just started, not listed yet. */
	const send = useCallback(async (threadIds?: readonly string[], made: readonly LocalArtifactThread[] = []) => {
		const store = useArtifactCommentsStore.getState();
		// On a published file, a thread only on this computer goes as one of this file's own.
		const kept = (store.pending[key]?.threads ?? []).filter((thread) => !store.confirming.includes(thread.id));
		const localIds = new Set(kept.map((thread) => thread.id));
		const all = publishedSlug ? [...linkThreadsRef.current.filter((thread) => !made.some((item) => item.id === thread.id)), ...made, ...kept] : kept;
		const open = all.filter((thread) => !thread.resolvedAt && !isPendingId(thread.id) && (!threadIds || threadIds.includes(thread.id)));
		// A thread a chat message carries now, or holds for its retry, is not added again: it would reach the agent twice.
		const held = heldArtifactNoteIds(sessionId, hostId);
		const going = new Set((store.pending[key]?.comments ?? []).filter((note) => store.sending.includes(note.id) || held.has(note.id)).flatMap((note) => noteThreadId(note) ?? []));
		const idle = open.filter((thread) => !going.has(thread.id));
		const unsent = threadIds ? idle : idle.filter((thread) => deliveredThreads.get(thread.id) !== threadNoteText(thread));
		// With every thread delivered, sending again means all of them.
		for (const thread of unsent.length > 0 || going.size > 0 ? unsent : idle) {
			if (publishedSlug && !localIds.has(thread.id)) store.addSharedThreadToChat(key, owner, thread, undefined, held);
			else store.addThreadToChat(key, thread.id, undefined, held);
		}
		// Only the open threads' notes: one put in the chat box before its thread was resolved stays there.
		const openIds = new Set(open.map((thread) => thread.id));
		const notes = new Map((useArtifactCommentsStore.getState().pending[key]?.comments ?? []).filter((note) => openIds.has(noteThreadId(note) ?? "")).map((note) => [note.id, note]));
		const outcome = await sendFileNotes(key, owner, sendMessage, t("remote.sendFailed"), new Set(notes.keys()), (ids) => {
			for (const id of ids) {
				const threadId = noteThreadId(notes.get(id)!)!;
				markDelivered(threadId, notes.get(id)!.feedback);
				// Everyone on the link sees it went to the agent.
				if (publishedSlug && !localIds.has(threadId)) void markSent(threadId).catch(() => undefined);
			}
		});
		const finished = outcome.left === 0 && outcome.held === 0;
		if (finished && !threadIds) forgetDelivered(openIds);
		if (finished && outcome.sent > 0) onSent?.();
		return outcome.left > 0 ? "tooLong" : outcome.held > 0 ? "waiting" : outcome.sent > 0 ? "sent" : "tooLong";
	}, [hostId, key, markSent, onSent, owner, publishedSlug, sendMessage, sessionId, t]);

	const { createThread, refetch } = link;
	const versionRef = useRef(snapshot?.version);
	versionRef.current = snapshot?.version;
	/**
	 * A new thread on the link, once the version it was written on is confirmed as the published one. It is saved here
	 * first, with the id moving it later keeps, and leaves once the link returns it; when the link does not take it, it stays.
	 */
	const addOnLink = useCallback(async (place: ArtifactCommentPlace, body: string, then: ArtifactCommentThen, writtenOn: string | undefined) => {
		const slug = publishedSlug!;
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place, body, waitsFor: slug, ...(writtenOn ? { stamp: writtenOn } : {}) });
		store.setConfirming(id, true);
		const { showGlobalToast } = useUiStore.getState();
		let made: LocalArtifactThread | null;
		const shown: { revision: Awaited<ReturnType<typeof shownRevision>> } = { revision: "unknown" };
		const readVersion = async () => (await refetch({ throwOnError: true })).data!.snapshot.version;
		try {
			// Before the link's first read, its current version is read first: a thread goes on the version shown.
			let version = versionRef.current ?? (await readVersion());
			let republished = false;
			// The link's readers see only what was published: a comment on other text would show it to them.
			const confirm = async () => {
				const revision = publishedFile && writtenOn === stamp ? await shownRevision(baseUrl, slug, publishedFile, stamp) : "unknown";
				// The content compared is this version's only while the link is still on it.
				const now = await readVersion();
				republished = now !== version;
				version = now;
				if (!republished) {
					shown.revision = revision;
					queryClient.setQueryData(revisionKey(version), revision);
				}
				if (shown.revision !== "published") throw new AoError("ARTIFACT_NOT_PUBLISHED_VERSION", "The file shown is not known to be the published one.");
				if (!Object.values(useArtifactCommentsStore.getState().pending).some(({ threads }) => threads?.some((thread) => thread.id === id))) throw new AoError("ARTIFACT_COMMENT_REMOVED", "The comment was deleted with its file or session.");
			};
			// The link takes no empty comment: a place alone says so, as Move to page does.
			const start = await publishedThreadFor(place, path, body || t("artifactComments.local.pointComment"));
			store.setMovingTo(key, id, slug);
			const create = async () => createThread(start.anchor, start.body, await versionClientId(id, version), version, confirm);
			const created = await create().catch(async (error: unknown) => {
				if (republished) return create();
				// Its answer may be lost and the thread made.
				const there = shown.revision === "published" ? await refetch().then(({ data }) => madeFromHere(id, data?.snapshot.threads ?? [])) : undefined;
				if (!there) throw error;
				return there;
			});
			// The link keeps no quote on an older version's thread: the agent still gets the whole selection.
			made = publishedThreadAsLocal({ ...created, anchor: start.anchor });
			if (made) {
				store.moveThreadToLink(key, id, made);
				made = withKeptText(made, useArtifactCommentsStore.getState().elements[made.id]?.text);
			}
			store.setConfirming(id, false);
		} catch {
			store.setConfirming(id, false);
			// Deleted meanwhile, with its session or file.
			if (!useArtifactCommentsStore.getState().pending[key]?.threads?.some((thread) => thread.id === id)) return;
			const confirmed = shown.revision === "published";
			const keptHere = confirmed ? t("artifacts.share.keepThreadsFailed", { count: 1 }) : t(shown.revision === "changed" ? "artifactComments.local.changedSincePublish" : "artifactComments.local.unconfirmedPublish");
			const tone = confirmed ? "error" : "info";
			// With a send, one toast says both.
			if (then !== "send" || !canSendRef.current) showGlobalToast(keptHere, undefined, tone);
			if (!canSendRef.current) return;
			if (then === "chat") store.addThreadToChat(key, id);
			// Kept here, it still goes to the agent as asked.
			if (then === "send") {
				const outcome = await send([id]).then((sent) => t(sent === "sent" ? "browser.sent" : sendOutcomeKey(sent)), (error: unknown) => sendErrorMessage(error, t));
				showGlobalToast(keptHere, outcome, tone);
			}
			return;
		}
		if (!made || !canSendRef.current) return;
		if (then === "chat") useArtifactCommentsStore.getState().addSharedThreadToChat(key, owner, made);
		if (then !== "send") return;
		await send([made.id], [made]).then(
			(outcome) => (outcome === "sent" ? showGlobalToast(t("browser.sent"), undefined, "success") : showGlobalToast(t(sendOutcomeKey(outcome)), undefined, "error")),
			(error: unknown) => showGlobalToast(sendErrorMessage(error, t), undefined, "error"),
		);
	}, [baseUrl, createThread, key, owner, path, publishedFile, publishedSlug, queryClient, refetch, revisionKey, send, stamp, t]);

	/** `then`: "chat" also puts the thread in the chat box; "send" sends it to the agent now. `writtenOn`: the file's version its place is on. */
	const addAt = useCallback((place: ArtifactCommentPlace, feedback: string, then: ArtifactCommentThen = "note", writtenOn = stamp) => {
		if (noFeedback || (place.kind === "file" && !feedback.trim())) return;
		if (publishedSlug) {
			void addOnLink(place, feedback.trim(), then, writtenOn);
			return;
		}
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place, body: feedback.trim(), ...(writtenOn ? { stamp: writtenOn } : {}) });
		if (!id) return;
		// A session that takes no messages has a chat box that never sends: the thread stays on the file alone.
		if (then === "chat" && canSend) store.addThreadToChat(key, id);
		if (then !== "send" || !canSend) return;
		const { showGlobalToast } = useUiStore.getState();
		void send([id]).then(
			(outcome) => (outcome === "sent" ? showGlobalToast(t("browser.sent"), undefined, "success") : showGlobalToast(t(sendOutcomeKey(outcome)), undefined, "error")),
			(error: unknown) => showGlobalToast(sendErrorMessage(error, t), undefined, "error"),
		);
	}, [addOnLink, canSend, key, noFeedback, owner, publishedSlug, send, stamp, t]);
	const add = useCallback((target: FileAnnotationTarget, feedback: string, then: ArtifactCommentThen = "note", writtenOn?: string) => addAt(artifactCommentPlace(target), feedback, then, writtenOn), [addAt]);

	const { client, edit, remove, reply, setStatus } = link;
	const keptHere = publishedSlug ? localThreads.filter((thread) => !thread.resolvedAt).length : 0;
	const emptyText = t("artifactComments.local.pointComment");
	const onPage = useCallback(() => onPublishedPage(baseUrl, publishedSlug!, publishedFile, stamp), [baseUrl, publishedFile, publishedSlug, stamp]);
	const deletedWhileMoving = useArtifactCommentsStore((state) => state.deletedWhileMoving);
	useEffect(() => {
		if (!publishedSlug || !snapshot || (localThreads.length === 0 && !deletedWhileMoving.some((item) => item.link === publishedSlug))) return;
		void finishMoves(client, publishedSlug, key, snapshot.threads, allVersions ? readAt : undefined, emptyText, onPage).then((changed) => (changed ? refetch() : undefined));
	}, [allVersions, client, deletedWhileMoving, emptyText, key, localThreads, onPage, publishedSlug, readAt, refetch, snapshot]);
	const shownThreads = useMemo(() => new Map((snapshot?.threads ?? []).map((thread) => [thread.id, publishedThreadShown(thread)])), [snapshot]);
	// A thread's first comment is edited without the quote of its place, which stays in what the link keeps.
	const editShown = useCallback<typeof edit>((commentId, body, expectedBody) => {
		const thread = snapshot?.threads.find((item) => item.comments[0]?.id === commentId);
		const nextBody = thread ? editArtifactBodyQuote(thread.anchor, thread.comments[0]!.body, body) : body;
		const storedBody = thread?.comments[0]?.body;
		const shownBody = thread && storedBody !== undefined
			? readArtifactBodyQuote(thread.anchor, storedBody)?.comment ?? storedBody
			: undefined;
		const expected = expectedBody !== undefined && thread && storedBody !== undefined
			? (shownBody === expectedBody ? storedBody : editArtifactBodyQuote(thread.anchor, storedBody, expectedBody))
			: expectedBody;
		return edit(commentId, nextBody, expected);
	}, [edit, snapshot]);
	const removeShown = useCallback<typeof remove>(async (commentId) => {
		const thread = snapshot?.threads.find((item) => item.comments.some((comment) => comment.id === commentId));
		await remove(commentId);
		if (thread && !thread.comments.some((comment) => comment.id !== commentId && !comment.deleted)) useArtifactCommentsStore.getState().forgetElement(thread.id);
	}, [remove, snapshot]);
	const published = useMemo<PublishedThreads | null>(() => (publishedSlug ? {
		thread: (id) => shownThreads.get(id),
		actions: { edit: editShown, markSent, remove: removeShown, reply, setStatus },
		viewer: snapshot?.you ?? { userId: "", isOwner: false },
		onlyHere: ownIds,
		keptHere,
		// The moved threads show once the link is read again.
		moveHere: () => carryLocalThreads(client, publishedSlug, key, emptyText, undefined, onPage).finally(() => void refetch()),
	} : null), [client, editShown, emptyText, keptHere, key, markSent, onPage, ownIds, publishedSlug, refetch, removeShown, reply, setStatus, shownThreads, snapshot?.you]);
	/** Resolves or reopens a thread, here or on the link. */
	const setResolved = useCallback((threadId: string, resolved: boolean) => {
		if (!publishedSlug || ownIds.has(threadId)) {
			useArtifactCommentsStore.getState().setThreadResolved(key, threadId, resolved);
			return;
		}
		void setStatus(threadId, resolved ? "resolved" : "open").catch(() => useUiStore.getState().showGlobalToast(t("artifactComments.actionFailed"), undefined, "error"));
	}, [key, ownIds, publishedSlug, setStatus, t]);

	return { key, owner, comments, threads, add, addAt, canSend, checkedLines, noFeedback, send, published, publishedWithoutComments, setResolved, version: stamp };
}

export type ArtifactCommentQueue = ReturnType<typeof useArtifactCommentQueue>;

/** What to say when a send left threads in the chat box. */
export function sendOutcomeKey(outcome: "tooLong" | "waiting"): "artifactComments.local.tooLong" | "artifactComments.local.waiting" {
	return outcome === "waiting" ? "artifactComments.local.waiting" : "artifactComments.local.tooLong";
}

/** Comment boxes as note boxes: a comment becomes a thread on the file. */
export function useQueuedArtifactAnnotation(annotation: FileAnnotationModel, queue: ArtifactCommentQueue, enabled = true): FileAnnotationModel {
	const { add, canSend, version } = queue;
	return useMemo<FileAnnotationModel>(() => {
		if (!enabled) return annotation;
		const keep = (target: ActiveFileAnnotationTarget, text: string, then: ArtifactCommentThen = "note") => {
			const key = fileAnnotationKey(target);
			// The file may be rewritten while a box is open: its comment is on the version it was opened on.
			add(target, text, then, annotation.targets.find((open) => fileAnnotationKey(open) === key)?.writtenOn);
			// Added, it is no draft any more.
			annotation.setDraft(target, "");
			annotation.cancel(target);
		};
		return {
			...annotation,
			begin: (target) => annotation.begin(version ? { ...target, writtenOn: version } : target),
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
	}, [add, annotation, canSend, enabled, version]);
}
