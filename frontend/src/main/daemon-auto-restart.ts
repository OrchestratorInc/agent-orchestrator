// Bounded auto-restart policy for the app-owned daemon. When the daemon child
// exits unexpectedly while the app is still running, the supervisor respawns it
// with capped exponential backoff so sessions recover without the user clicking
// the failure banner. A sliding window of recent unexpected exits bounds the
// retries: a daemon that keeps dying past the window is left on the manual
// banner instead of being restarted forever. Because the window is time-based,
// a daemon that stays up long enough has its older exits age out, so retries
// resume on a later crash rather than staying disabled for the session.

/** Unexpected exits allowed within one window before auto-restart gives up. */
export const DAEMON_AUTO_RESTART_MAX_ATTEMPTS = 6;
/** Window over which recent unexpected exits are counted, in milliseconds. */
export const DAEMON_AUTO_RESTART_WINDOW_MS = 5 * 60_000;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;

export type DaemonAutoRestartPlan =
	| { action: "restart"; attempt: number; delayMs: number }
	| { action: "give_up" };

/** Exit facts used to tell a crash from a deliberate stop. */
export type DaemonExitFacts = {
	/** Whether the liveness run-file is still on disk after the child exited. */
	runFilePresent: boolean;
	/** PID named by the run-file, or null when it is absent or unparseable. */
	runFilePid: number | null;
	/** PID of the child that just exited, or null when unknown. */
	childPid: number | null;
	code: number | null;
	signal: string | null;
	/** True when the daemon exited after an intentional stop (e.g. `ao stop`). */
	intentionalStop?: boolean;
	/** True when the daemon exited because another daemon already owns the port or data dir. */
	anotherDaemonRunning?: boolean;
};

/**
 * Whether daemon output shows the HTTP server entered a requested shutdown
 * (such as `ao stop` via POST /shutdown) before exiting on a drain timeout.
 */
export function daemonOutputIndicatesRequestedStop(output: string | undefined): boolean {
	if (!output) return false;
	return /shutdown requested over HTTP|graceful shutdown exceeded/i.test(output);
}

/**
 * Whether an unexpected daemon exit should be treated as ungraceful — and so
 * respawned. A surviving run-file naming *our* dead child proves a crash; a
 * file naming a different PID belongs to a successor daemon and must be left
 * alone. When the file is absent (for example, a crash/abort before writing
 * it or cleanup removing it on a fatal server error), a terminating signal or
 * a non-zero exit code is ungraceful unless the exit was an intentional stop
 * or another daemon is already running.
 */
export function daemonExitWasUngraceful(facts: DaemonExitFacts): boolean {
	if (facts.childPid === null || !Number.isSafeInteger(facts.childPid) || facts.childPid <= 1) return false;
	if (facts.code === 76) return false;
	if (facts.intentionalStop || facts.anotherDaemonRunning) return false;
	if (facts.runFilePresent) {
		return facts.runFilePid === facts.childPid;
	}
	if (facts.signal !== null) return true;
	return facts.code !== null && facts.code !== 0;
}

/**
 * Decide whether to respawn after an unexpected daemon exit at `now`, given the
 * unexpected-exit timestamps already recorded. Returns the plan plus the
 * timestamps to carry forward — the window is pruned on every call, and an exit
 * is only recorded when a restart will actually be scheduled.
 */
export function planDaemonAutoRestart(
	recentExits: readonly number[],
	now: number,
): { plan: DaemonAutoRestartPlan; recentExits: number[] } {
	const inWindow = recentExits.filter((at) => now - at <= DAEMON_AUTO_RESTART_WINDOW_MS);
	if (inWindow.length >= DAEMON_AUTO_RESTART_MAX_ATTEMPTS) {
		return { plan: { action: "give_up" }, recentExits: inWindow };
	}
	const attempt = inWindow.length + 1;
	const delayMs = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
	return { plan: { action: "restart", attempt, delayMs }, recentExits: [...inWindow, now] };
}
