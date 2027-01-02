import { agentAccountPerToken, withoutSameLogins, type AgentAccount, type AgentAccountLimitWindow, type AgentAccountProvider } from "../hooks/useAgentAccounts";

export type ProviderAccounts = {
	provider: AgentAccountProvider;
	accounts: AgentAccount[];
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
		return [{ provider, accounts: providerAccounts }];
	});
}

/** Consumed share of a limit window, clamped to 0-100. Providers report it as used, so it is drawn as-is. */
export function usedPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

/** Preserve the original meter colors without rounding the reported percentage.
 * The picker text has always used the unrounded reading. */
export function limitTone(used: number) {
	const rounded = Math.round(used);
	return {
		fill: rounded >= 100 ? "bg-error" : rounded >= 75 ? "bg-warning" : null,
		text: used >= 100 ? "text-error" : used >= 75 ? "text-warning" : null,
	};
}

/** An elapsed window tells us nothing about usage after its reset. Only a
 * measured zero is empty. Round once so the two displayed shares agree. */
export function formatLimitWindow(window: Pick<AgentAccountLimitWindow, "usedPercent" | "resetsAt">, now: Date, locale: string) {
	const unavailable = { used: null, status: "usage.limits.unknownUsage" } as const;
	let resetAt: number | null = null;
	if (window.resetsAt != null) {
		const value = window.resetsAt;
		// Date.parse alone accepts bare numbers and rolls impossible days into the next month.
		if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return unavailable;
		resetAt = Date.parse(value);
		if (!Number.isFinite(resetAt) || new Date(value.slice(0, 10)).getUTCDate() !== Number(value.slice(8, 10))) return unavailable;
		if (resetAt <= now.getTime()) return { used: null, status: "usage.cloudLimits.resetSince" } as const;
	}
	if (!Number.isFinite(window.usedPercent)) return unavailable;
	const used = usedPercent(window.usedPercent);
	const format = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
	const tenths = Math.round(used * 10);
	const partial = used > 0 && used < 100;
	const percent = (value: number) => {
		if (partial && value === 0) return `<${format.format(0.001)}`;
		if (partial && value === 1000) return `>${format.format(0.999)}`;
		return format.format(value / 1000);
	};
	return { used, usedLabel: percent(tenths), remainingLabel: percent(1000 - tenths), resetAt };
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

export function formatCountdown(resetsAt: string | null | undefined, now: Date, locale = "en"): string | null {
	if (!resetsAt) return null;
	const ms = new Date(resetsAt).getTime() - now.getTime();
	if (!Number.isFinite(ms) || ms <= 0) return null;
	const minutes = Math.ceil(ms / 60_000);
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	const unit = (value: number, unit: string) => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(value);
	if (days > 0) return `${unit(days, "day")} ${unit(hours, "hour")}`;
	if (hours > 0) return `${unit(hours, "hour")} ${unit(minutes % 60, "minute")}`;
	return unit(minutes, "minute");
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
