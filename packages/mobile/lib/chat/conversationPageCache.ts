import { createMobileConversationPageCache, type ConversationPage } from "./snapshot";

/**
 * Every chat's loaded pages, kept for the app's life, so a chat opened again
 * shows its messages at once while it reads the latest (useMobileConversation).
 */
export const conversationPageCache = createMobileConversationPageCache();

export function conversationPageCacheKey(machine: string, scope: string): string {
	return `${machine}/${scope}`;
}

/**
 * Seeds a chat with a page read for it elsewhere (an agent switcher card), so
 * opening it shows those messages rather than a loader. A chat that already
 * holds pages keeps them.
 */
export function primeConversationPage(machine: string, sessionId: string, page: ConversationPage): void {
	if (!machine) return;
	const key = conversationPageCacheKey(machine, sessionId);
	if (!conversationPageCache.get(key)?.length) conversationPageCache.set(key, [page]);
}
