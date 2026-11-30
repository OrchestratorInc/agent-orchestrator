import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { UsageLimitLogin, UsageLimitSpan, UsageLimitWindows } from "../../lib/usage-limits";
import { TooltipProvider } from "../ui/tooltip";
import { UsageWindows } from "./UsageWindows";

it("keeps weekly cards mounted when same-email logins reorder or disappear", () => {
	const now = new Date("2026-11-25T12:00:00Z");
	const weeklyWindow: UsageLimitSpan = {
		windowId: "seven_day",
		label: "Weekly",
		durationMinutes: 10080,
		resetsAt: "2026-11-26T12:00:00Z",
		firstReadAt: "2026-11-25T10:00:00Z",
		lastReadAt: "2026-11-25T11:30:00Z",
		peakUsedPercent: 25,
		readings: 1,
		state: "open",
	};
	const team: UsageLimitLogin = {
		loginId: "team-history",
		accountId: "device-claude",
		provider: "claude",
		email: "same@example.com",
		plan: "team",
		windows: [weeklyWindow],
	};
	const personal: UsageLimitLogin = {
		...team,
		loginId: "personal-history",
		plan: "max",
		windows: [{ ...weeklyWindow, peakUsedPercent: 90 }],
	};
	const history: UsageLimitWindows = { since: "2026-11-18T12:00:00Z", until: now.toISOString(), logins: [personal, team] };
	const { rerender } = render(<UsageWindows history={history} now={now} />);
	const teamChart = screen.getByRole("img", { name: "Weekly: 25%" });
	const personalChart = screen.getByRole("img", { name: "Weekly: 90%" });

	rerender(<UsageWindows history={{ ...history, logins: [team, personal] }} now={now} />);
	expect(screen.getByRole("img", { name: "Weekly: 25%" })).toBe(teamChart);
	expect(screen.getByRole("img", { name: "Weekly: 90%" })).toBe(personalChart);

	rerender(<UsageWindows history={{ ...history, logins: [{ ...team, accountId: "saved-team" }] }} now={now} />);
	expect(screen.getByRole("img", { name: "Weekly: 25%" })).toBe(teamChart);
	expect(screen.queryByRole("img", { name: "Weekly: 90%" })).toBeNull();
});

it("tells apart logins that share an email and plan", () => {
	const now = new Date("2026-11-25T12:00:00Z");
	const weekly = (peakUsedPercent: number): UsageLimitSpan => ({
		windowId: "seven_day",
		label: "Weekly",
		durationMinutes: 10080,
		resetsAt: "2026-11-26T12:00:00Z",
		firstReadAt: "2026-11-25T10:00:00Z",
		lastReadAt: "2026-11-25T11:30:00Z",
		peakUsedPercent,
		readings: 1,
		state: "open",
	});
	const login = (over: Partial<UsageLimitLogin>): UsageLimitLogin => ({
		accountId: "acct",
		provider: "claude",
		email: "same@example.com",
		plan: "team",
		windows: [weekly(10)],
		...over,
	});
	const history: UsageLimitWindows = {
		since: "2026-11-18T12:00:00Z",
		until: now.toISOString(),
		logins: [
			login({ loginId: "acme", accountId: "acct-acme", organizationName: "Acme", windows: [weekly(20)] }),
			login({ loginId: "globex", accountId: "acct-globex", organizationName: "Globex", windows: [weekly(30)] }),
			login({ loginId: "unnamed", accountId: "device-claude", windows: [weekly(40)] }),
			login({ loginId: "older", accountId: "acct-older", organizationUnknown: true, plan: "max", windows: [weekly(50)] }),
			login({ loginId: "solo", accountId: "acct-solo", email: "solo@example.com", organizationName: "Solo Org", windows: [weekly(60)] }),
		],
	};
	render(<UsageWindows history={history} now={now} />);

	expect(screen.getByText("Acme")).toBeTruthy();
	expect(screen.getByText("Globex")).toBeTruthy();
	expect(screen.getByText("Account device-c")).toBeTruthy();
	expect(screen.getByText("Organization not recorded")).toBeTruthy();
	// A login whose name is already its own needs no second line.
	expect(screen.queryByText("Solo Org")).toBeNull();
});

it("renders AGY session and weekly windows", () => {
	const now = new Date("2026-11-30T12:00:00Z");
	const history: UsageLimitWindows = {
		since: "2026-11-23T12:00:00Z",
		until: now.toISOString(),
		logins: [{
			loginId: "agy-device",
			accountId: "device-agy",
			provider: "agy",
			windows: [
				{
					windowId: "gemini-5h",
					label: "Gemini · Session (5h)",
					durationMinutes: 300,
					startsAt: "2026-11-30T10:00:00Z",
					resetsAt: "2026-11-30T15:00:00Z",
					firstReadAt: "2026-11-30T10:30:00Z",
					lastReadAt: "2026-11-30T11:55:00Z",
					peakUsedPercent: 18,
					readings: 3,
					state: "open",
				},
				{
					windowId: "gemini-weekly",
					label: "Gemini · Weekly",
					durationMinutes: 10080,
					startsAt: "2026-11-24T12:00:00Z",
					resetsAt: "2026-12-01T12:00:00Z",
					firstReadAt: "2026-11-25T12:00:00Z",
					lastReadAt: "2026-11-30T11:55:00Z",
					peakUsedPercent: 32,
					readings: 10,
					state: "open",
				},
			],
		}],
	};
	render(<TooltipProvider><UsageWindows history={history} now={now} /></TooltipProvider>);
	expect(screen.getAllByText("AGY").length).toBeGreaterThanOrEqual(1);
	expect(screen.getByRole("img", { name: "Gemini · Weekly: 32%" })).toBeTruthy();
});
