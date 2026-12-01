import type { WorkspaceSession } from "../types/workspace";
import type { CloudCpClient } from "./cloud-cp";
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
 *   the lifecycle loader stays up with the reason as a note.
 * - "unavailable": the runtime was parked without a recorded startup reason;
 *   the pane explains that instead of rendering blank.
 */
export type CloudStartupProblem =
	| { phase: "failed"; message: string; code?: string; detail?: string; /** When the failure was recorded. */ at?: string }
	| { phase: "retrying"; message: string }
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
		if (!final) return { phase: "retrying", message };
		const detail = lifecycle.startupError?.detail?.trim() || undefined;
		return { phase: "failed", message, code: lifecycle.startupError?.code, detail };
	}
	if (final) return { phase: "unavailable", message: lifecycle.runtimeError?.trim() || undefined };
	return undefined;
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
	const request = sent.finally(() => {
		startRequestsInFlight.delete(key);
		notifyStartRequests();
	});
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

let sessionOpenSeq = 0;

/**
 * Numbers an open of a session view: the view coming to show a session (its
 * route). A view keeps its number while it shows that session, however often
 * the session drops out of the list and comes back, or the control plane
 * client reconnects.
 */
export function nextCloudSessionOpen(): number {
	sessionOpenSeq += 1;
	return sessionOpenSeq;
}

const openWakes = new Map<string, number>();

/**
 * Whether a part of a session view that wakes the session once when it is
 * opened (its Chat) asks now: once per open (nextCloudSessionOpen), however
 * often that part mounts again in it. A part remounted because the session
 * dropped out of the list and came back (a network drop) is no person opening
 * it, and a resume counts as the person's input, so asking again would keep
 * restarting the session's idle clock on every reconnect. Without an open
 * number, every mount asks, as before.
 */
export function claimCloudSessionOpenWake(part: string, sessionId: string, open: number | undefined): boolean {
	if (open === undefined) return true;
	const key = `${part}:${sessionId}`;
	if (openWakes.get(key) === open) return false;
	openWakes.set(key, open);
	return true;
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
