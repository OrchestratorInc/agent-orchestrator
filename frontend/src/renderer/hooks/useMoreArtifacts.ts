import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { apiClient } from "../lib/api-client";
import { artifactTitle } from "../lib/artifacts";
import { useUiStore } from "../stores/ui-store";
import { settingsQueryKey, settingsQueryOptions, useSettings } from "./useSettings";

const OFF_RETRY_MS = 5000;

/** Set where the app's own setting is not at hand, as in the window that draws cached previews. */
export const MoreArtifactsContext = createContext<boolean | undefined>(undefined);

/** The More Artifacts preview, a Developer mode switch. Not `needed`, it reads nothing and is off. */
export function useMoreArtifacts(needed = true): boolean {
	const given = useContext(MoreArtifactsContext);
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings(undefined, needed && given === undefined);
	return needed && (given ?? (developerMode && settings?.moreArtifacts === true));
}

/** The same, as last read, outside React. */
export function readMoreArtifacts(queryClient: QueryClient): boolean {
	return useUiStore.getState().developerMode && queryClient.getQueryData<{ moreArtifacts?: boolean }>(settingsQueryOptions().queryKey)?.moreArtifacts === true;
}

const fileName = (name: string) => name;

// The daemon's More Artifacts setting as the app last read it, for names drawn without a settings query of their own.
let settingOn = false;
const listeners = new Set<() => void>();
function publishSetting(on: boolean) {
	if (on === settingOn) return;
	settingOn = on;
	listeners.forEach((listener) => listener());
}
function subscribeSetting(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
const readSetting = () => settingOn;

/** How an artifact is named on screen: in plain words while More Artifacts is on, by its file name otherwise, as before. */
export function useArtifactName(): (name: string) => string {
	const developerMode = useUiStore((state) => state.developerMode);
	const on = useSyncExternalStore(subscribeSetting, readSetting, readSetting);
	return developerMode && on ? artifactTitle : fileName;
}

/**
 * More Artifacts is a Developer mode preview: while Developer mode is off, the daemon's setting is turned off too, so new
 * agents and `ao artifact share` work as without it. That holds for an install already left in that state, and a save
 * that fails is tried again until it holds. Turning Developer mode on again leaves More Artifacts off. It also tells
 * useArtifactName what the setting is.
 */
export function useMoreArtifactsFollowsDeveloperMode(): void {
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings();
	const queryClient = useQueryClient();
	const leftOn = !developerMode && settings?.moreArtifacts === true;
	useEffect(() => publishSetting(settings?.moreArtifacts === true), [settings?.moreArtifacts]);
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
