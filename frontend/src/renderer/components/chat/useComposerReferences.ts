import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
	isChangedWorkspaceFile,
	sessionWorkspaceFilesQueryOptions,
	type WorkspaceFilesResponse,
} from "../../hooks/useSessionWorkspaceFiles";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { agentLabel } from "../../lib/agent-options";
import { isLaunchableAgent } from "../../lib/agent-select-options";
import { sessionLink } from "../../lib/session-links";
import { getSessionStatusView } from "../../lib/session-presentation";
import {
	isOrchestratorSession,
	newestActiveOrchestrator,
	openPRs,
	sessionIsActive,
	sortedPRs,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../../types/workspace";
import type {
	ComposerPullRequestCandidate,
	ComposerReferenceSource,
	ComposerSessionCandidate,
} from "./composerSuggest";

type ProjectReferences = Pick<ComposerReferenceSource, "sessions" | "pullRequests">;

const NO_REFERENCES: ProjectReferences = { sessions: [], pullRequests: [] };

const changedPathsOf = (data: WorkspaceFilesResponse) => data.files.filter(isChangedWorkspaceFile).map((file) => file.path);

function createdAt(session: WorkspaceSession): number {
	return session.createdAt ? Date.parse(session.createdAt) || 0 : 0;
}

function projectReferences(projects: WorkspaceSummary[], session: Pick<WorkspaceSession, "id" | "workspaceId">, t: TFunction): ProjectReferences {
	const all = projects.find((project) => project.id === session.workspaceId)?.sessions ?? [];
	const orchestrator = newestActiveOrchestrator(all);
	// Newest first by when it was created, so rows do not trade places as agents work.
	const workers = all
		.filter((other) => sessionIsActive(other) && !isOrchestratorSession(other) && !other.botHome && !other.needsResume && other.mode !== "tui")
		.sort((a, b) => createdAt(b) - createdAt(a) || a.id.localeCompare(b.id));
	const others = [...(orchestrator ? [orchestrator] : []), ...workers].filter((other) => other.id !== session.id);
	const title = (other: WorkspaceSession) => (other === orchestrator ? t("mention.orchestrator") : other.title.trim() || other.id);

	const sessions: ComposerSessionCandidate[] = others.map((other) => ({
		href: sessionLink(session.workspaceId, other.id),
		title: title(other),
		provider: other.provider,
		detail: other === orchestrator ? t("mention.thisProject") : other.displayStatus || getSessionStatusView(other.status, t).label,
	}));

	const pullRequests: ComposerPullRequestCandidate[] = [];
	const seen = new Set<string>();
	const own = all.find((other) => other.id === session.id);
	for (const owner of [...(own ? [own] : []), ...others]) {
		// This session's pull requests are all offered; another session's only while open.
		for (const pullRequest of owner === own ? sortedPRs(owner) : openPRs(owner)) {
			if (seen.has(pullRequest.url)) continue;
			seen.add(pullRequest.url);
			pullRequests.push({
				url: pullRequest.url,
				number: pullRequest.number,
				detail: owner === own ? t("mention.thisSession") : title(owner),
				badge: t(`prLink.state.${pullRequest.state}`),
			});
		}
	}
	return { sessions, pullRequests };
}

/**
 * What a local session's `@` menu offers beside files: the agents a subagent can
 * run on, the project's other sessions, its pull requests, and which files this
 * session changed. Agents and changed files are read only once `@` has been typed.
 */
export function useComposerReferences(session: WorkspaceSession, hostId: string | undefined, enabled: boolean): ComposerReferenceSource | undefined {
	const { t } = useTranslation();
	const [asked, setAsked] = useState(false);
	const onQuery = useCallback(() => setAsked(true), []);

	const changed = useQuery({
		...sessionWorkspaceFilesQueryOptions(session.id, undefined, hostId),
		enabled: enabled && asked && !hostId,
		refetchInterval: false,
		select: changedPathsOf,
	});
	const changedList = changed.data;
	const changedPaths = useMemo(() => (changedList ? new Set(changedList) : undefined), [changedList]);

	const select = useCallback(
		(projects: WorkspaceSummary[]) => projectReferences(projects, { id: session.id, workspaceId: session.workspaceId }, t),
		[session.id, session.workspaceId, t],
	);
	const { data: project = NO_REFERENCES } = useQuery<WorkspaceSummary[], Error, ProjectReferences>({
		queryKey: workspaceQueryKeyForHost(hostId),
		enabled: false,
		select,
	});

	const readiness = useAgentReadinessQuery(enabled && asked, hostId).data;
	const agents = useMemo(
		() => readiness?.agents
			?.filter((agent) => agent.installation.state === "installed" && isLaunchableAgent(agent))
			.map((agent) => ({ provider: agent.id, title: agentLabel(agent.id) })),
		[readiness],
	);

	return useMemo(
		() => (enabled ? { onQuery, changedPaths, agents, sessions: project.sessions, pullRequests: project.pullRequests, provider: session.provider } : undefined),
		[agents, changedPaths, enabled, onQuery, project, session.provider],
	);
}
