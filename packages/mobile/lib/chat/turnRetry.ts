import { useMemo } from "react";
import { activeTurn, type ConversationSnapshot } from "./types";

/** What a continue sends; the daemon and the Cloud control plane add what the stopped turn was doing. */
export const CONTINUE_STOPPED_TURN_PROMPT = "Continue from where you stopped.";

/** The failed turns that can still be sent again, by the desktop's rule. */
export function retryableTurnIds(snapshot: Pick<ConversationSnapshot, "turns" | "items">): string[] {
	const failed = snapshot.turns.filter((turn) => turn.state === "failed" && turn.providerTurnId && !turn.hasRetryAttempt);
	if (!failed.length) return [];
	const retried = new Set(snapshot.turns.map((turn) => turn.retryOfTurnId));
	const prompted = new Set(snapshot.items.map((item) => item.kind === "message" && item.role === "user" && item.origin === "human" ? item.turnId : undefined));
	return failed.filter((turn) => !retried.has(turn.id) && (
		prompted.has(turn.id) ||
		((turn.usageLimit || turn.failureCode === "auth_required") && turn.hasHumanPrompt) ||
		(!turn.usageLimit && turn.hasEventPrompt)
	)).map((turn) => turn.id);
}

export type TurnsAgain = {
	/** Failed turns offering Retry. */
	retryable: ReadonlySet<string>;
	/** The stopped turn offering Continue. */
	continuableId?: string;
};

const NONE: TurnsAgain = { retryable: new Set() };

/** Which turns can run again now: none while one runs or waits. The same object until that changes, so a streaming reply redraws no row. */
export function useTurnsAgain(snapshot: ConversationSnapshot | null | undefined, enabled: boolean, retrySupported = true): TurnsAgain {
	const open = snapshot && enabled && !activeTurn(snapshot) ? snapshot : undefined;
	const retryable = useMemo(() => open && retrySupported ? retryableTurnIds(open).join("\n") : "", [open, retrySupported]);
	const continuableId = open?.continueTurnId || undefined;
	return useMemo(() => retryable || continuableId ? { retryable: new Set(retryable.split("\n").filter(Boolean)), continuableId } : NONE, [continuableId, retryable]);
}
