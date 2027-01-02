import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { CloudCpSession } from "../lib/cloud-cp";
import { createRendererCloudCpClient } from "../lib/cloud-cp/renderer-client";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { useUiStore } from "../stores/ui-store";
import { cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey } from "./useWorkspaceQuery";
import { settingsQueryKey, type Settings } from "./useSettings";

/** How long the session menu's Keep awake keeps a Cloud session from its idle pause. */
export const KEEP_AWAKE_MINUTES = 240;

/** Whether a Cloud session is kept from its idle pause right now. */
export function keptAwake(session: WorkspaceSession, now = Date.now()): boolean {
	const until = session.cloud?.keepAwakeUntil;
	return until !== undefined && Date.parse(until) > now;
}

/**
 * Keeps a Cloud session's sandbox from its idle pause for minutes, or with
 * null lets it pause when idle again. The row reads the new time once the
 * control plane answers.
 */
export function useKeepSessionAwake() {
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	return useMutation({
		mutationKey: ["keep-session-awake"],
		mutationFn: async ({ session, minutes }: { session: WorkspaceSession; minutes: number | null }) => {
			const baseUrl = queryClient.getQueryData<Settings>(settingsQueryKey)?.cloudControlPlaneUrl ?? "";
			if (!session.cloud || baseUrl === "") throw new AoError("CLOUD_CONTROL_PLANE_NOT_CONFIGURED", "The cloud control plane is not configured.");
			const response = await createRendererCloudCpClient(baseUrl).setSessionKeepAwake(session.cloud.orgId, session.id, minutes, { extendOnly: minutes !== null });
			if (minutes !== null && !response.keepAwakeUntil) throw new AoError("KEEP_AWAKE_NO_DEADLINE", "AO Cloud did not say until when the session is kept awake.");
			return response;
		},
		// The menu reads the session from its own list, from its direct lookup
		// (one beyond the listed ones) or from the shared projects.
		onSuccess: ({ sessionId, keepAwakeUntil }) => {
			queryClient.setQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey }, (current) =>
				current?.map((candidate) => candidate.id === sessionId ? { ...candidate, keepAwakeUntil } : candidate));
			queryClient.setQueriesData<CloudCpSession | undefined>({ queryKey: ["cloud-session"] }, (current) =>
				current?.id === sessionId ? { ...current, keepAwakeUntil } : current);
			queryClient.setQueriesData<WorkspaceSummary[]>({ queryKey: sharedCloudWorkspacesQueryKey }, (current) =>
				current?.map((workspace) => workspace.sessions.some((candidate) => candidate.id === sessionId) ? {
					...workspace,
					sessions: workspace.sessions.map((candidate) => candidate.id === sessionId && candidate.cloud
						? { ...candidate, cloud: { ...candidate.cloud, keepAwakeUntil } } : candidate),
				} : workspace));
			for (const queryKey of [cloudSessionsQueryKey, ["cloud-session"], sharedCloudWorkspacesQueryKey]) void queryClient.invalidateQueries({ queryKey });
		},
		onError: (error) => {
			// The change may have been made with its answer lost: read the sessions again.
			for (const queryKey of [cloudSessionsQueryKey, ["cloud-session"], sharedCloudWorkspacesQueryKey]) void queryClient.invalidateQueries({ queryKey });
			showGlobalToast(error instanceof Error ? error.message : String(error), undefined, "error");
		},
	});
}
