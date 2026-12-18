import { useQuery } from "@tanstack/react-query";
import type { CloudCpWorkspaceReviewFileSummary } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudWorkspaceReady } from "./useCloudWorkspaceReady";
import { cloudWorkspaceReviewSummaryQueryOptions } from "./useCloudWorkspaceReview";
import type { WorkspaceFileSummary } from "./useSessionWorkspaceFiles";

/** A Cloud worker's branch work, in the shape the inspector's git rows read. */
export type CloudBranchFacts = {
	loaded: boolean;
	uncommitted: WorkspaceFileSummary[];
	committed: WorkspaceFileSummary[];
	/** The base the changes are counted against, when the worker knows one. */
	baseRef?: string;
};

function fileSummary(file: CloudCpWorkspaceReviewFileSummary): WorkspaceFileSummary {
	// The worker also reports untracked and copied files; for the rows both are new files.
	const status = file.status === "untracked" || file.status === "copied" ? "added" : file.status;
	return { ...file, status };
}

/**
 * A Cloud session's changed files and commits from its worker's review summary,
 * the read the Files tab and the inspector's count already share, so Summary
 * shows the work before a pull request exists. Undefined when `enabled` is off.
 */
export function useCloudBranchFacts(session: WorkspaceSession, enabled: boolean): CloudBranchFacts | undefined {
	const { client, ready, baseUrl } = useCloudCp(enabled);
	const workspaceReady = useCloudWorkspaceReady(enabled ? session : undefined);
	const orgId = session.cloud?.orgId ?? "";
	const review = useQuery({
		...cloudWorkspaceReviewSummaryQueryOptions({
			client, baseUrl, orgId, sessionId: session.id,
			enabled: enabled && ready && orgId !== "" && workspaceReady,
		}),
	});
	if (!enabled) return undefined;
	const sections = review.data?.sections;
	const uncommitted = sections ? [...sections.staged, ...sections.unstaged, ...sections.untracked].map(fileSummary) : [];
	return {
		loaded: review.data !== undefined,
		uncommitted: [...new Map(uncommitted.map((file) => [file.path, file])).values()],
		committed: sections?.committed.map(fileSummary) ?? [],
		baseRef: review.data?.compareMode === "head_fallback" ? undefined : review.data?.compareBaseRef,
	};
}
