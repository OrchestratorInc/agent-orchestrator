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

/** Orchestrator V2: a tell or digest the daemon recorded for the user, shown in place of the wake turn that produced it. */
export const isOrchestratorMessage = (item: ConversationItem) =>
	item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "orchestrator_message";

/** A turn AO opened, not the user, that asks nothing of them in the chat and did not fail on their account. */
function isDaemonTurn(items: readonly ConversationItem[], outcome: Outcome | undefined): boolean {
	const lead = items[0];
	if (lead?.kind !== "message" || lead.role !== "user" || items.some(isYours)) return false;
	if (!isWorkerLead(lead) && (lead.origin !== "automation" || lead.authoredByUser || lead.continuation || automationOf(lead) !== null)) return false;
	return !(outcome && accountFailure(outcome));
}

/**
 * What Orchestrator V2 shows of a turn: all of the user's own turns, and of a
 * turn AO opened only the tell or digest its outcome sent the user. The
 * orchestrator's own reply text in a wake never shows: what reaches the user
 * passes through its outcome.
 */
export function shownWakeItems(items: readonly ConversationItem[], outcome: Outcome | undefined): readonly ConversationItem[] {
	if (!isDaemonTurn(items, outcome)) return items;
	return items.filter(isOrchestratorMessage);
}
