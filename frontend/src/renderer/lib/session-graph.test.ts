import { describe, expect, it } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { layoutSessionGraph } from "./session-graph";

function session(id: string, createdAt: string, overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return { id, title: id, createdAt, workspaceId: "p1", workspaceName: "p", provider: "claude-code", status: "working", updatedAt: createdAt, prs: [], ...overrides };
}

describe("layoutSessionGraph", () => {
	it("nests children by depth, centres parents, and keeps only the archived ancestors a live session needs", () => {
		const layout = layoutSessionGraph([
			session("solo", "2026-01-01T00:00:00Z"),
			session("orch", "2026-01-01T00:01:00Z", { isTerminated: true }),
			session("w1", "2026-01-01T00:02:00Z", { parentSessionId: "orch" }),
			session("w2", "2026-01-01T00:03:00Z", { parentSessionId: "orch" }),
			session("w1a", "2026-01-01T00:04:00Z", { parentSessionId: "w1" }),
			session("old", "2026-01-01T00:05:00Z", { isTerminated: true }),
			session("orphan", "2026-01-01T00:06:00Z", { parentSessionId: "gone" }),
		]);
		const at = Object.fromEntries(layout.nodes.map((node) => [node.session.id, [node.depth, node.row, node.parentId]]));
		expect(at).toEqual({
			orch: [0, 0.5, undefined],
			w1: [1, 0, "orch"],
			w1a: [2, 0, "w1"],
			w2: [1, 1, "orch"],
			solo: [0, 2, undefined],
			orphan: [0, 3, undefined],
		});
		expect(layout).toMatchObject({ rows: 4, columns: 3, edges: 3 });
	});
});
