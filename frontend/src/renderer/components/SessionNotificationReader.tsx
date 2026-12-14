import { useEffect, useMemo, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useCachedQueryData } from "../hooks/useCloudScriptRuns";
import { markRemoteNotificationsRead, remoteNotificationsQueryKey } from "../hooks/useRemoteNotifications";
import { useWindowAttention } from "../hooks/useWindowAttention";
import { useMainViewVisible } from "../lib/main-view-visibility";
import {
	getCachedNotifications,
	markAllCachedNotificationsRead,
	markAllNotificationsRead,
	reconcileNotifications,
	unreadNotificationsQueryKey,
	type NotificationDTO,
	type NotificationsCache,
	type NotificationsPage,
} from "../lib/notifications";
import { useUiStore } from "../stores/ui-store";

/**
 * Reads a local or remote session's notifications while the session is on
 * screen in the focused window: opening the session reads the ones it raised,
 * and so does one that arrives while the person watches it. Checking the
 * session is the acknowledgement, so the badge never waits on the bell.
 * Settings covering the session does not count. It reads only the unread
 * lists NotificationRuntime keeps live, and is its own component so the lists
 * and window focus it watches never re-render the session view.
 */
export function SessionNotificationReader({ sessionId, hostId, conversationShown = true }: {
	sessionId: string;
	/** The remote computer the session runs on; local when absent. */
	hostId?: string;
	/** The session's conversation is in front: no file or other tab covers it. */
	conversationShown?: boolean;
}) {
	const mainViewVisible = useMainViewVisible();
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const attentive = useWindowAttention();
	const queryClient = useQueryClient();
	// Read from the cache, never as an observer, so this never starts or reshapes
	// the runtime's queries.
	const local = useCachedQueryData<NotificationsCache>(unreadNotificationsQueryKey, !hostId);
	const remote = useCachedQueryData<NotificationsPage>(remoteNotificationsQueryKey(hostId ?? "", "unread"), Boolean(hostId));
	const unreadIds = useMemo(() => {
		const rows: NotificationDTO[] = hostId ? remote?.notifications ?? [] : getCachedNotifications(local);
		return rows.filter((row) => row.sessionId === sessionId && row.status === "unread").map((row) => row.id);
	}, [hostId, local, remote, sessionId]);
	const unreadKey = unreadIds.join("|");
	const asked = useRef("");
	useEffect(() => {
		if (settingsOpen || !attentive || !mainViewVisible || !conversationShown || unreadKey === "" || asked.current === unreadKey) return;
		asked.current = unreadKey;
		const ids = unreadKey.split("|");
		const read = hostId
			? markRemoteNotificationsRead(hostId, ids, queryClient)
			: markAllNotificationsRead(ids).then((updatedCount) => {
				markAllCachedNotificationsRead(queryClient, ids, updatedCount);
				// The live read event may already have refreshed these rows.
				return reconcileNotifications(queryClient);
			});
		void read.catch(() => {
			// Asked again the next time the session's unread rows change.
			asked.current = "";
		});
	}, [attentive, conversationShown, hostId, mainViewVisible, queryClient, settingsOpen, unreadKey]);
	return null;
}
