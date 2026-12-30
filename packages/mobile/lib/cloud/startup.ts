import { CLAUDE_CLOUD_GUIDANCE, CLAUDE_PLAN_LOGIN_UNSUPPORTED } from "../../../shared/cloud/agents";
import { useRef } from "react";
import type { SessionProvisionStep } from "../api";
import type { ConversationSnapshot } from "../chat/types";
import { startupAgentName, type SessionStartupView } from "../session/sessionStartup";
import { cloudFailedStartupSteps, cloudLifecycleStage, cloudStartupProblem } from "../../../shared/cloud/session-lifecycle";
import type { CloudSession } from "./types";

// A starting cloud session shows the setup checklist a local start shows
// (SessionStartupStatus), with the cloud's own three stages: the desktop's
// startup steps for a chat (cloudStartupStage in
// frontend/src/renderer/components/SessionView.tsx), less its terminal step.
//
// The checklist's step ids are the local ones, so it draws and announces them
// the same way; `labels` names what each stage is in the cloud.

const ORDER = ["worktree", "setup", "agent"] as const satisfies readonly SessionProvisionStep["id"][];

export const CLOUD_STARTUP_LABELS: SessionStartupView["labels"] = {
	worktree: "Create the workspace",
	setup: "Connect to the worker",
};

/**
 * A failed workspace start's checklist, in the desktop's steps: the worker
 * prepares the workspace (its checkout), runs the project's Setup, then starts
 * the agent. Which step failed comes from the error's code (the shared model).
 */
export const CLOUD_WORKSPACE_LABELS: SessionStartupView["labels"] = {
	worktree: "Prepare the workspace",
};

/**
 * Startup errors about creating the sandbox itself: the provider could not
 * create or build it, had no room, was not answering, or the sandbox never
 * became ready. A parked session is observed "terminated" with no worker, so
 * without this its failure read as the worker failing to connect, under a
 * message saying the workspace could not be created.
 */
const WORKSPACE_STEP_ERRORS = new Set([
	"workspace_create_failed",
	"workspace_build_failed",
	"capacity_unavailable",
	"provider_unavailable",
	"workspace_not_ready",
]);

/** The stage a start the control plane gave up on failed at: creating the sandbox for its own codes, else the furthest one reached. */
function failedStage(session: CloudSession, reached: number): number {
	const code = session.startupError?.code;
	if (code && WORKSPACE_STEP_ERRORS.has(code)) return 0;
	return Math.min(reached, 2);
}

/**
 * Which stage is under way: 0 the sandbox is being created, 1 the worker inside
 * it is connecting, 2 the worker is preparing the repository and starting the
 * agent, 3 the agent is up.
 */
export function cloudStartupIndex(session: CloudSession): number {
	const observed = session.observedState;
	if (!observed || observed === "requested" || observed === "provisioning") return 0;
	if (!session.runtimeConnected) return 1;
	return observed === "bootstrapping" ? 2 : 3;
}

type Turns = Pick<ConversationSnapshot, "turns"> & Partial<Pick<ConversationSnapshot, "hasMoreBefore">>;

/**
 * The checklist for a session that is starting for the first time, or whose
 * start failed; undefined otherwise. A session that has already worked (any
 * turn past queued) waking or reconnecting keeps its conversation and the
 * paused/reconnecting banner instead, as on the desktop. Before the
 * conversation loads, only the sandbox and worker stages count as a first start.
 */
export function cloudStartupView(session: CloudSession, snapshot: Turns | null | undefined): SessionStartupView | undefined {
	if (session.isTerminated) return undefined;
	const problem = cloudStartupProblem(session);
	const agentName = startupAgentName(session.harness);
	const turns = snapshot?.turns ?? [];
	const opening = turns[0]?.state === "queued" || turns[0]?.state === "running" ? turns[0] : undefined;
	const base = { agentName, labels: CLOUD_STARTUP_LABELS, namingBranch: false, openingTurnId: opening?.id };

	if (session.startupError?.code === CLAUDE_PLAN_LOGIN_UNSUPPORTED) {
		return { ...base, failed: true, steps: steps(2), error: CLAUDE_CLOUD_GUIDANCE };
	}

	// A workspace failure stays until the worker reports the workspace ready,
	// whatever the sandbox does meanwhile: a paused or waking session shows it
	// too, under the Paused or Waking up notice, with its Retry.
	if (problem?.kind === "workspace_failed") {
		return {
			...base,
			labels: CLOUD_WORKSPACE_LABELS,
			failed: true,
			steps: cloudFailedStartupSteps(problem.step),
			error: [problem.message, problem.detail].filter(Boolean).join("\n"),
			branch: session.branch || undefined,
		};
	}
	const stage = cloudLifecycleStage(session);
	if (stage === "paused" || stage === "resuming") return undefined;
	const reached = cloudStartupIndex(session);
	if (problem?.kind === "startup_failed") {
		const failedAt = failedStage(session, reached);
		return {
			...base,
			failed: true,
			steps: steps(failedAt),
			error: [problem.message, problem.detail].filter(Boolean).join("\n"),
			branch: failedAt > 0 ? session.branch || undefined : undefined,
		};
	}

	// History older than the loaded page means the session has worked before.
	const worked = Boolean(snapshot?.hasMoreBefore) || turns.some((turn) => turn.state !== "queued");
	if (worked || (!snapshot && reached >= 2)) return undefined;
	// Up, but the opening brief has not been picked up yet: the agent is still
	// starting as far as the person can tell.
	const running = reached === 3 ? (opening?.state === "queued" ? 2 : undefined) : reached;
	if (running === undefined) return undefined;
	return { ...base, failed: false, steps: steps(running), branch: running > 0 ? session.branch || undefined : undefined };
}

function steps(running: number): SessionProvisionStep[] {
	return ORDER.map((id, index) => ({ id, status: index < running ? "done" : index === running ? "running" : "pending" }));
}

type StepTimes = { startedAt?: string; endedAt?: string };

/**
 * Step timings as this phone saw them, so the checklist ticks like a local
 * one. The control plane reports no per-stage times: a step's clock starts
 * when it was first seen running (the sandbox's at the session's creation) and
 * stops when it was first seen done. A step already done on arrival shows none.
 */
export function useCloudStartup(session: CloudSession | null | undefined, snapshot: Turns | null | undefined): SessionStartupView | undefined {
	const times = useRef<{ sessionId?: string; steps: Map<string, StepTimes> }>({ steps: new Map() });
	if (!session) return undefined;
	const view = cloudStartupView(session, snapshot);
	if (!view) return undefined;
	if (times.current.sessionId !== session.id) times.current = { sessionId: session.id, steps: new Map() };
	const seen = times.current.steps;
	const now = new Date().toISOString();
	return {
		...view,
		steps: view.steps.map((step) => {
			const mark = seen.get(step.id) ?? {};
			if (step.status === "running" && !mark.startedAt) mark.startedAt = step.id === "worktree" ? session.createdAt : now;
			if (step.status === "done" && mark.startedAt && !mark.endedAt) mark.endedAt = now;
			seen.set(step.id, mark);
			return { ...step, ...mark };
		}),
	};
}

