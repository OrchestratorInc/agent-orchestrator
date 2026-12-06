import type { AccountEvent } from "../account";
import { MOBILE_EVENTS, type MobileEventName } from "./events";

/**
 * An account event as the telemetry event it becomes: why the phone stopped
 * being signed in (the person, or WorkOS ending the session) and how each
 * sign-in ended. Only these enum values leave the device, never the person.
 */
export function accountTelemetry(event: AccountEvent): { name: MobileEventName; properties: Record<string, string> } {
	if (event.type === "signed-out") return { name: MOBILE_EVENTS.accountSignedOut, properties: { reason: event.reason } };
	return { name: MOBILE_EVENTS.signInResult, properties: { result: event.result === "timed-out" ? "timed_out" : event.result } };
}
