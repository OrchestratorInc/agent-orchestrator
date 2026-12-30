import type { SessionPRSummary } from "./api";
import type { MergeReadiness } from "./prMerge";

/**
 * What the bar at the bottom of the PR page offers: the one next step, as
 * desktop's PR action button picks it (PRActions.tsx), in the same order.
 */
export type PRNextStep =
	| { kind: "reply" }
	| { kind: "request" }
	| { kind: "merged" }
	| { kind: "state"; action: "ready" | "reopen" }
	| { kind: "queued"; label: string; canRemove: boolean }
	| { kind: "merge"; queue: boolean; methodChoice: boolean }
	| { kind: "blocked"; label: string; reason?: string }
	| { kind: "none" };

export function prNextStep({ pr, readiness, replying, guest, cloud, merging }: {
	pr: Pick<SessionPRSummary, "state" | "mergeQueue" | "mergeQueueRequired">;
	readiness: MergeReadiness;
	/** A reply is being written: its box takes the bottom. */
	replying: boolean;
	/** A guest in a shared Cloud session asks the owner to merge. */
	guest: boolean;
	/** Cloud merges (squash) but leaves state changes and the queue to GitHub. */
	cloud: boolean;
	merging: boolean;
}): PRNextStep {
	if (replying) return { kind: "reply" };
	if (guest) return pr.state === "merged" ? { kind: "merged" } : { kind: "request" };
	if (pr.state === "merged") return { kind: "merged" };
	// The merge keeps its bar while it runs, whatever a read mid-merge says of the PR.
	if (merging) return mergeStep(pr, cloud);
	if (pr.state === "draft") return cloud ? { kind: "none" } : { kind: "state", action: "ready" };
	if (pr.state === "closed") return cloud ? { kind: "none" } : { kind: "state", action: "reopen" };
	if (pr.mergeQueue) return { kind: "queued", label: readiness.label, canRemove: !cloud };
	if (readiness.canMerge) return mergeStep(pr, cloud);
	return { kind: "blocked", label: readiness.label, reason: readiness.reason };
}

function mergeStep(pr: Pick<SessionPRSummary, "mergeQueueRequired">, cloud: boolean): PRNextStep {
	const queue = pr.mergeQueueRequired === true;
	return { kind: "merge", queue, methodChoice: !cloud && !queue };
}
