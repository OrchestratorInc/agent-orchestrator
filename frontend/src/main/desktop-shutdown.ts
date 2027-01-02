import type { RunFileInfo } from "../shared/daemon-discovery";
import type { DaemonStatus } from "../shared/daemon-status";

export async function requestDesktopShutdown(options: {
	keepAlive: boolean;
	appRunId: string;
	status: DaemonStatus;
	preserveAgents(): boolean;
	canceled?(): boolean;
	readRunInfo(): Promise<RunFileInfo | null>;
	requestShutdown(port: number, body: { stopAgents: boolean; appRunId: string }): Promise<{ ok: boolean; status: number }>;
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
	// The quit may have been declined during the async ownership read.
	if (options.canceled?.()) return false;
	const response = await options.requestShutdown(info.port, {
		stopAgents: !options.preserveAgents(),
		appRunId: options.appRunId,
	});
	if (!response.ok) throw new Error(`Agent shutdown returned HTTP ${response.status}`);
	return true;
}
