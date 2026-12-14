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

export function SessionNotificationReader({ sessionId, hostId, conversationShown = true }: {
	sessionId: string;
	hostId?: string;
	conversationShown?: boolean;
}) {
	const mainViewVisible = useMainViewVisible();
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const attentive = useWindowAttention();
	const queryClient = useQueryClient();
	// Cache reads only: an observer would start or reshape NotificationRuntime's queries.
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
				return reconcileNotifications(queryClient);
			});
		void read.catch(() => {
			asked.current = "";
		});
	}, [attentive, conversationShown, hostId, mainViewVisible, queryClient, settingsOpen, unreadKey]);
	return null;
}
