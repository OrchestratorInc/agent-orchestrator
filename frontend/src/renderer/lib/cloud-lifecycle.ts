import type { WorkspaceSession } from "../types/workspace";
import type { CloudCpClient } from "./cloud-cp";
import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpResumeReason } from "./cloud-cp/types";
import { startsInPlace } from "./cloud-offering";
import {
	CLOUD_STARTUP_ERROR_CODES,
	cloudLifecycleStage as sharedLifecycleStage,
	cloudPausedByCoder,
	cloudStartupProblem as sharedStartupProblem,
	isWorkspaceStartupError,
	type CloudLifecycleStage as SharedStage,
	type CloudSessionFacts,
} from "../../../../packages/shared/cloud/session-lifecycle";

export type CloudLifecycleStage =
	| "paused_by_coder"
	| "paused"
	| "resuming_workspace"
	| "waiting_for_coder_agent"
	| "starting_ao_worker"
	| "restoring_agent"
	| "connected";

/** A stage where the sandbox is paused on purpose (no startup loader). */
export function isCloudPausedStage(stage: CloudLifecycleStage | undefined): stage is "paused" | "paused_by_coder" {
	return stage === "paused" || stage === "paused_by_coder";
}

/** Sandbox states of a session being created or woken, before its worker connects. */
const STARTING_SANDBOX_STATES = new Set(["requested", "provisioning", "bootstrapping", "stopped", "restoring"]);

/**
 * Sandbox states in which a session meant to run can still lack its worker: the
 * sandbox is up (or its start failed and is retried) but the worker has not
 * connected, or has disconnected, as with a stalled worker.
 */
const WORKER_PENDING_SANDBOX_STATES = new Set([...STARTING_SANDBOX_STATES, "running", "failed"]);

/**
 * A boat or Freestyle Chat session starting, waking, or waiting on a worker that is not
 * connected (including a running sandbox whose worker dropped): it stays on its conversation
 * (no startup screen), its composer shimmers, and messages queue until its
 * worker connects. Other providers start behind the startup screen, which
 * shows a Coder start's steps and workspace link.
 */
export function cloudChatStartingInPlace(session?: WorkspaceSession): boolean {
	const cloud = session?.cloud;
	if (session?.mode !== "chat" || !cloud || !startsInPlace(cloud.sandboxProvider) || session.runtimeConnected) return false;
	// Only a session meant to run is starting: a paused one keeps its badge, and
	// one being deleted (or archived) is going away, not getting ready.
	return cloud.desiredState === "running" && WORKER_PENDING_SANDBOX_STATES.has(cloud.observedState ?? "");
}

/**
 * The shared Cloud session model's reading of this session
 * (packages/shared/cloud/session-lifecycle, read from the contract): the
 * desktop and the phone derive stage, startup problem, recovery and delivery
 * from the same facts.
 */
export function cloudSessionFacts(session?: WorkspaceSession): CloudSessionFacts | undefined {
	const lifecycle = session?.cloud;
	if (!lifecycle) return undefined;
	return {
		isTerminated: session.isTerminated,
		desiredState: lifecycle.desiredState,
		observedState: lifecycle.observedState,
		runtimeConnected: session.runtimeConnected,
		runtimeState: lifecycle.runtimeState,
		runtimeError: lifecycle.runtimeError,
		startupError: lifecycle.startupError,
		sandboxProvider: lifecycle.sandboxProvider,
	};
}

const DESKTOP_STAGES = {
	paused: "paused",
	resuming: "resuming_workspace",
	provisioning: "waiting_for_coder_agent",
	starting: "starting_ao_worker",
	restoring: "restoring_agent",
	connected: "connected",
} as const satisfies Partial<Record<SharedStage, CloudLifecycleStage>>;

/** The desktop's name for the shared model's stage of a cloud session. */
export function cloudLifecycleStage(session?: WorkspaceSession): CloudLifecycleStage | undefined {
	const facts = cloudSessionFacts(session);
	if (!facts) return undefined;
	// An archived session keeps its sandbox's stage here: the desktop shows
	// archiving through the session's own terminated state.
	const stage = sharedLifecycleStage({ ...facts, isTerminated: false });
	if (!stage || stage === "archived") return undefined;
	// A Coder one names Coder (B2C users never see a Coder session, and do not know the provider).
	if (stage === "paused" && cloudPausedByCoder(facts)) return "paused_by_coder";
	// A connected worker on a sandbox in no known state names no stage here.
	if (stage === "connected" && facts.observedState !== "running") return undefined;
	return DESKTOP_STAGES[stage];
}

/**
 * A cloud session's startup problem, as far as the session pane presents it:
 * - "failed": the worker reported a workspace failure after checking in (see
 *   isWorkspaceStartupError), or AO gave up starting the worker (runtime
 *   "terminated"); the server explains why and the user can retry.
 * - "retrying": AO hit a startup problem but is still retrying in the
 *   background; the lifecycle loader stays up with the reason as a note. Its
 *   code says which: provider_unavailable is a wait for the sandbox provider
 *   ({@link cloudWaitingOnProvider}).
 * - "unavailable": the runtime was parked without a recorded startup reason;
 *   the pane explains that instead of rendering blank.
 */
export type CloudStartupProblem =
	| {
		phase: "failed"; message: string; code?: string; detail?: string; /** When the failure was recorded. */ at?: string;
		/** The request that recovers it (the shared model's): the worker's checkout, or the control plane's startup retry. */
		recovery?: "workspace_checkout" | "startup_retry";
	}
	| { phase: "retrying"; message: string; code?: string }
	| { phase: "unavailable"; message?: string };

export function cloudStartupProblem(session?: WorkspaceSession): CloudStartupProblem | undefined {
	const facts = cloudSessionFacts(session);
	const problem = facts && sharedStartupProblem(facts);
	switch (problem?.kind) {
		case undefined: return undefined;
		case "retrying": return { phase: "retrying", message: problem.message, ...(problem.code ? { code: problem.code } : {}) };
		case "unavailable": return { phase: "unavailable", message: problem.message };
		case "workspace_failed": return { phase: "failed", message: problem.message, code: problem.code, detail: problem.detail, at: problem.at, recovery: "workspace_checkout" };
		case "startup_failed": return { phase: "failed", message: problem.message, code: problem.code, ...(problem.detail ? { detail: problem.detail } : {}), recovery: "startup_retry" };
	}
}

/**
 * Startup errors the worker reports after it checked in, because it could not
 * prepare the workspace or start the terminal agent in it: the shared model's
 * worker-reported codes. The agent does not start until the user reopens the
 * session or selects Retry, so they are final even with the runtime connected.
 */
export const WORKSPACE_STARTUP_ERROR_CODES: ReadonlySet<string> = new Set(
	Object.entries(CLOUD_STARTUP_ERROR_CODES).filter(([, known]) => known.reported === "worker").map(([code]) => code),
);

export { isWorkspaceStartupError };

/**
 * A failure the session's worker recovers with a workspace checkout (its
 * checkout, Setup, agent start or conversation restore failed after it
 * checked in), as opposed to one only a startup retry restarts.
 */
export function isWorkspaceFailure(problem: CloudStartupProblem | undefined): problem is Extract<CloudStartupProblem, { phase: "failed" }> {
	if (problem?.phase !== "failed") return false;
	// A problem built without the shared model's recovery goes by its code.
	return problem.recovery ? problem.recovery === "workspace_checkout" : isWorkspaceStartupError(problem.code);
}

/**
 * The startup error code of a session waiting for its sandbox provider to
 * answer again (an outage, or calls that keep failing). The control plane
 * keeps retrying and the session continues on its own; it is a wait, not a
 * failure. An older control plane never sends it.
 */
export const PROVIDER_UNAVAILABLE_CODE = "provider_unavailable";

/**
 * Whether the control plane says the session is waiting on its sandbox
 * provider while it keeps retrying: shown as that wait, not as a failure,
 * and with nothing to click (a Resume or Retry would only ask the same
 * provider again).
 */
export function cloudWaitingOnProvider(session?: WorkspaceSession): boolean {
	const problem = cloudStartupProblem(session);
	return problem?.phase === "retrying" && problem.code === PROVIDER_UNAVAILABLE_CODE;
}

/**
 * Whether the session's worker can answer workspace reads: it is connected and
 * its sandbox runs. A worker that has just connected can still be preparing
 * its workspace; cloud-worker-starting holds its reads back until it answers.
 */
export function cloudWorkerAnswering(session?: WorkspaceSession): boolean {
	if (!session?.cloud || session.runtimeConnected !== true) return false;
	const stage = cloudLifecycleStage(session);
	return stage === "connected" || stage === undefined;
}

/**
 * The requests that (re)start a cloud session's startup: waking it, asking its
 * worker to prepare the workspace again, restoring it, and retrying a failed
 * startup. One of each is in flight per session; every caller shares it.
 */
export type CloudSessionStartRequest = "resume" | "checkout" | "restore" | "retry";

/**
 * How long a start request may stay in flight before its callers are told the
 * control plane did not answer. Every Retry and Resume waits on (or is
 * disabled by) a request already in flight, so one that never settled (a
 * dropped connection, a hung proxy) used to hold them forever: the click did
 * nothing. The request itself may still finish; its slot is freed either way.
 */
export const START_REQUEST_TIMEOUT_MS = 45_000;

/** The code of a start request that got no answer within {@link START_REQUEST_TIMEOUT_MS}. */
export const START_REQUEST_TIMEOUT_CODE = "START_REQUEST_TIMEOUT";

const startRequestsInFlight = new Map<string, Promise<unknown>>();
const startRequestListeners = new Set<() => void>();

function notifyStartRequests() {
	for (const listener of startRequestListeners) listener();
}

function shareStartRequest<T>(kind: CloudSessionStartRequest, orgId: string, sessionId: string, send: () => Promise<T>): Promise<T> {
	const key = `${kind}:${orgId}/${sessionId}`;
	const pending = startRequestsInFlight.get(key);
	if (pending) return pending as Promise<T>;
	let sent: Promise<T>;
	try {
		sent = Promise.resolve(send());
	} catch (error) {
		sent = Promise.reject(error);
	}
	// The slot is freed when the request settles, or after the bound if it
	// never does, so a hung resume never disables Retry for good. A request the
	// person clicked (a retry or a workspace checkout) also fails then, so the
	// click ends with an error to show; a resume or restore keeps settling as
	// it always has.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const free = () => {
		clearTimeout(timer);
		if (startRequestsInFlight.get(key) === request) startRequestsInFlight.delete(key);
		notifyStartRequests();
	};
	const clicked = kind === "retry" || kind === "checkout";
	const request: Promise<T> = clicked
		? Promise.race([sent, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new CloudCpError("The control plane did not answer in time.", { status: 0, code: START_REQUEST_TIMEOUT_CODE })), START_REQUEST_TIMEOUT_MS);
		})]).finally(free)
		: sent.finally(free);
	if (!clicked) timer = setTimeout(free, START_REQUEST_TIMEOUT_MS);
	startRequestsInFlight.set(key, request);
	notifyStartRequests();
	return request;
}

/** Whether a resume, workspace checkout, restore or startup retry of the session is in flight. */
export function cloudSessionStartRequestInFlight(orgId: string, sessionId: string): boolean {
	const suffix = `:${orgId}/${sessionId}`;
	for (const key of startRequestsInFlight.keys()) if (key.endsWith(suffix)) return true;
	return false;
}

export function subscribeCloudSessionStartRequests(listener: () => void): () => void {
	startRequestListeners.add(listener);
	return () => { startRequestListeners.delete(listener); };
}

/**
 * Asks the control plane to resume a cloud session, sharing a request already
 * in flight for it: opening a session asks from both its view and its Chat,
 * and one request wakes it. Other sessions resume in parallel. `reason` (what
 * asked: opening the session, a shell) goes with the request; a caller that
 * joins a request in flight does not send another, so the first one's reason
 * is the one sent.
 */
export function resumeCloudSession(client: Pick<CloudCpClient, "resumeSession">, orgId: string, sessionId: string, reason?: CloudCpResumeReason): Promise<unknown> {
	return shareStartRequest("resume", orgId, sessionId, () => (reason ? client.resumeSession(orgId, sessionId, { reason }) : client.resumeSession(orgId, sessionId)));
}

/**
 * Asks the session's worker to prepare its workspace again (which retries a
 * failed checkout or Setup), sharing a request already in flight for it.
 */
export function requestCloudWorkspaceCheckout(client: Pick<CloudCpClient, "requestWorkspaceCheckout">, orgId: string, sessionId: string): Promise<unknown> {
	return shareStartRequest("checkout", orgId, sessionId, () => client.requestWorkspaceCheckout(orgId, sessionId));
}

/**
 * Retries a cloud session's failed startup, sharing a request already in
 * flight for it. A session AO parked after its start failed (or after its
 * sandbox stopped responding) is started again only by this: a resume leaves
 * it parked.
 */
export function retryCloudSessionStartup(client: Pick<CloudCpClient, "retrySessionStartup">, orgId: string, sessionId: string): Promise<unknown> {
	return shareStartRequest("retry", orgId, sessionId, () => client.retrySessionStartup(orgId, sessionId));
}

/** Restores a deleted cloud session, sharing a request already in flight for it. */
export function restoreCloudSession(client: Pick<CloudCpClient, "restoreSession">, orgId: string, sessionId: string): Promise<unknown> {
	return shareStartRequest("restore", orgId, sessionId, () => client.restoreSession(orgId, sessionId));
}
