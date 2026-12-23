import { useIsFocused } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { getConversationTail } from "../chat/api";
import { CLOUD_CHAT_NEWEST } from "../cloud/chatHistory";
import type { CloudClient } from "../cloud/client";
import { useCloud } from "../cloud/CloudProvider";
import { cloudConversationSnapshot } from "../cloud/conversation";
import { isCloudHost } from "../cloud/mapping";
import type { CloudSession } from "../cloud/types";
import type { ServerConfig } from "../config";
import { hostedRowKey, type HostedProjectRow } from "../hostedRows";
import { useApp } from "../store";
import { latestShownMessage, type LatestMessage } from "./latestMessage";

/** Messages in the first read: usually the last question and its answer. */
const TAIL = 6;
/** How much further back a tail of only hidden wakes is read. */
const LOOKBACK = 40;
const CLOUD_TAIL_EVENTS = 100;
const CLOUD_TAIL_TYPES = "chat.user_message,chat.assistant_delta,chat.activity,chat.turn_interrupted,chat.input_requested,chat.input_resolved";

/** A chat's newest shown message, null when it shows none; undefined when that is not known. */
export type LatestMessages = ReadonlyMap<string, LatestMessage | null>;

async function readMachine(config: ServerConfig, sessionId: string): Promise<LatestMessage | null | undefined> {
	const tail = await getConversationTail(config, sessionId, TAIL);
	const newest = latestShownMessage(tail, true);
	if (newest) return newest;
	if (!tail.hasMoreBefore) return null;
	const older = await getConversationTail(config, sessionId, LOOKBACK, tail.oldestSequence);
	return latestShownMessage({ ...tail, items: [...older.items, ...tail.items], turns: [...older.turns, ...tail.turns] }, true) ?? (older.hasMoreBefore ? undefined : null);
}

async function readCloud(client: CloudClient, orgId: string, session: CloudSession, v2: boolean): Promise<LatestMessage | null | undefined> {
	const page = await client.listChatEvents(orgId, session.id, { before: CLOUD_CHAT_NEWEST, limit: CLOUD_TAIL_EVENTS, types: CLOUD_TAIL_TYPES });
	// An older control plane answers with the chat's start.
	if (page.hasOlder === undefined) return undefined;
	return latestShownMessage(cloudConversationSnapshot(session, page.events ?? [], { partial: page.hasOlder }), v2) ?? (page.hasOlder ? undefined : null);
}

/** Each orchestrator's newest message, by its session, read again only when that orchestrator moves. */
export function useLatestMessages(rows: readonly HostedProjectRow[]): LatestMessages {
	const { configForHost } = useApp();
	const { client, org, status, sessions } = useCloud();
	const orgId = status === "ready" ? org?.id : undefined;
	const focused = useIsFocused();
	const [messages, setMessages] = useState<LatestMessages>(() => new Map());
	const stamps = useRef(new Map<string, string>());
	useEffect(() => {
		if (!focused) return;
		for (const { project, link } of rows) {
			if (!link?.id || link.mode !== "chat") continue;
			const key = hostedRowKey(project.hostId, link.id);
			const stamp = JSON.stringify([link.status, link.activityAt, link.updatedAt, link.latestMessage]);
			if (stamps.current.get(key) === stamp) continue;
			let read: Promise<LatestMessage | null | undefined>;
			if (isCloudHost(project.hostId)) {
				const session = sessions.find((item) => item.id === link.id);
				if (!orgId || !session) continue;
				read = readCloud(client, orgId, session, !project.opensInV2);
			} else {
				const config = configForHost(project.hostId);
				if (!config) continue;
				read = readMachine(config, link.id);
			}
			stamps.current.set(key, stamp);
			const current = () => stamps.current.get(key) === stamp;
			read.then((message) => {
				if (message !== undefined && current()) setMessages((held) => new Map(held).set(key, message));
			}, () => {
				if (current()) stamps.current.delete(key);
			});
		}
	}, [client, configForHost, focused, orgId, rows, sessions]);
	return messages;
}
