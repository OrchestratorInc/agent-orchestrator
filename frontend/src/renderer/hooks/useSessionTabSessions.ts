import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { opensInPanel } from "../lib/session-panel";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";
import { toCloudWorkspaceSession, useCloudProjectsQuery, useCloudSessionsQuery, useSharedCloudWorkspacesQuery, workspaceQueryOptions } from "./useWorkspaceQuery";

const NO_SESSIONS: WorkspaceSession[] = [];

// Selects only the given ids, so other sessions' activity never redraws the caller.
export function useSessionTabSessions(ids: readonly string[]): { sessions: readonly WorkspaceSession[]; pending: boolean } {
	const key = ids.join("\n");
	const select = useMemo(() => {
		const wanted = new Set(key ? key.split("\n") : []);
		return (workspaces: WorkspaceSummary[]) => {
			const found = workspaces.flatMap((workspace) => workspace.sessions.filter((session) => wanted.has(session.id) && opensInPanel(session)));
			return found.length > 0 ? found : NO_SESSIONS;
		};
	}, [key]);
	const local = useQuery({ ...workspaceQueryOptions, select, enabled: ids.length > 0 });
	const localSessions = local.data ?? NO_SESSIONS;
	const needsCloud = ids.length > 0 && local.data !== undefined && ids.some((id) => !localSessions.some((session) => session.id === id));
	const cloudProjects = useCloudProjectsQuery({ enabled: needsCloud, subscribed: needsCloud });
	const cloudSessions = useCloudSessionsQuery({ enabled: needsCloud, subscribed: needsCloud });
	const shared = useSharedCloudWorkspacesQuery({ enabled: needsCloud, subscribed: needsCloud });
	const { org, ready } = useCloudOrg();
	const { loading: cloudLoading } = useCloudCp();
	const sessions = useMemo(() => {
		if (!needsCloud || !ready) return localSessions;
		const wanted = new Set(key.split("\n"));
		const found = new Set(localSessions.map((session) => session.id));
		const extra: WorkspaceSession[] = [];
		if (org?.id && cloudProjects.data && cloudSessions.data) {
			for (const session of cloudSessions.data) {
				if (!wanted.has(session.id) || found.has(session.id)) continue;
				const project = cloudProjects.data.find((candidate) => candidate.id === session.projectId);
				if (!project) continue;
				const tab = toCloudWorkspaceSession(session, project, org.id);
				if (!opensInPanel(tab)) continue;
				found.add(session.id);
				extra.push(tab);
			}
		}
		for (const session of (shared.data ?? []).flatMap((workspace) => workspace.sessions)) {
			if (!wanted.has(session.id) || found.has(session.id) || !opensInPanel(session)) continue;
			found.add(session.id);
			extra.push(session);
		}
		return extra.length > 0 ? [...localSessions, ...extra] : localSessions;
	}, [cloudProjects.data, cloudSessions.data, key, localSessions, needsCloud, org?.id, ready, shared.data]);
	return { sessions, pending: ids.length > 0 && (local.data === undefined || (needsCloud && (cloudLoading || (ready && [cloudProjects, cloudSessions, shared].some((list) => list.data === undefined))))) };
}
