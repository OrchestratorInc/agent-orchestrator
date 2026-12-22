import { createContext, useContext, useMemo } from "react";
import { isUnloadedAOTurn, isUsersPrompt, isUsersSteer, shownDigestReplies, shownReplyText } from "../../../shared/chat/digest-reply";
import { automationOf, pullRequestFeedbackOf, workerUpdatesOf } from "./automationMessages";
import type { ConversationItem, ConversationMessage, ConversationSnapshot } from "./types";

export function userTurnIds(items: readonly ConversationItem[], turns: readonly { id: string; hasHumanPrompt?: boolean }[] = []): ReadonlySet<string> {
	const isUsers = (item: ConversationItem) => item.kind === "message"
		? item.role === "user" && isUsersPrompt(item)
		: item.detail?.event === "steer" && isUsersSteer(item.detail);
	return new Set([
		...items.flatMap((item) => (item.turnId && isUsers(item) ? [item.turnId] : [])),
		...turns.flatMap((turn) => (turn.hasHumanPrompt ? [turn.id] : [])),
	]);
}

export const OrchestratorUserTurns = createContext<ReadonlySet<string> | null>(null);

export function useOrchestratorUserTurns(snapshot: Pick<ConversationSnapshot, "items" | "turns">, orchestrator: boolean): ReadonlySet<string> | null {
	const signature = orchestrator ? [...userTurnIds(snapshot.items, snapshot.turns)].join("\n") : null;
	return useMemo(() => (signature === null ? null : new Set(signature ? signature.split("\n") : [])), [signature]);
}

function isAOLead(lead: ConversationItem): boolean {
	if (lead.kind !== "message" || lead.role !== "user") return false;
	if (lead.origin !== "human" && lead.clientMessageId?.startsWith("orchestrator-greeting:")) return false;
	if (lead.origin === "automation" && lead.senderLabel === "GitHub") return false;
	return workerUpdatesOf(lead).length > 0 || (lead.origin === "automation" && !lead.authoredByUser && !lead.continuation && automationOf(lead) === null);
}

const keepsTurnWhole = (item: ConversationItem) =>
	item.kind === "activity" && (item.activityKind === "approval" || item.activityKind === "user_input" ||
		(item.detail?.event === "steer" && !item.detail.senderSessionId &&
			(item.detail.senderLabel === "GitHub" || Boolean(item.detail.pullRequestEvent) || pullRequestFeedbackOf(item) !== undefined)));

export function wakeTurnIds(snapshot: Pick<ConversationSnapshot, "items" | "turns" | "hasMoreBefore">): ReadonlySet<string> {
	const prompted = new Set(snapshot.items.flatMap((item) => (item.kind === "message" && item.role === "user" ? [item.turnId] : [])));
	const turns = new Map(snapshot.turns.map((turn) => [turn.id, turn]));
	const seen = new Set<string>();
	const wake = new Set<string>();
	for (const item of snapshot.items) {
		if (!item.turnId || seen.has(item.turnId)) continue;
		seen.add(item.turnId);
		if (isAOLead(item) || (!prompted.has(item.turnId) && isUnloadedAOTurn(turns.get(item.turnId), snapshot.hasMoreBefore))) wake.add(item.turnId);
	}
	const users = userTurnIds(snapshot.items, snapshot.turns);
	for (const item of snapshot.items) {
		if (item.turnId && (users.has(item.turnId) || keepsTurnWhole(item))) wake.delete(item.turnId);
	}
	for (const turn of snapshot.turns) {
		if (turn.state === "failed" && (turn.usageLimit || turn.failureCode === "auth_required")) wake.delete(turn.id);
	}
	return wake;
}

const cards = new WeakMap<ConversationItem, ConversationMessage>();

function asReply(item: ConversationItem): ConversationItem {
	if (item.kind !== "activity" || item.detail?.event !== "orchestrator_message" || !item.detail.orchestratorMessage) return item;
	let reply = cards.get(item);
	if (!reply) {
		const { kind, text, detail, items } = item.detail.orchestratorMessage;
		reply = {
			kind: "message", id: item.id, turnId: item.turnId, sequence: item.sequence, revision: item.revision,
			role: "assistant", origin: "provider", streaming: false, card: true, createdAt: item.createdAt,
			text: kind === "digest" ? (items ?? []).join("\n\n") : [text, detail].filter(Boolean).join("\n\n"),
		};
		cards.set(item, reply);
	}
	return reply;
}

export function orchestratorItems(
	items: readonly ConversationItem[],
	yourTurns: ReadonlySet<string> | null,
	hidden?: ReadonlySet<string>,
): readonly ConversationItem[] {
	if (!yourTurns) return items;
	const kept = hidden?.size
		? items.filter((item) => !item.turnId || !hidden.has(item.turnId) || (item.kind === "activity" && item.detail?.event === "orchestrator_message"))
		: items;
	return shownDigestReplies(kept.map(asReply), yourTurns, { keepStreaming: true });
}

export function useWakeTurns(snapshot: ConversationSnapshot, v2: boolean): ReadonlySet<string> | undefined {
	const signature = v2 ? [...wakeTurnIds(snapshot)].join("\n") : "";
	return useMemo(() => (signature ? new Set(signature.split("\n")) : undefined), [signature]);
}

export function useShownReplyText(message: Pick<ConversationMessage, "turnId" | "streaming">, written: string): string {
	const yourTurns = useContext(OrchestratorUserTurns);
	if (!yourTurns) return written;
	const yours = message.turnId !== undefined && yourTurns.has(message.turnId);
	return shownReplyText(written, { yours, streaming: message.streaming }) ?? "";
}
