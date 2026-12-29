import { useMemo, useState } from "react";
import { create } from "zustand";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { ArrowUp, Check } from "@/components/app-icons";
import { apiErrorException } from "../../lib/api-error-exception";
import { apiErrorMessage } from "../../lib/api-client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { clientForSessionHost } from "../../lib/host-clients";
import { cn } from "../../lib/utils";
import { artifactCommentsHost, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { useUiStore } from "../../stores/ui-store";
import {
	ArtifactNotesCards,
	heldArtifactNoteIds,
	releaseCarriedArtifactComments,
	settleCarriedArtifactComments,
	takeSessionArtifactComments,
	useCarriedMessageVersion,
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
type FailedMessage = { text: string; restored?: boolean; ids: ReadonlySet<string> };
type Failure = { error: string; uncertain?: boolean; failed?: FailedMessage };
type DockDraft = { text: string } & (
	| { status: "idle" }
	| { status: "sending"; warning?: Failure }
	| { status: "sent"; receipt: symbol }
	| ({ status: "error" } & Failure)
);
const emptyDraft: DockDraft = { text: "", status: "idle" };
const useDockDrafts = create<Record<string, DockDraft>>(() => ({}));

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
	const draft = useDockDrafts((drafts) => drafts[draftKey] ?? emptyDraft);
	const saveDraft = (next: DockDraft) => useDockDrafts.setState({ [draftKey]: next });
	const currentDraft = () => useDockDrafts.getState()[draftKey] ?? emptyDraft;
	const [accepted, setAccepted] = useState<{ receipt: symbol; message: string }>();
	const { text, status } = draft;
	const receipt = draft.status === "sent" && draft.receipt === accepted?.receipt ? accepted : undefined;
	const failure = draft.status === "error" ? draft : draft.status === "sending" ? draft.warning : undefined;
	const sending = status === "sending";
	const notes = useSessionArtifactNotes(sessionId, hostId);
	const enterSends = useUiStore((state) => state.chatSendKeyMode === "enter");
	const carriedVersion = useCarriedMessageVersion();
	// eslint-disable-next-line react-hooks/exhaustive-deps -- Chat can change which notes it holds without changing the note queue.
	const held = useMemo(() => heldArtifactNoteIds(sessionId, hostId), [carriedVersion, hostId, notes, sessionId]);
	const sendable = notes.some((entry) => entry.notes.some((note) => !held.has(note.id)));
	const retryIds = failure?.failed?.ids;
	const inTransit = useArtifactCommentsStore((state) => state.sending.some((id) => retryIds?.has(id)));
	const retryBusy = sending || inTransit || (retryIds !== undefined && [...held].some((id) => retryIds.has(id)));
	const hasFailedNotes = inTransit || (retryIds && notes.some((entry) => entry.notes.some((note) => retryIds.has(note.id))));
	const notesRemoved = retryIds && retryIds.size > 0 && !hasFailedNotes;
	const alert = !sending && notesRemoved && (!failure?.failed?.text || failure.failed.restored) ? undefined : failure;
	const failed = alert?.failed;
	const inInput = failed?.restored === true && failed.text === text;
	const discard = () => {
		if (alert?.uncertain && failed && hasFailedNotes) {
			saveDraft({ ...alert, status: "error", text: inInput ? "" : text, failed: { ids: failed.ids, text: "" } });
		} else {
			saveDraft({ status: "idle", text: inInput ? "" : text });
		}
	};
	const canSend = !sending && !failed && (sendable || Boolean(text.trim()));
	const submit = async (retry?: FailedMessage) => {
		if (currentDraft() !== draft || (retry ? retryBusy : !canSend)) return;
		const heldNow = heldArtifactNoteIds(sessionId, hostId);
		if (retry && [...retry.ids].some((id) => heldNow.has(id) || useArtifactCommentsStore.getState().sending.includes(id))) return;
		const submitted = retry?.text ?? text;
		const typed = submitted.trim();
		const available = retry?.ids ?? new Set(notes.flatMap((entry) => entry.notes.filter((note) => !heldNow.has(note.id)).map((note) => note.id)));
		const noProgress = (error: string) => {
			const current = currentDraft().text;
			const warning = retry && alert?.uncertain ? t(retry.ids.size ? "artifactComments.local.maybeSent" : "chat.draft.steerUnknown") : undefined;
			saveDraft({ text: current, status: "error", failed: retry, uncertain: Boolean(warning), error: warning ? `${warning} ${error}` : error });
		};
		const carried = takeSessionArtifactComments(sessionId, hostId, typed, maxBytes, heldNow, undefined, available);
		const message = carried?.text ?? typed;
		if (maxBytes !== undefined && utf8.encode(message).length > maxBytes) {
			noProgress(t("artifactComments.dock.tooLong"));
			return;
		}
		saveDraft({ status: "sending", warning: retry && alert?.uncertain ? alert : undefined, text: retry && !inInput ? text : "" });
		try {
			let noteCount = carried?.ids.length ?? 0;
			if (message) {
				await send(message);
			} else {
				const sent = await sendLongArtifactNotes({ ids: available, held: heldNow, hostId, maxBytes, send, sessionId });
				noteCount = sent.length;
				if (noteCount === 0) {
					noProgress(t("artifactComments.local.tooLong"));
					return;
				}
			}
			if (carried) settleCarriedArtifactComments(carried);
			const current = currentDraft().text;
			if (retry && alert) {
				const remaining = new Set(Object.values(useArtifactCommentsStore.getState().pending)
					.flatMap((entry) => entry.comments.filter((note) => retry.ids.has(note.id)).map((note) => note.id)));
				if (remaining.size > 0) {
					saveDraft({ ...alert, status: "error", text: current, failed: { ids: remaining, text: "" } });
					return;
				}
			}
			const acceptedId = Symbol();
			saveDraft({ text: current, status: "sent", receipt: acceptedId });
			setAccepted({ receipt: acceptedId, message: typed || t("artifactComments.local.count", { count: noteCount }) });
		} catch (sendError) {
			if (carried) releaseCarriedArtifactComments(carried);
			const current = currentDraft().text;
			const error = carried || !typed ? sendErrorMessage(sendError, t) : apiErrorMessage(sendError, t("remote.sendFailed"));
			const ids = carried ? new Set(carried.ids) : typed ? new Set<string>() : available;
			const uncertain = sendError instanceof MaybeSentError || cloudMaybeSent(sendError);
			const priorWarning = retry && alert?.uncertain ? alert : undefined;
			const restored = !current && (retry ? inInput : uncertain);
			const recovery = retry || current || restored ? { text: submitted, ids: retry?.ids ?? ids, restored } : undefined;
			saveDraft({
				status: "error",
				text: restored || !recovery ? submitted : current,
				error: priorWarning?.error ?? (uncertain && typed && !carried ? t("chat.draft.steerUnknown") : error),
				failed: recovery,
				uncertain: uncertain || Boolean(priorWarning),
			});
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
						const keep = sending || failed || alert?.uncertain || (status === "sent" && !receipt);
						saveDraft({ ...(keep ? draft : emptyDraft), text: event.target.value });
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
					rows={1}
					value={text}
				/>
				<Button aria-label={t("sideChat.sendMessage")} disabled={!canSend} loading={sending} shape="pill" size="icon-sm" type="submit" variant="primary">
					<ArrowUp aria-hidden="true" className="size-icon-sm" />
				</Button>
			</div>
			{alert ? (
				<div className="px-1 text-xs" role="alert">
					<p className="text-error">{alert.error}</p>
					{failed ? (
						<>
							{!inInput && failed.text ? <p className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-foreground">{failed.text}</p> : null}
							<div className="flex gap-2">
								<Button disabled={retryBusy} onClick={() => void submit(failed)} size="xs" type="button" variant="secondary">{t("artifactComments.retry")}</Button>
								{failed.text || !alert.uncertain ? <Button disabled={retryBusy} onClick={discard} size="xs" type="button" variant="ghost">{t("files.discardChanges")}</Button> : null}
							</div>
						</>
					) : null}
				</div>
			) : null}
			{/* Mounted before the send, so a screen reader announces it. */}
			<div aria-live="polite" role="status">
				{receipt ? (
					<p className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
						<Check aria-hidden="true" className="size-icon-sm shrink-0 text-success" />
						<span className="shrink-0">{t("browser.sent")}</span>
						{text ? <span className="truncate">{receipt.message}</span> : null}
						{onOpenSession ? (
							<>
								<span aria-hidden="true" className="text-passive">·</span>
								<Pressable className="shrink-0 font-medium text-foreground hover:underline" onClick={onOpenSession}>{t("artifacts.openInSession")}</Pressable>
							</>
						) : null}
					</p>
				) : null}
			</div>
		</form>
	);
}
