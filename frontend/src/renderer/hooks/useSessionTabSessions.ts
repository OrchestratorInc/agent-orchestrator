import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { opensInPanel } from "../lib/session-panel";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { useCloudOrg } from "./useCloudOrg";
import { toCloudWorkspaceSession, useCloudProjectsQuery, useCloudSessionsQuery, workspaceQueryOptions } from "./useWorkspaceQuery";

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
	const { org } = useCloudOrg();
	const sessions = useMemo(() => {
		if (!needsCloud || !org?.id || !cloudProjects.data || !cloudSessions.data) return localSessions;
		const wanted = new Set(key.split("\n"));
		const extra = cloudSessions.data.flatMap((session) => {
			if (!wanted.has(session.id) || localSessions.some((entry) => entry.id === session.id)) return [];
			const project = cloudProjects.data.find((candidate) => candidate.id === session.projectId);
			return project ? [toCloudWorkspaceSession(session, project, org.id)] : [];
		});
		return extra.length > 0 ? [...localSessions, ...extra] : localSessions;
	}, [cloudProjects.data, cloudSessions.data, key, localSessions, needsCloud, org?.id]);
	return { sessions, pending: ids.length > 0 && (local.isPending || (needsCloud && (cloudProjects.isLoading || cloudSessions.isLoading))) };
}
