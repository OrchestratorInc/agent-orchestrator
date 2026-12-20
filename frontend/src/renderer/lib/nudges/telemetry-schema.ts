// In-app nudge events' names and property allowlist (pure: telemetry.ts
// imports it). In-app nudge events: shown, clicked and dismissed, so a nudge's conversion
// can be measured. Every property is an enum from the lists below; no org,
// session, plan price or text ever leaves the app. telemetry.ts hands these
// events here, so the analytics opt-out, the denylist and the rate limit all
// apply.

export const NUDGE_EVENTS = {
	shown: "ao.renderer.nudge_shown",
	clicked: "ao.renderer.nudge_clicked",
	dismissed: "ao.renderer.nudge_dismissed",
} as const;

const EVENT_NAMES = new Set<string>(Object.values(NUDGE_EVENTS));

export function isNudgeEvent(event: string): boolean {
	return EVENT_NAMES.has(event);
}

export const NUDGE_KINDS = ["near_limit", "upgrade", "try_cloud", "reengage", "agent_switch"] as const;
export const NUDGE_SURFACES = ["chat", "usage", "settings", "new_chat", "home"] as const;
export const NUDGE_ACTIONS = ["upgrade", "see_usage", "try_cloud", "sign_in", "start_task", "continue_on_credits", "stop_auto_resume", "resume_automatically", "open_selector", "switch_agent", "show_me"] as const;
const NUDGE_LEVELS = ["warn", "urgent", "full"] as const;
const NUDGE_SCOPES = ["window", "week"] as const;
const NUDGE_PLANS = ["free", "starter", "pro", "scale", "other"] as const;
// close, open_selector, switched, timeout and show_me: how the agent switch coachmark ended (each for good).
const NUDGE_DISMISSALS = ["snooze", "never", "close", "open_selector", "switched", "timeout", "show_me"] as const;

export type NudgeSurface = (typeof NUDGE_SURFACES)[number];
export type NudgeAction = (typeof NUDGE_ACTIONS)[number];
export type NudgeDismissal = (typeof NUDGE_DISMISSALS)[number];

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

/** The allowlist: only these properties, with only these values. */
export function sanitizeNudgeProperties(_event: string, properties?: Record<string, unknown>): Record<string, string> {
	const safe: Record<string, string> = {};
	const pick = <T extends string>(key: string, allowed: readonly T[]) => {
		const value = oneOf(properties?.[key], allowed);
		if (value) safe[key] = value;
	};
	pick("nudge", NUDGE_KINDS);
	pick("surface", NUDGE_SURFACES);
	pick("action", NUDGE_ACTIONS);
	pick("level", NUDGE_LEVELS);
	pick("scope", NUDGE_SCOPES);
	pick("dismiss", NUDGE_DISMISSALS);
	const plan = properties?.plan;
	if (typeof plan === "string") safe.plan = oneOf(plan, NUDGE_PLANS) ?? "other";
	return safe;
}
