import { create } from "zustand";
import type { ArtifactLinkTarget } from "../lib/session-links";
import type { ArtifactLocation, ArtifactOwner, ArtifactRow, ArtifactSharing, ArtifactType, SharedArtifactLink } from "../lib/artifacts";

export type ArtifactViewMode = "gallery" | "list";

/** The order of the Artifacts list; pinned artifacts stay on top in either. */
export type ArtifactSort = "updated" | "name";

type ArtifactViewPreferences = {
	view: ArtifactViewMode;
	sort: ArtifactSort;
	collapsedSections: string[];
	pinnedArtifactIds: string[];
};

/** The page's search, location and filters. An empty list or undefined shows every artifact. */
export type ArtifactPageFilters = {
	query: string;
	projectIds: readonly string[];
	location: ArtifactLocation | undefined;
	types: readonly ArtifactType[];
	sharings: readonly ArtifactSharing[];
	owner: ArtifactOwner | undefined;
	pinnedOnly: boolean;
};

export const NO_ARTIFACT_FILTERS: ArtifactPageFilters = {
	query: "", projectIds: [], location: undefined, types: [], sharings: [], owner: undefined, pinnedOnly: false,
};

const STORAGE_KEY = "ao.artifacts.view";

function readPreferences(): ArtifactViewPreferences {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
		if (saved && typeof saved === "object") {
			return {
				view: "view" in saved && saved.view === "list" ? "list" : "gallery",
				sort: "sort" in saved && saved.sort === "name" ? "name" : "updated",
				collapsedSections: "collapsedSections" in saved && Array.isArray(saved.collapsedSections)
					? saved.collapsedSections.filter((id): id is string => typeof id === "string") : [],
				pinnedArtifactIds: "pinnedArtifactIds" in saved && Array.isArray(saved.pinnedArtifactIds)
					? saved.pinnedArtifactIds.filter((id): id is string => typeof id === "string") : [],
			};
		}
	} catch {}
	return { view: "gallery", sort: "updated", collapsedSections: [], pinnedArtifactIds: [] };
}

function savePreferences(preferences: ArtifactViewPreferences): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences));
	} catch {}
}

type ArtifactsViewState = ArtifactViewPreferences & {
	/** Kept while the app runs, so leaving the page and coming back shows the same list. Never saved. */
	filters: ArtifactPageFilters;
	setFilters: (change: Partial<ArtifactPageFilters>) => void;
	/**
	 * A shared link opened from outside the app (ao-app://shared-artifact),
	 * which the Artifacts page opens in its preview once, then clears. Never
	 * saved.
	 */
	openSharedArtifact: SharedArtifactLink | null;
	requestOpenSharedArtifact: (artifact: SharedArtifactLink | null) => void;
	/**
	 * An artifact picked elsewhere (the command palette), which the Artifacts
	 * page opens in its preview once, then clears. Never saved.
	 */
	openArtifact: { row: ArtifactRow; projectName: string } | null;
	requestOpenArtifact: (request: { row: ArtifactRow; projectName: string } | null) => void;
	/** A Cloud session's file opened from a link, shown over the current page (LinkedArtifactPreview). Never saved. */
	linkedArtifact: ArtifactLinkTarget | null;
	openLinkedArtifact: (target: ArtifactLinkTarget | null) => void;
	setView: (view: ArtifactViewMode) => void;
	setSort: (sort: ArtifactSort) => void;
	toggleSection: (sectionId: string) => void;
	togglePinnedArtifact: (artifactId: string) => void;
	unpinArtifact: (artifactId: string) => void;
	setPinnedArtifacts: (artifactIds: readonly string[]) => void;
};

/** The saved preferences of `state` with `change` applied, written to storage. */
function changed(state: ArtifactViewPreferences, change: Partial<ArtifactViewPreferences>): ArtifactViewPreferences {
	const preferences = {
		view: state.view,
		sort: state.sort,
		collapsedSections: state.collapsedSections,
		pinnedArtifactIds: state.pinnedArtifactIds,
		...change,
	};
	savePreferences(preferences);
	return preferences;
}

export const useArtifactsViewStore = create<ArtifactsViewState>((set) => ({
	...readPreferences(),
	filters: NO_ARTIFACT_FILTERS,
	setFilters: (change) => set((state) => ({ filters: { ...state.filters, ...change } })),
	openSharedArtifact: null,
	requestOpenSharedArtifact: (artifact) => set({ openSharedArtifact: artifact }),
	openArtifact: null,
	requestOpenArtifact: (request) => set({ openArtifact: request }),
	linkedArtifact: null,
	openLinkedArtifact: (target) => set({ linkedArtifact: target }),
	setView: (view) => set((state) => changed(state, { view })),
	setSort: (sort) => set((state) => changed(state, { sort })),
	toggleSection: (sectionId) => set((state) => changed(state, {
		collapsedSections: state.collapsedSections.includes(sectionId)
			? state.collapsedSections.filter((id) => id !== sectionId)
			: [...state.collapsedSections, sectionId],
	})),
	togglePinnedArtifact: (artifactId) => set((state) => changed(state, {
		pinnedArtifactIds: state.pinnedArtifactIds.includes(artifactId)
			? state.pinnedArtifactIds.filter((id) => id !== artifactId)
			: [artifactId, ...state.pinnedArtifactIds],
	})),
	unpinArtifact: (artifactId) => set((state) => changed(state, {
		pinnedArtifactIds: state.pinnedArtifactIds.filter((id) => id !== artifactId),
	})),
	setPinnedArtifacts: (artifactIds) => set((state) => changed(state, { pinnedArtifactIds: [...artifactIds] })),
}));
