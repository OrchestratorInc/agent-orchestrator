import type { DaemonStatus } from "./daemon-status";

export const SLOW_DAEMON_START_MESSAGE =
	"Orchestrator daemon is still starting. Session recovery can take a while.";

const DATA_DIR_HELD = 'msg="waiting for another AO process to release the data dir"';
const DATA_DIR_ACQUIRED = 'msg="data dir lock acquired"';

/** Whether the starting daemon's log says it is waiting for another process to release the data dir. */
export function dataDirHeld(output: string): boolean {
	return output.lastIndexOf(DATA_DIR_HELD) > output.lastIndexOf(DATA_DIR_ACQUIRED);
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
		dataDirHeld: dataDirHeld(input.output),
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
	return { ...status, details, dataDirHeld: dataDirHeld(details) };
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
