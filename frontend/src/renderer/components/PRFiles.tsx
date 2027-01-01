import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import { prReviewBranch, usePRReview } from "../hooks/usePRReview";
import { annotationSource } from "../lib/files-review-selection";
import { sessionWorkspaceReady, type WorkspaceSession } from "../types/workspace";
import { WorkspaceReviewPane } from "./diffs/WorkspaceReviewPane";
import { Input } from "./ui/input";
import { PanelMessage } from "./WorkspaceDiffView";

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
	// Every commit of the PR against its own base, read straight from the PR:
	// not the worktree's manifest or branch list, which the PR doesn't need.
	// A PR that can't be read shows the read's error with a way to try again,
	// never the checked-out branch under this PR's name. The PR pane prefetches
	// these reads, so the tab usually opens on the PR's diff.
	const review = usePRReview({ errorMessage: t("files.error.loadWorkspace"), hostId, pr, sessionId });
	const annotation = useFileAnnotation(sessionId, { hostId, source: annotationSource(prReviewBranch(pr)) });
	const [filter, setFilter] = useState("");
	const [split] = useState(() => window.localStorage.getItem("ao.files.diffStyle") === "split");

	if (review.unsupported) return <PanelMessage>{t("pr.tab.filesUnavailable")}</PanelMessage>;
	return (
		<div className="contents" data-telemetry-zone="files.review">
			<WorkspaceReviewPane
				allowVerticalScrollChaining
				annotation={annotation}
				canOpenInCenter={false}
				filter={filter}
				hostId={hostId}
				onRetry={review.retry}
				prUrl={pr.url}
				session={session}
				sessionId={sessionId}
				split={split}
				summaryTrailing={
					<div className="w-40 min-w-0 shrink py-1">
						<Input aria-label={t("files.explorer.filter")} onChange={(event) => setFilter(event.target.value)} placeholder={t("files.explorer.filterPlaceholder")} value={filter} />
					</div>
				}
				target={review.target}
			/>
		</div>
	);
}
