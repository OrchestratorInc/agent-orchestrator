import type { WorkspaceSession } from "../types/workspace";
import type { CloudCpClient } from "./cloud-cp";
import { CloudCpError } from "./cloud-cp/errors";
import { FREESTYLE_PROVIDER } from "./cloud-offering";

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
 * A Freestyle Chat session starting, waking, or waiting on a worker that is not
 * connected (including a running sandbox whose worker dropped): it stays on its conversation
 * (no startup screen), its composer shimmers, and messages queue until its
 * worker connects. Other providers start behind the startup screen, which
 * shows a Coder start's steps and workspace link.
 */
export function cloudChatStartingInPlace(session?: WorkspaceSession): boolean {
	const cloud = session?.cloud;
	if (session?.mode !== "chat" || cloud?.sandboxProvider !== FREESTYLE_PROVIDER || session.runtimeConnected) return false;
	// Only a session meant to run is starting: a paused one keeps its badge, and
	// one being deleted (or archived) is going away, not getting ready.
	return cloud.desiredState === "running" && WORKER_PENDING_SANDBOX_STATES.has(cloud.observedState ?? "");
}

/**
 * Derives the desktop's cloud lifecycle stage from the control-plane contract.
 * The backend remains authoritative for intent and observation; this function
 * only translates those provider-neutral facts into concise presentation.
 */
export function cloudLifecycleStage(session?: WorkspaceSession): CloudLifecycleStage | undefined {
	const lifecycle = session?.cloud;
	if (!lifecycle) return undefined;
	const desired = lifecycle.desiredState;
	const observed = lifecycle.observedState;

	// A paused sandbox reads as paused whatever runs it; only a Coder one names
	// Coder (B2C users never see a Coder session, and do not know the provider).
	if (desired === "paused" && observed === "stopped") {
		return lifecycle.sandboxProvider === "coder" ? "paused_by_coder" : "paused";
	}
	if (desired === "running" && (observed === "stopped" || observed === "restoring")) {
		return "resuming_workspace";
	}
	if (observed === "requested" || observed === "provisioning") {
		return "waiting_for_coder_agent";
	}
	if (observed === "bootstrapping") {
		return session.runtimeConnected ? "restoring_agent" : "starting_ao_worker";
	}
	// "failed" is transient: the reconciler backs off and retries the worker
	// install, so keep presenting startup progress rather than a blank pane.
	if (desired === "running" && observed === "failed") {
		return session.runtimeConnected ? "restoring_agent" : "starting_ao_worker";
	}
	if (observed === "running") {
		return session.runtimeConnected ? "connected" : "restoring_agent";
	}
	return undefined;
}

/**
 * A cloud session's startup problem, as far as the session pane presents it:
 * - "failed": AO gave up starting the worker (runtime "terminated"); the server
 *   explains why and the user can retry startup.
 * - "retrying": AO hit a startup problem but is still retrying in the
 *   background (any other runtime state, including the transient "failed");
 *   the lifecycle loader stays up with the reason as a note. Its code says
 *   which: provider_unavailable is a wait for the sandbox provider
 *   ({@link cloudWaitingOnProvider}).
 * - "unavailable": the runtime was parked without a recorded startup reason;
 *   the pane explains that instead of rendering blank.
 */
export type CloudStartupProblem =
	| { phase: "failed"; message: string; code?: string; detail?: string; /** When the failure was recorded. */ at?: string }
	| { phase: "retrying"; message: string; code?: string }
	| { phase: "unavailable"; message?: string };

// Only "terminated" means AO stopped trying; "failed" is retried with backoff.
const FINAL_RUNTIME_STATES = new Set(["terminated"]);

/**
 * Startup errors the worker reports after it checked in, because it could not
 * prepare the workspace (repository checkout, the Coder connection's working
 * directory or the project's working folder, the project's Setup commands), or
 * could not start the terminal agent in it. The agent does not start until the
 * user reopens the session or selects Retry, so they are final even with the
 * runtime connected.
 */
export const WORKSPACE_STARTUP_ERROR_CODES: ReadonlySet<string> = new Set([
	"repository_checkout_failed",
	"working_directory_unusable",
	"working_directory_occupied",
	"project_setup_failed",
	"agent_start_failed",
	"conversation_restore_failed",
]);

export function isWorkspaceStartupError(code?: string): boolean {
	return code !== undefined && WORKSPACE_STARTUP_ERROR_CODES.has(code);
}

export function cloudStartupProblem(session?: WorkspaceSession): CloudStartupProblem | undefined {
	const lifecycle = session?.cloud;
	if (!lifecycle) return undefined;
	const workspaceError = lifecycle.startupError;
	if (workspaceError && isWorkspaceStartupError(workspaceError.code) && workspaceError.message?.trim()) {
		const detail = workspaceError.detail?.trim() || undefined;
		return { phase: "failed", message: workspaceError.message.trim(), code: workspaceError.code, detail, at: workspaceError.at };
	}
	if (session.runtimeConnected) return undefined;
	const runtimeState = lifecycle.runtimeState || lifecycle.observedState;
	const final = runtimeState !== undefined && FINAL_RUNTIME_STATES.has(runtimeState);
	const message = lifecycle.startupError?.message?.trim();
	if (message) {
		if (!final) return { phase: "retrying", message, code: lifecycle.startupError?.code };
		const detail = lifecycle.startupError?.detail?.trim() || undefined;
		return { phase: "failed", message, code: lifecycle.startupError?.code, detail };
	}
	if (final) return { phase: "unavailable", message: lifecycle.runtimeError?.trim() || undefined };
	return undefined;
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
 * and one request wakes it. Other sessions resume in parallel.
 */
export function resumeCloudSession(client: Pick<CloudCpClient, "resumeSession">, orgId: string, sessionId: string): Promise<unknown> {
	return shareStartRequest("resume", orgId, sessionId, () => client.resumeSession(orgId, sessionId));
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
