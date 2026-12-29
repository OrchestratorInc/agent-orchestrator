import type { CloudCpClientEvent } from "./cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { cloudTurnFailureMessage } from "../../../../packages/shared/chat/cloud-turn-failure";
import { usageLimitSentence } from "../../../../packages/shared/chat/usage-limit";

export const TERMINAL_NOTICE_EVENT_TYPES = [
	"session.notice",
	"chat.turn_aborted",
	"chat.turn_completed",
	"chat.turn_interrupted",
	"chat.user_message",
] as const;

const FRESH_NOTICE_MS = 30_000;
const KEPT_EVENTS = 200;

export interface TerminalNotice {
	kind: "waiting" | "warning" | "failed";
	sequence: number;
	createdAt: string;
	message: string;
}

export interface TerminalNoticeLog {
	events: CloudCpClientEvent[];
	/** The newest event that was already old when it arrived, by a read or a replay. */
	historyThrough: number;
}

export interface SettledTerminalNotices {
	waiting?: number;
	other?: number;
	/** The newest event the session's Chat showed, turn failures included. */
	chat?: number;
}

type ActivityState = NonNullable<WorkspaceSession["activity"]>["state"] | undefined;

export function mergeTerminalNoticeEvents(current: readonly CloudCpClientEvent[], added: readonly CloudCpClientEvent[]): CloudCpClientEvent[] {
	const bySequence = new Map(current.map((event) => [event.sequence, event]));
	for (const event of added) {
		if ((TERMINAL_NOTICE_EVENT_TYPES as readonly string[]).includes(event.type)) bySequence.set(event.sequence, event);
	}
	return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence).slice(-KEPT_EVENTS);
}

/** Adds an event from the stream, which after a gap also replays old ones. */
export function addStreamedNoticeEvent(log: TerminalNoticeLog, event: CloudCpClientEvent): TerminalNoticeLog {
	return {
		events: mergeTerminalNoticeEvents(log.events, [event]),
		historyThrough: isFresh(event.createdAt) ? log.historyThrough : Math.max(log.historyThrough, event.sequence),
	};
}

function isFresh(createdAt: string): boolean {
	return Date.now() - Date.parse(createdAt) < FRESH_NOTICE_MS;
}

function noticeOf(event: CloudCpClientEvent): TerminalNotice | undefined {
	const payload = (event.payload && typeof event.payload === "object" ? event.payload : {}) as Record<string, unknown>;
	const notice = (kind: TerminalNotice["kind"], text: unknown): TerminalNotice | undefined => {
		const message = typeof text === "string" ? text.trim() : "";
		return message ? { kind, sequence: event.sequence, createdAt: event.createdAt, message } : undefined;
	};
	if (event.type === "chat.turn_aborted") {
		const error = typeof payload.error === "string" ? payload.error : "";
		return notice("failed", usageLimitSentence(error) ?? cloudTurnFailureMessage(error));
	}
	if (event.type !== "session.notice") return undefined;
	switch (payload.code) {
		case "terminal_message_waiting":
			return notice("waiting", payload.message);
		case "terminal_message_not_delivered":
		case "conversation_not_restored":
			return notice("warning", payload.message);
		default:
			return undefined;
	}
}

/** The notices that still apply, newest first. */
export function currentTerminalNotices({ events, historyThrough }: TerminalNoticeLog, settled: SettledTerminalNotices = {}): TerminalNotice[] {
	let waiting: TerminalNotice | undefined;
	let other: { notice: TerminalNotice; code: unknown } | undefined;
	for (const event of events) {
		if (event.type === "chat.turn_completed" || event.type === "chat.turn_interrupted" || event.type === "chat.turn_aborted") waiting = undefined;
		const code = (event.payload as { code?: unknown } | null)?.code;
		// Read back from history, a failure the conversation has moved past is old news.
		if (event.type === "chat.user_message" && event.sequence <= historyThrough && other?.code !== "terminal_message_not_delivered") other = undefined;
		const notice = noticeOf(event);
		if (!notice || (notice.kind === "failed" && notice.sequence <= (settled.chat ?? 0))) continue;
		if (notice.kind === "waiting") {
			waiting = notice;
			continue;
		}
		if (code === "terminal_message_not_delivered") waiting = undefined;
		other = { notice, code };
	}
	const shown: TerminalNotice[] = [];
	if (waiting && waiting.sequence > (settled.waiting ?? 0)) shown.push(waiting);
	if (other && other.notice.sequence > (settled.other ?? 0)) shown.push(other.notice);
	return shown.sort((a, b) => b.sequence - a.sequence);
}

function agentAsks(state: ActivityState): boolean {
	return state === "waiting_input" || state === "blocked";
}

/** No event says a waiting message was delivered: the agent moving on without asking anything does. */
export function deliveredWaitingMessage(before: ActivityState, now: ActivityState): boolean {
	return before !== now && !agentAsks(now);
}

/** A waiting notice first seen late, for a session that no longer asks anything. */
export function waitingNoticeIsOld(notice: TerminalNotice, state: ActivityState): boolean {
	return !agentAsks(state) && !isFresh(notice.createdAt);
}
