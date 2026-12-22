import { isSteer, isUserQueuePrompt, type ConversationActivity, type ConversationItem } from "../../types/conversation";
import { automationOf } from "./AutomationMessage";
import { isOrchestratorGreetingNote } from "./orchestratorGreeting";
import { finalReply, isTaskTitleUpdate, isWorkerLead, needsYouNow, relayedVia, renamedTitle, workerUpdatesOf, type WorkerUpdate, type WorkerUpdateIndex } from "./WorkerUpdates";

/** The sender AO Cloud names on a pull request's feedback. */
export const CLOUD_PULL_REQUEST_SENDER = "GitHub";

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

const oneSpaced = (text: string) => text.replace(/\s+/g, " ").trim();

const trimmedTells = new WeakMap<ConversationActivity, ConversationActivity>();

/**
 * A tell without what the turn's replies already say, or null when they say all
 * of it. The daemon splits the reply into the tell's text and detail and puts
 * routine results after them, so only the parts it opens with can repeat. Only
 * the tell is trimmed: a held one can come from another turn, and the replies
 * here may say more than it does.
 */
function tellBeyondReplies(item: ConversationItem, replies: readonly string[]): ConversationItem | null {
	const message = item.kind === "activity" && isOrchestratorMessage(item) ? item.detail?.orchestratorMessage : undefined;
	if (item.kind !== "activity" || message?.kind !== "tell") return item;
	const said = (part: string) => replies.some((reply) => reply.includes(oneSpaced(part)));
	if (!said(message.text.replace(/…$/, ""))) return item;
	const { detail = "", ...headline } = message;
	const parts = detail.split("\n\n");
	const from = parts.findIndex((part) => !said(part));
	if (from < 0) return null;
	const text = parts.slice(from).join("\n\n");
	const cached = trimmedTells.get(item);
	if (cached?.detail?.orchestratorMessage?.text === text) return cached;
	const trimmed = { ...item, detail: { ...item.detail, orchestratorMessage: { ...headline, text } } };
	trimmedTells.set(item, trimmed);
	return trimmed;
}

/** A message AO wrote to open a turn for the orchestrator: a wake, a report batch or a worker's message. */
export function isDaemonLead(lead: ConversationItem | undefined): boolean {
	if (lead?.kind !== "message" || lead.role !== "user") return false;
	// A new orchestrator's kickoff opens a turn whose replies are its hello, meant to show.
	if (isOrchestratorGreetingNote(lead)) return false;
	// AO Cloud sends all pull request feedback as GitHub, some without the
	// event it reports (CI passing): it shows as it is, as the event does.
	if (lead.origin === "automation" && lead.senderLabel === CLOUD_PULL_REQUEST_SENDER) return false;
	return isWorkerLead(lead) || (lead.origin === "automation" && !lead.authoredByUser && !lead.continuation && automationOf(lead) === null);
}

/**
 * The turns AO opened, read from a chat's items before any view drops their
 * opening message: a bot chat hides AO's prompts, which would otherwise make a
 * wake turn read as the user's.
 */
export function daemonTurnIds(items: readonly ConversationItem[]): ReadonlySet<string> {
	const seen = new Set<string>();
	const daemon = new Set<string>();
	for (const item of items) {
		if (!item.turnId || seen.has(item.turnId)) continue;
		seen.add(item.turnId);
		if (isDaemonLead(item)) daemon.add(item.turnId);
	}
	return daemon;
}

/**
 * What Orchestrator V2 shows of a turn: all of the user's own turns, and of a
 * turn AO opened only the tell or digest its outcome sent the user. The
 * orchestrator's own reply text in a wake never shows: what reaches the user
 * passes through its outcome. An approval, a question or a turn that failed on
 * the user's account still shows whole, less what its tell repeats of its reply.
 */
export function shownWakeItems(items: readonly ConversationItem[], outcome: Outcome | undefined, daemonTurns: ReadonlySet<string>): readonly ConversationItem[] {
	const turnId = items.find((item) => item.turnId)?.turnId;
	if (!turnId || !daemonTurns.has(turnId)) return items;
	if (!items.some(isYours) && !(outcome && accountFailure(outcome))) return items.filter(isOrchestratorMessage);
	const replies = items.flatMap((item) => (item.kind === "message" && item.role === "assistant" ? [oneSpaced(item.text)] : []));
	const shown = items.flatMap((item) => tellBeyondReplies(item, replies) ?? []);
	return shown.length === items.length && shown.every((item, index) => item === items[index]) ? items : shown;
}
