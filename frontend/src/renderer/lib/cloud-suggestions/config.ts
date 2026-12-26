// The tunable numbers behind cloud suggestions. The control plane sends them
// with the organization's offering (`offering.cloudSuggestions`, every field
// optional) so they can change without a desktop release; anything absent or
// invalid falls back to the defaults below, field by field. The Add Project
// tile's copy split in the same object is read by lib/cloud-tile-experiment.ts.

import type { CloudCpCloudSuggestions, CloudCpOffering } from "../cloud-cp/types";

export interface CloudSuggestionsConfig {
	/** Server-side switch for every suggestion. */
	enabled: boolean;
	/** An orchestrator starting at least this many workers counts as a plan worth moving. */
	workersMin: number;
	/** Memory use, in percent, at which this Mac counts as strained. */
	memoryUsedPct: number;
	/** Free disk space, in GiB, under which this computer counts as strained; a tenth of the disk when that is less. */
	diskFreeGb: number;
	/** Running on battery counts as strain for the worker rule. */
	onBattery: boolean;
	/** Local sessions running at once that make the session list suggest cloud. */
	parallelSessionsMin: number;
	/** Run time after which a low battery suggests continuing a session in cloud. */
	longSessionMinutes: number;
	/** Battery level (not charging), in percent, that counts as low. */
	batteryLowPct: number;
	/** Offer cloud next to the lid-closed setting. */
	lidClosed: boolean;
	/** How long the session list banner's "Not now" keeps every suggestion quiet. */
	snoozeDays: number;
	/** The most suggestions one session sees. */
	maxPerSession: number;
	/** Suggest only for projects whose repository cloud can clone (a GitHub remote). */
	requireGithubRemote: boolean;
}

export const DEFAULT_CLOUD_SUGGESTIONS_CONFIG: Readonly<CloudSuggestionsConfig> = Object.freeze({
	enabled: true,
	workersMin: 4,
	memoryUsedPct: 85,
	diskFreeGb: 5,
	onBattery: true,
	parallelSessionsMin: 5,
	longSessionMinutes: 30,
	batteryLowPct: 20,
	lidClosed: true,
	snoozeDays: 7,
	maxPerSession: 1,
	requireGithubRemote: true,
});

type NumericField = {
	[K in keyof CloudSuggestionsConfig]: CloudSuggestionsConfig[K] extends number ? K : never;
}[keyof CloudSuggestionsConfig];
type BooleanField = {
	[K in keyof CloudSuggestionsConfig]: CloudSuggestionsConfig[K] extends boolean ? K : never;
}[keyof CloudSuggestionsConfig];

/**
 * The accepted range of each number, inclusive. A value outside it is treated
 * as invalid (the default applies) rather than clamped, so a typo on the
 * server cannot turn into "suggest on every launch".
 */
export const CLOUD_SUGGESTIONS_RANGES: Readonly<Record<NumericField, readonly [number, number]>> = Object.freeze({
	workersMin: [1, 100],
	memoryUsedPct: [1, 100],
	diskFreeGb: [0, 1000],
	parallelSessionsMin: [1, 100],
	longSessionMinutes: [1, 24 * 60],
	batteryLowPct: [1, 100],
	snoozeDays: [0, 365],
	maxPerSession: [0, 100],
});

const BOOLEAN_FIELDS: readonly BooleanField[] = ["enabled", "onBattery", "lidClosed", "requireGithubRemote"];

function readNumber(value: unknown, [min, max]: readonly [number, number]): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const rounded = Math.round(value);
	return rounded >= min && rounded <= max ? rounded : undefined;
}

/**
 * The config from a control plane's `offering.cloudSuggestions`: absent, null
 * or not an object gives the defaults; each field that is present and valid
 * overrides its default; unknown fields are ignored. The contract types the
 * object, but its values come off the wire, so each one is checked again.
 */
export function parseCloudSuggestionsConfig(raw: CloudCpCloudSuggestions | null | undefined): CloudSuggestionsConfig {
	const config: CloudSuggestionsConfig = { ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG };
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return config;
	const fields = raw as Record<string, unknown>;
	for (const key of BOOLEAN_FIELDS) {
		const value = fields[key];
		if (typeof value === "boolean") config[key] = value;
	}
	for (const key of Object.keys(CLOUD_SUGGESTIONS_RANGES) as NumericField[]) {
		const value = readNumber(fields[key], CLOUD_SUGGESTIONS_RANGES[key]);
		if (value !== undefined) config[key] = value;
	}
	return config;
}

/** The org offering's `cloudSuggestions`; undefined signed out, while loading and from older control planes. */
export function cloudSuggestionsFromOffering(offering: Pick<CloudCpOffering, "cloudSuggestions"> | null | undefined): CloudCpCloudSuggestions | undefined {
	return offering?.cloudSuggestions ?? undefined;
}

/**
 * The config the engine runs with. Signed in, suggestions need the control
 * plane to send `offering.cloudSuggestions`: a control plane that predates it
 * (or an offering still loading) leaves them off, failing closed, so a
 * deployment that has not set them up never suggests a move it may refuse.
 * The fields it does send override the defaults, one by one. Signed out there
 * is no offering to read: the defaults apply, and accepting signs in first.
 */
export function cloudSuggestionsConfigFor(offering: Pick<CloudCpOffering, "cloudSuggestions"> | null | undefined, signedIn: boolean): CloudSuggestionsConfig {
	const raw = cloudSuggestionsFromOffering(offering);
	if (signedIn && raw === undefined) return { ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG, enabled: false };
	return parseCloudSuggestionsConfig(raw);
}
