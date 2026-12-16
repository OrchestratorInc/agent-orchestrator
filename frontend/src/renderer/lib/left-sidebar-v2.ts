import { useUiStore, type UiState } from "../stores/ui-store";

/**
 * Left sidebar v2 is a Developer mode preview, off by default: a brand row
 * with Search, an Orchestrators section, a Sessions section whose rows can be
 * two-line cards, and one bottom row (components/SidebarV2). Off, or with
 * Developer mode off, the app keeps the current left sidebar.
 */
export function leftSidebarV2Enabled(state: Pick<UiState, "developerMode" | "leftSidebarV2">): boolean {
	return state.developerMode && state.leftSidebarV2;
}

export function useLeftSidebarV2Enabled(): boolean {
	return useUiStore(leftSidebarV2Enabled);
}
