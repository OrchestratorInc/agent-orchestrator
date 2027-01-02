import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { apiClient } from "../lib/api-client";
import { LOCAL_HOST } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";
import { type Settings, settingsQueryKey, settingsQueryOptions, useSettings } from "./useSettings";
import { useTestSuite } from "./useTestSuite";

/** The machine chosen in this app, as the daemon names it: empty is this one. */
function chosenHost({ defaultHost } = useUiStore.getState()) {
	return defaultHost === LOCAL_HOST ? "" : defaultHost;
}

/**
 * Keeps the local daemon's copy of the machine that new agents start on in step
 * with this app's, since `ao verify` runs its tests there. It writes as
 * useSyncNotificationsRevamp does, and for the same reasons: a mismatch at
 * startup, then this window's changes, never one of the daemon's. A choice that
 * could not be saved is not shown as made: tests would go to another machine.
 */
export function useSyncNewAgentsHost() {
	const { t } = useTranslation();
	const chosen = useUiStore(chosenHost);
	const saved = useSettings().settings?.newAgentsHost;
	const testSuite = useTestSuite();
	const queryClient = useQueryClient();
	const synced = useRef<string | undefined>(undefined);
	const { mutate } = useMutation({
		scope: { id: "new-agents-host" },
		mutationFn: async (hostId: string) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/new-agents-host", { body: { hostId } });
			if (error) throw error;
			return data;
		},
		onSuccess: (_, hostId) => {
			queryClient.setQueryData<Settings>(settingsQueryKey, (settings) => settings && { ...settings, newAgentsHost: hostId });
			return queryClient.invalidateQueries({ queryKey: settingsQueryKey });
		},
		onError: (_, hostId) => {
			const { setDefaultHost, showGlobalToast } = useUiStore.getState();
			const goBackTo = (saved: string) => {
				synced.current = saved;
				setDefaultHost(saved || LOCAL_HOST);
			};
			// A newer choice is written after this one, and decides.
			if (chosenHost() !== hostId) return;
			const saved = queryClient.getQueryData<Settings>(settingsQueryKey)?.newAgentsHost ?? "";
			goBackTo(saved);
			showGlobalToast(t("remote.newAgentsOnNotSaved"), undefined, "error");
			// Only the answer may have been lost.
			queryClient.fetchQuery({ ...settingsQueryOptions(), staleTime: 0 }).then(
				(settings) => {
					if (settings.newAgentsHost !== undefined && settings.newAgentsHost !== saved && chosenHost() === saved) goBackTo(settings.newAgentsHost);
				},
				() => undefined,
			);
		},
	});

	useEffect(() => {
		// Still loading, or a daemon that predates the setting. Without Test suite nothing uses it.
		if (!testSuite || saved === undefined || synced.current === chosen) return;
		const startup = synced.current === undefined;
		synced.current = chosen;
		if (!startup || saved !== chosen) mutate(chosen);
	}, [chosen, saved, mutate, testSuite]);
}
