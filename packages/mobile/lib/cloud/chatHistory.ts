import { forgetOnCloudAccountChange } from "./accountCaches";
import type { CloudClientEvent } from "./types";
import type { CloudChatHistory } from "../../../shared/cloud/chat-history";
export {
	CLOUD_CHAT_NEWEST, CLOUD_CHAT_LATEST_PAGE, CLOUD_CHAT_RECENT_MS, CLOUD_CHAT_OLDER_PAGE,
	CLOUD_CHAT_READ_BACK_PAGES, CLOUD_CHAT_READ_BACK_WAIT_MS, readCloudChatEvents,
	readOlderCloudChatEvents, prependOlderCloudEvents, streamedCloudChatEvents,
	type CloudChatHistory, type CloudChatRead, type CloudChatOlderRead,
} from "../../../shared/cloud/chat-history";

// A chat left a moment ago reopens from what it held, and reads only what is
// newer: the desktop keeps a closed Cloud chat for an hour. A few chats, so a
// long one's events do not linger in memory for every session opened.
const RETAIN_MS = 60 * 60_000;
const MAX_RETAINED = 8;
let generation = 0;
const retained = new Map<string, { at: number; events: CloudClientEvent[]; history: CloudChatHistory | undefined }>();

export function cloudChatKey(baseUrl: string, orgId: string, sessionId: string, account = ""): string {
	return `${generation}:${JSON.stringify([baseUrl, account, orgId, sessionId])}`;
}

/** What a chat held when it was last open, within the hour. */
export function retainedCloudChat(key: string): { events: CloudClientEvent[]; history: CloudChatHistory | undefined } | undefined {
	const entry = retained.get(key);
	if (!entry) return undefined;
	if (Date.now() - entry.at > RETAIN_MS) {
		retained.delete(key);
		return undefined;
	}
	return entry;
}

export function retainCloudChat(key: string, events: CloudClientEvent[], history: CloudChatHistory | undefined): void {
	if (!key.startsWith(`${generation}:`)) return;
	retained.delete(key);
	retained.set(key, { at: Date.now(), events, history });
	if (retained.size > MAX_RETAINED) retained.delete(retained.keys().next().value!);
}

/** Forgets every held chat: on sign-out and an account switch, so the next account never reads the last one's. */
export function clearCloudChats(): void {
	generation++;
	retained.clear();
}
forgetOnCloudAccountChange(clearCloudChats);
