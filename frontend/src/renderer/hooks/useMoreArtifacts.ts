import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { apiClient } from "../lib/api-client";
import { artifactTitle } from "../lib/artifacts";
import { useUiStore } from "../stores/ui-store";
import { settingsQueryKey, useSettings } from "./useSettings";

const OFF_RETRY_MS = 5000;

/** The More Artifacts preview, a Developer mode switch. */
export function useMoreArtifacts(): boolean {
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings();
	return developerMode && settings?.moreArtifacts === true;
}

const fileName = (name: string) => name;

/** How an artifact is named on screen: in plain words while More Artifacts is on, by its file name otherwise, as before. */
export function useArtifactName(): (name: string) => string {
	return useMoreArtifacts() ? artifactTitle : fileName;
}

/**
 * More Artifacts is a Developer mode preview: while Developer mode is off, the daemon's setting is turned off too, so new
 * agents and `ao artifact share` work as without it. That holds for an install already left in that state, and a save
 * that fails is tried again until it holds. Turning Developer mode on again leaves More Artifacts off.
 */
export function useMoreArtifactsFollowsDeveloperMode(): void {
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings();
	const queryClient = useQueryClient();
	const leftOn = !developerMode && settings?.moreArtifacts === true;
	const [tries, setTries] = useState(0);
	useEffect(() => {
		if (!leftOn) return;
		let current = true;
		let retry: number | undefined;
		void apiClient.PATCH("/api/v1/settings/more-artifacts", { body: { enabled: false } })
			.then(({ error }) => {
				if (error) throw error;
				return queryClient.invalidateQueries({ queryKey: settingsQueryKey });
			})
			.catch(() => {
				if (current) retry = window.setTimeout(() => setTries((count) => count + 1), OFF_RETRY_MS);
			});
		return () => {
			current = false;
			window.clearTimeout(retry);
		};
	}, [leftOn, queryClient, tries]);
}
