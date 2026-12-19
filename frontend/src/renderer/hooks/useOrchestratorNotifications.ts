import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { useOrchestratorMode } from "./useOrchestratorMode";
import { settingsQueryKey, useSettings, type Settings } from "./useSettings";

export type OrchestratorNotifications = { needsYou: boolean; routines: boolean };

/** Which V2 orchestrator messages notify; undefined in V1 and on a daemon that predates the setting. */
export function useOrchestratorNotifications() {
	const queryClient = useQueryClient();
	const { settings } = useSettings();
	const v2 = useOrchestratorMode() === "v2";
	const mutation = useMutation({
		mutationFn: async (body: Partial<OrchestratorNotifications>) => {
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
