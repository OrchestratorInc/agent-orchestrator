import { stepInProgress } from "../../../shared/chat/activity-summary";
import { aoToolView } from "../../../shared/chat/mcp-tool";
import type { ConversationActivity, ConversationItem } from "./types";

/**
 * How long a step stays on the live row once it shows there. Claude Code reports
 * most tool calls as pending and then done, with nothing in between, and a quick
 * one is done within a second. Without a floor the live row would never name it.
 */
export const LIVE_STEP_MIN_MS = 900;

/** What the live row remembers across renders of one turn. */
export type LiveStepMemory = {
	shownAt: Map<string, number>;
	waited: Set<string>;
	startedAt: Map<string, string>;
	doneAtMount?: Set<string>;
};

export function newLiveStepMemory(): LiveStepMemory {
	return { shownAt: new Map(), waited: new Set(), startedAt: new Map() };
}

/**
 * Steps the live row can name: commands, edits and tool calls. Orchestrator's own
 * tools answer the agent, so they keep their row.
 */
export function isLiveStepKind(activity: ConversationActivity): boolean {
	if (activity.activityKind === "mcp_tool") return !aoToolView(activity);
	return activity.activityKind === "command" || activity.activityKind === "file_change";
}

export type LiveStep = {
	/** The step the live row names in place of its own row. */
	step?: ConversationActivity;
	/** When the step started, for its own timer. */
	stepStartedAt?: string;
	/** Pending steps queued behind one still running: hidden until they start. */
	waiting: Set<string>;
	/** A finished step is held on the row until this time, then moves up. */
	holdUntil?: number;
};

/**
 * The step the live row names: the newest step running, or pending while nothing
 * waits on the reader. A pending step right behind an unfinished one may not have
 * started, so it is `waiting` and stays hidden. Once nothing is in progress, the
 * newest step stays on the row until it has had LIVE_STEP_MIN_MS there, so each
 * step shows beside the loader before it moves up. Only a completed step stays: a
 * failed or stopped one goes straight to its row, which says so. A step already
 * done when the turn was opened never comes back to the row, and a step in a
 * subagent's tree keeps its row so the tree stays whole.
 */
export function pickLiveStep(items: readonly ConversationItem[], options: { live: boolean; blocked: boolean }, memory: LiveStepMemory, now: number): LiveStep {
	const parents = new Set<string>();
	for (const item of items) {
		if (item.kind === "activity" && item.detail?.parentProviderItemId) parents.add(item.detail.parentProviderItemId);
	}
	const steps = options.live
		? items.filter((item): item is ConversationActivity =>
			item.kind === "activity" &&
			isLiveStepKind(item) &&
			!item.detail?.parentProviderItemId &&
			!(item.providerItemId && parents.has(item.providerItemId)))
		: [];
	memory.doneAtMount ??= new Set(steps.filter((step) => !stepInProgress(step)).map((step) => step.id));

	const waiting = new Set<string>();
	for (const [index, step] of steps.entries()) {
		if (!stepInProgress(step)) continue;
		const behind = index > 0 && stepInProgress(steps[index - 1]!);
		if (behind && step.status === "pending") {
			waiting.add(step.id);
			memory.waited.add(step.id);
		} else if (memory.waited.delete(step.id) && !behind) {
			memory.startedAt.set(step.id, new Date(now).toISOString());
		}
	}
	let step: ConversationActivity | undefined;
	for (let index = steps.length - 1; index >= 0; index -= 1) {
		const candidate = steps[index]!;
		if (candidate.status === "running" || (candidate.status === "pending" && !options.blocked && !waiting.has(candidate.id))) {
			step = candidate;
			break;
		}
	}
	const latest = steps[steps.length - 1];
	if (!step && latest?.status === "completed" && !memory.doneAtMount.has(latest.id)) {
		const shownAt = memory.shownAt.get(latest.id);
		if (shownAt === undefined || now - shownAt < LIVE_STEP_MIN_MS) step = latest;
	}
	if (step && !memory.shownAt.has(step.id)) memory.shownAt.set(step.id, now);
	const holdUntil = step && !stepInProgress(step) ? (memory.shownAt.get(step.id) ?? now) + LIVE_STEP_MIN_MS : undefined;
	return { step, stepStartedAt: step && (memory.startedAt.get(step.id) ?? step.createdAt), waiting, holdUntil };
}

/** The turn waits on the reader: a decision or an answer it asked for. */
export function waitsOnReader(items: readonly ConversationItem[]): boolean {
	return items.some((item) => item.kind === "activity" && (item.activityKind === "approval" || (item.activityKind === "user_input" && !item.detail?.inputAsync)) && item.status === "pending");
}
