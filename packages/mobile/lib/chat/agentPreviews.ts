import { useSyncExternalStore } from "react";
import type { ServerConfig } from "../config";
import { getConversationPage } from "./api";
import { primeConversationPage } from "./conversationPageCache";
import type { ConversationPage } from "./snapshot";
import { formatReplyTime } from "./replyTime";
import type { ConversationItem, ConversationTurn } from "./types";

/*
 * What each agent switcher card shows: the latest lines of that agent's
 * conversation. They are read ahead, while its orchestrator's chat sits open,
 * so the switcher opens on full cards instead of filling them in mid-zoom,
 * and kept for the app's life so a card swiped past and back never loads
 * twice. The page read for a card also seeds that chat, so choosing it opens
 * on its messages rather than a loader.
 */

export type AgentPreview = {
	/** The latest messages, oldest first; the last activity too while a turn runs. */
	items: readonly ConversationItem[];
	/** The rows a settled turn adds around its messages, by message id (see `turnMarks`). */
	marks: Readonly<Record<string, TurnMark>>;
	/** Read and found nothing to show (a terminal-mode worker): its card shows its task. */
	empty: boolean;
};

/**
 * What the chat draws around a settled turn's messages: under its prompt the
 * status row ("Worked for 12s"), under its last reply the time it was written.
 */
export type TurnMark = { status?: string; time?: string };

type Entry = AgentPreview & { page?: ConversationPage; at: number };

const PREVIEW_ITEMS = 6;
// Read again only when older than this: the switcher reopened at once keeps what it has.
const FRESH_MS = 4_000;
const CONCURRENCY = 2;
// Cards kept across projects; the longest unread go first.
const MAX_PREVIEWS = 48;

const previews = new Map<string, Entry>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function previewKey(machine: string, sessionId: string) {
	return `${machine}/${sessionId}`;
}

function keep(key: string, entry: Entry) {
	previews.delete(key);
	previews.set(key, entry);
	for (const oldest of previews.keys()) {
		if (previews.size <= MAX_PREVIEWS) break;
		previews.delete(oldest);
	}
}

function emit() {
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

/** The lines a card shows: the latest messages with text, and a running turn's latest step after them. */
export function previewItems(items: readonly ConversationItem[]): ConversationItem[] {
	const messages = items.filter((item) => item.kind === "message" && item.text.trim() !== "");
	const latest = messages.slice(-PREVIEW_ITEMS);
	const last = items[items.length - 1];
	if (last?.kind === "activity" && last.status === "running" && last.summary.trim()) latest.push(last);
	return latest;
}

function elapsed(start?: string, end?: string): string | undefined {
	if (!start || !end) return undefined;
	const ms = Date.parse(end) - Date.parse(start);
	if (!Number.isFinite(ms) || ms < 0) return undefined;
	const seconds = Math.round(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** A settled turn's status, as ChatTimeline's TurnStatusRow words it. */
function turnStatus(turn: ConversationTurn): string | undefined {
	const duration = elapsed(turn.startedAt ?? turn.requestedAt, turn.completedAt);
	if (turn.rolledBack) return "Rolled back";
	if (turn.state === "completed") return duration ? `Worked for ${duration}` : "Work completed";
	if (turn.state === "failed") return duration ? `Failed after ${duration}` : "Turn failed";
	if (turn.state === "interrupted") return duration ? `Stopped after ${duration}` : "Turn stopped";
	if (turn.state === "cancelled") return "Turn cancelled";
	return undefined;
}

/** The status row under each settled turn's prompt, and the time under its last reply, keyed by message. */
export function turnMarks(items: readonly ConversationItem[], turns: readonly ConversationTurn[]): Record<string, TurnMark> {
	const marks: Record<string, TurnMark> = {};
	for (const turn of turns) {
		if (turn.state === "running") continue;
		const own = items.filter((item) => item.kind === "message" && item.turnId === turn.id);
		const prompt = own.find((item) => item.kind === "message" && item.role === "user");
		const reply = [...own].reverse().find((item) => item.kind === "message" && item.role === "assistant");
		const status = turnStatus(turn);
		if (prompt && status) marks[prompt.id] = { ...marks[prompt.id], status };
		const time = reply ? formatReplyTime(reply.createdAt ?? turn.completedAt) : "";
		if (reply && time) marks[reply.id] = { ...marks[reply.id], time };
	}
	return marks;
}

function sameItems(a: readonly ConversationItem[], b: readonly ConversationItem[]) {
	return a.length === b.length && a.every((item, at) => item.id === b[at].id && item.revision === b[at].revision);
}

function load(config: ServerConfig, machine: string, sessionId: string): Promise<void> {
	const key = previewKey(machine, sessionId);
	const running = inflight.get(key);
	if (running) return running;
	const task = getConversationPage(config, sessionId)
		.then((page) => {
			const items = previewItems(page.items);
			const marks = turnMarks(items, page.turns);
			const previous = previews.get(key);
			// The same entry when nothing on the card changed, so it does not draw again.
			if (previous && sameItems(previous.items, items) && JSON.stringify(previous.marks) === JSON.stringify(marks)) {
				previous.page = page;
				previous.at = Date.now();
				keep(key, previous);
			} else {
				keep(key, { items, marks, empty: items.length === 0, page, at: Date.now() });
			}
		}, () => {
			// A terminal-mode worker has no conversation: its card shows its task.
			const previous = previews.get(key);
			keep(key, previous ? { ...previous, at: Date.now() } : { items: [], marks: {}, empty: true, at: Date.now() });
		})
		.finally(() => {
			inflight.delete(key);
			emit();
		});
	inflight.set(key, task);
	return task;
}

/** Reads the agents' latest lines a couple at a time, in the order given, skipping any read moments ago. */
export async function loadAgentPreviews(config: ServerConfig | null, machine: string, sessionIds: readonly string[]): Promise<void> {
	if (!config || !machine) return;
	const now = Date.now();
	const due = sessionIds.filter((id) => {
		const entry = previews.get(previewKey(machine, id));
		return !entry || now - entry.at > FRESH_MS;
	});
	let next = 0;
	const worker = async () => {
		while (next < due.length) await load(config, machine, due[next++]);
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, due.length) }, worker));
}

/** Seeds the chosen agent's chat with the page its card was read from. */
export function primeAgentChat(machine: string, sessionId: string): void {
	const page = previews.get(previewKey(machine, sessionId))?.page;
	if (page) primeConversationPage(machine, sessionId, page);
}

export function useAgentPreview(machine: string, sessionId: string): AgentPreview | undefined {
	return useSyncExternalStore(subscribe, () => previews.get(previewKey(machine, sessionId)), () => previews.get(previewKey(machine, sessionId)));
}
