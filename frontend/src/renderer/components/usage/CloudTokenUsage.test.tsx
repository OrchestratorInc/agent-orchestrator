import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CloudCpAgentAccount, CloudCpAgentAccountTokenUsage, CloudCpTokenCounts } from "../../lib/cloud-cp";
import { CloudTokenUsage, sumTokenCounts } from "./CloudTokenUsage";

function counts(input: number, cacheRead: number, cacheWrite: number, output: number, requests = 1, withoutUsage = 0): CloudCpTokenCounts {
	return {
		requests,
		requestsWithoutUsage: withoutUsage,
		inputTokens: input,
		outputTokens: output,
		cacheCreationInputTokens: cacheWrite,
		cacheReadInputTokens: cacheRead,
		reasoningTokens: 0,
		totalTokens: input + cacheRead + cacheWrite + output,
	};
}

const claude: CloudCpAgentAccountTokenUsage = {
	accountId: "acct-claude",
	agent: "claude-code",
	total: counts(1_000, 20_000, 3_000, 500, 4),
	byModel: [
		{ upstream: "anthropic", model: "claude-haiku", ...counts(100, 0, 0, 50, 1) },
		{ upstream: "anthropic", model: "claude-opus", ...counts(900, 20_000, 3_000, 450, 3) },
	],
};

const codex: CloudCpAgentAccountTokenUsage = {
	accountId: "acct-gone",
	agent: "codex",
	total: counts(200, 0, 0, 100, 2, 1),
	byModel: [{ upstream: "chatgpt", model: "", ...counts(200, 0, 0, 100, 2, 1) }],
};

const accounts = [{ id: "acct-claude", agent: "claude-code", name: "Work Claude", credentialType: "oauth_token" }] as unknown as CloudCpAgentAccount[];

describe("sumTokenCounts", () => {
	it("adds every account's totals", () => {
		expect(sumTokenCounts([claude, codex])).toEqual({
			inputTokens: 1_200,
			cacheReadInputTokens: 20_000,
			cacheCreationInputTokens: 3_000,
			outputTokens: 600,
			totalTokens: 24_800,
			requests: 6,
			requestsWithoutUsage: 1,
		});
		expect(sumTokenCounts([]).totalTokens).toBe(0);
	});
});

describe("CloudTokenUsage", () => {
	it("shows an empty state when no account used tokens", () => {
		render(<CloudTokenUsage usage={[]} accounts={accounts} />);
		expect(screen.getByText("No Cloud usage in this period")).toBeInTheDocument();
		expect(screen.queryByRole("table")).not.toBeInTheDocument();
	});

	it("lists accounts by usage, each with its models, largest first", () => {
		const { container } = render(<CloudTokenUsage usage={[codex, claude]} accounts={accounts} />);
		expect(container.querySelector("[data-cloud-usage-total]")).toHaveTextContent("24.8K");
		const sections = [...container.querySelectorAll("[data-cloud-usage-account]")].map((el) => el.getAttribute("data-cloud-usage-account"));
		expect(sections).toEqual(["acct-claude", "acct-gone"]);

		const claudeTable = screen.getByRole("table", { name: "Work Claude by model" });
		const rows = within(claudeTable).getAllByRole("row").slice(1).map((row) => within(row).getByRole("rowheader").textContent);
		expect(rows).toEqual(["claude-opus", "claude-haiku"]);

		// An account removed since keeps its usage, under its agent's name.
		const removed = screen.getByRole("table", { name: "Removed Codex account by model" });
		expect(within(removed).getByRole("rowheader", { name: "Unnamed model" })).toBeInTheDocument();
		expect(container.querySelector("[data-cloud-usage-unreported]")).toHaveTextContent("Responses without reported usage: 1");
	});

	it("names an account by its agent, not as removed, while the account list is unavailable", () => {
		render(<CloudTokenUsage usage={[codex]} accounts={undefined} />);
		expect(screen.getByRole("table", { name: "Codex by model" })).toBeInTheDocument();
		expect(screen.queryByText(/Removed/)).not.toBeInTheDocument();
	});

	it("says nothing about unreported responses when every response reported usage", () => {
		const { container } = render(<CloudTokenUsage usage={[claude]} accounts={accounts} />);
		expect(container.querySelector("[data-cloud-usage-unreported]")).toBeNull();
	});
});
