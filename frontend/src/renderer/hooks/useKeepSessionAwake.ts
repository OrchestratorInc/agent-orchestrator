import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CloudCpSession } from "../lib/cloud-cp";
import { createRendererCloudCpClient } from "../lib/cloud-cp/renderer-client";
import type { WorkspaceSession } from "../types/workspace";
import { useUiStore } from "../stores/ui-store";
import { cloudSessionsQueryKey } from "./useWorkspaceQuery";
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
			if (!session.cloud || baseUrl === "") throw new Error("The cloud control plane is not configured.");
			return createRendererCloudCpClient(baseUrl).setSessionKeepAwake(session.cloud.orgId, session.id, minutes);
		},
		onSuccess: (response) => {
			queryClient.setQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey }, (current) =>
				current?.map((candidate) => candidate.id === response.sessionId ? { ...candidate, keepAwakeUntil: response.keepAwakeUntil } : candidate));
			void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
		},
		onError: (error) => {
			showGlobalToast(error instanceof Error ? error.message : String(error), undefined, "error");
		},
	});
}
