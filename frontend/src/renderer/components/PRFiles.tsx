import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import { useFilesReviewSelection, type FilesSelectionStore } from "../hooks/useFilesReviewSelection";
import { clearMissingWorkspace, sessionWorkspaceFilesQueryOptions, type FilesBranchTarget } from "../hooks/useSessionWorkspaceFiles";
import { ALL_COMMITS, annotationSource, isLegacyManifest } from "../lib/files-review-selection";
import { sessionUiKey } from "../lib/hosts";
import { sessionWorkspaceReady, type WorkspaceSession } from "../types/workspace";
import { WorkspaceReviewPane } from "./diffs/WorkspaceReviewPane";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";

/**
 * The PR's changed files in its tab, the way a provider's Files tab shows
 * them: every commit of the PR against its base, file by file. It is the Files
 * review pinned to this PR, with its own pick, so it never moves the Files
 * panel's branch or commits. The review scrolls inside the box it is given.
 */
export function PRFiles({ hostId, pr, session }: { hostId?: string; pr: SessionPRSummary; session: WorkspaceSession }) {
	const { t } = useTranslation();
	if (!sessionWorkspaceReady(session)) return <PanelMessage>{t("files.workspacePending")}</PanelMessage>;
	return <PRFilesReview hostId={hostId} pr={pr} session={session} />;
}

function PRFilesReview({ hostId, pr, session }: { hostId?: string; pr: SessionPRSummary; session: WorkspaceSession }) {
	const { t } = useTranslation();
	const sessionId = session.id;
	// The PR as the Files review names it; the review follows it to a local branch that owns it.
	const pinned = useMemo<FilesBranchTarget>(() => ({ kind: "pull_request", number: pr.number, url: pr.url, branch: pr.sourceBranch }), [pr.number, pr.sourceBranch, pr.url]);
	// The review may move the pick to the local branch that carries the PR.
	const [picked, setPicked] = useState<{ url: string; branch: FilesBranchTarget }>();
	const branch = picked?.url === pr.url ? picked.branch : pinned;
	const selectionStore = useMemo<FilesSelectionStore>(() => ({
		key: `${sessionUiKey(sessionId, hostId)}:pr:${pr.url}`,
		stored: { branch, changes: ALL_COMMITS },
		set: (next) => setPicked({ url: pr.url, branch: next.branch }),
		// A PR the review can't read is never swapped for the checked-out branch,
		// which would show another change under this PR's name. The pick stays,
		// and the review shows the read's error with a way to try again.
		reset: () => undefined,
	}), [branch, hostId, pr.url, sessionId]);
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
