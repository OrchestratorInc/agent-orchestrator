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
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const route = useParams({ strict: false }) as { hostId?: string; projectId?: string; sessionId?: string };
	const sharedLists = () => queryClient.getQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey });
	// A project left keeps the sessions shared on their own, so the dialog says so.
	const keepsSessions = target.kind === "project" && sharedLists().some(([, workspaces]) => workspaces?.some((workspace) =>
		workspace.id === target.projectId && workspace.cloudOrgId === target.orgId && Object.keys(workspace.shared?.sessions ?? {}).length > 0));
	const leave = useMutation({
		mutationFn: () => target.kind === "project"
			? client.leaveSharedProject(target.orgId, target.projectId)
			: client.leaveSharedSession(target.orgId, target.sessionId),
		onSuccess: () => finish(),
		onError: (error) => {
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
			if (error instanceof CloudCpError && error.status === 404) void finish();
		},
	});
	// What a leave does once the item is no longer shared with the person.
	async function finish() {
		const { showGlobalToast } = useUiStore.getState();
		onClose();
		// Leave a page that shows what was left before it goes from the lists,
		// so nothing renders a project or session that is gone: a session left,
		// or a project that leaves the list altogether (its last shared session
		// left included). Replace, so Back does not return to it either.
		const lists = sharedLists();
		const left = new Set(lists.flatMap(([, workspaces]) => [...sessionsLeftBy(workspaces ?? [], target)]));
		const projectGone = !lists.some(([, workspaces]) => workspaces && withoutLeftShare(workspaces, target)
			.some((workspace) => workspace.id === target.projectId && workspace.cloudOrgId === target.orgId));
		const viewing = !route.hostId && (
			(route.sessionId !== undefined && left.has(route.sessionId)) ||
			(route.projectId === target.projectId && route.sessionId === undefined && (target.kind === "project" || projectGone))
		);
		if (viewing) {
			try {
				await navigate({ to: "/", replace: true });
			} catch {
				// The lists still drop it; the route falls back on its own.
			}
		}
		queryClient.setQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey }, (current) =>
			current && withoutLeftShare(current, target));
		void queryClient.invalidateQueries({ queryKey: sharedCloudWorkspacesQueryKey });
		showGlobalToast(t("share.left", { name: target.name }), undefined, "success");
	}
	const error = leave.error && !(leave.error instanceof CloudCpError && leave.error.status === 404)
		? (leave.error instanceof CloudCpError && leave.error.message) || t("share.leaveFailed")
		: null;
	return (
		<ConfirmDialog
			open
			destructive
			title={t("share.leaveTitle", { name: target.name })}
			description={
				<>
					<p>{t("share.leaveBody", { name: target.name })}</p>
					{keepsSessions ? <p className="mt-1">{t("share.leaveProjectKeepsSessions")}</p> : null}
				</>
			}
			confirmLabel={t("share.leaveConfirm")}
			busy={leave.isPending}
			busyLabel={t("share.leaving")}
			error={error}
			onConfirm={() => leave.mutate()}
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
