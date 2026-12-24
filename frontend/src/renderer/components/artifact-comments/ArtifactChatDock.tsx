import { useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { ArrowUp, Check } from "@/components/app-icons";
import { apiErrorException } from "../../lib/api-error-exception";
import { apiErrorMessage } from "../../lib/api-client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { clientForSessionHost } from "../../lib/host-clients";
import { cn } from "../../lib/utils";
import { artifactCommentsHost } from "../../stores/artifact-comments-store";
import { useUiStore } from "../../stores/ui-store";
import {
	ArtifactNotesCards,
	heldArtifactNoteIds,
	releaseCarriedArtifactComments,
	settleCarriedArtifactComments,
	takeSessionArtifactComments,
	useSessionArtifactNotes,
} from "../chat/ArtifactNotesCards";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { sendLongArtifactNotes } from "./send-long-notes";

/** Sends one message to a session's agent. */
export type SessionMessageSender = (message: string) => Promise<void>;

/** The daemon's limit on a message sent to a session (its send API's `message`). */
export const DAEMON_SEND_MAX_BYTES = 4096;

/** A send with no answer, or a failed one past the daemon's checks: it may have reached the agent. */
export class MaybeSentError extends Error {}

/** The daemon's (or another host's) send to a session, as the chat's own send would reach it. */
export function daemonSessionSender(sessionId: string, hostId: string | undefined, fallbackError: string): SessionMessageSender {
	return async (message) => {
		let result: Awaited<ReturnType<ReturnType<typeof clientForSessionHost>["POST"]>>;
		try {
			result = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/send", {
				params: { path: { sessionId } },
				body: { message, userAuthored: true },
			});
		} catch (cause) {
			throw new MaybeSentError(fallbackError, { cause });
		}
		if (!result.error) return;
		if (result.response.status >= 500) throw new MaybeSentError(apiErrorMessage(result.error, fallbackError), { cause: result.error });
		throw apiErrorException(result.error, fallbackError);
	};
}

/** Cloud answers a message it refused with a 4xx; anything else may have reached the agent. */
function cloudMaybeSent(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status < 400 || error.status >= 500);
}

/** What a failed send says: one that may have reached the agent says to look before sending again. */
export function sendErrorMessage(error: unknown, t: TFunction): string {
	return error instanceof MaybeSentError || cloudMaybeSent(error) ? t("artifactComments.local.maybeSent") : apiErrorMessage(error, t("remote.sendFailed"));
}

// Kept per session while the app runs: closing the preview or leaving full screen keeps the text.
const typedBySession = new Map<string, string>();

// A send failure goes to every open dock of the session: one opened while it sent shows it.
type SendFailure = { error: string; text: string };
const failureListeners = new Map<string, Set<(failure: SendFailure) => void>>();

function sendFailed(draftKey: string, failure: SendFailure) {
	for (const listener of failureListeners.get(draftKey) ?? []) listener(failure);
}

/** A failed send's text back in the box, above what was typed since: neither is lost. */
function withFailedText(current: string, failed: string): string {
	if (!failed || current.includes(failed)) return current;
	return current ? `${failed}\n\n${current}` : failed;
}

const utf8 = new TextEncoder();

/** A chat box for an artifact viewed away from its session's chat (full screen, the Artifacts page). */
export function ArtifactChatDock({ className, hostId, maxBytes, onOpenSession, send, sessionId }: {
	className?: string;
	hostId?: string;
	/** The most one message may hold, notes and text, for `send`. */
	maxBytes?: number;
	/** Opens the session's chat, after a send. */
	onOpenSession?: () => void;
	send: SessionMessageSender;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const draftKey = `${artifactCommentsHost(hostId) ?? ""}\u0000${sessionId}`;
	const [text, setTextState] = useState(() => typedBySession.get(draftKey) ?? "");
	const setText = (next: string) => {
		setTextState(next);
		if (next) typedBySession.set(draftKey, next);
		else typedBySession.delete(draftKey);
	};
	const notes = useSessionArtifactNotes(sessionId, hostId);
	const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">("idle");
	const [error, setError] = useState("");
	const sending = status === "sending";
	const enterSends = useUiStore((state) => state.chatSendKeyMode === "enter");
	// This dock's own send in flight: another's failure leaves it sending, Send held, until its own ends.
	const ownSend = useRef(false);
	useEffect(() => {
		const listener = (failure: SendFailure) => {
			if (ownSend.current) return;
			setTextState((current) => withFailedText(current, failure.text));
			setError(failure.error);
			setStatus("error");
		};
		const listeners = failureListeners.get(draftKey) ?? new Set();
		failureListeners.set(draftKey, listeners);
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) failureListeners.delete(draftKey);
		};
	}, [draftKey]);
	// Read from storage when the notes change (a message carrying some marks them), not per keystroke.
	const held = useMemo(() => heldArtifactNoteIds(sessionId, hostId), [hostId, notes, sessionId]);
	const sendable = notes.some((entry) => entry.notes.some((note) => !held.has(note.id)));
	const canSend = !sending && (sendable || Boolean(text.trim()));
	const submit = async () => {
		if (!canSend) return;
		const typed = text.trim();
		const carried = takeSessionArtifactComments(sessionId, hostId, typed, maxBytes, heldArtifactNoteIds(sessionId, hostId));
		// Text no note fits beside goes alone, as from the chat; with no text, notes too long for a message go as several.
		if (!carried && !typed && !sendable) return;
		const message = carried?.text ?? typed;
		if (maxBytes !== undefined && utf8.encode(message).length > maxBytes) {
			setError(t("artifactComments.dock.tooLong"));
			setStatus("error");
			return;
		}
		setStatus("sending");
		ownSend.current = true;
		setError("");
		// Dropped now so a dock reopened mid-send starts empty; a failure brings the text back.
		const kept = text;
		if (typed) typedBySession.delete(draftKey);
		try {
			const longSent = carried || typed ? null : await sendLongArtifactNotes({ held: heldArtifactNoteIds(sessionId, hostId), hostId, maxBytes, send, sessionId });
			if (!longSent) await send(message);
			ownSend.current = false;
			if (longSent?.length === 0) {
				setError(t("artifactComments.local.tooLong"));
				setStatus("error");
				return;
			}
			if (carried) settleCarriedArtifactComments(carried);
			// This dock's text only: what a dock opened meanwhile keeps for the session stays.
			setTextState("");
			setStatus("sent");
		} catch (sendError) {
			if (carried) releaseCarriedArtifactComments(carried);
			if (typed) typedBySession.set(draftKey, withFailedText(typedBySession.get(draftKey) ?? "", kept));
			ownSend.current = false;
			const failure = { error: carried || !typed ? sendErrorMessage(sendError, t) : apiErrorMessage(sendError, t("remote.sendFailed")), text: typed ? kept : "" };
			setError(failure.error);
			setStatus("error");
			sendFailed(draftKey, failure);
		}
	};
	return (
		<form
			className={cn("cursor-chat-composer flex w-full shrink-0 flex-col gap-1.5 border-t border-border bg-background px-3 py-2", className)}
			data-testid="artifact-chat-dock"
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
		>
			{notes.length > 0 ? (
				<div className="board-scrollbar flex min-w-0 gap-2 overflow-x-auto pb-0.5">
					<ArtifactNotesCards entries={notes} />
				</div>
			) : null}
			<div className="flex min-w-0 items-end gap-1.5">
				<textarea
					aria-label={t("sideChat.messageTheAgent")}
					className="board-scrollbar max-h-32 min-h-8 min-w-0 flex-1 resize-none border-0 bg-transparent px-1 py-1.5 font-sans text-control leading-5 text-foreground outline-none field-sizing-content placeholder:text-muted-foreground"
					onChange={(event) => {
						setText(event.target.value);
						if (status !== "sending") setStatus("idle");
					}}
					onKeyDown={(event) => {
						if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
						// Enter sends, or Cmd/Ctrl+Enter, as the chat's setting says.
						if (enterSends || event.metaKey || event.ctrlKey) {
							event.preventDefault();
							void submit();
						}
					}}
					placeholder={t("sideChat.messageTheAgent")}
					// What is typed while it sends would be cleared with the sent text.
					readOnly={sending}
					rows={1}
					value={text}
				/>
				<Button aria-label={t("sideChat.sendMessage")} disabled={!canSend} loading={sending} shape="pill" size="icon-sm" type="submit" variant="primary">
					<ArrowUp aria-hidden="true" className="size-icon-sm" />
				</Button>
			</div>
			{status === "error" ? <p className="px-1 text-xs text-error" role="alert">{error}</p> : null}
			{/* Mounted before the send, so a screen reader announces it. */}
			<div aria-live="polite" role="status">
				{status === "sent" ? (
					<p className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
						<Check aria-hidden="true" className="size-icon-sm shrink-0 text-success" />
						<span>{t("browser.sent")}</span>
						{onOpenSession ? (
							<>
								<span aria-hidden="true" className="text-passive">·</span>
								<Pressable className="font-medium text-foreground hover:underline" onClick={onOpenSession}>{t("artifacts.openInSession")}</Pressable>
							</>
						) : null}
					</p>
				) : null}
			</div>
		</form>
	);
}
