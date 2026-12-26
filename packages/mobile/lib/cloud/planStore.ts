import { useCallback, useEffect, useSyncExternalStore } from "react";
import { subscribeAppActive } from "../appStatePoll";
import { forgetOnCloudAccountChange } from "./accountCaches";
import type { CloudClient } from "./client";
import { CloudError } from "./errors";
import type { CloudBillingSummary } from "./types";

// The organization's plan, read once for every screen that shows it (Settings,
// New task, the plan sheet) and kept for half a minute, as the desktop does.
// A plan refusal marks it stale, so the numbers shown with it are current.

/** How long a plan read stays current before a screen that shows it reads it again. */
const FRESH_MS = 30_000;
/** While a screen offers the free hour, or a session waits on it, it reads the plan this often. */
export const FREE_HOUR_REFRESH_MS = 60_000;

type Entry = {
	orgId: string;
	summary?: CloudBillingSummary;
	error?: unknown;
	fetchedAt?: number;
	stale: boolean;
	pending?: Promise<void>;
	/** Which read is out: invalidating keeps it, so its answer still lands. */
	read?: number;
	/**
	 * Running on credits as just changed here, and the last read already out
	 * then: that read's answer may predate the change, so the change is laid
	 * over it until a read that started after it lands.
	 */
	overflow?: { enabled: boolean; after: number };
};

function withOverflow(summary: CloudBillingSummary, enabled: boolean): CloudBillingSummary {
	return summary.credits ? { ...summary, credits: { ...summary.credits, overflowEnabled: enabled } } : summary;
}

// By organization, so screens on two organizations during a switch never
// replace each other's read.
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let reads = 0;
// Bumped by every clear, so a screen asks again even when its organization id
// and client are the same as before (signed out and back in).
let clears = 0;

function emit(): void {
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** What a control plane without plans answers in effect: nothing applies. */
const NO_PLANS: CloudBillingSummary = { enabled: false, billingMode: "off", plan: "", entitled: false };

/**
 * Reads the organization's plan, unless a read for it is under way or still
 * fresh. A result that arrives after the account or organization changed is
 * dropped.
 */
export function loadCloudPlan(client: CloudClient, orgId: string, options: { force?: boolean; now?: number } = {}): Promise<void> {
	const now = options.now ?? Date.now();
	const current = entries.get(orgId);
	if (current?.pending) return current.pending;
	if (!options.force && current?.fetchedAt !== undefined && !current.stale && now - current.fetchedAt < FRESH_MS) return Promise.resolve();
	// This read answers any staleness so far; a refusal while it is out marks
	// the entry stale again, and the screen reads once more after it.
	const read = ++reads;
	const next: Entry = { orgId, summary: current?.summary, error: current?.error, fetchedAt: current?.fetchedAt, stale: false, read, ...(current?.overflow ? { overflow: current.overflow } : {}) };
	const ownRead = () => {
		const shown = entries.get(orgId);
		return shown?.read === read ? shown : undefined;
	};
	const pending = client.getBilling(orgId).then(
		(summary) => {
			const shown = ownRead();
			if (!shown) return;
			const overflow = shown.overflow && read <= shown.overflow.after ? shown.overflow : undefined;
			entries.set(orgId, { orgId, summary: overflow ? withOverflow(summary, overflow.enabled) : summary, fetchedAt: Date.now(), stale: shown.stale, ...(overflow ? { overflow } : {}) });
			emit();
		},
		(error: unknown) => {
			const shown = ownRead();
			if (!shown) return;
			// A control plane that predates plans has no such route: nothing to show.
			if (error instanceof CloudError && error.status === 404) entries.set(orgId, { orgId, summary: NO_PLANS, fetchedAt: Date.now(), stale: false });
			// A failed refresh keeps what was already shown. It is not marked
			// stale: that would read again at once, and again on every failure;
			// the screen reads again when it is shown. What is shown now, not what
			// was shown when it started: a credits change made meanwhile stays.
			else entries.set(orgId, { orgId, summary: shown.summary, error, fetchedAt: shown.fetchedAt, stale: false, ...(shown.overflow ? { overflow: shown.overflow } : {}) });
			emit();
		},
	);
	next.pending = pending;
	entries.set(orgId, next);
	emit();
	return pending;
}

/** The plan just refused something: the next screen that shows it reads it again. */
export function invalidateCloudPlan(): void {
	let changed = false;
	for (const [orgId, entry] of entries) {
		if (entry.stale) continue;
		entries.set(orgId, { ...entry, stale: true });
		changed = true;
	}
	if (changed) emit();
}

/**
 * Running on credits was just turned on or off for `orgId`: shown at once,
 * and marked stale so the plan is read again to confirm. A read already out
 * keeps going, and its answer lands stale, so the plan is read once more.
 */
export function setCloudPlanCreditOverflow(orgId: string, enabled: boolean): void {
	const entry = entries.get(orgId);
	if (!entry) return;
	entries.set(orgId, {
		...entry,
		...(entry.summary ? { summary: withOverflow(entry.summary, enabled) } : {}),
		stale: true,
		overflow: { enabled, after: reads },
	});
	emit();
}

export function clearCloudPlan(): void {
	entries.clear();
	clears++;
	emit();
}

function clearCount(): number {
	return clears;
}

forgetOnCloudAccountChange(clearCloudPlan);

export type CloudPlanState = {
	/** loading: nothing read yet; failed: the first read failed. A later failure keeps the last plan. */
	status: "loading" | "ready" | "failed";
	summary?: CloudBillingSummary;
	error?: unknown;
	reload(): Promise<void>;
};

/**
 * The plan of `orgId`, read when the screen shows it and again once it is
 * half a minute old or a refusal made it stale. Undefined without an
 * organization (signed out, still connecting).
 */
export function useCloudPlan(client: CloudClient, orgId: string | undefined): CloudPlanState | undefined {
	const read = useCallback(() => (orgId ? entries.get(orgId) : undefined), [orgId]);
	const own = useSyncExternalStore(subscribe, read, read);
	const cleared = useSyncExternalStore(subscribe, clearCount, clearCount);
	const needsRead = Boolean(orgId) && (!own || own.stale);
	// The read out, if any: when it ends stale (a refusal came while it was
	// out), the plan is read once more.
	const reading = own?.read;
	useEffect(() => {
		if (orgId && needsRead) void loadCloudPlan(client, orgId);
	}, [client, cleared, needsRead, orgId, reading]);
	const reload = useCallback(async () => {
		if (orgId) await loadCloudPlan(client, orgId);
	}, [client, orgId]);
	useEffect(() => {
		if (!orgId) return;
		return subscribeAppActive((active) => { if (active) void reload(); });
	}, [orgId, reload]);
	if (!orgId) return undefined;
	if (own?.summary) return { status: "ready", summary: own.summary, ...(own.error ? { error: own.error } : {}), reload };
	if (own?.error && !own.pending) return { status: "failed", error: own.error, reload };
	return { status: "loading", reload };
}
