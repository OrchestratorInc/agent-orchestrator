import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import type { CloudCpClient } from "../../lib/cloud-cp/client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBackgroundTask, CloudCpSessionLive } from "../../lib/cloud-cp/types";
import { finishedTaskShownMs, type BackgroundTaskReading } from "../../hooks/useBackgroundTasks";
import { ComposerBackgroundTasks, isLive } from "../BackgroundTasks";

const LIVE_SETTLE_MS = 2_000;

const leavesAt = (task: CloudCpBackgroundTask) =>
	isLive(task) ? Infinity : task.endedAt ? Date.parse(task.endedAt) + finishedTaskShownMs : -Infinity;

/** The local chat's background-task tab, fed by the session's live stream instead of the daemon. */
export function CloudBackgroundTasks({ client, orgId, sessionId, live }: {
	client: CloudCpClient;
	orgId?: string;
	sessionId: string;
	live?: CloudCpSessionLive;
}) {
	const reported = live?.backgroundTasks;
	const [expiry, expire] = useReducer((count: number) => count + 1, 0);
	// The stream sends no frame when a finished task's time is up, and repeats the last one on reconnect.
	const tasks = useMemo(
		() => (Array.isArray(reported) ? reported.filter((task) => leavesAt(task) > Date.now()) : undefined),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[reported, expiry],
	);
	useEffect(() => {
		const next = Math.min(...(tasks ?? []).map(leavesAt));
		if (!Number.isFinite(next)) return;
		const timer = window.setTimeout(expire, Math.min(next - Date.now(), finishedTaskShownMs));
		return () => window.clearTimeout(timer);
	}, [tasks]);
	const reading = useMemo<BackgroundTaskReading | undefined>(
		() => (tasks ? { sessionId, controllerGeneration: "", availability: "ready", tasks } : undefined),
		[sessionId, tasks],
	);
	const latest = useRef(reading);
	useEffect(() => {
		latest.current = reading;
	}, [reading]);
	const stopTask = useCallback(async (taskId: string) => {
		if (!orgId) return;
		try {
			await client.stopBackgroundTask(orgId, sessionId, taskId);
		} catch (error) {
			if (!(error instanceof CloudCpError) || error.status !== 409) throw error;
			// It already ended or cannot be stopped; the live stream says which.
			await new Promise((resolve) => window.setTimeout(resolve, LIVE_SETTLE_MS));
			if (latest.current?.tasks.some((task) => task.id === taskId && isLive(task))) throw error;
		}
	}, [client, orgId, sessionId]);
	return <ComposerBackgroundTasks sessionId={sessionId} reading={reading} stopTask={stopTask} />;
}
