import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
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

// The daemon's More Artifacts setting as the app last read it, for what is drawn many times without a settings query of its own.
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

/** useMoreArtifacts from that shared value. */
export function useSharedMoreArtifacts(): boolean {
	const developerMode = useUiStore((state) => state.developerMode);
	const on = useSyncExternalStore(subscribeSetting, readSetting, readSetting);
	return developerMode && on;
}

/** How an artifact is named on screen: in plain words while More Artifacts is on, by its file name otherwise, as before. */
export function useArtifactName(): (name: string) => string {
	return useSharedMoreArtifacts() ? artifactTitle : fileName;
}

/**
 * More Artifacts is a Developer mode preview: while Developer mode is off, the daemon's setting is turned off too, so new
 * agents and `ao artifact share` work as without it. That holds for an install already left in that state, and a save
 * that fails is tried again until it holds. Turning Developer mode on again leaves More Artifacts off. It also tells
 * what reads the shared value what the setting is.
 */
export function useMoreArtifactsFollowsDeveloperMode(): void {
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings();
	const queryClient = useQueryClient();
	const on = settings?.moreArtifacts === true;
	// Kept when Developer mode is turned on again before the setting was turned off.
	const [pending, setPending] = useState(false);
	useEffect(() => {
		if (!on) setPending(false);
		else if (!developerMode) setPending(true);
	}, [developerMode, on]);
	const leftOn = on && (pending || !developerMode);
	useEffect(() => publishSetting(on), [on]);
	const [tries, setTries] = useState(0);
	useEffect(() => {
		if (!leftOn) return;
		let current = true;
		let retry: number | undefined;
		void apiClient.PATCH("/api/v1/settings/more-artifacts", { body: { enabled: false } })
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
	}, [leftOn, queryClient, tries]);
}
