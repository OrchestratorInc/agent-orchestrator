export const PILOT_PROJECT = "ao-native-pilot";

export function isSharedProject(id?: string | null): id is string {
	return typeof id === "string" && (id === PILOT_PROJECT || /^aoq-[a-z0-9][a-z0-9_-]{0,58}$/.test(id));
}

type Progress = { done: number; total: number };
export type PilotTask = {
	id: string;
	seq: number;
	summary: boolean;
	parent: string | null;
	creator: string;
	revision: number;
	title: string;
	state: string;
	priority: string;
	hosts: string[];
	execution_host: string | null;
	owner: string | null;
	brief?: string | null;
	result?: string | null;
	evidence?: string | null;
	progress?: Progress;
	dependencies?: string[];
	children?: PilotTask[];
};
export type PilotTree = { tasks: PilotTask[]; progress: Progress; actor: string };
export function canPlan(task: PilotTask, actor: string) {
	return task.state === "open" && (actor === "principal" || task.creator === actor);
}
export type TaskDetails = { task: PilotTask; dependencies: string[]; dependents: string[] };
export type PlanFields = { title: string; priority: string; brief: string; hosts: string[] };
type Target = { id: string; revision: number };
export type PlanChange = { requestId: string } & (
	| ({ kind: "create"; parent: string | null; after: string[] } & PlanFields)
	| ({ kind: "edit" } & Target & PlanFields)
	| ({ kind: "move"; parent: string | null } & Target)
	| ({ kind: "add" | "remove"; prerequisite: string } & Target)
);
export type PlanResult = { task: PilotTask } | { error: string; code: string };
