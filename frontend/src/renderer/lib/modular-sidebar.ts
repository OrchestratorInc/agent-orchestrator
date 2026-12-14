import { useUiStore, type UiState } from "../stores/ui-store";

/**
 * Modular sidebar is a Developer mode preview: the compact Quick Details panel
 * (with the chat scroll scrubber moved to the left edge) and closable modular
 * right-sidebar tabs with a `+` new-tab launcher. On by default in Developer
 * mode (a missing preference counts as on). Switched off, the session keeps the
 * classic static right-sidebar tabs and right-edge chat scroll scrubber.
 */
export function modularSidebarEnabled(state: Pick<UiState, "developerMode" | "modularSidebar">): boolean {
	return state.developerMode && state.modularSidebar;
}

export function useModularSidebarEnabled(): boolean {
	return useUiStore(modularSidebarEnabled);
}

/**
 * The modular sidebar gives the session's changes a tab of their own, beside
 * Files: "changes" is the review, "files" the tree. The classic sidebar keeps
 * both in its one Files tab, behind a toggle.
 */
export type FilesPanelMode = "changes" | "files";

/** The tab that reviews the session's changes: Changes in the modular sidebar, Files in the classic one. */
export function changesInspectorView(modular: boolean): "changes" | "files" {
	return modular ? "changes" : "files";
}
