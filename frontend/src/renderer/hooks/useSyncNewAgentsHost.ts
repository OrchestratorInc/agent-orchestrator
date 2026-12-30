import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { apiClient } from "../lib/api-client";
import { LOCAL_HOST } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";
import { settingsQueryKey, useSettings } from "./useSettings";

/**
 * Keeps the local daemon's copy of the machine that new agents start on in step
 * with this app's, since `ao verify` runs its tests there. It writes as
 * useSyncNotificationsRevamp does, and for the same reasons: a mismatch at
 * startup, then this window's changes, never one of the daemon's.
 */
export function useSyncNewAgentsHost() {
	const defaultHost = useUiStore((state) => state.defaultHost);
	const chosen = defaultHost === LOCAL_HOST ? "" : defaultHost;
	const saved = useSettings().settings?.newAgentsHost;
	const queryClient = useQueryClient();
	const synced = useRef<string | undefined>(undefined);
	const { mutate } = useMutation({
		scope: { id: "new-agents-host" },
		mutationFn: async (hostId: string) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/new-agents-host", { body: { hostId } });
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
		onError: () => {
			synced.current = undefined;
		},
	});

	useEffect(() => {
		// Still loading, or a daemon that predates the setting.
		if (saved === undefined || synced.current === chosen) return;
		const startup = synced.current === undefined;
		synced.current = chosen;
		if (!startup || saved !== chosen) mutate(chosen);
	}, [chosen, saved, mutate]);
}
