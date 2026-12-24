import { describe, expect, it } from "vitest";
import type { DashboardSession } from "./api";
import { boardTabs, boardTitle, workersForYou } from "./board-tabs";

describe("board tabs", () => {
	// The groups add a stack to each tab without changing its URL, so every link,
	// push and notification that opens a tab still lands on it.
	it("keeps each tab on the URL it always had", () => {
		expect(boardTabs.map(({ name, href }) => [name, href])).toEqual([
			["(workers)", "/"],
			["(projects)", "/projects"],
		]);
	});

	it.each([
		[undefined, "Workers"],
		["(workers)", "Workers"],
		["(projects)", "Projects"],
	])("names the board after its %s tab", (tab, expected) => {
		expect(boardTitle(tab)).toBe(expected);
	});
});

describe("workersForYou", () => {
	const session = (over: Partial<DashboardSession> = {}): DashboardSession =>
		({ id: "s", projectId: "p", lastActivityAt: "2026-09-16T10:00:00Z", ...over }) as DashboardSession;

	// Only the number worth acting on. A total would never fall to zero, and a
	// badge that is always lit stops being read.
	it("counts the workers waiting on a person", () => {
		const sessions = [
			session({ id: "a", status: "needs_input" }),
			session({ id: "b", status: "stuck" }),
			session({ id: "c", status: "working" }),
		];
		expect(workersForYou(sessions)).toBe(2);
	});

	it("adds workers with an unread reply, counting one that is both once", () => {
		const sessions = [
			session({ id: "a", status: "needs_input", unread: true }),
			session({ id: "b", status: "idle", unread: true }),
			session({ id: "c", status: "idle", unread: false }),
		];
		expect(workersForYou(sessions)).toBe(2);
	});

	it("counts nothing when nothing is waiting", () => {
		expect(workersForYou([session({ status: "working" })])).toBe(0);
		expect(workersForYou([])).toBe(0);
	});

	it("ignores ended workers", () => {
		expect(workersForYou([session({ status: "needs_input", isTerminated: true })])).toBe(0);
		expect(workersForYou([session({ status: "terminated" })])).toBe(0);
		expect(workersForYou([session({ status: "idle", unread: true, isTerminated: true })])).toBe(0);
	});
});
