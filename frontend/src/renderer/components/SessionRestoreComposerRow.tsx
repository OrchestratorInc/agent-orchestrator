import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, RotateCcw } from "@/components/app-icons";
import { useCloudSessionStartRequestInFlight } from "../hooks/useCloudWorkspaceReady";
import { conversationQueryKey, refreshRemoteConversation } from "../hooks/useConversation";
import { useTransferState } from "../hooks/useSessionMovedTo";
import { useRestoreSession } from "../hooks/useRestoreSession";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { useSessionContentExpired } from "../stores/content-expired-sessions-store";
import { sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { RestoreUnavailableDialog } from "./RestoreUnavailableDialog";
import { Button } from "./ui/button";

/** The mutation both Restore and chat-to-restore run under, so either sees the other. */
function restoreMutationKey(session: WorkspaceSession, hostId?: string) {
	return ["resume-agent", session.hostId ?? hostId ?? "local", session.id] as const;
}

/**
 * Whether this archived session is being restored (Restore pressed, or a Cloud
 * start under way). The composer says so meanwhile, rather than still offering
 * "send a message to restore" for a restore already running.
 */
export function useSessionRestoreInFlight(session: WorkspaceSession, hostId?: string): boolean {
	const cloudRestoring = useCloudSessionStartRequestInFlight(session.cloud?.orgId, session.id);
	return useIsMutating({ mutationKey: restoreMutationKey(session, hostId) }) > 0 || cloudRestoring;
}

/**
 * Floating row attached to the top edge of the chat composer (matching
 * SessionBackgroundTasks) that lets the user restore an archived session
 * explicitly without sending a message through the chat-to-restore flow.
 * Self-gating, so chat surfaces can mount it unconditionally.
 */
export function SessionRestoreComposerRow({
	session,
	hostId,
	readOnly = false,
}: {
	session: WorkspaceSession;
	hostId?: string;
	readOnly?: boolean;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const restoreSessionById = useRestoreSession();
	const [restoreError, setRestoreError] = useState<string | undefined>();
	const [restoreUnavailable, setRestoreUnavailable] = useState(false);

	const contentExpired = useSessionContentExpired(session.cloud ? session.id : undefined);
	const sessionHostId = session.hostId ?? hostId;
	const restorable =
		!readOnly &&
		!sessionIsActive(session) &&
		session.cloud?.shared !== true &&
		!contentExpired &&
		!session.movedTo &&
		!session.cloud?.movedAway;
	// A session that continues on another computer cannot run here again; the chat says where it went.
	const movedAway = Boolean(useTransferState(restorable && !session.cloud ? { ...session, hostId: sessionHostId } : undefined).data?.movedTo);
	const canRestore = restorable && !movedAway;

	const mutationKey = restoreMutationKey(session, hostId);
	const isRestoring = useSessionRestoreInFlight(session, hostId);

	const restore = useMutation({
		mutationKey,
		mutationFn: async () => {
			setRestoreError(undefined);
			const result = await restoreSessionById(session.id, sessionHostId, session.cloud?.orgId);
			const alreadyLive = result.status === "error" && result.code === "SESSION_NOT_RESTORABLE";
			if (result.status === "success" || alreadyLive) {
				if (alreadyLive) {
					await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(sessionHostId) }).catch(() => {});
				}
				if (!session.cloud) {
					if (sessionHostId) await refreshRemoteConversation(queryClient, session.id, sessionHostId).catch(() => {});
					else await queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id) }).catch(() => {});
				}
			}
			return result;
		},
		onSuccess: (result) => {
			if (result.status === "not_resumable") {
				setRestoreUnavailable(true);
				return;
			}
			if (result.status === "error" && result.code !== "SESSION_NOT_RESTORABLE") {
				setRestoreError(result.message);
			}
		},
		onError: (err) => {
			setRestoreError(err instanceof Error ? err.message : t("terminal.unableRestore"));
		},
	});

	if (!canRestore) return null;

	const label = isRestoring ? t("shell.restoringSession") : t("shell.restoreSession");
	return (
		<>
			<section aria-label={t("shell.restoreSession")} className="chat-composer-tasks">
				<div className="flex h-8 min-w-0 items-center gap-2">
					<Archive aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
					{restoreError ? (
						<span role="alert" className="min-w-0 flex-1 truncate text-xs text-destructive" title={restoreError}>
							{restoreError}
						</span>
					) : (
						<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
							{t("terminal.sessionTerminated")}
						</span>
					)}
					<Button
						type="button"
						size="xs"
						variant="secondary"
						className="shrink-0"
						aria-label={label}
						loading={isRestoring} loadingLabel={t("shell.restoringSession")}
						onClick={() => restore.mutate()}
					>
						<RotateCcw className="size-icon-xs shrink-0" aria-hidden="true" />
						{t("shell.restoreSession")}
					</Button>
				</div>
			</section>
			<RestoreUnavailableDialog
				open={restoreUnavailable}
				session={session}
				hostId={sessionHostId}
				onOpenChange={setRestoreUnavailable}
				onRecreated={(newOrchestratorId) => {
					void navigate(sessionNavigateTarget(session.workspaceId, newOrchestratorId, sessionHostId));
				}}
			/>
		</>
	);
}
