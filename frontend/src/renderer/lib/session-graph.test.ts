import { describe, expect, it } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { blockerEdges, blockerGraph, blockerRows, nestInOrder } from "./session-graph";

function session(id: string, createdAt: string, overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return { id, title: id, createdAt, workspaceId: "p1", workspaceName: "p", provider: "claude-code", status: "working", updatedAt: createdAt, prs: [], ...overrides };
}

const url = (n: number) => `https://github.com/acme/repo/pull/${n}`;
const pr = (n: number) => ({ url: url(n), number: n, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-01-01T00:00:00Z" }) as WorkspaceSession["prs"][number];
const ids = (layers: WorkspaceSession[][]) => layers.map((row) => row.map((one) => one.id));

describe("blockerEdges", () => {
	it("links each PR to the session the daemon names, else to the session holding it, once, never to itself", () => {
		const edges = blockerEdges([
			session("base", "2026-01-01T00:00:00Z", { prs: [pr(1)], blocks: [{ number: 2, url: url(2) }, { number: 9, url: url(9) }] }),
			session("dep", "2026-01-01T00:01:00Z", { prs: [pr(2)], blockedBy: [{ number: 1, url: url(1), session: "base" }] }),
			// Named by URL only: the session holding #1 is the blocker.
			session("by-url", "2026-01-01T00:02:00Z", { prs: [pr(3)], blockedBy: [{ number: 1, url: url(1) }, { number: 3, url: url(3) }] }),
			// Its blocker belongs to no session shown: no link.
			session("outside", "2026-01-01T00:03:00Z", { prs: [pr(4)], blockedBy: [{ number: 8, url: url(8), session: "elsewhere" }] }),
		]);
		expect(edges).toEqual([{ from: "base", to: "dep" }, { from: "base", to: "by-url" }]);
	});

	it("matches a PR to the live session holding it before an archived one", () => {
		const edges = blockerEdges([
			session("old", "2026-01-01T00:00:00Z", { prs: [pr(1)], isTerminated: true }),
			session("now", "2026-01-01T00:01:00Z", { prs: [pr(1)] }),
			session("waiting", "2026-01-01T00:02:00Z", { blockedBy: [{ number: 1, url: url(1) }] }),
		]);
		expect(edges).toEqual([{ from: "now", to: "waiting" }]);
	});
});

describe("blockerGraph", () => {
	it("puts a PR many wait on above every one of them, the biggest group first and unlinked sessions after", () => {
		const blocked = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) =>
			session(`s${n}`, `2026-01-01T00:${String(n).padStart(2, "0")}:00Z`, { prs: [pr(n)], blockedBy: [{ number: 1, url: url(1), session: "base" }] }));
		const { groups, edges } = blockerGraph([
			session("solo", "2026-01-01T00:00:00Z"),
			session("small", "2026-01-01T00:00:30Z", { prs: [pr(20)] }),
			session("small-child", "2026-01-01T00:00:40Z", { blockedBy: [{ number: 20, url: url(20) }] }),
			session("base", "2026-01-01T00:01:00Z", { prs: [pr(1)] }),
			...blocked,
		]);
		expect(groups.map(ids)).toEqual([
			[["base"], blocked.map((one) => one.id)],
			[["small"], ["small-child"]],
			[["solo"]],
		]);
		expect(edges).toHaveLength(11);
	});

	it("puts a session with two blockers below the deeper one and orders each layer under what it waits on", () => {
		const { groups } = blockerGraph([
			session("a", "2026-01-01T00:00:00Z", { prs: [pr(1)] }),
			session("b", "2026-01-01T00:01:00Z", { prs: [pr(2)] }),
			session("b1", "2026-01-01T00:02:00Z", { prs: [pr(3)], blockedBy: [{ number: 2, url: url(2) }] }),
			session("a1", "2026-01-01T00:03:00Z", { prs: [pr(4)], blockedBy: [{ number: 1, url: url(1) }] }),
			// Waits on a (layer 0) and a1 (layer 1): it sits in layer 2.
			session("both", "2026-01-01T00:04:00Z", { blockedBy: [{ number: 1, url: url(1) }, { number: 4, url: url(4) }] }),
		]);
		// b1 started before a1 but waits on b, which is right of a.
		expect(groups.map(ids)).toEqual([[["a"], ["a1"], ["both"]], [["b"], ["b1"]]]);
		const rows = blockerRows(blockerGraph([
			session("a", "2026-01-01T00:00:00Z", { prs: [pr(1)] }),
			session("a1", "2026-01-01T00:03:00Z", { prs: [pr(4)], blockedBy: [{ number: 1, url: url(1) }] }),
			session("both", "2026-01-01T00:04:00Z", { blockedBy: [{ number: 1, url: url(1) }, { number: 4, url: url(4) }] }),
		]));
		expect(rows.map(({ session: one, depth, alsoWaitsOn }) => [one.id, depth, alsoWaitsOn.map((other) => other.id)])).toEqual([
			["a", 0, []], ["a1", 1, []], ["both", 2, ["a"]],
		]);
	});

	it("keeps a narrowed session under everything it waits on, from the context, and nothing below it", () => {
		const all = [
			session("base", "2026-01-01T00:00:00Z", { prs: [pr(1)], isTerminated: true }),
			session("mid", "2026-01-01T00:01:00Z", { prs: [pr(2)], blockedBy: [{ number: 1, url: url(1) }] }),
			session("leaf", "2026-01-01T00:02:00Z", { prs: [pr(3)], blockedBy: [{ number: 2, url: url(2) }] }),
			session("below", "2026-01-01T00:03:00Z", { blockedBy: [{ number: 3, url: url(3) }] }),
			session("other", "2026-01-01T00:04:00Z"),
		];
		// An archived session a live one waits on still shows.
		expect(blockerGraph(all).groups.map(ids)).toEqual([[["base"], ["mid"], ["leaf"], ["below"]], [["other"]]]);
		expect(blockerGraph(all.filter((one) => one.id === "leaf"), all).groups.map(ids)).toEqual([[["base"], ["mid"], ["leaf"]]]);
	});

	it("cuts a loop once, at the link that closes it, and still draws that link", () => {
		const { groups, edges, loops } = blockerGraph([
			session("a", "2026-01-01T00:01:00Z", { prs: [pr(1)], blockedBy: [{ number: 2, url: url(2) }] }),
			session("b", "2026-01-01T00:02:00Z", { prs: [pr(2)], blockedBy: [{ number: 1, url: url(1) }] }),
			session("c", "2026-01-01T00:03:00Z", { blockedBy: [{ number: 2, url: url(2) }] }),
		]);
		expect(groups.map(ids)).toEqual([[["a"], ["b"], ["c"]]]);
		expect(edges).toHaveLength(3);
		expect([...loops]).toEqual([{ from: "b", to: "a" }]);
		expect(blockerRows(blockerGraph([
			session("a", "2026-01-01T00:01:00Z", { prs: [pr(1)], blockedBy: [{ number: 2, url: url(2) }] }),
			session("b", "2026-01-01T00:02:00Z", { prs: [pr(2)], blockedBy: [{ number: 1, url: url(1) }] }),
		])).map(({ session: one, depth, alsoWaitsOn }) => [one.id, depth, alsoWaitsOn.map((other) => other.id)])).toEqual([["a", 0, ["b"]], ["b", 1, []]]);
	});

	it("orders unlinked sessions by when they started, whatever the length of the fraction, and those with no time last", () => {
		const { groups } = blockerGraph([
			session("none", ""),
			session("later", "2026-01-01T00:00:00.12Z"),
			session("earlier", "2026-01-01T00:00:00.1Z"),
		]);
		expect(groups.map(ids)).toEqual([[["earlier"]], [["later"]], [["none"]]]);
	});
});

// A link naming only a session: what `ao session set-blockers --session` declares.
const waitsOn = (id: string) => ({ number: 0, url: "", session: id });
const tree = (rows: { session: WorkspaceSession; depth: number }[]) => rows.map(({ session: one, depth }) => [one.id, depth]);

describe("nestInOrder", () => {
	it("puts each session after the session it waits on and keeps the given order among siblings", () => {
		const rows = nestInOrder([
			session("c", "2026-01-01T00:03:00Z", { blockedBy: [waitsOn("a")] }),
			session("a", "2026-01-01T00:01:00Z"),
			session("b", "2026-01-01T00:02:00Z", { blockedBy: [waitsOn("a")] }),
			session("d", "2026-01-01T00:04:00Z", { blockedBy: [waitsOn("b")] }),
			session("e", "2026-01-01T00:05:00Z", { blockedBy: [waitsOn("not-listed")] }),
		]);
		expect(tree(rows)).toEqual([["a", 0], ["c", 1], ["b", 1], ["d", 2], ["e", 0]]);
	});

	it("reads a session the blocker says it blocks", () => {
		const rows = nestInOrder([
			session("waiting", "2026-01-01T00:02:00Z", { prs: [pr(2)] }),
			session("blocker", "2026-01-01T00:01:00Z", { prs: [pr(1)], blocks: [{ number: 2, url: url(2) }, waitsOn("by-id")] }),
			session("by-id", "2026-01-01T00:03:00Z"),
		]);
		expect(tree(rows)).toEqual([["blocker", 0], ["waiting", 1], ["by-id", 1]]);
	});

	it("puts a tree where its first listed member is, even when its root is listed last", () => {
		// A pinned session leads the list; the session it waits on comes last.
		const rows = nestInOrder([
			session("pinned", "2026-01-01T00:06:00Z", { blockedBy: [waitsOn("u")] }),
			...["a", "b", "c", "d", "e"].map((id, index) => session(id, `2026-01-01T00:0${index}:00Z`)),
			session("u", "2026-01-01T00:00:30Z"),
		]);
		expect(tree(rows)).toEqual([["u", 0], ["pinned", 1], ["a", 0], ["b", 0], ["c", 0], ["d", 0], ["e", 0]]);
	});

	it("nests listed sessions under blockers only the context holds, each tree where its first member was", () => {
		const archived = session("old", "2026-01-01T00:00:00Z", { prs: [pr(1)], isTerminated: true });
		const unlisted = session("other", "2026-01-01T00:00:00Z");
		const rows = nestInOrder(
			[
				session("needs-you", "2026-01-01T00:05:00Z", { blockedBy: [{ number: 1, url: url(1) }] }),
				session("solo", "2026-01-01T00:04:00Z"),
				session("w1", "2026-01-01T00:03:00Z", { blockedBy: [waitsOn("other")] }),
				session("w2", "2026-01-01T00:02:00Z", { blockedBy: [{ number: 1, url: url(1), session: "old" }] }),
			],
			[archived, unlisted],
		);
		expect(tree(rows)).toEqual([["old", 0], ["needs-you", 1], ["w2", 1], ["solo", 0], ["other", 0], ["w1", 1]]);
	});

	it("puts a session that waits on several under the nearest one, as the Gantt does", () => {
		const rows = nestInOrder([
			session("a", "2026-01-01T00:01:00Z"),
			session("x", "2026-01-01T00:03:00Z", { blockedBy: [waitsOn("a"), waitsOn("b")] }),
			session("b", "2026-01-01T00:02:00Z", { blockedBy: [waitsOn("a")] }),
		]);
		expect(tree(rows)).toEqual([["a", 0], ["b", 1], ["x", 2]]);
	});

	it("does not nest a session under the session that started it", () => {
		const rows = nestInOrder([
			session("orch", "2026-01-01T00:00:00Z", { kind: "orchestrator" }),
			session("w", "2026-01-01T00:01:00Z", { parentSessionId: "orch" }),
		]);
		expect(tree(rows)).toEqual([["orch", 0], ["w", 0]]);
	});

	// Only stale facts make a loop: it still shows, cut once.
	it("shows a loop of waits cut at the session that started first", () => {
		const rows = nestInOrder([
			session("a", "2026-01-01T00:01:00Z", { blockedBy: [waitsOn("b")] }),
			session("b", "2026-01-01T00:02:00Z", { blockedBy: [waitsOn("a")] }),
			session("c", "2026-01-01T00:03:00Z", { blockedBy: [waitsOn("b")] }),
		]);
		expect(tree(rows)).toEqual([["a", 0], ["b", 1], ["c", 2]]);
	});
});
