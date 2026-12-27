import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { clientForHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import { useMainViewVisible } from "../lib/main-view-visibility";
import type { WorkspaceSession } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";

const RETRY_MS = 10_000;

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

/** Sends each key once, and a failed one again while the chat stays in view. */
function useSendOnce() {
	const sent = useRef<string | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [retry, setRetry] = useState(0);
	useEffect(() => () => clearTimeout(timer.current), []);
	const start = useCallback((key: string) => {
		if (sent.current === key) return undefined;
		sent.current = key;
		return () => {
			if (sent.current !== key) return;
			sent.current = null;
			clearTimeout(timer.current);
			timer.current = setTimeout(() => setRetry((count) => count + 1), RETRY_MS);
		};
	}, []);
	return { retry, start };
}

// Marks the shown reply read on its machine, which clears it on the phone.
export function useReportSessionRead(session: WorkspaceSession | undefined, hostId?: string): void {
	const seen = useSeen();
	const { retry, start } = useSendOnce();
	const id = session?.id;
	const replyAt = session && !session.cloud && session.unread === true ? session.replyAt : undefined;
	useEffect(() => {
		if (!seen || !id || !replyAt) return;
		const retryLater = start(`${hostId ?? ""}\n${id}\n${replyAt}`);
		if (!retryLater) return;
		try {
			const client = hostId ? clientForHost(hostId as HostId) : apiClient;
			void client
				.POST("/api/v1/sessions/{sessionId}/read", { params: { path: { sessionId: id } }, body: { upTo: replyAt } })
				.then((result) => { if (result.error) retryLater(); }, retryLater);
		} catch {
			retryLater();
		}
	}, [hostId, id, replyAt, retry, seen, start]);
}

/** Marks the shown replies of a Cloud chat read for the person's other devices. A shared one's list has no mark to clear. */
export function useReportCloudSessionRead(session: WorkspaceSession, replyTimes?: readonly number[]): void {
	const seen = useSeen();
	const orgId = session.cloud && !session.cloud.shared ? session.cloud.orgId : undefined;
	const { client, ready } = useCloudCp(orgId !== undefined);
	const { retry, start } = useSendOnce();
	const newest = Math.max(0, ...(replyTimes ?? []));
	const unread = newest > (Date.parse(session.readAt ?? "") || 0);
	useEffect(() => {
		if (!seen || !ready || !orgId || !unread) return;
		const retryLater = start(`${session.id}\n${newest}`);
		if (!retryLater) return;
		client.markSessionRead(orgId, session.id, new Date(newest).toISOString()).catch((error: unknown) => {
			// An older Cloud has no such route.
			if (!(error instanceof CloudCpError && error.status === 404)) retryLater();
		});
	}, [client, newest, orgId, ready, retry, seen, session.id, start, unread]);
}
