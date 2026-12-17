import { agentAccountPerToken, withoutSameLogins, type AgentAccount, type AgentAccountLimitWindow, type AgentAccountProvider } from "../hooks/useAgentAccounts";

export type ProviderAccounts = {
	provider: AgentAccountProvider;
	accounts: AgentAccount[];
	checkedAt: string | null;
};

const PROVIDER_ORDER: AgentAccountProvider[] = ["codex", "claude", "agy"];

/** Each provider's subscription accounts. A per-token account has no limits, so it is left out. */
export function groupAccounts(accounts: readonly AgentAccount[]): ProviderAccounts[] {
	return PROVIDER_ORDER.flatMap((provider) => {
		const sorted = accounts
			.filter((account) => account.provider === provider && !agentAccountPerToken(account))
			.sort((a, b) => Number(b.default) - Number(a.default) || a.id.localeCompare(b.id));
		const providerAccounts = withoutSameLogins(sorted, sorted.find((account) => account.default)?.id);
		if (providerAccounts.length === 0) return [];
		const checked = providerAccounts.map((account) => account.limits?.fetchedAt).filter((value): value is string => Boolean(value)).sort();
		return [{ provider, accounts: providerAccounts, checkedAt: checked.at(-1) ?? null }];
	});
}

/** Consumed share of a limit window, clamped to 0-100. Providers report it as used, so it is drawn as-is. */
export function usedPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

/**
 * When a limit window resets, as a person reads it at a glance: the clock time
 * within the next day ("3:10 PM"), the weekday within the week ("Mon"), else
 * the date. Null once the reset has passed or when none is known.
 */
export function formatResetTime(resetsAt: string | null | undefined, now: Date, locale: string): string | null {
	if (!resetsAt) return null;
	const at = new Date(resetsAt);
	const ms = at.getTime() - now.getTime();
	if (!Number.isFinite(ms) || ms <= 0) return null;
	if (ms < 24 * 3_600_000) return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
	if (ms < 7 * 24 * 3_600_000) return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(at);
	return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(at);
}

export function formatCountdown(resetsAt: string | null | undefined, now: Date): string | null {
	if (!resetsAt) return null;
	const ms = new Date(resetsAt).getTime() - now.getTime();
	if (!Number.isFinite(ms) || ms <= 0) return null;
	const minutes = Math.ceil(ms / 60_000);
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes % 60}m`;
	return `${minutes}m`;
}

export type LimitPace = {
	atReset: number;
	runsOutAt: Date | null;
};

const HOUR_MS = 3_600_000;

export function paceToReset(startMs: number, resetMs: number, atMs: number, used: number): LimitPace | null {
	const elapsed = atMs - startMs;
	if (!(elapsed >= Math.min(HOUR_MS, (resetMs - startMs) / 10)) || !(resetMs > atMs) || !(used > 0) || used >= 100) return null;
	const perMs = used / elapsed;
	const atReset = Math.min(100, used + perMs * (resetMs - atMs));
	const runsOut = atMs + (100 - used) / perMs;
	return { atReset, runsOutAt: runsOut < resetMs ? new Date(runsOut) : null };
}

export function limitWindowPace(window: Pick<AgentAccountLimitWindow, "resetsAt" | "durationMinutes" | "usedPercent">, fetchedAt: string): LimitPace | null {
	if (!window.resetsAt || !window.durationMinutes) return null;
	const reset = Date.parse(window.resetsAt);
	return paceToReset(reset - window.durationMinutes * 60_000, reset, Date.parse(fetchedAt), window.usedPercent);
}

/** Share of a limit window still available, clamped to 0-100. */
export function headroomPercent(value: number): number {
	return 100 - usedPercent(value);
}

/** The window with the least room left: what stops an account first. Null when it reports none. */
export function tightestWindow(windows: readonly AgentAccountLimitWindow[]): AgentAccountLimitWindow | null {
	let tightest: AgentAccountLimitWindow | null = null;
	for (const window of windows) {
		if (!tightest || window.usedPercent > tightest.usedPercent) tightest = window;
	}
	return tightest;
}

/**
 * Average burn of a window since it opened, in percentage points per hour.
 * Null until enough of the window has passed to say (the same floor as the pace).
 */
export function windowBurnPerHour(window: AgentAccountLimitWindow, fetchedAt: string): number | null {
	if (!window.resetsAt || !window.durationMinutes) return null;
	const reset = Date.parse(window.resetsAt);
	const start = reset - window.durationMinutes * 60_000;
	const elapsed = Date.parse(fetchedAt) - start;
	if (!(elapsed >= Math.min(HOUR_MS, (reset - start) / 10)) || !(reset > Date.parse(fetchedAt))) return null;
	return (usedPercent(window.usedPercent) / elapsed) * HOUR_MS;
}

/** When a provider's pool runs dry: a time, after its next reset, or never at this pace. */
export type PoolEmpty = { at: Date } | "afterReset" | "notAtPace" | null;

export type ProviderPool = {
	/** Room left across the accounts, each counting its tightest window as up to 100. */
	left: number;
	/** 100 for every account that reports limits. */
	total: number;
	/** The soonest reset among those tightest windows, and the room it gives back. */
	nextReset: { at: Date; refill: number } | null;
	/** The account that runs out first: already empty (at null), or at the pace it is on. */
	firstEmpty: { account: AgentAccount; at: Date | null } | null;
	/** Summed burn of the tightest windows; null when no account can say yet. */
	burnPerHour: number | null;
	poolEmpty: PoolEmpty;
};

/**
 * Pools a provider's accounts the way a person reads them: each account is worth
 * 100%, so an empty account is never averaged away. Each account counts the window
 * that stops it first. Null when no account reports a window.
 */
export function providerPool(accounts: readonly AgentAccount[], now: Date): ProviderPool | null {
	const reporting = accounts.flatMap((account) => {
		const window = tightestWindow(account.limits?.windows ?? []);
		return window ? [{ account, window, fetchedAt: account.limits?.fetchedAt }] : [];
	});
	if (reporting.length === 0) return null;
	const left = reporting.reduce((sum, entry) => sum + headroomPercent(entry.window.usedPercent), 0);

	const resets = reporting
		.map((entry) => ({ entry, at: entry.window.resetsAt ? Date.parse(entry.window.resetsAt) : NaN }))
		.filter(({ at }) => Number.isFinite(at) && at > now.getTime())
		.sort((a, b) => a.at - b.at);
	const soonest = resets[0];
	// Windows that reset within the same minute give their room back together.
	const nextReset = soonest
		? { at: new Date(soonest.at), refill: resets.filter(({ at }) => at - soonest.at < 60_000).reduce((sum, { entry }) => sum + usedPercent(entry.window.usedPercent), 0) }
		: null;

	const empty = reporting.find((entry) => headroomPercent(entry.window.usedPercent) <= 0);
	let firstEmpty: ProviderPool["firstEmpty"] = empty ? { account: empty.account, at: null } : null;
	if (!firstEmpty) {
		for (const { account } of reporting) {
			const fetchedAt = account.limits?.fetchedAt;
			for (const window of fetchedAt ? account.limits?.windows ?? [] : []) {
				const runsOutAt = limitWindowPace(window, fetchedAt!)?.runsOutAt;
				if (runsOutAt && (!firstEmpty?.at || runsOutAt < firstEmpty.at)) firstEmpty = { account, at: runsOutAt };
			}
		}
	}

	const burns = reporting.map((entry) => (entry.fetchedAt ? windowBurnPerHour(entry.window, entry.fetchedAt) : null)).filter((value): value is number => value !== null);
	const burnPerHour = burns.length > 0 ? burns.reduce((sum, value) => sum + value, 0) : null;
	let poolEmpty: PoolEmpty = null;
	if (burnPerHour !== null) {
		if (burnPerHour <= 0 || left <= 0) poolEmpty = left <= 0 ? { at: now } : "notAtPace";
		else {
			const at = new Date(now.getTime() + (left / burnPerHour) * HOUR_MS);
			poolEmpty = nextReset && at >= nextReset.at ? "afterReset" : { at };
		}
	}
	return { left, total: reporting.length * 100, nextReset, firstEmpty, burnPerHour, poolEmpty };
}
