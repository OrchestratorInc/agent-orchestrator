// A new orchestrator's starting points, as desktop offers them
// (components/projectbots/orchestrator-objectives.ts): ready-made objectives,
// each with its own look, or one the person writes. Also how a new one is
// named and coloured so it doesn't clash with the machine's others.
import { DEFAULT_BOT_CHARACTER, parseBotLook, type BotCharacter, type BotColor } from "../../../shared/orchestrator/bot-look";

export type OrchestratorObjective = { id: string; title: string; subtitle: string; text: string; color: BotColor; character: BotCharacter };

export const ORCHESTRATOR_OBJECTIVES: readonly OrchestratorObjective[] = [
	{ id: "pr-reviewer", title: "PR Reviewer", subtitle: "Flags PRs that need your review", text: "Keep my PR review queue clear and tell me which reviews need me.", color: "violet", character: "listener" },
	{ id: "qa-engineer", title: "QA Engineer", subtitle: "Tests and records every PR", text: "Test every PR I open end to end, record the run, and report what passed or failed.", color: "teal", character: "tuner" },
	{ id: "security-engineer", title: "Security Engineer", subtitle: "Finds and triages real risks", text: "Scan my changes, flag real security risks, and propose fixes.", color: "lime", character: "drummer" },
	{ id: "latency-optimizer", title: "Latency Optimizer", subtitle: "Speeds up slow paths", text: "Find and fix the slowest paths in this app, with before and after numbers.", color: "amber", character: "trumpeter" },
	{ id: "cost-cutter", title: "Cost Cutter", subtitle: "Cuts your cloud bill", text: "Find cloud waste in this project and cut it once I agree.", color: "green", character: "guitarist" },
	{ id: "metric-optimizer", title: "Metric Optimizer", subtitle: "Optimizes any metric or goal", text: "Improve the metric I care about, one measured change at a time.", color: "pink", character: "pianist" },
	{ id: "ios-engineer", title: "iOS Engineer", subtitle: "Ships iOS features", text: "Build and ship iOS features for this app, with screenshots in each PR.", color: "blue", character: "singer" },
	{ id: "android-engineer", title: "Android Engineer", subtitle: "Ships Android features", text: "Build and ship Android features for this app, with screenshots in each PR.", color: "green", character: "crash" },
];

export const CHARACTER_NAMES: Record<BotCharacter, string> = {
	conductor: "Bandleader", drummer: "Drummer", trumpeter: "Trumpeter", listener: "Listener", arranger: "Arranger",
	singer: "Singer", pianist: "Pianist", guitarist: "Guitarist", tuner: "Tuner", crash: "Crash",
};

export const COLOR_NAMES: Record<BotColor, string> = {
	red: "Red", orange: "Orange", amber: "Amber", lime: "Lime", green: "Green", teal: "Teal", blue: "Blue", violet: "Violet", pink: "Pink",
};

/** The daemon's cap on an objective, in UTF-8 bytes. */
export const ORCHESTRATOR_OBJECTIVE_MAX_BYTES = 16 * 1024;

export function objectiveTooLong(text: string): boolean {
	return new TextEncoder().encode(text.trim()).length > ORCHESTRATOR_OBJECTIVE_MAX_BYTES;
}

/** The daemon's cap on an objective's rules, in UTF-8 bytes. */
export const ORCHESTRATOR_OBJECTIVE_RULES_MAX_BYTES = 8 * 1024;

export function objectiveRulesTooLong(text: string): boolean {
	return new TextEncoder().encode(text.trim()).length > ORCHESTRATOR_OBJECTIVE_RULES_MAX_BYTES;
}

/** The order the daemon hands default colours out in, so new orchestrators continue it. */
const DEFAULT_COLOR_ORDER: readonly BotColor[] = ["blue", "green", "violet", "amber", "teal", "pink", "lime", "red"];

/** The first colour in that order no orchestrator shows yet; once all are used, they repeat. */
export function nextOrchestratorColor(used: readonly string[]): BotColor {
	const colors = new Set(used.map((token) => parseBotLook(token).color));
	return DEFAULT_COLOR_ORDER.find((color) => !colors.has(color)) ?? DEFAULT_COLOR_ORDER[used.length % DEFAULT_COLOR_ORDER.length];
}

/** "Orchestrator N" for the first N, from the count up, that no project or orchestrator is named. */
export function nextOrchestratorName(taken: readonly string[]): string {
	const names = new Set(taken.map((name) => name.trim().toLowerCase()));
	for (let n = taken.length + 1; ; n++) {
		const name = `Orchestrator ${n}`;
		if (!names.has(name.toLowerCase())) return name;
	}
}

/** `base`, or `base 2`, `base 3`… once a project or orchestrator has that name. */
export function uniqueOrchestratorName(base: string, taken: readonly string[]): string {
	const names = new Set(taken.map((name) => name.trim().toLowerCase()));
	if (!names.has(base.toLowerCase())) return base;
	for (let n = 2; ; n++) {
		const name = `${base} ${n}`;
		if (!names.has(name.toLowerCase())) return name;
	}
}

/** What a new orchestrator starts as: a template's name and look, or "Orchestrator N" in the next free colour. */
export function startingIdentity(objective: OrchestratorObjective | undefined, taken: readonly string[], usedLooks: readonly string[]): { name: string; color: BotColor; character: BotCharacter } {
	if (objective) return { name: uniqueOrchestratorName(objective.title, taken), color: objective.color, character: objective.character };
	return { name: nextOrchestratorName(taken), color: nextOrchestratorColor(usedLooks), character: DEFAULT_BOT_CHARACTER };
}

/**
 * Folders a new orchestrator's agents can work in: the machine's own projects'
 * folders first, then the git folders in its home folder, each once.
 */
export function repoCandidates(projects: readonly { name: string; path?: string }[], homeFolders: readonly { name: string; path: string; gitRepo: boolean }[]): { name: string; path: string }[] {
	const seen = new Set<string>();
	const out: { name: string; path: string }[] = [];
	const add = (name: string, path: string) => {
		const key = path.replace(/\/+$/, "");
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ name: name || key.split("/").pop() || key, path });
	};
	for (const project of projects) if (project.path) add(project.name, project.path);
	for (const folder of homeFolders) if (folder.gitRepo) add(folder.name, folder.path);
	return out;
}
