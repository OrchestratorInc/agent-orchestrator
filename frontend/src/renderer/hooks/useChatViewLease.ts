import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { clientForSessionHost } from "../lib/host-clients";
import { conversationQueryKey, conversationSettled } from "./useConversation";

const CHAT_VIEW_LEASE_MS = 30_000;

/**
 * Tells the daemon a chat is on screen while `active`: viewing wakes a
 * hibernated chat and keeps an idle one from hibernating. The lease renews
 * while the window is shown and is released on leaving. The session's own view
 * and each other session's chat shown in a split pane hold one.
 */
export function useChatViewLease(sessionId: string, hostId: string | undefined, active: boolean): void {
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!active) return;
		const viewId = crypto.randomUUID();
		let left = false;
		let refreshed = false;
		let renewedAt = Date.now();
		let pending = Promise.resolve();
		const setViewActive = async (viewing: boolean) => {
			try {
				const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/chat-view", {
					params: { path: { sessionId } },
					body: { viewId, active: viewing },
				});
				if (error) throw error;
				if (viewing) renewedAt = Date.now();
				// Remote conversations already refresh every two seconds. A ready or
				// working chat hears every change through events, so only a chat still
				// waking or stopped is refreshed here; refreshing a settled one reloaded
				// every page it had on each return.
				if (viewing && !left && !refreshed && !hostId) {
					refreshed = true;
					if (!conversationSettled(queryClient, sessionId)) {
						void queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) });
					}
				}
			} finally {
				// Release a late registration too; leaving must not wait on wake.
				if (viewing && left) void setViewActive(false).catch(() => {});
			}
		};
		const renewView = () => {
			pending = pending.catch(() => {}).then(() => {
				return left ? undefined : setViewActive(true);
			});
			return pending;
		};
		const refreshAfterWakeError = () => {
			if (left || hostId) return;
			void queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) });
		};
		const leaseLapsed = () => Date.now() - renewedAt > CHAT_VIEW_LEASE_MS;
		void renewView().catch(refreshAfterWakeError);
		const renewal = window.setInterval(() => {
			if (document.hidden && leaseLapsed()) return;
			void renewView().catch(refreshAfterWakeError);
		}, 10_000);
		const renewOnReturn = () => {
			if (!document.hidden && leaseLapsed()) void renewView().catch(refreshAfterWakeError);
		};
		document.addEventListener("visibilitychange", renewOnReturn);
		return () => {
			left = true;
			window.clearInterval(renewal);
			document.removeEventListener("visibilitychange", renewOnReturn);
			void setViewActive(false).catch(() => {});
		};
	}, [active, hostId, queryClient, sessionId]);
}
