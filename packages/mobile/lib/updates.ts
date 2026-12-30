// OTA update policy. No expo-updates/React Native imports so vitest can run it;
// callers pass the real `expo-updates` module in. Native already checks and
// downloads on cold start (ON_LOAD) and applies on the next one; this adds the
// resume path: coming back to the app checks again once the last check is a
// few minutes old. Android keeps the process alive between uses far longer than
// iOS, so without it an Android phone could go days without a cold start, and
// so without seeing an update.
//
// Updates apply quietly: on the next cold start, or on a return to the board
// after a while away, where a restart loses nothing. Only one published as
// important raises the update screen (updateScreenState.ts), once.

import type { UpdateCheckResult, UpdateFetchResult } from "expo-updates";

import { isBoardRoute } from "./updateResume";

/** The slice of `expo-updates` this module calls. */
export type UpdatesApi = {
	readonly isEnabled: boolean;
	checkForUpdateAsync(): Promise<UpdateCheckResult>;
	fetchUpdateAsync(): Promise<UpdateFetchResult>;
};

export type UpdateOutcome =
	| { kind: "disabled" }
	| { kind: "up-to-date" }
	| { kind: "downloaded" }
	| { kind: "deferred" }
	| { kind: "error"; error: unknown };

/** A resume checks for an update when the last check, by native or by us, is at least this old. */
export const CHECK_STALE_MS = 10 * 60 * 1000;

/** Time away after which a return to the board may restart into a downloaded update. */
export const QUIET_RESTART_AWAY_MS = 15 * 60 * 1000;

/**
 * How long a return to the board waits before that restart, so a notification
 * or link that opened the app has moved it off the board, or been noticed, first.
 */
export const QUIET_RESTART_SETTLE_MS = 500;

/** Whether a return to the app checks for an update: silently, also while one is pending, since a newer one may be out. */
export function shouldCheck(lastCheckAt: number | null, now: number): boolean {
	return lastCheckAt === null || now - lastCheckAt >= CHECK_STALE_MS;
}

/**
 * Whether a return to the app may restart it into a downloaded update without
 * asking. Only on the board's own tabs: any other page may hold something a
 * restart would lose (photos waiting to be sent, a half-finished edit or form),
 * and may lie over another that does. Everywhere else the update waits for a
 * later return or the next cold start.
 */
export function mayRestartQuietly({ pending, awayMs, pathname }: { pending: boolean; awayMs: number | null; pathname: string }): boolean {
	return pending && awayMs !== null && awayMs >= QUIET_RESTART_AWAY_MS && isBoardRoute(pathname);
}

/**
 * The important-update number in an app config (`extra.importantUpdate` in
 * app.json), 0 when there is none. Publishing an important update raises it and
 * later updates carry it on, so a phone that never ran the important one still
 * sees that the number went up when it gets a later, ordinary one.
 */
export function importantNumber(config: unknown): number {
	const value = (config as { extra?: { importantUpdate?: unknown } | null } | null | undefined)?.extra?.importantUpdate;
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The app config an update was published with, as its manifest carries it. */
export function manifestConfig(manifest: unknown): unknown {
	return (manifest as { extra?: { expoClient?: unknown } | null } | null | undefined)?.extra?.expoClient;
}

/** The later of two optional times (ms); null when neither is known. */
export function latestTime(a: number | null | undefined, b: number | null | undefined): number | null {
	if (a == null) return b ?? null;
	if (b == null) return a;
	return Math.max(a, b);
}

let inflight: Promise<UpdateOutcome> | null = null;

/**
 * Check and download. Never throws, never reloads; concurrent callers share one request.
 * A caller with no rule (Settings' Check now) always downloads: when the check it
 * joined left the update for Wi-Fi, it checks again once that one ends.
 */
export function checkAndDownload(api: UpdatesApi, shouldDownload?: (check: UpdateCheckResult) => boolean | Promise<boolean>): Promise<UpdateOutcome> {
	if (!api.isEnabled) return Promise.resolve({ kind: "disabled" });
	if (inflight) return shouldDownload ? inflight : inflight.then((outcome) => outcome.kind === "deferred" ? checkAndDownload(api) : outcome);
	inflight = run(api, shouldDownload ?? (() => true)).finally(() => {
		inflight = null;
	});
	return inflight;
}

async function run(api: UpdatesApi, shouldDownload: (check: UpdateCheckResult) => boolean | Promise<boolean>): Promise<UpdateOutcome> {
	try {
		const check = await api.checkForUpdateAsync();
		if (!check.isAvailable && !check.isRollBackToEmbedded) return { kind: "up-to-date" };
		if (!(await shouldDownload(check))) return { kind: "deferred" };
		const fetched = await api.fetchUpdateAsync();
		return fetched.isNew || fetched.isRollBackToEmbedded ? { kind: "downloaded" } : { kind: "up-to-date" };
	} catch (error) {
		return { kind: "error", error };
	}
}

export function downloadsOnMeteredLink(check: UpdateCheckResult, running: number): boolean {
	return check.isRollBackToEmbedded || importantNumber(manifestConfig(check.manifest)) > running;
}

export type UpdateRowInput = {
	enabled: boolean;
	pending: boolean;
	phase: "idle" | "checking" | "downloading";
	lastManual: UpdateOutcome | null;
};

export type UpdateRow = {
	value: string;
	tone: "default" | "good" | "bad";
	busy: boolean;
	action: "check" | "restart" | null;
};

/** What the Settings "App updates" row shows and does. */
export function describeUpdateRow(input: UpdateRowInput): UpdateRow {
	if (!input.enabled) return { value: "Off in development builds", tone: "default", busy: false, action: null };
	if (input.pending) return { value: "Ready — tap to restart", tone: "good", busy: false, action: "restart" };
	if (input.phase === "downloading") return { value: "Downloading…", tone: "default", busy: true, action: null };
	if (input.phase === "checking") return { value: "Checking…", tone: "default", busy: true, action: null };
	if (input.lastManual?.kind === "error") return { value: "Couldn't check", tone: "bad", busy: false, action: "check" };
	if (input.lastManual?.kind === "up-to-date") return { value: "Up to date", tone: "good", busy: false, action: "check" };
	return { value: "Check now", tone: "default", busy: false, action: "check" };
}

/**
 * Onboarding and pairing: a user here is still setting the app up, has nothing
 * to lose by not restarting, and gets the update on the next launch anyway, so
 * the update screen waits until they leave.
 */
export function isSetupRoute(pathname: string): boolean {
	return /^\/(onboarding|pair)(\/|$)/.test(pathname);
}

/**
 * Whether a downloaded update should raise the update screen: only when its
 * important-update number is above both the running app's and the last one
 * offered. So "Not now" holds until another important update, whatever ordinary
 * ones land after it. Never over onboarding or pairing.
 */
export function shouldOfferUpdate({ pending, downloaded, running, lastOffered, pathname }: {
	pending: boolean;
	downloaded: number;
	running: number;
	lastOffered: number;
	pathname: string;
}): boolean {
	return pending && !isSetupRoute(pathname) && downloaded > running && downloaded > lastOffered;
}
