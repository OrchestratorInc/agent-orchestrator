import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatArtifactCommentBatches, type ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import type { FileAnnotationTarget } from "../../shared/file-annotations";
import type { ActiveFileAnnotationTarget, FileAnnotationModel } from "../components/WorkspaceDiffView";
import { apiErrorException } from "../lib/api-error-exception";
import { apiErrorMessage } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import {
	artifactCommentsKey,
	artifactCommentsSessionKey,
	useArtifactCommentsStore,
	usePendingArtifactComments,
	type ArtifactCommentSender,
	type PendingArtifactComment,
	unsentArtifactComments,
} from "../stores/artifact-comments-store";

export type ArtifactCommentQueueStatus = "idle" | "sending" | "sent" | "error";

/** What a comment box was opened on, in the words the agent gets. */
export function artifactCommentPlace(target: FileAnnotationTarget): ArtifactCommentPlace {
	if (target.quote != null) return { kind: "selection", quote: target.quote };
	// A picked element with no text is told by what it is, not found again by its text.
	if (target.element != null) return { kind: "described", where: target.element };
	if (target.side !== "file" || target.line != null) {
		const line = target.newLine ?? target.line;
		if (line != null) return target.lineText != null ? { kind: "line", line, code: target.lineText } : { kind: "line", line };
	}
	return { kind: "file" };
}

/** The daemon's (or another host's) send to a session, as file feedback uses. */
export function daemonArtifactCommentSender(sessionId: string, hostId: string | undefined, fallbackError: string): ArtifactCommentSender {
	return async (message) => {
		const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/send", {
			params: { path: { sessionId } },
			body: { message, userAuthored: true },
		});
		if (error) throw apiErrorException(error, fallbackError);
	};
}

/**
 * Sends `comments` on one artifact to its agent, as few whole messages as
 * fit the send limit (usually one). While a message is on its way its
 * comments are out of view and out of any other send, but still saved; each
 * message's comments are dropped only once it is accepted. A failed message
 * stops the rest and leaves its comments, and those after it, to send again;
 * a restart mid-send brings them back.
 */
export async function sendArtifactComments(key: string, path: string, name: string, comments: readonly PendingArtifactComment[], send: ArtifactCommentSender): Promise<void> {
	if (comments.length === 0) return;
	const ids = comments.map((comment) => comment.id);
	const store = useArtifactCommentsStore.getState();
	store.markSending(key, ids);
	const messages = formatArtifactCommentBatches({ path, name, comments: comments.map(({ place, feedback }) => ({ place, feedback })) });
	let sent = 0;
	try {
		for (const { message, count } of messages) {
			await send(message);
			store.settle(key, ids.slice(sent, sent + count));
			sent += count;
		}
	} catch (error) {
		store.unmarkSending(key, ids.slice(sent));
		throw error;
	}
}

/**
 * The unsent comments on one artifact and what can be done with them: add one,
 * remove one, send one at once, or send them all. While `focused`, this is the
 * artifact the session's chat sends comments for along with a message.
 */
export function useArtifactCommentQueue({ focused = true, hostId, name, path, sendMessage, sessionId }: {
	focused?: boolean;
	hostId?: string;
	name: string;
	path: string;
	/** Sends to a cloud session's worker; without it the daemon sends. */
	sendMessage?: ArtifactCommentSender;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const key = artifactCommentsKey(sessionId, path, hostId);
	const comments = usePendingArtifactComments(key);
	const fallbackError = t("files.feedbackError");
	const send = useMemo<ArtifactCommentSender>(
		() => sendMessage ?? daemonArtifactCommentSender(sessionId, hostId, fallbackError),
		[fallbackError, hostId, sendMessage, sessionId],
	);
	const [status, setStatus] = useState<ArtifactCommentQueueStatus>("idle");
	const [error, setError] = useState("");
	/** How many comments the last send carried, for the "Sent N comments" notice. */
	const [sentCount, setSentCount] = useState(0);
	const sentTimer = useRef<number | null>(null);
	useEffect(() => () => {
		if (sentTimer.current !== null) window.clearTimeout(sentTimer.current);
	}, []);

	// Keyed by session alone: the chat names the same session whichever host it is on.
	const sessionKey = artifactCommentsSessionKey(sessionId);
	// Each view holds the focus while it shows; when the newest closes, the one under it has it again.
	const [focusToken] = useState(() => Symbol("artifact-comments-focus"));
	useEffect(() => {
		if (!focused) return;
		useArtifactCommentsStore.getState().holdFocus(sessionKey, focusToken, { key, path, name, send });
	}, [focusToken, focused, key, name, path, send, sessionKey]);
	useEffect(() => {
		if (!focused) return;
		return () => useArtifactCommentsStore.getState().releaseFocus(sessionKey, focusToken);
	}, [focusToken, focused, sessionKey]);

	/** Sends `list`; resolves whether it went, the error kept in `error`. */
	const run = useCallback(async (list: readonly PendingArtifactComment[]): Promise<boolean> => {
		if (sentTimer.current !== null) window.clearTimeout(sentTimer.current);
		setStatus("sending");
		setError("");
		try {
			await sendArtifactComments(key, path, name, list, send);
			setSentCount(list.length);
			setStatus("sent");
			// Long enough to reach View in chat.
			sentTimer.current = window.setTimeout(() => {
				sentTimer.current = null;
				setStatus("idle");
			}, 5000);
			return true;
		} catch (sendError) {
			setStatus("error");
			setError(apiErrorMessage(sendError, fallbackError));
			return false;
		}
	}, [fallbackError, key, name, path, send]);
	/** Sends one saved comment: Send to agent from its popover. */
	const sendOne = useCallback((id: string) => run(unsentArtifactComments(useArtifactCommentsStore.getState(), key).filter((comment) => comment.id === id)), [key, run]);

	/** Keeps a comment on `place` on the file's list, to send with the others. */
	const addAt = useCallback((place: ArtifactCommentPlace, feedback: string) => {
		if (!feedback.trim()) return;
		useArtifactCommentsStore.getState().add(key, name, { place, feedback: feedback.trim() });
		setStatus((current) => (current === "error" ? current : "idle"));
	}, [key, name]);
	/**
	 * Sends one comment on `place` straight away, leaving the others where they
	 * are. It is saved on the file's list first, so a failed send keeps it there
	 * to send again; an accepted one drops it.
	 */
	const sendAt = useCallback((place: ArtifactCommentPlace, feedback: string) => {
		if (!feedback.trim()) return Promise.resolve(false);
		const id = useArtifactCommentsStore.getState().add(key, name, { place, feedback: feedback.trim() });
		return sendOne(id);
	}, [key, name, sendOne]);
	const add = useCallback((target: FileAnnotationTarget, feedback: string) => addAt(artifactCommentPlace(target), feedback), [addAt]);
	const sendNow = useCallback((target: FileAnnotationTarget, feedback: string) => sendAt(artifactCommentPlace(target), feedback), [sendAt]);
	const sendAll = useCallback(() => run(unsentArtifactComments(useArtifactCommentsStore.getState(), key)), [key, run]);
	const remove = useCallback((id: string) => useArtifactCommentsStore.getState().remove(key, id), [key]);
	const clear = useCallback(() => useArtifactCommentsStore.getState().clear(key), [key]);

	return { key, sessionId, comments, status, error, sentCount, add, addAt, sendNow, sendAt, sendOne, sendAll, remove, clear };
}

export type ArtifactCommentQueue = ReturnType<typeof useArtifactCommentQueue>;

/**
 * An artifact's comment boxes, kept for sending together: a box's Add comment
 * puts its comment on the artifact's list and closes it, and Send now sends
 * just that comment, in the same one-message form. Closing a box (Cancel,
 * Escape) still drops what it held.
 */
export function useQueuedArtifactAnnotation(annotation: FileAnnotationModel, queue: ArtifactCommentQueue, enabled = true): FileAnnotationModel {
	const { add, sendNow, sendAll } = queue;
	return useMemo<FileAnnotationModel>(() => {
		if (!enabled) return annotation;
		const keep = (target: ActiveFileAnnotationTarget, text: string) => {
			add(target, text);
			annotation.cancel(target);
		};
		return {
			...annotation,
			add: keep,
			submit: async (target, text) => {
				if (target) {
					const draft = text ?? annotation.draftFor(target);
					annotation.cancel(target);
					await sendNow(target, draft);
					return;
				}
				// Every written box joins the list, and the list goes as one message.
				for (const open of annotation.targets) {
					const draft = annotation.draftFor(open);
					if (draft.trim()) keep(open, draft);
				}
				await sendAll();
			},
		};
	}, [add, annotation, enabled, sendAll, sendNow]);
}
