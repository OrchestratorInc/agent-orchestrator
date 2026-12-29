import { useSyncExternalStore } from "react";

/** A request to open a chat at one of its items (such as its open question), scrolled to it and flashed. */
export type ChatItemFocus = { sessionKey: string; itemId: string; nonce: number };

let focus: ChatItemFocus | undefined;
let nonce = 0;
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

/** Asks the chat of `sessionKey` (its `sessionUiKey`) to land on `itemId`; replaces any earlier request. */
export function requestChatItemFocus(sessionKey: string, itemId: string): void {
	nonce += 1;
	focus = { sessionKey, itemId, nonce };
	emit();
}

/** Drops the request once the chat landed on it or gave up; a newer request stays. */
export function clearChatItemFocus(sessionKey: string, requestNonce: number): void {
	if (!focus || focus.sessionKey !== sessionKey || focus.nonce !== requestNonce) return;
	focus = undefined;
	emit();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useChatItemFocus(sessionKey: string): ChatItemFocus | undefined {
	return useSyncExternalStore(subscribe, () => (focus?.sessionKey === sessionKey ? focus : undefined));
}
