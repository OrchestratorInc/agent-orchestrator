import { artifactTitle } from "../lib/artifacts";
import { useUiStore } from "../stores/ui-store";
import { useSettings } from "./useSettings";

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

