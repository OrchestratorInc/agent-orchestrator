import { useEffect, useRef, useState } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { clientForHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import { useMainViewVisible } from "../lib/main-view-visibility";
import type { WorkspaceSession } from "../types/workspace";
import { useHostConnection } from "./useHostConnection";

function useSeen(): boolean {
	const mainViewVisible = useMainViewVisible();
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
	return attended && visible && mainViewVisible;
}

// Marks the shown reply read on its machine, which clears it on the phone.
export function useReportSessionRead(session: WorkspaceSession | undefined, hostId?: string): void {
	const seen = useSeen();
	const { baseUrl } = useHostConnection(hostId as HostId | undefined);
	const sent = useRef<string | null>(null);
	const id = session?.id;
	const replyAt = session && !session.cloud && session.unread === true ? session.replyAt : undefined;
	useEffect(() => {
		if (!seen || !id || !replyAt) return;
		const key = `${hostId ?? ""}\n${id}\n${replyAt}`;
		if (sent.current === key) return;
		sent.current = key;
		const retryLater = () => { if (sent.current === key) sent.current = null; };
		try {
			const client = hostId ? clientForHost(hostId as HostId) : apiClient;
			void client
				.POST("/api/v1/sessions/{sessionId}/read", { params: { path: { sessionId: id } }, body: { upTo: replyAt } })
				.then((result) => { if (result.error) retryLater(); }, retryLater);
		} catch {
			retryLater();
		}
	}, [baseUrl, hostId, id, replyAt, seen]);
}
