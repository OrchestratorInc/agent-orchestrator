import { AoError } from "../../../shared/telemetry/ao-error";
import { ApiError, apiRequest } from "../api";
import type { ServerConfig } from "../config";

const API = "/api/v1";

/** Provider-owned background work (a dev server, tests, a subagent), not an OS process. */
export type BackgroundTask = {
	id: string;
	/** The run, when the provider gives reruns of one task ID their own. */
	runId?: string;
	kind: "shell" | "agent" | "other";
	description: string;
	/** The shell command line, when the provider reports one. */
	command?: string;
	state: "running" | "paused" | "completed" | "failed" | "stopped";
	startedAt?: string;
	endedAt?: string;
	/** This provider can stop this running task. */
	stoppable?: boolean;
};

/** One session's tasks. `unavailable` means the agent can't report them, not that none run. */
export type BackgroundTaskReading = {
	sessionId: string;
	availability: "ready" | "partial" | "unavailable";
	tasks: BackgroundTask[];
};

export type BackgroundTaskOutput = {
	sessionId: string;
	taskId: string;
	availability: "ready" | "unavailable";
	/** At most the last 200 lines, terminal escapes removed. */
	output: string;
	truncated?: boolean;
	stale?: boolean;
	logOutsideWorkspace?: boolean;
	logOmitted?: boolean;
	runId?: string;
};

const AVAILABILITY = new Set(["ready", "partial", "unavailable"]);

function isReading(value: unknown): value is BackgroundTaskReading {
	const data = value as Partial<BackgroundTaskReading> | null;
	return !!data && typeof data.sessionId === "string" && Array.isArray(data.tasks)
		&& data.tasks.every((task) => !!task && typeof task === "object")
		&& AVAILABILITY.has(String(data.availability));
}

/** Only the fields the phone reads, so an unchanged reading compares equal. */
function reading(data: BackgroundTaskReading): BackgroundTaskReading {
	return { sessionId: data.sessionId, availability: data.availability, tasks: data.tasks };
}

const taskPath = (sessionId: string, taskId: string) =>
	`${API}/sessions/${encodeURIComponent(sessionId)}/background-tasks/${encodeURIComponent(taskId)}`;

/** One session's tasks. Only an attached agent is asked: this read never wakes one. */
export async function getBackgroundTasks(cfg: ServerConfig, sessionId: string, init?: Pick<RequestInit, "signal">): Promise<BackgroundTaskReading> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/background-tasks`, init);
	const data: unknown = await res.json();
	if (!isReading(data)) throw new AoError("BACKGROUND_TASKS_INVALID", "Invalid background task response");
	return reading(data);
}

/** Every attached chat's tasks on one machine, in one request, for the Workers board. */
export async function listBackgroundTasks(cfg: ServerConfig, init?: Pick<RequestInit, "signal">): Promise<BackgroundTaskReading[]> {
	const res = await apiRequest(cfg, `${API}/sessions/background-tasks`, init);
	const data = (await res.json()) as { sessions?: unknown } | null;
	const sessions = data?.sessions;
	if (!Array.isArray(sessions) || !sessions.every(isReading)) throw new AoError("BACKGROUND_TASK_INVENTORY_INVALID", "Invalid background task inventory response");
	return sessions.map(reading);
}

/**
 * Stops one task. A 409 means it already settled or this provider can't stop
 * it: the next reading says which, so it is not an error here.
 */
export async function stopBackgroundTask(cfg: ServerConfig, sessionId: string, taskId: string): Promise<void> {
	try {
		await apiRequest(cfg, `${taskPath(sessionId, taskId)}/stop`, { method: "POST" });
	} catch (error) {
		if (error instanceof ApiError && error.status === 409) return;
		throw error;
	}
}

/** One task's latest output. `unavailable` is an answer: this agent keeps none. */
export async function getBackgroundTaskOutput(cfg: ServerConfig, sessionId: string, taskId: string, init?: Pick<RequestInit, "signal">): Promise<BackgroundTaskOutput> {
	const res = await apiRequest(cfg, `${taskPath(sessionId, taskId)}/output`, init);
	const data = (await res.json()) as Partial<BackgroundTaskOutput> | null;
	if (!data || typeof data.output !== "string" || (data.availability !== "ready" && data.availability !== "unavailable")) {
		throw new AoError("BACKGROUND_TASK_OUTPUT_INVALID", "Invalid background task output response");
	}
	return {
		sessionId: String(data.sessionId ?? sessionId),
		taskId: String(data.taskId ?? taskId),
		availability: data.availability,
		output: data.output,
		truncated: data.truncated,
		stale: data.stale,
		logOutsideWorkspace: data.logOutsideWorkspace,
		logOmitted: data.logOmitted,
		runId: data.runId,
	};
}
