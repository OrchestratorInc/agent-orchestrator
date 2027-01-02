export type OrchestratorTextField = "objective" | "instructions";

/** Without text, the editor reads the stored one first. */
type Handoff = { text?: string; onStored(text: string): void };

const handoffs = new Map<string, Handoff>();
let count = 0;

/** The editor's route, carrying the text the page already shows and a way to show what is stored. */
export function orchestratorTextRoute(target: { projectId: string; hostId: string; field: OrchestratorTextField }, handoff: Handoff) {
	const handoffKey = `text-${++count}`;
	handoffs.set(handoffKey, handoff);
	return { pathname: "/orchestrator/text/[projectId]" as const, params: { ...target, handoffKey } };
}

export function textHandoff(key: string | undefined): Handoff | undefined {
	return key ? handoffs.get(key) : undefined;
}

export function dropTextHandoff(key: string | undefined): void {
	if (key) handoffs.delete(key);
}
