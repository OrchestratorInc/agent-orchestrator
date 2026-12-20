// The chat-first onboarding test (docs/onboarding.md). Which variant an install
// gets after setup, kept on this machine so later events can carry it.

/**
 * THE SPLIT. Share of new installs, by `experiment_cohort` (0-99), that get
 * the chat-first onboarding: cohorts below this number get `chat`, the rest
 * `control` (today's Add Project dialog). 50 is the 50/50 test; 100 sends
 * everyone to the chat. Nothing else needs to change.
 */
export const CHAT_FIRST_ONBOARDING_PERCENT = 50;

export const CHAT_FIRST_EXPERIMENT = "chat_first";
/** PostHog flag that turns the chat off for everyone when it loads as off. */
export const CHAT_FIRST_KILL_SWITCH_FLAG = "onboarding-chat-first";

export const ONBOARDING_VARIANTS = ["chat", "control"] as const;
export type OnboardingVariant = (typeof ONBOARDING_VARIANTS)[number];
export const ONBOARDING_ASSIGNED_BY = ["cohort", "kill_switch"] as const;
export type OnboardingAssignedBy = (typeof ONBOARDING_ASSIGNED_BY)[number];
export type OnboardingAssignment = { variant: OnboardingVariant; assigned_by: OnboardingAssignedBy };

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

/** Test seam: forget this launch's cached exposure. */
export function resetOnboardingExperimentMemory(): void {
	memoryExposure = null;
}
