import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
	isChangedWorkspaceFile,
	sessionWorkspaceFilesQueryOptions,
	type WorkspaceFilesResponse,
} from "../../hooks/useSessionWorkspaceFiles";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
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
} from "./composerSuggest";

const NO_PULL_REQUESTS: ComposerPullRequestCandidate[] = [];

const changedPathsOf = (data: WorkspaceFilesResponse) => data.files.filter(isChangedWorkspaceFile).map((file) => file.path);

function createdAt(session: WorkspaceSession): number {
	return session.createdAt ? Date.parse(session.createdAt) || 0 : 0;
}

function projectPullRequests(projects: WorkspaceSummary[], session: Pick<WorkspaceSession, "id" | "workspaceId">, t: TFunction): ComposerPullRequestCandidate[] {
	const all = projects.find((project) => project.id === session.workspaceId)?.sessions ?? [];
	const orchestrator = newestActiveOrchestrator(all);
	// Newest first by when it was created, so rows do not trade places as agents work.
	const workers = all
		.filter((other) => sessionIsActive(other) && !isOrchestratorSession(other) && !other.needsResume)
		.sort((a, b) => createdAt(b) - createdAt(a) || a.id.localeCompare(b.id));
	const others = [...(orchestrator ? [orchestrator] : []), ...workers].filter((other) => other.id !== session.id);
	const title = (other: WorkspaceSession) => (other === orchestrator ? t("mention.orchestrator") : other.title.trim() || other.id);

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
	return pullRequests;
}

/**
 * What a local session's `@` menu offers beside files and sessions: the
 * project's pull requests, and which files this session changed. The changed
 * files are read only once `@` has been typed.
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
		(projects: WorkspaceSummary[]) => projectPullRequests(projects, { id: session.id, workspaceId: session.workspaceId }, t),
		[session.id, session.workspaceId, t],
	);
	const { data: pullRequests = NO_PULL_REQUESTS } = useQuery<WorkspaceSummary[], Error, ComposerPullRequestCandidate[]>({
		queryKey: workspaceQueryKeyForHost(hostId),
		enabled: false,
		select,
	});

	return useMemo(
		() => (enabled ? { onQuery, changedPaths, pullRequests, provider: session.provider } : undefined),
		[changedPaths, enabled, onQuery, pullRequests, session.provider],
	);
}
