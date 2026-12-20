import { useQuery } from "@tanstack/react-query";
import { clientForSessionHost } from "../lib/host-clients";
import { repositoryPath, trackerIssueLink, STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../types/workspace";

export function useSessionIssueLink(session: WorkspaceSession, hostId = session.hostId) {
	const project = useQuery({
		queryKey: hostId ? ["project", hostId, session.workspaceId] : ["project", session.workspaceId],
		enabled: /^(?:[\w.-]+(?:\/[\w.-]+)+#[1-9]\d*|https?:\/\/\S+)$/.test(session.issueId?.trim() ?? "") && !session.cloud && session.workspaceId !== STANDALONE_WORKSPACE_ID,
		staleTime: 30_000,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}", {
				params: { path: { id: session.workspaceId } },
			});
			if (error) throw error;
			return data?.status === "ok" && "repo" in data.project ? data.project : undefined;
		},
	});
	const repo = project.data?.repo;
	const intake = project.data?.config?.trackerIntake;
	// Intake's provider names this project's forge only when intake watches this repository.
	const sameRepo = !intake?.repo || (repo !== undefined && repositoryPath(repo)?.toLowerCase() === intake.repo.trim().replace(/^\/|\/$/g, "").toLowerCase());
	return trackerIssueLink(session.issueId, repo, sameRepo ? intake?.provider : undefined);
}
