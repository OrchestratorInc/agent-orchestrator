import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Play } from "@/components/app-icons";
import { aoBridge } from "../lib/bridge";
import { clientForSessionHost } from "../lib/host-clients";
import { cloudSessionsQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { useCloudCp } from "../hooks/useCloudCp";
import {
	resumeAgentError,
	resumeAgentRequestBody,
	resumeCanStopHost,
	type ResumeAgentRequestOptions,
	useCanResumeAgent,
} from "../hooks/useCanResumeAgent";
import { resumeCanReplace } from "../hooks/useSessionReplacement";
import { ReplaceSessionButton } from "./ReplaceSessionDialog";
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
	hostId,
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
	const resuming = useIsMutating({ mutationKey: ["resume-agent", hostId ?? "local", session.id] }) > 0;
	const resume = useMutation({
		mutationKey: ["resume-agent", hostId ?? "local", session.id],
		mutationFn: async (options: ResumeAgentRequestOptions) => {
			if (usePreviewData) return;
			if (session.cloud) {
				const restarted = await cloudClient.restartSessionAgent(session.cloud.orgId, session.id);
				if (!restarted.requested) throw new Error(t("inspector.resumeAgentAlreadyRunning"));
				return undefined;
			}
			const { data, error, response } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/resume-agent", {
				params: { path: { sessionId: session.id } },
				body: resumeAgentRequestBody(options),
			});
			if (error) throw resumeAgentError(error, response.status);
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
	// The principal chooses to stop an old chat process that accepts no
	// connections; the turn that was in progress can be lost.
	const offerStopHost = Boolean(error) && !session.cloud && resumeCanStopHost(resume.error);
	// No stop choice helps: the principal can start a new session in the same worktree.
	const offerReplace = Boolean(error) && !session.cloud && resumeCanReplace(resume.error);
	const control = (
		<>
			<Button
				className={cn("shrink-0", className)}
				disabled={resuming}
				onClick={() => resume.mutate({})}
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
			{offerReplace ? (
				<div className="mt-2 flex flex-col items-start gap-1.5">
					<ReplaceSessionButton session={session} hostId={hostId} />
				</div>
			) : null}
			{offerStopHost ? (
				<div className="mt-2 flex flex-col items-start gap-1.5">
					<p className="text-xs leading-normal text-muted-foreground">{t("chat.controller.stopHostWarning")}</p>
					<Button
						className="shrink-0"
						disabled={resuming}
						onClick={() => resume.mutate({ stopUnreachableHost: true })}
						size="sm"
						type="button"
						variant="secondary"
					>
						{t("chat.controller.stopHostAndResume")}
					</Button>
				</div>
			) : null}
		</>
	);
	return containerClassName ? <div className={containerClassName}>{control}</div> : control;
}
