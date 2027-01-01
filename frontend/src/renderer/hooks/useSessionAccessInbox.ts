import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { CloudCpError } from "../lib/cloud-cp";
import { SESSION_ACCESS_REQUESTED, subscribeCloudInboxStreamLive, subscribeLiveCloudNotificationEvents } from "../lib/cloud-notifications";
import { useCloudCp } from "./useCloudCp";

/** The session is not this person's to answer for, has ended, or its control plane takes no requests. */
export function isInboxClosed(error: unknown): boolean {
	return error instanceof CloudCpError && [403, 404, 409].includes(error.status);
}

/** The pending requests for access to a session, for its owner; read again when one arrives or closes, and when the event stream is back. */
export function useSessionAccessInbox(orgId: string, sessionId: string, enabled = true) {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const queryKey = ["session-access-inbox", baseUrl, userId, orgId, sessionId];
	const active = enabled && ready && Boolean(client.listSessionAccessRequests);
	const inbox = useQuery({
		queryKey,
		enabled: active,
		queryFn: ({ signal }) => client.listSessionAccessRequests(orgId, sessionId, { signal }),
		retry: (failures, error) => failures < 1 && !isInboxClosed(error),
		refetchOnWindowFocus: true,
	});
	useEffect(() => {
		if (!active) return;
		const refresh = () => { void queryClient.invalidateQueries({ queryKey: ["session-access-inbox", baseUrl, userId, orgId, sessionId] }); };
		const stopEvents = subscribeLiveCloudNotificationEvents(({ notification }) => {
			if (notification.type === SESSION_ACCESS_REQUESTED && notification.sessionId === sessionId) refresh();
		});
		const stopLive = subscribeCloudInboxStreamLive(refresh);
		return () => { stopEvents(); stopLive(); };
	}, [active, baseUrl, orgId, queryClient, sessionId, userId]);
	return { inbox, queryKey, client, active };
}
