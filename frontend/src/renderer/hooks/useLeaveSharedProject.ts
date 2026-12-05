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
			return queryClient.refetchQueries({ queryKey: sharedCloudWorkspacesQueryKey }).catch(() => undefined);
		};
		const showFailure = (message?: string) => showGlobalToast(t("shell.couldNotLeaveSharedProject", { name }), message, {
			tone: "error",
			dismissible: true,
			durationMs: SHARED_LEAVE_ERROR_TOAST_MS,
			dedupeKey: toastKey,
		});
		if (options?.viewing) void navigate({ to: "/", replace: true }).catch(() => undefined);
		setSharedLeavePending(key, true);
		// Each list's place for the row, so Undo puts it back without the
		// control plane (it may be unreachable), and the refresh reconciles.
		const removedAt = new Map<string, number>();
		for (const [queryKey, current] of queryClient.getQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey })) {
			const index = current?.findIndex((item) => item.id === workspace.id && item.cloudOrgId === workspace.cloudOrgId) ?? -1;
			if (index < 0) continue;
			removedAt.set(JSON.stringify(queryKey), index);
			queryClient.setQueryData<WorkspaceSummary[]>(queryKey, current!.filter((_, at) => at !== index));
		}
		const putBack = () => {
			for (const [queryKey, current] of queryClient.getQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey })) {
				const index = removedAt.get(JSON.stringify(queryKey));
				if (index === undefined || !current || isListed(current, workspace)) continue;
				queryClient.setQueryData<WorkspaceSummary[]>(queryKey, [...current.slice(0, index), workspace, ...current.slice(index)]);
			}
		};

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
				putBack();
				await restore();
				showFailure(error instanceof Error ? error.message : undefined);
				return;
			}
			// Only a list read after the leave says it took: a failed read keeps
			// the cache this hook already took the row out of, which would read as
			// gone (say an older control plane answered 404 but kept the grant).
			setSharedLeavePending(key, false);
			try {
				await queryClient.refetchQueries({ queryKey: sharedCloudWorkspacesQueryKey }, { throwOnError: true });
			} catch {
				putBack();
				showFailure();
				return;
			}
			const stillShared = queryClient
				.getQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey })
				.some(([, workspaces]) => isListed(workspaces, workspace));
			if (stillShared) showFailure();
		};

		// Undo is offered only until the leave is sent. The toast can outlive
		// the window (hovered, focused, or the window hidden), so when it closes
		// the toast is replaced by one without Undo, and a late Undo does nothing.
		let sent = false;
		const timer = setTimeout(() => {
			sent = true;
			showGlobalToast(t("shell.leftSharedProject", { name }), undefined, { tone: "success", dedupeKey: toastKey });
			void send();
		}, SHARED_LEAVE_UNDO_MS);
		showGlobalToast(t("shell.leftSharedProject", { name }), undefined, {
			tone: "success",
			durationMs: SHARED_LEAVE_UNDO_MS,
			dedupeKey: toastKey,
			action: {
				label: t("share.undo"),
				run: () => {
					if (sent) return;
					clearTimeout(timer);
					putBack();
					void restore();
				},
			},
		});
	});
}
