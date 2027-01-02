import { useEffect, useState } from "react";
import { invalidateChatAccess, matchesChat, readSavedChat, savedChatPage, type ChatFilter } from "../../../shared/cloud/saved-chat";
import type { ConversationSnapshot } from "../chat/types";

let removal = Promise.resolve();
const listeners = new Set<(filter: ChatFilter) => void>();

const allChats = () => true;
export function forgetCloudPages(filter: ChatFilter = allChats) {
	for (const notify of listeners) notify(filter);
	removal = import("../chat/savedConversations").then(({ conversationSaver, hashedPrefix }) =>
		conversationSaver.removeWhere(key => (filter === allChats && key.startsWith(hashedPrefix)) || matchesChat(key, filter))).catch(() => {});
	return removal;
}

export function useSavedCloudChat(key: string | undefined, sessionId: string, confirmed: number, live: ConversationSnapshot | null) {
	const [saved, setSaved] = useState<{ key: string; page: ConversationSnapshot }>();
	const [revoked, setRevoked] = useState<{ key: string; generation: number }>();
	const blocked = revoked?.key === key && revoked !== undefined && confirmed < revoked.generation;
	const loading = !live;
	useEffect(() => {
		if (!key) return;
		let current = true;
		let scope = key;
		const pending: ChatFilter[] = [];
		let resolving = loading && matchesChat(key, candidate => candidate[4] && !candidate[5]);
		const forget = (filter: ChatFilter) => {
			if (resolving) pending.push(filter);
			if (!matchesChat(scope, filter)) return;
			current = false;
			setSaved(undefined);
			setRevoked({ key, generation: invalidateChatAccess() });
		};
		listeners.add(forget);
		if (loading) void import("../chat/savedConversations").then(async ({ loadSavedConversation }) => {
			await removal;
			const page = readSavedChat(await loadSavedConversation(key, Date.now(), stored => { scope = stored; }), sessionId);
			resolving = false;
			if (pending.some(filter => matchesChat(scope, filter))) return;
			if (current && page) setSaved({ key, page });
		}).catch(() => {});
		return () => { current = false; listeners.delete(forget); };
	}, [key, sessionId, loading]);
	useEffect(() => {
		if (!key || !live || blocked) return;
		let current = true;
		void import("../chat/savedConversations").then(({ conversationSaver }) => {
			if (!current) return;
			const page = savedChatPage(live);
			if (page.items.length) conversationSaver.schedule(key, page);
			else if (!live.hasMoreBefore) {
				setSaved(undefined);
				removal = conversationSaver.removeWhere(candidate => candidate === key).catch(() => {});
			}
		}).catch(() => {});
		return () => { current = false; };
	}, [key, live, blocked]);
	return loading && saved?.key === key && !blocked ? saved?.page : undefined;
}
