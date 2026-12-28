import { useUiStore, type UiState } from "../stores/ui-store";

/**
 * The notifications revamp is a Developer mode preview, off by default: an
 * alert when an agent replies and the reworked in-app toast deck. Off, or with
 * Developer mode off, notifications behave as before.
 */
export function notificationsRevampEnabled(state: Pick<UiState, "developerMode" | "notificationsRevamp">): boolean {
	return state.developerMode && state.notificationsRevamp;
}

export function useNotificationsRevampEnabled(): boolean {
	return useUiStore(notificationsRevampEnabled);
}
