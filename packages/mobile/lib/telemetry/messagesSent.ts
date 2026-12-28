// Messages the person sent from the phone into a session (`mobile.messages.sent`):
// one event per message from a chat composer (a send, a steer into a running
// turn, an edited message, a Retry, a Cloud chat) or the terminal's composer,
// with whether it went through. Only the composer and the outcome leave the
// phone, never the text.
//
// No React Native, Expo or SDK import, so the conversation hook, the session
// screens and their tests can call it without loading the telemetry runtime;
// runtime.ts registers the sink.

import type { SessionMode } from "../api";
import { MOBILE_EVENTS, type MobileEventName } from "./events";

export type MessageOutcome = "succeeded" | "failed";
type Sink = (event: MobileEventName, properties: Record<string, unknown>) => void;

let sink: Sink | null = null;

export function setMessageSentSink(next: Sink | null): void {
	sink = next;
}

/** One message sent from the `mode` composer: delivered, or not. */
export function messageSent(mode: SessionMode, outcome: MessageOutcome): void {
	sink?.(MOBILE_EVENTS.messageSent, { mode, outcome });
}

/** Runs a send and reports it, without changing what the send returns or throws. */
export async function trackMessageSent<T>(mode: SessionMode, send: () => Promise<T>): Promise<T> {
	try {
		const result = await send();
		messageSent(mode, "succeeded");
		return result;
	} catch (cause) {
		messageSent(mode, "failed");
		throw cause;
	}
}
