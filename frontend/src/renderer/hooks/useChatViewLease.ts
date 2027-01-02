import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { clientForSessionHost } from "../lib/host-clients";
import { conversationQueryKey, conversationSettled } from "./useConversation";

const CHAT_VIEW_RENEW_MS = 25_000;

/**
 * Tells the daemon a chat is on screen while `active`: viewing wakes a
 * hibernated chat and keeps an idle one from hibernating. The session's own
 * view and each other session's chat shown in a split pane hold one.
 */
export function useChatViewLease(sessionId: string, hostId: string | undefined, active: boolean): void {
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!active) return;
		const viewId = crypto.randomUUID();
		let left = false;
		let activated = false;
		let refreshed = false;
		let renewedAt = 0;
		let pending = Promise.resolve();
		let renewal: number | undefined;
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
			activated = true;
			pending = pending.catch(() => {}).then(() => {
				return left ? undefined : setViewActive(true);
			});
			return pending;
		};
		const refreshAfterWakeError = () => {
			if (left || hostId) return;
			void queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) });
		};
		const stopRenewal = () => {
			if (renewal !== undefined) {
				window.clearInterval(renewal);
				renewal = undefined;
			}
		};
		const startRenewal = () => {
			if (left || document.hidden || renewal !== undefined) return;
			renewal = window.setInterval(() => {
				if (document.hidden) {
					stopRenewal();
					return;
				}
				void renewView().catch(refreshAfterWakeError);
			}, CHAT_VIEW_RENEW_MS);
		};
		const syncVisibility = () => {
			if (document.hidden) {
				stopRenewal();
				return;
			}
			if (renewedAt === 0 || Date.now() - renewedAt >= CHAT_VIEW_RENEW_MS) {
				void renewView().catch(refreshAfterWakeError);
			}
			startRenewal();
		};
		if (!document.hidden) {
			void renewView().catch(refreshAfterWakeError);
			startRenewal();
		}
		document.addEventListener("visibilitychange", syncVisibility);
		return () => {
			left = true;
			stopRenewal();
			document.removeEventListener("visibilitychange", syncVisibility);
			if (activated) void setViewActive(false).catch(() => {});
		};
	}, [active, hostId, queryClient, sessionId]);
}
