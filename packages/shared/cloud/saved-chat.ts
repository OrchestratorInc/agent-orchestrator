import { CLOUD_CHAT_LATEST_PAGE } from "./chat-history";

import type { ConversationMessage } from "./conversation-types";

type Message = Pick<ConversationMessage, "kind" | "id" | "turnId" | "sequence" | "revision" | "role" | "origin" | "text" | "createdAt">;

export function savableMessage(item: Message | { kind: "activity" }): item is Message {
	return item.kind === "message" && (item.origin === "human" || item.origin === "provider") && Boolean(item.text);
}

export function savedChatPage({ sessionId, harness, items }: {
	sessionId: string; harness: string; items: readonly (Message | { kind: "activity" })[];
}) {
	const messages: (Message & { streaming: false })[] = [];
	const turns = new Map<string, { id: string; requestedAt: string; state: "recovered" }>();
	let bytes = 0;
	const encoder = new TextEncoder();
	for (let index = items.length - 1; index >= 0 && messages.length < CLOUD_CHAT_LATEST_PAGE; index--) {
		const item = items[index]!;
		if (!savableMessage(item)) continue;
		const { id, turnId, sequence, revision, role, origin, text, createdAt } = item;
		const message = { kind: "message", id, turnId, sequence, revision, role, origin, text, createdAt, streaming: false } as const;
		bytes += encoder.encode(JSON.stringify(message)).length;
		if (bytes > 300_000) break;
		messages.push(message);
		if (turnId) turns.set(turnId, { id: turnId, requestedAt: createdAt, state: "recovered" });
	}
	messages.reverse();
	return {
		conversationId: `cloud:${sessionId}`, sessionId, harness, mode: "chat" as const,
		controller: { state: "ready" as const }, settings: {}, hasMoreBefore: false,
		oldestSequence: messages[0]?.sequence ?? 0, latestSequence: messages.at(-1)?.sequence ?? 0,
		items: messages, turns: [...turns.values()].reverse(),
	};
}

export function readSavedChat(value: unknown, sessionId: string) {
	const page = value as Partial<ReturnType<typeof savedChatPage>> | null;
	if (!page || page.sessionId !== sessionId || typeof page.harness !== "string" ||
		!Array.isArray(page.items) || !page.items.length || page.items.length > CLOUD_CHAT_LATEST_PAGE) return;
	const ids = new Set<string>();
	for (const item of page.items) {
		if (item?.kind !== "message" || typeof item.id !== "string" || ids.has(item.id) ||
			(item.turnId !== undefined && typeof item.turnId !== "string") ||
			typeof item.text !== "string" || typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt)) ||
			!Number.isSafeInteger(item.sequence) || !Number.isSafeInteger(item.revision) ||
			(item.role !== "user" && item.role !== "assistant")) return;
		ids.add(item.id);
	}
	const safe = savedChatPage({ sessionId, harness: page.harness, items: page.items });
	return safe.items.length === page.items.length ? safe : undefined;
}

export function lostChatAccess(error: unknown) {
	return error instanceof Object && "status" in error && [403, 404, 410].includes(Number(error.status));
}

let generation = 0;
export const chatAccessGeneration = () => generation;
export const invalidateChatAccess = () => ++generation;

export type ChatScope = [baseUrl: string, account: string, org: string, session: string, shared: boolean, project?: string];
export type ChatFilter = (scope: ChatScope) => boolean;

const PREFIX = "cloud1/";

export function chatPageKey(...scope: ChatScope) {
	return PREFIX + JSON.stringify(scope[4] && scope[5] ? scope : scope.slice(0, 5));
}

export function matchesChat(key: string, filter: ChatFilter) {
	if (!key.startsWith(PREFIX)) return false;
	try {
		const scope = JSON.parse(key.slice(PREFIX.length));
		return Array.isArray(scope) && (scope.length === 5 || scope.length === 6) && filter(scope as ChatScope);
	} catch {
		return false;
	}
}

export function missingChats(org: string, sessions: readonly { id: string; isTerminated?: boolean }[]): ChatFilter {
	const kept = new Set(sessions.filter(s => !s.isTerminated).map(session => session.id));
	return ([, , owner, id, shared]) => !shared && owner === org && !kept.has(id);
}

export function missingSharedProjects(projects: readonly { orgId: string; id: string }[]): ChatFilter {
	const kept = new Set(projects.map(project => JSON.stringify([project.orgId, project.id])));
	return ([, , org, , shared, project]) => shared && project !== undefined && !kept.has(JSON.stringify([org, project]));
}

export function deniedProject(orgId: string, projectId: string): ChatFilter {
	return ([, , org, , shared, project]) => shared && org === orgId && project === projectId;
}

export function missingShares(sessions: readonly { orgId: string; id: string }[]): ChatFilter {
	const kept = new Set(sessions.map(session => JSON.stringify([session.orgId, session.id])));
	return ([, , org, id, shared]) => shared && !kept.has(JSON.stringify([org, id]));
}
