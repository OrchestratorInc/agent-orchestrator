import { expect, it } from "vitest";
import type { PilotTask, PlanChange } from "../shared/pilot-tree";
import { buildTree, planArgs } from "./pilot-plan";

const requestId = "cab1cbf3-9e60-4506-9433-34cbbb55b66d";
const create: PlanChange = { kind: "create", title: "--help", priority: "P1", brief: "line 1\nline 2", hosts: ["pc"],
	parent: "T-1", after: ["T-2", "T-3"], requestId };
it("sends a single create with the title as data and includes the claim restrictions", () => {
	expect(planArgs(create)).toEqual(["create", "--request-id=" + requestId, "--priority=P1", "--brief=line 1\nline 2", "--hosts=pc", "--parent=T-1", "--after=T-2,T-3", "--", "--help"]);
	expect(planArgs({ ...create, hosts: [], after: [] })).toContain("--summary");
});
it("passes the definition and the decision as data", () => {
	const definition = { type: "discovery" as const, question: "Which test failed?", background: "See log 1.",
		method: "Run each test.", expected_output: "Give the test name." };
	const args = planArgs({ ...create, brief: "", definition, review: true });
	expect(args).toContain("--definition=" + JSON.stringify(definition));
	expect(args).toContain("--review=principal");
	const review = { kind: "review" as const, id: "T-2", requestId, revision: 4, approve: false, body: "--approve" };
	expect(planArgs(review)).toEqual(["review", "T-2", "--request-id=" + requestId, "--rev=4", "--return", "--body=--approve"]);
	expect(() => planArgs({ ...review, body: " " })).toThrow();
});

it("binds all mutations to a revision and refuses other commands and malformed values", () => {
	const target = { id: "T-7", requestId, revision: 8 };
	expect(planArgs({ ...target, kind: "remove", prerequisite: "T-2" })).toEqual(["deps", "remove", "T-7", "T-2", "--request-id=" + requestId, "--rev=8"]);
	expect(planArgs({ ...target, kind: "move", parent: null })).toContain("--parent=root");
	expect(planArgs({ ...target, ...create, kind: "edit" })).toContain("--title=--help");
	for (const change of [{ hosts: ["any", "pc"] }, { hosts: ["bad"] }, { parent: "--help" }, { after: ["--json"] }, { kind: "claim" }, { priority: "P9" }]) {
		expect(() => planArgs({ ...create, ...target, ...change } as PlanChange)).toThrow();
	}
});
it("assembles nested groups even when priority sorts children before parents", () => {
	const tasks: PilotTask[] = [
		{ id: "T-3", seq: 3, parent: "T-2", state: "done" },
		{ id: "T-2", seq: 2, parent: "T-1", summary: true },
		{ id: "T-1", seq: 1, summary: true },
		{ id: "T-4", seq: 4, parent: "T-1", state: "open" },
	].map(t => ({ title: "Task", priority: "P2", creator: "pc-worker", revision: 1, hosts: ["any"],
		execution_host: null, owner: null, ...t, parent: t.parent ?? null, state: t.state ?? "open", summary: !!t.summary }));
	const result = buildTree({ tasks, actor: "pc-worker" });
	expect(result.progress).toEqual({ done: 1, total: 2 });
	expect(result.tasks[0].children?.[0].progress).toEqual({ done: 1, total: 1 });
});
