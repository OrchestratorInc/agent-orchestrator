/**
 * The in-app nudges' settings: the control plane's `offering.nudges` over the
 * defaults named in the contract. The control plane sends the object only
 * while the deployment has nudges on; without it (an older control plane, or
 * nudges off) nudgesConfig is null and no nudge shows.
 */

import type { CloudCpNudges } from "../cloud-cp/types";

export interface NudgesConfig {
	nearLimit: boolean;
	upgrade: boolean;
	tryCloud: boolean;
	reengage: boolean;
	/** First warning, percent of the window or week used. */
	warnPct: number;
	/** Second warning, which offers the upgrade. */
	urgentPct: number;
	/** Days with a limit reached (nudgeSignals.limitDays) that suggest the next plan. */
	upgradeLimitDays: number;
	upgradeSnoozeDays: number;
	reengageDays: number;
	reengageSnoozeDays: number;
	tryCloudMinTasks: number;
	tryCloudMaxShows: number;
	tryCloudGapDays: number;
}

export const DEFAULT_NUDGES_CONFIG: Readonly<NudgesConfig> = Object.freeze({
	nearLimit: true,
	upgrade: true,
	tryCloud: true,
	reengage: true,
	warnPct: 75,
	urgentPct: 90,
	upgradeLimitDays: 2,
	upgradeSnoozeDays: 14,
	reengageDays: 10,
	reengageSnoozeDays: 30,
	tryCloudMinTasks: 5,
	tryCloudMaxShows: 3,
	tryCloudGapDays: 7,
});

function count(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function percent(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100 ? value : fallback;
}

function flag(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/**
 * The org's nudge settings, field by field over the defaults; null when the
 * offering has no nudges or they are off. A bad field takes its default, and
 * thresholds that cross take both defaults.
 */
export function nudgesConfig(raw: CloudCpNudges | null | undefined): NudgesConfig | null {
	if (!raw || typeof raw !== "object" || raw.enabled !== true) return null;
	const d = DEFAULT_NUDGES_CONFIG;
	let warnPct = percent(raw.warnPct, d.warnPct);
	let urgentPct = percent(raw.urgentPct, d.urgentPct);
	if (warnPct >= urgentPct) {
		warnPct = d.warnPct;
		urgentPct = d.urgentPct;
	}
	return {
		nearLimit: flag(raw.nearLimit, d.nearLimit),
		upgrade: flag(raw.upgrade, d.upgrade),
		tryCloud: flag(raw.tryCloud, d.tryCloud),
		reengage: flag(raw.reengage, d.reengage),
		warnPct,
		urgentPct,
		upgradeLimitDays: Math.max(1, count(raw.upgradeLimitDays, d.upgradeLimitDays)),
		upgradeSnoozeDays: count(raw.upgradeSnoozeDays, d.upgradeSnoozeDays),
		reengageDays: Math.max(1, count(raw.reengageDays, d.reengageDays)),
		reengageSnoozeDays: count(raw.reengageSnoozeDays, d.reengageSnoozeDays),
		tryCloudMinTasks: count(raw.tryCloudMinTasks, d.tryCloudMinTasks),
		tryCloudMaxShows: count(raw.tryCloudMaxShows, d.tryCloudMaxShows),
		tryCloudGapDays: count(raw.tryCloudGapDays, d.tryCloudGapDays),
	};
}
