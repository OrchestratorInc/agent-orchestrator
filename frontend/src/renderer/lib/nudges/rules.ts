/**
 * When each in-app nudge applies, from facts the app already has: the org's
 * billing summary (usage, plan, plans, nudgeSignals) and the offering's
 * nudge settings. Pure, so every rule is tested without React. Whether a
 * nudge that applies is actually shown (dismissed, snoozed, shown too often,
 * the person turned tips off) is the ledger's (ledger.ts).
 */

import type { CloudCpBillingSummary, CloudCpPlanLimits, CloudCpPlanOffer } from "../cloud-cp/types";
import type { NudgesConfig } from "./config";

const DAY_MS = 24 * 60 * 60_000;

export type NearLimitLevel = "warn" | "urgent" | "full";
export type NearLimitScope = "window" | "week";

export interface NearLimitNudge {
	kind: "near_limit";
	level: NearLimitLevel;
	scope: NearLimitScope;
	/** Percent used, as shown: 100 only once the limit is reached, otherwise at most 99. */
	percent: number;
	/** Session-minutes left before the limit. */
	leftMinutes: number;
	/** Length of the usage window, in hours. */
	windowHours: number;
	/** When the window or week resets; absent when the control plane did not say. */
	resetsAt?: string;
	/** The plan the org is on. */
	plan: string;
	/** One per level, window and reset: a new window is a new nudge. */
	key: string;
}

export interface UpgradeNudge {
	kind: "upgrade";
	plan: string;
	next: CloudCpPlanOffer;
	limitDays: number;
	windowDays: number;
	/** How many times the next plan's weekly hours are the current plan's, one decimal; absent when not more. */
	hoursFactor?: number;
	/** Agents the next plan runs at once; absent when not more than now. */
	agents?: number;
	key: string;
}

export interface ReengageNudge {
	kind: "reengage";
	plan: string;
	/** Whole days since the org's last cloud session; absent when it never ran one. */
	idleDays?: number;
	/** The plan's cloud hours a week; absent when unknown. */
	weeklyHours?: number;
	/** When the subscription renews; absent when unknown. */
	renewsAt?: string;
	key: string;
}

export interface TryCloudNudge {
	kind: "try_cloud";
	key: "try_cloud";
}

/** The one-time coachmark on a chat's agent selector (lib/agent-switch-coachmark.ts). */
export interface AgentSwitchNudge {
	kind: "agent_switch";
	key: "agent_switch";
}

export type Nudge = NearLimitNudge | UpgradeNudge | ReengageNudge | TryCloudNudge | AgentSwitchNudge;
export type NudgeKind = Nudge["kind"];

/** The plan the org pays for, or "free" (also while on the free first hour). */
export function currentPlan(summary: CloudCpBillingSummary): string {
	return summary.entitled && !summary.exempt ? (summary.limits?.plan ?? summary.plan) : "free";
}

/**
 * The org pays for a plan through the app: self-serve, entitled, not Free.
 * Contract, internal and billing-off orgs never get a plan nudge, and an org
 * on its free first hour has the free hour's own chip and card.
 */
export function paysSelfServe(summary: CloudCpBillingSummary | undefined): summary is CloudCpBillingSummary {
	if (!summary || !summary.enabled) return false;
	if (summary.billingMode !== undefined && summary.billingMode !== "self_serve") return false;
	return currentPlan(summary) !== "free";
}

/** The subscription is in trouble or ending: Settings already says what to do, so nothing promotes. */
function settling(summary: CloudCpBillingSummary): boolean {
	return summary.subscriptionStatus === "past_due" || summary.subscriptionStatus === "unpaid" || Boolean(summary.cancelAt);
}

function runningSlots(limits: CloudCpPlanLimits | undefined): number {
	if (!limits) return 0;
	return limits.maxRunningSandboxes && limits.maxRunningSandboxes > 0 ? limits.maxRunningSandboxes : limits.maxActiveSandboxes;
}

function future(iso: string | undefined, now: number): boolean {
	if (!iso) return true;
	const at = Date.parse(iso);
	return !Number.isFinite(at) || at > now;
}

function levelFor(percent: number, config: NudgesConfig, onCredits: boolean): NearLimitLevel | undefined {
	if (percent >= 100) return "full";
	// The urgent strip says agents pause if they reach the limit first, which is
	// not so while they would run on credits past it: it stays the plain warning.
	if (percent >= config.urgentPct) return onCredits ? "warn" : "urgent";
	if (percent >= config.warnPct) return "warn";
	return undefined;
}

const LEVEL_RANK: Record<NearLimitLevel, number> = { warn: 1, urgent: 2, full: 3 };

/**
 * The tighter of the plan's usage window and week, once it reaches warnPct.
 * A window whose reset time has passed is read as reset (the next billing read
 * says so). On a tie the week wins: its wait is longer.
 */
export function nearLimitNudge(summary: CloudCpBillingSummary | undefined, config: NudgesConfig | null, now = Date.now()): NearLimitNudge | null {
	if (!config?.nearLimit || !paysSelfServe(summary) || !summary.usage) return null;
	const usage = summary.usage;
	const windowHours = usage.windowHours || summary.limits?.windowHours || 0;
	const onCredits = runsOnCredits(summary);
	const candidates = [
		{ scope: "window" as const, used: usage.windowUsedMinutes, limit: usage.windowLimitMinutes, resetsAt: usage.windowResetsAt },
		{ scope: "week" as const, used: usage.weeklyUsedMinutes, limit: usage.weeklyLimitMinutes, resetsAt: usage.weeklyResetsAt },
	].flatMap((window) => {
		if (!(window.limit > 0) || !Number.isFinite(window.used) || !future(window.resetsAt, now)) return [];
		const percent = (Math.max(0, window.used) / window.limit) * 100;
		const level = levelFor(percent, config, onCredits);
		return level ? [{ ...window, percent, level }] : [];
	});
	const pick = candidates.reduce<(typeof candidates)[number] | undefined>((best, candidate) => {
		if (!best) return candidate;
		const rank = LEVEL_RANK[candidate.level] - LEVEL_RANK[best.level];
		if (rank !== 0) return rank > 0 ? candidate : best;
		if (candidate.percent !== best.percent) return candidate.percent > best.percent ? candidate : best;
		return candidate.scope === "week" ? candidate : best;
	}, undefined);
	if (!pick) return null;
	// Past the limit on credits, sessions keep running: nothing is paused to warn about.
	if (pick.level === "full" && onCredits) return null;
	const percent = pick.level === "full" ? 100 : Math.min(99, Math.floor(pick.percent));
	return {
		kind: "near_limit",
		level: pick.level,
		scope: pick.scope,
		percent,
		leftMinutes: Math.max(0, pick.limit - pick.used),
		windowHours,
		...(pick.resetsAt ? { resetsAt: pick.resetsAt } : {}),
		plan: currentPlan(summary),
		key: `${pick.scope}:${pick.level}:${resetKey(pick.resetsAt)}`,
	};
}

/**
 * The limit-reached nudge for a Cloud session the control plane paused for
 * the plan's usage window or week (lib/cloud-plan-pause): the same nudge as a
 * full window, from what the session says rather than the usage read, so it
 * shows for every paused session whether or not near-limit warnings are on.
 */
export function planPausedNudge(
	pause: { scope: NearLimitScope; resetsAt?: string },
	summary: CloudCpBillingSummary | undefined,
): NearLimitNudge {
	return {
		kind: "near_limit",
		level: "full",
		scope: pause.scope,
		percent: 100,
		leftMinutes: 0,
		windowHours: summary?.usage?.windowHours || summary?.limits?.windowHours || 0,
		...(pause.resetsAt ? { resetsAt: pause.resetsAt } : {}),
		plan: summary ? currentPlan(summary) : "other",
		key: `${pause.scope}:paused:${resetKey(pause.resetsAt)}`,
	};
}

/**
 * A window's reset time as its warning's id names it: to the minute, so the
 * same window read again (another rendering of the time) keeps its id and a
 * dismissal holds.
 */
function resetKey(iso: string | undefined): string {
	if (!iso) return "unknown";
	const at = Date.parse(iso);
	return Number.isFinite(at) ? new Date(Math.floor(at / 60_000) * 60_000).toISOString() : iso;
}

/** The plan after the org's, cheapest first as the control plane lists them; undefined on the top plan. */
export function nextPlan(summary: CloudCpBillingSummary): CloudCpPlanOffer | undefined {
	const plans = summary.plans ?? [];
	const index = plans.findIndex((offer) => offer.name === currentPlan(summary));
	return index >= 0 ? plans[index + 1] : undefined;
}

/** What the next plan adds: more weekly hours (as a factor) and more agents at once. */
export function planGain(summary: CloudCpBillingSummary, next: CloudCpPlanOffer): { hoursFactor?: number; agents?: number } {
	const current = summary.limits;
	const gain: { hoursFactor?: number; agents?: number } = {};
	const from = current?.weeklySessionHours ?? 0;
	const to = next.limits?.weeklySessionHours ?? 0;
	if (from > 0 && to > from) gain.hoursFactor = Math.round((to / from) * 10) / 10;
	const agents = runningSlots(next.limits);
	if (agents > runningSlots(current)) gain.agents = agents;
	return gain;
}

/**
 * The next plan, for the signed-in person of an account that reached a limit
 * on upgradeLimitDays days or more within the control plane's window
 * (nudgeSignals). Every account is one person's own, so there is no admin to
 * defer to. Never on the top plan, or while the subscription is past due or
 * set to cancel.
 */
export function upgradeNudge(summary: CloudCpBillingSummary | undefined, config: NudgesConfig | null): UpgradeNudge | null {
	if (!config?.upgrade || !paysSelfServe(summary) || settling(summary)) return null;
	const signals = summary.nudgeSignals;
	if (!signals || signals.limitDays < config.upgradeLimitDays) return null;
	const next = nextPlan(summary);
	if (!next) return null;
	const plan = currentPlan(summary);
	return {
		kind: "upgrade",
		plan,
		next,
		limitDays: signals.limitDays,
		windowDays: signals.windowDays,
		...planGain(summary, next),
		key: `${plan}:${next.name}`,
	};
}

/**
 * A reminder for a paying org whose cloud went quiet: no session started,
 * written to or working for reengageDays (or never one at all).
 */
/**
 * Whether a usage-limit nudge offers Continue on credits: the control plane
 * meters credits, the account has not turned running on credits past the
 * plan's limits on yet, and it has credits to run on. Admission still checks
 * the balance and the concurrent-VM limit; this only decides the button.
 */
/** Running past the plan's limits on credits: turned on, with credits left to run on. */
export function runsOnCredits(summary: CloudCpBillingSummary | undefined): boolean {
	const credits = summary?.credits;
	return Boolean(credits?.enabled && credits.overflowEnabled && credits.balanceMinutes > 0);
}

export function canContinueOnCredits(summary: CloudCpBillingSummary | undefined): boolean {
	const credits = summary?.credits;
	return Boolean(credits?.enabled && !credits.overflowEnabled && credits.balanceMinutes > 0);
}

export function reengageNudge(summary: CloudCpBillingSummary | undefined, config: NudgesConfig | null, now = Date.now()): ReengageNudge | null {
	if (!config?.reengage || !paysSelfServe(summary) || settling(summary)) return null;
	const signals = summary.nudgeSignals;
	if (!signals) return null;
	const plan = currentPlan(summary);
	const last = signals.lastSessionAt ? Date.parse(signals.lastSessionAt) : NaN;
	let idleDays: number | undefined;
	if (Number.isFinite(last)) {
		idleDays = Math.max(0, Math.floor((now - last) / DAY_MS));
		if (idleDays < config.reengageDays) return null;
	}
	const weeklyHours = summary.limits?.weeklySessionHours;
	return {
		kind: "reengage",
		plan,
		...(idleDays === undefined ? {} : { idleDays }),
		...(weeklyHours && weeklyHours > 0 ? { weeklyHours } : {}),
		...(summary.currentPeriodEnd ? { renewsAt: summary.currentPeriodEnd } : {}),
		key: plan,
	};
}

export interface TryCloudInput {
	/** Cloud is offered on this deployment (useCloudGate). */
	cloudEnabled: boolean;
	signedIn: boolean;
	/** Signed in: the org's nudge settings. */
	config: NudgesConfig | null;
	/** Signed out: the public free-cloud read lets a signed-out app show Try Cloud. */
	publicTryCloud: boolean;
	/** The org has a Cloud project already. */
	hasCloudProject: boolean;
	/** Local tasks this install has started. */
	localTasks: number;
}

/**
 * Try Cloud for someone who only works locally: Cloud is offered, there is no
 * Cloud project yet, and they have started a few local tasks (never on day
 * one). Signed in the org's settings decide, signed out the public read.
 */
export function tryCloudNudge(input: TryCloudInput): TryCloudNudge | null {
	if (!input.cloudEnabled || input.hasCloudProject) return null;
	const allowed = input.signedIn ? input.config?.tryCloud === true : input.publicTryCloud;
	if (!allowed) return null;
	const minTasks = input.signedIn && input.config ? input.config.tryCloudMinTasks : 5;
	if (input.localTasks < minTasks) return null;
	return { kind: "try_cloud", key: "try_cloud" };
}
