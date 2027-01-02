import { useIsFocused } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { getConversationTail } from "../chat/api";
import { CLOUD_CHAT_NEWEST } from "../cloud/chatHistory";
import type { CloudClient } from "../cloud/client";
import { useCloud } from "../cloud/CloudProvider";
import { forgetOnCloudAccountChange } from "../cloud/accountCaches";
import { cloudConversationSnapshot } from "../cloud/conversation";
import { CLOUD_HOST_ID, isCloudHost } from "../cloud/mapping";
import type { CloudSession } from "../cloud/types";
import type { ServerConfig } from "../config";
import { hostedRowKey, type HostedProjectRow } from "../hostedRows";
import { useApp } from "../store";
import { latestShownMessage, type LatestMessage } from "./latestMessage";
import { readUntilOf } from "./unreadReplies";

/** Messages in the first read: usually the last question and its answer. */
const TAIL = 6;
/** How much further back a tail of only hidden wakes is read. */
const LOOKBACK = 40;
const CLOUD_TAIL_EVENTS = 100;
const CLOUD_TAIL_TYPES = "chat.user_message,chat.turn_steered,chat.assistant_delta,chat.activity,chat.turn_interrupted,chat.input_requested,chat.input_resolved";

/** A chat's newest shown message, null when it shows none; undefined when that is not known. */
export type LatestMessages = ReadonlyMap<string, LatestMessage | null>;

async function readMachine(config: ServerConfig, link: NonNullable<HostedProjectRow["link"]>): Promise<LatestMessage | null | undefined> {
	const tail = await getConversationTail(config, link.id, TAIL);
	const newest = latestShownMessage(tail, true, tail.hasMoreBefore);
	const readUntil = readUntilOf(link.readAt);
	const moreUnread = link.unread === true && newest?.replies.every((at) => at > readUntil);
	if (!tail.hasMoreBefore || (newest && !moreUnread)) return newest ?? null;
	const older = await getConversationTail(config, link.id, LOOKBACK, tail.oldestSequence);
	return latestShownMessage({ ...tail, items: [...older.items, ...tail.items], turns: [...older.turns, ...tail.turns] }, true, older.hasMoreBefore) ?? (older.hasMoreBefore ? undefined : null);
}

async function readCloud(client: CloudClient, orgId: string, session: CloudSession, v2: boolean): Promise<LatestMessage | null | undefined> {
	const page = await client.listChatEvents(orgId, session.id, { before: CLOUD_CHAT_NEWEST, limit: CLOUD_TAIL_EVENTS, types: CLOUD_TAIL_TYPES, priority: "prefetch" });
	// An older control plane answers with the chat's start.
	if (page.hasOlder === undefined) return undefined;
	return latestShownMessage(cloudConversationSnapshot(session, page.events ?? [], { partial: page.hasOlder }), v2, page.hasOlder) ?? (page.hasOlder ? undefined : null);
}

// Held once for every screen: the strip and the Projects list show the same chats.
let messages: LatestMessages = new Map();
const stamps = new Map<string, { stamp: string }>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
};
function put(next: LatestMessages): void {
	messages = next;
	for (const listener of listeners) listener();
}

export function forgetLatestMessages(keep: (key: string) => boolean = () => false): void {
	for (const key of stamps.keys()) if (!keep(key)) stamps.delete(key);
	put(new Map([...messages].filter(([key]) => keep(key))));
}
const CLOUD_KEY = hostedRowKey(CLOUD_HOST_ID, "").slice(0, -2);
forgetOnCloudAccountChange(() => forgetLatestMessages((key) => !key.startsWith(CLOUD_KEY)));

/** Reads each orchestrator's newest message while its screen is shown, again only when that orchestrator moves. */
export function useReadLatestMessages(rows: readonly HostedProjectRow[]): void {
	const { configForHost } = useApp();
	const { client, org, status, sessions } = useCloud();
	const orgId = status === "ready" ? org?.id : undefined;
	const focused = useIsFocused();
	useEffect(() => {
		if (!focused) return;
		for (const { project, link } of rows) {
			if (!link?.id || link.mode !== "chat") continue;
			const key = hostedRowKey(project.hostId, link.id);
			const stamp = JSON.stringify([link.status, link.activityAt, link.updatedAt, link.latestMessage]);
			if (stamps.get(key)?.stamp === stamp) continue;
			let read: Promise<LatestMessage | null | undefined>;
			if (isCloudHost(project.hostId)) {
				const session = sessions.find((item) => item.id === link.id);
				if (!orgId || !session) continue;
				read = readCloud(client, orgId, session, !project.opensInV2);
			} else {
				const config = configForHost(project.hostId);
				if (!config) continue;
				read = readMachine(config, link);
			}
			const owner = { stamp };
			stamps.set(key, owner);
			const current = () => stamps.get(key) === owner;
			read.then((message) => {
				if (message !== undefined && current()) put(new Map(messages).set(key, message));
			}, () => {
				if (current()) stamps.delete(key);
			});
		}
	}, [client, configForHost, focused, orgId, rows, sessions]);
}

/** Each orchestrator's newest message, by its session. */
export function useLatestMessages(rows: readonly HostedProjectRow[]): LatestMessages {
	useReadLatestMessages(rows);
	return useSyncExternalStore(subscribe, () => messages);
}

/** The newest message one orchestrator's screen already read. */
export function useLatestMessage(hostId: string, sessionId: string | undefined): LatestMessage | null | undefined {
	return useSyncExternalStore(subscribe, () => (sessionId ? messages.get(hostedRowKey(hostId, sessionId)) : undefined));
}
