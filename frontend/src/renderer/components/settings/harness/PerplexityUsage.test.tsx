import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../../i18n";
import { aoBridge } from "../../../lib/bridge";
import type { AgentId } from "../../../lib/agent-options";
import { agentReadiness } from "../../../test/agent-readiness-fixtures";
import { TooltipProvider } from "../../ui/tooltip";
import { describeHarness } from "./describe-harness";
import { PerplexityUsage, type PerplexityUsageReading } from "./PerplexityUsage";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function renderUsage(reading: PerplexityUsageReading, props: { checking?: boolean; onRefresh?: () => void } = {}) {
	return render(<PerplexityUsage reading={reading} {...props} />, { wrapper: ({ children }: { children: ReactNode }) => <TooltipProvider>{children}</TooltipProvider> });
}

const rowIds = () => [...document.querySelectorAll("[data-perplexity-usage]")].map((row) => row.getAttribute("data-perplexity-usage"));
const row = (id: string) => {
	const element = document.querySelector<HTMLElement>(`[data-perplexity-usage="${id}"]`);
	if (!element) throw new Error(`no ${id} row`);
	return element;
};
const meter = (id: string) => within(row(id)).queryByRole("progressbar");

describe("PerplexityUsage", () => {
	// An organization seat with no credits of its own.
	it("separates an organization seat's bonus, seat and pool", () => {
		renderUsage({ plan: "max", details: { bonus: { used: 41250.4, total: 100000 }, seat: { used: 0, total: 0 }, pool: { used: 1200 } }, text: "raw line" });
		expect(screen.getByText("Max plan · Organization seat")).toBeInTheDocument();
		expect(rowIds()).toEqual(["bonus", "seat", "pool"]);
		expect(row("bonus")).toHaveTextContent("41,250 of 100,000 credits used");
		expect(meter("bonus")).toHaveAttribute("aria-valuenow", "41");
		expect(row("seat")).toHaveTextContent("No seat credits");
		expect(row("seat")).not.toHaveTextContent("Usage now comes from the organization pool");
		expect(row("pool")).toHaveTextContent("1,200 credits used");
		expect(row("pool")).toHaveTextContent("No per-member limit");
		// Nothing to measure against: no bar rather than an invented total.
		expect(meter("seat")).toBeNull();
		expect(meter("pool")).toBeNull();
		expect(screen.queryByText("raw line")).toBeNull();
	});

	it("shows a seat's own credits, its refresh cadence and a capped pool", () => {
		renderUsage({ plan: "pro", details: { seat: { used: 125, total: 500 }, pool: { used: 0, cap: 1000 } } });
		expect(meter("seat")).toHaveAttribute("aria-valuenow", "25");
		expect(row("seat")).toHaveTextContent("Monthly credits refresh on your organization's billing date");
		expect(row("pool")).toHaveTextContent("0 of 1,000 credits used");
		expect(row("pool")).toHaveTextContent("Per-member limit set by your organization");
	});

	it("sends a spent seat to the pool only once the bonus is spent", () => {
		renderUsage({ details: { bonus: { used: 4000, total: 4000 }, seat: { used: 500, total: 500 }, pool: { used: 40 } } });
		expect(row("seat")).toHaveTextContent("Usage now comes from the organization pool");
	});

	it("does not send a spent seat to a pool it cannot use", () => {
		const view = renderUsage({ details: { seat: { used: 500, total: 500 }, pool: { used: 40, cap: 1000, depleted: true } } });
		expect(row("pool")).toHaveTextContent("The organization pool is out of credits.");
		expect(row("seat")).not.toHaveTextContent("Usage now comes from the organization pool");
		view.unmount();
		renderUsage({ details: { seat: { used: 500, total: 500 }, pool: { used: 1000, cap: 1000 } } });
		expect(row("seat")).not.toHaveTextContent("Usage now comes from the organization pool");
		expect(meter("pool")).toHaveAttribute("aria-valuenow", "100");
		expect(row("pool")).toHaveTextContent("You've reached your limit for the organization pool. Ask your admin to raise it.");
	});

	it("does not warn about a reached pool limit while seat credits are left", () => {
		renderUsage({ details: { seat: { used: 100, total: 500 }, pool: { used: 1000, cap: 1000 } } });
		expect(row("pool")).toHaveTextContent("Per-member limit set by your organization");
	});

	it("shows a Pro account's weekly usage and reset before its credits", () => {
		renderUsage({ plan: "pro", details: { included: [{ kind: "weekly", usedPercent: 40, resetsAt: "2026-12-27T14:52:31Z" }], credits: 1250.5 } });
		expect(screen.getByText("Pro plan")).toBeInTheDocument();
		expect(rowIds()).toEqual(["weekly", "credits"]);
		expect(row("weekly")).toHaveTextContent("40% used");
		expect(row("weekly")).toHaveTextContent(/Resets .*Dec/);
		expect(meter("weekly")).toHaveAttribute("aria-valuenow", "40");
		expect(row("credits")).toHaveTextContent("1,251 credits left");
		expect(row("credits")).toHaveTextContent("Used after your weekly usage runs out");
	});

	it("does not invent a reset time", () => {
		renderUsage({ plan: "pro", details: { included: [{ kind: "weekly", usedPercent: 0 }, { kind: "instant", usedPercent: 0 }, { kind: "higher_modes", usedPercent: 30 }], credits: 0 } });
		expect(rowIds()).toEqual(["weekly", "instant", "higher_modes", "credits"]);
		expect(row("weekly")).toHaveTextContent("The week starts the next time you use it");
		expect(row("higher_modes")).toHaveTextContent("Reset time not reported");
	});

	it("says a Max account's plan credits refresh monthly, and a Pro account's do not", () => {
		const view = renderUsage({ plan: "max", details: { credits: 9000 } });
		expect(row("credits")).toHaveTextContent("Plan credits refresh monthly on your billing date");
		view.unmount();
		renderUsage({ plan: "pro", details: { credits: 9000 } });
		expect(row("credits")).not.toHaveTextContent("refresh monthly");
	});

	it("explains a balance below zero", () => {
		renderUsage({ plan: "pro", details: { credits: -200 } });
		expect(row("credits")).toHaveTextContent("-200 credits left");
		expect(row("credits")).toHaveTextContent("wait until the balance is back to 0");
	});

	it("distinguishes unreadable weekly usage from none", () => {
		renderUsage({ plan: "pro", details: { includedUnavailable: true, credits: 5 } });
		expect(row("included-unavailable")).toHaveTextContent("Perplexity could not read this. Refresh to try again.");
	});

	it("falls back to the CLI's words for a balance it does not know", () => {
		renderUsage({ plan: "education_pro", text: "Free turns: 3 left · Something new: 5" });
		expect(screen.getByText("education_pro plan")).toBeInTheDocument();
		expect(screen.getByText("Free turns: 3 left")).toBeInTheDocument();
		expect(screen.getByText("Something new: 5")).toBeInTheDocument();
		expect(screen.getByText("As reported by the Perplexity CLI")).toBeInTheDocument();
		expect(screen.queryByRole("progressbar")).toBeNull();
	});

	it("says when no usage was reported, and refreshes", async () => {
		const onRefresh = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
		renderUsage({ checkedAt: new Date().toISOString() }, { onRefresh });
		expect(screen.getByText(/did not report usage for this account/)).toBeInTheDocument();
		expect(screen.getByText("Updated now")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
		expect(onRefresh).toHaveBeenCalledTimes(1);
		await userEvent.click(screen.getByRole("button", { name: "Open the usage page on Perplexity" }));
		expect(openExternal).toHaveBeenCalledWith("https://www.perplexity.ai/account/usage");
	});
});

describe("describeHarness Perplexity usage", () => {
	const reading = (agentId: AgentId, authentication: "authorized" | "unauthorized") => {
		const agent = agentReadiness(agentId, agentId, { authentication });
		agent.authentication.account = { email: "dev@example.test", plan: "pro", provider: "Perplexity", usage: "raw", usageDetails: { credits: 5 } };
		const details = describeHarness({
			agentId, readinessAgent: agent, t: appI18n.t.bind(appI18n) as TFunction, language: "en",
			installed: true, pending: false, readinessPending: false, readinessFailed: false,
			authPlansPending: false, authPlansFailed: false, authWorkflow: null,
		});
		return details;
	};

	it("is read only for a signed-in Perplexity account and keeps the identity line", () => {
		const details = reading("perplexity", "authorized");
		expect(details.perplexityUsage).toMatchObject({ details: { credits: 5 }, text: "raw", plan: "pro" });
		expect(details.accountDescription).toBe("Signed in as dev@example.test · Pro · Perplexity");
		expect(reading("perplexity", "unauthorized").perplexityUsage).toBeUndefined();
		expect(reading("goose", "authorized").perplexityUsage).toBeUndefined();
	});
});
