import type { ConversationTurn } from "../chat/types";
import { cloudLifecycleStage, cloudStartupProblem } from "./lifecycle";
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

/** Why a session is not taking messages now. */
export type CloudDeliveryHold = "paused" | "waking" | "starting" | "start_failed" | "archived" | "unknown";

/**
 * Whether the session takes messages now: open while a worker is connected and
 * its start has not failed. Otherwise its messages wait, saved, for the reason given.
 */
export type CloudDelivery = { state: "open" } | { state: "held"; reason: CloudDeliveryHold };

export function cloudDelivery(session: CloudSession): CloudDelivery {
	if (session.isTerminated) return { state: "held", reason: "archived" };
	if (cloudStartupProblem(session)?.phase === "failed") return { state: "held", reason: "start_failed" };
	switch (cloudLifecycleStage(session)) {
		case "connected": return { state: "open" };
		case "paused": return { state: "held", reason: "paused" };
		case "resuming": return { state: "held", reason: "waking" };
		case "provisioning":
		case "starting":
		case "restoring": return { state: "held", reason: "starting" };
		default: return { state: "held", reason: "unknown" };
	}
}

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
