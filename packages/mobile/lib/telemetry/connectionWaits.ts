// Chat actions that had to wait for the machine's connection
// (`mobile.connection_waits.finished`). Leaving the app drops the verified
// route; an action taken before the check on return lands waits for it rather
// than failing with "Still reconnecting…". This counts those waits, how long
// they took, and how many still failed.
//
// No React Native, Expo or SDK import, so the conversation hook and its tests
// can call it without loading the telemetry runtime; runtime.ts registers the sink.

import { MachineUnreachableError } from "../machineConnection";
import { MOBILE_EVENTS, type MobileEventName } from "./events";
import { backgroundsSoFar } from "./uiUsageRegistry";

export type ConnectionWaitAction = "send" | "steer" | "other";
type Sink = (event: MobileEventName, properties: Record<string, unknown>) => void;

let sink: Sink | null = null;

export function setConnectionWaitSink(next: Sink | null): void {
	sink = next;
}

/**
 * Runs `wait` (an action's wait for the connection) and reports how it ended.
 * The store fails a waiting action with MachineUnreachableError both when the
 * check finds no route and when the app leaves the foreground; whether the app
 * went to the background meanwhile tells the two apart (a telemetry opt-in or
 * opt-out does not).
 */
export async function timeConnectionWait<T>(action: ConnectionWaitAction, wait: () => Promise<T>, now: () => number = Date.now): Promise<T> {
	const startedAt = now();
	const backgroundsBefore = backgroundsSoFar();
	const report = (outcome: "connected" | "unreachable" | "backgrounded" | "failed") => {
		sink?.(MOBILE_EVENTS.connectionWaitFinished, { action, outcome, waited_ms: Math.max(0, Math.round(now() - startedAt)) });
	};
	try {
		const result = await wait();
		report("connected");
		return result;
	} catch (cause) {
		report(backgroundsSoFar() !== backgroundsBefore ? "backgrounded" : cause instanceof MachineUnreachableError ? "unreachable" : "failed");
		throw cause;
	}
}
