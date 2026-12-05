import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { setSharedLeavePending, sharedLeaveKey, sharedLeavePlan } from "../lib/shared-leave";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSummary } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useLatestCallback } from "./useStable";
import { sharedCloudWorkspacesQueryKey } from "./useWorkspaceQuery";

/** How long the "Left" toast offers Undo before the leave is sent. */
export const SHARED_LEAVE_UNDO_MS = 5_000;
const SHARED_LEAVE_ERROR_TOAST_MS = 10_000;

function isListed(workspaces: WorkspaceSummary[] | undefined, workspace: WorkspaceSummary): boolean {
	return Boolean(workspaces?.some((item) => item.id === workspace.id && item.cloudOrgId === workspace.cloudOrgId));
}

/**
 * Leaves a project (or the sessions of it) someone shared with the person by
 * link or directly. The row leaves the sidebar at once and the toast offers
 * Undo; only when that window closes is the leave sent, so Undo needs nothing
 * from the control plane. A grant already gone (404) counts as left; if the
 * project is still shared after the refresh (an older control plane, or a
 * failure), it comes back with an error toast.
 */
export function useLeaveSharedProject(): (workspace: WorkspaceSummary, options?: { viewing?: boolean }) => void {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { client } = useCloudCp();

	return useLatestCallback((workspace: WorkspaceSummary, options?: { viewing?: boolean }) => {
		const plan = sharedLeavePlan(workspace.shared);
		if (plan.kind !== "leave") return;
		const { showGlobalToast } = useUiStore.getState();
		const key = sharedLeaveKey(workspace.cloudOrgId, workspace.id);
		const toastKey = `shared-leave:${key}`;
		const name = workspace.name;

		const restore = () => {
			setSharedLeavePending(key, false);
			return queryClient.refetchQueries({ queryKey: sharedCloudWorkspacesQueryKey });
		};
		const showFailure = (message?: string) => showGlobalToast(t("shell.couldNotLeaveSharedProject", { name }), message, {
			tone: "error",
			dismissible: true,
			durationMs: SHARED_LEAVE_ERROR_TOAST_MS,
			dedupeKey: toastKey,
		});
		const send = async () => {
			try {
				await Promise.all(plan.grantIds.map(async (grantId) => {
					try {
						await client.leaveSharedGrant(grantId);
					} catch (error) {
						if (error instanceof CloudCpError && error.status === 404) return;
						throw error;
					}
				}));
			} catch (error) {
				await restore();
				showFailure(error instanceof Error ? error.message : undefined);
				return;
			}
			await restore();
			const stillShared = queryClient
				.getQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey })
				.some(([, workspaces]) => isListed(workspaces, workspace));
			if (stillShared) showFailure();
		};

		if (options?.viewing) void navigate({ to: "/", replace: true }).catch(() => undefined);
		setSharedLeavePending(key, true);
		queryClient.setQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey }, (current) =>
			current?.filter((item) => !(item.id === workspace.id && item.cloudOrgId === workspace.cloudOrgId)));
		const timer = setTimeout(() => void send(), SHARED_LEAVE_UNDO_MS);
		showGlobalToast(t("shell.leftSharedProject", { name }), undefined, {
			tone: "success",
			durationMs: SHARED_LEAVE_UNDO_MS,
			dedupeKey: toastKey,
			action: {
				label: t("share.undo"),
				run: () => {
					clearTimeout(timer);
					void restore();
				},
			},
		});
	});
}
