import { useUiStore, type UiState } from "../stores/ui-store";

/**
 * The notifications revamp is a Developer mode preview, off by default: the
 * bell in the sidebar footer with simpler rows, in-app popups as notifications
 * arrive, and a notification read once its session is on screen. Off, or with
 * Developer mode off, notifications behave as before.
 */
export function notificationsRevampEnabled(state: Pick<UiState, "developerMode" | "notificationsRevamp">): boolean {
	return state.developerMode && state.notificationsRevamp;
}

export function useNotificationsRevampEnabled(): boolean {
	return useUiStore(notificationsRevampEnabled);
}
