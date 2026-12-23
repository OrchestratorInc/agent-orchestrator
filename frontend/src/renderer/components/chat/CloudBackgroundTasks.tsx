import { useCallback, useMemo } from "react";
import type { CloudCpClient } from "../../lib/cloud-cp/client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpSessionLive } from "../../lib/cloud-cp/types";
import type { BackgroundTaskReading } from "../../hooks/useBackgroundTasks";
import { ComposerBackgroundTasks } from "../BackgroundTasks";

/** The local chat's background-task tab, fed by the session's live stream instead of the daemon. */
export function CloudBackgroundTasks({ client, orgId, sessionId, live }: {
	client: CloudCpClient;
	orgId?: string;
	sessionId: string;
	live?: CloudCpSessionLive;
}) {
	const tasks = live?.backgroundTasks;
	const reading = useMemo<BackgroundTaskReading | undefined>(
		() => (Array.isArray(tasks) ? { sessionId, controllerGeneration: "", availability: "ready", tasks } : undefined),
		[sessionId, tasks],
	);
	const stopTask = useCallback(async (taskId: string) => {
		if (!orgId) return;
		try {
			await client.stopBackgroundTask(orgId, sessionId, taskId);
		} catch (error) {
			// It already ended or cannot be stopped; the live stream says which.
			if (!(error instanceof CloudCpError) || error.status !== 409) throw error;
		}
	}, [client, orgId, sessionId]);
	return <ComposerBackgroundTasks sessionId={sessionId} reading={reading} stopTask={stopTask} />;
}
