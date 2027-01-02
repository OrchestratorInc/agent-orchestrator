/** A connected host keeps its connection, and any host reads as still being tried, until its checks have failed for this long… */
export const UNREACHABLE_AFTER_MS = 30_000;
/** …and at least this many times in a row, so one failed check after a sleep is not enough. */
export const UNREACHABLE_AFTER_CHECKS = 4;

export type FailedChecks = { since: number; checks: number };

export function countFailedCheck(previous: FailedChecks | undefined, now = Date.now()): FailedChecks {
	return { since: previous?.since ?? now, checks: (previous?.checks ?? 0) + 1 };
}

export function checksSayUnreachable(failed: FailedChecks | undefined, now = Date.now()): boolean {
	return failed !== undefined && failed.checks >= UNREACHABLE_AFTER_CHECKS && now - failed.since >= UNREACHABLE_AFTER_MS;
}

/** This computer's own Orchestrator could not vouch for itself, so the remote host was never judged. */
export const LOCAL_NOT_READY_MESSAGE = "Orchestrator on this computer is not ready, so the remote host was not checked.";

/** Another host answers at the saved address, so the connection must end. */
export const IDENTITY_CHANGED_MESSAGE = "remote host identity changed; connection refused";
