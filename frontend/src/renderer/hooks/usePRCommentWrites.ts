import { localPRPanelKey } from "../hooks/usePRDetailsLoad";
import { useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useTranslation } from "react-i18next";
import { readAsBase64 } from "../components/PRCommentComposer";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import { usesPreviewWorkspaceData as usePreviewData } from "../lib/preview-mode";
import { sanitizeWorkerMessagePart } from "../lib/worker-message";
import type { WorkspaceSession } from "../types/workspace";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "./useSessionScmSummary";
import { useSendToSessionWorker } from "./useSendToSessionWorker";
import { useCloudCp } from "./useCloudCp";
import { cloudPRDetailsQueryKey, useCloudPRAccess } from "./useCloudPRDetails";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

/** What AO can do with a PR's comments, for the PR tab's cards and the diff's inline threads. */
export function usePRCommentWrites(pr: SessionPRSummary, session: WorkspaceSession, hostId?: string) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const sendToWorker = useSendToSessionWorker(session, hostId);
	const cloud = session.cloud;
	const { client, baseUrl } = useCloudCp(Boolean(cloud));
	const access = useCloudPRAccess(session);
	// A resolved thread can change whether the PR may merge, so the Cloud summary is read again too.
	const refresh = () => Promise.all([
		queryClient.invalidateQueries({ queryKey: sessionScmSummaryQueryKey(session.id, hostId) }),
		...(cloud ? [] : [queryClient.invalidateQueries({ queryKey: localPRPanelKey(session.id, hostId) })]),
		queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
		...(cloud ? [
			queryClient.invalidateQueries({ queryKey: cloudPRDetailsQueryKey(cloud.orgId, session.id) }),
			queryClient.invalidateQueries({ queryKey: ["cloud-session-scm-summary", baseUrl, cloud.orgId, session.id] }),
		] : []),
	]);
	return {
		canWrite: !usePreviewData && access.writes && pr.provider === "github" && Boolean(pr.url),
		refresh,
		postComment: async ({ body, threadId, files = [] }: { body: string; threadId?: string; files?: File[] }) => {
			if (cloud) {
				// The control plane posts as the person on GitHub, which keeps no files of a comment.
				if (files.length > 0) throw new AoError("CLOUD_PR_COMMENT_ATTACHMENTS_UNSUPPORTED", t("pr.comments.postFailed"));
				try {
					await client.postPullRequestComment(cloud.orgId, session.id, pr.number, { prUrl: pr.url, body, ...(threadId ? { threadId } : {}) });
				} catch (error) {
					throw new AoError("CLOUD_PR_COMMENT_FAILED", error instanceof Error && error.message ? error.message : t("pr.comments.postFailed"));
				}
				return;
			}
			// The files travel with the comment: the daemon stores them only now.
			const attachments = await Promise.all(files.map(async (file) => ({
				name: file.name,
				contentType: file.type || "application/octet-stream",
				data: await readAsBase64(file),
			})));
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/prs/{id}/comments", {
				params: { path: { id: String(pr.number) } },
				body: { prUrl: pr.url, body, ...(threadId ? { threadId } : {}), ...(attachments.length ? { attachments } : {}) },
				headers: attachments.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
			});
			if (error) throw apiErrorException(error, t("pr.comments.postFailed"));
		},
		// The local daemon resolves a thread by its first comment's URL; the control plane by the thread's id.
		resolveThread: async (commentUrl: string, threadId?: string) => {
			if (cloud) {
				if (!threadId) throw new AoError("CLOUD_PR_THREAD_NOT_FOUND", t("pr.comments.resolveFailed"));
				try {
					await client.resolvePullRequestThread(cloud.orgId, session.id, pr.number, threadId, pr.url);
				} catch (error) {
					throw new AoError("CLOUD_PR_THREAD_RESOLVE_FAILED", error instanceof Error && error.message ? error.message : t("pr.comments.resolveFailed"));
				}
				return;
			}
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/comments/resolve", {
				params: { path: { sessionId: session.id } },
				body: { pullRequestUrl: pr.url, commentUrl },
			});
			if (error) throw apiErrorException(error, t("pr.comments.resolveFailed"));
		},
		sendComment: ({ author, body, url, location }: { author: string; body: string; url?: string; location?: string }) => sendToWorker(
			[
				"A comment on your pull request may need a change. Read it, and if it asks for one, make it, run the relevant tests, commit, and push the branch.",
				"",
				`From: @${sanitizeWorkerMessagePart(author)}`,
				...(location ? [`Location: ${sanitizeWorkerMessagePart(location)}`] : []),
				"",
				"Comment:",
				sanitizeWorkerMessagePart(body.trim()),
				...(url ? ["", `Comment URL: ${sanitizeWorkerMessagePart(url)}`] : []),
			].join("\n"),
			t("pr.comments.sendFailed"),
		),
	};
}
