import AsyncStorage from "@react-native-async-storage/async-storage";
import { afterDraftWrites, LOST_SEND_RESEND_DELAYS_MS, LOST_SEND_RESEND_WINDOW_MS } from "../chat/pendingSend";
import { forgetOnCloudAccountChange } from "./accountCaches";
import { CloudAuthError, CloudError, isCloudError } from "./errors";
import { CLOUD_HOST_ID } from "./mapping";

/**
 * A message or steer on its way to Orchestrator Cloud. Cloud keeps one per id
 * (the Idempotency-Key), so one whose answer was lost goes again under the same
 * id and arrives once. It is kept with the composer's draft, on the phone's
 * storage too: while that draft stands, sending it again is still that message.
 * The composer forgets it once the send is acknowledged or the draft is cleared;
 * a refusal does not, as an earlier try may have arrived.
 */
export type UnansweredSend = {
	id: string;
	text: string;
	/** The names and content hashes of the files it carried. */
	files?: string;
	/** The turn a steer joins: sent as a message, or into another turn, it is another send. */
	turnId?: string;
};

/** The composer's draft key for a Cloud session (CloudSessionScreen's `machine` and `sessionId`). */
export const cloudDraftKey = (sessionId: string) => `ao.chat.draft.${CLOUD_HOST_ID}.cloud.${sessionId}`;
// Under the draft's key, so forgetCloudDrafts drops it with the account's drafts.
const storageKey = (draftKey: string) => `${draftKey}.unanswered`;
// What storage holds or should: it can fail, and the phone still sends and still
// knows, until the app closes, which send is unanswered (null: none).
const held = new Map<string, UnansweredSend | null>();

export async function readUnansweredSend(draftKey: string): Promise<UnansweredSend | undefined> {
	if (held.has(draftKey)) return held.get(draftKey) ?? undefined;
	try {
		const saved = JSON.parse(await AsyncStorage.getItem(storageKey(draftKey)) ?? "null") as UnansweredSend | null;
		// The chat, closed and reopened, may have sent during the read.
		if (held.has(draftKey)) return held.get(draftKey) ?? undefined;
		return typeof saved?.id === "string" && typeof saved.text === "string" ? saved : undefined;
	} catch {
		return undefined;
	}
}

export async function keepUnansweredSend(draftKey: string, sent: UnansweredSend): Promise<void> {
	held.set(draftKey, sent);
	await afterDraftWrites(storageKey(draftKey), () => AsyncStorage.setItem(storageKey(draftKey), JSON.stringify(sent))).catch(() => {});
}

/** Forgets the draft's send; with `id`, only that one, not a newer send that took its place. */
export async function forgetUnansweredSend(draftKey: string, id?: string): Promise<void> {
	// Every send this app run made is held, so `held` alone tells whose it is.
	if (id !== undefined && held.get(draftKey)?.id !== id) return;
	held.set(draftKey, null);
	await afterDraftWrites(storageKey(draftKey), () => AsyncStorage.removeItem(storageKey(draftKey))).catch(() => {});
}

let accountChanges = 0;
forgetOnCloudAccountChange(() => {
	accountChanges++;
	held.clear();
});

/** Tells, from now on, whether the account has changed: a send started under one must not go out under the next. */
export function watchAccount(): () => boolean {
	const at = accountChanges;
	return () => accountChanges !== at;
}

/** Whether Cloud may have taken a send that failed with `cause`: no answer, one that didn't read, or a gateway's. Its own refusal is final. */
function answerLost(cause: unknown): boolean {
	return !(cause instanceof CloudError) || cause.status === 0 || (cause.status >= 500 && !cause.code);
}

/** Makes `request` until Cloud answers it, `signal` aborts, the account changes, or the paired chat's resend window passes. */
export async function sendUntilAnswered(request: () => Promise<unknown>, signal: AbortSignal, accountChanged: () => boolean): Promise<void> {
	const startedAt = Date.now();
	for (let tries = 0; ; tries++) {
		if (accountChanged()) throw new CloudAuthError("Sign in to Orchestrator Cloud first.", { status: 401, code: "no_token" });
		try {
			await request();
			return;
		} catch (cause) {
			// The id is taken by an earlier try that went out with other settings: that one arrived.
			if (isCloudError(cause, "IDEMPOTENCY_CONFLICT")) return;
			if (!answerLost(cause)) throw cause;
			const delay = LOST_SEND_RESEND_DELAYS_MS[Math.min(tries, LOST_SEND_RESEND_DELAYS_MS.length - 1)];
			const over = (wait: number) => signal.aborted || Date.now() + wait - startedAt > LOST_SEND_RESEND_WINDOW_MS;
			if (over(delay)) throw cause;
			await new Promise((resolve) => setTimeout(resolve, delay));
			// The phone may have slept through the delay.
			if (over(0)) throw cause;
		}
	}
}
