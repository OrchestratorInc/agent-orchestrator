import { useEffect, useRef, useState } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { clientForHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import { useMainViewVisible } from "../lib/main-view-visibility";
import type { WorkspaceSession } from "../types/workspace";

const RETRY_MS = 10_000;
const VIEWED_MS = 5 * 60_000;

function useOnScreen(): boolean {
	const mainViewVisible = useMainViewVisible();
	const [visible, setVisible] = useState(() => document.visibilityState === "visible");
	useEffect(() => {
		const onVisibility = () => setVisible(document.visibilityState === "visible");
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);
	return visible && mainViewVisible;
}

function useSeen(): boolean {
	const onScreen = useOnScreen();
	const [attended, setAttended] = useState(false);
	useEffect(() => {
		let live = true;
		const stop = aoBridge.attention.onChange((value) => { if (live) setAttended(value); });
		void aoBridge.attention.get().then((value) => { if (live) setAttended(value); }, () => undefined);
		return () => {
			live = false;
			stop();
		};
	}, []);
	return attended && onScreen;
}

// Marks the shown reply read on its machine, which clears it on the phone.
export function useReportSessionRead(session: WorkspaceSession | undefined, hostId?: string): void {
	const seen = useSeen();
	const sent = useRef<string | null>(null);
	const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [retry, setRetry] = useState(0);
	const id = session?.id;
	const replyAt = session && !session.cloud && session.unread === true ? session.replyAt : undefined;
	useEffect(() => () => clearTimeout(retryTimer.current), []);
	useEffect(() => {
		if (!seen || !id || !replyAt) return;
		const key = `${hostId ?? ""}\n${id}\n${replyAt}`;
		if (sent.current === key) return;
		sent.current = key;
		const retryLater = () => {
			if (sent.current !== key) return;
			sent.current = null;
			clearTimeout(retryTimer.current);
			retryTimer.current = setTimeout(() => setRetry((count) => count + 1), RETRY_MS);
		};
		try {
			const client = hostId ? clientForHost(hostId as HostId) : apiClient;
			void client
				.POST("/api/v1/sessions/{sessionId}/read", { params: { path: { sessionId: id } }, body: { upTo: replyAt } })
				.then((result) => { if (result.error) retryLater(); }, retryLater);
		} catch {
			retryLater();
		}
	}, [hostId, id, replyAt, retry, seen]);
}

// Tells the session's machine it is on screen, which keeps a merged worker from being archived.
export function useReportSessionViewed(session: WorkspaceSession | undefined, hostId?: string): void {
	const onScreen = useOnScreen();
	const id = session?.cloud ? undefined : session?.id;
	useEffect(() => {
		if (!onScreen || !id) return;
		const report = async () => {
			const client = hostId ? clientForHost(hostId as HostId) : apiClient;
			await client.POST("/api/v1/sessions/{sessionId}/read", { params: { path: { sessionId: id } }, body: { viewed: true } });
		};
		const send = () => void report().catch(() => undefined);
		send();
		const timer = setInterval(send, VIEWED_MS);
		return () => clearInterval(timer);
	}, [hostId, id, onScreen]);
}
