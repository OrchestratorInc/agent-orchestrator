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

export function staleReading(at: string, now: Date) {
	const age = now.getTime() - Date.parse(at);
	return !Number.isFinite(age) || age > HOUR_MS;
}

type WindowReading = Pick<AgentAccountLimitWindow, "id" | "label" | "usedPercent" | "resetsAt" | "durationMinutes">;

export function limitWindowState(window: WindowReading, now: Date) {
	if (window.resetsAt != null) {
		const reset = Date.parse(window.resetsAt);
		if (!Number.isFinite(reset)) return "unknown";
		if (reset <= now.getTime()) return "reset";
	}
	if (!Number.isFinite(window.usedPercent)) return "unknown";
	return "reported";
}

export function reportedWindows<T extends WindowReading>(windows: readonly T[], harness: string) {
	return windows.filter((window) => !(harness === "codex" && window.id === "codex:Limit" && window.label === "Limit" && window.usedPercent === 0 && !window.durationMinutes && !window.resetsAt));
}
