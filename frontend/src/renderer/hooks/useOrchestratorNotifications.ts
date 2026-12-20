import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { cloudInboxUnavailable } from "../lib/cloud-notifications";
import { useCloudGate } from "./useCloudGate";
import { useNotificationPreferences } from "./useNotificationPreferences";
import { useOrchestratorMode } from "./useOrchestratorMode";
import { settingsQueryKey, useSettings, type Settings } from "./useSettings";

export type OrchestratorNotifications = { needsYou: boolean; routines: boolean };

/**
 * Which V2 orchestrator messages notify; undefined in V1 and on a daemon that
 * predates the setting. The daemon keeps the choice for this computer's
 * orchestrators and Orchestrator Cloud for the Cloud ones, so a change is saved
 * to both; a control plane that predates the setting keeps none.
 */
export function useOrchestratorNotifications() {
	const queryClient = useQueryClient();
	const { settings } = useSettings();
	const v2 = useOrchestratorMode() === "v2";
	const { cloudEnabled } = useCloudGate();
	const cloud = useNotificationPreferences(v2 && cloudEnabled, true);
	const mutation = useMutation({
		mutationFn: async (body: Partial<OrchestratorNotifications>) => {
			// A Cloud answer still loading, or that failed, is asked for again: only an
			// answer says whether the Cloud keeps these switches. One that cannot be
			// read fails the save, so the two never differ without a word.
			const kept = cloud.preferences ?? (cloud.readable ? await cloud.refetch({ throwOnError: true }).then(({ data }) => data, (error: unknown) => {
				if (cloudInboxUnavailable(error)) return undefined;
				throw error;
			}) : undefined);
			if (kept?.orchestratorNeedsYou !== undefined) {
				// Both switches as shown, so one the Cloud had differently catches up.
				const { needsYou, routines } = { ...settings?.orchestratorNotifications, ...body };
				await cloud.save({
					...(needsYou !== undefined ? { orchestratorNeedsYou: needsYou } : {}),
					...(routines !== undefined ? { orchestratorRoutines: routines } : {}),
				});
			}
			const { data, error } = await apiClient.PATCH("/api/v1/settings/orchestrator-notifications", { body });
			if (error) throw error;
			return data;
		},
		onSuccess: (saved) => {
			// Shown from the answer, so a failed re-read cannot put the old value back.
			if (saved?.orchestratorNotifications) {
				queryClient.setQueryData<Settings>(settingsQueryKey, (current) => current && { ...current, orchestratorNotifications: saved.orchestratorNotifications });
			}
			void queryClient.invalidateQueries({ queryKey: settingsQueryKey });
		},
	});
	return {
		notifications: v2 ? settings?.orchestratorNotifications : undefined,
		update: (change: Partial<OrchestratorNotifications>) => mutation.mutate(change),
		saving: mutation.isPending,
		failed: mutation.isError,
	};
}
