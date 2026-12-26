import type { components } from "../api/schema";
import { TURN_MAY_BE_IN_FLIGHT, type QuitRisk } from "../shared/quit-risk";
import type { RunFileInfo } from "../shared/daemon-discovery";
import type { DaemonStatus } from "../shared/daemon-status";

type DesktopDaemon = {
	keepAlive: boolean;
	appRunId: string;
	status: DaemonStatus;
	readRunInfo(): Promise<RunFileInfo | null>;
};

async function ownedPort(options: DesktopDaemon): Promise<number | null> {
	if (options.keepAlive || options.status.state !== "ready" || !options.status.port) return null;
	const info = await options.readRunInfo();
	if (!info || info.port !== options.status.port) {
		throw new Error("Daemon ownership changed before desktop quit");
	}
	if (info.owner !== "app") return null;
	if (!info.appRunId || info.appRunId !== options.appRunId) {
		throw new Error("Daemon app ownership changed before desktop quit");
	}
	return info.port;
}

export async function readQuitRisk(options: DesktopDaemon, request: typeof fetch): Promise<QuitRisk> {
	const port = await ownedPort(options);
	if (!port) return { sessions: [], incomplete: false };
	const signal = AbortSignal.timeout(1500);
	const read = async <T>(query: string) => {
		const response = await request(`http://127.0.0.1:${port}/api/v1/sessions${query}`, { signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return (await response.json() as { sessions: T[] }).sessions;
	};
	type Session = components["schemas"]["ControllersSessionView"];
	const [active, subagents, background] = await Promise.all([
		read<Session>("?active=true").catch(() => undefined),
		read<Session>("?active=true&kind=subagent").catch(() => undefined),
		read<components["schemas"]["BackgroundTasksResponse"]>("/background-tasks").catch(() => undefined),
	]);
	const jobs = new Map<string, string[]>();
	for (const { sessionId, tasks } of background ?? []) {
		const live = tasks.filter((task) => task.state === "running" || task.state === "paused");
		if (live.length) jobs.set(sessionId, live.map((task) => task.description || task.id));
	}
	const sessions: QuitRisk["sessions"] = [];
	for (const session of [...(active ?? []), ...(subagents ?? [])]) {
		const tasks = jobs.get(session.id) ?? [];
		jobs.delete(session.id);
		if (session.isTerminated || (!tasks.length && !TURN_MAY_BE_IN_FLIGHT.has(session.status))) continue;
		const title = session.terminalTitle || session.displayName || session.issueId || session.id;
		sessions.push({ id: session.id, title, tasks });
	}
	for (const [id, tasks] of jobs) sessions.push({ id, title: id, tasks });
	return { sessions, incomplete: !active || !subagents || !background };
}

export async function requestDesktopShutdown(options: DesktopDaemon & {
	preserveAgents(): boolean;
	requestShutdown(port: number, body: { stopAgents: boolean; appRunId: string }): Promise<{ ok: boolean; status: number }>;
}): Promise<boolean> {
	const port = await ownedPort(options);
	if (!port) return false;
	const response = await options.requestShutdown(port, {
		stopAgents: !options.preserveAgents(),
		appRunId: options.appRunId,
	});
	if (!response.ok) throw new Error(`Agent shutdown returned HTTP ${response.status}`);
	return true;
}
