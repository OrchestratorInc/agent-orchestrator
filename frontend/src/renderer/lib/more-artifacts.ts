import type { QueryClient } from "@tanstack/react-query";
import { settingsQueryKey, type Settings } from "../hooks/useSettings";
import { useUiStore } from "../stores/ui-store";

/** What useMoreArtifacts answers, outside a component, from the settings already read. */
export function moreArtifactsOn(queryClient: QueryClient): boolean {
	return useUiStore.getState().developerMode && queryClient.getQueryData<Settings>(settingsQueryKey)?.moreArtifacts === true;
}
