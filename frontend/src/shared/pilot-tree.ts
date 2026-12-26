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

// Assessment of a task. The levels are coarse on purpose.
export const ASSESSMENT_LEVELS = ["low", "medium", "high"] as const;
export const ASSESSMENT_SCOPES = ["small", "medium", "large"] as const;
export type Assessment = {
	judgement: string; risk: string; scope: string; reason: string; skills?: string[]; allowed_agents?: string[] | null;
};
// The values of the form. An empty list removes the field.
export type AssessmentChange = Required<Assessment>;
export const SKILL_TAG = /^[a-z0-9][a-z0-9-]*$/;
export const AGENT_ENTRY = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;

/** The review outcome of a task, for the principal to see if the levels were too low. */
export function reviewOutcomeLabel(task: Pick<PilotTask, "review_outcome" | "review_returns">): string {
	const returns = task.review_returns ?? 0;
	switch (task.review_outcome) {
		case "approved_first": return "Approved first time";
		case "approved_after_return": return `Approved after ${returns} ${returns === 1 ? "return" : "returns"}`;
		case "returned": return `Returned ${returns} ${returns === 1 ? "time" : "times"}`;
		default: return "Not reviewed yet";
	}
}

type Progress = { done: number; total: number };
export type PilotTaskPR = {
	task_id: string;
	url: string;
	number: number;
	repository: string;
	session: string | null;
	host: string;
	state: "unknown" | "open" | "draft" | "merged" | "closed";
	ci: "unknown" | "passing" | "failing" | "pending";
};
export type PilotTask = {
	id: string;
	seq: number;
	summary: boolean;
	split?: boolean;
	split_level?: number;
	split_allowed?: boolean;
	stacked_on?: string | null;
	generation?: number;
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
	// null (or missing) means the task is not assessed.
	assessment?: Assessment | null;
	review_outcome?: string | null;
	review_returns?: number;
	feedback?: string | null;
	result?: string | null;
	evidence?: string | null;
	progress?: Progress;
	dependencies?: string[];
	children?: PilotTask[];
	pull_requests?: PilotTaskPR[];
};
export type PilotTree = { tasks: PilotTask[]; progress: Progress; actor: string };
export function canPlan(task: PilotTask, actor: string) {
	return !task.archived_at && !task.split && task.state === "open" && (actor === "principal" || task.creator === actor);
}
export function canSplit(task: PilotTask, actor: string) {
	return (task.split_allowed ?? (actor === "principal" || task.creator === actor)) &&
		!task.archived_at && !task.summary && !task.split && task.state === "open" &&
		!task.owner && !task.generation && (task.split_level ?? 1) < 3;
}
export type TaskEvent = Pick<PilotTask, "title" | "revision" | "state" | "definition" | "result" | "evidence" | "feedback"> &
	{ action: "created" | "edited" | "submitted" | "reviewed" | "archived" | "restored" | "split" | "split_completed" | "cancelled"; actor: string; created_at: string };
export type TaskDetails = { history?: TaskEvent[]; task: PilotTask; dependencies: string[]; inherited_dependencies?: string[]; dependents: string[] };
export type PlanFields = { definition?: TaskDefinition; assessment?: AssessmentChange; review?: boolean; title: string; priority: string; brief: string; hosts: string[] };
export type SplitSubtask = {
	key: string;
	title: string;
	definition: TaskDefinition;
	after: string[];
	stacked_on?: string;
	priority?: string;
	hosts?: string[];
	review?: "principal";
	ste_reviewed?: boolean;
};
type Target = { id: string; revision: number };
export type PlanChange = { requestId: string } & (
	| ({ kind: "create"; parent: string | null; after: string[] } & PlanFields)
	| ({ kind: "edit" } & Target & PlanFields)
	| ({ kind: "archive" | "restore" } & Target)
	| ({ kind: "split"; tasks: SplitSubtask[] } & Target)
	| ({ kind: "cancel"; reason: string } & Target)
	| ({ kind: "review"; approve: boolean; body: string } & Target)
	| ({ kind: "release"; reason: string } & Target)
	| ({ kind: "move"; parent: string | null } & Target)
	| ({ kind: "add" | "remove"; prerequisite: string } & Target)
);
export type PlanResult = { task: PilotTask } | { error: string; code: string };

// Queue roles of pilot agents. A role is also the agent's authority tier.
export const QUEUE_ROLES = ["worker", "planner", "orchestrator"] as const;
/**
 * The queue contract of this desktop build. It is CONTRACT in the embedded
 * Python queue (backend/internal/service/team/python/aoteam/queue.py). Each
 * queue home response gives its own contract. Responses without one are contract 1.
 */
export const QUEUE_CONTRACT = 2;
export type QueueRole = typeof QUEUE_ROLES[number];
// host is the enrolled host ID ("pc" or "the-closet"). session is the chat's AO
// session ID, or null until the chat uses the queue after this change.
export type QueueAgent = { id: string; tier: string; role: string; provider: string; revision: number; host: string | null; session: string | null };
export type RoleRequest = { id: string; agent: string; role: QueueRole; requester: string; reason: string; created_at: string;
	state: "pending" | "approved" | "denied" | "superseded"; decided_by: string | null; decided_at: string | null; note: string | null };
// A role that the Principal chose for a chat before it used the queue.
export type RolePreset = { host: string; session: string; role: QueueRole; created_at: string };
export type QueueRoles = { actor: string; contract?: number; agents: QueueAgent[]; requests: RoleRequest[]; presets: RolePreset[] };
export type RoleChange = { requestId: string } & (
	| { kind: "set"; role: QueueRole; agent: string }
	| { kind: "preset"; role: QueueRole; host: string; session: string }
	| { kind: "approve"; request: string }
	| { kind: "deny"; request: string }
);
export type RoleResult = { ok: true } | { error: string; code: string };
