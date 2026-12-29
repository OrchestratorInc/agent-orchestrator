import type { AppSymbolName } from "../symbols";

export type ProjectWords = {
	kind: "project" | "orchestrator";
	one: string;
	many: string;
	One: string;
	Many: string;
	symbol: Extract<AppSymbolName, "projects" | "orchestrators">;
};

export const PROJECT_WORDS: ProjectWords = { kind: "project", one: "project", many: "projects", One: "Project", Many: "Projects", symbol: "projects" };
export const ORCHESTRATOR_WORDS: ProjectWords = { kind: "orchestrator", one: "orchestrator", many: "orchestrators", One: "Orchestrator", Many: "Orchestrators", symbol: "orchestrators" };
