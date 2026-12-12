import { describe, expect, it } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { nestInOrder, sessionForest, type SessionTreeNode } from "./session-graph";

function session(id: string, createdAt: string, overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return { id, title: id, createdAt, workspaceId: "p1", workspaceName: "p", provider: "claude-code", status: "working", updatedAt: createdAt, prs: [], ...overrides };
}

type Shape = [string, Shape[]];
const shape = (node: SessionTreeNode): Shape => [node.session.id, node.children.map(shape)];

describe("sessionForest", () => {
	it("nests children in start order and keeps only the archived ancestors a live session needs", () => {
		const { roots, links } = sessionForest([
			session("solo", "2026-01-01T00:00:00Z"),
			session("orch", "2026-01-01T00:01:00Z", { isTerminated: true }),
			session("w2", "2026-01-01T00:03:00Z", { parentSessionId: "orch" }),
			session("w1", "2026-01-01T00:02:00Z", { parentSessionId: "orch" }),
			session("w1a", "2026-01-01T00:04:00Z", { parentSessionId: "w1" }),
			session("old", "2026-01-01T00:05:00Z", { isTerminated: true }),
			session("orphan", "2026-01-01T00:06:00Z", { parentSessionId: "gone" }),
		]);
		expect(roots.map(shape)).toEqual([
			["orch", [["w1", [["w1a", []]]], ["w2", []]]],
			["solo", []],
			["orphan", []],
		]);
		expect(links).toBe(3);
	});

	it("keeps a narrowed session in its tree by finding its ancestors in the context", () => {
		const all = [
			session("orch", "2026-01-01T00:01:00Z", { kind: "orchestrator" }),
			session("w1", "2026-01-01T00:02:00Z", { parentSessionId: "orch" }),
			session("w2", "2026-01-01T00:03:00Z", { parentSessionId: "orch" }),
			session("w1a", "2026-01-01T00:04:00Z", { parentSessionId: "w1" }),
		];
		const { roots } = sessionForest(all.filter((candidate) => candidate.id === "w1a"), all);
		expect(roots.map(shape)).toEqual([["orch", [["w1", [["w1a", []]]]]]]);
	});
});

describe("sessionForest sibling order", () => {
	it("orders siblings by when they started, whatever the length of the fraction", () => {
		const { roots } = sessionForest([
			session("p", "2026-01-01T00:00:00Z"),
			session("later", "2026-01-01T00:00:00.12Z", { parentSessionId: "p" }),
			session("earlier", "2026-01-01T00:00:00.1Z", { parentSessionId: "p" }),
		]);
		expect(roots.map(shape)).toEqual([["p", [["earlier", []], ["later", []]]]]);
	});

	it("puts a sibling with no start time after the ones that have one", () => {
		const { roots } = sessionForest([
			session("p", "2026-01-01T00:00:00Z"),
			session("a", "2026-01-02T00:00:00Z", { parentSessionId: "p" }),
			session("m", "", { parentSessionId: "p" }),
			session("z", "2026-01-01T00:00:00Z", { parentSessionId: "p" }),
		]);
		expect(roots.map(shape)).toEqual([["p", [["z", []], ["a", []], ["m", []]]]]);
	});
});

describe("a loop of parent links", () => {
	// The daemon refuses one, but older data may hold one: it still shows, cut once.
	const loop = [
		session("a", "2026-01-01T00:01:00Z", { parentSessionId: "b" }),
		session("b", "2026-01-01T00:02:00Z", { parentSessionId: "a" }),
		session("c", "2026-01-01T00:03:00Z", { parentSessionId: "b" }),
	];
	it("shows in the graph, cut at its first member", () => {
		const { roots, links } = sessionForest(loop);
		expect(roots.map(shape)).toEqual([["a", [["b", [["c", []]]]]]]);
		expect(links).toBe(2);
	});
	it("shows in the sidebar tree, cut at its first member", () => {
		expect(nestInOrder(loop).map(({ session, depth }) => [session.id, depth])).toEqual([["a", 0], ["b", 1], ["c", 2]]);
	});
});

describe("nestInOrder", () => {
	it("puts each child after its parent and keeps the given order among siblings", () => {
		const rows = nestInOrder([
			session("c", "2026-01-01T00:03:00Z", { parentSessionId: "a" }),
			session("a", "2026-01-01T00:01:00Z"),
			session("b", "2026-01-01T00:02:00Z", { parentSessionId: "a" }),
			session("d", "2026-01-01T00:04:00Z", { parentSessionId: "b" }),
			session("e", "2026-01-01T00:05:00Z", { parentSessionId: "not-listed" }),
		]);
		expect(rows.map(({ session, depth }) => [session.id, depth])).toEqual([["a", 0], ["c", 1], ["b", 1], ["d", 2], ["e", 0]]);
	});

	it("puts a tree where its first listed member is, even when its root is listed last", () => {
		// A pinned session leads the list; the session that started it comes last.
		const rows = nestInOrder([
			session("pinned", "2026-01-01T00:06:00Z", { parentSessionId: "u" }),
			...["a", "b", "c", "d", "e"].map((id, index) => session(id, `2026-01-01T00:0${index}:00Z`)),
			session("u", "2026-01-01T00:00:30Z"),
		]);
		expect(rows.map(({ session, depth }) => [session.id, depth])).toEqual([
			["u", 0], ["pinned", 1], ["a", 0], ["b", 0], ["c", 0], ["d", 0], ["e", 0],
		]);
	});

	it("nests listed sessions under ancestors only the context holds, each tree where its first member was", () => {
		const orchestrator = session("orch", "2026-01-01T00:00:00Z", { kind: "orchestrator" });
		const oldOrchestrator = session("old-orch", "2026-01-01T00:00:00Z", { kind: "orchestrator", isTerminated: true });
		const rows = nestInOrder(
			[
				session("needs-you", "2026-01-01T00:05:00Z", { parentSessionId: "old-orch" }),
				session("solo", "2026-01-01T00:04:00Z"),
				session("w1", "2026-01-01T00:03:00Z", { parentSessionId: "orch" }),
				session("w2", "2026-01-01T00:02:00Z", { parentSessionId: "old-orch" }),
			],
			[orchestrator, oldOrchestrator],
		);
		expect(rows.map(({ session, depth }) => [session.id, depth])).toEqual([
			["old-orch", 0], ["needs-you", 1], ["w2", 1],
			["solo", 0],
			["orch", 0], ["w1", 1],
		]);
	});
});
