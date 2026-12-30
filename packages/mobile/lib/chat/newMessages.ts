import { useEffect, useMemo } from "react";
import { getSyncItem, setSyncItem } from "../syncStorage";
import { botReplyOf } from "./botMentions";
import { orchestratorMessageOf } from "./orchestratorChat";
import type { ConversationItem } from "./types";

/** One stretch of reading: how far the chat had been read when it began, and when that was. */
export type ReadingVisit = { leftAt: number; cameBack: number };

const SAVE_DELAY_MS = 2_000;
const storageKey = (chat: string) => `ao.chat.readThrough.${chat}`;
const seen = new Map<string, number>();

function readThrough(chat: string): number | undefined {
	const value = seen.get(chat) ?? Number(getSyncItem(storageKey(chat)));
	return value > 0 ? value : undefined;
}

function save(chat: string): void {
	const value = seen.get(chat);
	if (value) setSyncItem(storageKey(chat), String(value));
}

/**
 * Where the reader left off in an orchestrator's chat, for the "New messages" line.
 * Kept on this phone, as the desktop keeps its own. Leaving is closing the chat,
 * covering it with another page, or putting the app in the background.
 */
export function useReadingVisit(chat: string | undefined, reading: boolean, latestSequence: number | undefined): ReadingVisit | undefined {
	const visit = useMemo(() => {
		const leftAt = chat && reading ? readThrough(chat) : undefined;
		return leftAt === undefined ? undefined : { leftAt, cameBack: Date.now() };
	}, [chat, reading]);
	useEffect(() => {
		if (!chat || !reading || !latestSequence) return;
		// The page saved on the phone, shown first, is behind what was read.
		seen.set(chat, Math.max(latestSequence, readThrough(chat) ?? 0));
		const timer = setTimeout(() => save(chat), SAVE_DELAY_MS);
		return () => clearTimeout(timer);
	}, [chat, latestSequence, reading]);
	useEffect(() => {
		if (chat && reading) return () => save(chat);
	}, [chat, reading]);
	return visit;
}

function isReply(item: ConversationItem): boolean {
	const bot = botReplyOf(item);
	if (bot) return bot.status === "answered" || bot.status === "needs_input";
	return item.kind === "message" ? item.role === "assistant" && item.text.trim() !== "" : orchestratorMessageOf(item) !== undefined;
}

/** The first reply written while the reader was away. One that lands while they watch is not new. */
export function firstNewReplyId(items: readonly ConversationItem[], visit: ReadingVisit): string | undefined {
	return items.find((item) => item.sequence > visit.leftAt && Date.parse(item.createdAt) < visit.cameBack && isReply(item))?.id;
}
