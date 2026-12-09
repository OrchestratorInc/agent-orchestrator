/**
 * A Cloud session the control plane paused because its organization used its
 * plan's usage window or week. A newer control plane says so on the session
 * (pausedReason window_limit / weekly_limit, pausedResetsAt, pausedAutoResume);
 * an older one only leaves a plan_limit_paused session notice in the chat, and
 * refuses a wake with WINDOW_LIMIT_REACHED / WEEKLY_LIMIT_REACHED. Each is
 * read here into one shape, so the chat's limit nudge shows whichever the
 * control plane gave.
 */

import type { CloudCpClientEvent } from "./cloud-cp";
import type { WorkspaceSession } from "../types/workspace";

export const PLAN_PAUSED_WINDOW = "window_limit";
export const PLAN_PAUSED_WEEK = "weekly_limit";

/** The session notice a control plane writes on a session its usage enforcer paused. */
export const PLAN_PAUSE_NOTICE_CODE = "plan_limit_paused";
/** The chat.turn_interrupted reason of a turn the usage enforcer's pause cut off. */
export const PLAN_LIMIT_INTERRUPT_REASON = "plan_limit";

const LIMIT_SCOPES: Record<string, "window" | "week"> = {
	WINDOW_LIMIT_REACHED: "window",
	WEEKLY_LIMIT_REACHED: "week",
};

export interface CloudPlanPause {
	scope: "window" | "week";
	/** When the window or week resets; absent when the control plane did not say. */
	resetsAt?: string;
	/**
	 * Whether the session's work resumes on its own once the plan admits it.
	 * Absent when it cannot be changed here: the session was idle when paused
	 * (nothing resumes on its own), or the control plane has no auto-resume.
	 */
	autoResume?: boolean;
}

export function isPlanPausedReason(reason: string | undefined): boolean {
	return reason === PLAN_PAUSED_WINDOW || reason === PLAN_PAUSED_WEEK;
}

/**
 * Opening the session must not wake it: the plan holds it paused for its
 * usage window or week (a wake would only be refused), or the person stopped
 * its auto-resume (a control plane that clears the reason at the reset would
 * otherwise have an open view undo that; the band's Resume now is the way).
 */
export function planHoldsOpenWake(cloud: { desiredState?: string; pausedReason?: string; pausedAutoResume?: boolean } | undefined): boolean {
	return cloud?.desiredState === "paused" && (isPlanPausedReason(cloud.pausedReason) || cloud.pausedAutoResume === false);
}

/** The session's sandbox is meant to stay paused (not waking). */
function heldPaused(session: Pick<WorkspaceSession, "cloud" | "isTerminated">): boolean {
	return Boolean(session.cloud && !session.isTerminated && session.cloud.desiredState === "paused");
}

/** The plan pause the session itself reports (a control plane with plan pause reasons). */
export function planPauseFromSession(session: Pick<WorkspaceSession, "cloud" | "isTerminated">): CloudPlanPause | undefined {
	const cloud = session.cloud;
	if (!cloud || !heldPaused(session) || !isPlanPausedReason(cloud.pausedReason)) return undefined;
	return {
		scope: cloud.pausedReason === PLAN_PAUSED_WEEK ? "week" : "window",
		...(cloud.pausedResetsAt ? { resetsAt: cloud.pausedResetsAt } : {}),
		...(typeof cloud.pausedAutoResume === "boolean" ? { autoResume: cloud.pausedAutoResume } : {}),
	};
}

function payloadOf(event: CloudCpClientEvent): Record<string, unknown> {
	const payload = (event as { payload?: unknown }).payload;
	return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
}

/**
 * The sequence of the newest plan_limit_paused notice for a usage window or
 * week, or undefined. A newer notice for another limit (running slots, no
 * plan) ends the search: those pauses are not the plan's usage window or
 * week, so on an older control plane a turn they cut off is left as it was
 * (out of scope here; a newer control plane ends it with chat.turn_interrupted).
 */
export function latestPlanPauseNotice(events: readonly CloudCpClientEvent[]): { sequence: number; pause: CloudPlanPause; createdAt: string } | undefined {
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index]!;
		if ((event.type as string) !== "session.notice") continue;
		const payload = payloadOf(event);
		if (payload.code !== PLAN_PAUSE_NOTICE_CODE) continue;
		const scope = typeof payload.limit === "string" ? LIMIT_SCOPES[payload.limit] : undefined;
		if (!scope) return undefined;
		const resetsAt = typeof payload.resetsAt === "string" ? payload.resetsAt : undefined;
		return { sequence: event.sequence, createdAt: event.createdAt, pause: { scope, ...(resetsAt ? { resetsAt } : {}) } };
	}
	return undefined;
}

/**
 * The plan pause an older control plane leaves only in the chat: its newest
 * plan_limit_paused notice, while the session is still held paused.
 */
export function planPauseFromNotice(session: Pick<WorkspaceSession, "cloud" | "isTerminated">, events: readonly CloudCpClientEvent[]): CloudPlanPause | undefined {
	if (!heldPaused(session)) return undefined;
	return latestPlanPauseNotice(events)?.pause;
}

/** A wake the plan refused for its usage window or week, with when it resets (Retry-After). */
export function planPauseFromRefusal(error: { code?: string; retryAfterMs?: number } | undefined, now = Date.now()): CloudPlanPause | undefined {
	const scope = error?.code ? LIMIT_SCOPES[error.code] : undefined;
	if (!scope) return undefined;
	const wait = error?.retryAfterMs;
	return { scope, ...(typeof wait === "number" && wait > 0 ? { resetsAt: new Date(now + wait).toISOString() } : {}) };
}
