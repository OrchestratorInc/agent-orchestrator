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

function sameWorkspace(workspace: WorkspaceSummary, target: LeaveShareTarget): boolean {
	return workspace.shared !== undefined && workspace.id === target.projectId && workspace.cloudOrgId === target.orgId;
}

/**
 * The sessions leaving the target takes off the list: for a project, every
 * session but those shared on their own; for a session, that one.
 */
export function sessionsLeftBy(workspaces: readonly WorkspaceSummary[], target: LeaveShareTarget): Set<string> {
	if (target.kind === "session") return new Set([target.sessionId]);
	const workspace = workspaces.find((candidate) => sameWorkspace(candidate, target));
	const kept = workspace?.shared?.sessions ?? {};
	return new Set((workspace?.sessions ?? []).map((session) => session.id).filter((id) => !(id in kept)));
}

/**
 * The shared list without what was just left, as the control plane will list
 * it: a project left keeps only the sessions shared on their own (and goes
 * when there are none), and a session left goes, with its project when
 * nothing else of it is shared.
 */
export function withoutLeftShare(workspaces: readonly WorkspaceSummary[], target: LeaveShareTarget): WorkspaceSummary[] {
	return workspaces.flatMap((workspace): WorkspaceSummary[] => {
		const share = workspace.shared;
		if (!share || !sameWorkspace(workspace, target)) return [workspace];
		const sessionShares: Record<string, WorkspaceShareSource> = { ...(share.sessions ?? {}) };
		let wholeProject = share.wholeProject;
		if (target.kind === "project") wholeProject = undefined;
		else delete sessionShares[target.sessionId];
		const remaining = Object.values(sessionShares);
		if (!wholeProject && remaining.length === 0) return [];
		const lead = wholeProject ?? remaining[0]!;
		return [{
			...workspace,
			// A whole-project share still reaches every session; otherwise only
			// the sessions still shared on their own are listed.
			sessions: wholeProject ? workspace.sessions : workspace.sessions.filter((session) => session.id in sessionShares),
			shared: {
				byName: lead.byName,
				viaTeamName: lead.viaTeamName,
				...(wholeProject ? { wholeProject } : {}),
				sessions: sessionShares,
			},
		}];
	});
}
