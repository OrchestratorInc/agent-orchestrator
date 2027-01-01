import { useEffect, useState } from "react";
import { matchesChat, readSavedChat, savedChatPage, type ChatFilter } from "../../../shared/cloud/saved-chat";
import type { ConversationSnapshot } from "../chat/types";

let removal = Promise.resolve();
const listeners = new Set<(filter: ChatFilter) => void>();

export function forgetCloudPages(filter: ChatFilter = () => true) {
	for (const notify of listeners) notify(filter);
	removal = import("../chat/savedConversations").then(({ conversationSaver }) =>
		conversationSaver.removeWhere(key => matchesChat(key, filter))).catch(() => {});
	return removal;
}

export function useSavedCloudChat(key: string | undefined, sessionId: string, live: ConversationSnapshot | null) {
	const [saved, setSaved] = useState<{ key: string; page: ConversationSnapshot }>();
	const [blocked, setBlocked] = useState<string>();
	const loading = !live;
	useEffect(() => {
		if (!key) return;
		let current = true;
		const forget = (filter: ChatFilter) => {
			if (!matchesChat(key, filter)) return;
			current = false;
			setSaved(undefined);
			setBlocked(key);
		};
		listeners.add(forget);
		if (loading) void import("../chat/savedConversations").then(async ({ loadSavedConversation }) => {
			await removal;
			const page = readSavedChat(await loadSavedConversation(key), sessionId);
			if (current && page) setSaved({ key, page });
		}).catch(() => {});
		return () => { current = false; listeners.delete(forget); };
	}, [key, sessionId, loading]);
	useEffect(() => {
		if (!key || !live || key === blocked) return;
		let current = true;
		void import("../chat/savedConversations").then(({ conversationSaver }) => {
			if (!current) return;
			const page = savedChatPage(live);
			if (page.items.length) conversationSaver.schedule(key, page);
			else if (!live.hasMoreBefore) return conversationSaver.removeWhere(candidate => candidate === key);
		}).catch(() => {});
		return () => { current = false; };
	}, [key, live, blocked]);
	return loading && saved?.key === key && key !== blocked ? saved?.page : undefined;
}
