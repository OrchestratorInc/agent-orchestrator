import type { DaemonStatus } from "./daemon-status";

export const SLOW_DAEMON_START_MESSAGE =
	"Orchestrator daemon is still starting. Session recovery can take a while.";

const DATA_DIR_HELD = /msg="waiting for another AO process to release the data dir".*\(pid (\d+)\)/;
const DATA_DIR_ACQUIRED = 'msg="data dir lock acquired"';

/** The process the starting daemon waits on for the data dir, from its log; undefined once it has the lock. */
export function dataDirHolderPid(output: string): number | undefined {
	const held = DATA_DIR_HELD.exec(output);
	if (!held || output.includes(DATA_DIR_ACQUIRED, held.index)) return undefined;
	return Number(held[1]);
}

type SlowDaemonStartupInput = {
	output: string;
	executablePath: string;
	workingDirectory: string;
	handshakePath: string | null;
};

export function slowDaemonStartupStatus(input: SlowDaemonStartupInput): DaemonStatus {
	return {
		state: "starting",
		message: SLOW_DAEMON_START_MESSAGE,
		dataDirHolderPid: dataDirHolderPid(input.output),
		details: startupDetails(input),
		executablePath: input.executablePath,
		workingDirectory: input.workingDirectory,
	};
}

export function isSlowDaemonStartupStatus(status: DaemonStatus): boolean {
	return status.state === "starting" && status.message === SLOW_DAEMON_START_MESSAGE;
}

export function refreshSlowDaemonStartupDetails(status: DaemonStatus, output: string): DaemonStatus {
	const details = output.trim();
	if (!isSlowDaemonStartupStatus(status) || !details || details === status.details) {
		return status;
	}
	return { ...status, details, dataDirHolderPid: dataDirHolderPid(details) };
}

function startupDetails(input: SlowDaemonStartupInput): string {
	const output = input.output.trim();
	if (output) return output;
	return [
		"No startup output was captured yet.",
		`Executable: ${input.executablePath}`,
		`Working directory: ${input.workingDirectory}`,
		`Expected port confirmation from: ${input.handshakePath ?? "running.json"}`,
	].join("\n");
}
