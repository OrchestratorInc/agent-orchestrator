import { describe, expect, it } from "vitest";
import type { UsageReportRow } from "./api";
import { formatCost, formatTokens, summarizeUsage } from "./usageSummary";

const row = (period: string, harness: string, model: string, costNanos: number, outputTokens: number): UsageReportRow =>
	({ period, harness, model, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens, costNanos });

describe("summarizeUsage", () => {
	it("totals the window, keeps every period in order, and ranks agents and models by what they spent", () => {
		const summary = summarizeUsage({
			days: 3,
			resolution: "day",
			periods: ["2026-12-01", "2026-12-02", "2026-12-03"],
			rows: [
				row("2026-12-01", "codex", "gpt-5.5", 2e9, 1000),
				row("2026-12-03", "claude-code", "opus", 5e9, 4000),
				row("2026-12-03", "claude-code", "sonnet", 1e9, 2000),
			],
		});
		expect(summary.costNanos).toBe(8e9);
		expect(summary.tokens).toBe(7000);
		// A quiet day stays in the window, at nothing.
		expect(summary.periods).toEqual([{ period: "2026-12-01", costNanos: 2e9 }, { period: "2026-12-02", costNanos: 0 }, { period: "2026-12-03", costNanos: 6e9 }]);
		expect(summary.agents.map((agent) => [agent.harness, agent.costNanos])).toEqual([["claude-code", 6e9], ["codex", 2e9]]);
		expect(summary.models.map((model) => model.model)).toEqual(["opus", "gpt-5.5", "sonnet"]);
	});
});

describe("usage formatting", () => {
	it("reads a cost in dollars, a sliver as under a cent", () => {
		expect(formatCost(0)).toBe("$0.00");
		expect(formatCost(4e6)).toBe("<$0.01");
		expect(formatCost(12_345e7)).toBe("$123.45");
	});

	it("reads tokens in thousands and millions", () => {
		expect(formatTokens(950)).toBe("950");
		expect(formatTokens(12_345)).toBe("12K");
		expect(formatTokens(4_560)).toBe("4.6K");
		expect(formatTokens(4_500_000)).toBe("4.5M");
	});
});
