import { AoError } from "../../../shared/telemetry/ao-error";
import { CloudError } from "./errors";
import type { CloudClientEvent, CloudOrganization } from "./types";

export const QUEUED_STEER_FEATURE = "queued-steer";
export const QUEUED_DELETE_FEATURE = "queued-delete";
export const TURN_RETRY_FEATURE = "turn-retry";
export const TURN_CONTINUE_FEATURE = "turn-continue";

// The control plane expires an unanswered steer after 45 s, but a worker gone silent never records it.
export const QUEUED_STEER_STALE_MS = 90_000;

/** A session shared from someone else's organization runs on an offering this person can't read, so it offers none of these. */
export function queuedMessageActions(input: {
	shared: boolean;
	orgId: string | undefined;
	activeOrg: Pick<CloudOrganization, "id" | "offering"> | null | undefined;
	organizations: ReadonlyArray<Pick<CloudOrganization, "id" | "offering">> | undefined;
	canWrite: boolean;
}): { steer: boolean; delete: boolean; retry: boolean; continue: boolean } {
	if (input.shared || !input.orgId || !input.canWrite) return { steer: false, delete: false, retry: false, continue: false };
	const org = input.orgId === input.activeOrg?.id ? input.activeOrg : input.organizations?.find((item) => item.id === input.orgId);
	const features = org?.offering?.features ?? [];
	return { steer: features.includes(QUEUED_STEER_FEATURE), delete: features.includes(QUEUED_DELETE_FEATURE), retry: features.includes(TURN_RETRY_FEATURE), continue: features.includes(TURN_CONTINUE_FEATURE) };
}

type Payload = Record<string, unknown>;

function payloadOf(event: CloudClientEvent): Payload {
	return event.payload && typeof event.payload === "object" ? event.payload as Payload : {};
}

/** When the next unanswered queued-message steer expires after `after`, or undefined with none left. */
export function nextQueuedSteerDeadline(events: readonly CloudClientEvent[], after: number): number | undefined {
	const pending = new Map<string, string>();
	for (const event of events) {
		const queuedTurnId = payloadOf(event).queuedTurnId;
		if (typeof queuedTurnId !== "string" || !queuedTurnId) continue;
		if (event.type === "chat.turn_steer_requested") pending.set(queuedTurnId, event.createdAt);
		else if (event.type === "chat.turn_steered" || event.type === "chat.turn_steer_failed") pending.delete(queuedTurnId);
	}
	const deadlines = [...pending.values()].map((requestedAt) => Date.parse(requestedAt) + QUEUED_STEER_STALE_MS).filter((deadline) => deadline > after);
	return deadlines.length ? Math.min(...deadlines) : undefined;
}

/** The queued turn a sent message became. */
export function sentTurnId(event: unknown): string | undefined {
	const turnId = event && typeof event === "object" ? payloadOf(event as CloudClientEvent).turnId : undefined;
	return typeof turnId === "string" && turnId ? turnId : undefined;
}

export type QueuedSteerOutcome = { kind: "steered" } | { kind: "failed"; message: string };

export function queuedSteerOutcome(event: CloudClientEvent, queuedTurnId: string): QueuedSteerOutcome | undefined {
	const payload = payloadOf(event);
	if (payload.queuedTurnId !== queuedTurnId) return undefined;
	if (event.type === "chat.turn_steered") return { kind: "steered" };
	if (event.type !== "chat.turn_steer_failed") return undefined;
	if (payload.deleteRequested === true) return { kind: "steered" };
	return { kind: "failed", message: couldNotSteer(typeof payload.error === "string" ? payload.error : undefined) };
}

export type QueuedDeleteOutcome = "deleted" | "delivered";

export function queuedDeleteOutcome(event: CloudClientEvent, turnId: string): QueuedDeleteOutcome | undefined {
	const payload = payloadOf(event);
	if (event.type === "chat.turn_interrupted" && payload.turnId === turnId && payload.reason === "deleted") return "deleted";
	if (event.type === "chat.turn_steered" && payload.queuedTurnId === turnId) return "delivered";
	return undefined;
}

export function couldNotSteer(reason?: string): string {
	const why = reason?.trim().replace(/\.$/, "") || "The agent didn't take it";
	return `${why}. It's back in the queue.`;
}

export const ALREADY_DELIVERED = "The agent had already taken this message as a steer, so it was delivered.";

/** No answer came in time, so where the message went is unknown. */
export const STEER_UNCONFIRMED = "The agent didn't confirm the steer in time. Check the chat to see whether it took the message.";
export const DELETE_UNCONFIRMED = "The delete wasn't confirmed in time. Check the queue to see whether the message is still there.";

export function queuedSteerRefusal(error: unknown): Error {
	if (!(error instanceof CloudError) || error.status === 0) return error instanceof Error ? error : new AoError("QUEUED_STEER_FAILED", couldNotSteer());
	switch (error.code) {
		case "TURN_NOT_STEERABLE":
			return new AoError("QUEUED_STEER_TURN_NOT_STEERABLE", couldNotSteer("The agent's running turn can't take guidance"));
		case "STEER_CONTENT_UNSUPPORTED":
			return new AoError("QUEUED_STEER_CONTENT_UNSUPPORTED", couldNotSteer("A steer carries text alone, and this message has files"));
		case "TURN_NOT_QUEUED":
			return new AoError("QUEUED_STEER_NOT_QUEUED", "This message is no longer queued: the agent started on it, or it ended.");
		case "STEER_IN_PROGRESS":
			return new AoError("QUEUED_STEER_IN_PROGRESS", "This message is already being steered into the running turn.");
		default:
			return error;
	}
}

/** Undefined when the turn had already finished, which leaves nothing to delete. */
export function queuedDeleteRefusal(error: unknown): Error | undefined {
	if (!(error instanceof CloudError) || error.status === 0) return error instanceof Error ? error : new AoError("QUEUED_DELETE_FAILED", "The message couldn't be deleted. Try again.");
	switch (error.code) {
		case "TURN_FINISHED":
			return undefined;
		case "TURN_NOT_QUEUED":
			return new AoError("QUEUED_DELETE_NOT_QUEUED", "This message is no longer queued, so it wasn't deleted. If the agent started on it, stop that turn instead.");
		case "SESSION_TERMINATED":
			return new AoError("QUEUED_DELETE_SESSION_ENDED", "This session has ended, so this message can no longer be deleted.");
		case "ALREADY_STEERED":
			return new AoError("QUEUED_DELETE_ALREADY_DELIVERED", ALREADY_DELIVERED);
		case "STEER_IN_PROGRESS":
			return new AoError("QUEUED_DELETE_STEER_IN_PROGRESS", "This message is being steered into the running turn. Try again once that settles.");
		case "forbidden":
			return new AoError("QUEUED_DELETE_FORBIDDEN", "Only the person who sent this message, whoever started the session, or a workspace admin can delete it.");
		default:
			return error;
	}
}
