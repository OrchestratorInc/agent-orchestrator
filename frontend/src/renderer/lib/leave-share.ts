import { create } from "zustand";
import type { WorkspaceShareSource, WorkspaceSummary } from "../types/workspace";

/**
 * What someone leaves that another organization shared with them: a project
 * shared as a whole, or one session shared on its own. The name is what the
 * confirmation and the toast call it.
 */
export type LeaveShareTarget =
	| { kind: "project"; orgId: string; projectId: string; name: string }
	| { kind: "session"; orgId: string; projectId: string; sessionId: string; name: string };

type LeaveShareSupport = {
	/** The control plane answered 404 to a leave: it predates leaving shares. */
	unsupported: boolean;
	markUnsupported: () => void;
};

/**
 * Whether this control plane can leave shares. An older one answers 404, and
 * from then on Leave project and Leave session stay hidden until AO restarts.
 */
export const useLeaveShareSupportStore = create<LeaveShareSupport>((set) => ({
	unsupported: false,
	markUnsupported: () => set({ unsupported: true }),
}));

export function useLeaveShareSupported(): boolean {
	return !useLeaveShareSupportStore((state) => state.unsupported);
}

/**
 * Whether a project shared with this person can be left: something of it is
 * shared with them, the whole project or a session of it. Leaving takes the
 * project and every session of it off their list.
 */
export function canLeaveSharedProject(shared: WorkspaceSummary["shared"]): boolean {
	return Boolean(shared && (shared.wholeProject || Object.keys(shared.sessions ?? {}).length > 0));
}

function sameWorkspace(workspace: WorkspaceSummary, target: LeaveShareTarget): boolean {
	return workspace.shared !== undefined && workspace.id === target.projectId && workspace.cloudOrgId === target.orgId;
}

/**
 * The sessions leaving the target takes off the list: for a project, every
 * session of it (those shared on their own included); for a session, that one.
 */
export function sessionsLeftBy(workspaces: readonly WorkspaceSummary[], target: LeaveShareTarget): Set<string> {
	if (target.kind === "session") return new Set([target.sessionId]);
	const workspace = workspaces.find((candidate) => sameWorkspace(candidate, target));
	return new Set((workspace?.sessions ?? []).map((session) => session.id));
}

/**
 * The shared list without what was just left, as the control plane will list
 * it: a project left goes at once, with every session of it; a session left
 * goes on its own, and its project stays while the person still has it (its
 * whole project's share) or another session of it shared on its own.
 */
export function withoutLeftShare(workspaces: readonly WorkspaceSummary[], target: LeaveShareTarget): WorkspaceSummary[] {
	return workspaces.flatMap((workspace): WorkspaceSummary[] => {
		const share = workspace.shared;
		if (!share || !sameWorkspace(workspace, target)) return [workspace];
		if (target.kind === "project") return [];
		const sessionShares: Record<string, WorkspaceShareSource> = { ...(share.sessions ?? {}) };
		delete sessionShares[target.sessionId];
		const wholeProject = share.wholeProject;
		const remaining = Object.values(sessionShares);
		if (!wholeProject && remaining.length === 0) return [];
		const lead = wholeProject ?? remaining[0]!;
		return [{
			...workspace,
			sessions: workspace.sessions.filter((session) => session.id !== target.sessionId),
			shared: {
				byName: lead.byName,
				viaTeamName: lead.viaTeamName,
				...(wholeProject ? { wholeProject } : {}),
				sessions: sessionShares,
			},
		}];
	});
}
