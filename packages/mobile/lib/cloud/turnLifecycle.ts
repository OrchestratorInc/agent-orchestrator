import type { ConversationItem, ConversationTurn } from "../chat/types";
import { cloudDelivery, type CloudDelivery } from "../../../shared/cloud/session-lifecycle";
import type { CloudSession } from "./types";

// Where a Cloud session's messages stand, read from what the control plane
// recorded and nothing else.
//
// A turn's state is the server's: a message is `queued` from its
// chat.user_message until a worker takes it, which the control plane records
// as chat.turn_started in the same transaction (ClaimWorkerTurn); it is
// `running` from then until the turn ends. The phone never moves a turn
// forward itself.
//
// Only a running turn can be stopped. Cancelling a turn that is still queued
// withdraws the message for good (the control plane ends it as deleted), so
// Stop must never reach one.

// Whether the session takes messages now is the shared model's (cloudDelivery):
// open while a worker is connected and its start has not failed.
export { cloudDelivery, type CloudDelivery, type CloudDeliveryHold } from "../../../shared/cloud/session-lifecycle";

type Turn = Pick<ConversationTurn, "id" | "state">;

export type CloudTurnLifecycle = {
	delivery: CloudDelivery;
	/** The turn a worker took and has not finished: the only one Stop or a steer acts on. */
	runningTurnId?: string;
	/**
	 * The message a connected worker takes next, with nothing running: it reads
	 * as sent, but no worker has it yet, so it cannot be stopped. A session that
	 * is not taking messages has none: its messages wait in the queue.
	 */
	nextTurnId?: string;
};

export function cloudTurnLifecycle(session: CloudSession, turns: readonly Turn[]): CloudTurnLifecycle {
	const delivery = cloudDelivery(session);
	return {
		delivery,
		runningTurnId: turns.find((turn) => turn.state === "running")?.id,
		nextTurnId: delivery.state === "open" ? cloudNextTurnId(turns) : undefined,
	};
}

/** The queued message next in line when nothing runs, whatever the session's state. */
export function cloudNextTurnId(turns: readonly Turn[]): string | undefined {
	if (turns.some((turn) => turn.state === "running")) return undefined;
	return turns.find((turn) => turn.state === "queued")?.id;
}

/**
 * A chat with no queue beside its composer (the reviewer chat) still shows its
 * follow-up in the conversation. While the session takes messages it reads as
 * sent (the worker takes it next); while delivery is held (a failed start, a
 * pause) no worker will take it, so it shows with its "Queued" note instead.
 */
export function cloudFollowUpTimeline<S extends { turns: readonly Turn[]; items: readonly ConversationItem[] }>(session: CloudSession | undefined, snapshot: S): { snapshot: S; nextTurnId?: string } {
	const next = cloudNextTurnId(snapshot.turns);
	if (!next || !session || cloudDelivery(session).state === "open") return { snapshot, nextTurnId: next };
	const items = snapshot.items.map((item) => item.kind === "message" && item.role === "user" && item.turnId === next ? { ...item, delivery: "queued" as const } : item);
	return { snapshot: { ...snapshot, items }, nextTurnId: next };
}
