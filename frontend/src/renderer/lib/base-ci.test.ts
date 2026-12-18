import { describe, expect, it } from "vitest";
import type { BaseCIFailure, WorkspaceSession } from "../types/workspace";
import { baseFailureGroups, baseFailureOrchestratorMessage, isBaseFailureNode, withBaseFailureNodes } from "./base-ci";
import { blockerGraph } from "./session-graph";

const failure = (pr: number, overrides: Partial<BaseCIFailure> = {}): BaseCIFailure => ({
	pr, repo: "github.com/o/r", branch: "master", baseHead: "b1b1b1b1b1b1", check: "Analyze (csharp)", url: "run/9", ...overrides,
});
const session = (id: string, overrides: Partial<WorkspaceSession> = {}): WorkspaceSession => ({
	id, title: id, createdAt: `2026-01-01T00:0${id.length}:00Z`, workspaceId: "p1", workspaceName: "p", provider: "claude-code",
	status: "ci_failed", updatedAt: "2026-01-01T00:00:00Z", prs: [], ...overrides,
});

describe("baseFailureGroups", () => {
	it("groups live sessions by the failing check and base head, the most held first", () => {
		const groups = baseFailureGroups([
			session("a", { baseFailure: failure(1) }),
			session("b", { baseFailure: failure(2, { baseHead: "b2" }) }),
			session("c", { baseFailure: failure(3, { fixPr: 7, fixSession: "fixer" }) }),
			session("gone", { baseFailure: failure(4), isTerminated: true }),
			session("clean"),
		]);
		expect(groups.map((group) => group.sessions.map((one) => one.id))).toEqual([["a", "c"], ["b"]]);
		// A fix one held PR knows of is the group's.
		expect(groups[0].failure.fixPr).toBe(7);
		expect(baseFailureOrchestratorMessage(groups[0])).toContain("holds 2 PR(s): #1 (a), #3 (c).\nFailing run: run/9");
	});
});

describe("withBaseFailureNodes", () => {
	it("puts a node for the failing check above each session it holds", () => {
		const sessions = withBaseFailureNodes([session("a", { baseFailure: failure(1) }), session("b", { baseFailure: failure(2) }), session("other")]);
		const { edges, groups } = blockerGraph(sessions);
		const node = sessions.find(isBaseFailureNode)!;
		expect(node.title).toBe("Analyze (csharp)");
		expect(edges).toEqual([{ from: node.id, to: "a" }, { from: node.id, to: "b" }]);
		expect(groups[0][0].map((one) => one.id)).toEqual([node.id]);
	});

	it("links the node through the session fixing it once that session is shown", () => {
		const fix = { fixPr: 7, fixUrl: "pr/7", fixSession: "fixer" };
		const sessions = withBaseFailureNodes([
			session("a", { baseFailure: failure(1, fix), blockedBy: [{ number: 7, url: "pr/7", session: "fixer" }] }),
			session("fixer", { status: "working" }),
		]);
		const node = sessions.find(isBaseFailureNode)!;
		expect(blockerGraph(sessions).edges).toEqual([{ from: node.id, to: "fixer" }, { from: "fixer", to: "a" }]);
	});

	it("leaves sessions alone when no base check fails", () => {
		const sessions = [session("a")];
		expect(withBaseFailureNodes(sessions)).toBe(sessions);
	});
});
