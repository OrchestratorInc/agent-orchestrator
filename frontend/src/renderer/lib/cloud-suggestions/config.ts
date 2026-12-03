// The tunable numbers behind cloud suggestions. The control plane sends them
// with the organization's offering (`offering.cloudSuggestions`, every field
// optional) so they can change without a desktop release; anything absent or
// invalid falls back to the defaults below, field by field.

export interface CloudSuggestionsConfig {
	/** Server-side switch for every suggestion. */
	enabled: boolean;
	/** An orchestrator starting at least this many workers counts as a plan worth moving. */
	workersMin: number;
	/** Memory use, in percent, at which this Mac counts as strained. */
	memoryUsedPct: number;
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
	/** How long "Don't suggest" or "Not now" keeps every suggestion quiet. */
	snoozeDays: number;
	/** The most suggestions one session sees. */
	maxPerSession: number;
	/** Suggest only for projects whose repository cloud can clone (a GitHub remote). */
	requireGithubRemote: boolean;
	/** Share of installs that see the new Add Project Cloud tile wording (read by the UI track). */
	tileCopySplitPct: number;
}

export const DEFAULT_CLOUD_SUGGESTIONS_CONFIG: Readonly<CloudSuggestionsConfig> = Object.freeze({
	enabled: true,
	workersMin: 4,
	memoryUsedPct: 85,
	onBattery: true,
	parallelSessionsMin: 5,
	longSessionMinutes: 30,
	batteryLowPct: 20,
	lidClosed: true,
	snoozeDays: 7,
	maxPerSession: 1,
	requireGithubRemote: true,
	tileCopySplitPct: 50,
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
	parallelSessionsMin: [1, 100],
	longSessionMinutes: [1, 24 * 60],
	batteryLowPct: [1, 100],
	snoozeDays: [0, 365],
	maxPerSession: [0, 100],
	tileCopySplitPct: [0, 100],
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
 * overrides its default; unknown fields are ignored.
 */
export function parseCloudSuggestionsConfig(raw: unknown): CloudSuggestionsConfig {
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

/** Reads `cloudSuggestions` off an offering object without trusting its type. */
export function cloudSuggestionsFromOffering(offering: unknown): unknown {
	if (offering === null || typeof offering !== "object") return undefined;
	return (offering as { cloudSuggestions?: unknown }).cloudSuggestions;
}
