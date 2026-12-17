import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AgentAccount } from "../../hooks/useAgentAccounts";
import { TooltipProvider } from "../ui/tooltip";
import { UsageLimits } from "./UsageLimits";

describe("UsageLimits", () => {
	it("renders AGY quota windows alongside Codex and Claude Code", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [
			{
				id: "device-agy",
				provider: "agy",
				device: true,
				email: "agy-user@example.com",
				plan: "Google AI Ultra",
				kind: "subscription",
				default: false,
				signedIn: true,
				loggedIn: true,
				limits: {
					fetchedAt: "2026-11-30T11:59:00Z",
					windows: [
						{ id: "gemini-5h", label: "Gemini · Session (5h)", usedPercent: 12, durationMinutes: 300, resetsAt: "2026-11-30T15:15:00Z" },
						{ id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 3, durationMinutes: 10080, resetsAt: "2026-12-07T10:44:31Z" },
						{ id: "3p-5h", label: "Claude and GPT · Session (5h)", usedPercent: 0, durationMinutes: 300 },
					],
				},
			},
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		expect(screen.getByRole("heading", { name: "AGY" })).toBeInTheDocument();
		expect(screen.getByText("agy-user@example.com")).toBeInTheDocument();
		expect(screen.getByText("This computer's login · Google AI Ultra plan")).toBeInTheDocument();
		expect(screen.getByText("Gemini · Session (5h)")).toBeInTheDocument();
		expect(screen.getByText("Gemini · Weekly")).toBeInTheDocument();
		expect(screen.getByText("Claude and GPT · Session (5h)")).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: "Gemini · Session (5h): 88% left" })).toHaveAttribute("aria-valuenow", "88");
	});

	it("explains non-subscription API-key logins without marking them signed out", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [
			{
				id: "device-agy",
				provider: "agy",
				device: true,
				kind: "subscription",
				default: false,
				signedIn: false,
				loggedIn: true,
			},
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		expect(screen.getByText("Logged in without a subscription")).toBeInTheDocument();
		expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
	});

	it("pools a provider's accounts per window, with who runs out first and the next reset", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const claude = (id: string, email: string, windows: AgentAccount["limits"] extends infer L ? L extends { windows: infer W } ? W : never : never): AgentAccount => ({
			id, provider: "claude", device: false, email, kind: "subscription", default: id === "a", signedIn: true, loggedIn: true,
			limits: { fetchedAt: "2026-11-30T12:00:00Z", windows },
		});
		const accounts: AgentAccount[] = [
			// Two hours into a five-hour window at 60%: 30%/h, so it runs out in 1h 20m.
			claude("a", "a@example.com", [
				{ id: "5h", label: "5-hour", usedPercent: 60, durationMinutes: 300, resetsAt: "2026-11-30T15:00:00Z" },
				{ id: "weekly", label: "Weekly", usedPercent: 20, durationMinutes: 10080, resetsAt: "2026-12-04T12:00:00Z" },
			]),
			claude("b", "b@example.com", [
				{ id: "5h", label: "5-hour", usedPercent: 100, durationMinutes: 300, resetsAt: "2026-11-30T13:00:00Z" },
			]),
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		const poolRow = document.querySelector("[data-usage-pool-row]");
		expect(poolRow).toHaveTextContent("All accounts");
		expect(poolRow).toHaveTextContent("40%of 200%");
		expect(poolRow).toHaveTextContent("80%of 100%");
		expect(document.querySelector('[data-usage-pool-stat="firstEmpty"]')).toHaveTextContent("b@example.com · 5-hour is empty");
		expect(document.querySelector('[data-usage-pool-stat="nextReset"]')).toHaveTextContent("5-hour: +100% in 1h 0m");
		// a burns 30/h on the 5-hour window, but b's reset at 13:00 comes first.
		expect(document.querySelector('[data-usage-pool-stat="poolEmpty"]')).toHaveTextContent("5-hour not before reset · Weekly not before reset");
		expect(document.querySelector('[data-usage-pool-stat="burn"]')).toHaveTextContent("5-hour 30%/h · Weekly 0.3%/h");
		expect(screen.getByRole("columnheader", { name: "Account" })).toBeInTheDocument();
		expect(screen.getByRole("columnheader", { name: "Weekly" })).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: "5-hour: 40% left" })).toHaveAttribute("aria-valuenow", "40");
		expect(screen.getByText("At this pace it runs out in 1h 20m")).toBeInTheDocument();
	});

	it("says burn and pool empty are not reported until the pace cut-off", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const fresh = (id: string): AgentAccount => ({
			id, provider: "codex", device: false, email: `${id}@example.com`, kind: "subscription", default: id === "a", signedIn: true, loggedIn: true,
			limits: { fetchedAt: "2026-11-30T12:00:00Z", windows: [{ id: "5h", label: "5-hour", usedPercent: 5, durationMinutes: 300, resetsAt: "2026-11-30T16:58:00Z" }] },
		});
		render(<TooltipProvider><UsageLimits accounts={[fresh("a"), fresh("b")]} now={now} /></TooltipProvider>);
		expect(document.querySelector('[data-usage-pool-stat="poolEmpty"]')).toHaveTextContent("Not reported yet");
		expect(document.querySelector('[data-usage-pool-stat="burn"]')).toHaveTextContent("Not reported yet");
	});

	it("shows no pool for a single account", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [{
			id: "solo", provider: "codex", device: false, email: "solo@example.com", kind: "subscription", default: true, signedIn: true, loggedIn: true,
			limits: { fetchedAt: "2026-11-30T12:00:00Z", windows: [{ id: "5h", label: "5-hour", usedPercent: 10, durationMinutes: 300, resetsAt: "2026-11-30T15:00:00Z" }] },
		}];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		expect(document.querySelector("[data-usage-pool]")).toBeNull();
		expect(document.querySelector("[data-usage-pool-row]")).toBeNull();
		expect(screen.getByRole("progressbar", { name: "5-hour: 90% left" })).toBeInTheDocument();
	});

	it("shows the empty state without accounts", () => {
		render(<TooltipProvider><UsageLimits accounts={[]} now={new Date()} /></TooltipProvider>);
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();
	});
});
