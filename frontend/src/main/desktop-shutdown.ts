import type { RunFileInfo } from "../shared/daemon-discovery";
import type { DaemonStatus } from "../shared/daemon-status";

export async function requestDesktopShutdown(options: {
	keepAlive: boolean;
	appRunId: string;
	status: DaemonStatus;
	preserveAgents(): boolean;
	readRunInfo(): Promise<RunFileInfo | null>;
	requestShutdown(port: number, body: { stopAgents: boolean; appRunId: string; expectedPid?: number }): Promise<{ ok: boolean; status: number }>;
}): Promise<boolean> {
	if (options.keepAlive || options.status.state !== "ready" || !options.status.port) return false;
	const info = await options.readRunInfo();
	if (!info || info.port !== options.status.port) {
		throw new Error("Daemon ownership changed before desktop quit");
	}
	if (info.owner !== "app") return false;
	if (!info.appRunId || info.appRunId !== options.appRunId) {
		throw new Error("Daemon app ownership changed before desktop quit");
	}
	// Planned restarts preserve agents, so the daemon skips its stop-agents
	// ownership check. Bind this request to the serving PID from the run file.
	const preserve = options.preserveAgents();
	if (preserve) {
		if (!Number.isSafeInteger(info.pid) || info.pid <= 1) return false;
		if (options.status.pid !== undefined && options.status.pid !== info.pid) return false;
	}
	const response = await options.requestShutdown(info.port, {
		stopAgents: !preserve,
		appRunId: options.appRunId,
		...(preserve ? { expectedPid: info.pid } : {}),
	});
	if (!response.ok) throw new Error(`Agent shutdown returned HTTP ${response.status}`);
	return true;
}
