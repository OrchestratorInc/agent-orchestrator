import { daemonTurnIds, ownTurnPlans, turnFacts, userAwaits } from "../components/chat/background-turns";
import { isCompaction, type ConversationActivity, type ConversationSnapshot } from "../types/conversation";

export type BotRowWork = {
	steps: ConversationActivity[];
	planStep?: string;
	compacting?: boolean;
};

const NOT_WORK = new Set(["plan", "approval", "user_input"]);
const STEPS_KEPT = 3;

const unfinished = (step: ConversationActivity | undefined) => step?.status === "running" || step?.status === "pending";

/**
 * The work a chat's row says is under way, or none: not while the turn waits on
 * the user, and in Orchestrator V2 (`hideWakes`) only in a turn the user waits
 * for, as the chat's own working row does.
 */
export function botRowWork(page: Pick<ConversationSnapshot, "items" | "turns">, hideWakes: boolean): BotRowWork | undefined {
	const childTurns = new Set(page.items.flatMap((item) => (item.kind === "activity" && item.detail?.childTurn === true ? [item.turnId] : [])));
	const turn = page.turns.findLast((candidate) => candidate.state === "running" && !candidate.rolledBack && !childTurns.has(candidate.id));
	if (!turn) return undefined;
	const items = page.items.filter((item) => item.turnId === turn.id);
	if (items.some((item) => item.kind === "activity" && (item.activityKind === "approval" || item.activityKind === "user_input") && item.status === "pending")) return undefined;
	if (hideWakes) {
		const daemon = daemonTurnIds(page, true).has(turn.id);
		const opens = items[0]?.kind === "message" && items[0].role === "user";
		if (!userAwaits(items, daemon || (!opens && !turnFacts([turn]).prompted.has(turn.id)))) return undefined;
	}
	const steps = items.filter((item): item is ConversationActivity =>
		item.kind === "activity" && !NOT_WORK.has(item.activityKind) && !isCompaction(item) && !item.detail?.parentProviderItemId && item.detail?.event !== "provider.failure")
		.filter((step, index, all) => step.status !== "pending" || !unfinished(all[index - 1]));
	const planStep = ownTurnPlans(page).get(turn.id)?.steps.find((step) => step.status === "in_progress")?.text?.trim();
	return {
		steps: steps.slice(-STEPS_KEPT),
		...(planStep ? { planStep } : {}),
		...(items.some((item) => isCompaction(item) && item.kind === "activity" && item.status === "running") ? { compacting: true } : {}),
	};
}
