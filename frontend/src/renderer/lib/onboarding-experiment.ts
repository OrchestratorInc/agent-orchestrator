import { isAnalyticsOptedOut, onAnalyticsOptedOut } from "./analytics-opt-out";

// The chat-first onboarding test (docs/onboarding.md). Which variant an install
// gets after setup, and what it answered in the chat, kept on this machine so
// every later event can carry them. No imports from telemetry.ts, which reads
// this module to stamp its events.

/**
 * THE SPLIT. Share of new installs, by `experiment_cohort` (0-99), that get
 * the chat-first onboarding: cohorts below this number get `chat`, the rest
 * `control` (today's Add Project dialog). 100 sends everyone to the chat; set
 * 50 for the 50/50 test. Nothing else needs to change.
 */
export const CHAT_FIRST_ONBOARDING_PERCENT = 100;

export const CHAT_FIRST_EXPERIMENT = "chat_first";
/** PostHog flag that turns the chat off for everyone when it loads as off. */
export const CHAT_FIRST_KILL_SWITCH_FLAG = "onboarding-chat-first";

export const ONBOARDING_VARIANTS = ["chat", "control"] as const;
export type OnboardingVariant = (typeof ONBOARDING_VARIANTS)[number];
export const ONBOARDING_ASSIGNED_BY = ["cohort", "kill_switch"] as const;
export type OnboardingAssignedBy = (typeof ONBOARDING_ASSIGNED_BY)[number];
export type OnboardingAssignment = { variant: OnboardingVariant; assigned_by: OnboardingAssignedBy };

/** The chat's answer buttons, plus `typed` for a first message of their own. */
export const ONBOARDING_PROBLEMS = ["parallel", "mobile", "hands_off", "exploring", "typed"] as const;
export type OnboardingProblem = (typeof ONBOARDING_PROBLEMS)[number];

/** How long `onboarding_problem` rides every event after it was picked. */
export const ONBOARDING_PROBLEM_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The variant for an install. The kill switch wins; otherwise the cohort
 * decides. An install with no cohort (telemetry never started, so nothing it
 * does is sent) follows the split's default: the chat at 100, control below.
 */
export function assignOnboardingVariant(
	cohort: number | undefined,
	killSwitchOff: boolean,
	percent: number = CHAT_FIRST_ONBOARDING_PERCENT,
): OnboardingAssignment {
	if (killSwitchOff) return { variant: "control", assigned_by: "kill_switch" };
	const known = cohort !== undefined && Number.isInteger(cohort) && cohort >= 0 && cohort <= 99;
	const chat = known ? cohort < percent : percent >= 100;
	return { variant: chat ? "chat" : "control", assigned_by: "cohort" };
}

const EXPOSURE_KEY = "ao.onboardingExperiment";
const PROBLEM_KEY = "ao.onboardingProblem";

type Exposure = OnboardingAssignment & { exposedAt: number };

function read<T>(key: string): T | null {
	try {
		return JSON.parse(window.localStorage.getItem(key) ?? "null") as T | null;
	} catch {
		return null;
	}
}

function write(key: string, value: unknown) {
	try {
		window.localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// Kept in memory below for this launch.
	}
}

let memoryExposure: Exposure | null = null;
let memoryProblem: { problem: OnboardingProblem; at: number } | null = null;

function storedExposure(): Exposure | null {
	if (memoryExposure) return memoryExposure;
	const stored = read<Partial<Exposure>>(EXPOSURE_KEY);
	if (!stored || !(ONBOARDING_VARIANTS as readonly unknown[]).includes(stored.variant) || !(ONBOARDING_ASSIGNED_BY as readonly unknown[]).includes(stored.assigned_by)) return null;
	return stored as Exposure;
}

/**
 * Records the install's exposure once. Returns the assignment the install
 * keeps and whether this call recorded it (so `experiment_exposed` is sent
 * once per install, and a second landing reuses the first variant).
 */
export function recordOnboardingExposure(assignment: OnboardingAssignment, now = Date.now()): { assignment: OnboardingAssignment; first: boolean } {
	const existing = storedExposure();
	if (existing) return { assignment: { variant: existing.variant, assigned_by: existing.assigned_by }, first: false };
	memoryExposure = { ...assignment, exposedAt: now };
	write(EXPOSURE_KEY, memoryExposure);
	return { assignment, first: true };
}

/** `onboarding_variant` for this install's onboarding events, once exposed. */
export function onboardingVariant(): OnboardingVariant | undefined {
	return storedExposure()?.variant;
}

/** Keeps the first answer picked in the chat, for {@link ONBOARDING_PROBLEM_TTL_MS}. */
export function recordOnboardingProblem(problem: OnboardingProblem, now = Date.now()): void {
	// Picked with analytics off: never kept, so a later opt-in cannot send it.
	if (isAnalyticsOptedOut() || onboardingProblem(now)) return;
	memoryProblem = { problem, at: now };
	write(PROBLEM_KEY, memoryProblem);
}

/** `onboarding_problem` for every desktop event, while it is fresh. */
export function onboardingProblem(now = Date.now()): OnboardingProblem | undefined {
	const stored = memoryProblem ?? read<{ problem?: unknown; at?: unknown }>(PROBLEM_KEY);
	if (!stored || typeof stored.at !== "number" || !(ONBOARDING_PROBLEMS as readonly unknown[]).includes(stored.problem)) return undefined;
	if (now - stored.at > ONBOARDING_PROBLEM_TTL_MS || now < stored.at) return undefined;
	return stored.problem as OnboardingProblem;
}

// An opt-out drops the stored answer, like the rest of the onboarding state.
onAnalyticsOptedOut(() => {
	memoryProblem = null;
	try {
		window.localStorage.removeItem(PROBLEM_KEY);
	} catch {
		// Nothing stored.
	}
});

/** Test seam: forget this launch's memory copies. */
export function resetOnboardingExperimentMemory(): void {
	memoryExposure = null;
	memoryProblem = null;
}
