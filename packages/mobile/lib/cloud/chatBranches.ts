import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CloudClient } from "./client";
import { CHAT_BRANCH_ACTIVATED_EVENT } from "./conversation";
import { cloudErrorMessage } from "./errors";
import type { CloudClientEvent } from "./types";

const RETRY_MS = 5_000;
const NONE_HIDDEN: ReadonlySet<string> = new Set();

/** The hidden turns read for each branch switch this app has seen, so a chat reopened shows at once. */
const known = new Map<string, ReadonlySet<string>>();

export type ShownCloudChat = { events: CloudClientEvent[]; hiddenTurnIds: ReadonlySet<string> };

/**
 * The events to draw and which of their turns are on branches not shown. Each
 * edit or version switch says so with an event, and which turns that hides is
 * read after it; until then the chat stays as it was, or loads.
 */
export function useShownCloudChat(input: {
	client: CloudClient; orgId: string | undefined; sessionId: string; chatKey: string | undefined; events: CloudClientEvent[]; active: boolean;
}): { shown?: ShownCloudChat; error?: string; retry(): Promise<void> | undefined } {
	const { client, orgId, sessionId, chatKey, events, active } = input;
	const activation = useMemo(() => events.findLast((event) => event.type === CHAT_BRANCH_ACTIVATED_EVENT), [events]);
	const branchKey = chatKey && activation ? `${chatKey}#${activation.sequence}` : undefined;
	const branchId = (activation?.payload as { branchId?: string } | undefined)?.branchId;
	const [read, setRead] = useState<{ key: string; hidden?: ReadonlySet<string>; error?: string }>();
	const hidden = !branchKey ? NONE_HIDDEN : (read?.key === branchKey ? read.hidden : undefined) ?? known.get(branchKey);
	const waiting = hidden === undefined;
	const retryRead = useRef<() => Promise<void>>(undefined);
	const retry = useCallback(() => retryRead.current?.(), []);
	useEffect(() => {
		if (!active || !waiting || !orgId || !branchKey) return;
		const abort = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let pending: Promise<void> | undefined;
		const read = async () => {
			try {
				const { activeBranchId, hiddenTurnIds } = await client.getChatBranches(orgId, sessionId, abort.signal);
				if (abort.signal.aborted) return;
				const next = new Set(hiddenTurnIds);
				// Another branch was shown since: its own event reads these again.
				if (activeBranchId === branchId) known.set(branchKey, next);
				setRead({ key: branchKey, hidden: next });
			} catch (cause) {
				if (abort.signal.aborted) return;
				setRead({ key: branchKey, error: cloudErrorMessage(cause) });
				timer = setTimeout(() => void load(), RETRY_MS);
			}
		};
		const load = () => {
			if (pending) return pending;
			clearTimeout(timer);
			pending = read().finally(() => { pending = undefined; });
			return pending;
		};
		retryRead.current = load;
		void load();
		return () => { abort.abort(); clearTimeout(timer); retryRead.current = undefined; };
	}, [active, branchId, branchKey, client, orgId, sessionId, waiting]);
	const current = useMemo(() => hidden ? { events, hiddenTurnIds: hidden } : undefined, [events, hidden]);
	const settled = useRef<{ chatKey: string | undefined; chat: ShownCloudChat }>(undefined);
	useEffect(() => {
		if (current) settled.current = { chatKey, chat: current };
	}, [chatKey, current]);
	return {
		retry,
		shown: current ?? (settled.current?.chatKey === chatKey ? settled.current?.chat : undefined),
		...(waiting && read?.key === branchKey && read?.error ? { error: read.error } : {}),
	};
}

/** The hidden turns for events read outside the chat, by the chat's rule: none until a branch was switched. */
export async function hiddenCloudTurns(client: Pick<CloudClient, "getChatBranches">, orgId: string, sessionId: string, events: readonly CloudClientEvent[]): Promise<ReadonlySet<string>> {
	if (!events.some((event) => event.type === CHAT_BRANCH_ACTIVATED_EVENT)) return NONE_HIDDEN;
	return new Set((await client.getChatBranches(orgId, sessionId)).hiddenTurnIds);
}
