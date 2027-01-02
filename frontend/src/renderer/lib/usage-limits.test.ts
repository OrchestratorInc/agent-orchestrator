import { describe, expect, it } from "vitest";
import type { AgentAccount } from "../hooks/useAgentAccounts";
import { formatCountdown, formatLimitWindow, formatResetTime, groupAccounts, limitWindowPace, usedPercent } from "./usage-limits";

function account(overrides: Partial<AgentAccount>): AgentAccount {
	return { id: "a", provider: "codex", kind: "subscription", default: false, device: false, signedIn: true, loggedIn: true, ...overrides };
}

describe("groupAccounts", () => {
	it("lists every account under its provider, default first", () => {
		const grouped = groupAccounts([
			account({ id: "claude-b", provider: "claude", limits: { fetchedAt: "2026-10-25T10:07:00Z", windows: [] } }),
			account({ id: "claude-a", provider: "claude", default: true, limits: { fetchedAt: "2026-10-25T10:00:00Z", windows: [{ id: "five_hour", label: "Session (5h)", usedPercent: 20, resetsAt: "2026-10-25T13:00:00Z" }] } }),
			account({ id: "codex-a", default: true, signedIn: false }),
			account({ id: "device-agy", provider: "agy", device: true, limits: { fetchedAt: "2026-10-25T10:05:00Z", windows: [{ id: "gemini-5h", label: "Gemini · Session (5h)", usedPercent: 12, durationMinutes: 300, resetsAt: "2026-10-25T13:30:00Z" }] } }),
			account({ id: "device-opencode", provider: "opencode", device: true, limits: { fetchedAt: "2026-10-25T10:06:00Z", windows: [{ id: "rolling", label: "Session (5h)", usedPercent: 34, resetsAt: "2026-10-25T13:20:00Z" }] } }),
		]);
		expect(grouped.map((entry) => entry.provider)).toEqual(["codex", "claude", "agy", "opencode"]);
		expect(grouped[0]).toEqual({ provider: "codex", accounts: [expect.objectContaining({ id: "codex-a" })] });
		expect(grouped[1].accounts.map((entry) => entry.id)).toEqual(["claude-a", "claude-b"]);
		expect(grouped[2].accounts.map((entry) => entry.id)).toEqual(["device-agy"]);
		expect(grouped[3].accounts.map((entry) => entry.id)).toEqual(["device-opencode"]);
	});

	it("skips providers without accounts", () => {
		expect(groupAccounts([])).toEqual([]);
	});

	it("leaves out API key accounts, which have no limits", () => {
		const grouped = groupAccounts([
			account({ id: "claude-a", provider: "claude", default: true }),
			account({ id: "claude-key", provider: "claude", kind: "api_key", signedIn: false }),
		]);
		expect(grouped.map((entry) => entry.accounts.map((a) => a.id))).toEqual([["claude-a"]]);
	});

	it("lists the CLI's login once when a saved account is signed in as the same login", () => {
		const grouped = groupAccounts([
			account({ id: "device-claude", provider: "claude", device: true, email: "a@example.com", sameLoginAs: "claude-a" }),
			account({ id: "claude-a", provider: "claude", default: true, email: "a@example.com" }),
			account({ id: "claude-b", provider: "claude", email: "b@example.com" }),
		]);
		expect(grouped[0].accounts.map((entry) => entry.id)).toEqual(["claude-a", "claude-b"]);
	});

	it("keeps the CLI's login and its saved twin while the CLI's login is the default", () => {
		const grouped = groupAccounts([
			account({ id: "device-claude", provider: "claude", device: true, default: true, email: "a@example.com", sameLoginAs: "claude-a" }),
			account({ id: "claude-a", provider: "claude", email: "a@example.com" }),
		]);
		expect(grouped[0].accounts.map((entry) => entry.id)).toEqual(["device-claude", "claude-a"]);
	});
});

describe("usedPercent", () => {
	it("is how much of the window is consumed, clamped to 0-100", () => {
		expect(usedPercent(18)).toBe(18);
		expect(usedPercent(130)).toBe(100);
		expect(usedPercent(-5)).toBe(0);
	});
});

describe("formatLimitWindow", () => {
	it("accepts an omitted or nullable reset and rejects malformed timestamps even when Date.parse normalizes them", () => {
		const now = new Date("2026-12-01T00:00:00Z");
		const display = (resetsAt?: string | null) => formatLimitWindow({ usedPercent: 0, resetsAt }, now, "en");
		expect(display()).toMatchObject({ used: 0, resetAt: null });
		expect(display(null)).toEqual(display());
		for (const value of ["", "0", "2027-02-30T00:00:00Z", "2027-02-03", "2026-12-02T24:00:00Z", "2026-12-02T00:00:00"]) {
			expect(display(value)).toEqual({ used: null, status: "usage.limits.unknownUsage" });
		}
		expect(display("2026-12-02T05:30:00.123456+05:30")).toMatchObject({ used: 0, resetAt: Date.parse("2026-12-02T00:00:00.123Z") });
	});

	it("keeps used and remaining complementary without rounding a partial reading to either endpoint", () => {
		const now = new Date("2026-12-01T00:00:00Z");
		const display = (usedPercent: number) => formatLimitWindow({ usedPercent }, now, "en");
		expect(display(0.01)).toMatchObject({ usedLabel: "<0.1%", remainingLabel: ">99.9%" });
		expect(display(99.99)).toMatchObject({ usedLabel: ">99.9%", remainingLabel: "<0.1%" });
		expect(display(72.25)).toMatchObject({ usedLabel: "72.3%", remainingLabel: "27.7%" });
		expect(display(100)).toMatchObject({ usedLabel: "100%", remainingLabel: "0%" });
		expect(formatLimitWindow({ usedPercent: 99.9 }, now, "de")).toMatchObject({ usedLabel: "99,9\u00a0%", remainingLabel: "0,1\u00a0%" });
	});
});

describe("formatCountdown", () => {
	const now = new Date("2026-10-25T10:00:00Z");
	it("uses the two largest units", () => {
		expect(formatCountdown("2026-10-25T13:45:00Z", now)).toBe("3h 45m");
		expect(formatCountdown("2026-10-31T10:00:00Z", now)).toBe("6d 0h");
		expect(formatCountdown("2026-10-25T10:11:30Z", now)).toBe("12m");
	});
	it("returns nothing for a passed or missing reset", () => {
		expect(formatCountdown("2026-10-25T09:00:00Z", now)).toBeNull();
		expect(formatCountdown(null, now)).toBeNull();
	});
});

describe("limitWindowPace", () => {
	const window = { id: "five_hour", label: "Session (5h)", durationMinutes: 300, resetsAt: "2026-10-30T12:00:00Z", usedPercent: 30 };

	it("projects a live reading from when its window opened", () => {
		const pace = limitWindowPace(window, "2026-10-30T09:00:00Z");
		expect(pace?.atReset).toBeCloseTo(75);
		expect(pace?.runsOutAt).toBeNull();
		const runsOut = limitWindowPace({ ...window, usedPercent: 50 }, "2026-10-30T09:00:00Z")?.runsOutAt?.getTime() ?? 0;
		expect(Math.abs(runsOut - Date.parse("2026-10-30T11:00:00Z"))).toBeLessThan(1000);
	});

	it("says nothing without a length, a reset, any use, at the limit, or before half an hour", () => {
		expect(limitWindowPace({ ...window, durationMinutes: undefined }, "2026-10-30T09:00:00Z")).toBeNull();
		expect(limitWindowPace({ ...window, resetsAt: null }, "2026-10-30T09:00:00Z")).toBeNull();
		expect(limitWindowPace({ ...window, usedPercent: 0 }, "2026-10-30T09:00:00Z")).toBeNull();
		expect(limitWindowPace({ ...window, usedPercent: 100 }, "2026-10-30T09:00:00Z")).toBeNull();
		expect(limitWindowPace(window, "2026-10-30T07:20:00Z")).toBeNull();
	});
});

describe("formatResetTime", () => {
	const now = new Date("2026-11-30T12:00:00Z");
	it("names the clock time within a day, the weekday within a week, else the date", () => {
		const soon = "2026-11-30T15:10:00Z";
		const later = "2026-12-03T09:00:00Z";
		const far = "2026-12-20T09:00:00Z";
		expect(formatResetTime(soon, now, "en-US")).toBe(new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(new Date(soon)));
		expect(formatResetTime(later, now, "en-US")).toBe(new Intl.DateTimeFormat("en-US", { weekday: "short" }).format(new Date(later)));
		expect(formatResetTime(far, now, "en-US")).toBe(new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(new Date(far)));
	});
	it("has nothing to say once the reset has passed or when none is known", () => {
		expect(formatResetTime("2026-11-30T11:00:00Z", now, "en-US")).toBeNull();
		expect(formatResetTime(undefined, now, "en-US")).toBeNull();
		expect(formatResetTime("not a time", now, "en-US")).toBeNull();
	});
});
