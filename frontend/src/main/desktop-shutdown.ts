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

export type QuitCheck = QuitRisk & { workIds: Set<string> };

export function needsQuitApproval(current: QuitCheck, approved?: QuitCheck): boolean {
	if (current.incomplete && !approved?.incomplete) return true;
	for (const id of current.workIds) if (!approved?.workIds.has(id)) return true;
	return false;
}

export async function readQuitRisk(options: DesktopDaemon, request: typeof fetch): Promise<QuitCheck> {
	const workIds = new Set<string>();
	const port = await ownedPort(options);
	if (!port) return { sessions: [], incomplete: false, workIds };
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
	let incomplete = !active || !subagents || !background;
	const readings = new Map((background ?? []).map((reading) => [reading.sessionId, reading]));
	const sessions: QuitRisk["sessions"] = [];
	function checkSession(id: string, session?: Session) {
		const reading = readings.get(id);
		readings.delete(id);
		if (session?.isTerminated) return;
		const tasks: string[] = [];
		for (const task of reading?.tasks ?? []) {
			if (task.state !== "running" && task.state !== "paused") continue;
			workIds.add(JSON.stringify(["task", id, reading?.controllerGeneration, task.id, task.runId, task.startedAt]));
			tasks.push(task.description || task.id);
		}
		const expectsTasks = session?.mode === "chat" && !session.hibernatedAt && !session.needsResume && session.status !== "exited";
		const uncertain = (session && session.statusReadiness !== "ready") || (reading ? reading.availability !== "ready" : expectsTasks);
		if (uncertain) {
			incomplete = true;
			workIds.add(JSON.stringify(["unknown", id]));
		}
		if (session && TURN_MAY_BE_IN_FLIGHT.has(session.status)) {
			workIds.add(JSON.stringify(["turn", id, session.terminalGeneration, reading?.controllerGeneration, session.lastUserMessageAt]));
		} else if (!tasks.length && !uncertain) return;
		const title = session?.terminalTitle || session?.displayName || session?.issueId || id;
		sessions.push({ id, title, tasks });
	}
	for (const session of [...(active ?? []), ...(subagents ?? [])]) checkSession(session.id, session);
	for (const id of readings.keys()) checkSession(id);
	return { sessions, incomplete, workIds };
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
