import type { ToastMarker } from "../components/ui/toast-art";
import type { QueryClient } from "@tanstack/react-query";
import { cachedRemoteWorkspaces, cloudSessionsQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import type { CloudCpSession } from "./cloud-cp";
import { toAgentProvider, type AgentProvider, type WorkspaceSummary } from "../types/workspace";
import { useUiStore } from "../stores/ui-store";
import { ringNotificationBell } from "./notification-bell-anchor";
import { notificationsRevampEnabled } from "./notifications-revamp";

/** What a toast needs from a bell notification, whichever inbox it came from. */
export type IncomingNotification = {
	id: string;
	type: string;
	title: string;
	body?: string;
	/** A remote host's name, shown before the title as in the bell. */
	hostLabel?: string;
	/** The agent of the session it is about, drawn on the tile. */
	provider?: AgentProvider;
};

/**
 * A notification popup has no timer: it stays until the person removes it
 * (×, a swipe, pressing it, or clearing or deleting it in the bell). Reading
 * it some other way leaves it up; the bell's badge and the popup are separate.
 */
const NOTIFICATION_TOAST_MS = 0;

/** The toast key of a notification, by the id its inbox gives it (remote and Cloud ids carry their prefix). */
export function notificationToastKey(id: string): string {
	return `notification:${id}`;
}

export function isNotificationToastKey(key: string | undefined): key is string {
	return key?.startsWith("notification:") === true;
}

/**
 * Takes notification popups out of the deck because the person removed the
 * notifications themselves (Clear all, or deleting one): only the given keys,
 * or every notification popup when `keys` is left out. The popups' `onDismiss`
 * does not run; the notifications are already gone.
 */
export function dismissNotificationToasts(keys?: Iterable<string>) {
	const wanted = keys ? new Set(keys) : undefined;
	const { globalToasts, dismissGlobalToast } = useUiStore.getState();
	for (const toast of globalToasts) {
		if (!isNotificationToastKey(toast.dedupeKey)) continue;
		if (wanted && !wanted.has(toast.dedupeKey)) continue;
		dismissGlobalToast(toast.nonce);
	}
}

/**
 * Shows a notification from the bell as a toast the moment it arrives: the
 * daemon's title and body, the session's agent with the sidebar's mark for
 * what happened; pressing the card opens it (without `open` the card only
 * announces). The bell keeps it; the toast only announces it. It stays up
 * until the person removes it: closing the card with × or a swipe runs `read`,
 * the person saw it and let it go.
 */
export function showNotificationToast(
	notification: IncomingNotification,
	open: (() => void) | undefined,
	read?: () => void,
	durationMs = NOTIFICATION_TOAST_MS,
) {
	if (!notificationsRevampEnabled(useUiStore.getState())) return;
	const title = notification.hostLabel ? `${notification.hostLabel}: ${notification.title}` : notification.title;
	const dedupeKey = notificationToastKey(notification.id);
	// A new popup rings the bell it comes out of; updating one already up does not.
	const isNew = !useUiStore.getState().globalToasts.some((toast) => toast.dedupeKey === dedupeKey);
	useUiStore.getState().showGlobalToast(title, notification.body || undefined, {
		dedupeKey,
		durationMs,
		tone: notificationTone(notification.type),
		art: { kind: "tile", marker: notificationMarker(notification.type), provider: notification.provider },
		onOpen: open,
		onDismiss: read,
	});
	if (isNew) ringNotificationBell();
}

function notificationTone(type: string): "info" | "success" | "error" {
	switch (type) {
		case "agent_failed":
		case "pr_closed_unmerged":
			return "error";
		case "ready_to_merge":
		case "review_completed":
		case "agent_completed":
		case "turn_finished":
		case "pr_merged":
			return "success";
		default:
			return "info";
	}
}

/** The sidebar's mark for each kind of event, so the toast and the session's row agree. */
export function notificationMarker(type: string): ToastMarker {
	switch (type) {
		case "needs_input":
			return "input";
		case "review_feedback":
		case "review_changes_requested":
		case "agent_failed":
			return "attention";
		case "ready_to_merge":
		case "pr_opened":
			return "ready";
		case "pr_merged":
			return "merged";
		case "pr_closed_unmerged":
			return "closed";
		case "review_completed":
		case "agent_completed":
		case "turn_finished":
			return "done";
		default:
			return "info";
	}
}

/** The agent running a local session, from the workspace list already loaded. */
export function sessionProvider(queryClient: QueryClient, sessionId: string | undefined, place: { hostId?: string; cloud?: boolean } = {}): AgentProvider | undefined {
	if (!sessionId) return undefined;
	if (place.cloud) {
		for (const [, sessions] of queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey })) {
			const session = Array.isArray(sessions) ? sessions.find((candidate) => candidate.id === sessionId) : undefined;
			if (session) return toAgentProvider(session.harness);
		}
		return undefined;
	}
	const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(place.hostId))
		?? (place.hostId ? cachedRemoteWorkspaces(queryClient, place.hostId) : undefined);
	for (const workspace of workspaces ?? []) {
		const session = workspace.sessions.find((candidate) => candidate.id === sessionId);
		if (session) return session.provider;
	}
	return undefined;
}
