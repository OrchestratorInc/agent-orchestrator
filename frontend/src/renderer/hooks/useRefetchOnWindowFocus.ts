import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { subscribeWindowFocus, windowFocused } from "../lib/window-focus";

/**
 * While `enabled`, reads the query under `queryKey` again when the app's
 * window regains the OS focus (someone switched back to it), unless a read is
 * under way or its data is younger than `olderThanMs`. For a timer-only cloud
 * query, so a person who comes back to the app does not wait for the timer.
 */
export function useRefetchOnWindowFocus(queryKey: QueryKey, enabled: boolean, olderThanMs = 10_000): void {
	const queryClient = useQueryClient();
	const key = useRef(queryKey);
	key.current = queryKey;
	useEffect(() => {
		if (!enabled) return;
		let was = windowFocused();
		return subscribeWindowFocus(() => {
			const now = windowFocused();
			const gained = now && !was;
			was = now;
			if (!gained) return;
			const state = queryClient.getQueryState(key.current);
			if (!state || state.fetchStatus !== "idle" || Date.now() - state.dataUpdatedAt < olderThanMs) return;
			void queryClient.refetchQueries({ queryKey: key.current, exact: true });
		});
	}, [enabled, olderThanMs, queryClient]);
}
