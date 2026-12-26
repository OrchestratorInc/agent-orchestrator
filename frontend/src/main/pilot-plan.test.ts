import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { canSplit, QUEUE_CONTRACT, type PilotTask, type PlanChange, type RoleChange } from "../shared/pilot-tree";
import { buildTree, planArgs, roleArgs } from "./pilot-plan";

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

it("builds a release with the reason as data and refuses an empty or oversized reason", () => {
	const release = { kind: "release" as const, id: "T-6", requestId, revision: 5, reason: "--force: session stopped" };
	expect(planArgs(release)).toEqual(["release", "T-6", "--request-id=" + requestId, "--rev=5", "--reason=--force: session stopped"]);
	expect(() => planArgs({ ...release, reason: "  " })).toThrow();
	expect(() => planArgs({ ...release, reason: "x".repeat(2001) })).toThrow();
	expect(() => planArgs({ ...release, id: "--help" })).toThrow();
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

it("sends the split through stdin and keeps the split parent in the tree", () => {
	const target = { id: "T-7", requestId, revision: 8 };
	const tasks = [{ key: "part", title: "Check one part", definition: { type: "execution" as const }, after: [] }];
	expect(planArgs({ ...target, kind: "split", tasks })).toEqual(
		["split", "T-7", "-", "--request-id=" + requestId, "--rev=8"]);
	expect(() => planArgs({ ...target, kind: "split", tasks: [] })).toThrow();

	const parent: PilotTask = { id: "T-7", seq: 7, parent: null, state: "open", split: true, summary: false,
		title: "Parent", priority: "P2", creator: "agent", revision: 8, hosts: ["any"], execution_host: null, owner: null };
	const child = { ...parent, id: "T-8", seq: 8, parent: parent.id, split: false, state: "done", archived_at: "then" };
	const tree = buildTree({ tasks: [child, parent], actor: "principal" });
	expect(tree.tasks[0].progress).toEqual({ done: 1, total: 1 });
	expect(tree.tasks[0].children).toEqual([child]);
	expect(canSplit(parent, "principal")).toBe(false);
	expect(canSplit({ ...child, archived_at: null, state: "open", split_level: 3 }, "principal")).toBe(false);
	expect(canSplit({ ...child, archived_at: null, state: "open", generation: 1 }, "principal")).toBe(false);
	expect(canSplit({ ...child, archived_at: null, state: "open" }, "someone-else")).toBe(false);
	expect(canSplit({ ...child, archived_at: null, state: "open" }, "agent")).toBe(true);
});

it("builds role changes from structured values and refuses other roles and malformed targets", () => {
	expect(roleArgs({ kind: "set", role: "planner", agent: "codex-0123456789abcdef", requestId }))
		.toEqual(["role", "set", "planner", "--agent=codex-0123456789abcdef", "--request-id=" + requestId]);
	expect(roleArgs({ kind: "preset", role: "orchestrator", host: "the-closet", session: "aoq-demo-7", requestId }))
		.toEqual(["role", "set", "orchestrator", "--host=the-closet", "--session=aoq-demo-7", "--request-id=" + requestId]);
	expect(roleArgs({ kind: "approve", request: "R-3", requestId })).toEqual(["role", "approve", "R-3", "--request-id=" + requestId]);
	expect(roleArgs({ kind: "deny", request: "R-3", requestId })).toEqual(["role", "deny", "R-3", "--request-id=" + requestId]);
	for (const change of [
		{ kind: "set", role: "chief", agent: "codex-1" }, { kind: "set", role: "planner", agent: "--help" },
		{ kind: "preset", role: "planner", host: "elsewhere", session: "ao-1" }, { kind: "preset", role: "planner", host: "pc", session: "--json" },
		{ kind: "approve", request: "T-3" }, { kind: "request", request: "R-1" },
	]) {
		expect(() => roleArgs({ ...change, requestId } as RoleChange)).toThrow();
	}
	expect(() => roleArgs({ kind: "approve", request: "R-1", requestId: "x" })).toThrow();
});

it("passes the assessment as data and checks it again", () => {
	const assessment = { judgement: "medium", risk: "high", scope: "small", reason: "The change touches a shared contract.",
		skills: ["go", "desktop-verify"], allowed_agents: [] };
	const args = planArgs({ ...create, brief: "", assessment });
	expect(args).toContain("--assessment=" + JSON.stringify({ judgement: "medium", risk: "high", scope: "small",
		reason: "The change touches a shared contract.", skills: ["go", "desktop-verify"], allowed_agents: null }));
	expect(planArgs({ ...create, brief: "" })).not.toContain(expect.stringContaining("--assessment"));
	for (const bad of [{ risk: "critical" }, { scope: "huge" }, { reason: " " }, { reason: "word ".repeat(26) },
		{ reason: "One.\nTwo." }, { skills: ["Go Lang"] }, { skills: ["go", "go"] }, { allowed_agents: ["--x"] }, { skills: Array(17).fill("a").map((x, i) => x + i) }]) {
		expect(() => planArgs({ ...create, brief: "", assessment: { ...assessment, ...bad } })).toThrow();
	}
});

it("uses the queue contract of the embedded Python queue", () => {
	const source = readFileSync(path.resolve(process.cwd(), "../backend/internal/service/team/python/aoteam/queue.py"), "utf8");
	expect(source.match(/^CONTRACT = (\d+)$/m)?.[1]).toBe(String(QUEUE_CONTRACT));
});
