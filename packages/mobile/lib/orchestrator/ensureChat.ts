// Opening a V2 orchestrator: the machine gets its home session into Chat
// (starting it, or switching a Terminal UI one over) and the phone waits.
// The desktop asks again every second until the answer is "ready".

export type EnsureChatAnswer = {
	state: "ready" | "switching" | "waiting" | "failed";
	sessionId?: string;
	reasonCode?: string;
	reason?: string;
};

/** One ensure-chat reply, read defensively: an unknown state counts as still on its way. */
export function parseEnsureChat(data: unknown): EnsureChatAnswer {
	const value = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
	const session = (value.session && typeof value.session === "object" ? value.session : {}) as Record<string, unknown>;
	const state = value.state === "ready" || value.state === "failed" || value.state === "waiting" ? value.state : "switching";
	const text = (raw: unknown) => (typeof raw === "string" && raw.trim() ? raw.trim() : undefined);
	const sessionId = text(session.id);
	const reasonCode = text(value.reasonCode);
	const reason = text(value.reason);
	return { state, ...(sessionId ? { sessionId } : {}), ...(reasonCode ? { reasonCode } : {}), ...(reason ? { reason } : {}) };
}

export type EnsureChatStep =
	| { kind: "open"; sessionId: string }
	| { kind: "wait" }
	/** Its agent cannot chat: V2 shows it as a project, so it opens as one. */
	| { kind: "project" }
	| { kind: "fail"; message: string };

export function ensureChatStep(answer: EnsureChatAnswer): EnsureChatStep {
	if (answer.state === "ready") return answer.sessionId ? { kind: "open", sessionId: answer.sessionId } : { kind: "wait" };
	if (answer.state === "failed") {
		if (answer.reasonCode === "CHAT_UNSUPPORTED") return { kind: "project" };
		return { kind: "fail", message: answer.reason ?? "The orchestrator couldn't open in Chat." };
	}
	return { kind: "wait" };
}

/** How often to ask again, and for how long, before saying it is taking too long. */
export const ENSURE_CHAT_POLL_MS = 1_000;
export const ENSURE_CHAT_GIVE_UP_MS = 90_000;
