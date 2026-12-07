import { AoError } from "../telemetry/ao-error";

// One reading of a Cloud session's lifecycle, shared by the desktop and the
// phone. It takes only the fields contracts/cloud/openapi.yaml gives a
// Session and names, for a person: where its sandbox is, what went wrong while
// it started, which request recovers from that, which startup step failed,
// whether messages are being delivered, and the one notice to show.
//
// The control plane stays authoritative. Nothing here calls the network or
// carries copy: each app maps these ids to its own words and its own client.

/** The contract's SessionStartupError. */
export type CloudStartupErrorFact = { code: string; message: string; at?: string; detail?: string };

/** The Session fields the lifecycle reads (contract names). */
export type CloudSessionFacts = {
	isTerminated?: boolean;
	desiredState?: string;
	observedState?: string;
	runtimeConnected?: boolean;
	runtimeState?: string;
	runtimeError?: string;
	startupError?: CloudStartupErrorFact | null;
	sandboxProvider?: string;
};

// ---- Stage

export type CloudLifecycleStage = "archived" | "paused" | "resuming" | "provisioning" | "starting" | "restoring" | "connected";

/**
 * Where the session's sandbox is, from the control plane's desired and
 * observed states. Undefined when the facts name no stage (no sandbox state
 * reported and no worker connected).
 */
export function cloudLifecycleStage(session: CloudSessionFacts): CloudLifecycleStage | undefined {
	if (session.isTerminated) return "archived";
	const desired = session.desiredState;
	const observed = session.observedState;
	if (desired === "paused" && observed === "stopped") return "paused";
	if (desired === "running" && (observed === "stopped" || observed === "restoring")) return "resuming";
	if (observed === "requested" || observed === "provisioning") return "provisioning";
	if (observed === "bootstrapping") return session.runtimeConnected ? "restoring" : "starting";
	// "failed" is transient: the reconciler backs off and retries the worker install.
	if (desired === "running" && observed === "failed") return session.runtimeConnected ? "restoring" : "starting";
	if (observed === "running") return session.runtimeConnected ? "connected" : "restoring";
	return session.runtimeConnected ? "connected" : undefined;
}

/** A paused sandbox that a bring-your-own Coder connection runs (the desktop names Coder). */
export function cloudPausedByCoder(session: CloudSessionFacts): boolean {
	return cloudLifecycleStage(session) === "paused" && session.sandboxProvider === "coder";
}

// ---- Startup errors

/** A startup checklist step: the workspace (checkout), the project's Setup, the agent. */
export type CloudStartupStep = "worktree" | "setup" | "agent";
export const CLOUD_STARTUP_STEPS: readonly CloudStartupStep[] = ["worktree", "setup", "agent"];

/**
 * The request that recovers a failed start:
 * - workspace_checkout: POST /orgs/{orgId}/sessions/{sessionId}/workspace/checkout,
 *   after POST …/resume when the session is paused. The worker checked in but
 *   could not prepare its workspace or start its agent; only it can retry.
 * - startup_retry: POST /orgs/{orgId}/sessions/{sessionId}/startup-retry. The
 *   worker never checked in (or its compute stopped responding); the control
 *   plane re-runs its bootstrap. It answers 409 startup_retry_unavailable if
 *   the session is not meant to run, or the worker checked in, except that a
 *   fork-copy failure on a session meant to run can copy the original again
 *   after worker check-in. A copy already in progress answers SESSION_BUSY.
 * - restore: POST /orgs/{orgId}/sessions/{sessionId}/restore, for an archived session.
 */
export type CloudRecovery = "workspace_checkout" | "startup_retry" | "restore";

/** The contract endpoint each recovery calls, below /api/cloud/v1. */
export const CLOUD_RECOVERY_ENDPOINTS: Readonly<Record<CloudRecovery, string>> = {
	workspace_checkout: "/orgs/{orgId}/sessions/{sessionId}/workspace/checkout",
	startup_retry: "/orgs/{orgId}/sessions/{sessionId}/startup-retry",
	restore: "/orgs/{orgId}/sessions/{sessionId}/restore",
};

type StartupErrorClass =
	| { reported: "worker"; step: CloudStartupStep; rerunOnOpen: boolean }
	| { reported: "control_plane" }
	| { reported: "fork_copy"; copying?: boolean };

/**
 * Every startup error code the contract lists (SessionStartupError.code). The
 * Checkout-recovered worker codes arrive after check-in, so they stay set
 * while the worker runs and are recovered by a workspace checkout; the rest are the
 * control plane's own, recovered by a startup retry once it stops trying.
 * Fork-copy errors form their own class: startup-retry copies again even if
 * the worker has connected or the runtime is still running. An accepted copy
 * reports fork_copy_in_progress instead: no Retry or automatic checkout while
 * it runs. Archived sessions restore first, and paused copies resume first.
 * Codes added later read as the control plane's (the contract asks clients to
 * tolerate them).
 */
export const CLOUD_STARTUP_ERROR_CODES: Readonly<Record<string, StartupErrorClass>> = {
	repository_checkout_failed: { reported: "worker", step: "worktree", rerunOnOpen: true },
	working_directory_unusable: { reported: "worker", step: "worktree", rerunOnOpen: true },
	working_directory_occupied: { reported: "worker", step: "worktree", rerunOnOpen: true },
	// Setup scripts can have side effects: only an explicit Retry runs them again.
	project_setup_failed: { reported: "worker", step: "setup", rerunOnOpen: false },
	agent_start_failed: { reported: "worker", step: "agent", rerunOnOpen: true },
	conversation_restore_failed: { reported: "worker", step: "worktree", rerunOnOpen: true },
	// Fork-copy failures are recovered by startup-retry, not a worker checkout.
	fork_capture_failed: { reported: "fork_copy" },
	fork_seed_apply_failed: { reported: "fork_copy" },
	fork_copy_in_progress: { reported: "fork_copy", copying: true },
	workspace_not_ready: { reported: "control_plane" },
	terminal_unavailable: { reported: "control_plane" },
	unsupported_architecture: { reported: "control_plane" },
	durable_root_unavailable: { reported: "control_plane" },
	worker_never_started: { reported: "control_plane" },
	bootstrap_failed: { reported: "control_plane" },
	workspace_setup_not_ready: { reported: "control_plane" },
	working_directory_not_durable: { reported: "control_plane" },
	sandbox_unresponsive: { reported: "control_plane" },
};

/** Whether the worker reported this code after checking in (a workspace failure). */
export function isWorkspaceStartupError(code?: string): boolean {
	return code !== undefined && CLOUD_STARTUP_ERROR_CODES[code]?.reported === "worker";
}

/** The checklist step a workspace failure stopped at. */
export function cloudFailedStartupStep(code: string): CloudStartupStep {
	const known = CLOUD_STARTUP_ERROR_CODES[code];
	return known?.reported === "worker" ? known.step : "worktree";
}

/** The checklist for a failed start: steps before the failed one done, it running (failed), later ones pending. */
export function cloudFailedStartupSteps(step: CloudStartupStep): { id: CloudStartupStep; status: "done" | "running" | "pending" }[] {
	const failedAt = CLOUD_STARTUP_STEPS.indexOf(step);
	return CLOUD_STARTUP_STEPS.map((id, index) => ({ id, status: index < failedAt ? "done" : index === failedAt ? "running" : "pending" }));
}

/**
 * What went wrong while the session started:
 * - workspace_failed: the worker checked in but could not prepare the
 *   workspace, restore the conversation or start the agent. Final whatever the
 *   runtime does: the agent does not start until a workspace checkout.
 * - startup_failed: a fork copy failed (retry explicitly regardless of worker
 *   connectivity), or the worker never started and AO stopped trying.
 * - unavailable: the runtime ended without a recorded startup reason (a
 *   sandbox that ran and went away, say). It did not fail to start, and no
 *   startup retry applies (a worker that checked in makes it 409), so it
 *   offers no recovery.
 * - retrying: a startup problem AO is still retrying in the background.
 */
export type CloudStartupProblem =
	| { kind: "workspace_failed"; code: string; message: string; detail?: string; at?: string; step: CloudStartupStep; recovery: "workspace_checkout"; rerunOnOpen: boolean }
	| { kind: "startup_failed"; code?: string; message: string; detail?: string; at?: string; recovery: "startup_retry" }
	| { kind: "unavailable"; message?: string }
	| { kind: "retrying"; code?: string; message: string };

export function cloudStartupProblem(session: CloudSessionFacts): CloudStartupProblem | undefined {
	// An archived session is restored before any startup recovery can run.
	if (session.isTerminated) return undefined;
	const error = session.startupError ?? undefined;
	const message = error?.message?.trim() || undefined;
	const detail = error?.detail?.trim() || undefined;
	// Only "terminated" means AO stopped trying; "failed" is retried with backoff.
	const final = (session.runtimeState || session.observedState) === "terminated";
	if (error && message) {
		const known = CLOUD_STARTUP_ERROR_CODES[error.code];
		if (known?.reported === "fork_copy") {
			if (session.desiredState === "paused" || session.desiredState === "deleted") return undefined;
			if (known.copying) return { kind: "retrying", code: error.code, message };
			return { kind: "startup_failed", code: error.code, message, detail, at: error.at, recovery: "startup_retry" };
		}
		// A worker-reported code on a runtime AO parked with no worker connected
		// came from the bootstrap (a Coder one can report working_directory_unusable
		// before any worker checks in): no worker is there to take a checkout, so
		// only a startup retry restarts it.
		if (known?.reported === "worker" && !(final && !session.runtimeConnected)) {
			return { kind: "workspace_failed", code: error.code, message, detail, at: error.at, step: known.step, recovery: "workspace_checkout", rerunOnOpen: known.rerunOnOpen };
		}
	}
	if (session.runtimeConnected) return undefined;
	if (message) {
		return final
			? { kind: "startup_failed", code: error?.code, message, detail, at: error?.at, recovery: "startup_retry" }
			: { kind: "retrying", code: error?.code, message };
	}
	return final ? { kind: "unavailable", message: session.runtimeError?.trim() || undefined } : undefined;
}

/** A start that failed for good, with a Retry (not one AO is still retrying, nor a runtime that just ended). */
export function cloudStartFailed(problem: CloudStartupProblem | undefined): problem is Extract<CloudStartupProblem, { kind: "workspace_failed" | "startup_failed" }> {
	return problem?.kind === "workspace_failed" || problem?.kind === "startup_failed";
}

// ---- Opening a session

/**
 * Whether opening the session should ask its worker to prepare the workspace
 * (POST …/workspace/checkout): a connected worker re-checks a checkout that
 * has not completed, and a recorded workspace failure is retried, except a
 * failed Setup, whose scripts only an explicit Retry runs again.
 */
export function cloudCheckoutOnOpen(session: CloudSessionFacts): boolean {
	if (session.isTerminated || CLOUD_STARTUP_ERROR_CODES[session.startupError?.code ?? ""]?.reported === "fork_copy") return false;
	const problem = cloudStartupProblem(session);
	if (problem?.kind === "workspace_failed") return problem.rerunOnOpen;
	if (problem?.kind === "startup_failed") return false;
	return session.runtimeConnected === true;
}

/** Control-plane error codes that mean "the worker is not up yet, ask again shortly". */
export const CLOUD_WORKER_NOT_READY_CODES: ReadonlySet<string> = new Set(["WORKER_UNAVAILABLE", "WORKER_STARTING"]);

/**
 * Sends a workspace checkout, asking again while the worker is not up yet
 * (a woken session's worker connects a moment after the wake), until the deadline.
 */
export async function requestCheckoutUntilWorkerAnswers<T>(
	send: () => Promise<T>,
	{ errorCode, deadlineMs, intervalMs, signal, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: {
		errorCode: (error: unknown) => string | undefined;
		deadlineMs: number;
		intervalMs: number;
		signal?: AbortSignal;
		sleep?: (ms: number) => Promise<unknown>;
	},
): Promise<T> {
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		if (signal?.aborted) throw new AoError("CLOUD_CHECKOUT_RETRY_CANCELLED", "The retry was cancelled.");
		try {
			return await send();
		} catch (error) {
			const code = errorCode(error);
			if (!code || !CLOUD_WORKER_NOT_READY_CODES.has(code) || signal?.aborted || Date.now() >= deadline) throw error;
		}
		await sleep(intervalMs);
	}
}

// ---- Message delivery

/** Why a session is not taking messages now. */
export type CloudDeliveryHold = "paused" | "waking" | "starting" | "start_failed" | "archived" | "unknown";

/**
 * Whether the session takes messages now: open while a worker is connected and
 * its start has not failed. Otherwise its messages wait, saved, for the reason given.
 */
export type CloudDelivery = { state: "open" } | { state: "held"; reason: CloudDeliveryHold };

export function cloudDelivery(session: CloudSessionFacts): CloudDelivery {
	if (session.isTerminated) return { state: "held", reason: "archived" };
	const copy = CLOUD_STARTUP_ERROR_CODES[session.startupError?.code ?? ""];
	if (copy?.reported === "fork_copy") {
		if (session.desiredState === "paused") return { state: "held", reason: "paused" };
		if (session.desiredState === "deleted") return { state: "held", reason: "archived" };
		if (copy.copying) return { state: "held", reason: "starting" };
	}
	if (cloudStartFailed(cloudStartupProblem(session))) return { state: "held", reason: "start_failed" };
	switch (cloudLifecycleStage(session)) {
		case "connected": return { state: "open" };
		case "paused": return { state: "held", reason: "paused" };
		case "resuming": return { state: "held", reason: "waking" };
		case "provisioning":
		case "starting":
		case "restoring": return { state: "held", reason: "starting" };
		default: return { state: "held", reason: "unknown" };
	}
}

/**
 * Whether a message nobody has taken yet may read as the request being worked
 * on (a starting or waking session's worker takes it as it connects). A
 * session whose start failed, that is paused or archived, or whose state is
 * unknown, has no worker coming for it: its messages stay queued.
 */
export function cloudWorkerComingForMessages(delivery: CloudDelivery): boolean {
	return delivery.state === "open" || delivery.reason === "waking" || delivery.reason === "starting";
}

// ---- Notices

/** The phone's or desktop's own wake request for this session. */
export type CloudWakeRequest = "idle" | "waking" | "refused" | "failed";

/**
 * The one notice a session shows above its content, most important first:
 * archived; a wake the plan refused; a wake that failed; paused or waking
 * (never hidden by a failure, which shows in the conversation); a start that
 * failed for good; a runtime that ended without a startup reason (no Retry); a
 * workspace failure (only where the conversation does not show it as its
 * checklist); a startup AO is still retrying; the sandbox's stage.
 */
export type CloudSessionNotice =
	| { kind: "archived"; recovery: "restore" }
	| { kind: "wake_refused" }
	| { kind: "wake_failed" }
	| { kind: "paused" }
	| { kind: "waking" }
	| { kind: "start_failed"; problem: Extract<CloudStartupProblem, { kind: "startup_failed" }> }
	| { kind: "unavailable"; problem: Extract<CloudStartupProblem, { kind: "unavailable" }> }
	| { kind: "workspace_failed"; problem: Extract<CloudStartupProblem, { kind: "workspace_failed" }> }
	| { kind: "retrying"; problem: Extract<CloudStartupProblem, { kind: "retrying" }> }
	| { kind: "stage"; stage: "provisioning" | "starting" | "restoring" };

export function cloudSessionNotice(
	session: CloudSessionFacts,
	{ wake = "idle", checklistShowsWorkspaceFailure = false }: { wake?: CloudWakeRequest; checklistShowsWorkspaceFailure?: boolean } = {},
): CloudSessionNotice | undefined {
	if (session.isTerminated) return { kind: "archived", recovery: "restore" };
	if (wake === "refused") return { kind: "wake_refused" };
	if (wake === "failed") return { kind: "wake_failed" };
	const stage = cloudLifecycleStage(session);
	if (wake === "waking" || stage === "resuming") return { kind: "waking" };
	if (stage === "paused") return { kind: "paused" };
	const problem = cloudStartupProblem(session);
	if (problem?.kind === "startup_failed") return { kind: "start_failed", problem };
	if (problem?.kind === "unavailable") return { kind: "unavailable", problem };
	if (problem?.kind === "workspace_failed") return checklistShowsWorkspaceFailure ? undefined : { kind: "workspace_failed", problem };
	if (problem?.kind === "retrying") return { kind: "retrying", problem };
	if (stage === "provisioning" || stage === "starting" || stage === "restoring") return { kind: "stage", stage };
	return undefined;
}
