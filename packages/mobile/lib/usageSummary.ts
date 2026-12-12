import type { UsageReport, UsageReportRow } from "./api";

/** A usage report folded for the phone: the total, each period's cost, and the agents and models that spent it, most first. */
export type UsageSummary = {
	costNanos: number;
	tokens: number;
	periods: { period: string; costNanos: number }[];
	agents: { harness: string; costNanos: number; tokens: number }[];
	models: { model: string; harness: string; costNanos: number; tokens: number }[];
};

const tokensOf = (row: UsageReportRow) => row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens + row.outputTokens;

export function summarizeUsage(report: UsageReport): UsageSummary {
	const byPeriod = new Map(report.periods.map((period) => [period, 0]));
	const byAgent = new Map<string, { costNanos: number; tokens: number }>();
	const byModel = new Map<string, { model: string; harness: string; costNanos: number; tokens: number }>();
	let costNanos = 0;
	let tokens = 0;
	for (const row of report.rows) {
		const rowTokens = tokensOf(row);
		costNanos += row.costNanos;
		tokens += rowTokens;
		byPeriod.set(row.period, (byPeriod.get(row.period) ?? 0) + row.costNanos);
		const agent = byAgent.get(row.harness) ?? { costNanos: 0, tokens: 0 };
		byAgent.set(row.harness, { costNanos: agent.costNanos + row.costNanos, tokens: agent.tokens + rowTokens });
		const key = `${row.harness}\n${row.model}`;
		const model = byModel.get(key) ?? { model: row.model, harness: row.harness, costNanos: 0, tokens: 0 };
		byModel.set(key, { ...model, costNanos: model.costNanos + row.costNanos, tokens: model.tokens + rowTokens });
	}
	const most = <T extends { costNanos: number; tokens: number }>(a: T, b: T) => b.costNanos - a.costNanos || b.tokens - a.tokens;
	return {
		costNanos,
		tokens,
		periods: [...byPeriod].map(([period, cost]) => ({ period, costNanos: cost })),
		agents: [...byAgent].map(([harness, value]) => ({ harness, ...value })).sort(most),
		models: [...byModel.values()].sort(most),
	};
}

/** Nanos of a US dollar, as the phone reads a cost: "$12.34", "<$0.01" for a sliver, "$0.00" for none. */
export function formatCost(nanos: number): string {
	if (nanos <= 0) return "$0.00";
	const dollars = nanos / 1e9;
	if (dollars < 0.01) return "<$0.01";
	return `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A token count as the phone reads it: 950, 12.3K, 4.5M. */
export function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}K`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}
