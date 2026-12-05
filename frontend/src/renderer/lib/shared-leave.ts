import type { WorkspaceShare, WorkspaceShareSource } from "../types/workspace";

/**
 * What leaving a shared project takes: every grant of the person's own in it
 * (the whole project's and each session shared on its own). A share that
 * reaches them through a team can't be left on its own, so while any part
 * of the project comes through a team, leaving is blocked and names that team.
 */
export type SharedLeavePlan =
	| { kind: "leave"; grantIds: string[] }
	| { kind: "team"; teamName?: string }
	| { kind: "none" };

export function sharedLeavePlan(share: WorkspaceShare | undefined): SharedLeavePlan {
	if (!share) return { kind: "none" };
	const sources: WorkspaceShareSource[] = [
		...(share.wholeProject ? [share.wholeProject] : []),
		...Object.values(share.sessions ?? {}),
	];
	const team = sources.find((source) => source.source === "team");
	if (team) return { kind: "team", teamName: team.viaTeamName ?? share.viaTeamName };
	// A source without a grant id comes from a control plane that can't say
	// which grant to give up; the project stays as it is.
	if (sources.length === 0 || sources.some((source) => !source.grantId)) return { kind: "none" };
	return { kind: "leave", grantIds: [...new Set(sources.map((source) => source.grantId!))] };
}

/**
 * Shared projects the person chose to leave whose leave hasn't been sent yet
 * (the toast's undo window) or is still in flight. The shared list leaves
 * them out, so a refresh in that window doesn't bring them back.
 */
const pendingLeaves = new Set<string>();
const listeners = new Set<() => void>();

export function sharedLeaveKey(orgId: string | undefined, projectId: string): string {
	return `${orgId ?? ""}/${projectId}`;
}

export function isSharedLeavePending(key: string): boolean {
	return pendingLeaves.has(key);
}

export function setSharedLeavePending(key: string, pending: boolean): void {
	const changed = pending ? !pendingLeaves.has(key) : pendingLeaves.has(key);
	if (!changed) return;
	if (pending) pendingLeaves.add(key);
	else pendingLeaves.delete(key);
	for (const listener of listeners) listener();
}

export function subscribeSharedLeaves(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}
