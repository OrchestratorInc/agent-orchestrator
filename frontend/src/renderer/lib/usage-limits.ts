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
	/** Points used per hour so far in the window: the rate the projection runs at. */
	perHour: number;
};

const HOUR_MS = 3_600_000;

export function paceToReset(startMs: number, resetMs: number, atMs: number, used: number): LimitPace | null {
	const elapsed = atMs - startMs;
	if (!(elapsed >= Math.min(HOUR_MS, (resetMs - startMs) / 10)) || !(resetMs > atMs) || !(used > 0) || used >= 100) return null;
	const perMs = used / elapsed;
	const atReset = Math.min(100, used + perMs * (resetMs - atMs));
	const runsOut = atMs + (100 - used) / perMs;
	return { atReset, runsOutAt: runsOut < resetMs ? new Date(runsOut) : null, perHour: perMs * HOUR_MS };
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

export type WindowPool = {
	/** The window's name, the same across a provider's accounts ("5-hour", "Weekly"). */
	label: string;
	/** Room left across the accounts that report this window. */
	left: number;
	/** 100 for each of those accounts. */
	total: number;
	/** Summed pace of the accounts far enough into this window to have one; null until one is. */
	perHour: number | null;
	/**
	 * When the pool runs dry at that pace: a time, "afterReset" when room comes back
	 * first, or null while there is no pace yet.
	 */
	emptyAt: Date | "afterReset" | null;
};

export type ProviderPool = {
	/** One pool per window name, in the order the accounts report them. */
	windows: WindowPool[];
	/** The soonest reset across every account, and the room it gives back. */
	nextReset: { label: string; at: Date; refill: number } | null;
	/** The account that runs out first: already empty (at null), or by its pace before the reset. */
	firstEmpty: { account: AgentAccount; label: string; at: Date | null } | null;
};

/**
 * Pools a provider's accounts per window, each account worth 100%, so an empty
 * account is never averaged away. Built only from what the accounts report.
 * Null when no account reports a window.
 */
export function providerPool(accounts: readonly AgentAccount[], now: Date): ProviderPool | null {
	const entries = accounts.flatMap((account) => (account.limits?.windows ?? []).map((window) => ({ account, window })));
	if (entries.length === 0) return null;

	const windows: WindowPool[] = [];
	const soonestReset = new Map<string, number>();
	for (const { account, window } of entries) {
		let pool = windows.find((candidate) => candidate.label === window.label);
		if (!pool) windows.push((pool = { label: window.label, left: 0, total: 0, perHour: null, emptyAt: null }));
		pool.left += 100 - usedPercent(window.usedPercent);
		pool.total += 100;
		const fetchedAt = account.limits?.fetchedAt;
		const pace = fetchedAt ? limitWindowPace(window, fetchedAt) : null;
		if (pace) pool.perHour = (pool.perHour ?? 0) + pace.perHour;
		const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
		// Only a window with something used gives room back when it resets.
		if (Number.isFinite(resetsAt) && resetsAt > now.getTime() && usedPercent(window.usedPercent) > 0) {
			soonestReset.set(window.label, Math.min(soonestReset.get(window.label) ?? Infinity, resetsAt));
		}
	}
	for (const pool of windows) {
		if (pool.perHour === null || pool.perHour <= 0) continue;
		const at = now.getTime() + (pool.left / pool.perHour) * HOUR_MS;
		pool.emptyAt = at >= (soonestReset.get(pool.label) ?? Infinity) ? "afterReset" : new Date(at);
	}

	const resets = entries
		.map((entry) => ({ ...entry, at: entry.window.resetsAt ? Date.parse(entry.window.resetsAt) : NaN }))
		.filter(({ at, window }) => Number.isFinite(at) && at > now.getTime() && usedPercent(window.usedPercent) > 0)
		.sort((a, b) => a.at - b.at);
	const soonest = resets[0];
	// Windows of the same name that reset within the same minute give their room back together.
	const nextReset = soonest
		? {
			label: soonest.window.label,
			at: new Date(soonest.at),
			refill: resets.filter(({ at, window }) => window.label === soonest.window.label && at - soonest.at < 60_000).reduce((sum, { window }) => sum + usedPercent(window.usedPercent), 0),
		}
		: null;

	const empty = entries.find(({ window }) => usedPercent(window.usedPercent) >= 100);
	let firstEmpty: ProviderPool["firstEmpty"] = empty ? { account: empty.account, label: empty.window.label, at: null } : null;
	if (!firstEmpty) {
		for (const { account, window } of entries) {
			const fetchedAt = account.limits?.fetchedAt;
			const runsOutAt = fetchedAt ? limitWindowPace(window, fetchedAt)?.runsOutAt : null;
			if (runsOutAt && (!firstEmpty?.at || runsOutAt < firstEmpty.at)) firstEmpty = { account, label: window.label, at: runsOutAt };
		}
	}
	return { windows, nextReset, firstEmpty };
}
