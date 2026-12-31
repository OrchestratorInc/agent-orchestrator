import { createContext, useContext } from "react";

/** Unset where the viewer has no bar: the threads then draw a bar of their own. */
export type ArtifactBar = {
	start: HTMLElement | null;
	end: HTMLElement | null;
	setThreads: (shown: boolean) => void;
	/** Set while a deck is shown as slides: the bar then holds the slide tools in place of zoom. */
	setSlides?: (shown: boolean) => void;
};

export const ArtifactBarContext = createContext<ArtifactBar | null>(null);

export function useArtifactBar(): ArtifactBar | null {
	return useContext(ArtifactBarContext);
}
