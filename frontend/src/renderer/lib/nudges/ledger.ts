/**
 * What this person has seen and dismissed, kept on this computer (localStorage,
 * under Electron's userData in ~/.ao): when each nudge last showed, how many
 * times, and how long a dismissal holds. Also the person's switch for the
 * promotional nudges (Settings > General > Cloud). Nothing here leaves the
 * app.
 *
 * A "showing" is one stretch of a nudge on screen: it stays up while the
 * person moves around the app for SHOWING_MS, and counts once toward a cap.
 */

import { create } from "zustand";

const STORAGE_KEY = "ao.nudges.v1";
const DAY_MS = 24 * 60 * 60_000;
/** A nudge seen within this long is the same showing: it neither counts again nor disappears. */
export const SHOWING_MS = 12 * 60 * 60_000;
/** Entries untouched this long are forgotten, so the record stays small. */
const PRUNE_AFTER_MS = 90 * DAY_MS;

export interface NudgeEntry {
	/** Showings so far. */
	shows: number;
	/** When the current or last showing started. */
	shownAt?: number;
	/** Dismissed: quiet until then. */
	snoozedUntil?: number;
	/** Dismissed for good. */
	never?: boolean;
	/** Times dismissed. */
	dismissals?: number;
}

interface LedgerData {
	/** The person's switch for promotional nudges (Try Cloud, upgrade, quiet cloud); near-limit warnings stay. */
	tipsEnabled: boolean;
	entries: Record<string, NudgeEntry>;
}

interface LedgerState extends LedgerData {
	/** Records a showing of id; true when it started a new one (the caller reports it shown). */
	markShown(id: string, now?: number): boolean;
	/** Dismisses id: for snoozeDays, or for good when snoozeDays is undefined. */
	dismiss(id: string, options?: { snoozeDays?: number; neverAfter?: number }, now?: number): void;
	setTipsEnabled(enabled: boolean): void;
}

function storage(): Pick<Storage, "getItem" | "setItem"> | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

function load(now = Date.now()): LedgerData {
	try {
		const raw = storage()?.getItem(STORAGE_KEY);
		if (!raw) return { tipsEnabled: true, entries: {} };
		const parsed = JSON.parse(raw) as Partial<LedgerData>;
		const entries: Record<string, NudgeEntry> = {};
		for (const [id, entry] of Object.entries(parsed.entries ?? {})) {
			if (!entry || typeof entry !== "object") continue;
			const touched = Math.max(entry.shownAt ?? 0, entry.snoozedUntil ?? 0);
			if (!entry.never && touched > 0 && now - touched > PRUNE_AFTER_MS) continue;
			entries[id] = {
				shows: typeof entry.shows === "number" && entry.shows >= 0 ? entry.shows : 0,
				...(typeof entry.shownAt === "number" ? { shownAt: entry.shownAt } : {}),
				...(typeof entry.snoozedUntil === "number" ? { snoozedUntil: entry.snoozedUntil } : {}),
				...(entry.never === true ? { never: true } : {}),
				...(typeof entry.dismissals === "number" ? { dismissals: entry.dismissals } : {}),
			};
		}
		return { tipsEnabled: parsed.tipsEnabled !== false, entries };
	} catch {
		return { tipsEnabled: true, entries: {} };
	}
}

function save(data: LedgerData): void {
	try {
		storage()?.setItem(STORAGE_KEY, JSON.stringify({ tipsEnabled: data.tipsEnabled, entries: data.entries }));
	} catch {
		// Best effort: without storage a dismissal holds until the app restarts.
	}
}

export const useNudgeLedger = create<LedgerState>((set, get) => ({
	...load(),
	markShown(id, now = Date.now()) {
		const entry = get().entries[id] ?? { shows: 0 };
		if (entry.shownAt !== undefined && now - entry.shownAt < SHOWING_MS) return false;
		const entries = { ...get().entries, [id]: { ...entry, shows: entry.shows + 1, shownAt: now } };
		set({ entries });
		save({ tipsEnabled: get().tipsEnabled, entries });
		return true;
	},
	dismiss(id, options = {}, now = Date.now()) {
		const entry = get().entries[id] ?? { shows: 0 };
		const dismissals = (entry.dismissals ?? 0) + 1;
		const never = options.snoozeDays === undefined || (options.neverAfter !== undefined && dismissals >= options.neverAfter);
		const next: NudgeEntry = {
			...entry,
			dismissals,
			// A dismissal ends the showing: the next one starts after the snooze.
			shownAt: undefined,
			...(never ? { never: true } : { snoozedUntil: now + (options.snoozeDays ?? 0) * DAY_MS }),
		};
		const entries = { ...get().entries, [id]: next };
		set({ entries });
		save({ tipsEnabled: get().tipsEnabled, entries });
	},
	setTipsEnabled(enabled) {
		set({ tipsEnabled: enabled });
		save({ tipsEnabled: enabled, entries: get().entries });
	},
}));

/**
 * Whether id may show now: not dismissed for good or snoozed, and either in
 * its current showing or allowed a new one (fewer than maxShows so far, at
 * least gapDays after the last).
 */
export function mayShow(entry: NudgeEntry | undefined, options: { maxShows?: number; gapDays?: number } = {}, now = Date.now()): boolean {
	if (!entry) return options.maxShows === undefined || options.maxShows > 0;
	if (entry.never) return false;
	if (entry.snoozedUntil !== undefined && now < entry.snoozedUntil) return false;
	if (entry.shownAt !== undefined && now - entry.shownAt < SHOWING_MS) return true;
	if (options.maxShows !== undefined && entry.shows >= options.maxShows) return false;
	if (options.gapDays !== undefined && entry.shownAt !== undefined && now - entry.shownAt < options.gapDays * DAY_MS) return false;
	return true;
}

/** Test seam: forgets everything and reads storage again. */
export function resetNudgeLedgerForTest(): void {
	useNudgeLedger.setState({ ...load() });
}
