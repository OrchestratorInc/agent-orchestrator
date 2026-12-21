export const PILOT_PROJECT = "ao-native-pilot";

export function isSharedProject(id?: string | null): id is string {
	return typeof id === "string" && (id === PILOT_PROJECT || /^aoq-[a-z0-9][a-z0-9_-]{0,58}$/.test(id));
}

export const taskSections = {
	execution: [
		["objective", "Objective", "What must change? For whom and why? What does the evidence fail to show?"],
		["inputs", "Inputs", "Give links to the applicable revisions, specifications or previous tasks."],
		["implementation", "Implementation", "Give the agreed behavior, limits and sequence. Explain important decisions. Leave routine methods to the owner."],
		["deliverables", "Deliverables", "What must the owner supply? Where can you inspect it?"],
		["verification", "Verification", "Give the expected result. How can a test pass in error? Which tests must wait?"],
	],
	discovery: [
		["question", "Question", "What must the owner find out? Which decision or person needs the answer?"],
		["background", "Background", "Give the input and the observed result. Link the evidence. What is still uncertain?"],
		["hypothesis", "Hypothesis", "Give a possible explanation if you have one."],
		["method", "Method", "What must change? What must stay the same? Which observation can show the difference?"],
		["expected_output", "Expected output", "Specify the answer, evidence, limits and effect on the next decision. When must work stop for a decision?"],
	],
} as const;
export type TaskDefinition = { type: keyof typeof taskSections } & Record<string, string>;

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
	archived_at?: string | null;
	brief?: string | null;
	source?: string | null;
	acceptance?: string | null;
	definition?: TaskDefinition | null;
	reviewer?: string | null;
	feedback?: string | null;
	result?: string | null;
	evidence?: string | null;
	progress?: Progress;
	dependencies?: string[];
	children?: PilotTask[];
};
export type PilotTree = { tasks: PilotTask[]; progress: Progress; actor: string };
export function canPlan(task: PilotTask, actor: string) {
	return !task.archived_at && task.state === "open" && (actor === "principal" || task.creator === actor);
}
export type TaskEvent = Pick<PilotTask, "title" | "revision" | "state" | "definition" | "result" | "evidence" | "feedback"> &
	{ action: "created" | "edited" | "submitted" | "reviewed" | "archived" | "restored"; actor: string; created_at: string };
export type TaskDetails = { history?: TaskEvent[]; task: PilotTask; dependencies: string[]; dependents: string[] };
export type PlanFields = { definition?: TaskDefinition; review?: boolean; title: string; priority: string; brief: string; hosts: string[] };
type Target = { id: string; revision: number };
export type PlanChange = { requestId: string } & (
	| ({ kind: "create"; parent: string | null; after: string[] } & PlanFields)
	| ({ kind: "edit" } & Target & PlanFields)
	| ({ kind: "archive" | "restore" } & Target)
	| ({ kind: "review"; approve: boolean; body: string } & Target)
	| ({ kind: "move"; parent: string | null } & Target)
	| ({ kind: "add" | "remove"; prerequisite: string } & Target)
);
export type PlanResult = { task: PilotTask } | { error: string; code: string };
