// The one-tap replies a V2 orchestrator offers under its message: which offer
// the user can still take. Pure (no React Native), so the rules are unit-tested.
// They are the desktop's (`offeredReplies` in background-turns.ts).
import type { QuickReply } from "../../../shared/cloud/conversation-types";
import { mcpToolName } from "../../../shared/chat/mcp-tool";
import { isDigestReply, isHumanSteer, isOrchestratorMessage, isUserWritten, orchestratorMessageOf, WORK_STEPS } from "./orchestratorChat";
import { isSteerItem } from "./timelineModel";
import type { SendAnchor } from "./timelineScroll";
import { pendingInput, type ConversationItem, type ConversationSnapshot } from "./types";

export type OfferedReplies = { turnId: string; messageId: string; /** Where that message sits in the chat. */ sequence: number; replies: readonly QuickReply[] };

/** How the coding agents record a call of suggest_replies, as the daemon's `quickreply.CallSummaries` lists them. */
const OFFERS_REPLIES = /^(?:Called ao\/|Run mcp_ao_|mcp__ao__|ao(?:: |\/|\.|__?))?suggest_replies$/;

/** suggest_replies only decorates the message, so a call after it is not more work. */
const isWorkStep = (item: ConversationItem) =>
	item.kind === "activity" && WORK_STEPS.has(item.activityKind) &&
	!(item.activityKind === "mcp_tool" && (mcpToolName(item).tool === "suggest_replies" || OFFERS_REPLIES.test(item.summary.trim())));

const isSpoken = (item: ConversationItem) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "";

const asksUser = (item: ConversationItem) => item.kind === "message" && /[?？][*_)\]"'”’`」』）】》〉»›]*$/.test(item.text.trim());

/** Anything the user said: a message, a steer, or an answer to a question card. */
const isFromUser = (item: ConversationItem) => isUserWritten(item) || isHumanSteer(item) ||
	(item.kind === "activity" && item.activityKind === "user_input" && item.inputResponse?.action === "accept");

/**
 * The replies the user can still pick: those of the last turn that offered any
 * and said something, under the last thing it said, while nothing was said to
 * the user since and they have written nothing. Work, a message that came into
 * the turn or another question after the offer may have moved it on, so the
 * replies are gone then. `shown` is what the chat draws (`orchestratorV2Items`).
 */
export function offeredReplies(snapshot: Pick<ConversationSnapshot, "items" | "turns">, shown: readonly ConversationItem[]): OfferedReplies | undefined {
	const { items, turns } = snapshot;
	if (!turns.some((turn) => turn.quickReplies) || pendingInput(snapshot as ConversationSnapshot)) return undefined;
	const says = (item: ConversationItem) => isSpoken(item) || isOrchestratorMessage(item);
	for (let at = turns.length - 1; at >= 0; at -= 1) {
		const turn = turns[at]!;
		if (!turn.quickReplies || turn.rolledBack || turn.savedOpen || (turn.state !== "completed" && turn.state !== "recovered")) continue;
		const { replies, sequence } = turn.quickReplies;
		const later = new Set(turns.slice(at + 1).map((entry) => entry.id));
		if (items.some((item) => isFromUser(item) && (item.sequence > sequence || (item.turnId !== undefined && later.has(item.turnId))))) return undefined;
		const said = shown.findLast((item) => item.turnId === turn.id && says(item));
		if (!said) continue;
		if (said.kind === "activity" && orchestratorMessageOf(said)?.kind !== "tell") return undefined;
		const after = items.filter((item) => item.turnId === turn.id && item.sequence > sequence);
		if (after.some((item) => isWorkStep(item) || isSteerItem(item))) return undefined;
		if (after.filter((item) => isSpoken(item) && !isDigestReply(item)).slice(0, -1).some(asksUser)) return undefined;
		if (shown.some((item) => item.turnId !== turn.id && item.sequence > said.sequence && says(item))) return undefined;
		return { turnId: turn.id, messageId: said.id, sequence: said.sequence, replies };
	}
	return undefined;
}

/** Whether the user has sent something since the message at `sequence`, before the chat has it. */
export const sentSince = (anchor: Pick<SendAnchor, "after"> | undefined, sequence: number): boolean => anchor !== undefined && anchor.after >= sequence;

/**
 * The key a Cloud chat's pick goes under: one per offer, so a tap after a lost
 * answer, or after the chat was reopened, is taken once.
 */
export const quickReplyKey = (sessionId: string, { turnId }: Pick<OfferedReplies, "turnId">): string => `quick-reply:${sessionId}:${turnId}`;
