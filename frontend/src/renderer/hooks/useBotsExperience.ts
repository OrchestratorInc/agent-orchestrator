import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient, apiErrorMessage } from "../lib/api-client";
import { settingsQueryKey, useSettings } from "./useSettings";

/**
 * Whether the app shows bots (Settings, Advanced, "Bots Experience"). Every bot
 * surface checks this and renders nothing while it is off. It fails closed: a
 * daemon that predates the setting, or settings still loading, read as off.
 * The daemon gates nothing on it, so bots keep working (and keep their data)
 * through the API and CLI either way. With `enabled` false it reads nothing
 * and is off (a surface that is not this machine's, such as a remote board).
 */
export function useBotsExperience(enabled = true): boolean {
	const { settings } = useSettings(undefined, enabled);
	return enabled && settings?.botsExperience === true;
}

/** Switches the Bots Experience. The daemon owns it, so every window agrees. */
export function useUpdateBotsExperience() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/bots-experience", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		// The daemon is the source of truth: refetch instead of assuming the write.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}
