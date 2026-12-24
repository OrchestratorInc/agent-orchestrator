import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { apiClient } from "../lib/api-client";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { settingsQueryKey, useSettings } from "./useSettings";

/**
 * Keeps the local daemon's copy of the Notifications revamp switch in step with
 * this app's, since the daemon records session replies only while it is on.
 * At startup it writes only to fix a mismatch. After that it writes every
 * change of this window's switch, in order, whatever the last read said (a
 * read can predate a write still in flight). It never writes because the
 * daemon's value changed: windows read the switch at startup, so a window
 * opened before a change must not undo it.
 */
export function useSyncNotificationsRevamp() {
	const revamp = useNotificationsRevampEnabled();
	const saved = useSettings().settings?.notificationsRevamp;
	const queryClient = useQueryClient();
	const synced = useRef<boolean | undefined>(undefined);
	const { mutate } = useMutation({
		// One write at a time, so a quick on-then-off lands as off.
		scope: { id: "notifications-revamp" },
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
		const startup = synced.current === undefined;
		synced.current = revamp;
		if (!startup || saved !== revamp) mutate(revamp);
	}, [revamp, saved, mutate]);
}
