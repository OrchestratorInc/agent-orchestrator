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
 *   costs: the free hour when it is offered, otherwise Starter. Signed out
 *   (or before the org's billing is read) the deployment's public offer
 *   (GET /public/free-cloud, cached per install) says whether it is.
 */

import { useQuery } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { TFunction } from "i18next";
import { useSyncExternalStore } from "react";
import { useCloudBilling } from "../hooks/useCloudBilling";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudGate } from "../hooks/useCloudGate";
import type { CloudCpClient } from "./cloud-cp/client";
import type { CloudCpBillingSummary, CloudCpPlanOffer } from "./cloud-cp/types";
import { useCloudSession } from "./cloud-session";
import { markApiError } from "./reported-errors";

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
	return orgId !== undefined && orgId !== billing.orgId ? null : freeCloudFromSummary(billing.data);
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

/**
 * Last resort when neither the org's billing summary nor the public read (and
 * no cached answer) says whether the free hour is offered: name Starter rather
 * than promise an allowance the deployment may not have.
 */
export const FREE_CLOUD_SIGNED_OUT_DEFAULT = false;
/** The allowance the last-resort default would name. */
const DEFAULT_FREE_MINUTES = 60;

// ---------------------------------------------------------------------------
// The deployment's offer, read without signing in (GET /public/free-cloud)
// ---------------------------------------------------------------------------

/** GET /public/free-cloud: the deployment offers the free hour, and its length. */
export type PublicFreeCloudOffer = {
	enabled: boolean;
	minutesTotal: number;
	/** The deployment lets a signed-out app show Try Cloud (offering.nudges); absent when it does not. */
	tryCloud?: boolean;
};

/** The read gives up after this long: the badge never waits on it, and names Starter meanwhile. */
export const PUBLIC_FREE_CLOUD_TIMEOUT_MS = 3_000;
/** The control plane says clients may cache the answer for five minutes; read it again after that. */
const PUBLIC_FREE_CLOUD_STALE_MS = 5 * 60_000;
/** A cached answer is shown at once, and kept through a failed read, for this long. */
const PUBLIC_FREE_CLOUD_CACHE_TTL_MS = 24 * 60 * 60_000;
const PUBLIC_FREE_CLOUD_KEY = "ao.cloudFree.public";

function storage(): Pick<Storage, "getItem" | "setItem"> | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

/** The public read's body, checked; null when malformed. */
export function publicFreeCloudFromBody(body: unknown): PublicFreeCloudOffer | null {
	const raw = body as { enabled?: unknown; minutesTotal?: unknown; tryCloud?: unknown } | null;
	if (!raw || typeof raw !== "object" || typeof raw.enabled !== "boolean") return null;
	const minutesTotal = minutes(raw.minutesTotal);
	if (minutesTotal === undefined) return null;
	return raw.tryCloud === true ? { enabled: raw.enabled, minutesTotal, tryCloud: true } : { enabled: raw.enabled, minutesTotal };
}

/** Keeps this install's last answer for the control plane at baseUrl. */
export function cachePublicFreeCloud(baseUrl: string, offer: PublicFreeCloudOffer, now = Date.now()): void {
	try {
		storage()?.setItem(PUBLIC_FREE_CLOUD_KEY, JSON.stringify({ baseUrl, ...offer, at: now }));
	} catch {
		// Best effort: without storage each launch reads it again.
	}
}

/** This install's cached answer for baseUrl while it is recent enough; undefined otherwise. */
export function cachedPublicFreeCloud(baseUrl: string, now = Date.now()): PublicFreeCloudOffer | undefined {
	try {
		const raw = storage()?.getItem(PUBLIC_FREE_CLOUD_KEY);
		if (!raw) return undefined;
		const parsed = JSON.parse(raw) as { baseUrl?: unknown; at?: unknown };
		if (parsed.baseUrl !== baseUrl || typeof parsed.at !== "number" || parsed.at > now || now - parsed.at > PUBLIC_FREE_CLOUD_CACHE_TTL_MS) return undefined;
		return publicFreeCloudFromBody(parsed) ?? undefined;
	} catch {
		return undefined;
	}
}

/**
 * Reads the deployment's offer, giving up after timeoutMs, and caches a good
 * answer. Throws on a failed, slow or malformed answer: the caller falls back
 * to the cache, then Starter.
 */
export async function fetchPublicFreeCloud(
	client: Pick<CloudCpClient, "getPublicFreeCloud">,
	baseUrl: string,
	options: { signal?: AbortSignal; timeoutMs?: number; now?: () => number } = {},
): Promise<PublicFreeCloudOffer> {
	const controller = new AbortController();
	const abort = () => controller.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", abort, { once: true });
	const timeout = new AoError("FREE_CLOUD_READ_TIMEOUT", "The free hour read timed out.");
	markApiError(timeout);
	const timer = setTimeout(() => controller.abort(timeout), options.timeoutMs ?? PUBLIC_FREE_CLOUD_TIMEOUT_MS);
	try {
		const offer = publicFreeCloudFromBody(await client.getPublicFreeCloud({ signal: controller.signal }));
		if (!offer) throw new TypeError("The free hour read answered something else.");
		cachePublicFreeCloud(baseUrl, offer, options.now?.() ?? Date.now());
		return offer;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", abort);
	}
}

/** Query key of the public read; the control plane's URL follows it. */
export const publicFreeCloudQueryKey = ["cloud-public-free-cloud"] as const;

/**
 * The deployment's offer for a client that is not signed in, or has not read
 * its org's billing yet: the fresh answer, else this install's cached one
 * (shown at once, and kept through a failed read), else undefined (Starter).
 * settled turns true once there is an answer to show or the read ended.
 */
export function usePublicFreeCloud(): { offer: PublicFreeCloudOffer | undefined; settled: boolean } {
	const { client, baseUrl } = useCloudCp();
	const { cloudEnabled } = useCloudGate();
	const enabled = cloudEnabled && baseUrl !== "";
	const query = useQuery({
		queryKey: [...publicFreeCloudQueryKey, baseUrl],
		enabled,
		queryFn: ({ signal }) => fetchPublicFreeCloud(client, baseUrl, { signal }),
		staleTime: PUBLIC_FREE_CLOUD_STALE_MS,
		retry: false,
		refetchOnWindowFocus: false,
	});
	const cached = enabled ? cachedPublicFreeCloud(baseUrl) : undefined;
	const offer = query.data ?? cached;
	return { offer, settled: !enabled || offer !== undefined || query.isError };
}

/**
 * The price badge a first contact with the cloud shows; never Pro, Starter is
 * the plan cloud starts on. Signed in, the org's billing decides once it is
 * read: nothing for an org that already pays or has no self-serve plans, the
 * free hour while the person can still use it, else Starter. Signed out, or
 * before billing is read, the deployment's public offer decides: the free
 * hour when it is offered, else Starter (also when it could not be read).
 */
export function cloudOfferBadge(input: {
	signedIn: boolean;
	/** Signed in: the org's billing summary has been read. */
	billingKnown?: boolean;
	freeCloud: FreeCloudState | null;
	/** The org's billing mode is self-serve; undefined while unknown. */
	selfServe?: boolean;
	/** The org's subscription may run billed sessions now. */
	entitled?: boolean;
	/** The deployment's public offer, fresh or cached; undefined when unknown. */
	publicOffer?: PublicFreeCloudOffer;
	signedOutDefault?: boolean;
}): CloudOfferBadge | null {
	if (input.signedIn) {
		if (input.selfServe === false || input.entitled === true) return null;
		if (input.billingKnown) {
			return freeCloudOffered(input.freeCloud) && input.freeCloud.minutesLeft > 0
				? { kind: "free", minutes: input.freeCloud.minutesTotal }
				: { kind: "starter" };
		}
	}
	const offer = input.publicOffer;
	if (offer) return offer.enabled && offer.minutesTotal > 0 ? { kind: "free", minutes: offer.minutesTotal } : { kind: "starter" };
	return (input.signedOutDefault ?? FREE_CLOUD_SIGNED_OUT_DEFAULT) ? { kind: "free", minutes: DEFAULT_FREE_MINUTES } : { kind: "starter" };
}

/**
 * The price badge for the onboarding perk and the Add Project tile. ready is
 * false until what it is based on is known (the sign-in state, then the org's
 * billing, or signed out the public read or its cache), so a caller can wait
 * to record it; the badge itself never waits.
 */
export function useCloudOffer(): { badge: CloudOfferBadge | null; ready: boolean; signedIn: boolean } {
	const { status } = useCloudSession();
	const billing = useCloudBilling();
	const freeCloud = useFreeCloud();
	const publicFree = usePublicFreeCloud();
	const signedIn = status === "authenticated";
	const selfServe = billing.offering.loaded ? billing.offering.selfServeBilling : undefined;
	const billingKnown = billing.data !== undefined;
	// Until the sign-in state is read, say nothing rather than flash the signed-out badge.
	if (status === "loading") return { badge: null, ready: false, signedIn: false };
	const badge = cloudOfferBadge({
		signedIn,
		billingKnown,
		freeCloud,
		selfServe,
		entitled: billing.data?.entitled,
		publicOffer: publicFree.offer,
	});
	// An org without self-serve billing never reads a summary: its offering settles it.
	const billingSettled = billing.offering.loaded && (!selfServe || billingKnown || billing.isError);
	return { badge, ready: signedIn ? billingSettled || billing.offering.isError : publicFree.settled, signedIn };
}

/** The price badge alone; see useCloudOffer. */
export function useCloudOfferBadge(): CloudOfferBadge | null {
	return useCloudOffer().badge;
}

/** The badge's words: "1 hour free" for an hour, else "90 min free", or "Starter". */
export function cloudOfferBadgeLabel(badge: CloudOfferBadge, t: TFunction): string {
	if (badge.kind === "starter") return t("cloudFree.badgeStarter");
	return badge.minutes === 60
		? t("cloudFree.badgeHours", { count: 1 })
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
 * An entitled org has no session held by the free hour, so its refusals are
 * forgotten on any entitled summary, also the first one this app reads (a
 * wake refused before billing was read, by an org whose trial started since).
 */
export function noteBillingEntitlement(
	orgId: string,
	summary: Pick<CloudCpBillingSummary, "entitled">,
	refresh: () => void,
): boolean {
	const previous = entitlements.get(orgId);
	entitlements.set(orgId, summary.entitled);
	if (!summary.entitled) return false;
	clearFreeCloudRefusals(orgId);
	if (previous !== false) return false;
	refresh();
	return true;
}
