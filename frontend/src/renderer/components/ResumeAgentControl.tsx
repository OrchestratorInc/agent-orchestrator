import { apiErrorException } from "../lib/api-error-exception";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Play } from "@/components/app-icons";
import { aoBridge } from "../lib/bridge";
import { withMoveStateText } from "../lib/cloud-move-state";
import { clientForSessionHost } from "../lib/host-clients";
import { cloudSessionsQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCanResumeAgent } from "../hooks/useCanResumeAgent";
import { usesPreviewWorkspaceData as usePreviewData } from "../lib/preview-mode";
import { cn } from "../lib/utils";
import { sessionAgentExited, type WorkspaceSession } from "../types/workspace";
import { Button } from "./ui/button";

/**
 * Relaunches an agent that exited inside a still-live session. Distinct from
 * restore, which revives a TERMINATED row: this keeps the worktree, terminal
 * identity, and native conversation. Self-gating, so the inspector Summary and
 * the terminal strip can both mount it unconditionally.
 */
export function ResumeAgentControl({
	className,
	containerClassName,
	session,
	hostId = session.hostId,
}: {
	className?: string;
	containerClassName?: string;
	session: WorkspaceSession;
	hostId?: string;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const canResume = useCanResumeAgent(session, hostId);
	// A Cloud session's exited agent starts again in its live worker, through
	// the control plane rather than this machine's daemon.
	const canResumeCloud = Boolean(session.cloud) && sessionAgentExited(session);
	const { client: cloudClient } = useCloudCp(Boolean(session.cloud));
	const mutationKey = session.cloud
		? ["cloud-resume-agent", session.cloud.orgId, session.id]
		: ["resume-agent", hostId ?? "local", session.id];
	const resuming = useIsMutating({ mutationKey }) > 0;
	const resume = useMutation({
		mutationKey,
		mutationFn: async () => {
			if (usePreviewData) return;
			if (session.cloud) {
				// A session whose move's export still runs is not started again
				// until that move ends (MOVE_IN_PROGRESS), said in the app's words.
				const restarted = await cloudClient.restartSessionAgent(session.cloud.orgId, session.id).catch((error: unknown) => {
					throw withMoveStateText(error);
				});
				if (!restarted.requested) throw new Error(t("inspector.resumeAgentAlreadyRunning"));
				return undefined;
			}
			const { data, error, response } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/resume-agent", {
				params: { path: { sessionId: session.id } },
			});
			if (error) throw apiErrorException(error, `Failed to resume agent (${response.status})`);
			return data;
		},
		onSuccess: async (data) => {
			await queryClient.invalidateQueries({ queryKey: session.cloud ? cloudSessionsQueryKey : workspaceQueryKeyForHost(hostId) });
			if (data?.resumeMode === "saved_prompt") {
				void aoBridge.notifications
					.show({
						id: `resume-agent-fallback:${hostId ?? "local"}:${session.id}:${Date.now()}`,
						title: t("inspector.startedFromPrompt"),
						body: t("inspector.resumeFallbackBody"),
					})
					.catch((err) => {
						console.warn("Unable to show resume fallback notification", err);
					});
			}
		},
	});

	// A deleted Cloud session re-provisions through the control plane
	// (useRestoreSession); one whose agent exited restarts it there, never
	// through this machine's daemon, which has never heard of it.
	if (!canResume && !canResumeCloud) return null;

	const error = resume.error instanceof Error ? resume.error.message : null;
	const control = (
		<>
			<Button
				className={cn("shrink-0", className)}
				disabled={resuming}
				onClick={() => resume.mutate()}
				size="sm"
				type="button"
				variant="secondary"
			>
				<Play className="size-icon-sm" aria-hidden="true" />
				{t("inspector.resumeAgent")}
			</Button>
			{error ? (
				<p className="mt-2 text-xs leading-normal text-error" role="status">
					{error}
				</p>
			) : null}
		</>
	);
	return containerClassName ? <div className={containerClassName}>{control}</div> : control;
}
