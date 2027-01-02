import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
import { sharedCloudWorkspacesQueryKey } from "../hooks/useWorkspaceQuery";
import { CloudCpError } from "../lib/cloud-cp";
import { sessionsLeftBy, useLeaveShareSupportStore, withoutLeftShare, type LeaveShareTarget } from "../lib/leave-share";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSummary } from "../types/workspace";
import { ConfirmDialog } from "./ConfirmDialog";

/** The Leave project / Leave session confirmation, mounted once in the shell. */
export function LeaveShareDialog() {
	const target = useUiStore((state) => state.leaveShareTarget);
	const close = useUiStore((state) => state.closeLeaveShare);
	if (!target) return null;
	const key = target.kind === "project" ? `project:${target.orgId}/${target.projectId}` : `session:${target.orgId}/${target.sessionId}`;
	return <LeaveShareDialogBody key={key} target={target} onClose={close} />;
}

function LeaveShareDialogBody({ target, onClose }: { target: LeaveShareTarget; onClose: () => void }) {
	const { t } = useTranslation();
	const cloud = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const route = useParams({ strict: false }) as { hostId?: string; projectId?: string; sessionId?: string };
	const leave = useMutation({
		mutationFn: ({ client }: typeof cloud) => target.kind === "project"
			? client.leaveSharedProject(target.orgId, target.projectId)
			: client.leaveSharedSession(target.orgId, target.sessionId),
		onSuccess: (_, owner) => finish(owner),
		onError: (error, owner) => {
			// A control plane from before leaving shares has no such route and
			// answers its router's bare 404, with no error code: the action hides
			// from now on, and nothing was left.
			if (leaveUnavailable(error)) {
				useLeaveShareSupportStore.getState().markUnsupported();
				onClose();
				useUiStore.getState().showGlobalToast(t("share.leaveUnsupported"), undefined, "error");
				return;
			}
			// A coded 404 is about what was left: the owner revoked it, or
			// archived or deleted it, before the list refreshed. It is gone
			// either way, so it leaves the lists as a leave would.
			if (error instanceof CloudCpError && error.status === 404) void finish(owner);
		},
	});
	// What a leave does once the item is no longer shared with the person.
	async function finish({ baseUrl, userId }: typeof cloud) {
		const queryKey = [...sharedCloudWorkspacesQueryKey, baseUrl, userId];
		const sameAccount = cloud.userId === userId && cloud.baseUrl === baseUrl;
		const { showGlobalToast } = useUiStore.getState();
		onClose();
		// Navigate off the left item before the lists drop it; replace so Back can't return.
		const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(queryKey) ?? [];
		const left = sessionsLeftBy(workspaces, target);
		const projectGone = !withoutLeftShare(workspaces, target)
			.some((workspace) => workspace.id === target.projectId && workspace.cloudOrgId === target.orgId);
		const onProject = route.projectId === target.projectId;
		// A left project's pages go too, even if a refresh already dropped its sessions from the lists.
		const viewing = sameAccount && !route.hostId && (
			(route.sessionId !== undefined && left.has(route.sessionId)) ||
			(onProject && (target.kind === "project" || (route.sessionId === undefined && projectGone)))
		);
		if (viewing) {
			try {
				await navigate(projectGone
					? { to: "/", replace: true }
					: { to: "/projects/$projectId", params: { projectId: target.projectId }, replace: true });
			} catch {
				// The lists still drop it; the route falls back on its own.
			}
		}
		queryClient.setQueryData<WorkspaceSummary[]>(queryKey, (current) =>
			current && withoutLeftShare(current, target));
		void queryClient.invalidateQueries({ queryKey, exact: true });
		if (sameAccount) showGlobalToast(t("share.left", { name: target.name }), undefined, "success");
	}
	const error = leave.error && !(leave.error instanceof CloudCpError && leave.error.status === 404)
		? (leave.error instanceof CloudCpError && leave.error.message) || t("share.leaveFailed")
		: null;
	return (
		<ConfirmDialog
			open
			destructive
			title={t("share.leaveTitle", { name: target.name })}
			description={<p>{t(target.kind === "project" ? "share.leaveProjectBody" : "share.leaveBody", { name: target.name })}</p>}
			confirmLabel={t("share.leaveConfirm")}
			busy={leave.isPending}
			busyLabel={t("share.leaving")}
			error={error}
			onConfirm={() => leave.mutate(cloud)}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		/>
	);
}

/**
 * A control plane without the leave routes answers them with its router's
 * bare 404, which carries no error code. A 404 with a code ("not_found") is
 * about the project or session, not about leaving, and must not hide Leave
 * for every other share in the app run (as teamsUnavailable decides).
 */
function leaveUnavailable(error: unknown): boolean {
	return error instanceof CloudCpError && error.status === 404 && !error.code;
}
