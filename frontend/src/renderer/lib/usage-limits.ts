import { agentAccountPerToken, withoutSameLogins, type AgentAccount, type AgentAccountLimitWindow, type AgentAccountProvider } from "../hooks/useAgentAccounts";

export type ProviderAccounts = {
	provider: AgentAccountProvider;
	accounts: AgentAccount[];
	checkedAt: string | null;
};

const PROVIDER_ORDER: AgentAccountProvider[] = ["codex", "claude", "agy", "opencode", "grok"];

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

export type WindowPool = {
	/** The window's name, the same across a provider's accounts ("5-hour", "Weekly"). */
	label: string;
	/** Room left across the accounts that report this window. */
	left: number;
	/** 100 for each of those accounts. */
	total: number;
};

/**
 * Pools a provider's accounts per window name, each account worth 100%, so an
 * empty account is never averaged away and 5-hour and weekly room never mix.
 * In the order the accounts report them; empty when no account reports a window.
 */
export function providerPool(accounts: readonly AgentAccount[]): WindowPool[] {
	const pools: WindowPool[] = [];
	for (const window of accounts.flatMap((account) => account.limits?.windows ?? [])) {
		let pool = pools.find((candidate) => candidate.label === window.label);
		if (!pool) pools.push((pool = { label: window.label, left: 0, total: 0 }));
		pool.left += 100 - usedPercent(window.usedPercent);
		pool.total += 100;
	}
	return pools;
}
