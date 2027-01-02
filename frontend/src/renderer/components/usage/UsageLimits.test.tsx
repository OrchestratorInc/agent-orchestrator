import { render, screen, within } from "@testing-library/react";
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

	it("keeps cached limits with their own age and suppresses projections during checks and failures", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const account: AgentAccount = {
			id: "work", provider: "codex", email: "work@example.com", kind: "subscription", default: true,
			device: false, signedIn: false, loggedIn: false, refreshing: true,
		};
		const limits = {
			fetchedAt: "2026-11-30T11:55:00Z",
			windows: [{ id: "session", label: "Session", usedPercent: 50, durationMinutes: 300, resetsAt: "2026-11-30T14:55:00Z" }],
		};
		const view = (overrides: Partial<AgentAccount>) => (
			<TooltipProvider><UsageLimits now={now} accounts={[
				{ ...account, ...overrides },
				{ ...account, id: "home", email: "home@example.com", default: false, refreshing: false, signedIn: true, loggedIn: true, limits: { ...limits, fetchedAt: "2026-11-30T10:55:00Z" } },
			]} /></TooltipProvider>
		);
		const { rerender } = render(view({}));
		const work = within(screen.getByRole("group", { name: "work@example.com" }));
		expect(work.getByRole("status")).toHaveTextContent("Checking usage limits");
		expect(work.queryByText(/Signed out|No limit windows/)).not.toBeInTheDocument();
		expect(screen.getByRole("group", { name: "home@example.com" })).toHaveTextContent(/Checked 1 hour ago · May be out of date/);
		rerender(view({ limits, signedIn: true, loggedIn: true }));
		expect(work.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
		expect(screen.queryByText(/At this pace/)).not.toBeInTheDocument();
		rerender(view({ limits, signedIn: true, loggedIn: true, refreshing: false, problemKind: "slow" }));
		expect(work.getByText("Showing numbers from 5 minutes ago")).toBeInTheDocument();
		expect(work.queryByText(/At this pace/)).not.toBeInTheDocument();
		rerender(view({ limits, signedIn: true, loggedIn: true, refreshing: false }));
		expect(work.getByText(/At this pace/)).toBeInTheDocument();
		expect(work.queryByRole("status")).not.toBeInTheDocument();
	});

	it("distinguishes almost exhausted, reset, and newly observed zero use", () => {
		const view = (time: string, usedPercent: number, resetsAt?: string | null) => (
			<UsageLimits now={new Date(time)} accounts={[{
				id: "a", provider: "codex", kind: "subscription", device: false, default: true, signedIn: true, loggedIn: true,
				limits: { fetchedAt: usedPercent === 0 ? time : "2026-11-30T11:59:00Z", windows: [{ id: "weekly", label: "Weekly", usedPercent, resetsAt }] },
			}]} />
		);
		const reset = "2026-11-30T12:00:00Z";
		const { rerender } = render(view("2026-11-30T11:59:00Z", 99.9, reset));
		expect(screen.getByRole("progressbar").firstElementChild).toHaveClass("bg-error");
		expect(screen.getByRole("progressbar", { name: "Weekly: 99.9% used" })).toHaveAccessibleDescription(/^0.1% remaining Resets in 1m/);
		rerender(view(reset, 99.9, reset));
		const track = screen.getByText("Reset since this reading").previousElementSibling;
		expect(track).toHaveClass("bg-muted");
		expect(track).toHaveAttribute("aria-hidden", "true");
		expect(track).toBeEmptyDOMElement();
		expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
		for (const used of [0, 64]) {
			rerender(view(reset, used, "invalid"));
			expect(screen.getByText("Usage unavailable")).toBeInTheDocument();
			expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
			expect(screen.queryByText(/remaining|%/)).not.toBeInTheDocument();
		}
		rerender(view(reset, 0, null));
		expect(screen.getByRole("progressbar", { name: "Weekly: 0% used" })).toHaveAccessibleDescription(/^100% remaining Reset time unknown/);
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
