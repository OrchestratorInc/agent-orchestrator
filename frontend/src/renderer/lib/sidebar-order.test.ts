// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { blockerFrames, buildSidebarSessionOrder, coverGroupOrder, decisionsFirst, dropZoneAt, EMPTY_GROUP_ORDER, FLAT_SESSION_ORDER_KEY, folderDropZones, orderGroupSessions, pinnedFirst, placeInGroupOrder, pruneGroupOrder, readyFirst, readyFirstTree, sessionDropZones, slotAmong, splitGroupOrder, stepSessionNav } from "./sidebar-order";
import { asksForDecision, getSessionRowIndicator } from "./session-presentation";
import { sessionUiKey } from "./hosts";

function row(id: string, pinnedAt?: string, kind: WorkspaceSession["kind"] = "worker"): WorkspaceSession {
	return {
		id, workspaceId: "p", workspaceName: "P", title: id, provider: "codex", kind, branch: "", status: "working",
		updatedAt: "2026-06-30T00:00:00Z", prs: [], ...(pinnedAt ? { isPinned: true, pinnedAt } : {}),
	};
}

describe("orderGroupSessions", () => {
	const sessions = [row("a"), row("old-pin", "2026-06-30T01:00:00Z"), row("b"), row("new-pin", "2026-06-30T02:00:00Z")];

	it("puts pins first, newest pin on top, and keeps the rest in incoming order", () => {
		expect(orderGroupSessions(sessions, EMPTY_GROUP_ORDER).map((s) => s.id)).toEqual(["new-pin", "old-pin", "a", "b"]);
	});

	it("applies a drag order within each part but never across the pin boundary", () => {
		const order = ["b", "old-pin", "a", "new-pin"];
		expect(orderGroupSessions(sessions, splitGroupOrder(order, sessions)).map((s) => s.id)).toEqual(["old-pin", "new-pin", "b", "a"]);
	});

	it("puts a row pinned after a drag above the pins the drag ordered", () => {
		// Dragged while "b" was unpinned: its slot belongs to the unpinned part.
		const saved = splitGroupOrder(["old-pin", "new-pin", "b", "a"], sessions);
		const pinnedLater = sessions.map((s) => (s.id === "b" ? row("b", "2026-06-30T03:00:00Z") : s));
		expect(orderGroupSessions(pinnedLater, saved).map((s) => s.id)).toEqual(["b", "old-pin", "new-pin", "a"]);
	});

	it("forgets a slot in the part a session left, so a repin sorts by pin time", () => {
		const saved = splitGroupOrder(["old-pin", "new-pin", "b", "a"], sessions);
		// "new-pin" is unpinned: it leaves the saved pinned part; the rest keep theirs.
		const unpinned = sessions.map((s) => (s.id === "new-pin" ? row("new-pin") : s));
		const pruned = pruneGroupOrder(saved, unpinned);
		expect(pruned).toEqual({ pinned: ["old-pin"], rest: ["b", "a"] });
		expect(pruneGroupOrder(pruned, unpinned)).toBe(pruned);
		// Pinned again, newest: it leads instead of returning to its old slot.
		const repinned = sessions.map((s) => (s.id === "new-pin" ? row("new-pin", "2026-06-30T04:00:00Z") : s));
		expect(orderGroupSessions(repinned, pruneGroupOrder(pruned, repinned)).map((s) => s.id)).toEqual(["new-pin", "old-pin", "b", "a"]);
	});

	it("never treats a pinned orchestrator as a pinned row", () => {
		const orchestrator = row("orc", "2026-06-30T03:00:00Z", "orchestrator");
		expect(orderGroupSessions([orchestrator, ...sessions], EMPTY_GROUP_ORDER).map((s) => s.id)).toEqual(["new-pin", "old-pin", "orc", "a", "b"]);
	});

	it("sorts only the unpinned part with arrangeRest", () => {
		expect(orderGroupSessions(sessions, EMPTY_GROUP_ORDER, (rest) => [...rest].reverse()).map((s) => s.id)).toEqual(["new-pin", "old-pin", "b", "a"]);
	});
});

describe("buildSidebarSessionOrder with pins", () => {
	it("walks each group's pins at the top of that group, not in a global pinned block first", () => {
		const project = (id: string, sessions: WorkspaceSession[]): WorkspaceSummary => ({ id, name: id, path: `/${id}`, sessions });
		const order = buildSidebarSessionOrder({
			workspaces: [
				project("alpha", [row("alpha-1"), row("alpha-pin", "2026-06-30T01:00:00Z")]),
				project("bravo", [row("bravo-1"), row("bravo-pin", "2026-06-30T05:00:00Z")]),
			],
			projectOrder: ["alpha", "bravo"],
		});
		expect(order.map((entry) => entry.sessionId)).toEqual(["alpha-pin", "alpha-1", "bravo-pin", "bravo-1"]);
	});

	it("walks the flat list's published order and skips rows it does not list", () => {
		const project = (id: string, sessions: WorkspaceSession[]): WorkspaceSummary => ({ id, name: id, path: `/${id}`, sessions });
		const order = buildSidebarSessionOrder({
			workspaces: [project("alpha", [row("alpha-1"), row("alpha-2")]), project("bravo", [row("bravo-1")])],
			projectOrder: ["alpha", "bravo"],
			// "alpha-2" is not on the list yet.
			sessionOrders: { [FLAT_SESSION_ORDER_KEY]: ["bravo-1", "alpha-1"] },
		});
		expect(order.map((entry) => [entry.sessionId, entry.projectId])).toEqual([["bravo-1", "bravo"], ["alpha-1", "alpha"]]);
	});
	it("walks a tree in the order its rows show, a pinned child after the session that started it", () => {
		const sessions = [row("parent"), { ...row("child-pin", "2026-06-30T01:00:00Z"), parentSessionId: "parent" }];
		const input = {
			workspaces: [{ id: "alpha", name: "alpha", path: "/alpha", sessions }],
			sessionOrders: { [sessionUiKey("alpha")]: ["parent", "child-pin"] },
		};
		expect(buildSidebarSessionOrder({ ...input, tree: true }).map((entry) => entry.sessionId)).toEqual(["parent", "child-pin"]);
		expect(buildSidebarSessionOrder(input).map((entry) => entry.sessionId)).toEqual(["child-pin", "parent"]);
		// Before the group has published its rows, pins lead.
		expect(buildSidebarSessionOrder({ ...input, sessionOrders: {}, tree: true }).map((entry) => entry.sessionId)).toEqual(["child-pin", "parent"]);
	});
});

describe("stepSessionNav from a row the list leaves out", () => {
	// The tree shows archived parent "p" between "a" and "c"; navigation lists live sessions only.
	const list = ["a", "c", "x"].map((sessionId) => ({ sessionId }));
	const shown = ["a", "p", "c"];
	it("steps to the nearest live row below or above it", () => {
		expect(stepSessionNav(list, { sessionId: "p" }, 1, undefined, shown)?.sessionId).toBe("c");
		expect(stepSessionNav(list, { sessionId: "p" }, -1, undefined, shown)?.sessionId).toBe("a");
	});
	it("goes past its group when nothing is listed on that side", () => {
		expect(stepSessionNav(list, { sessionId: "p" }, 1, undefined, ["a", "p"])?.sessionId).toBe("c");
		expect(stepSessionNav(list, { sessionId: "p" }, -1, undefined, ["p", "x"])?.sessionId).toBe("c");
	});
});

describe("pinnedFirst", () => {
	it("moves pinned items to the front and keeps each group's order", () => {
		expect(pinnedFirst(["a", "b", "c", "d"], (id) => id, ["d", "b"])).toEqual(["b", "d", "a", "c"]);
	});

	it("ignores pins for items that are not listed", () => {
		expect(pinnedFirst(["a", "b"], (id) => id, ["gone"])).toEqual(["a", "b"]);
	});
});

it("places a row beside one whose pin is still saving, and keeps that one's old slot for a refused save", () => {
	const saved = { pinned: ["old-pin"], rest: ["a", "saving", "b"] };
	const covered = coverGroupOrder(saved, { pinned: ["saving", "old-pin"], rest: ["a", "b"] });
	expect(placeInGroupOrder(covered, { key: "old-pin", pinned: true, id: "saving", edge: "before" })).toEqual({ pinned: ["old-pin", "saving"], rest: ["a", "saving", "b"] });
});

it("puts a refused session back beside a neighbour that is still in its folder", () => {
	expect(slotAmong(["a", "x", "b"], "x", () => true)).toEqual({ id: "a", edge: "after" });
	expect(slotAmong(["a", "x", "b"], "x", (key) => key !== "a")).toEqual({ id: "b", edge: "before" });
});

describe("drop zones", () => {
	// Pinned (closed), an open folder with two sessions, an empty folder, then one loose session.
	const boxes: Record<string, { top: number; bottom: number }> = {
		pinned: { top: 0, bottom: 32 },
		bugs: { top: 34, bottom: 134 }, a: { top: 68, bottom: 100 }, b: { top: 102, bottom: 134 },
		empty: { top: 136, bottom: 192 },
		loose: { top: 194, bottom: 226 },
	};
	const boxOf = (id: string) => boxes[id];

	it("files a session on a folder's own row and places it between rows, at the end of the group it points at", () => {
		const zones = sessionDropZones([{ id: "pinned", keys: ["hidden"] }, { id: "bugs", keys: ["a", "b"] }, { id: "empty", keys: [] }, { id: "root", keys: ["loose"] }], "root", boxOf);
		const over = (y: number) => dropZoneAt(zones, y)?.over;
		expect([10, 50, 70, 95, 110, 130, 150, 185, 200, 220, 400].map(over)).toEqual(["pinned", "bugs", "a", "b", "b", "end:bugs", "empty", "empty", "loose", "end:root", "end:root"]);
	});

	it("takes a session out of its folder below the last one when no session is loose", () => {
		const zones = sessionDropZones([{ id: "bugs", keys: ["a", "b"] }, { id: "root", keys: [] }], "root", boxOf);
		expect([130, 140].map((y) => dropZoneAt(zones, y)?.over)).toEqual(["end:bugs", "root"]);
	});

	it("moves a folder only among the folders, by the middle of each with its sessions", () => {
		const zones = folderDropZones(["bugs", "empty"], "root", boxOf);
		expect([40, 100, 180, 220].map((y) => dropZoneAt(zones, y)?.over)).toEqual(["bugs", "empty", "end:root", "end:root"]);
	});
});

describe("readyFirst", () => {
	const ready = (id: string) => ({ ...row(id), kanbanColumn: "ready" as const });
	it("puts sessions ready to merge first and keeps the rest in their order", () => {
		const sessions = [row("a"), ready("r1"), row("b"), ready("r2")];
		expect(readyFirst(sessions).map((session) => session.id)).toEqual(["r1", "r2", "a", "b"]);
		expect(readyFirst([row("a"), row("b")]).map((session) => session.id)).toEqual(["a", "b"]);
	});
});

describe("blockerFrames", () => {
	// A blocker and everything waiting on it under it read as one block; a
	// blocker deeper in the chain says how many it holds too; rows nothing
	// waits on stay outside any frame.
	it("frames each top-level blocker with the rows under it, counting what each row holds", () => {
		const frames = blockerFrames([
			{ session: row("solo"), depth: 0 },
			{ session: row("a"), depth: 0 },
			{ session: row("b"), depth: 1 },
			{ session: row("c"), depth: 2 },
			{ session: row("d"), depth: 1 },
			{ session: row("also-solo"), depth: 0 },
		]);
		const ids = (rows: { session: WorkspaceSession; holds: number }[]) => rows.map((r) => `${r.session.id}:${r.holds}`);
		expect(frames.map((item) => ("frame" in item ? ids(item.frame) : ids([item])[0]))).toEqual([
			"solo:0",
			["a:3", "b:1", "c:0", "d:0"],
			"also-solo:0",
		]);
	});
});

describe("readyFirstTree", () => {
	const ready = (id: string) => ({ ...row(id), kanbanColumn: "ready" as const });
	// A person's review is next on a ready session: it leads its siblings, a
	// parent whose subtree holds one leads the parents without, and pins still
	// lead everything.
	it("lifts a subtree holding a ready session above its siblings, under the pins", () => {
		const rows = [
			{ session: row("a"), depth: 0 },
			{ session: row("a1"), depth: 1 },
			{ session: row("b"), depth: 0 },
			{ session: row("b1"), depth: 1 },
			{ session: row("b2"), depth: 1 },
			{ session: ready("b2x"), depth: 2 },
			{ session: row("c", "2026-06-30T03:00:00Z"), depth: 0 },
			{ session: ready("d"), depth: 0 },
		];
		expect(readyFirstTree(rows).map((entry) => `${entry.session.id}@${entry.depth}`)).toEqual([
			"c@0", "b@0", "b2@1", "b2x@2", "b1@1", "d@0", "a@0", "a1@1",
		]);
	});

	it("keeps a tree with no ready session as it was", () => {
		const rows = [{ session: row("a"), depth: 0 }, { session: row("a1"), depth: 1 }, { session: row("b"), depth: 0 }];
		expect(readyFirstTree(rows)).toEqual(rows);
	});
});

// A session whose row shows the question mark (the agent waits on a decision)
// sorts first, ahead of ready to merge, which leads the rest.
describe("decisionsFirst", () => {
	const ready = (id: string) => ({ ...row(id), status: "mergeable" as const, kanbanColumn: "ready" as const, activity: { state: "idle" as const, lastActivityAt: "2026-06-30T00:00:00Z" } });
	const asking = (id: string) => ({ ...row(id), status: "needs_input" as const, activity: { state: "waiting_input" as const, lastActivityAt: "2026-06-30T00:00:00Z" } });
	const reported = (id: string) => ({ ...row(id), status: "idle" as const, displayStatus: "Needs input", activity: { state: "idle" as const, lastActivityAt: "2026-06-30T00:00:00Z" } });

	it("puts a decision ahead of ready to merge, ahead of the rest, each in its order", () => {
		const sessions = [row("a"), ready("r1"), asking("q1"), row("b"), reported("q2"), ready("r2")];
		expect(decisionsFirst(readyFirst(sessions)).map((session) => session.id)).toEqual(["q1", "q2", "r1", "r2", "a", "b"]);
	});

	it("reads the same check that draws the question mark", () => {
		const sessions = [row("a"), ready("r1"), asking("q1"), reported("q2"), { ...asking("busy"), activity: { state: "active" as const, lastActivityAt: "2026-06-30T00:00:00Z" } }];
		for (const session of sessions) {
			expect(asksForDecision(session)).toBe(getSessionRowIndicator(session) === "input");
		}
		expect(sessions.filter(asksForDecision).map((session) => session.id)).toEqual(["q1", "q2"]);
	});

	it("bubbles a decision anywhere below a parent above a ready subtree, under the pins", () => {
		const rows = [
			{ session: ready("r"), depth: 0 },
			{ session: row("a"), depth: 0 },
			{ session: row("a1"), depth: 1 },
			{ session: asking("a1q"), depth: 2 },
			{ session: row("p", "2026-06-30T03:00:00Z"), depth: 0 },
		];
		expect(readyFirstTree(rows).map((entry) => `${entry.session.id}@${entry.depth}`)).toEqual(["p@0", "a@0", "a1@1", "a1q@2", "r@0"]);
	});
});
