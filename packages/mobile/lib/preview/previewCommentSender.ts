import { useCallback, useState } from "react";
import { Alert } from "react-native";
import { AoError } from "../../../shared/telemetry/ao-error";
import { ApiError, sendMessage } from "../api";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { previewCommentMessages, removePreviewComments, removeSentPreviewComments, usePreviewComments, type PreviewComment } from "./previewComments";

export type PreviewSendResult = { ok: true } | { ok: false; error: string };

/**
 * Sends preview comments one message per page. Each message the agent takes
 * removes the comments it carried, so a failure part-way keeps only the rest.
 */
export async function sendPreviewComments(target: ServerConfig | null | undefined, sessionID: string, key: string, pending: readonly PreviewComment[]): Promise<PreviewSendResult> {
	if (!pending.length) return { ok: true };
	let sent = 0;
	try {
		if (!target) throw new AoError("PREVIEW_COMMENT_OFFLINE", "Not connected to this machine.");
		const { messages, tooLong } = previewCommentMessages(pending);
		for (const { message, comments } of messages) {
			try {
				await sendMessage(target, sessionID, message, { userAuthored: true });
			} catch (cause) {
				// Written to the agent but not confirmed: sending it again would write it twice.
				if (!(cause instanceof ApiError && cause.code === "SESSION_DELIVERY_UNCONFIRMED")) throw cause;
				removeSentPreviewComments(key, comments);
				haptics.error();
				Alert.alert("Check the session", "Your comments reached the agent, but it didn't confirm it started on them. Look in the session before writing them again.");
				return { ok: false, error: "Check the session before sending again." };
			}
			removeSentPreviewComments(key, comments);
			sent += comments.length;
		}
		if (tooLong.length) {
			haptics.error();
			const one = tooLong.length === 1;
			return { ok: false, error: `${one ? "A comment is" : `${tooLong.length} comments are`} too long to send with this page's details. Shorten ${one ? "it" : "them"} and send again.` };
		}
		haptics.success();
		return { ok: true };
	} catch (cause) {
		haptics.error();
		if (sent) return { ok: false, error: `Sent ${sent} of ${pending.length}. ${userFacingError(cause)} The rest are still here.` };
		return { ok: false, error: userFacingError(cause, "Couldn't send the comments. Try again.") };
	}
}

/** The queued preview comments of a session, with sending state for the screen or sheet that sends them. */
export function usePreviewCommentSender(target: ServerConfig | null | undefined, sessionID: string, key: string) {
	const comments = usePreviewComments(key);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string>();
	const send = useCallback(async (pending: readonly PreviewComment[]) => {
		setSending(true);
		setError(undefined);
		try {
			const result = await sendPreviewComments(target, sessionID, key, pending);
			if (!result.ok) setError(result.error);
			return result.ok;
		} finally {
			setSending(false);
		}
	}, [key, sessionID, target]);
	const remove = useCallback((id: string) => removePreviewComments(key, [id]), [key]);
	const clearError = useCallback(() => setError(undefined), []);
	return { comments, sending, error, send, remove, clearError };
}
