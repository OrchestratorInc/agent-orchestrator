import { useEffect, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { clientForSessionHost } from "../lib/host-clients";
import { getEventsConnectionState, subscribeEventsConnection, useRemoteEventsConnected } from "../lib/events-connection";
import { isLocal, sessionUiKey } from "../lib/hosts";
import { markApiError } from "../lib/reported-errors";

export type BackgroundTaskReading = components["schemas"]["BackgroundTasksResponse"] & { firstReceivedAt?: number };
export type BackgroundTask = components["schemas"]["BackgroundTaskResponse"];
export const backgroundTasksQueryRoot = ["background-tasks"] as const;

function isTaskReading(data: BackgroundTaskReading | undefined): data is BackgroundTaskReading {
	return !!data && typeof data.sessionId === "string" && Array.isArray(data.tasks)
		&& data.tasks.every((task) => !!task && typeof task === "object")
		&& ["ready", "partial", "unavailable"].includes(data.availability);
}

const missingTaskRoute = new AoError("BACKGROUND_TASKS_UNSUPPORTED", "This host does not report background tasks");
markApiError(missingTaskRoute);

/** The daemon leaves a finished task out of readings this long after it ended. */
export const finishedTaskShownMs = 30_000;
/** Corrects a change nobody reported. The daemon's own copy expires sooner. */
const safetyReadMs = 60_000;

/**
 * Only attached providers are inspected; this read never wakes an agent.
 * Over the local event stream, a provider that reports changes is read again
 * on a change, when a finished task leaves the list and once a minute, and a
 * chat with no readable provider when its session changes and once a minute.
 */
export function useBackgroundTasks(sessionId: string, enabled: boolean, fast = false, hostId?: string) {
	const remote = hostId && !isLocal(hostId);
	const streaming = useRemoteEventsConnected(hostId);
	const connection = useSyncExternalStore(subscribeEventsConnection, getEventsConnectionState, getEventsConnectionState);
	return useQuery({
		queryKey: [...backgroundTasksQueryRoot, sessionUiKey(sessionId, hostId)],
		enabled,
		queryFn: async ({ signal, client, queryKey }): Promise<BackgroundTaskReading> => {
			const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/background-tasks", {
				params: { path: { sessionId } }, signal,
			});
			if (response?.status === 404) throw missingTaskRoute;
			if (error) throw error;
			if (!isTaskReading(data)) throw new Error("Invalid background task response");
			if (!remote || !data.observedAt) return data;
			const previous = client.getQueryData<BackgroundTaskReading>(queryKey);
			const sameSample = previous?.observedAt === data.observedAt && previous.controllerGeneration === data.controllerGeneration;
			return { ...data, firstReceivedAt: sameSample ? previous.firstReceivedAt : Date.now() };
		},
		refetchInterval: (query) => {
			if (query.state.error === missingTaskRoute) return 60_000;
			const reading = query.state.data;
			if (remote && streaming && reading?.watching && !query.state.error) {
				if (reading.tasks.some((task) => task.state !== "running" && task.state !== "paused")) return fast ? 2_000 : 5_000;
				return Math.max(1_000, (reading.firstReceivedAt ?? query.state.dataUpdatedAt) + safetyReadMs - Date.now());
			}
			if (connection === "connected" && !remote && !query.state.error
				&& (reading?.watching || reading?.availability === "unavailable")) {
				const leaves = reading.tasks.flatMap((task) => task.state === "running" || task.state === "paused" || !task.endedAt
					? [] : [Date.parse(task.endedAt) + finishedTaskShownMs]);
				// Counted from the daemon's sample: a read its copy answered must not postpone this one.
				const sampledAt = reading.observedAt ? Date.parse(reading.observedAt) : query.state.dataUpdatedAt;
				return Math.max(1_000, Math.min(sampledAt + safetyReadMs, ...leaves) - Date.now());
			}
			return fast ? 2_000 : 5_000;
		},
		staleTime: 1_000,
		retry: false,
	});
}

/**
 * Stops one provider-owned task. A 409 means it already settled or this
 * provider cannot stop it: the next reading tells the truth, so it is not an error.
 */
export function useStopBackgroundTask(sessionId: string, hostId?: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (taskId: string) => {
			const { error, response } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/background-tasks/{taskId}/stop", {
				params: { path: { sessionId, taskId } },
			});
			if (error && response.status !== 409) throw error;
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey: [...backgroundTasksQueryRoot, sessionUiKey(sessionId, hostId)] }),
	});
}

/** `lastRead`: the daemon no longer has this output, so it is the last one read. */
/**
 * `lastRead`: the daemon no longer has this output, so it is the last one read.
 * `keptLog`: the log read before the daemon left it out (`logOmitted`), which
 * `output` still leads with.
 */
export type BackgroundTaskOutput = components["schemas"]["BackgroundTaskOutputResponse"] & { lastRead?: boolean; keptLog?: string };

/** One run's output: a rerun under the same task id never shows the previous run's. */
export const backgroundTaskOutputQueryKey = (sessionId: string, taskId: string, runId?: string) =>
	["background-task-output", sessionId, taskId, runId ?? ""] as const;

/**
 * One task's latest output (the daemon keeps the last 200 lines). Polls every
 * second while `live`; otherwise reads once. Unchanged output keeps the same
 * object, so an idle task does not re-render its tab.
 *
 * Once the task is `over`, output the daemon no longer has (the chat ended or
 * the daemon restarted) stays as last read. The query is never collected, so
 * reopening the task much later still shows it. While the task runs, such a
 * read is a failed poll instead: the output read so far stays, with the error.
 */
export function useBackgroundTaskOutput(
	sessionId: string,
	taskId: string,
	runId: string | undefined,
	{ enabled, live, over, hostId }: { enabled: boolean; live: boolean; over: boolean; hostId?: string },
) {
	const queryClient = useQueryClient();
	const queryKey = backgroundTaskOutputQueryKey(sessionUiKey(sessionId, hostId), taskId, runId);
	return useQuery({
		queryKey,
		enabled,
		queryFn: async ({ signal }) => {
			const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/background-tasks/{taskId}/output", {
				params: { path: { sessionId, taskId } }, signal,
			});
			if (response?.status === 404) throw missingTaskRoute;
			if (error) throw error;
			if (!data || typeof data.output !== "string" || (data.availability !== "ready" && data.availability !== "unavailable")) {
				throw new AoError("BACKGROUND_TASK_OUTPUT_INVALID", "Invalid background task output response");
			}
			const previous = queryClient.getQueryData<BackgroundTaskOutput>(queryKey);
			// The task ID names a newer run now: its output isn't this run's, so
			// this run keeps what it read, or shows none.
			if (runId && data.runId && data.runId !== runId) {
				const none: BackgroundTaskOutput = { sessionId, taskId, availability: "unavailable", output: "" };
				return previous ?? none;
			}
			if (data.availability === "unavailable" && previous?.availability === "ready" && previous.output) {
				if (!over) throw new AoError("BACKGROUND_TASK_OUTPUT_UNAVAILABLE", "Background task output unavailable");
				return previous.lastRead ? previous : { ...previous, lastRead: true };
			}
			// The daemon left out a log another writer took over: keep the log read
			// before, followed by whatever the task printed itself since.
			const log = previous?.availability === "ready" ? previous.keptLog ?? (previous.logOmitted ? "" : previous.output) : "";
			if (data.availability === "ready" && data.logOmitted && log) {
				const own = data.output.replace(/^\n+|\n+$/g, "");
				const output = !own || log.endsWith(own) ? log : `${log}\n${own}`;
				return { ...data, output, keptLog: log, truncated: Boolean(previous?.truncated || data.truncated) };
			}
			return data as BackgroundTaskOutput;
		},
		refetchInterval: (query) => !live ? false : query.state.error === missingTaskRoute ? 60_000 : 1_000,
		gcTime: Infinity,
		retry: false,
	});
}

/**
 * Drops the cached output of task runs the side panel no longer lists, so a
 * pruned row frees its log; output queries are otherwise never collected.
 */
export function useReleaseTaskOutputs(sessionId: string, tabs: readonly { task: { id: string; runId?: string } }[] | undefined) {
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!sessionId || !tabs) return;
		const kept = new Set(tabs.map(({ task }) => `${task.id}\n${task.runId ?? ""}`));
		queryClient.removeQueries({
			queryKey: ["background-task-output", sessionId],
			predicate: (query) => !kept.has(`${String(query.queryKey[2])}\n${String(query.queryKey[3] ?? "")}`),
		});
	}, [queryClient, sessionId, tabs]);
}
