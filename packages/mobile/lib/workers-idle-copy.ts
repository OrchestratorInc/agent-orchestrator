import { relativeTime } from "./notificationView";
import { reachStatus, type MachineReach } from "./machineConnection";
import type { ConnStatus } from "./store";

export type WorkersIdleInput = {
	/** Machines in scope that are `connection`, by name (see idleFleet). Empty when none is known by name. */
	machines: string[];
	connection: ConnStatus;
	/** When the newest worker in scope last did anything; absent with no history. */
	lastFinishedAt?: string;
	now?: number;
};

/**
 * What the board says when nothing is running.
 *
 * A status report, not a pitch: which machine is quiet, and how long since
 * anything happened. A machine that is connecting or offline has not sent its
 * workers, so it is never called idle. "Spawn a worker to get started" told a returning user
 * nothing they didn't know.
 */
export function workersIdleCopy({ machines, connection, lastFinishedAt, now = Date.now() }: WorkersIdleInput) {
	const status = connection === "connecting"
		? machines.length === 1 ? `Connecting to ${machines[0]}…` : "Connecting…"
		: connection === "closed"
			? machines.length === 1 ? `Not connected to ${machines[0]}.`
				: machines.length > 1 ? `Not connected to ${machines.length} machines.`
					: "Not connected to your machine."
			: machines.length === 1 ? `${machines[0]} is idle.`
				: machines.length > 1 ? `All ${machines.length} machines are idle.`
					: "Your machine is idle.";
	const since = lastFinishedAt ? relativeTime(lastFinishedAt, now) : "";
	const history = !since ? "New workers will show up here."
		: since === "now" ? "Last worker finished just now."
			: `Last worker finished ${since} ago.`;
	// Only a machine that has answered can say nothing is running on it.
	return { title: connection === "open" ? "Nothing running" : "Nothing to show yet", status, history };
}

/**
 * Which machines the idle state may call idle, and the lamp it shows.
 *
 * Only an open machine has sent its workers, so it is the only kind that can be
 * called idle: with one open and another still connecting, the open one is named
 * and the other is not counted yet. With none open, the connecting ones are
 * named instead. `hosts` is the scope the board shows (the selected machine, or
 * the whole fleet); an empty list falls back to the single-host `connection`.
 */
export function idleFleet(
	hosts: readonly { name: string; connection: ConnStatus; reach?: MachineReach }[],
	connection: ConnStatus,
): Pick<WorkersIdleInput, "machines" | "connection"> {
	if (hosts.length === 0) return { machines: [], connection };
	// Read from each machine's reach: one whose route is being checked again
	// after a resume is still the connected machine it was, and one being
	// retried is still offline, never "connecting".
	const statuses = hosts.map((host) => ({ name: host.name, status: reachStatus(host) }));
	const fleet: ConnStatus = statuses.some((host) => host.status === "open") ? "open"
		: statuses.some((host) => host.status === "connecting") ? "connecting" : "closed";
	return { machines: statuses.filter((host) => host.status === fleet).map((host) => host.name), connection: fleet };
}
