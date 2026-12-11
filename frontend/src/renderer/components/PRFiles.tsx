import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import { useFilesReviewSelection, type FilesSelectionStore } from "../hooks/useFilesReviewSelection";
import { clearMissingWorkspace, sessionWorkspaceFilesQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { ALL_COMMITS, annotationSource, isLegacyManifest } from "../lib/files-review-selection";
import { sessionUiKey } from "../lib/hosts";
import { sessionWorkspaceReady, type WorkspaceSession } from "../types/workspace";
import { WorkspaceReviewPane } from "./diffs/WorkspaceReviewPane";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";

/**
 * The PR's changed files in its tab, the way a provider's Files tab shows
 * them: every commit of the PR against its base, file by file. It is the Files
 * review pinned to this PR, with its own fixed pick, so it never moves the
 * Files panel's branch or commits. The review scrolls inside the box it is given.
 */
export function PRFiles({ hostId, pr, session }: { hostId?: string; pr: SessionPRSummary; session: WorkspaceSession }) {
	const { t } = useTranslation();
	if (!sessionWorkspaceReady(session)) return <PanelMessage>{t("files.workspacePending")}</PanelMessage>;
	return <PRFilesReview hostId={hostId} pr={pr} session={session} />;
}

function PRFilesReview({ hostId, pr, session }: { hostId?: string; pr: SessionPRSummary; session: WorkspaceSession }) {
	const { t } = useTranslation();
	const sessionId = session.id;
	// The pick is the PR, every commit, and never moves. The review would follow
	// it to a local branch that carries the PR, but a branch reads against the
	// default branch (a stacked PR would show its parent's changes too) and may
	// hold unpushed commits; the PR reads against its own base. A PR that can't
	// be read isn't swapped for the checked-out branch either, which would show
	// another change under this PR's name: the review shows the read's error
	// with a way to try again. The PR's head keys its history, so a push to the
	// PR reads it again even while a local branch carries it (the daemon reads
	// the PR's recorded head, not the local branch's tip).
	const selectionStore = useMemo<FilesSelectionStore>(() => ({
		key: `${sessionUiKey(sessionId, hostId)}:pr:${pr.url}`,
		stored: { branch: { kind: "pull_request", number: pr.number, url: pr.url, branch: pr.sourceBranch, tipSha: pr.headSha || undefined }, changes: ALL_COMMITS },
		set: () => undefined,
		reset: () => undefined,
	}), [hostId, pr.headSha, pr.number, pr.sourceBranch, pr.url, sessionId]);
	const filesQuery = useQuery(sessionWorkspaceFilesQueryOptions(sessionId, t("files.error.loadWorkspace"), hostId));
	const review = useFilesReviewSelection({ sessionId, hostId, manifest: filesQuery.data, selectionStore });
	const annotation = useFileAnnotation(sessionId, { hostId, source: annotationSource(review.target.branch) });
	const [split] = useState(() => window.localStorage.getItem("ao.files.diffStyle") === "split");

	if (filesQuery.isPending) return <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (filesQuery.isError) {
		return (
			<PanelMessage action={<RetryButton onClick={() => { clearMissingWorkspace(sessionId, hostId); void filesQuery.refetch(); }} />}>
				{filesQuery.error.message || t("files.error.loadWorkspace")}
			</PanelMessage>
		);
	}
	// An older daemon or a degraded read reads only the worktree, so the review
	// would show the session's own changes under this PR's name.
	if (isLegacyManifest(filesQuery.data)) return <PanelMessage>{t("pr.tab.filesUnavailable")}</PanelMessage>;
	return (
		<div className="contents" data-telemetry-zone="files.review">
			<WorkspaceReviewPane
				annotation={annotation}
				canOpenInCenter={false}
				filter=""
				hostId={hostId}
				onRetry={review.retryTarget}
				onShowAllCommits={review.showAllCommits}
				prUrl={pr.url}
				session={session}
				sessionId={sessionId}
				split={split}
				target={review.target}
			/>
		</div>
	);
}
