/**
 * AO-owned browser profile data. The renderer may use profile IDs, but it must
 * never receive filesystem paths or raw Electron partition names.
 */

export const BROWSER_PROFILE_REGISTRY_VERSION = 1 as const;
export const BROWSER_PROFILE_NAME_MAX_LENGTH = 64;
export const BROWSER_PROFILE_MAX_COUNT = 32;
export const BROWSER_PROFILE_MAX_BINDINGS = 1_024;
export const BROWSER_PROFILE_MAX_SESSION_ID_LENGTH = 160;
export const BROWSER_PROFILE_REGISTRY_FILE_NAME = "browser-profiles.json";

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UNSAFE_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type BrowserProfileId = string;

export type BrowserProfile = {
	id: BrowserProfileId;
	name: string;
	createdAt: string;
	updatedAt: string;
};

export type BrowserProfileBinding = {
	/** `null` is an explicit, durable choice of Temporary — distinct from no binding at all. */
	profileId: BrowserProfileId | null;
	updatedAt: string;
};

export type BrowserProfileRegistry = {
	version: typeof BROWSER_PROFILE_REGISTRY_VERSION;
	profiles: BrowserProfile[];
	bindings: Record<string, BrowserProfileBinding>;
	/** Profile new sessions fall back to when they have no session-specific binding. */
	defaultProfileId: BrowserProfileId | null;
	/**
	 * Set once the oldest profile has been offered as the default. Registries
	 * saved without it get that default on load, so a later unset stays unset.
	 */
	defaultProfileSeeded: true;
	/**
	 * Set once AO has created the first-run default profile, so sessions start
	 * in a persistent, signed-in profile. Deleting every profile afterwards is a
	 * deliberate choice of Temporary and must not bring it back.
	 */
	defaultProfileCreated?: true;
	/**
	 * Set when the user picked the default (or turned it off) in Settings. A
	 * completed import then leaves the default alone; otherwise it takes it.
	 */
	defaultProfileChosen?: true;
};

export type BrowserProfileStoreError = {
	code: "BROWSER_PROFILE_STORE_CORRUPT" | "BROWSER_PROFILE_STORE_UNAVAILABLE";
	message: string;
};

export type BrowserProfileListState = {
	profiles: BrowserProfile[];
	defaultProfileId: BrowserProfileId | null;
	error?: BrowserProfileStoreError;
};

export type BrowserCookieTarget = {
	viewId: string;
	webContentsId: number;
	tabId: string;
	profileId: BrowserProfileId | null;
	site: string;
};

export type BrowserProfileViewState = {
	viewId: string;
	profileId: BrowserProfileId | null;
	profileName?: string;
	/** True when the selection is the per-worker temporary profile. */
	temporary: boolean;
};

/** Live browsers affected by deleting a named profile; no paths or partitions. */
export type BrowserProfileUsage = {
	viewId: string;
	sessionId: string;
	blocker: "agent-active" | "switching" | null;
};

export type BrowserProfileUsageResult = { sessions: BrowserProfileUsage[]; error?: string };
export type BrowserProfileDeleteResult = { error?: string };

export type BrowserMenuBounds = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type BrowserProfileMenuLabels = {
	temporary: string;
	manage: string;
};

export type BrowserProfileMenuInput = {
	viewId: string;
	bounds: BrowserMenuBounds;
	labels: BrowserProfileMenuLabels;
};

export type BrowserProfileSelectInput = {
	viewId: string;
	profileId: BrowserProfileId | null;
	/**
	 * Set after the user accepted the in-app reload warning. Without it, a
	 * switch on a page that has navigated is not made; the main process asks
	 * the shell to confirm instead.
	 */
	confirmed?: boolean;
};

/** Main → shell: the switch reloads a loaded page, so ask before making it. */
export type BrowserProfileSwitchConfirmRequest = {
	viewId: string;
	profileId: BrowserProfileId | null;
};

/** Main → shell: the switch was attempted and failed. */
export type BrowserProfileSwitchFailure = {
	viewId: string;
	message: string;
	/**
	 * Set when the switch was refused rather than attempted, so the shell can
	 * explain it in the user's language. `agent-active`: an agent began using
	 * this browser while the confirmation was open.
	 */
	reason?: "agent-active";
};

export function isBrowserProfileId(value: unknown): value is BrowserProfileId {
	return typeof value === "string" && UUID_PATTERN.test(value);
}

export function normalizeBrowserProfileId(value: unknown): BrowserProfileId | null {
	return isBrowserProfileId(value) ? value.toLowerCase() : null;
}

/**
 * Names are display-only. They are deliberately not used in a path or an
 * Electron partition, but control characters are still rejected so a profile
 * cannot forge terminal/UI output.
 */
export function normalizeBrowserProfileName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const name = value.trim();
	if (
		name.length === 0 ||
		name.length > BROWSER_PROFILE_NAME_MAX_LENGTH ||
		/[\u0000-\u001f\u007f]/u.test(name)
	) {
		return null;
	}
	return name;
}

export function isValidBrowserProfileSessionId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= BROWSER_PROFILE_MAX_SESSION_ID_LENGTH &&
		!UNSAFE_RECORD_KEYS.has(value) &&
		!Object.hasOwn(Object.prototype, value) &&
		!/[\u0000-\u001f\u007f]/u.test(value)
	);
}

/** The only partition constructor used by AO-owned named profiles. */
export function browserProfilePartition(id: BrowserProfileId): string {
	const normalized = normalizeBrowserProfileId(id);
	if (!normalized) throw new Error("Invalid browser profile ID");
	return `persist:ao-browser-profile-${normalized}`;
}
