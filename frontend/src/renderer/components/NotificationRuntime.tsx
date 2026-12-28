import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useMarkAllNotificationsReadMutation, useNotificationsQuery } from "../hooks/useNotificationsQuery";
import { useRemoteComputerUseAlerts } from "../hooks/useRemoteComputerUseAlerts";
import { useDesktopAttentionReporter } from "../hooks/useDesktopAttentionReporter";
import { aoBridge } from "../lib/bridge";
import { LOCAL_HOST, parseRefKey, refKey, sessionUiKey, type HostId } from "../lib/hosts";
import { createNotificationsTransport, fetchNotificationsPage, getCachedNotifications, getCachedUnreadCount, type NotificationDTO, type NotificationsCache, type NotificationsPage, recentNotificationsQueryKey, unreadNotificationsQueryKey } from "../lib/notifications";
import { useUiStore } from "../stores/ui-store";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import { allowsEveryNotification, isShownInSession, isNotificationAllowed, remoteNotificationSource, type NotificationPreferences, type NotificationSource, withRevampKinds } from "../lib/notification-preferences";
import { sessionNavigateTarget, useNavigateToSession } from "../lib/navigate-to-session";
import { captureRendererEvent } from "../lib/telemetry";
import { recordManualWorkerOpen } from "../lib/session-management-telemetry";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { useCloudNotifications } from "../hooks/useCloudNotifications";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { connectRemoteNotificationStreams, fetchRemoteNotificationsPage, markRemoteNotificationsRead, remoteNotificationsQueryKey, useRemoteNotificationHosts } from "../hooks/useRemoteNotifications";
import type { CloudCpNotification } from "../lib/cloud-cp/types";
import { ASIDE_REPLY, MENTIONED, ORCHESTRATOR_MESSAGE } from "../lib/cloud-notifications";
import { CloudMentionRuntime } from "./CloudMentionRuntime";

const REMOTE_NOTIFICATION_PREFIX = "remote-notification:";
const CLOUD_NOTIFICATION_PREFIX = "cloud-notification:";
const EMPTY_CLOUD_NOTIFICATIONS: CloudCpNotification[] = [];
const notificationKey = (hostId: HostId, id: string) => refKey({ host: hostId, id });

const MAX_READ_ALL_PAGES = 20;

let readAllHandler: (() => void) | undefined;

/** Every unread row the settings let through, walking past pages of muted ones. */
async function eligibleUnreadIds(fetchPage: (cursor: string) => Promise<NotificationsPage>, allowed: (type: string) => boolean): Promise<string[]> {
	const ids: string[] = [];
	let cursor = "";
	for (let page = 0; page < MAX_READ_ALL_PAGES; page++) {
		const { notifications, nextCursor } = await fetchPage(cursor);
		for (const row of notifications) if (row.status === "unread" && allowed(row.type)) ids.push(row.id);
		if (!nextCursor) break;
		cursor = nextCursor;
	}
	return ids;
}

/** Marks every unread notification the person's settings let through as read, on every machine and Cloud. */
export function readAllNotifications(): void {
	readAllHandler?.();
}

/**
 * This device's notification settings (Settings > Notifications), not the Cloud
 * mention switches, with the revamp's own kinds muted while it is off.
 */
function useDeliveryPreferences(): NotificationPreferences {
	const own = useOwnPreferences();
	const revamp = useNotificationsRevampEnabled();
	return useMemo(() => withRevampKinds(own, revamp), [own, revamp]);
}

/**
 * The person's own settings, for the badge's count. The revamp's kinds are not
 * muted here: the daemon keeps none of them while the revamp is off, and
 * muting them would leave the count's fast path, which also counts a host
 * whose inbox failed to load, so the badge would differ from main.
 */
function useOwnPreferences(): NotificationPreferences {
	const enabled = useNotificationPreferencesStore((state) => state.enabled);
	const filters = useNotificationPreferencesStore((state) => state.filters);
	return useMemo(() => ({ enabled, filters }), [enabled, filters]);
}

/**
 * The badge's count: what the servers report unread, less the unread rows the
 * person's preferences ignore. Only the first unread page is loaded, and
 * nothing loads the rest into it, so with more than a page of unread ignored
 * rows on one machine the count stays high by the ignored rows past that page.
 */
function badgeUnreadCount(
	preferences: NotificationPreferences,
	local: NotificationsCache | undefined,
	remote: { hosts: readonly { hostId: HostId; data?: NotificationsPage }[]; totalUnreadCount: number },
	cloud: { unreadCount: number; items: readonly CloudCpNotification[] } | undefined,
): number {
	if (!preferences.enabled) return 0;
	if (allowsEveryNotification(preferences)) {
		return getCachedUnreadCount(local) + remote.totalUnreadCount + (cloud?.unreadCount ?? 0);
	}
	const count = (unread: number, items: readonly { status: string; type: string }[], source: NotificationSource) => {
		if (preferences.filters.mutedSources.includes(source)) return 0;
		const ignored = items.filter((item) => item.status === "unread" && !isNotificationAllowed(preferences, item.type, source)).length;
		return Math.max(0, unread - ignored);
	};
	let total = count(getCachedUnreadCount(local), getCachedNotifications(local), "local");
	for (const host of remote.hosts) {
		if (host.data) total += count(host.data.unreadCount, host.data.notifications, remoteNotificationSource(host.hostId));
	}
	if (cloud) total += count(cloud.unreadCount, cloud.items, "cloud");
	return total;
}

function notificationTimestamp(value: string): bigint | undefined {
	const millis = Date.parse(value);
	// BigInt(NaN) throws; an unparsable remote timestamp must not break the runtime.
	if (Number.isNaN(millis)) return undefined;
	// The daemon cursor retains nanoseconds; Date.parse alone truncates them.
	const fraction = (value.match(/\.(\d+)/)?.[1] ?? "").padEnd(9, "0");
	return BigInt(millis) * 1_000_000n + BigInt(fraction.slice(3, 9));
}

type NotificationPageBoundary = { createdAt: bigint; id: string };

function oldestNotificationBoundary(notifications: NotificationDTO[]): NotificationPageBoundary | undefined {
	let oldest: NotificationPageBoundary | undefined;
	for (const item of notifications) {
		const createdAt = notificationTimestamp(item.createdAt);
		if (createdAt === undefined) return undefined;
		if (!oldest || createdAt < oldest.createdAt || (createdAt === oldest.createdAt && item.id < oldest.id)) {
			oldest = { createdAt, id: item.id };
		}
	}
	return oldest;
}

type NotificationOpenChannel = "in_app" | "desktop_os";

/**
 * ao.notifications.opened facts: the sanitizer hashes the ID. Only this
 * machine's notifications carry the join keys; a remote host's ID can never
 * match a sent event from this install, so it keeps the target alone.
 */
function notificationOpenedProperties(notification: NotificationDTO, target: "session" | "pr", channel: NotificationOpenChannel, local = true) {
	if (!local) return { target };
	const sentAt = Date.parse(notification.createdAt);
	return {
		target,
		type: notification.type,
		channel,
		notification_id: notification.id,
		...(Number.isNaN(sentAt) ? {} : { ms_since_sent: Math.max(0, Date.now() - sentAt) }),
	};
}

function useNotificationTargetNavigation() {
	const navigate = useNavigate();
	const openSession = useCallback(
		(
			notification: NotificationDTO,
			hostId: HostId = LOCAL_HOST,
			channel: NotificationOpenChannel = "in_app",
			action: "open" | "restore" = "open",
		) => {
			const sessionId = notification.target.sessionId || notification.sessionId;
			if (!sessionId) return;
			recordManualWorkerOpen(sessionId);
			void captureRendererEvent("ao.notifications.opened", notificationOpenedProperties(notification, "session", channel, hostId === LOCAL_HOST));
			const target = sessionNavigateTarget(notification.projectId, sessionId, hostId);
			if (action === "open" && notification.type === "needs_input") {
				const inputNotification = { sessionId: sessionUiKey(sessionId, hostId), nonce: crypto.randomUUID() };
				void navigate({ ...target, state: { inputNotification } });
			} else {
				void navigate(target);
			}
		},
		[navigate],
	);

	const openPrimary = useCallback(
		(notification: NotificationDTO, hostId: HostId = LOCAL_HOST, channel: NotificationOpenChannel = "in_app") => {
			if (notification.target.kind === "pr" && notification.target.prUrl) {
				void captureRendererEvent("ao.notifications.opened", notificationOpenedProperties(notification, "pr", channel, hostId === LOCAL_HOST));
				window.open(notification.target.prUrl, "_blank", "noopener,noreferrer");
				return;
			}
			openSession(notification, hostId, channel);
		},
		[openSession],
	);

	return { openPrimary, openSession };
}


/** Whether a session's agent is in front of the person: its own surface shows and Settings does not cover it. */
function agentOnScreen(uiSessionId: string): boolean {
	const { settingsModal, visibleTerminalKindBySession } = useUiStore.getState();
	return settingsModal === null && visibleTerminalKindBySession[uiSessionId] === "worker";
}

export function NotificationRuntime() {
	const queryClient = useQueryClient();
	// Another computer's agent starting to use this one raises its own OS notification.
	useRemoteComputerUseAlerts();
	// While the person is using this desktop, its daemons hold back phone pushes.
	useDesktopAttentionReporter();
	const { openPrimary } = useNotificationTargetNavigation();
	const navigateToSession = useNavigateToSession();
	const unreadQuery = useNotificationsQuery("unread");
	const remoteUnread = useRemoteNotificationHosts("unread");
	// CloudNotificationRuntime keeps the Cloud list live; this only reads it,
	// so Cloud rows reach the badge and the OS as local ones do.
	const cloudAll = useCloudNotifications("all", { live: false });
	const cloudItems = cloudAll.items ?? EMPTY_CLOUD_NOTIFICATIONS;
	const cloudItemsRef = useRef(cloudItems);
	cloudItemsRef.current = cloudItems;
	const markLocalRead = useMarkAllNotificationsReadMutation().mutateAsync;
	const readersRef = useRef({ markLocalRead, markCloudRead: cloudAll.markRead, remoteHosts: remoteUnread.hosts });
	readersRef.current = { markLocalRead, markCloudRead: cloudAll.markRead, remoteHosts: remoteUnread.hosts };
	const { userId: cloudUserId } = useCloudCp();
	const { org: cloudOrg } = useCloudOrg();
	// Whose Cloud inbox is loaded; a new account or organization is a new inbox.
	const cloudScope = cloudAll.data ? `${cloudUserId}:${cloudOrg?.id ?? ""}` : undefined;
	const preferences = useDeliveryPreferences();
	const countPreferences = useOwnPreferences();
	const preferencesLoaded = useNotificationPreferencesStore((state) => state.loaded);
	// Read by the long-lived streams and effects below, which need the current
	// value. Nothing alerts until the saved preferences have loaded, so a muted
	// notification cannot slip through on startup.
	const preferencesRef = useRef({ preferences, loaded: preferencesLoaded });
	preferencesRef.current = { preferences, loaded: preferencesLoaded };
	const shouldAlert = useCallback((type: string, source: NotificationSource) => {
		const { preferences: current, loaded } = preferencesRef.current;
		return loaded && isNotificationAllowed(current, type, source);
	}, []);
	// The badge's count: nothing until the saved preferences load, so
	// a count they would hide never reaches the launcher badge.
	const unreadCount = preferencesLoaded ? badgeUnreadCount(
		countPreferences,
		unreadQuery.data,
		remoteUnread,
		{ unreadCount: cloudAll.unreadCount, items: cloudItems },
	) : 0;
	const params = useParams({ strict: false }) as { hostId?: string; sessionId?: string };
	const routeRef = useRef(params);
	routeRef.current = params;
	const seenRemoteIds = useRef(new Map<HostId, Set<string>>());
	const remoteUnreadPageBoundary = useRef(new Map<HostId, { createdAt: bigint; id: string }>());
	const shownRemoteNotifications = useRef(new Map<string, NotificationDTO>());
	const seenCloudIds = useRef<{ scope: string; ids: Set<string> } | undefined>(undefined);
	const shownCloudNotifications = useRef(new Map<string, CloudCpNotification>());

	// Being on the session route is not the same as watching the agent: its pane
	// renders one terminal at a time, so a shell or reviewer tab hides the agent
	// while the route is unchanged. Only report the session whose agent terminal
	// is the one on screen. Read the store imperatively — this feeds a getter for
	// the long-lived SSE connection, which needs the current value, not a render.
	const getVisibleAgentSessionId = useCallback(() => {
		const { hostId, sessionId } = routeRef.current;
		if (!sessionId || hostId) return undefined;
		return agentOnScreen(sessionId) ? sessionId : undefined;
	}, []);

	const shouldAlertLocal = useCallback(
		(notification: NotificationDTO) => shouldAlert(notification.type, "local"),
		[shouldAlert],
	);
	useEffect(
		() => createNotificationsTransport(queryClient, getVisibleAgentSessionId, shouldAlertLocal).connect(),
		[getVisibleAgentSessionId, queryClient, shouldAlertLocal],
	);
	useEffect(() => connectRemoteNotificationStreams(queryClient), [queryClient]);

	// Keep the OS launcher badge in sync in the persistent shell runtime;
	// topbar controls can remount as the visible page changes.
	useEffect(() => {
		void aoBridge.notifications.setBadge(unreadCount);
	}, [unreadCount]);

	useEffect(() => {
		for (const host of remoteUnread.hosts) {
			if (!host.data) continue;
			const currentIds = new Set(host.data.notifications.map((item) => item.id));
			const previousIds = seenRemoteIds.current.get(host.hostId);
			const previousBoundary = remoteUnreadPageBoundary.current.get(host.hostId);
			const boundary = host.data.nextCursor ? oldestNotificationBoundary(host.data.notifications) : undefined;
			if (boundary) {
				remoteUnreadPageBoundary.current.set(host.hostId, boundary);
			} else {
				remoteUnreadPageBoundary.current.delete(host.hostId);
			}
			if (!previousIds) {
				seenRemoteIds.current.set(host.hostId, currentIds);
				continue; // Reconnecting to a host must not replay its existing inbox.
			}
			for (const notification of host.data.notifications) {
				if (previousIds.has(notification.id)) continue;
				if (!shouldAlert(notification.type, remoteNotificationSource(host.hostId))) continue;
				// Only a paginated result can hide older history behind a read.
				// New rows inside the previous page can arrive out of timestamp order.
				const createdAt = notificationTimestamp(notification.createdAt);
				if (previousBoundary !== undefined && createdAt !== undefined && (createdAt < previousBoundary.createdAt ||
					(createdAt === previousBoundary.createdAt && notification.id <= previousBoundary.id))) continue;
				const id = `${REMOTE_NOTIFICATION_PREFIX}${notificationKey(host.hostId, notification.id)}`;
				shownRemoteNotifications.current.set(id, notification);
				if (shownRemoteNotifications.current.size > 256) {
					shownRemoteNotifications.current.delete(shownRemoteNotifications.current.keys().next().value!);
				}
				const { hostId, sessionId } = routeRef.current;
				const watched = isShownInSession(notification.type) && hostId === host.hostId &&
					sessionId === notification.sessionId && document.visibilityState === "visible" && document.hasFocus() &&
					agentOnScreen(sessionUiKey(sessionId, hostId));
				void aoBridge.notifications.show({
					id,
					title: `${host.label}: ${notification.title}`,
					body: notification.body || undefined,
					type: notification.type,
					watched,
				});
			}
			for (const id of currentIds) {
				previousIds.delete(id);
				previousIds.add(id);
				if (previousIds.size > 512) previousIds.delete(previousIds.values().next().value!);
			}
		}
	}, [remoteUnread.hosts, shouldAlert]);

	// A Cloud row that arrives while the list is loaded raises an OS
	// notification, as a local one does; the list as first loaded (or after
	// the account or organization changes it wholesale) is not replayed.
	useEffect(() => {
		if (cloudScope === undefined) return;
		if (seenCloudIds.current?.scope !== cloudScope) {
			seenCloudIds.current = { scope: cloudScope, ids: new Set(cloudItems.map((item) => item.id)) };
			return;
		}
		const previous = seenCloudIds.current.ids;
		for (const notification of cloudItems) {
			if (previous.has(notification.id)) continue;
			previous.add(notification.id);
			if (previous.size > 512) previous.delete(previous.values().next().value!);
			if (notification.status !== "unread" || notification.resolvedAt) continue;
			// CloudMentionRuntime alerts mentions and aside replies, as the person's
			// settings allow, and opens them at the message; one alert each.
			if (notification.type === MENTIONED || notification.type === ASIDE_REPLY || notification.type === ORCHESTRATOR_MESSAGE) continue;
			if (!shouldAlert(notification.type, "cloud")) continue;
			const id = `${CLOUD_NOTIFICATION_PREFIX}${notification.id}`;
			shownCloudNotifications.current.set(id, notification);
			if (shownCloudNotifications.current.size > 256) {
				shownCloudNotifications.current.delete(shownCloudNotifications.current.keys().next().value!);
			}
			const { hostId, sessionId } = routeRef.current;
			const watched = isShownInSession(notification.type) && !hostId && Boolean(sessionId) &&
				sessionId === notification.sessionId && document.visibilityState === "visible" && document.hasFocus() &&
				agentOnScreen(sessionUiKey(sessionId!));
			void aoBridge.notifications.show({
				id,
				title: notification.title,
				body: notification.body || undefined,
				type: notification.type,
				watched,
			});
		}
	}, [cloudItems, cloudScope, shouldAlert]);

	useEffect(() => {
		const readAll = () => {
			const { markLocalRead: readLocal, markCloudRead, remoteHosts } = readersRef.current;
			const allowedFrom = (source: NotificationSource) => (type: string) => shouldAlert(type, source);
			const reads: Promise<unknown>[] = [
				eligibleUnreadIds((cursor) => fetchNotificationsPage("unread", cursor), allowedFrom("local"))
					.then((ids) => (ids.length > 0 ? readLocal(ids) : undefined)),
				...remoteHosts.map((host) =>
					eligibleUnreadIds((cursor) => fetchRemoteNotificationsPage(host.hostId, "unread", cursor), allowedFrom(remoteNotificationSource(host.hostId)))
						.then((ids) => (ids.length > 0 ? markRemoteNotificationsRead(host.hostId, ids, queryClient) : undefined))),
			];
			const cloud = cloudItemsRef.current.filter((row) => row.status === "unread" && shouldAlert(row.type, "cloud")).map((row) => row.id);
			if (cloud.length > 0) reads.push(markCloudRead(cloud));
			void Promise.allSettled(reads);
			void captureRendererEvent("ao.notifications.read", { scope: "all" });
		};
		readAllHandler = readAll;
		return () => {
			if (readAllHandler === readAll) readAllHandler = undefined;
		};
	}, [queryClient, shouldAlert]);

	useEffect(() => {
		return aoBridge.notifications.onClick((id) => {
			if (id.startsWith(CLOUD_NOTIFICATION_PREFIX)) {
				const notificationId = id.slice(CLOUD_NOTIFICATION_PREFIX.length);
				const notification = shownCloudNotifications.current.get(id) ??
					cloudItemsRef.current.find((item) => item.id === notificationId);
				if (notification?.status === "unread") void readersRef.current.markCloudRead([notification.id]).catch(() => undefined);
				if (notification?.sessionId && notification.projectId) {
					recordManualWorkerOpen(notification.sessionId);
					void captureRendererEvent("ao.notifications.opened", { target: "session" });
					navigateToSession(notification.projectId, notification.sessionId);
				}
				return;
			}
			if (id.startsWith(REMOTE_NOTIFICATION_PREFIX)) {
				try {
					const { host, id: notificationId } = parseRefKey(id.slice(REMOTE_NOTIFICATION_PREFIX.length));
					const unread = queryClient.getQueryData<NotificationsPage>(remoteNotificationsQueryKey(host, "unread"));
					const all = queryClient.getQueryData<NotificationsPage>(remoteNotificationsQueryKey(host, "all"));
					const notification = shownRemoteNotifications.current.get(id) ?? [...(unread?.notifications ?? []), ...(all?.notifications ?? [])].find((item) => item.id === notificationId);
					if (!notification) return;
					if (notification.status === "unread") void markRemoteNotificationsRead(host, [notification.id], queryClient).catch(() => undefined);
					openPrimary(notification, host, "desktop_os");
				} catch { /* Ignore malformed or obsolete OS notification IDs. */ }
				return;
			}
			const unread = queryClient.getQueryData<NotificationsCache>(unreadNotificationsQueryKey);
			const recent = queryClient.getQueryData<NotificationsCache>(recentNotificationsQueryKey);
			const notification = [...getCachedNotifications(unread), ...getCachedNotifications(recent)].find(
				(item) => item.id === id,
			);
			if (!notification) return;
			if (notification.status === "unread") void readersRef.current.markLocalRead([notification.id]).catch(() => undefined);
			openPrimary(notification, LOCAL_HOST, "desktop_os");
		});
	}, [navigateToSession, openPrimary, queryClient]);

	// Cloud mentions: read into the cache as they arrive, and alerted on the desktop.
	return <CloudMentionRuntime />;
}

