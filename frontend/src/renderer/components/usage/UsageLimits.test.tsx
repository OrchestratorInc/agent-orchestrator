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
		expect(screen.getByRole("progressbar", { name: "agy-user@example.com · Gemini · Session (5h): 88% left" })).toHaveAttribute("aria-valuenow", "88");
	});

	it("renders OpenCode's own login after the providers with saved accounts", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [
			{
				id: "device-opencode",
				provider: "opencode",
				device: true,
				email: "",
				plan: "OpenCode Go",
				kind: "subscription",
				default: false,
				signedIn: true,
				loggedIn: true,
				limits: {
					fetchedAt: "2026-11-30T11:58:00Z",
					windows: [
						{ id: "rolling", label: "Session (5h)", usedPercent: 13, durationMinutes: 300, resetsAt: "2026-11-30T15:00:00Z" },
						{ id: "weekly", label: "Weekly", usedPercent: 70, durationMinutes: 10080, resetsAt: "2026-12-02T00:00:00Z" },
						{ id: "monthly", label: "Monthly", usedPercent: 84, resetsAt: "2026-12-21T00:00:00Z" },
					],
				},
			},
			{
				id: "acct-codex",
				provider: "codex",
				device: false,
				email: "codex-user@example.com",
				kind: "subscription",
				default: true,
				signedIn: true,
				loggedIn: true,
			},
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		expect(screen.getByRole("heading", { name: "OpenCode" })).toBeInTheDocument();
		expect(screen.getByText("OpenCode CLI login")).toBeInTheDocument();
		expect(screen.getByText("This computer's login · OpenCode Go plan")).toBeInTheDocument();
		expect(screen.getByText("Session (5h)")).toBeInTheDocument();
		expect(screen.getByText("Weekly")).toBeInTheDocument();
		expect(screen.getByText("Monthly")).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: "OpenCode CLI login · Session (5h): 87% left" })).toHaveAttribute("aria-valuenow", "87");
		expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Codex", "OpenCode"]);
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

	it("lists limits as rows and accounts as columns, with an All accounts column first", () => {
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
				{ id: "model:Fable", label: "Weekly · Fable", usedPercent: 35, durationMinutes: 10080, resetsAt: "2026-12-04T12:00:00Z" },
			]),
			claude("b", "b@example.com", [
				{ id: "5h", label: "5-hour", usedPercent: 100, durationMinutes: 300, resetsAt: "2026-11-30T13:00:00Z" },
			]),
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
		expect(headers.slice(0, 2)).toEqual(["Limit", "All accounts"]);
		expect(headers[2]).toContain("a@example.com");
		expect(headers[3]).toContain("b@example.com");
		expect([...document.querySelectorAll("[data-usage-limit]")].map((row) => row.getAttribute("data-usage-limit"))).toEqual(["5-hour", "Weekly", "Weekly · Fable"]);
		expect(document.querySelector('[data-usage-pool="5-hour"]')).toHaveTextContent("40%of 200%");
		expect(document.querySelector('[data-usage-pool="Weekly · Fable"]')).toHaveTextContent("65%of 100%");
		expect(screen.getByRole("progressbar", { name: "a@example.com · 5-hour: 40% left" })).toHaveAttribute("aria-valuenow", "40");
		expect(screen.getByRole("progressbar", { name: "a@example.com · Weekly · Fable: 65% left" })).toHaveAttribute("aria-valuenow", "65");
		expect(screen.getByRole("progressbar", { name: "b@example.com · 5-hour: 0% left" })).toHaveAttribute("aria-valuenow", "0");
		expect(screen.getByText("At this pace it runs out in 1h 20m")).toBeInTheDocument();
	});

	it("shows no pool for a single account", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [{
			id: "solo", provider: "codex", device: false, email: "solo@example.com", kind: "subscription", default: true, signedIn: true, loggedIn: true,
			limits: { fetchedAt: "2026-11-30T12:00:00Z", windows: [{ id: "5h", label: "5-hour", usedPercent: 10, durationMinutes: 300, resetsAt: "2026-11-30T15:00:00Z" }] },
		}];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		expect(document.querySelector("[data-usage-pool]")).toBeNull();
		expect(screen.queryByRole("columnheader", { name: "All accounts" })).toBeNull();
		expect(screen.getByRole("progressbar", { name: "solo@example.com · 5-hour: 90% left" })).toBeInTheDocument();
	});

	it("shows the empty state without accounts", () => {
		render(<TooltipProvider><UsageLimits accounts={[]} now={new Date()} /></TooltipProvider>);
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();
	});
});
