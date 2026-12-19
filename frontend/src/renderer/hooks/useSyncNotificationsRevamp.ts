import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { apiClient } from "../lib/api-client";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { settingsQueryKey, useSettings } from "./useSettings";

/**
 * Keeps the local daemon's copy of the Notifications revamp switch in step with
 * this app's, since the daemon records session replies only while it is on.
 * It writes once the daemon's value is known and again each time this window's
 * switch changes, never because the daemon's value changed: windows read the
 * switch at startup, so a window opened before a change must not undo it.
 */
export function useSyncNotificationsRevamp() {
	const revamp = useNotificationsRevampEnabled();
	const saved = useSettings().settings?.notificationsRevamp;
	const queryClient = useQueryClient();
	const synced = useRef<boolean | undefined>(undefined);
	const { mutate } = useMutation({
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/notifications-revamp", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
		// Write again at this window's next change, or the next launch.
		onError: () => {
			synced.current = undefined;
		},
	});

	useEffect(() => {
		// Still loading, or a daemon that predates the setting.
		if (saved === undefined || synced.current === revamp) return;
		synced.current = revamp;
		if (saved !== revamp) mutate(revamp);
	}, [revamp, saved, mutate]);
}
