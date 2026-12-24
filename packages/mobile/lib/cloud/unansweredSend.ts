import AsyncStorage from "@react-native-async-storage/async-storage";
import { LOST_SEND_RESEND_DELAYS_MS, LOST_SEND_RESEND_WINDOW_MS } from "../chat/pendingSend";
import { CloudError, isCloudError } from "./errors";
import { CLOUD_HOST_ID } from "./mapping";
import type { CloudClientEvent } from "./types";

/**
 * A message or steer on its way to Orchestrator Cloud. Cloud keeps one per id
 * (the Idempotency-Key), so one whose answer was lost goes again under the same
 * id and arrives once. Kept on the phone until it is answered, so the same
 * draft sent again later, or after the app was closed, is still that message.
 */
export type UnansweredSend = {
	id: string;
	text: string;
	/** Which files it carried (attachmentFingerprint). */
	files?: string;
	/** The newest chat event known when it was first sent. */
	after: number;
};

// A draft's key, so forgetCloudDrafts drops it with the account's drafts.
const storageKey = (sessionId: string) => `ao.chat.draft.${CLOUD_HOST_ID}.${sessionId}.unanswered`;

export async function readUnansweredSend(sessionId: string): Promise<UnansweredSend | undefined> {
	try {
		const saved = JSON.parse(await AsyncStorage.getItem(storageKey(sessionId)) ?? "null") as UnansweredSend | null;
		return typeof saved?.id === "string" && typeof saved.text === "string" && typeof saved.after === "number" ? saved : undefined;
	} catch {
		return undefined;
	}
}

/** Keeps `sent`, or forgets it. A phone that can't store it still sends. */
export async function keepUnansweredSend(sessionId: string, sent: UnansweredSend | undefined): Promise<void> {
	await (sent ? AsyncStorage.setItem(storageKey(sessionId), JSON.stringify(sent)) : AsyncStorage.removeItem(storageKey(sessionId))).catch(() => {});
}

/** Whether Cloud may have taken a send that failed with `cause`: no answer, one that didn't read, or a gateway's. Its own refusal is final. */
export function answerLost(cause: unknown): boolean {
	return !(cause instanceof CloudError) || cause.status === 0 || (cause.status >= 500 && !cause.code);
}

/** Whether the chat shows `sent`. Only a steer's events carry its id; a message is known by its text. */
export function showsSend(events: readonly CloudClientEvent[], sent: UnansweredSend): boolean {
	return events.some(({ sequence, type, payload }) => {
		if (sequence <= sent.after || !payload || typeof payload !== "object") return false;
		const { clientMessageId, origin, text } = payload as Record<string, unknown>;
		return clientMessageId === sent.id || (type === "chat.user_message" && origin !== "automation" && Boolean(sent.text) && text === sent.text);
	});
}

/**
 * Makes `request` until Cloud answers it, the chat shows it (`landed`),
 * `signal` aborts, or the paired chat's resend window passes.
 */
export async function sendUntilAnswered<T>(request: () => Promise<T>, landed: () => boolean, signal: AbortSignal): Promise<T | undefined> {
	const startedAt = Date.now();
	for (let tries = 0; ; tries++) {
		try {
			return await request();
		} catch (cause) {
			// The id is taken by an earlier try that went out with other settings or files: that one arrived.
			if (isCloudError(cause, "IDEMPOTENCY_CONFLICT") || landed()) return undefined;
			const delay = LOST_SEND_RESEND_DELAYS_MS[Math.min(tries, LOST_SEND_RESEND_DELAYS_MS.length - 1)];
			if (!answerLost(cause) || signal.aborted || Date.now() + delay - startedAt > LOST_SEND_RESEND_WINDOW_MS) throw cause;
			await new Promise((resolve) => setTimeout(resolve, delay));
			if (landed()) return undefined;
			if (signal.aborted) throw cause;
		}
	}
}
