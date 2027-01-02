import { mergeConversationPages } from "./useConversation";
import { appI18n } from "../i18n";
import { commentThreadQuote, parseHumanMessageContent } from "../components/chat/ChatTimelineItems";
import { findBlocks, findTextRanges, type FindOccurrence } from "../lib/chat-find";
import type { CloudCpChatEventsResponse, CloudCpClientEvent } from "../lib/cloud-cp";
import { isRemoteControlNoticeOnly } from "../lib/remote-control-notice";
import { hiddenTimelineTurnIds, type ConversationMessage, type ConversationSnapshot } from "../types/conversation";

export interface CloudFindHistory {
	generation?: number;
	before?: number;
	pending?: boolean;
	failed?: boolean;
	reload: () => void;
	read: (before: number, signal: AbortSignal) => Promise<CloudCpChatEventsResponse>;
	project: (older: CloudCpClientEvent[], partial: boolean) => ConversationSnapshot;
}

export class CloudChatFind {
	private older: CloudCpClientEvent[] = [];
	private blocks = new Map<string, { text: string; blocks: string[]; renderMath?: boolean; mentions?: ConversationMessage["mentions"] }>();
	private snapshot?: ConversationSnapshot;
	private before?: number;
	private complete = false;
	failed = false;

	get hasPages() { return this.older.length > 0; }

	async load(history: CloudFindHistory, signal: AbortSignal, changed: () => void) {
		if (this.complete) return;
		this.failed = false;
		if (!this.hasPages) this.before = history.before;
		try {
			while (this.before !== undefined && !signal.aborted) {
				const page = await history.read(this.before, signal);
				if (signal.aborted) return;
				const next = page.nextBefore ?? page.events[0]?.sequence;
				if (typeof page.hasOlder !== "boolean" || (page.hasOlder && (!page.events.length || !(next > 0 && next < this.before)))) {
					this.failed = true;
					break;
				}
				this.older = [...page.events, ...this.older];
				this.complete = !page.hasOlder;
				this.before = page.hasOlder ? next : undefined;
				changed();
			}
		} catch {
			if (!signal.aborted) this.failed = true;
		}
		if (this.failed) changed();
	}

	async search(history: CloudFindHistory, source: ConversationSnapshot, query: string, signal: AbortSignal, renderMath: boolean, retained?: ConversationSnapshot) {
		const partial = this.before !== undefined || Boolean(history.pending);
		let snapshot = this.hasPages ? history.project(this.older, partial) : source;
		if (partial && retained?.conversationId === source.conversationId && retained.activeBranchId === source.activeBranchId) {
			const first = snapshot.items[0]?.sequence ?? Infinity;
			const currentIds = new Set(snapshot.items.map((item) => item.id));
			const earlier = retained.items.filter((item) => item.sequence < first && !currentIds.has(item.id));
			if (earlier.length) snapshot = mergeConversationPages([snapshot, { ...retained, items: earlier }]) ?? snapshot;
		}
		const hidden = hiddenTimelineTurnIds(snapshot);
		for (const turn of snapshot.turns) if (turn.rolledBack) hidden.add(turn.id);
		const occurrences: FindOccurrence[] = [];
		let start = performance.now();
		for (const item of snapshot.items) {
			if (item.kind !== "message" || item.continuation || item.origin === "automation" || item.origin === "daemon" ||
				(item.turnId && hidden.has(item.turnId))) continue;
			if (performance.now() - start > 6) {
				await new Promise((resolve) => setTimeout(resolve, 0));
				signal.throwIfAborted();
				start = performance.now();
			}
			let cached = this.blocks.get(item.id);
			const thread = item.fromAside;
			if (thread) {
				const blocks = [
					...(thread.framed ? [thread.requestText ?? appI18n.t("comment.card.sentThread")] : []),
					...(thread.quote || thread.anchorExcerpt ? [commentThreadQuote(thread)] : []),
					...thread.comments.map((comment) => comment.authorName + comment.text),
				].filter(Boolean);
				cached = { text: item.text, blocks };
			} else if (!cached || cached.text !== item.text || cached.renderMath !== renderMath || cached.mentions !== item.mentions) {
				const user = item.role === "user";
				if (user ? item.text.trimStart().startsWith("<ao-handoff-request") : isRemoteControlNoticeOnly(item.text)) continue;
				const body = user ? parseHumanMessageContent(item).body : item.text;
				cached = { text: item.text, renderMath, mentions: item.mentions, blocks: findBlocks(body, true, renderMath, { user, mentions: item.mentions }) };
				this.blocks.set(item.id, cached);
			}
			cached.blocks.forEach((text, block) => {
				for (const range of findTextRanges(text, query)) {
					occurrences.push({ messageId: item.id, revision: item.revision, sequence: item.sequence, block, ...range });
				}
			});
		}
		signal.throwIfAborted();
		this.snapshot = snapshot;
		return { occurrences, partial, snapshot };
	}

	window(hit: FindOccurrence) {
		const snapshot = this.snapshot;
		if (!snapshot) return;
		const index = snapshot.items.findIndex((item) => item.id === hit.messageId);
		if (index < 0) return;
		const items = snapshot.items.slice(Math.max(0, index - 20), index + 21);
		const turns = new Set(items.map((item) => item.turnId));
		return { ...snapshot, items, turns: snapshot.turns.filter((turn) => turns.has(turn.id)), oldestSequence: items[0].sequence };
	}
}
