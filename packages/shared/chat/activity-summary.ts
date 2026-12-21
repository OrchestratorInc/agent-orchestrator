/**
 * How a step and a run of steps read in a chat: the verb and target a row shows,
 * the tense it is in, and the one line a run of tool calls folds into.
 *
 * Pure wording over `StepActivity`, so the desktop timeline and the phone say the
 * same thing about the same work. Drawing (icons, chips, motion) stays with each
 * surface; `StepIcon` names the mark and each surface picks its own glyph.
 */

import { commandCategory } from "./activity-command";
export { isFailedCall } from "./activity-command";
import { activityCommandStep, activityToolStep, isExploratoryTool, pastTenseHoldsOnFailure, type CommandStep, type StepIcon } from "./activity-step";
import { aoToolView, formatMcpToolDisplay, isCanvasActivity, summarizeCanvasRun, type McpIconKind } from "./mcp-tool";
import type { StepActivity } from "./step-activity";

export type StepFile = { path: string; oldPath?: string; status?: string; additions: number; deletions: number };

/** The files a file_change touched; bare paths (an auto review's) are not file changes. */
export function stepFiles(activity: StepActivity): StepFile[] {
	const files = activity.detail?.files;
	if (!Array.isArray(files)) return [];
	return files.flatMap((file): StepFile[] => {
		if (!file || typeof file !== "object") return [];
		const record = file as Record<string, unknown>;
		if (typeof record.path !== "string") return [];
		return [{
			path: record.path,
			oldPath: typeof record.oldPath === "string" ? record.oldPath : undefined,
			status: typeof record.status === "string" ? record.status : undefined,
			additions: typeof record.additions === "number" ? record.additions : 0,
			deletions: typeof record.deletions === "number" ? record.deletions : 0,
		}];
	});
}

/**
 * A step still under way. Claude Code reports a tool call as pending and then done,
 * with nothing in between, so a pending step is in progress too: "Reading a.ts",
 * not "Read a.ts".
 */
export function stepInProgress(activity: StepActivity): boolean {
	return activity.status === "running" || activity.status === "pending";
}

/**
 * Which form of a step's label to show. In progress reads in the present tense, and
 * so does a step that failed or stopped when its past tense would claim the result:
 * "Deleting build  failed", not "Deleted build  failed". "Ran tests  exit 1" is true
 * as it stands. `step` is absent for a file edit, whose past tense always claims it.
 */
export function stepTense(activity: StepActivity, step?: CommandStep): "live" | "done" {
	if (stepInProgress(activity)) return "live";
	const unfinished = activity.status === "failed" || activity.status === "cancelled" || activity.status === "recovered";
	return unfinished && !(step && pastTenseHoldsOnFailure(step)) ? "live" : "done";
}

export function fileChangeVerb(status: string | undefined): string {
	switch (status) {
		case "added": return "Created";
		case "deleted": return "Deleted";
		case "renamed": return "Renamed";
		default: return "Edited";
	}
}

export function liveFileChangeVerb(status: string | undefined): string {
	switch (status) {
		case "added": return "Creating";
		case "deleted": return "Deleting";
		case "renamed": return "Renaming";
		default: return "Editing";
	}
}

export function fileChangeIcon(status: string | undefined): StepIcon {
	switch (status) {
		case "added": return "file-new";
		case "deleted": return "delete";
		case "renamed": return "move";
		default: return "write";
	}
}

export function fileBasename(path: string): string {
	// Either separator, so a Windows path ("C:\\repo\\main.ts") names its file too.
	const trimmed = path.replace(/[\\/]+$/, "");
	return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || path;
}

/** A step as a row names it: what happened, then what it happened to. */
export type StepLabel = {
	verb: string;
	/** Domain chip before the target, from a `site:` web search. */
	site?: string;
	target?: string;
	/** The whole target when `target` is shortened. */
	targetTitle?: string;
	/** Items the target left out ("+3"). */
	extraCount?: number;
	icon?: StepIcon;
	/** The MCP server a tool call went to, as people know it ("Linear"). */
	server?: string;
	/** One of Orchestrator's own tools. */
	orchestrator?: boolean;
};

function mcpIcon(kind: McpIconKind): StepIcon {
	return kind === "edit" ? "write" : kind;
}

function fromStep(activity: StepActivity, step: CommandStep): StepLabel {
	return {
		verb: step[stepTense(activity, step)],
		site: step.site,
		target: step.target,
		targetTitle: step.targetTitle ?? step.target,
		extraCount: step.extraCount,
		icon: step.icon,
	};
}

/**
 * The verb and target for a command, an edit or a tool call, in the tense its
 * status calls for. Undefined for kinds that are not steps (messages, approvals,
 * system rows), which keep their own presentation.
 */
export function activityStepLabel(activity: StepActivity): StepLabel | undefined {
	if (activity.activityKind === "command") return fromStep(activity, activityCommandStep(activity));
	if (activity.activityKind === "file_change") {
		const files = stepFiles(activity);
		const tense = stepTense(activity);
		if (files.length === 1) {
			const file = files[0]!;
			const status = file.status ?? "modified";
			return {
				verb: tense === "live" ? liveFileChangeVerb(status) : fileChangeVerb(status),
				target: fileBasename(file.path),
				targetTitle: file.oldPath ? `${file.oldPath} → ${file.path}` : file.path,
				icon: fileChangeIcon(status),
			};
		}
		// The provider sums up an edit of several files once it is done ("Edited 3 files");
		// while it is under way, the row says so itself.
		if (files.length > 1 && tense === "live") {
			const statuses = new Set(files.map((file) => file.status ?? "modified"));
			const verb = statuses.size === 1 ? liveFileChangeVerb([...statuses][0]) : "Editing";
			return { verb: `${verb} ${files.length} files`, icon: "write" };
		}
		return { verb: activity.summary || `Changed ${files.length} ${files.length === 1 ? "file" : "files"}`, icon: "write" };
	}
	if (activity.activityKind === "mcp_tool") {
		const ao = aoToolView(activity);
		if (ao) return { verb: ao.label, icon: "tool", orchestrator: true };
		const step = activityToolStep(activity);
		if (step) return fromStep(activity, step);
		const display = formatMcpToolDisplay(activity);
		return {
			verb: display.label || (stepInProgress(activity) ? "Using a tool" : "Used a tool"),
			target: display.target,
			targetTitle: display.targetTitle,
			server: display.serverLabel,
			icon: mcpIcon(display.iconKind),
		};
	}
	if (activity.activityKind === "reasoning") return { verb: stepInProgress(activity) ? "Thinking" : "Thought" };
	return undefined;
}

/**
 * What a live row says the agent is doing right now, in the words its own row
 * uses: "Reading a.ts" while it runs, "Read a.ts" for the moment it lingers.
 */
export function liveStepText(activity: StepActivity): string {
	const label = activityStepLabel(activity);
	if (!label) return activity.summary;
	return [label.verb, label.site, label.target, label.extraCount ? `+${label.extraCount}` : undefined]
		.filter(Boolean)
		.join(" ");
}

/** A completed shell command that reported an ordinary non-zero process exit. */
export function nonzeroExit(activity: StepActivity): number | undefined {
	const exitCode = activity.detail?.exitCode;
	return activity.activityKind === "command" && activity.status === "failed" && typeof exitCode === "number" && exitCode !== 0
		? exitCode
		: undefined;
}

/* -------------------------------------------------------------------------- */
/* runs                                                                        */
/* -------------------------------------------------------------------------- */

export type RunSummaryOptions<T extends StepActivity> = {
	/** How the surface words Orchestrator's own actions ("Spawned 2 agents"). */
	summarizeActions?: (actions: T[]) => string;
};

function defaultActions(actions: readonly StepActivity[]): string {
	return `Performed ${actions.length} ${actions.length === 1 ? "action" : "actions"}`;
}

function step(activity: StepActivity): CommandStep | undefined {
	return activity.activityKind === "command"
		? activityCommandStep(activity)
		: activity.activityKind === "mcp_tool" ? activityToolStep(activity) : undefined;
}

/**
 * A run that only looked around, counted by what it looked at:
 * "Read 4 files · Searched for 2 patterns". Undefined once any step did anything else.
 */
export function summarizeExploration(activities: readonly StepActivity[]): string | undefined {
	if (activities.length === 0) return undefined;
	const counts = new Map<string, number>();
	for (const activity of activities) {
		const named = step(activity);
		if (!named) return undefined;
		let kind: string;
		let count = 1;
		switch (named.done) {
			case "Read":
			case "Read file":
				kind = "read";
				break;
			case "Listed":
			case "Listed files":
				kind = "list";
				break;
			case "Searched for":
			case "Searched files":
				kind = named.target ? "search-pattern" : "search";
				break;
			case "Found files":
				kind = named.target ? "find-pattern" : "find";
				break;
			case "Searched":
				if (named.icon !== "web") return undefined;
				kind = "web-search";
				break;
			case "Searched the web":
			case "Searched the web for":
				kind = "web-search";
				break;
			case "Fetched":
				kind = "fetch";
				break;
			default: {
				const read = /^Read (\d+) files$/.exec(named.done);
				if (!read) return undefined;
				kind = "read";
				count = Number(read[1]);
			}
		}
		counts.set(kind, (counts.get(kind) ?? 0) + count);
	}
	return [...counts].map(([kind, count]) => {
		switch (kind) {
			case "read": return `Read ${count} ${count === 1 ? "file" : "files"}`;
			case "list": return count === 1 ? "Listed files" : `Listed files ${count} times`;
			case "search-pattern": return `Searched for ${count} ${count === 1 ? "pattern" : "patterns"}`;
			case "search": return count === 1 ? "Searched files" : `Searched files ${count} times`;
			case "find-pattern": return `Found files matching ${count} ${count === 1 ? "pattern" : "patterns"}`;
			case "find": return count === 1 ? "Found files" : `Found files ${count} times`;
			case "web-search": return count === 1 ? "Searched the web" : `Searched the web ${count} times`;
			case "fetch": return `Fetched ${count} ${count === 1 ? "page" : "pages"}`;
			default: return "";
		}
	}).join(" · ");
}

/** The one line a run of tool calls folds into. */
export function summarizeRun<T extends StepActivity>(activities: T[], options: RunSummaryOptions<T> = {}): string {
	const summarizeActions = options.summarizeActions ?? defaultActions;
	const canvas = summarizeCanvasRun(activities);
	if (canvas) return canvas;
	let toolCalls = 0;
	let changedFiles = 0;
	let exploratory = true;
	let hasPlan = false;
	const actions: T[] = [];

	for (const activity of activities) {
		if (activity.activityKind === "plan") {
			hasPlan = true;
			continue;
		}
		if (activity.activityKind === "ao_action") {
			actions.push(activity);
			exploratory = false;
			continue;
		}
		toolCalls += 1;
		const category = commandCategory(activity.detail?.command ?? activity.summary);
		if (activity.activityKind === "file_change") {
			changedFiles += Math.max(1, stepFiles(activity).length);
			exploratory = false;
		} else if (
			!isExploratoryTool(activity) &&
			(activity.activityKind !== "command" || (category !== "read" && category !== "search"))
		) {
			exploratory = false;
		}
	}

	if (toolCalls === 0) {
		if (actions.length > 0) return summarizeActions(actions);
		return hasPlan ? "Updated plan" : `${activities.length} steps`;
	}
	if (actions.length === 0 && changedFiles === 0 && !hasPlan) {
		const exploration = summarizeExploration(activities);
		if (exploration) return exploration;
	}
	const label = `${exploratory ? "Explored" : "Ran"} ${toolCalls} ${toolCalls === 1 ? "tool call" : "tool calls"}`;
	const details = [
		changedFiles > 0 ? `${changedFiles} ${changedFiles === 1 ? "file changed" : "files changed"}` : undefined,
		actions.length > 0 ? summarizeActions(actions) : undefined,
		hasPlan ? "updated plan" : undefined,
	].filter(Boolean);
	return details.length ? `${label} · ${details.join(" · ")}` : label;
}

/** The line for one subgroup of an opened run: "Changed 3 files", "Read 2 files". */
export function summarizeSubgroup<T extends StepActivity>(activities: T[], options: RunSummaryOptions<T> = {}): string {
	const first = activities[0];
	if (!first) return "Related calls";
	const exploration = summarizeExploration(activities);
	if (exploration) return exploration;
	if (first.activityKind === "file_change") {
		const files = activities.reduce((count, activity) => count + Math.max(1, stepFiles(activity).length), 0);
		return `Changed ${files} ${files === 1 ? "file" : "files"}`;
	}
	if (first.activityKind === "mcp_tool") {
		const canvas = summarizeCanvasRun(activities);
		if (canvas) return canvas;
		const verb = activities.every(isExploratoryTool) ? "Explored" : "Used";
		return `${verb} ${activities.length} ${activities.length === 1 ? "tool call" : "tool calls"}`;
	}
	if (first.activityKind === "auto_review") {
		return `Checked ${activities.length} ${activities.length === 1 ? "decision" : "decisions"}`;
	}
	if (first.activityKind === "ao_action") return (options.summarizeActions ?? defaultActions)(activities);
	if (first.activityKind === "plan") return "Updated plan";
	const category = commandCategory(first.detail?.command ?? first.summary);
	const verb = category === "read" || category === "search" ? "Explored" : "Ran";
	return `${verb} ${activities.length} ${activities.length === 1 ? "tool call" : "tool calls"}`;
}

/** What makes two neighbouring steps in an opened run belong to one subgroup. */
export function activityGroupKey(activity: StepActivity): string {
	const parentSuffix = activity.detail?.parentProviderItemId ? ":nested" : "";
	if (activity.activityKind === "command") {
		return `command:${commandCategory(activity.detail?.command ?? activity.summary)}${parentSuffix}`;
	}
	if (activity.activityKind === "mcp_tool") {
		if (isCanvasActivity(activity)) return `mcp_tool:canvas${parentSuffix}`;
		return `mcp_tool:${activityToolStep(activity)?.icon ?? "other"}${parentSuffix}`;
	}
	if (activity.activityKind === "ao_action") {
		const action = (activity.detail as Record<string, unknown> | undefined)?.action;
		return `ao_action:${typeof action === "string" && action ? action : "unknown"}${parentSuffix}`;
	}
	return `${activity.activityKind}${parentSuffix}`;
}

/** Neighbouring steps of one kind, in order. */
export function groupSimilarActivities<T extends StepActivity>(activities: readonly T[]): T[][] {
	const groups: { key: string; activities: T[] }[] = [];
	for (const activity of activities) {
		const key = activityGroupKey(activity);
		const previous = groups[groups.length - 1];
		if (previous?.key === key) previous.activities.push(activity);
		else groups.push({ key, activities: [activity] });
	}
	return groups.map((group) => group.activities);
}

/**
 * The label two finished commands must share to show as one row ("Checked the
 * browser console" twice), or undefined. Opening the row still lists every call.
 */
export function repeatableLabel(activity: StepActivity): string | undefined {
	if (activity.activityKind !== "command" || activity.status !== "completed") return undefined;
	const named = activityCommandStep(activity);
	return [named.done, named.site, named.target].filter(Boolean).join(" ");
}

export type RunKind = "edit" | "execute" | "read" | "search" | "fetch" | "other";

/** Ties go to the kind that changed or ran something before the kinds that looked. */
const RUN_KIND_ORDER: RunKind[] = ["edit", "execute", "read", "search", "fetch", "other"];

/** What a step did, for its run's mark. */
export function runKind(activity: StepActivity): RunKind | undefined {
	if (activity.activityKind === "file_change") return "edit";
	if (activity.activityKind === "plan" || activity.activityKind === "reasoning") return undefined;
	const named = step(activity);
	if (!named) return "other";
	switch (named.icon) {
		case "read": return "read";
		case "search": case "find": case "list": return "search";
		case "write": case "file-new": return "edit";
		case "web": return "fetch";
		default: return activity.activityKind === "command" ? "execute" : "other";
	}
}

/** The mark for a run: the kind of step it holds most of. */
export function runMark(activities: readonly StepActivity[]): RunKind {
	const counts = new Map<RunKind, number>();
	for (const activity of activities) {
		const kind = runKind(activity);
		if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
	}
	let most: RunKind = "other";
	let top = 0;
	for (const kind of RUN_KIND_ORDER) {
		const count = counts.get(kind) ?? 0;
		if (count > top) {
			most = kind;
			top = count;
		}
	}
	return most;
}
