import { useEffect, useState } from "react";
import { done } from "./remote-chat-cache";
import { invalidateChatAccess, matchesChat, readSavedChat, savableMessage, savedChatPage, type ChatFilter } from "../../../../packages/shared/cloud/saved-chat";
import type { ConversationSnapshot } from "../types/conversation";

let account = "";
export const chatAccount = () => account;
export function switchChatAccount(next: string) {
	if (account === next) return;
	account = next;
	forgetCloudPages(([, user]) => !next || user !== next);
}

const WEEK = 7 * 24 * 60 * 60_000;
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; page: ConversationSnapshot }>();
const listeners = new Set<(filter: ChatFilter) => void>();
let database: Promise<IDBDatabase> | undefined;

async function pages() {
	database ??= new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open("ao-cloud-chats", 1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore("pages", { keyPath: "key" }).createIndex("time", "at");
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => { database = undefined; reject(request.error); };
	});
	return (await database).transaction("pages", "readwrite").objectStore("pages");
}

export function forgetCloudPages(filter: ChatFilter = () => true) {
	for (const notify of listeners) notify(filter);
	for (const [key, { timer }] of pending) {
		if (!matchesChat(key, filter)) continue;
		clearTimeout(timer);
		pending.delete(key);
	}
	if (typeof indexedDB === "undefined") return;
	void pages().then(async store => {
		for (const key of await done(store.getAllKeys())) {
			if (typeof key === "string" && matchesChat(key, filter)) store.delete(key);
		}
	}).catch(() => {});
}

async function write(key: string, page: ConversationSnapshot) {
	const store = await pages();
	const data = savedChatPage(page);
	if (!data.items.length) {
		if (!page.hasMoreBefore) store.delete(key);
		return;
	}
	const at = Date.now();
	store.put({ key, at, data });
	const index = store.index("time");
	for (const expired of await done(index.getAllKeys(IDBKeyRange.upperBound(at - WEEK)))) store.delete(expired);
	const keys = await done(index.getAllKeys());
	for (const oldest of keys.slice(0, -50)) store.delete(oldest);
}

export function useSavedCloudChat(key: string | undefined, sessionId: string, live: ConversationSnapshot | undefined, loading: boolean, confirmed = 0) {
	const [saved, setSaved] = useState<{ key: string; page: ConversationSnapshot }>();
	const [revoked, setRevoked] = useState<{ key: string; generation: number }>();
	const blocked = revoked?.key === key && revoked !== undefined && confirmed < revoked.generation;
	useEffect(() => {
		if (!key || typeof indexedDB === "undefined") return;
		let current = true;
		const forget = (filter: ChatFilter) => {
			if (!matchesChat(key, filter)) return;
			current = false;
			setSaved(undefined);
			setRevoked({ key, generation: invalidateChatAccess() });
		};
		listeners.add(forget);
		if (loading) void pages().then(async store => {
			const entry = await done(store.get(key));
			if (!current || entry?.key !== key || !Number.isFinite(entry.at) || entry.at > Date.now() || Date.now() - entry.at >= WEEK) return;
			const page = readSavedChat(entry.data, sessionId);
			if (page) setSaved({ key, page });
		}).catch(() => {});
		return () => { current = false; listeners.delete(forget); };
	}, [key, sessionId, loading]);
	useEffect(() => {
		if (!key || !live || blocked || typeof indexedDB === "undefined") return;
		const previous = pending.get(key);
		if (!live.hasMoreBefore && !live.items.some(savableMessage)) {
			setSaved(undefined);
			if (previous) clearTimeout(previous.timer);
			pending.delete(key);
			void write(key, live).catch(() => {});
			return;
		}
		if (previous) {
			previous.page = live;
			return;
		}
		const timer = setTimeout(() => {
			const next = pending.get(key);
			pending.delete(key);
			if (next) void write(key, next.page).catch(() => {});
		}, 1000);
		pending.set(key, { timer, page: live });
	}, [key, live, blocked]);
	return loading && saved && saved.key === key && !blocked ? saved.page : undefined;
}
