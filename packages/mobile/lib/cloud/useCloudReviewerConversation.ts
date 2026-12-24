import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAppActive, subscribeAppActive } from "../appStatePoll";
import type { ConversationSnapshot } from "../chat/types";
import type { CloudClient } from "./client";
import { appendCloudEvents, cloudConversationSnapshot } from "./conversation";
import { cloudErrorMessage } from "./errors";
import type { CloudClientEvent, CloudSession } from "./types";

// A Cloud review that runs in Chat, as the desktop shows it
// (useCloudReviewerConversation): the review's own events, polled, read by
// the session chat's projection, and the person's follow-ups and stop. Its
// approvals are declined in the sandbox, so it never asks.

const POLL_MS = 1_500;

/**
 * A review conversation's events as the session chat's: review.* events
 * become chat.* ones and their reviewTurnId the turnId, so the Cloud chat
 * projection reads them unchanged.
 */
export function reviewEventsAsChat(events: readonly CloudClientEvent[]): CloudClientEvent[] {
	return events.flatMap((event) => {
		if (!event.type.startsWith("review.")) return [];
		const payload = event.payload && typeof event.payload === "object" ? event.payload as Record<string, unknown> : {};
		const { reviewTurnId, ...rest } = payload;
		return [{ ...event, type: `chat.${event.type.slice("review.".length)}`, payload: { ...rest, turnId: reviewTurnId } }];
	});
}

/** Everything after what is held, page by page. */
export async function loadReviewChatEvents(client: Pick<CloudClient, "listReviewChatEvents">, orgId: string, sessionId: string, reviewRunId: string, existing: readonly CloudClientEvent[], signal?: AbortSignal): Promise<CloudClientEvent[]> {
	let events = [...existing];
	let after = existing.at(-1)?.sequence ?? 0;
	for (;;) {
		const page = await client.listReviewChatEvents(orgId, sessionId, reviewRunId, { after, limit: 500, signal });
		events = appendCloudEvents(events, page.events);
		if (!page.hasMore) return events;
		if (page.nextAfter <= after) throw new Error("Review event cursor did not advance.");
		after = page.nextAfter;
	}
}

export type CloudReviewerConversation = {
	snapshot?: ConversationSnapshot;
	loading: boolean;
	error?: string;
	/** Sends a follow-up; resolves with its id once the control plane has it. */
	send(text: string): Promise<string>;
	interrupt(): Promise<void>;
	refresh(): Promise<void>;
};

export function useCloudReviewerConversation(input: {
	client: CloudClient;
	orgId: string | undefined;
	/** The worker the review belongs to: its events and messages are under it. */
	session: CloudSession | undefined;
	reviewRunId: string;
	/** The reviewer's own agent, beside the worker's. */
	harness?: string;
	active: boolean;
	newKey(): string;
}): CloudReviewerConversation {
	const { client, orgId, session, reviewRunId, harness, active, newKey } = input;
	const sessionId = session?.id;
	const [events, setEvents] = useState<CloudClientEvent[]>();
	const [error, setError] = useState<string>();
	const held = useRef<CloudClientEvent[]>([]);
	const identityToken = useRef(0);
	const currentIdentity = useRef({ client, orgId, sessionId, reviewRunId });
	currentIdentity.current = { client, orgId, sessionId, reviewRunId };
	const loadingToken = useRef<number | null>(null);
	const pendingRefresh = useRef(false);
	const mounted = useRef(true);
	const activeRef = useRef(active);
	activeRef.current = active;
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			identityToken.current += 1;
			loadingToken.current = null;
			pendingRefresh.current = false;
		};
	}, []);

	const refresh = useCallback(async (retainIfBusy = false) => {
		if (!orgId || !sessionId || !reviewRunId) return;
		const latest = currentIdentity.current;
		if (latest.client !== client || latest.orgId !== orgId || latest.sessionId !== sessionId || latest.reviewRunId !== reviewRunId) return;
		const token = identityToken.current;
		if (loadingToken.current === token) {
			if (retainIfBusy) pendingRefresh.current = true;
			return;
		}
		loadingToken.current = token;
		try {
			const next = await loadReviewChatEvents(client, orgId, sessionId, reviewRunId, held.current);
			if (token !== identityToken.current) return;
			held.current = next;
			setEvents(next);
			setError(undefined);
		} catch (cause) {
			if (token !== identityToken.current) return;
			setError(cloudErrorMessage(cause));
			setEvents((current) => current ?? held.current);
		} finally {
			if (loadingToken.current === token) loadingToken.current = null;
			if (token === identityToken.current && pendingRefresh.current && mounted.current && activeRef.current && isAppActive()) {
				pendingRefresh.current = false;
				void refresh();
			} else if (token === identityToken.current) {
				pendingRefresh.current = false;
			}
		}
	}, [client, orgId, reviewRunId, sessionId]);

	// A different review starts from nothing.
	useEffect(() => {
		identityToken.current += 1;
		loadingToken.current = null;
		pendingRefresh.current = false;
		held.current = [];
		setEvents(undefined);
		setError(undefined);
	}, [client, orgId, reviewRunId, sessionId]);

	useEffect(() => {
		if (!active) return;
		let timer: ReturnType<typeof setInterval> | undefined;
		const start = () => {
			void refresh(true);
			if (!timer) timer = setInterval(() => void refresh(), POLL_MS);
		};
		const stop = () => {
			if (!timer) return;
			clearInterval(timer);
			timer = undefined;
		};
		if (isAppActive()) start();
		const unsubscribe = subscribeAppActive((appActive) => {
			if (appActive) start();
			else stop();
		});
		return () => { pendingRefresh.current = false; stop(); unsubscribe(); };
	}, [active, refresh]);

	const snapshot = useMemo(() => {
		if (!events || !session) return undefined;
		const projected = cloudConversationSnapshot({ ...session, harness: harness || session.harness }, reviewEventsAsChat(events));
		return { ...projected, conversationId: `cloud-review:${reviewRunId}` };
	}, [events, harness, reviewRunId, session]);

	const send = useCallback(async (text: string) => {
		if (!orgId || !sessionId) throw new Error("Sign in to Orchestrator Cloud first.");
		const token = identityToken.current;
		const key = newKey();
		try {
			await client.sendReviewChatMessage(orgId, sessionId, reviewRunId, text, key);
		} catch (cause) {
			throw new Error(cloudErrorMessage(cause), { cause });
		}
		if (token === identityToken.current) void refresh();
		return key;
	}, [client, newKey, orgId, refresh, reviewRunId, sessionId]);

	const interrupt = useCallback(async () => {
		if (!orgId || !sessionId) return;
		const token = identityToken.current;
		try {
			await client.interruptReviewChat(orgId, sessionId, reviewRunId);
		} catch (cause) {
			throw new Error(cloudErrorMessage(cause), { cause });
		}
		if (token === identityToken.current) void refresh();
	}, [client, orgId, refresh, reviewRunId, sessionId]);

	return { snapshot, loading: events === undefined && !error, error, send, interrupt, refresh };
}
