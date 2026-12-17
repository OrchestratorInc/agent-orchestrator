import { describe, expect, it } from "vitest";
import type { AgentAccount } from "../hooks/useAgentAccounts";
import { formatCountdown, formatResetTime, groupAccounts, headroomPercent, limitWindowPace, providerPool, tightestWindow, windowBurnPerHour, usedPercent } from "./usage-limits";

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
		]);
		expect(grouped.map((entry) => entry.provider)).toEqual(["codex", "claude", "agy"]);
		expect(grouped[0]).toEqual({ provider: "codex", accounts: [expect.objectContaining({ id: "codex-a" })], checkedAt: null });
		expect(grouped[1].accounts.map((entry) => entry.id)).toEqual(["claude-a", "claude-b"]);
		expect(grouped[1].checkedAt).toBe("2026-10-25T10:07:00Z");
		expect(grouped[2].accounts.map((entry) => entry.id)).toEqual(["device-agy"]);
		expect(grouped[2].checkedAt).toBe("2026-10-25T10:05:00Z");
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

describe("headroom", () => {
	it("is the share left and picks the window closest to its limit", () => {
		expect(headroomPercent(30)).toBe(70);
		expect(headroomPercent(130)).toBe(0);
		expect(tightestWindow([])).toBeNull();
		const windows = [{ id: "a", label: "A", usedPercent: 10 }, { id: "b", label: "B", usedPercent: 90 }];
		expect(tightestWindow(windows)?.id).toBe("b");
	});
});

describe("providerPool", () => {
	const now = new Date("2026-11-30T12:00:00Z");
	const account = (id: string, windows: NonNullable<AgentAccount["limits"]>["windows"]): AgentAccount => ({
		id, provider: "codex", device: false, kind: "subscription", default: false, signedIn: true, loggedIn: true,
		limits: { fetchedAt: now.toISOString(), windows },
	});

	it("counts each account as 100 and sums the room left on its tightest window", () => {
		const pool = providerPool([
			account("a", [{ id: "5h", label: "5h", usedPercent: 30, durationMinutes: 300, resetsAt: "2026-11-30T15:00:00Z" }, { id: "w", label: "W", usedPercent: 20, durationMinutes: 10080, resetsAt: "2026-12-04T12:00:00Z" }]),
			account("b", [{ id: "5h", label: "5h", usedPercent: 10, durationMinutes: 300, resetsAt: "2026-11-30T16:00:00Z" }]),
			account("c", []),
		], now);
		expect(pool?.left).toBe(160);
		expect(pool?.total).toBe(200);
		expect(pool?.nextReset).toEqual({ at: new Date("2026-11-30T15:00:00Z"), refill: 30 });
		expect(pool?.firstEmpty).toBeNull();
		expect(pool?.poolEmpty).toBe("afterReset");
	});

	it("names an empty account first and says when the pool runs dry at this pace", () => {
		const pool = providerPool([
			account("a", [{ id: "5h", label: "5h", usedPercent: 40, durationMinutes: 300, resetsAt: "2026-11-30T15:00:00Z" }]),
			account("b", [{ id: "5h", label: "5h", usedPercent: 100, durationMinutes: 300, resetsAt: "2026-11-30T13:00:00Z" }]),
		], now);
		expect(pool?.firstEmpty?.account.id).toBe("b");
		expect(pool?.firstEmpty?.at).toBeNull();
		expect(pool?.burnPerHour).toBeCloseTo(45);
		expect(pool?.nextReset).toEqual({ at: new Date("2026-11-30T13:00:00Z"), refill: 100 });
	});

	it("is null when no account reports a window, and burn waits for enough of the window", () => {
		expect(providerPool([account("a", [])], now)).toBeNull();
		expect(windowBurnPerHour({ id: "5h", label: "5h", usedPercent: 10, durationMinutes: 300, resetsAt: "2026-11-30T16:58:00Z" }, now.toISOString())).toBeNull();
	});
});
