// Opening a V2 orchestrator: the machine gets its home session into Chat
// (starting it, or switching a Terminal UI one over) and the phone waits.
// The desktop asks again every second until the answer is "ready".

import { AoError } from "../../../shared/telemetry/ao-error";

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

/** Set by the phone: a Cloud orchestrator with no connected agent to run on can't start. */
export const CLOUD_AGENT_NEEDED = "CLOUD_AGENT_NEEDED";
export const CLOUD_AGENT_NEEDED_TEXT = "Connect a coding agent to run this orchestrator in Orchestrator Cloud.";

export type EnsureChatStep =
	| { kind: "open"; sessionId: string }
	| { kind: "wait"; reason?: string }
	/** Its terminal holds the move until someone acts there. */
	| { kind: "held"; reason: string; sessionId?: string }
	/** Its agent cannot chat: V2 shows it as a project, so it opens as one. */
	| { kind: "project" }
	| { kind: "fail"; message: string; code: "ORCHESTRATOR_CHAT_OPEN_FAILED" | typeof CLOUD_AGENT_NEEDED };

const HELD_BY_TERMINAL: Readonly<Record<string, string>> = {
	TERMINAL_DRAFT: "Its terminal has text you haven't sent. Send or clear it, and it opens in Chat.",
	SESSION_AWAITING_DECISION: "It's waiting for an answer in its terminal. Answer there, and it opens in Chat.",
};

export function ensureChatStep(answer: EnsureChatAnswer): EnsureChatStep {
	if (answer.state === "ready") return answer.sessionId ? { kind: "open", sessionId: answer.sessionId } : { kind: "wait" };
	if (answer.state === "failed") {
		if (answer.reasonCode?.toUpperCase() === "CHAT_UNSUPPORTED") return { kind: "project" };
		return { kind: "fail", message: answer.reason ?? "The orchestrator couldn't open in Chat.", code: answer.reasonCode === CLOUD_AGENT_NEEDED ? CLOUD_AGENT_NEEDED : "ORCHESTRATOR_CHAT_OPEN_FAILED" };
	}
	const held = answer.state === "waiting" && answer.reasonCode ? HELD_BY_TERMINAL[answer.reasonCode] : undefined;
	if (held) return { kind: "held", reason: held, ...(answer.sessionId ? { sessionId: answer.sessionId } : {}) };
	return { kind: "wait", ...(answer.state === "waiting" && answer.reason ? { reason: answer.reason } : {}) };
}

/** How often to ask again, and for how long, before saying it is taking too long. */
export const ENSURE_CHAT_POLL_MS = 1_000;
export const ENSURE_CHAT_GIVE_UP_MS = 90_000;
export const ENSURE_CHAT_SLOW_TEXT = "The orchestrator is taking a while to open in Chat. Try again in a moment.";

/**
 * Asks until the orchestrator's chat is ready, and answers its session,
 * `project` when its agent cannot chat, or `held` when its terminal needs someone. Throws with the machine's reason when it
 * fails, or when it is still not ready after `giveUpMs`.
 */
export async function waitForOrchestratorChat(
	ask: () => Promise<EnsureChatAnswer>,
	{ pollMs = ENSURE_CHAT_POLL_MS, giveUpMs = ENSURE_CHAT_GIVE_UP_MS, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), now = Date.now } = {},
): Promise<Extract<EnsureChatStep, { kind: "open" | "project" | "held" }>> {
	const giveUpAt = now() + giveUpMs;
	for (;;) {
		const step = ensureChatStep(await ask());
		if (step.kind === "open" || step.kind === "project" || step.kind === "held") return step;
		if (step.kind === "fail") throw new AoError(step.code, step.message);
		if (now() > giveUpAt) throw new AoError("ORCHESTRATOR_CHAT_OPEN_TIMEOUT", step.reason ?? ENSURE_CHAT_SLOW_TEXT);
		await sleep(pollMs);
	}
}
