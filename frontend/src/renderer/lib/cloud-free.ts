/**
 * The free first hour of Orchestrator Cloud: a one-time allowance of working
 * minutes per person, read from the org's billing summary (`freeCloud`). The
 * control plane counts the minutes and pauses free sessions when they run out;
 * the desktop only shows where the org stands and what to do next.
 *
 * - useFreeCloud: the org's allowance, null while unknown or when the server
 *   has no allowance configured.
 * - The FREE_CLOUD_USED refusals the desktop saw, per session, so a session
 *   whose wake was refused shows the free-hour-used card.
 * - What the first contact surfaces (onboarding, Add Project) say the cloud
 *   costs: the free hour when it is offered, otherwise Starter.
 */

import type { TFunction } from "i18next";
import { useEffect, useSyncExternalStore } from "react";
import { useCloudBilling } from "../hooks/useCloudBilling";
import type { CloudCpBillingSummary, CloudCpPlanOffer } from "./cloud-cp/types";
import { useCloudSession } from "./cloud-session";

export type FreeCloudState = {
	enabled: boolean;
	eligible: boolean;
	minutesTotal: number;
	minutesUsed: number;
	minutesLeft: number;
	exhausted: boolean;
	idlePauseMinutes: number;
};

/** The 402 refusal for creating or waking a session once the free hour is used. */
export const FREE_CLOUD_USED_CODE = "FREE_CLOUD_USED";
/** A session's pausedReason when the control plane paused it because the free hour ran out. */
export const FREE_CLOUD_PAUSED_REASON = "free_cloud_used";
/** The plan the free hour's limits and its trial are on. */
export const FREE_CLOUD_TRIAL_PLAN = "starter";

function minutes(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : undefined;
}

/**
 * The summary's `freeCloud`, checked field by field. Null when absent (no
 * allowance configured, or an older control plane) or when any field has the
 * wrong type, so a malformed answer never shows a wrong count.
 */
export function freeCloudFromSummary(summary: Pick<CloudCpBillingSummary, "freeCloud"> | undefined | null): FreeCloudState | null {
	const raw = summary?.freeCloud as Record<string, unknown> | undefined;
	if (!raw || typeof raw !== "object") return null;
	const { enabled, eligible, exhausted } = raw;
	const minutesTotal = minutes(raw.minutesTotal);
	const minutesUsed = minutes(raw.minutesUsed);
	const minutesLeft = minutes(raw.minutesLeft);
	const idlePauseMinutes = minutes(raw.idlePauseMinutes);
	if (typeof enabled !== "boolean" || typeof eligible !== "boolean" || typeof exhausted !== "boolean") return null;
	if (minutesTotal === undefined || minutesUsed === undefined || minutesLeft === undefined || idlePauseMinutes === undefined) return null;
	return { enabled, eligible, minutesTotal, minutesUsed, minutesLeft, exhausted, idlePauseMinutes };
}

/**
 * The org's free first hour, from the app's billing query (the same cache
 * entry as Settings, Plans). Null while signed out or loading, for an org that
 * is not on self-serve billing, when the summary has no `freeCloud`, and when
 * orgId names an org other than the one billing is read for.
 */
export function useFreeCloud(orgId?: string): FreeCloudState | null {
	const billing = useCloudBilling();
	const state = orgId !== undefined && orgId !== billing.orgId ? null : freeCloudFromSummary(billing.data);
	// Remember what this deployment offers, for the signed-out first contact.
	const offered = state?.enabled;
	const total = state?.minutesTotal;
	useEffect(() => {
		if (billing.data === undefined || (orgId !== undefined && orgId !== billing.orgId)) return;
		rememberFreeCloudOffer(offered === true ? { offered: true, minutesTotal: total ?? 0 } : { offered: false });
	}, [billing.data, billing.orgId, offered, orgId, total]);
	return state;
}

/** The org runs on the free allowance right now: minutes left, not used up, not entitled. */
export function freeCloudRunning(state: FreeCloudState | null | undefined): state is FreeCloudState {
	return Boolean(state && state.enabled && state.eligible && !state.exhausted && state.minutesLeft > 0);
}

/** The person can still start the free hour: offered here, eligible and not used up. */
export function freeCloudOffered(state: FreeCloudState | null | undefined): state is FreeCloudState {
	return Boolean(state && state.enabled && state.eligible && !state.exhausted);
}

// ---------------------------------------------------------------------------
// What the first contact says the cloud costs
// ---------------------------------------------------------------------------

/** "free": the free hour badge; "starter": the plan cloud needs. */
export type CloudOfferBadge = { kind: "free"; minutes: number } | { kind: "starter" };

const OFFER_KEY = "ao.cloudFree.offer";
/** How long a remembered offer is trusted while signed out. */
const OFFER_TTL_MS = 30 * 24 * 60 * 60_000;

/**
 * Whether a signed-out install that has never seen a billing summary assumes
 * the free hour is offered. Off: a fresh install cannot ask the control plane
 * before sign-in, so it names Starter rather than promise an allowance the
 * deployment may not have. Flip it once production offers the free hour.
 */
export const FREE_CLOUD_SIGNED_OUT_DEFAULT = false;
/** The allowance the signed-out default names. */
const DEFAULT_FREE_MINUTES = 60;

type RememberedOffer = { offered: true; minutesTotal: number } | { offered: false };

function storage(): Pick<Storage, "getItem" | "setItem"> | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

/** Notes what this deployment's billing summary said about the free hour, for later signed-out views. */
export function rememberFreeCloudOffer(offer: RememberedOffer, now = Date.now()): void {
	try {
		storage()?.setItem(OFFER_KEY, JSON.stringify({ ...offer, at: now }));
	} catch {
		// Best effort: without storage the signed-out copy falls back to the default.
	}
}

/** The offer this install last saw, while recent enough; undefined when none. */
export function rememberedFreeCloudOffer(now = Date.now()): RememberedOffer | undefined {
	try {
		const raw = storage()?.getItem(OFFER_KEY);
		if (!raw) return undefined;
		const parsed = JSON.parse(raw) as { offered?: unknown; minutesTotal?: unknown; at?: unknown };
		if (typeof parsed.at !== "number" || now - parsed.at > OFFER_TTL_MS) return undefined;
		if (parsed.offered === true) return { offered: true, minutesTotal: minutes(parsed.minutesTotal) ?? DEFAULT_FREE_MINUTES };
		if (parsed.offered === false) return { offered: false };
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * The price badge a first contact with the cloud shows. Signed in: the free
 * hour while the person can still use it; nothing for an org that already
 * pays or has no self-serve plans; Starter otherwise. Signed out: the offer
 * this install last saw, else the signed-out default. Never Pro: Starter is
 * the plan cloud starts on.
 */
export function cloudOfferBadge(input: {
	signedIn: boolean;
	/** Signed in: the org's offering and billing have loaded (or failed), so nothing flashes. */
	loaded?: boolean;
	freeCloud: FreeCloudState | null;
	/** The org's billing mode is self-serve; undefined while unknown. */
	selfServe?: boolean;
	/** The org's subscription may run billed sessions now. */
	entitled?: boolean;
	remembered?: RememberedOffer;
	signedOutDefault?: boolean;
}): CloudOfferBadge | null {
	if (input.signedIn) {
		if (freeCloudOffered(input.freeCloud) && input.freeCloud.minutesLeft > 0) return { kind: "free", minutes: input.freeCloud.minutesTotal };
		if (input.loaded === false || input.selfServe !== true || input.entitled === true) return null;
		return { kind: "starter" };
	}
	const remembered = input.remembered;
	if (remembered?.offered) return { kind: "free", minutes: remembered.minutesTotal || DEFAULT_FREE_MINUTES };
	if (!remembered && (input.signedOutDefault ?? FREE_CLOUD_SIGNED_OUT_DEFAULT)) return { kind: "free", minutes: DEFAULT_FREE_MINUTES };
	return { kind: "starter" };
}

/**
 * The price badge for the signed-in org, or this install's last-seen offer
 * while signed out. ready is false until the sign-in state, and signed in the
 * org's offering and billing, are known, so a caller can wait to record it.
 */
export function useCloudOffer(): { badge: CloudOfferBadge | null; ready: boolean; signedIn: boolean } {
	const { status } = useCloudSession();
	const billing = useCloudBilling();
	const freeCloud = useFreeCloud();
	const signedIn = status === "authenticated";
	const selfServe = billing.offering.loaded ? billing.offering.selfServeBilling : undefined;
	const loaded = billing.offering.loaded && (!selfServe || billing.data !== undefined || billing.isError);
	// Until the sign-in state is read, say nothing rather than flash the signed-out badge.
	if (status === "loading") return { badge: null, ready: false, signedIn: false };
	const badge = cloudOfferBadge({
		signedIn,
		loaded,
		freeCloud,
		selfServe,
		entitled: billing.data?.entitled,
		remembered: signedIn ? undefined : rememberedFreeCloudOffer(),
	});
	return { badge, ready: !signedIn || loaded || billing.offering.isError, signedIn };
}

/** The price badge alone; see useCloudOffer. */
export function useCloudOfferBadge(): CloudOfferBadge | null {
	return useCloudOffer().badge;
}

/** The badge's words: "1 hour free", "90 min free", or "Starter". */
export function cloudOfferBadgeLabel(badge: CloudOfferBadge, t: TFunction): string {
	if (badge.kind === "starter") return t("cloudFree.badgeStarter");
	return badge.minutes > 0 && badge.minutes % 60 === 0
		? t("cloudFree.badgeHours", { count: badge.minutes / 60 })
		: t("cloudFree.badgeMinutes", { minutes: badge.minutes });
}

/** The Starter offer the free hour's trial starts, when the org's plans list it. */
export function freeCloudTrialOffer(summary: Pick<CloudCpBillingSummary, "plans"> | undefined): CloudCpPlanOffer | undefined {
	return summary?.plans?.find((offer) => offer.name === FREE_CLOUD_TRIAL_PLAN);
}

// ---------------------------------------------------------------------------
// FREE_CLOUD_USED refusals the desktop saw
// ---------------------------------------------------------------------------

/** A refusal counts for the session it named for this long; the session's own pausedReason outlasts it. */
const REFUSAL_TTL_MS = 6 * 60 * 60_000;
let refusals = new Map<string, number>();
const listeners = new Set<() => void>();

function refusalKey(orgId: string, sessionId: string): string {
	return `${orgId}/${sessionId}`;
}

function emit(): void {
	for (const listener of listeners) listener();
}

/**
 * The org and session a refused control-plane request named, from its path
 * (/orgs/{orgId}/sessions/{sessionId}/...). Only ids: nothing else of the path
 * is kept.
 */
export function refusalTarget(path: string): { orgId?: string; sessionId?: string } {
	const session = /^\/orgs\/([^/?#]+)\/sessions\/([^/?#]+)/.exec(path);
	if (session && session[2] !== "wake") return { orgId: decodeURIComponent(session[1]), sessionId: decodeURIComponent(session[2]) };
	const org = /^\/orgs\/([^/?#]+)/.exec(path);
	return org ? { orgId: decodeURIComponent(org[1]) } : {};
}

/** Records that waking or starting a session was refused with FREE_CLOUD_USED. */
export function noteFreeCloudRefusal(target: { orgId?: string; sessionId?: string }, now = Date.now()): void {
	if (!target.orgId || !target.sessionId) return;
	refusals = new Map(refusals).set(refusalKey(target.orgId, target.sessionId), now);
	emit();
}

/** Forgets an org's refusals: it became entitled, so its sessions resume. */
export function clearFreeCloudRefusals(orgId: string): void {
	const prefix = `${orgId}/`;
	if (![...refusals.keys()].some((key) => key.startsWith(prefix))) return;
	refusals = new Map([...refusals].filter(([key]) => !key.startsWith(prefix)));
	emit();
}

export function freeCloudRefused(orgId: string | undefined, sessionId: string | undefined, now = Date.now()): boolean {
	if (!orgId || !sessionId) return false;
	const at = refusals.get(refusalKey(orgId, sessionId));
	return at !== undefined && now - at < REFUSAL_TTL_MS;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Whether a wake or start of this session was refused with FREE_CLOUD_USED. */
export function useFreeCloudRefused(orgId: string | undefined, sessionId: string | undefined): boolean {
	return useSyncExternalStore(subscribe, () => freeCloudRefused(orgId, sessionId));
}

/** Test seam. */
export function resetFreeCloudForTest(): void {
	refusals = new Map();
	entitlements.clear();
	emit();
}

// ---------------------------------------------------------------------------
// Resuming once the org is entitled
// ---------------------------------------------------------------------------

/** Per org, whether the last billing summary seen was entitled. */
const entitlements = new Map<string, boolean>();

/**
 * Called with every fresh billing summary. When an org that was not entitled
 * becomes entitled (a trial or plan started), the control plane resumes the
 * sessions it paused for the free hour: the session queries are read again so
 * the resume shows without a manual refresh. Returns whether it refreshed.
 */
export function noteBillingEntitlement(
	orgId: string,
	summary: Pick<CloudCpBillingSummary, "entitled">,
	refresh: () => void,
): boolean {
	const previous = entitlements.get(orgId);
	entitlements.set(orgId, summary.entitled);
	if (previous !== false || !summary.entitled) return false;
	clearFreeCloudRefusals(orgId);
	refresh();
	return true;
}
