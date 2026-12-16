import { isSteer, isUserQueuePrompt, type ConversationItem } from "../../types/conversation";
import { automationOf } from "./AutomationMessage";
import { finalReply, isTaskTitleUpdate, isWorkerLead, needsYouNow, relayedVia, renamedTitle, workerUpdatesOf, type WorkerUpdate, type WorkerUpdateIndex } from "./WorkerUpdates";

export type TurnStanding = "yours" | "replaced" | "failed" | "up" | "background";

type Outcome = { state: string; usageLimit?: unknown; failureCode?: string };

export const accountFailure = ({ state, usageLimit, failureCode }: Outcome) => state === "failed" && Boolean(usageLimit || failureCode === "auth_required");

export const turnUpdates = (items: readonly ConversationItem[], carried: ReadonlyMap<string, readonly WorkerUpdate[]>) =>
	items.flatMap((item) => [...workerUpdatesOf(item), ...(carried.get(item.id) ?? [])]);

const isYours = (item: ConversationItem) =>
	isUserQueuePrompt(item) || relayedVia(item) !== null ||
	(item.kind === "activity" && ((isSteer(item) && !item.detail?.senderSessionId) || item.activityKind === "approval" || item.activityKind === "user_input"));

// A question anywhere in the reply: "?" closing a sentence, or "？" anywhere, since CJK text runs on without a space.
const QUESTION = /\?[*_)\]"'”’`」』）】》〉»›]*(?=\s|$)|？/;
// Longer than this, a reply is written for the user rather than a note on the report.
const NOTE_LENGTH = 280;

/**
 * Whether the orchestrator's reply to a report is written to the user: it asks
 * something, even mid-reply, runs to several paragraphs, or is longer than a note.
 * Folded, only its first sentence would show, greyed under the worker's row. Code
 * and link targets don't count; a one-line note on what it did still folds.
 */
function addressesUser(reply: string): boolean {
	const prose = reply.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
	return QUESTION.test(prose) || /\n\s*\n/.test(prose) || prose.length > NOTE_LENGTH;
}

export function turnStanding(items: readonly ConversationItem[], outcome: Outcome, index: WorkerUpdateIndex | null, carried: ReadonlyMap<string, readonly WorkerUpdate[]>): TurnStanding {
	const { state } = outcome;
	const lead = items[0];
	if (!lead || items.some(isYours)) return "yours";
	const automation = lead.kind === "message" && lead.role === "user" ? automationOf(lead) : null;
	const settled = state === "completed" || state === "recovered";
	if (automation?.kind === "notice" && automation.notice === "orchestratorReplaced") return settled ? "replaced" : "up";
	if (lead.kind !== "message" || !isWorkerLead(lead) || (isTaskTitleUpdate(lead) && !renamedTitle(items))) return "yours";
	if (items.some((item) => item !== lead && item.kind === "message" && item.role === "user" && !isWorkerLead(item))) return "up";
	if (turnUpdates(items, carried).some((update) => needsYouNow(index, update))) return "up";
	if (addressesUser(finalReply(items))) return "up";
	if (state === "failed") return accountFailure(outcome) ? "background" : "failed";
	return settled ? "background" : "up";
}
