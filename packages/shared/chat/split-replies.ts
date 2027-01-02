import { commandIntent } from "./activity-step";
import { mcpToolName } from "./mcp-tool";
import type { StepActivity } from "./step-activity";

type Item = { id: string; turnId?: string; sequence: number } & (
	| { kind: "message"; role: string; text: string }
	| ({ kind: "activity" } & StepActivity)
);

function isReply(item: Item): item is Extract<Item, { kind: "message" }> {
	return item.kind === "message" && item.role === "assistant" && item.text.trim() !== "";
}

const ANSWER_MIN_LENGTH = 500;
const CLOSING_MAX_LENGTH = 240;
const MAX_STEPS_AFTER_ANSWER = 1;

type Reply = { start: number; length: number; steps: number; answerStart?: number };

/** Orchestrator's own commands, such as `ao report`, are bookkeeping rather than work. */
function workSteps(activity: StepActivity): number {
	if (activity.activityKind === "file_change") return Infinity;
	if (activity.detail?.parentProviderItemId) return 0;
	if (activity.activityKind === "command") {
		const { program, writes } = commandIntent(activity.detail?.command ?? activity.summary);
		return writes ? Infinity : program === "ao" ? 0 : 1;
	}
	return activity.activityKind === "mcp_tool" && mcpToolName(activity).server !== "ao" ? 1 : 0;
}

/** Long text followed by a file edit or more than one step is usually a plan, not the answer. */
export function indexSplitReplies(items: readonly Item[]) {
	const starts = new Map<string, number>();
	const lastReplies = new Map<string, Reply>();
	let previousReply: Item | undefined;
	let reasoning = false;
	for (const item of items) {
		if (item.kind === "activity" && item.activityKind === "reasoning" && item.turnId === previousReply?.turnId &&
			!item.detail?.parentProviderItemId && !item.detail?.providerToolName && !item.detail?.toolKind && !item.detail?.input) {
			reasoning = true;
			continue;
		}
		if (item.turnId && isReply(item)) {
			const earlier = lastReplies.get(item.turnId);
			const length = item.text.trim().length;
			const reply: Reply = reasoning && earlier && previousReply?.turnId === item.turnId
				? { ...earlier, length: earlier.length + length }
				: { start: item.sequence, length, steps: 0, answerStart: earlier && earlier.length >= ANSWER_MIN_LENGTH ? earlier.start : undefined };
			lastReplies.set(item.turnId, reply);
			const start = reply.length <= CLOSING_MAX_LENGTH ? reply.answerStart ?? reply.start : reply.start;
			if (start !== item.sequence) starts.set(item.id, start);
			previousReply = item;
		} else {
			const earlier = item.turnId ? lastReplies.get(item.turnId) : undefined;
			if (item.turnId && earlier && earlier.length >= ANSWER_MIN_LENGTH && item.kind === "activity") {
				earlier.steps += workSteps(item);
				if (earlier.steps > MAX_STEPS_AFTER_ANSWER) lastReplies.delete(item.turnId);
			}
			previousReply = undefined;
		}
		reasoning = false;
	}
	return function replyStartFor(group: readonly Item[]): number | undefined {
		if (!starts.size) return undefined;
		for (let index = group.length - 1; index >= 0; index--) {
			const item = group[index]!;
			if (isReply(item)) return starts.get(item.id);
		}
		return undefined;
	};
}
