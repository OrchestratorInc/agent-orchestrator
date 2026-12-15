import { useEffect, useRef, useState } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { clientForHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import type { WorkspaceSession } from "../types/workspace";

function useSeen(): boolean {
	const [attended, setAttended] = useState(false);
	const [visible, setVisible] = useState(() => document.visibilityState === "visible");
	useEffect(() => {
		let live = true;
		const stop = aoBridge.attention.onChange((value) => { if (live) setAttended(value); });
		void aoBridge.attention.get().then((value) => { if (live) setAttended(value); }, () => undefined);
		const onVisibility = () => setVisible(document.visibilityState === "visible");
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			live = false;
			stop();
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, []);
	return attended && visible;
}

/**
 * Tells the session's machine that its latest reply was read here, while the
 * person is at this desktop with the session open. The phone shows workers
 * with an unread reply; reading one on the desktop clears it there. Each reply
 * is sent once; a failed send is not retried until a newer reply arrives.
 */
export function useReportSessionRead(session: WorkspaceSession | undefined, hostId?: string): void {
	const seen = useSeen();
	const sent = useRef<string | null>(null);
	const id = session?.id;
	const replyAt = session && !session.cloud && session.unread === true ? session.replyAt : undefined;
	useEffect(() => {
		if (!seen || !id || !replyAt) return;
		const key = `${hostId ?? ""}\n${id}\n${replyAt}`;
		if (sent.current === key) return;
		sent.current = key;
		try {
			const client = hostId ? clientForHost(hostId as HostId) : apiClient;
			void client
				.POST("/api/v1/sessions/{sessionId}/read", { params: { path: { sessionId: id } }, body: { upTo: replyAt } })
				.catch(() => undefined);
		} catch {
			// A remote machine that is not connected has nothing to tell.
		}
	}, [hostId, id, replyAt, seen]);
}
