import { isSteer, isUserQueuePrompt, type ConversationItem, type ConversationPlan, type ConversationTurn } from "../../types/conversation";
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

/**
 * Whether a turn the orchestrator settled stays in view or folds into the
 * background line. `plan` is the checklist the turn shows: a worker's report
 * often ticks off the user's plan, so a turn that shows one stays in view.
 */
export function turnStanding(items: readonly ConversationItem[], outcome: Outcome, index: WorkerUpdateIndex | null, carried: ReadonlyMap<string, readonly WorkerUpdate[]>, plan?: { steps: readonly unknown[] }): TurnStanding {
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
	if (plan?.steps.length) return "up";
	if (state === "failed") return accountFailure(outcome) ? "background" : "failed";
	return settled ? "background" : "up";
}

/** Orchestrator V2: a tell or digest the daemon recorded for the user, shown in place of the wake turn that produced it. */
export const isOrchestratorMessage = (item: ConversationItem) =>
	item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "orchestrator_message";

/** A message AO wrote to open a turn for the orchestrator: a wake, a report batch or a worker's message. */
function isDaemonLead(lead: ConversationItem | undefined): boolean {
	if (lead?.kind !== "message" || lead.role !== "user") return false;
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
 * the user's account still shows whole.
 */
export function shownWakeItems(items: readonly ConversationItem[], outcome: Outcome | undefined, daemonTurns: ReadonlySet<string>): readonly ConversationItem[] {
	const turnId = items.find((item) => item.turnId)?.turnId;
	if (!turnId || !daemonTurns.has(turnId) || items.some(isYours) || (outcome && accountFailure(outcome))) return items;
	return items.filter(isOrchestratorMessage);
}

/**
 * What a turn planned, out of a list the agent keeps across turns.
 *
 * Claude re-sends its whole task list into every turn that touches it, so a new
 * prompt's list opens with the steps the last prompt already finished. Those are
 * the earlier turn's work, and its own plan shows them. Each turn keeps the rest:
 * the steps it added, and any it inherited unfinished. A turn that only re-sent
 * finished steps planned nothing of its own.
 *
 * Matched by count, not by text alone: prompts reuse step names ("Print the
 * file"), and each step the earlier turn finished accounts for one copy only, so
 * a later turn's own step of the same name stays. A step the daemon marks worked
 * stays too: this turn reopened and finished it again, which the final copies
 * alone cannot show.
 */
export function turnOwnPlan(plan: ConversationPlan, previous: ConversationPlan | undefined): ConversationPlan | undefined {
	if (!previous) return plan;
	const finishedBefore = new Map<string, number>();
	for (const step of previous.steps) {
		if (step.status === "completed") finishedBefore.set(step.text, (finishedBefore.get(step.text) ?? 0) + 1);
	}
	if (finishedBefore.size === 0) return plan;
	const steps = plan.steps.filter((step) => {
		const carried = step.status === "completed" ? finishedBefore.get(step.text) ?? 0 : 0;
		if (carried === 0) return true;
		// The carried copy either way; a reopened one still shows.
		finishedBefore.set(step.text, carried - 1);
		return Boolean(step.worked);
	});
	if (steps.length === plan.steps.length) return plan;
	return steps.length ? { ...plan, steps } : undefined;
}

/**
 * The plan each turn shows, by turn id, for turns the chat would draw from
 * `turns` alone: a list kept across turns loses the steps an earlier turn
 * finished, and a copy no later turn holds is left out.
 */
export function ownTurnPlans(turns: readonly ConversationTurn[]): Map<string, ConversationPlan | undefined> {
	const own = new Map<string, ConversationPlan | undefined>();
	let last = -1;
	turns.forEach((turn, index) => {
		if (turn.plan?.spansTurns && turn.plan.steps.length) last = index;
	});
	let previous: ConversationPlan | undefined;
	turns.forEach((turn, index) => {
		const plan = turn.plan;
		if (!plan?.steps.length) return;
		if (!plan.spansTurns) return void own.set(turn.id, plan);
		if (plan.superseded && index >= last) return;
		own.set(turn.id, turnOwnPlan(plan, previous));
		previous = plan;
	});
	return own;
}
