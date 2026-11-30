import {
	cloudCheckoutOnOpen,
	cloudLifecycleStage,
	cloudStartupProblem,
	requestCheckoutUntilWorkerAnswers,
} from "../../../shared/cloud/session-lifecycle";
import { CloudError } from "./errors";
import type { CloudSession } from "./types";

// Recovering a Cloud session's failed start with the request the shared model
// names for it (packages/shared/cloud/session-lifecycle): a failure the worker
// reported after checking in (its checkout, Setup or agent start) is retried
// by the worker itself (workspace/checkout, after waking a paused session);
// a start the control plane gave up on is retried by the control plane
// (startup-retry), which refuses once a worker has checked in.

type RecoveryClient = {
	resumeSession(orgId: string, sessionId: string): Promise<unknown>;
	requestWorkspaceCheckout(orgId: string, sessionId: string): Promise<unknown>;
	retryStartup(orgId: string, sessionId: string): Promise<unknown>;
};

/** How long a woken session's worker gets to connect before a checkout gives up. */
const WORKER_WAIT_MS = 90_000;
const WORKER_WAIT_INTERVAL_MS = 2_000;

const errorCode = (error: unknown) => (error instanceof CloudError ? error.code : undefined);

function wakeThenCheckout(client: RecoveryClient, orgId: string, session: CloudSession, intervalMs: number): Promise<unknown> {
	const wake = cloudLifecycleStage(session) === "paused" ? client.resumeSession(orgId, session.id) : Promise.resolve();
	return wake.then(() => requestCheckoutUntilWorkerAnswers(() => client.requestWorkspaceCheckout(orgId, session.id), {
		errorCode, deadlineMs: WORKER_WAIT_MS, intervalMs,
	}));
}

/** The failure card's and checklist's Retry. */
export async function recoverCloudStartup(
	client: RecoveryClient,
	orgId: string,
	session: CloudSession,
	{ intervalMs = WORKER_WAIT_INTERVAL_MS }: { intervalMs?: number } = {},
): Promise<void> {
	const problem = cloudStartupProblem(session);
	if (problem?.kind === "workspace_failed") {
		await wakeThenCheckout(client, orgId, session, intervalMs);
		return;
	}
	await client.retryStartup(orgId, session.id);
}

/**
 * What opening a session asks besides its wake, as the desktop does: a
 * connected worker, or one woken for a recorded workspace failure, prepares the
 * workspace again (a failed Setup only on an explicit Retry). Refusals are the
 * caller's to ignore: the session's notice already says what is wrong.
 */
export function checkoutOnOpen(client: RecoveryClient, orgId: string, session: CloudSession, { intervalMs = WORKER_WAIT_INTERVAL_MS }: { intervalMs?: number } = {}): Promise<unknown> | undefined {
	// Only for a session read under this organization (one left over from
	// before an organization switch is not this session).
	if (session.orgId !== orgId || !cloudCheckoutOnOpen(session)) return undefined;
	return requestCheckoutUntilWorkerAnswers(() => client.requestWorkspaceCheckout(orgId, session.id), {
		errorCode, deadlineMs: WORKER_WAIT_MS, intervalMs,
	});
}
