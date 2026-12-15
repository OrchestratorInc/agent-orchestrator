import { isSteer, isUserQueuePrompt, type ConversationItem } from "../../types/conversation";
import { automationOf } from "./AutomationMessage";
import { finalReply, isTaskTitleUpdate, isWorkerLead, needsYouNow, relayedVia, renamedTitle, workerUpdatesOf, type WorkerUpdate, type WorkerUpdateIndex } from "./WorkerUpdates";

const asksUser = (reply: string) => /[?？][*_)\]"'”’`」』）】》〉»›]*$/.test(reply);

export type TurnStanding = "yours" | "replaced" | "failed" | "up" | "background";

type Outcome = { state: string; usageLimit?: unknown; failureCode?: string };

export const accountFailure = ({ state, usageLimit, failureCode }: Outcome) => state === "failed" && Boolean(usageLimit || failureCode === "auth_required");

export const turnUpdates = (items: readonly ConversationItem[], carried: ReadonlyMap<string, readonly WorkerUpdate[]>) =>
	items.flatMap((item) => [...workerUpdatesOf(item), ...(carried.get(item.id) ?? [])]);

const isYours = (item: ConversationItem) =>
	isUserQueuePrompt(item) || relayedVia(item) !== null ||
	(item.kind === "activity" && ((isSteer(item) && !item.detail?.senderSessionId) || item.activityKind === "approval" || item.activityKind === "user_input"));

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
	if (asksUser(finalReply(items))) return "up";
	if (state === "failed") return accountFailure(outcome) ? "background" : "failed";
	return settled ? "background" : "up";
}

/**
 * A turn AO opened for an orchestrator rather than the user, that Orchestrator V2
 * keeps out of the chat: a report batch, a worker's message, a wake such as a due
 * follow-up or routine, or the task-naming prompt. One still shows when it needs
 * the user: an approval or question, a reply that asks something, a worker that
 * needs them, or a turn that failed on their account (sign-in or a usage limit).
 */
export function isWakeTurn(items: readonly ConversationItem[], outcome: Outcome | undefined, index: WorkerUpdateIndex | null, carried: ReadonlyMap<string, readonly WorkerUpdate[]>): boolean {
	const lead = items[0];
	if (lead?.kind !== "message" || lead.role !== "user" || items.some(isYours)) return false;
	if (!isWorkerLead(lead) && (lead.origin !== "automation" || lead.authoredByUser || lead.continuation || automationOf(lead) !== null)) return false;
	if (outcome && accountFailure(outcome)) return false;
	if (turnUpdates(items, carried).some((update) => needsYouNow(index, update))) return false;
	return !asksUser(finalReply(items));
}

/** Orchestrator V2: a tell or digest the daemon recorded for the user, shown in place of the wake turn that produced it. */
export const isOrchestratorMessage = (item: ConversationItem) =>
	item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "orchestrator_message";

/**
 * What Orchestrator V2 shows of a turn: all of the user's own turns, only the
 * message of a wake turn whose outcome told the user something, and nothing of
 * a wake turn that stayed silent or acted without a message.
 */
export function shownWakeItems(items: readonly ConversationItem[], outcome: Outcome | undefined, index: WorkerUpdateIndex | null, carried: ReadonlyMap<string, readonly WorkerUpdate[]>): readonly ConversationItem[] {
	if (!isWakeTurn(items, outcome, index, carried)) return items;
	return items.filter(isOrchestratorMessage);
}
