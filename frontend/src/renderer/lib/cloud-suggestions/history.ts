// The per-user record of what was suggested and answered, kept in the app's
// settings storage (localStorage under ~/.ao/electron) and scoped to the
// signed-in Cloud account, so one person's snooze never silences another's.
// Signed out, it is kept under a local scope.

import type { OpenSuggestion, SuggestionHistory } from "./types";

/** An open suggestion is dropped after this long without an answer. */
export const OPEN_SUGGESTION_TTL_MS = 24 * 60 * 60_000;

const HISTORY_PREFIX = "ao.cloudSuggestions.history.v1:";
/** The user's switch applies to this install whoever is signed in. */
export const USER_ENABLED_KEY = "ao.cloudSuggestions.enabled.v1";
/** The scope used while signed out. */
export const LOCAL_SCOPE = "local";

const MAX_SHOWN = 500;
const MAX_HANDLED = 200;
const MAX_OPEN = 20;

export function emptyHistory(): SuggestionHistory {
	return { shown: {}, handledRequests: [], open: {} };
}

/** The scope of a signed-in account: the control plane and the user, as other per-account keys do. */
export function historyScope(baseUrl: string, userId: string): string {
	return baseUrl && userId ? `${baseUrl}|${userId}` : LOCAL_SCOPE;
}

export function historyStorageKey(scope: string): string {
	return HISTORY_PREFIX + scope;
}

function storage(): Storage | undefined {
	try {
		return typeof window === "undefined" ? undefined : window.localStorage;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Reads back what was stored, dropping anything malformed field by field. */
export function parseHistory(raw: unknown): SuggestionHistory {
	const history = emptyHistory();
	if (!isRecord(raw)) return history;
	if (typeof raw.snoozedUntil === "number" && Number.isFinite(raw.snoozedUntil)) history.snoozedUntil = raw.snoozedUntil;
	if (isRecord(raw.shown)) {
		for (const [key, count] of Object.entries(raw.shown)) {
			if (typeof count === "number" && Number.isFinite(count) && count > 0) history.shown[key] = Math.floor(count);
		}
	}
	if (Array.isArray(raw.handledRequests)) history.handledRequests = raw.handledRequests.filter((id): id is string => typeof id === "string");
	if (isRecord(raw.open)) {
		for (const [key, value] of Object.entries(raw.open)) {
			if (!isRecord(value) || typeof value.openedAt !== "number" || !isRecord(value.suggestion)) continue;
			const s = value.suggestion;
			if (typeof s.ruleId !== "string" || typeof s.surface !== "string" || typeof s.priority !== "number" || !Array.isArray(s.targetSessionIds) || !isRecord(s.reason)) continue;
			history.open[key] = value as unknown as OpenSuggestion;
		}
	}
	return history;
}

/** Keeps the record small: the newest entries of each list win. */
export function boundHistory(history: SuggestionHistory): SuggestionHistory {
	const shown = Object.entries(history.shown);
	const open = Object.entries(history.open).sort((a, b) => a[1].openedAt - b[1].openedAt);
	return {
		...history,
		shown: Object.fromEntries(shown.slice(-MAX_SHOWN)),
		handledRequests: history.handledRequests.slice(-MAX_HANDLED),
		open: Object.fromEntries(open.slice(-MAX_OPEN)),
	};
}

export function loadHistory(scope: string): SuggestionHistory {
	try {
		const raw = storage()?.getItem(historyStorageKey(scope));
		return raw ? parseHistory(JSON.parse(raw)) : emptyHistory();
	} catch {
		return emptyHistory();
	}
}

export function saveHistory(scope: string, history: SuggestionHistory): void {
	try {
		storage()?.setItem(historyStorageKey(scope), JSON.stringify(boundHistory(history)));
	} catch {
		// Storage full or unavailable: the record lives in memory until the app restarts.
	}
}

export function loadUserEnabled(): boolean {
	try {
		return storage()?.getItem(USER_ENABLED_KEY) !== "false";
	} catch {
		return true;
	}
}

export function saveUserEnabled(enabled: boolean): void {
	try {
		storage()?.setItem(USER_ENABLED_KEY, String(enabled));
	} catch {
		// Kept in memory only.
	}
}
