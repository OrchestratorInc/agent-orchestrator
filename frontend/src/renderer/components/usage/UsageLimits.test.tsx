import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AgentAccount } from "../../hooks/useAgentAccounts";
import { TooltipProvider } from "../ui/tooltip";
import { UsageLimits } from "./UsageLimits";

describe("UsageLimits", () => {
	it("shows a measured Codex zero without a duration or reset", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		render(<UsageLimits now={now} accounts={[{
			id: "work", provider: "codex", kind: "subscription", device: false, default: true, signedIn: true, loggedIn: true,
			limits: { fetchedAt: now.toISOString(), windows: [{ id: "codex:Limit", label: "Limit", usedPercent: 0 }] },
		}]} />);
		expect(screen.getByRole("progressbar", { name: "Limit: 0% used" })).toHaveAttribute("aria-valuenow", "0");
		expect(screen.getByText("Reset time unknown")).toBeInTheDocument();
	});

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
		expect(screen.getByRole("progressbar", { name: "Gemini · Session (5h): 12% used" })).toHaveAttribute("aria-valuenow", "12");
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
		expect(screen.getByRole("progressbar", { name: "Session (5h): 13% used" })).toHaveAttribute("aria-valuenow", "13");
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
});
