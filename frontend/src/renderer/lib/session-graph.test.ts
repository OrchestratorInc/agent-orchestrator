import { describe, expect, it } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { sessionForest, type SessionTreeNode } from "./session-graph";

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
});
