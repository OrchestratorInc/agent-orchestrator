import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient, apiErrorMessage } from "../lib/api-client";
import { orchestratorModeSnapshot } from "../lib/orchestrator-mode-snapshot";
import { type Settings, settingsQueryKey, useSettings } from "./useSettings";

export type OrchestratorMode = "v1" | "v2";

/**
 * Which interface the app shows over the same projects: V1 (projects) or V2
 * (bots). It is this desktop's choice and covers every local and self-hosted
 * project; useOrchestratorModeHostSync carries it to each self-hosted machine. It fails closed to V1: settings still loading, or a daemon that
 * predates the setting, read as V1.
 */
export function useOrchestratorMode(enabled = true): OrchestratorMode {
	const { settings } = useSettings(undefined, enabled);
	return enabled && settings?.orchestratorMode === "v2" ? "v2" : "v1";
}

/** The mode the app shows: the settings once read, the mode last read before that. */
export function useShownOrchestratorMode(): OrchestratorMode {
	const { settings } = useSettings();
	return (settings ? settings.orchestratorMode : orchestratorModeSnapshot()) === "v2" ? "v2" : "v1";
}

/** V2 from the settings already loaded, without a fetch of its own. */
export function useOrchestratorV2Cached(): boolean {
	return useSettings(undefined, false).settings?.orchestratorMode === "v2";
}

/** V2 from the settings already loaded, for a callback that runs later than the render. */
export function isOrchestratorV2(queryClient: QueryClient): boolean {
	return queryClient.getQueryData<Settings>(settingsQueryKey)?.orchestratorMode === "v2";
}

/** Whether this daemon knows the setting at all, so the switch can show. */
export function useOrchestratorModeSupported(): boolean {
	const { settings } = useSettings();
	return settings?.orchestratorMode === "v1" || settings?.orchestratorMode === "v2";
}

/** Switches the mode. The daemon owns it, so every window agrees; self-hosted machines follow it. */
export function useUpdateOrchestratorMode() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (mode: OrchestratorMode) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/orchestrator-mode", { body: { mode } });
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});
	return {
		update: (mode: OrchestratorMode) => mutation.mutate(mode),
		/** Saves the mode; true once the app shows it, false if the save failed. */
		save: (mode: OrchestratorMode) => mutation.mutateAsync(mode).then(() => true, () => false),
		saving: mutation.isPending,
		/** Forgets a failed save. */
		reset: mutation.reset,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}
