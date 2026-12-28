import { useCallback, useEffect, useMemo } from "react";
import type { CloudCpClient } from "../../lib/cloud-cp/client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpSessionLive } from "../../lib/cloud-cp/types";
import type { BackgroundTask, BackgroundTaskReading } from "../../hooks/useBackgroundTasks";
import { sessionUiKey } from "../../lib/hosts";
import { useUiStore } from "../../stores/ui-store";
import { ComposerBackgroundTasks, isLive } from "../BackgroundTasks";

const LIVE_SETTLE_MS = 2_000;

const stillLive = (uiKey: string, taskId: string) =>
	Boolean(useUiStore.getState().inspectorSessions[uiKey]?.taskTabs?.some((tab) => tab.task.id === taskId && !tab.ended && isLive(tab.task)));

/** Stops one Cloud task through the control plane, for the composer strip and its side-panel tab. */
export function useCloudTaskStop(client: CloudCpClient, orgId: string | undefined, sessionId: string) {
	return useCallback(async (taskId: string) => {
		if (!orgId) return;
		try {
			await client.stopBackgroundTask(orgId, sessionId, taskId);
		} catch (error) {
			if (!(error instanceof CloudCpError) || error.status !== 409) throw error;
			// It already ended or cannot be stopped; the live stream says which.
			await new Promise((resolve) => window.setTimeout(resolve, LIVE_SETTLE_MS));
			if (stillLive(sessionUiKey(sessionId), taskId)) throw error;
		}
	}, [client, orgId, sessionId]);
}

/** The local chat's background-task tab, fed by the session's live stream instead of the daemon. */
export function CloudBackgroundTasks({ client, orgId, sessionId, live }: {
	client: CloudCpClient;
	orgId?: string;
	sessionId: string;
	live?: CloudCpSessionLive;
}) {
	const tasks = live?.backgroundTasks;
	const uiKey = sessionUiKey(sessionId);
	const reading = useMemo<BackgroundTaskReading | undefined>(
		() => (Array.isArray(tasks) ? { sessionId, controllerGeneration: "", availability: "ready", tasks } : undefined),
		[sessionId, tasks],
	);
	useEffect(() => {
		useUiStore.getState().syncTaskTabs(uiKey, reading?.tasks ?? []);
	}, [reading, uiKey]);
	// A chat that left the screen reads no stream: its live tasks can't offer Stop until it is back.
	useEffect(() => () => useUiStore.getState().syncTaskTabs(uiKey, []), [uiKey]);
	const seenFailures = useUiStore((state) => state.inspectorSessions[uiKey]?.seenFailedTasks);
	const openTask = useCallback((task: BackgroundTask) => useUiStore.getState().openTaskTab(uiKey, task), [uiKey]);
	const stopTask = useCloudTaskStop(client, orgId, sessionId);
	return <ComposerBackgroundTasks sessionId={sessionId} reading={reading} stopTask={stopTask} onOpenTask={openTask} seenFailures={seenFailures} />;
}
