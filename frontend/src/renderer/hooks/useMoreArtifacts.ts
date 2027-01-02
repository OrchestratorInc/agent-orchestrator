import { useEffect, useSyncExternalStore } from "react";
import { artifactTitle } from "../lib/artifacts";
import { useUiStore } from "../stores/ui-store";
import { useOffWithDeveloperMode } from "./useOffWithDeveloperMode";
import { useSettings } from "./useSettings";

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
 * Turns More Artifacts off with Developer mode, so new agents and `ao artifact share` work as without it, and tells
 * what reads the shared value what the setting is.
 */
export function useMoreArtifactsFollowsDeveloperMode(): void {
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings();
	const on = settings?.moreArtifacts === true;
	useOffWithDeveloperMode(on, developerMode, "/api/v1/settings/more-artifacts");
	useEffect(() => publishSetting(on), [on]);
}
