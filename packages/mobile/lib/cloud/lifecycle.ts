import { cloudLifecycleStage, cloudStartFailed, cloudStartupProblem, type CloudLifecycleStage } from "../../../shared/cloud/session-lifecycle";
import type { CloudSession } from "./types";

// Where a cloud session's sandbox is and what went wrong while it started come
// from the model the desktop shares (packages/shared/cloud/session-lifecycle,
// read from contracts/cloud/openapi.yaml). This file only words them for the phone.
export {
	cloudLifecycleStage,
	cloudStartFailed,
	cloudStartupProblem,
	type CloudLifecycleStage,
	type CloudStartupProblem,
} from "../../../shared/cloud/session-lifecycle";

export function cloudStageLabel(stage: CloudLifecycleStage | undefined): string | undefined {
	switch (stage) {
		case "paused": return "Paused";
		case "resuming": return "Waking up";
		case "provisioning": return "Creating sandbox";
		case "starting": return "Starting agent";
		case "restoring": return "Reconnecting";
		case "archived": return "Archived";
		default: return undefined;
	}
}

/**
 * The title of the chat's banner for the sandbox's stage, or none.
 *
 * "restoring" is a running sandbox whose runtime link is not up, which the
 * session row reports a few seconds behind the live chat. As the desktop reads
 * it (SessionView), an agent that is working, or that this view has already
 * seen connected, is not held up by it, so there is no banner. Otherwise a
 * session with earlier turns is reconnecting, and a new one is still starting:
 * the gap between the sandbox running and the agent checking in is part of its
 * first start, not a reconnect.
 */
export function cloudChatStageTitle(
	stage: CloudLifecycleStage | undefined,
	{ agentLive, hasHistory }: { agentLive: boolean; hasHistory: boolean },
): string | undefined {
	if (!stage || stage === "connected") return undefined;
	if (stage === "restoring") return agentLive ? undefined : hasHistory ? "Reconnecting" : "Starting agent";
	return cloudStageLabel(stage);
}

/** A sandbox paused on purpose: opening it wakes it. */
export function isCloudPaused(session: CloudSession): boolean {
	return cloudLifecycleStage(session) === "paused";
}

/**
 * What opening a session asks of its sandbox, as the desktop does
 * (SessionView and CloudSessionChatSurface resume every session they open):
 * - "wake": a paused sandbox, woken with the Waking up notice;
 * - "nudge": one that is meant to run but has no agent connected yet (waking,
 *   being created, starting, or retrying a failed start). The control plane
 *   takes a resume as "someone is here now" and reconciles it at once, instead
 *   of after its retry backoff (15 s, doubling to 5 min), so the agent is back
 *   sooner. Nothing to show: the stage banner already says what it is doing.
 * - none: a connected or archived session.
 */
export function cloudWakeOnOpen(session: CloudSession): "wake" | "nudge" | undefined {
	if (session.isTerminated) return undefined;
	const stage = cloudLifecycleStage(session);
	if (stage === "paused") return "wake";
	if (stage === "connected" || stage === "archived") return undefined;
	return session.runtimeConnected ? undefined : "nudge";
}

export type CloudStatusTone = "working" | "attention" | "done" | "idle" | "failed";

/**
 * The phrase and tone a row shows. Status comes from the control plane's
 * derivation (the public contract.DeriveStatus); the sandbox stage wins while
 * the session is not yet usable, because that is what the person is waiting on.
 */
export function cloudSessionStatus(session: CloudSession): { label: string; tone: CloudStatusTone } {
	if (session.isTerminated) return { label: session.status === "merged" ? "Merged" : "Archived", tone: "done" };
	if (cloudStartFailed(cloudStartupProblem(session))) return { label: "Failed to start", tone: "failed" };
	const stage = cloudLifecycleStage(session);
	if (stage && stage !== "connected") {
		const label = cloudStageLabel(stage) ?? "Starting";
		return { label, tone: stage === "paused" ? "idle" : "working" };
	}
	switch (session.status) {
		case "working": return { label: "Working", tone: "working" };
		case "needs_input": return { label: "Needs input", tone: "attention" };
		case "ci_failed": return { label: "CI failed", tone: "failed" };
		case "changes_requested": return { label: "Changes requested", tone: "attention" };
		case "review_pending": return { label: "Review pending", tone: "idle" };
		case "approved": return { label: "Approved", tone: "done" };
		case "mergeable": return { label: "Ready to merge", tone: "done" };
		case "merged": return { label: "Merged", tone: "done" };
		case "pr_open": return { label: "PR open", tone: "idle" };
		case "draft": return { label: "Draft PR", tone: "idle" };
		case "exited": return { label: "Agent exited", tone: "idle" };
		case "idle":
		case "no_signal":
		default:
			return { label: "Idle", tone: "idle" };
	}
}

