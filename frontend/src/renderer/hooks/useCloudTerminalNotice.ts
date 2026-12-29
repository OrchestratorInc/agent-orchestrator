import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef } from "react";
import { CloudCpError, type CloudCpClientEvent } from "../lib/cloud-cp";
import { CLOUD_CHAT_NEWEST, cloudChatEventsKey } from "../lib/cloud-chat-history";
import {
	addStreamedNoticeEvent,
	currentTerminalNotices,
	deliveredWaitingMessage,
	mergeTerminalNoticeEvents,
	TERMINAL_NOTICE_EVENT_TYPES,
	waitingNoticeIsOld,
	type TerminalNotice,
	type TerminalNoticeLog,
} from "../lib/cloud-terminal-notices";
import { useTerminalNoticeStore } from "../stores/terminal-notice-store";
import { sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudSessionEventListener } from "./useCloudSessionEvents";

const EMPTY_LOG: TerminalNoticeLog = { events: [], historyThrough: 0 };
const HISTORY_PAGE = 100;

/** The notice to show with a Cloud session's agent terminal, and how to dismiss it. */
export function useCloudTerminalNotice(session: WorkspaceSession): { notice?: TerminalNotice; dismiss: () => void } {
	const { client, ready, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const orgId = session.cloud?.orgId ?? "";
	const sessionId = session.id;
	const enabled = Boolean(ready && orgId && sessionIsActive(session));
	const queryKey = ["cloud-terminal-notices", orgId, sessionId] as const;
	const settle = useTerminalNoticeStore((state) => state.settle);
	const settled = useTerminalNoticeStore((state) => state.settled[sessionId]);

	const history = useQuery({
		queryKey,
		enabled,
		staleTime: 0,
		refetchOnWindowFocus: false,
		queryFn: async ({ signal }): Promise<TerminalNoticeLog> => {
			const read = (types?: readonly string[]) =>
				client.listChatEvents(orgId, sessionId, { before: CLOUD_CHAT_NEWEST, limit: HISTORY_PAGE, types }, { signal });
			const page = await read(TERMINAL_NOTICE_EVENT_TYPES).catch((error: unknown) => {
				if (error instanceof CloudCpError && error.status === 400) return read();
				throw error;
			});
			const shownInChat = queryClient.getQueryData<CloudCpClientEvent[]>(cloudChatEventsKey(orgId, sessionId))?.at(-1)?.sequence;
			if (shownInChat) settle(sessionId, "other", shownInChat);
			const held = queryClient.getQueryData<TerminalNoticeLog>(queryKey) ?? EMPTY_LOG;
			return {
				events: mergeTerminalNoticeEvents(held.events, page.events),
				historyThrough: Math.max(held.historyThrough, page.events.at(-1)?.sequence ?? 0),
			};
		},
	});
	const log = history.data ?? EMPTY_LOG;

	useCloudSessionEventListener({
		baseUrl,
		orgId,
		sessionId,
		enabled,
		types: TERMINAL_NOTICE_EVENT_TYPES,
		onEvent: (event) => {
			if (event.sessionId !== sessionId || !(TERMINAL_NOTICE_EVENT_TYPES as readonly string[]).includes(event.type)) return;
			queryClient.setQueryData<TerminalNoticeLog>(queryKey, (current = EMPTY_LOG) => addStreamedNoticeEvent(current, event));
		},
		onSkip: () => void queryClient.invalidateQueries({ queryKey, exact: true }),
		resumeAfter: () => {
			if (history.isPending) return "loading";
			return Math.max(log.historyThrough, log.events.at(-1)?.sequence ?? 0) || undefined;
		},
	});

	const notices = useMemo(() => (enabled ? currentTerminalNotices(log, settled) : []), [enabled, log, settled]);
	const waiting = notices.find((notice) => notice.kind === "waiting");
	const activity = session.activity?.state;
	const seen = useRef<{ sequence?: number; activity: typeof activity }>({ activity });
	useLayoutEffect(() => {
		const before = seen.current;
		seen.current = { sequence: waiting?.sequence, activity };
		if (!waiting) return;
		const over = before.sequence === waiting.sequence
			? deliveredWaitingMessage(before.activity, activity)
			: waitingNoticeIsOld(waiting, activity);
		if (over) settle(sessionId, "waiting", waiting.sequence);
	}, [activity, sessionId, settle, waiting]);

	const notice = notices[0];
	return {
		notice,
		dismiss: () => {
			if (notice) settle(sessionId, notice.kind === "waiting" ? "waiting" : "other", notice.sequence);
		},
	};
}
