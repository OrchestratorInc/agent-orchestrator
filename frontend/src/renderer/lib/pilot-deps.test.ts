import { expect, it } from "vitest";
import type { PilotTask } from "../../shared/pilot-tree";
import { containsTask, indexTasks, orderGroups, orderSiblings, prerequisiteCandidates, taskStatus, waitsFor } from "./pilot-deps";

const task = (id: string, extra: Partial<PilotTask> = {}): PilotTask => ({
	id, seq: Number(id.slice(2)), creator: "pc", revision: 1, parent: null, summary: false, title: id,
	state: "open", priority: "P2", owner: null, hosts: ["any"], execution_host: null, ...extra,
});

it("puts prerequisites before the tasks that wait for them, then sorts by priority", () => {
	const list = [
		task("T-1", { priority: "P0", dependencies: ["T-3"] }),
		task("T-2", { priority: "P2" }),
		task("T-3", { priority: "P3" }),
		task("T-4", { priority: "P1", dependencies: ["T-9"] }),
	];
	// T-9 is in another group, so it does not hold T-4 back. T-1 has the best priority but waits for T-3.
	expect(orderSiblings(list).map(t => t.id)).toEqual(["T-4", "T-2", "T-3", "T-1"]);
});

it("does not lose tasks in a dependency cycle", () => {
	const list = [task("T-1", { dependencies: ["T-2"] }), task("T-2", { dependencies: ["T-1"] }), task("T-3")];
	expect(orderSiblings(list).map(t => t.id).sort()).toEqual(["T-1", "T-2", "T-3"]);
});

it("orders the children of each group and keeps the group order", () => {
	const group = (id: string, children: PilotTask[]) => task(id, { summary: true, children });
	const result = orderGroups([
		group("T-20", [task("T-21", { dependencies: ["T-22"] }), task("T-22")]),
		group("T-10", [task("T-11")]),
	]);
	expect(result.map(t => t.id)).toEqual(["T-20", "T-10"]);
	expect(result[0].children!.map(t => t.id)).toEqual(["T-22", "T-21"]);
});

it("shows Ready or Waiting for an open task and the real state for any other", () => {
	const done = task("T-1", { state: "done" });
	const running = task("T-2", { state: "running" });
	const ready = task("T-3", { dependencies: ["T-1"] });
	const waiting = task("T-4", { dependencies: ["T-1", "T-2"] });
	const index = indexTasks([done, running, ready, waiting]);
	expect(taskStatus(ready, index)).toBe("ready");
	expect(taskStatus(waiting, index)).toBe("waiting");
	expect(taskStatus(running, index)).toBe("running");
	expect(waitsFor(waiting, index)).toEqual(["T-2"]);
});

it("counts a prerequisite that the tree does not list as not done", () => {
	const index = indexTasks([task("T-1", { dependencies: ["T-77"] })]);
	expect(waitsFor(index.byId.get("T-1")!, index)).toEqual(["T-77"]);
});

it("lists the unfinished tasks that wait for a task, across groups", () => {
	const blocker = task("T-4");
	const tree = [
		task("T-10", { summary: true, children: [blocker, task("T-5", { dependencies: ["T-4"] })] }),
		task("T-20", { summary: true, children: [task("T-6", { dependencies: ["T-4"] }), task("T-7", { dependencies: ["T-4"], state: "done" })] }),
	];
	const index = indexTasks(tree);
	expect(index.blocks.get("T-4")).toEqual(["T-5", "T-6"]);
	expect(containsTask(tree[1], "T-6")).toBe(true);
	expect(containsTask(tree[0], "T-6")).toBe(false);
});

it("offers no prerequisite that would make a loop", () => {
	const a = task("T-1");
	const b = task("T-2", { dependencies: ["T-1"] });
	const c = task("T-3", { dependencies: ["T-2"] });
	const free = task("T-4");
	const closed = task("T-5", { state: "cancelled" });
	const archived = task("T-6", { archived_at: "2026-12-21" });
	const tree = [task("T-10", { summary: true, children: [a, b, c] }), free, closed, archived];
	// T-2 and T-3 wait for T-1, directly or through others, so T-1 cannot wait for them.
	expect(prerequisiteCandidates(a, tree).map(t => t.id)).toEqual(["T-4"]);
	// T-3 already waits for T-2. It may wait for T-1 and T-4 as well.
	expect(prerequisiteCandidates(c, tree).map(t => t.id)).toEqual(["T-1", "T-4"]);
	expect(prerequisiteCandidates(free, tree).map(t => t.id)).toEqual(["T-1", "T-2", "T-3"]);
});
