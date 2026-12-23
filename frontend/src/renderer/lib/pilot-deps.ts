import type { PilotTask } from "../../shared/pilot-tree";

/** Task lookups for the dependency labels of the pilot task tree. */
export type TaskIndex = {
	byId: Map<string, PilotTask>;
	/** For each task ID: the tasks that wait for it and are not finished. */
	blocks: Map<string, string[]>;
};

export function flattenTasks(tasks: PilotTask[]): PilotTask[] {
	return tasks.flatMap(task => [task, ...flattenTasks(task.children ?? [])]);
}

const finished = (task: PilotTask) => task.state === "done" || task.state === "cancelled";

export function indexTasks(tasks: PilotTask[]): TaskIndex {
	const all = flattenTasks(tasks);
	const byId = new Map(all.map(task => [task.id, task]));
	const blocks = new Map<string, string[]>();
	for (const task of all) {
		if (task.summary || finished(task)) continue;
		for (const id of task.dependencies ?? []) blocks.set(id, [...(blocks.get(id) ?? []), task.id]);
	}
	return { byId, blocks };
}

/** The prerequisites of a task that are not done. A prerequisite that the tree does not list counts as not done. */
export function waitsFor(task: PilotTask, index: TaskIndex): string[] {
	if (task.summary || finished(task)) return [];
	return (task.dependencies ?? []).filter(id => index.byId.get(id)?.state !== "done");
}

/** The state that the tree shows. An open task is Ready or Waiting. Any other state is unchanged. */
export function taskStatus(task: PilotTask, index: TaskIndex): string {
	if (task.summary || task.state !== "open") return task.state;
	return waitsFor(task, index).length ? "waiting" : "ready";
}

function rank(task: PilotTask): number {
	const match = /^P(\d+)$/i.exec(task.priority);
	return match ? Number(match[1]) : 99;
}

/**
 * Order one list of siblings. A prerequisite comes before the tasks that wait
 * for it. Other tasks keep the order of their priority, then their given order.
 * A dependency cycle cannot be ordered, so its tasks follow in priority order.
 */
export function orderSiblings(list: PilotTask[]): PilotTask[] {
	const pending = list.map((task, position) => ({ task, position }))
		.sort((a, b) => rank(a.task) - rank(b.task) || a.position - b.position).map(item => item.task);
	const inList = new Set(pending.map(task => task.id));
	const placed = new Set<string>();
	const ordered: PilotTask[] = [];
	while (pending.length) {
		const next = pending.findIndex(task => (task.dependencies ?? []).every(id => !inList.has(id) || id === task.id || placed.has(id)));
		const [task] = pending.splice(next < 0 ? 0 : next, 1);
		placed.add(task.id);
		ordered.push(task);
	}
	return ordered;
}

/** Order the tasks inside each group. The groups keep the order that the caller gave them. */
export function orderGroups(tasks: PilotTask[]): PilotTask[] {
	return tasks.map(task => task.summary ? { ...task, children: orderSiblings((task.children ?? []).map(child => orderGroups([child])[0])) } : task);
}

/** True when the task, or a task below it, has this ID. */
export function containsTask(task: PilotTask, id: string): boolean {
	return task.id === id || (task.children ?? []).some(child => containsTask(child, id));
}

/**
 * The tasks that a task can take as a new prerequisite. A task cannot wait for
 * itself, for a task that already waits for it (directly or through others), or
 * for a group. It also cannot take a prerequisite that it already has, or one
 * that is archived or cancelled.
 */
export function prerequisiteCandidates(task: PilotTask, tasks: PilotTask[]): PilotTask[] {
	const all = flattenTasks(tasks);
	const dependents = new Map<string, string[]>();
	for (const item of all) for (const id of item.dependencies ?? []) dependents.set(id, [...(dependents.get(id) ?? []), item.id]);
	// A Set visits the IDs that the loop adds, so this walks every transitive dependent.
	const loops = new Set([task.id]);
	for (const id of loops) for (const next of dependents.get(id) ?? []) loops.add(next);
	const have = new Set(task.dependencies ?? []);
	return all.filter(item => !item.summary && !loops.has(item.id) && !have.has(item.id) && !item.archived_at && item.state !== "cancelled");
}
