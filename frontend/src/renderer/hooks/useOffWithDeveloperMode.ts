import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { apiClient } from "../lib/api-client";
import { settingsQueryKey } from "./useSettings";

const OFF_RETRY_MS = 5000;

/**
 * For a Developer mode preview whose switch the daemon keeps: while Developer mode is off, the daemon's setting is turned
 * off too. That holds for an install already left in that state, and a save that fails is tried again until it holds.
 * Turning Developer mode on again leaves the preview off.
 */
export function useOffWithDeveloperMode(on: boolean, developerMode: boolean, path: "/api/v1/settings/more-artifacts" | "/api/v1/settings/test-suite"): void {
	const queryClient = useQueryClient();
	// Kept when Developer mode is turned on again before the setting was turned off.
	const [pending, setPending] = useState(false);
	useEffect(() => {
		if (!on) setPending(false);
		else if (!developerMode) setPending(true);
	}, [developerMode, on]);
	const leftOn = on && (pending || !developerMode);
	const [tries, setTries] = useState(0);
	useEffect(() => {
		if (!leftOn) return;
		let current = true;
		let retry: number | undefined;
		void apiClient.PATCH(path, { body: { enabled: false } })
			.then(({ error }) => {
				if (error) throw error;
				setPending(false);
				return queryClient.invalidateQueries({ queryKey: settingsQueryKey });
			})
			.catch(() => {
				if (current) retry = window.setTimeout(() => setTries((count) => count + 1), OFF_RETRY_MS);
			});
		return () => {
			current = false;
			window.clearTimeout(retry);
		};
	}, [leftOn, path, queryClient, tries]);
}
