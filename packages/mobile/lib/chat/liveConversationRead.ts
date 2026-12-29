import {
	conversationTailFloor,
	mergeConversationTail,
	settledConversationRows,
	type ConversationTailEcho,
	type ConversationTailRequest,
} from "./conversationTail";
import type { ConversationPage } from "./snapshot";

export const LIVE_PAGE_REWINDOW_MESSAGES = 150;
/** A tail read keeps older turns as first read; a turn can still change after a newer one starts (its artifact list), so reads go whole this often. */
export const LIVE_PAGE_FULL_READ_MS = 60_000;

function messageCount(page: ConversationPage): number {
	let count = 0;
	for (const item of page.items) if (item.kind === "message") count++;
	return count;
}

export type LiveReadDeps = {
	full: () => Promise<ConversationPage>;
	tail: (request: ConversationTailRequest) => Promise<{ page: ConversationPage; echo: ConversationTailEcho }>;
	current: () => ConversationPage | undefined;
};

export type LiveRead = { page: ConversationPage; kind: "tail" | "full" | "untailed" };

export async function readLiveConversationPage(prior: ConversationPage | undefined, deps: LiveReadDeps, tailUsable: boolean, fullDue = false): Promise<LiveRead> {
	const floor = prior && tailUsable && !fullDue && messageCount(prior) <= LIVE_PAGE_REWINDOW_MESSAGES ? conversationTailFloor(prior) : 0;
	if (!prior || floor < 1) return { page: await deps.full(), kind: "full" };
	const request: ConversationTailRequest = { floor, settled: settledConversationRows(prior, floor) };
	const { page, echo } = await deps.tail(request);
	if (echo.afterSequence === undefined && echo.settledThrough === undefined) return { page, kind: "untailed" };
	const current = deps.current() ?? prior;
	const merged = mergeConversationTail(current, page, request, echo);
	if (merged) return { page: merged, kind: "tail" };
	return { page: await deps.full(), kind: "full" };
}
