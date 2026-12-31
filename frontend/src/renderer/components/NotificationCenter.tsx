import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { AppLink } from "./AppLink";
import { CloudMark } from "./CloudMark";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
	ArrowUpRight,
	AtSign,
	Bell,
	BellRing,
	CalendarClock,
	CheckCheck,
	CircleAlert,
	CloudFilled,
	GitMerge,
	GitPullRequest,
	GitPullRequestArrow,
	GitPullRequestClosed,
	LoaderCircle,
	LogOut,
	MessageSquareDiff,
	MessageSquareDot,
	MessageSquare,
	RotateCcw,
	Trash2,
	UserPlus,
	X,
} from "@/components/app-icons";
import { createPortal } from "react-dom";
import { SidebarNotificationsSection } from "./SidebarSectionsSplit";
import { useSidebarToastTarget } from "./SidebarToastSlot";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
	useClearAllNotificationsMutation,
	useClearNotificationMutation,
	useMarkAllNotificationsReadMutation,
	useNotificationsQuery,
} from "../hooks/useNotificationsQuery";
import { useAppMenuAction, useAppMenuAvailable } from "../hooks/useAppMenuCommand";
import { useRemoteComputerUseAlerts } from "../hooks/useRemoteComputerUseAlerts";
import { useDesktopAttentionReporter } from "../hooks/useDesktopAttentionReporter";
import { useRestoreSession } from "../hooks/useRestoreSession";
import { useSwipeToDismiss } from "../hooks/useSwipeToDismiss";
import { cachedRemoteWorkspaces, cloudSessionsQueryKey, useRemoteWorkspaces, useWorkspaceQuery, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { isOrchestratorSession, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { aoBridge } from "../lib/bridge";
import { formatTimeCompact } from "../lib/format-time";
import { LOCAL_HOST, parseRefKey, refKey, sessionUiKey, type HostId } from "../lib/hosts";
import {
	createNotificationsTransport,
	getCachedNotifications,
	getCachedUnreadCount,
	isNotificationsCacheFromClear,
	keepLatestNotificationsPage,
	markAllCachedNotificationsRead,
	markAllNotificationsRead,
	type NotificationDTO,
	type NotificationsCache,
	type NotificationsPage,
	recentNotificationsQueryKey,
	reconcileNotifications,
	type RemovedNotification,
	unreadNotificationsQueryKey,
} from "../lib/notifications";
import { useAccessRequestStore } from "../stores/access-request-store";
import { useUiStore } from "../stores/ui-store";
import { notificationsRevampEnabled } from "../lib/notifications-revamp";
import { useNotificationBellRing } from "../lib/notification-bell-anchor";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import {
	allowsEveryNotification,
	isNotificationAllowed,
	remoteNotificationSource,
	type NotificationPreferences,
	type NotificationSource,
	withRevampKinds,
} from "../lib/notification-preferences";
import { sessionNavigateTarget, useNavigateToSession } from "../lib/navigate-to-session";
import { captureRendererEvent } from "../lib/telemetry";
import { captureTopbarAction } from "../lib/topbar-telemetry";
import { recordManualWorkerOpen } from "../lib/session-management-telemetry";
import { cn } from "../lib/utils";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { useEdgeFadeRef } from "../hooks/useEdgeFade";
import { useTitleMarquee } from "../hooks/useTitleMarquee";
import { NavRowHighlight } from "./NavRowHighlight";
import { FOOTER_RAIL_BUTTON_CLASS } from "./SidebarUpdate";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { useCloudNotifications } from "../hooks/useCloudNotifications";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { clearRemoteNotification, clearRemoteNotifications, connectRemoteNotificationStreams, fetchRemoteNotificationsPage, markRemoteNotificationsRead, remoteNotificationsQueryKey, useRemoteNotificationHosts } from "../hooks/useRemoteNotifications";
import type { CloudCpNotification, CloudCpSession } from "../lib/cloud-cp/types";
import { useTeamsEnabled } from "../hooks/useTeamsEnabled";
import { ASIDE_REPLY, MENTIONED, SESSION_ACCESS_DECLINED, SESSION_ACCESS_GRANTED, SESSION_ACCESS_REQUESTED, sessionRowMetadata } from "../lib/cloud-notifications";
import { mentionOpenTarget } from "../lib/cloud-mention-open";
import { EmptyState } from "./EmptyState";
import { CloudMentionRuntime, useOpenMention } from "./CloudMentionRuntime";
import { dismissNotificationToasts, isNotificationToastKey, notificationToastKey, sessionProvider, showNotificationToast } from "../lib/notification-toast";

type SessionMeta = { projectId: string; projectName: string; sessionName: string; fromCloud: boolean };

type NotificationCenterProps = {
	className?: string;
	placement?: keyof typeof PANEL_POSITION;
	size?: React.ComponentProps<typeof Button>["size"];
	style?: React.CSSProperties;
};

const REMOTE_NOTIFICATION_PREFIX = "remote-notification:";
// Pages of local history the panel loads on its own, per open, to fill a list
// the preferences leave short; past that, the person asks for more.
const AUTO_LOCAL_PAGES = 5;
const CLOUD_NOTIFICATION_PREFIX = "cloud-notification:";
const EMPTY_CLOUD_NOTIFICATIONS: CloudCpNotification[] = [];
const notificationKey = (hostId: HostId, id: string) => refKey({ host: hostId, id });

/** The popup key of a notification from this computer, another computer (`hostId`), or Cloud. */
function localNotificationToastKey(id: string): string {
	return notificationToastKey(id);
}
function remoteNotificationToastKey(hostId: HostId, id: string): string {
	return notificationToastKey(`${REMOTE_NOTIFICATION_PREFIX}${notificationKey(hostId, id)}`);
}
function cloudNotificationToastKey(id: string): string {
	return notificationToastKey(`${CLOUD_NOTIFICATION_PREFIX}${id}`);
}
function isLocalNotificationToastKey(key: string | undefined): key is string {
	if (!isNotificationToastKey(key)) return false;
	const id = key.slice(notificationToastKey("").length);
	return !id.startsWith(REMOTE_NOTIFICATION_PREFIX) && !id.startsWith(CLOUD_NOTIFICATION_PREFIX);
}
function isCloudNotificationToastKey(key: string | undefined): key is string {
	return isNotificationToastKey(key) && key.slice(notificationToastKey("").length).startsWith(CLOUD_NOTIFICATION_PREFIX);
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
 * The person's own settings, for the bell's count. The revamp's kinds are not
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
 * The bell's count: what the servers report unread, less the unread rows the
 * person's preferences ignore. Only the first unread page is loaded, and
 * nothing loads the rest into it, so with more than a page of unread ignored
 * rows on one machine the count stays high by the ignored rows past that page.
 */
function bellUnreadCount(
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

/** Someone refused access to a session still can't see it, so its notification has nothing to open. */
function opensSession(notification: Pick<CloudCpNotification, "type" | "sessionId">): boolean {
	return Boolean(notification.sessionId) && notification.type !== SESSION_ACCESS_DECLINED;
}

/** Opens Share at the requests once the session a request is about is on screen. */
function showAccessRequest(notification: Pick<CloudCpNotification, "type" | "sessionId">): void {
	if (notification.type === SESSION_ACCESS_REQUESTED && notification.sessionId) useAccessRequestStore.getState().show(notification.sessionId);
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

function useSessionTerminationLookup(
	workspaces: WorkspaceSummary[] | undefined,
	isError: boolean,
	isSuccess: boolean,
	refetch: () => void,
): {
	retryWorkspace: () => void;
	sessionsReady: boolean;
	terminatedIds: Set<string>;
	workspaceError: boolean;
} {
	const terminatedIds = useMemo(() => {
		const ids = new Set<string>();
		for (const workspace of workspaces ?? []) {
			for (const session of workspace.sessions) {
				if (session.isTerminated === true || session.status === "terminated") {
					ids.add(sessionUiKey(session.id, workspace.hostId));
				}
			}
		}
		return ids;
	}, [workspaces]);
	// Only successful workspace data is trustworthy. Pending and error both leave
	// sessions non-navigable — a failed query must not treat terminated rows as live.
	return {
		retryWorkspace: refetch,
		sessionsReady: isSuccess,
		terminatedIds,
		workspaceError: isError,
	};
}

/**
 * Radix only mounts PopoverContent while the bell is open. Keeping the broad
 * workspace observer here means streamed workspace activity cannot wake the
 * always-mounted bell while its panel is closed.
 */
function NotificationWorkspaceState({
	children,
}: {
	children: (state: {
		retryWorkspace: () => void;
		loadedRemoteSessionIds: Set<string>;
		sessionMeta: Map<string, SessionMeta>;
		sessionsReady: boolean;
		terminatedIds: Set<string>;
		workspaceError: boolean;
	}) => ReactNode;
}) {
	const workspaceQuery = useWorkspaceQuery();
	const remoteWorkspaces = useRemoteWorkspaces();
	const retryWorkspace = useCallback(() => {
		void workspaceQuery.refetch();
		void remoteWorkspaces.refetch();
	}, [remoteWorkspaces.refetch, workspaceQuery.refetch]);
	const { sessionsReady, terminatedIds, workspaceError } = useSessionTerminationLookup(
		[...(workspaceQuery.data ?? []), ...remoteWorkspaces.data],
		workspaceQuery.isError,
		workspaceQuery.isSuccess,
		retryWorkspace,
	);
	const sessionMeta = useMemo(() => {
		const map = new Map<string, SessionMeta>();
		for (const workspace of workspaceQuery.data ?? []) {
			for (const session of workspace.sessions) {
				map.set(sessionUiKey(session.id, workspace.hostId), { projectId: workspace.id, projectName: workspace.name, sessionName: session.title, fromCloud: Boolean(session.cloudOrigin) });
			}
		}
		for (const workspace of remoteWorkspaces.data) {
			for (const session of workspace.sessions) {
				map.set(sessionUiKey(session.id, workspace.hostId), { projectId: workspace.id, projectName: workspace.name, sessionName: session.title, fromCloud: Boolean(session.cloudOrigin) });
			}
		}
		return map;
	}, [remoteWorkspaces.data, workspaceQuery.data]);
	const loadedRemoteSessionIds = useMemo(() => {
		const ids = new Set<string>();
		for (const workspace of remoteWorkspaces.data) {
			if (!workspace.hostId || !remoteWorkspaces.loadedSessionHostIds.includes(workspace.hostId) || remoteWorkspaces.failedHostIds.includes(workspace.hostId)) continue;
			for (const session of workspace.sessions) {
				ids.add(sessionUiKey(session.id, workspace.hostId));
			}
		}
		return ids;
	}, [remoteWorkspaces.data, remoteWorkspaces.failedHostIds, remoteWorkspaces.loadedSessionHostIds]);
	return <>{children({ retryWorkspace, loadedRemoteSessionIds, sessionMeta, sessionsReady, terminatedIds, workspaceError: workspaceError || remoteWorkspaces.failedHostIds.length > 0 })}</>;
}

type ShellRoute = { hostId?: string; sessionId?: string; orchestratorId?: string; orchestratorHost?: string };

/** Whether a session is the one open in front of the person, its own page or its orchestrator's, with Settings not covering it. */
function sessionOpen(queryClient: QueryClient, route: ShellRoute, sessionId: string | undefined, hostId?: string): boolean {
	if (!sessionId || useUiStore.getState().settingsModal !== null) return false;
	if (route.sessionId) return route.sessionId === sessionId && route.hostId === hostId;
	if (!route.orchestratorId || route.orchestratorHost !== hostId) return false;
	const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? (hostId ? cachedRemoteWorkspaces(queryClient, hostId) : undefined);
	const workspace = workspaces?.find((item) => item.id === route.orchestratorId);
	if (workspace?.sessions.some((session) => session.id === sessionId && isOrchestratorSession(session))) return true;
	if (hostId) return false;
	return queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey }).some(([, sessions]) => Array.isArray(sessions) &&
		sessions.some((session) => session.id === sessionId && session.projectId === route.orchestratorId && session.kind === "orchestrator"));
}

export function NotificationRuntime() {
	const queryClient = useQueryClient();
	// Another computer's agent starting to use this one raises its own OS notification.
	useRemoteComputerUseAlerts();
	// While the person is using this desktop, its daemons hold back phone pushes.
	useDesktopAttentionReporter();
	const { openPrimary, openSession } = useNotificationTargetNavigation();
	const navigateToSession = useNavigateToSession();
	const navigateToSessionRef = useRef(navigateToSession);
	navigateToSessionRef.current = navigateToSession;
	const unreadQuery = useNotificationsQuery("unread");
	const remoteUnread = useRemoteNotificationHosts("unread");
	// CloudNotificationRuntime keeps the Cloud list live; this only reads it,
	// so Cloud rows reach the badge and the OS as local ones do.
	const cloudAll = useCloudNotifications("all", { live: false });
	const cloudItems = cloudAll.items ?? EMPTY_CLOUD_NOTIFICATIONS;
	const cloudItemsRef = useRef(cloudItems);
	cloudItemsRef.current = cloudItems;
	const markCloudReadRef = useRef(cloudAll.markRead);
	markCloudReadRef.current = cloudAll.markRead;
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
	// The same count as the bell's: nothing until the saved preferences load, so
	// a count they would hide never reaches the launcher badge.
	const unreadCount = preferencesLoaded ? bellUnreadCount(
		countPreferences,
		unreadQuery.data,
		remoteUnread,
		{ unreadCount: cloudAll.unreadCount, items: cloudItems },
	) : 0;
	const params = useParams({ strict: false }) as ShellRoute;
	const orchestratorHost: unknown = useSearch({ strict: false, select: (search) => (search as { host?: unknown }).host });
	const route: ShellRoute = { ...params, orchestratorHost: typeof orchestratorHost === "string" ? orchestratorHost : undefined };
	const routeRef = useRef(route);
	routeRef.current = route;
	const seenRemoteIds = useRef(new Map<HostId, Set<string>>());
	const remoteUnreadPageBoundary = useRef(new Map<HostId, { createdAt: bigint; id: string }>());
	const shownRemoteNotifications = useRef(new Map<string, NotificationDTO>());
	const seenCloudIds = useRef<{ scope: string; ids: Set<string> } | undefined>(undefined);
	const shownCloudNotifications = useRef(new Map<string, CloudCpNotification>());

	// Read imperatively: the long-lived SSE connection needs the current route, not a render.
	const isSessionOpen = useCallback((sessionId: string) => sessionOpen(queryClient, routeRef.current, sessionId), [queryClient]);

	// The transport lives as long as the shell, so it reads the latest opener.
	// Pressing a toast opens the session it is about, even for a PR event (the
	// bell and the OS notification still open the PR); one with no session
	// opens what the bell would.
	const openFromToast = (notification: NotificationDTO, hostId?: HostId) => {
		if (notification.target.sessionId || notification.sessionId) openSession(notification, hostId);
		else openPrimary(notification, hostId);
	};
	const openFromToastRef = useRef(openFromToast);
	openFromToastRef.current = openFromToast;
	// Closing a notification's toast with × or a swipe reads it: the person saw it and let it go.
	const readLocalFromToast = useCallback((id: string) => {
		void markAllNotificationsRead([id])
			.then((updatedCount) => {
				markAllCachedNotificationsRead(queryClient, [id], updatedCount);
				return reconcileNotifications(queryClient);
			})
			.catch(() => undefined);
	}, [queryClient]);
	// A notification also shows as a popup as it arrives, unless its session is open or the OS already showed it.
	const onArrived = useCallback((notification: NotificationDTO, alerted: boolean) => {
		if (alerted || !notificationsRevampEnabled(useUiStore.getState()) || !shouldAlert(notification.type, "local")) return;
		const provider = sessionProvider(queryClient, notification.target.sessionId || notification.sessionId);
		showNotificationToast({ ...notification, provider }, () => openFromToastRef.current(notification), () => readLocalFromToast(notification.id));
	}, [queryClient, readLocalFromToast, shouldAlert]);
	const shouldAlertLocal = useCallback(
		(notification: NotificationDTO) => shouldAlert(notification.type, "local"),
		[shouldAlert],
	);
	// A popup stays until the person removes it. Clearing or deleting its
	// notification (here, in another window, or from the CLI) is removing it.
	const onRemoved = useCallback((removed: RemovedNotification) => {
		if (removed.kind === "deleted") {
			dismissNotificationToasts([localNotificationToastKey(removed.id)]);
			return;
		}
		dismissNotificationToasts(useUiStore.getState().globalToasts
			.map((toast) => toast.dedupeKey)
			.filter(isLocalNotificationToastKey));
	}, []);
	useEffect(
		() => createNotificationsTransport(queryClient, isSessionOpen, shouldAlertLocal, onArrived, onRemoved).connect(),
		[isSessionOpen, onArrived, onRemoved, queryClient, shouldAlertLocal],
	);
	const remoteClears = useRef(new Map<HostId, number>());
	const remoteDeleted = useRef(new Set<string>());
	useEffect(() => connectRemoteNotificationStreams(queryClient, (hostId, removed) => {
		if (removed.kind === "deleted") {
			remoteDeleted.current.add(notificationKey(hostId, removed.id));
			if (remoteDeleted.current.size > 512) remoteDeleted.current.delete(remoteDeleted.current.values().next().value!);
		} else {
			remoteClears.current.set(hostId, (remoteClears.current.get(hostId) ?? 0) + 1);
		}
		if (removed.kind === "deleted") {
			dismissNotificationToasts([remoteNotificationToastKey(hostId, removed.id)]);
			return;
		}
		dismissNotificationToasts([...shownRemoteNotifications.current.keys()]
			.filter((id) => parseRefKey(id.slice(REMOTE_NOTIFICATION_PREFIX.length)).host === hostId)
			.map(notificationToastKey));
	}), [queryClient]);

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
				const watched = sessionOpen(queryClient, routeRef.current, notification.sessionId, host.hostId) &&
					document.visibilityState === "visible" && document.hasFocus();
				const remoteHostId = host.hostId;
				const provider = sessionProvider(queryClient, notification.target.sessionId || notification.sessionId, { hostId: remoteHostId });
				const clears = remoteClears.current.get(remoteHostId) ?? 0;
				const showPopup = () => {
					if ((remoteClears.current.get(remoteHostId) ?? 0) !== clears || remoteDeleted.current.has(notificationKey(remoteHostId, notification.id)) ||
						!shouldAlert(notification.type, remoteNotificationSource(remoteHostId))) return;
					showNotificationToast({ ...notification, id, hostLabel: host.label, provider }, () => openFromToastRef.current(notification, remoteHostId),
						() => void markRemoteNotificationsRead(remoteHostId, [notification.id], queryClient).catch(() => undefined));
				};
				void aoBridge.notifications.show({
					id,
					title: `${host.label}: ${notification.title}`,
					body: notification.body || undefined,
					type: notification.type,
					watched,
					alertWhenFocused: notificationsRevampEnabled(useUiStore.getState()),
				}).then((shown) => {
					if (!watched && !shown?.toasted) showPopup();
				}, () => {
					if (!watched) showPopup();
				});
			}
			for (const id of currentIds) {
				previousIds.delete(id);
				previousIds.add(id);
				if (previousIds.size > 512) previousIds.delete(previousIds.values().next().value!);
			}
		}
	}, [queryClient, remoteUnread.hosts, shouldAlert]);

	// Cloud popups belong to the account and organization that raised them.
	// They have no timer, so signing out or switching account or organization
	// takes them down, without reading them for the next account.
	const cloudIdentity = `${cloudUserId ?? ""}:${cloudOrg?.id ?? ""}`;
	const teams = useTeamsEnabled();
	const teamsRef = useRef(teams);
	teamsRef.current = teams;
	const cloudIdentityRef = useRef(cloudIdentity);
	useEffect(() => {
		if (cloudIdentityRef.current === cloudIdentity) return;
		cloudIdentityRef.current = cloudIdentity;
		dismissNotificationToasts(useUiStore.getState().globalToasts
			.map((toast) => toast.dedupeKey)
			.filter(isCloudNotificationToastKey));
	}, [cloudIdentity]);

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
			if (notification.type === MENTIONED || notification.type === ASIDE_REPLY) continue;
			// SharedWithYouNotifier says who let them in, with a way to open the session.
			if (notification.type === SESSION_ACCESS_GRANTED && teamsRef.current) continue;
			if (!shouldAlert(notification.type, "cloud")) continue;
			const id = `${CLOUD_NOTIFICATION_PREFIX}${notification.id}`;
			shownCloudNotifications.current.set(id, notification);
			if (shownCloudNotifications.current.size > 256) {
				shownCloudNotifications.current.delete(shownCloudNotifications.current.keys().next().value!);
			}
			const watched = sessionOpen(queryClient, routeRef.current, notification.sessionId) &&
				document.visibilityState === "visible" && document.hasFocus();
			// Without a project there is nowhere to go, so the card only announces it.
			const { sessionId: cloudSessionId, projectId: cloudProjectId } = notification;
			const cloudNotificationId = notification.id;
			const provider = sessionProvider(queryClient, cloudSessionId, { cloud: true });
			const identity = cloudIdentityRef.current;
			const showPopup = () => {
				if (cloudIdentityRef.current !== identity || !shouldAlert(notification.type, "cloud") ||
					!cloudItemsRef.current.some((item) => item.id === cloudNotificationId)) return;
				showNotificationToast({ ...notification, id, provider }, opensSession(notification) && cloudSessionId && cloudProjectId ? () => {
					showAccessRequest(notification);
					recordManualWorkerOpen(cloudSessionId);
					void captureRendererEvent("ao.notifications.opened", { target: "session" });
					navigateToSessionRef.current(cloudProjectId, cloudSessionId);
				} : undefined, () => void markCloudReadRef.current([cloudNotificationId]).catch(() => undefined));
			};
			void aoBridge.notifications.show({
				id,
				title: notification.title,
				body: notification.body || undefined,
				type: notification.type,
				watched,
				alertWhenFocused: notificationsRevampEnabled(useUiStore.getState()),
			}).then((shown) => {
				if (!watched && !shown?.toasted) showPopup();
			}, () => {
				if (!watched) showPopup();
			});
		}
	}, [cloudItems, cloudScope, queryClient, shouldAlert]);

	useEffect(() => {
		return aoBridge.notifications.onClick((id) => {
			if (id.startsWith(CLOUD_NOTIFICATION_PREFIX)) {
				const notificationId = id.slice(CLOUD_NOTIFICATION_PREFIX.length);
				const notification = shownCloudNotifications.current.get(id) ??
					cloudItemsRef.current.find((item) => item.id === notificationId);
				if (notification?.sessionId && notification.projectId && opensSession(notification)) {
					showAccessRequest(notification);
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
					if (notification) openPrimary(notification, host, "desktop_os");
				} catch { /* Ignore malformed or obsolete OS notification IDs. */ }
				return;
			}
			const unread = queryClient.getQueryData<NotificationsCache>(unreadNotificationsQueryKey);
			const recent = queryClient.getQueryData<NotificationsCache>(recentNotificationsQueryKey);
			const notification = [...getCachedNotifications(unread), ...getCachedNotifications(recent)].find(
				(item) => item.id === id,
			);
			if (notification) openPrimary(notification, LOCAL_HOST, "desktop_os");
		});
	}, [navigateToSession, openPrimary, queryClient]);

	// Cloud mentions: read into the cache as they arrive, and alerted on the desktop.
	return <CloudMentionRuntime />;
}

const PANEL_POSITION = {
	topbar: { align: "end", side: "bottom" },
	footer: { align: "end", collisionPadding: 8, side: "top" },
	rail: { align: "end", side: "right" },
} as const;

export function NotificationCenter({ className, placement = "topbar", size = "icon-sm", style }: NotificationCenterProps) {
	const { t } = useTranslation();
	const revamp = useNotificationsRevampEnabled();
	const sidebar = useSidebarToastTarget();
	const dock = revamp && placement === "footer" && sidebar !== "rail" ? sidebar : null;
	const Row = revamp ? NotificationItem : LegacyNotificationItem;
	const CloudRow = revamp ? CloudNotificationItem : LegacyCloudNotificationItem;
	const queryClient = useQueryClient();
	const [actionError, setActionError] = useState<string | null>(null);
	const [markReadError, setMarkReadError] = useState<string | null>(null);
	// Bumped by the mark-read Retry control so a failed ack can run again even
	// when visibleUnreadKey is unchanged (removing ids from the ref alone does not).
	const [ackRetryNonce, setAckRetryNonce] = useState(0);
	const [open, setOpen] = useState(false);
	const markNotificationPick = useTelemetrySurface("notifications_panel", open, { choice: true });
	// Opening marks unread as read, which would drop the highlight under the
	// cursor. Keep the open-time unread ids highlighted until the panel closes.
	const [highlightedIds, setHighlightedIds] = useState<Set<string>>(() => new Set());
	const [clearingNotificationIds, setClearingNotificationIds] = useState<Set<string>>(() => new Set());
	const [restoringSessionId, setRestoringSessionId] = useState<string | undefined>();
	const [clearingAll, setClearingAll] = useState(false);
	const [remoteOlderPages, setRemoteOlderPages] = useState<Record<string, NotificationsPage[]>>({});
	const [remoteLoadingEarlierHost, setRemoteLoadingEarlierHost] = useState<string | null>(null);
	const [remoteEarlierError, setRemoteEarlierError] = useState<string | null>(null);
	const remoteHistoryGeneration = useRef(0);
	const remoteFirstPageKeys = useRef(new Map<string, string>());
	const unreadQuery = useNotificationsQuery("unread");
	const allQuery = useNotificationsQuery("all", open);
	const remoteUnread = useRemoteNotificationHosts("unread");
	const remoteAll = useRemoteNotificationHosts("all", open);
	// CloudNotificationRuntime keeps this list live; the panel only reads it.
	// Its response also carries the server's total unread count for the badge.
	const cloudAll = useCloudNotifications("all", { live: false });
	const preferences = useDeliveryPreferences();
	const countPreferences = useOwnPreferences();
	const preferencesLoaded = useNotificationPreferencesStore((state) => state.loaded);
	// Until the saved preferences load, nothing is shown, so nothing a saved
	// mute hides can be acknowledged (marked read) by opening the panel.
	const allowed = useCallback(
		(type: string, source: NotificationSource) => preferencesLoaded && isNotificationAllowed(preferences, type, source),
		[preferences, preferencesLoaded],
	);
	const allCloudItems = cloudAll.items ?? EMPTY_CLOUD_NOTIFICATIONS;
	// Rows the person's preferences ignore never reach the panel, so they are
	// neither shown nor acknowledged.
	const cloudItems = useMemo(
		() => allCloudItems.filter((item) => allowed(item.type, "cloud")),
		[allCloudItems, allowed],
	);
	const markAllRead = useMarkAllNotificationsReadMutation();
	const clearAll = useClearAllNotificationsMutation();
	const clearOne = useClearNotificationMutation();
	const restoreSession = useRestoreSession();
	const loadedNotifications = useMemo(() => getCachedNotifications(allQuery.data), [allQuery.data]);
	const notifications = useMemo(
		() => loadedNotifications.filter((item) => allowed(item.type, "local")),
		[allowed, loadedNotifications],
	);
	const remoteItems = useMemo(() => remoteAll.hosts.map((host) => {
		const seen = new Set<string>();
		const unread = remoteUnread.hosts.find((item) => item.hostId === host.hostId)?.data;
		const source = remoteNotificationSource(host.hostId);
		const items = [unread, host.data, ...(remoteOlderPages[host.hostId] ?? [])].filter((page): page is NotificationsPage => Boolean(page)).flatMap((page) =>
			page.notifications.filter((notification) => {
				if (seen.has(notification.id) || !allowed(notification.type, source)) return false;
				seen.add(notification.id);
				return true;
			}),
		);
		return { ...host, notifications: items };
	}), [allowed, remoteAll.hosts, remoteOlderPages, remoteUnread.hosts]);
	useEffect(() => {
		for (const host of remoteAll.hosts) {
			if (!host.data) continue;
			const key = JSON.stringify([host.data.notifications.map((item) => item.id), host.data.nextCursor]);
			const previous = remoteFirstPageKeys.current.get(host.hostId);
			remoteFirstPageKeys.current.set(host.hostId, key);
			if (previous === undefined || previous === key) continue;
			if (!(remoteOlderPages[host.hostId]?.length) && remoteLoadingEarlierHost !== host.hostId) continue;
			// Cursor pagination shifts when the first page changes; reload older pages from its new boundary.
			remoteHistoryGeneration.current += 1;
			setRemoteOlderPages((current) => ({ ...current, [host.hostId]: [] }));
			setRemoteLoadingEarlierHost(null);
		}
	}, [remoteAll.hosts, remoteLoadingEarlierHost, remoteOlderPages]);
	// Hold older Cloud rows until the local pagination window reaches them.
	// With "This computer" muted no local row can show, so local history is
	// neither paged nor used to window the Cloud rows.
	const localMuted = preferences.filters.mutedSources.includes("local");
	const localHasMore = Boolean(allQuery.hasNextPage) && !localMuted;
	const visibleCloudItems = useMemo(() => {
		if (!localHasMore) return cloudItems;
		const oldestLocal = loadedNotifications.reduce(
			(min, item) => Math.min(min, Date.parse(item.createdAt)),
			Number.POSITIVE_INFINITY,
		);
		return cloudItems.filter((item) => Date.parse(item.createdAt) >= oldestLocal);
	}, [cloudItems, loadedNotifications, localHasMore]);
	const entries = useMemo(() => [
		...notifications.map((notification) => ({ hostId: LOCAL_HOST, label: "", notification })),
		...remoteItems.flatMap((host) => host.notifications.map((notification) => ({
			hostId: host.hostId, label: host.label, notification,
		}))),
	].sort((a, b) => b.notification.createdAt.localeCompare(a.notification.createdAt)), [notifications, remoteItems]);
	// No count until the saved preferences load, as the runtime's badge.
	const unreadCount = preferencesLoaded ? bellUnreadCount(
		countPreferences,
		unreadQuery.data,
		remoteUnread,
		{ unreadCount: cloudAll.unreadCount, items: allCloudItems },
	) : 0;
	const confirmedClearSnapshot = isNotificationsCacheFromClear(queryClient);
	const { openSession } = useNotificationTargetNavigation();
	const navigateToSession = useNavigateToSession();
	const markAllMutate = markAllRead.mutateAsync;

	// Concrete ids only — never `[]` — so unread pages past the first stay
	// reachable and arrive as unread (still highlighted) when the all-list loads them.
	const acknowledgedIdsRef = useRef<Set<string>>(new Set());
	const acknowledgedRemoteIdsRef = useRef<Set<string>>(new Set());
	const remoteHostsRef = useRef(remoteItems);
	remoteHostsRef.current = remoteItems;
	const visibleRemoteUnreadKey = remoteItems.flatMap((host) =>
		host.notifications.filter((item) => item.status === "unread")
			.map((item) => notificationKey(host.hostId, item.id)),
	).join("|");
	const visibleUnreadIds = useMemo(() => {
		const ids = new Set<string>();
		// Only displayed history rows count as seen. Refreshing the badge's
		// unread query can load older rows that the panel has not shown yet.
		for (const item of notifications) {
			if (item.status === "unread") ids.add(item.id);
		}
		return [...ids];
	}, [notifications]);
	const visibleUnreadKey = visibleUnreadIds.join("|");

	// Opening the panel acknowledges displayed history rows. Later unread rows
	// are acknowledged when history pagination brings them into the panel.
	useEffect(() => {
		if (!open) {
			setHighlightedIds(new Set());
			setMarkReadError(null);
			acknowledgedIdsRef.current = new Set();
			return;
		}
		if (allQuery.isLoading) return;

		const visibleIds = visibleUnreadKey === "" ? [] : visibleUnreadKey.split("|");
		const newly = visibleIds.filter((id) => !acknowledgedIdsRef.current.has(id));
		if (newly.length === 0) return;

		for (const id of newly) acknowledgedIdsRef.current.add(id);
		setHighlightedIds((current) => {
			const next = new Set(current);
			let changed = false;
			for (const id of newly) {
				const key = notificationKey(LOCAL_HOST, id);
				if (next.has(key)) continue;
				next.add(key);
				changed = true;
			}
			return changed ? next : current;
		});

		setMarkReadError(null);
		void markAllMutate(newly)
			.then(() => captureRendererEvent("ao.notifications.read", { scope: "all" }))
			.catch((error: unknown) => {
				void captureRendererEvent("ao.renderer.notification_mark_read_failed", { scope: "all" });
				for (const id of newly) acknowledgedIdsRef.current.delete(id);
				setMarkReadError(error instanceof Error ? error.message : t("notify.couldNotMarkAllRead"));
			});
	}, [ackRetryNonce, allQuery.isLoading, markAllMutate, open, t, visibleUnreadKey]);
	useEffect(() => {
		if (!open) {
			acknowledgedRemoteIdsRef.current.clear();
			return;
		}
		for (const host of remoteHostsRef.current) {
			if (host.notifications.length === 0) continue;
			const unreadIds = host.notifications
				.filter((item) => item.status === "unread")
				.map((item) => item.id)
				.filter((id) => !acknowledgedRemoteIdsRef.current.has(notificationKey(host.hostId, id)));
			if (unreadIds.length === 0) continue;
			for (const id of unreadIds) acknowledgedRemoteIdsRef.current.add(notificationKey(host.hostId, id));
			setHighlightedIds((current) => {
				const next = new Set(current);
				for (const id of unreadIds) next.add(notificationKey(host.hostId, id));
				return next;
			});
			void (async () => {
				try {
					await markRemoteNotificationsRead(host.hostId, unreadIds, queryClient);
				} catch (error) {
					for (const id of unreadIds) acknowledgedRemoteIdsRef.current.delete(notificationKey(host.hostId, id));
					setMarkReadError(`${host.label}: ${error instanceof Error ? error.message : t("notify.couldNotMarkAllRead")}`);
				}
			})();
		}
	}, [ackRetryNonce, open, queryClient, t, visibleRemoteUnreadKey]);

	// Cloud rows are acknowledged the same way: concrete loaded ids only, so a
	// row that arrives mid-refresh is highlighted before it is marked read.
	const openRef = useRef(open);
	openRef.current = open;
	const acknowledgedCloudIdsRef = useRef<Set<string>>(new Set());
	const markCloudRead = cloudAll.markRead;
	const cloudLoading = cloudAll.isLoading;
	const cloudUnreadKey = useMemo(
		() => visibleCloudItems.filter((item) => item.status === "unread").map((item) => item.id).join("|"),
		[visibleCloudItems],
	);
	useEffect(() => {
		if (!open) {
			acknowledgedCloudIdsRef.current = new Set();
			return;
		}
		if (cloudLoading) return;
		const unreadIds = cloudUnreadKey === "" ? [] : cloudUnreadKey.split("|");
		const newly = unreadIds.filter((id) => !acknowledgedCloudIdsRef.current.has(id));
		if (newly.length === 0) return;

		for (const id of newly) acknowledgedCloudIdsRef.current.add(id);
		setHighlightedIds((current) => {
			const next = new Set(current);
			for (const id of newly) next.add(cloudRowKey(id));
			return next;
		});
		setMarkReadError(null);
		void markCloudRead(newly).catch((error: unknown) => {
			for (const id of newly) acknowledgedCloudIdsRef.current.delete(id);
			if (openRef.current) {
				setMarkReadError(error instanceof Error ? error.message : t("notify.couldNotMarkAllRead"));
			}
		});
	}, [ackRetryNonce, cloudLoading, cloudUnreadKey, markCloudRead, open, t]);

	const setPanelOpen = useCallback((nextOpen: boolean) => {
		setOpen(nextOpen);
		if (nextOpen && placement === "topbar") captureTopbarAction("notifications");
		if (!nextOpen) {
			remoteHistoryGeneration.current += 1;
			remoteFirstPageKeys.current.clear();
			setRemoteOlderPages({});
			setRemoteLoadingEarlierHost(null);
			setRemoteEarlierError(null);
			keepLatestNotificationsPage(queryClient, unreadNotificationsQueryKey);
			keepLatestNotificationsPage(queryClient, recentNotificationsQueryKey);
		}
	}, [placement, queryClient]);

	// A fullscreen pane mounts its own bell and covers the panel's; only the bell
	// the user can see answers the menu.
	const anchorRef = useRef<HTMLSpanElement>(null);
	// A new popup rings the bell: it swings from its top and settles.
	const bellIconRef = useRef<HTMLSpanElement>(null);
	useNotificationBellRing(bellIconRef, revamp);
	useAppMenuAvailable("toggle-notifications", true);
	useAppMenuAction("toggle-notifications", () => {
		const fullscreenElement = document.fullscreenElement;
		if (fullscreenElement && !fullscreenElement.contains(anchorRef.current)) return;
		setPanelOpen(!openRef.current);
	});

	const retryMarkRead = () => {
		setMarkReadError(null);
		setAckRetryNonce((nonce) => nonce + 1);
	};

	const openSessionAndDismiss = useCallback((notification: NotificationDTO, hostId: HostId) => {
		markNotificationPick();
		openSession(notification, hostId);
		setPanelOpen(false);
	}, [markNotificationPick, openSession, setPanelOpen]);

	const restoreThenOpen = useCallback(async (
		sessionId: string,
		hostId: HostId | undefined,
		restoreKey: string,
		openAfterRestore: () => void,
	) => {
		if (restoringSessionId) return;
		setRestoringSessionId(restoreKey);
		setActionError(null);
		try {
			const result = hostId && hostId !== LOCAL_HOST
				? await restoreSession(sessionId, hostId)
				: await restoreSession(sessionId);
			if (result.status === "success") {
				markNotificationPick();
				openAfterRestore();
				setPanelOpen(false);
				return;
			}
			setActionError(result.status === "not_resumable" ? t("notify.restoreUnavailable") : result.message);
		} finally {
			setRestoringSessionId(undefined);
		}
	}, [markNotificationPick, restoreSession, restoringSessionId, setPanelOpen, t]);

	const restoreAndOpen = useCallback((notification: NotificationDTO, hostId: HostId) => {
		const sessionId = notification.target.sessionId || notification.sessionId;
		if (!sessionId) return;
		void restoreThenOpen(sessionId, hostId, sessionUiKey(sessionId, hostId), () => openSession(notification, hostId, "in_app", "restore"));
	}, [openSession, restoreThenOpen]);

	// Cloud sessions live in the same workspace tree as local ones, keyed by
	// their cloud project, so they open through the same session route.
	const openCloudSession = useCallback((projectId: string, sessionId: string) => {
		recordManualWorkerOpen(sessionId);
		void captureRendererEvent("ao.notifications.opened", { target: "session" });
		navigateToSession(projectId, sessionId);
	}, [navigateToSession]);

	// A mention or aside reply opens at its message, with the aside open, drawn
	// from the cache its arrival filled.
	const openMention = useOpenMention();
	const openCloudSessionAndDismiss = useCallback((projectId: string, sessionId: string, notification: CloudCpNotification) => {
		markNotificationPick();
		showAccessRequest(notification);
		const mention = mentionOpenTarget(notification);
		if (!mention || !openMention(mention, projectId)) openCloudSession(projectId, sessionId);
		setPanelOpen(false);
	}, [markNotificationPick, openCloudSession, openMention, setPanelOpen]);

	const restoreCloudAndOpen = useCallback((projectId: string, sessionId: string) => {
		void restoreThenOpen(sessionId, undefined, cloudRowKey(sessionId), () => openCloudSession(projectId, sessionId));
	}, [openCloudSession, restoreThenOpen]);

	const clearCloud = cloudAll.clearAll;
	const clearCloudOne = cloudAll.clearOne;
	// Clear local history unless it is confirmed empty. A failed local load still
	// clears server-side: the daemon's clear-all does not need rows loaded.
	const clearLocal = loadedNotifications.length > 0 || !allQuery.isSuccess;
	const handleClearAll = useCallback(() => {
		if (clearingAll) return;
		setActionError(null);
		setClearingAll(true);
		// Clear all is the person removing every notification, so their popups go too.
		dismissNotificationToasts();
		remoteHistoryGeneration.current += 1;
		setRemoteOlderPages({});
		setRemoteLoadingEarlierHost(null);
		setRemoteEarlierError(null);
		void Promise.allSettled([
			...(clearLocal ? [clearAll.mutateAsync()] : []),
			...(clearCloud ? [clearCloud()] : []),
			...remoteAll.hosts.map(async (host) => {
				await clearRemoteNotifications(host.hostId, queryClient).catch((error: unknown) => {
					const message = error instanceof Error ? error.message : t("notify.couldNotClearAll");
					throw new AoError("REMOTE_NOTIFICATIONS_CLEAR_FAILED", `${host.label}: ${message}`, { cause: error });
				});
				setRemoteOlderPages((current) => ({ ...current, [host.hostId]: [] }));
			}),
		]).then((results) => {
			const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
			if (failure) setActionError(failure.reason instanceof Error ? failure.reason.message : t("notify.couldNotClearAll"));
		}).finally(() => setClearingAll(false));
	}, [clearAll, clearCloud, clearLocal, clearingAll, queryClient, remoteAll.hosts, t]);

	/** Resolves to whether the notification was cleared. */
	const handleClear = useCallback((notification: NotificationDTO, hostId: HostId): Promise<boolean> => {
		setActionError(null);
		const key = notificationKey(hostId, notification.id);
		setClearingNotificationIds((current) => new Set(current).add(key));
		return (hostId === LOCAL_HOST ? clearOne.mutateAsync(notification) : (async () => {
			await clearRemoteNotification(hostId, notification.id, queryClient);
			remoteHistoryGeneration.current += 1;
			setRemoteLoadingEarlierHost(null);
			setRemoteOlderPages((current) => ({
				...current,
				[hostId]: (current[hostId] ?? []).map((page) => ({
					...page, notifications: page.notifications.filter((item) => item.id !== notification.id),
				})),
			}));
		})())
			.then(() => {
				dismissNotificationToasts([hostId === LOCAL_HOST ? localNotificationToastKey(notification.id) : remoteNotificationToastKey(hostId, notification.id)]);
				return true;
			}, (error: unknown) => {
				setActionError(error instanceof Error ? error.message : t("notify.couldNotClearOne"));
				return false;
			})
			.finally(() => {
				setClearingNotificationIds((current) => {
					const next = new Set(current);
					next.delete(key);
					return next;
				});
			});
	}, [clearOne, queryClient, t]);

	/** Resolves to whether the notification was cleared. */
	const handleClearCloud = useCallback((notification: CloudCpNotification): Promise<boolean> => {
		const clearingId = cloudRowKey(notification.id);
		setActionError(null);
		setClearingNotificationIds((current) => new Set(current).add(clearingId));
		return clearCloudOne(notification)
			.then(() => {
				dismissNotificationToasts([cloudNotificationToastKey(notification.id)]);
				return true;
			}, (error: unknown) => {
				setActionError(error instanceof Error ? error.message : t("notify.couldNotClearOne"));
				return false;
			})
			.finally(() => {
				setClearingNotificationIds((current) => {
					const next = new Set(current);
					next.delete(clearingId);
					return next;
				});
			});
	}, [clearCloudOne, t]);

	const loadEarlierOnScroll = (event: React.UIEvent<HTMLDivElement>) => {
		const list = event.currentTarget;
		const remaining = list.scrollHeight - list.scrollTop - list.clientHeight;
		if (remaining > 80 || !localHasMore || allQuery.isFetchingNextPage) return;
		void allQuery.fetchNextPage();
	};
	const loadRemoteEarlier = async (hostId: string, cursor: string) => {
		if (remoteLoadingEarlierHost) return;
		const generation = remoteHistoryGeneration.current;
		setRemoteLoadingEarlierHost(hostId);
		setRemoteEarlierError(null);
		try {
			const page = await fetchRemoteNotificationsPage(hostId, "all", cursor);
			if (generation === remoteHistoryGeneration.current) {
				setRemoteOlderPages((current) => ({ ...current, [hostId]: [...(current[hostId] ?? []), page] }));
			}
		} catch (error) {
			if (generation === remoteHistoryGeneration.current) {
				setRemoteEarlierError(error instanceof Error ? error.message : t("notify.earlierLoadFailed"));
			}
		} finally {
			if (generation === remoteHistoryGeneration.current) setRemoteLoadingEarlierHost(null);
		}
	};
	// Local history only loads once the panel opens, while cloud rows are cached
	// in the background. Hold the list until local arrives so rows don't pop in,
	// and keep a local load failure visible even when cloud rows exist.
	const localEmpty = loadedNotifications.length === 0;
	const localLoadFailed = allQuery.isError && localEmpty && !confirmedClearSnapshot;
	const localLoading = allQuery.isLoading && localEmpty;
	const remoteLoadFailed = remoteAll.hosts.some((host) => host.isError);
	const remoteLoading = remoteAll.hosts.some((host) => host.isLoading);
	// Local, remote, and Cloud rows interleave by creation time.
	const rows = useMemo(() => {
		const merged = [
			...entries.map((entry) => ({ kind: "host" as const, ...entry })),
			...visibleCloudItems.map((item) => ({ kind: "cloud" as const, item })),
		];
		return merged.sort((a, b) => Date.parse(b.kind === "cloud" ? b.item.createdAt : b.notification.createdAt) - Date.parse(a.kind === "cloud" ? a.item.createdAt : a.notification.createdAt));
	}, [entries, visibleCloudItems]);
	const isEmpty = rows.length === 0;
	// Clear all also clears the rows the preferences hide, so it counts them too.
	const nothingToClear = localEmpty && allCloudItems.length === 0 &&
		[...remoteAll.hosts, ...remoteUnread.hosts].every((host) => !host.data?.notifications.length);
	const remoteEarlierCursor = (host: (typeof remoteAll.hosts)[number]) => {
		const older = remoteOlderPages[host.hostId] ?? [];
		if (!host.data) return undefined;
		return older.length > 0 ? older[older.length - 1].nextCursor : host.data.nextCursor;
	};
	// Loaded rows can all be ones the preferences hide while older ones remain,
	// so the list (and its way to load more) stays up until history runs out.
	const hasEarlier = localHasMore || remoteAll.hosts.some((host) => Boolean(remoteEarlierCursor(host)));
	// A list that cannot scroll never asks for more: an empty one, or one whose
	// preferences hid most of a page, leaving too few rows to fill it. Local
	// history keeps loading on its own until the rows fill the list or it ends.
	const fadeList = useEdgeFadeRef<HTMLDivElement>();
	const listRef = useRef<HTMLDivElement | null>(null);
	const [listUnfilled, setListUnfilled] = useState(false);
	const measureList = useCallback(() => {
		const list = listRef.current;
		// Unmeasured (no layout yet) counts as filled, so nothing loads on a guess.
		setListUnfilled(Boolean(list && list.clientHeight > 0 && list.scrollHeight <= list.clientHeight));
	}, []);
	// The list mounts with the panel's portal, after the panel opens, so it is
	// measured as it attaches and again whenever the rows change.
	const attachList = useCallback((list: HTMLDivElement | null) => {
		listRef.current = list;
		if (revamp) fadeList(list);
		measureList();
	}, [fadeList, measureList, revamp]);
	useLayoutEffect(measureList, [measureList, rows]);
	useLayoutEffect(() => {
		const list = listRef.current;
		if (!dock || !open || !list) return;
		const observer = new ResizeObserver(measureList);
		observer.observe(list);
		return () => observer.disconnect();
	}, [dock, open, measureList, rows]);
	const [autoLocalPages, setAutoLocalPages] = useState(0);
	useEffect(() => {
		if (!open) setAutoLocalPages(0);
	}, [open]);
	const localShort = open && preferencesLoaded && preferences.enabled && (isEmpty || listUnfilled) && localHasMore;
	const seekLocal = localShort && autoLocalPages < AUTO_LOCAL_PAGES;
	const offerLocalEarlier = localShort && !seekLocal;
	const fetchNextLocalPage = allQuery.fetchNextPage;
	useEffect(() => {
		if (!seekLocal || allQuery.isFetchingNextPage || allQuery.isFetchNextPageError) return;
		setAutoLocalPages((pages) => pages + 1);
		void fetchNextLocalPage();
	}, [allQuery.isFetchNextPageError, allQuery.isFetchingNextPage, fetchNextLocalPage, seekLocal]);

	const label = unreadCount > 0 ? t("notify.unreadCount", { count: unreadCount }) : t("notify.bell");
	// The ring swings this span, which stays mounted when the icon swaps: the
	// first arrival rings before the commit that turns Bell into BellRing.
	const bell = (
		<span className="inline-grid origin-top place-items-center" data-bell-ring="" ref={bellIconRef}>
			{unreadCount > 0 ? (
				<BellRing className="size-icon-md fill-current text-foreground" aria-hidden="true" />
			) : (
				<Bell className="size-icon-md" aria-hidden="true" />
			)}
		</span>
	);
	const badge = unreadCount > 0 ? (
		<span
			className={cn(
				"pointer-events-none absolute right-px top-px grid h-3 min-w-3 place-items-center rounded-full bg-accent-strong px-0.5 font-mono text-glyph-xs font-semibold leading-none text-accent-foreground shadow-sm ring-1",
				placement === "topbar" ? "ring-background" : "ring-sidebar",
				placement === "rail" && "z-[1]",
			)}
		>
			{unreadCount > 99 ? "99+" : unreadCount}
		</span>
	) : null;
	const trigger = placement === "rail" ? (
		<Pressable
			aria-label={label}
			className={cn(FOOTER_RAIL_BUTTON_CLASS, "relative")}
			data-telemetry-id="sidebar.notifications"
			type="button"
		>
			<NavRowHighlight active={open} />
			<span className="relative z-[1] grid place-items-center">{bell}</span>
			{badge}
		</Pressable>
	) : (
		<Button
			aria-label={label}
			className={cn("relative", className)}
			aria-expanded={dock ? open : undefined}
			onClick={dock ? () => setPanelOpen(!open) : undefined}
			data-active={(revamp && open) || undefined}
			data-telemetry-id={placement === "topbar" ? "topbar.notifications" : "sidebar.notifications"}
			size={size}
			style={style}
			type="button"
			variant="quiet"
		>
			{bell}
			{badge}
		</Button>
	);

	const content = (
		<>
				<div className={revamp ? cn("flex min-h-9 shrink-0 items-center justify-between gap-3 pt-1", dock ? "pl-1.5" : "pl-3.5 pr-1") : "flex min-h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-3"}>
					<div className="flex min-w-0 items-center gap-2">
						<Bell className="size-icon-sm shrink-0 text-muted-foreground" aria-hidden="true" />
						<h2 className="truncate text-control font-medium text-foreground">{t("notify.title")}</h2>
						{!isEmpty ? (
							<span aria-hidden="true" className="rounded-sm bg-interactive-active px-1.5 py-0.5 font-mono text-caption leading-none tabular-nums text-muted-foreground">
								{rows.length}
							</span>
						) : null}
					</div>
					<div className="flex shrink-0 items-center gap-1">
						<Button
							loading={clearingAll} loadingLabel={t("settings.harness.working")}
							disabled={!preferencesLoaded || !preferences.enabled || nothingToClear || localLoading || clearingAll || clearAll.isPending}
							onClick={handleClearAll}
							size={dock ? "xs" : "sm"}
							type="button"
							variant="quiet"
						>
							{t("notify.clearAll")}
						</Button>
					</div>
				</div>
				<TooltipProvider skipDelayDuration={0}>
				<NotificationWorkspaceState>
					{({ retryWorkspace, loadedRemoteSessionIds, sessionMeta, sessionsReady, terminatedIds, workspaceError }) => (
						<>
							{markReadError ? (
					<div
						aria-live="polite"
						className="flex items-center justify-between gap-2 border-b border-border bg-error/5 px-4 py-2 text-caption text-error"
					>
						<span>{markReadError}</span>
						<Button
							className="shrink-0 font-medium"
							variant="link"
							onClick={retryMarkRead}
							type="button"
						>
							{t("notify.retry")}
						</Button>
					</div>
				) : null}
				{actionError ? (
					<div className="border-b border-border bg-error/5 px-4 py-2 text-caption text-error">{actionError}</div>
				) : null}
				{workspaceError ? (
					<div
						aria-live="polite"
						className="flex items-center justify-between gap-2 border-b border-border bg-error/5 px-4 py-2 text-caption text-error"
					>
						<span>{t("notify.workspaceLoadFailed")}</span>
						<Button
							className="shrink-0 font-medium"
							variant="link"
							onClick={retryWorkspace}
							type="button"
						>
							{t("notify.retry")}
						</Button>
					</div>
				) : null}
				{(localLoadFailed || remoteLoadFailed) && !isEmpty ? (
					<div
						aria-live="polite"
						className="flex items-center justify-between gap-2 border-b border-border bg-error/5 px-4 py-2 text-caption text-error"
					>
						<span>{t("notify.loadFailed")}</span>
						<Button
							className="shrink-0 font-medium"
							variant="link"
							onClick={() => {
								if (localLoadFailed) void allQuery.refetch();
								for (const host of remoteAll.hosts) {
									if (host.isError) void queryClient.invalidateQueries({ queryKey: remoteNotificationsQueryKey(host.hostId, "all") });
								}
							}}
							type="button"
						>
							{t("notify.retry")}
						</Button>
					</div>
				) : null}
				{!preferencesLoaded ? (
					<NotificationEmpty icon={LoaderCircle} message={t("notify.loading")} />
				) : !preferences.enabled ? (
					<NotificationEmpty icon={Bell} message={t("notify.off")} />
				) : (localLoadFailed || remoteLoadFailed) && isEmpty ? (
					<NotificationEmpty icon={CircleAlert} message={t("notify.loadFailed")} />
				) : localLoading || (remoteLoading && isEmpty) ? (
					<NotificationEmpty icon={LoaderCircle} message={t("notify.loading")} />
				) : isEmpty && !hasEarlier ? (
					<EmptyState className="px-6 py-8" scene="notifications" size="panel" title={t("notify.emptyAll")} />
					) : (
						<>
						<div
						aria-busy={allQuery.isFetchingNextPage || remoteLoadingEarlierHost !== null}
						ref={attachList}
						className={cn("board-scrollbar min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain", dock ? "flex-1" : "max-h-notification-max-height", revamp && "edge-fade [--edge-fade-size:var(--space-4)]", revamp && (dock ? "sidebar-notifications-list py-1" : "p-1"))}
						onScroll={loadEarlierOnScroll}
						role="list"
					>
						{rows.map((row) => {
							if (row.kind === "cloud") {
								const cloud = row.item;
								const cloudSessionId = cloud.sessionId ?? "";
								const cloudSessionKey = cloudSessionId ? sessionUiKey(cloudSessionId) : undefined;
								const cloudMeta = cloudSessionKey ? sessionMeta.get(cloudSessionKey) : undefined;
								const cloudTerminated = Boolean(cloudMeta) && Boolean(cloudSessionKey && terminatedIds.has(cloudSessionKey));
								const cloudOfferRestore = cloudTerminated && cloud.type === "needs_input";
								const clearingKey = cloudRowKey(cloud.id);
								// A mention or aside reply names its own session and project, so it opens
								// (and reads) before the session lists have it: a guest's session in another workspace.
								const mention = sessionRowMetadata(cloud);
								return (
									<CloudRow
										highlighted={highlightedIds.has(clearingKey) || cloud.status === "unread"}
										key={clearingKey}
										notification={cloud}
										onOpenSession={openCloudSessionAndDismiss}
										onRestore={restoreCloudAndOpen}
										onClear={handleClearCloud}
										clearing={clearingNotificationIds.has(clearingKey)}
										clearDisabled={clearingNotificationIds.has(clearingKey) || clearingAll || clearAll.isPending}
										restoring={Boolean(cloudSessionId) && restoringSessionId === cloudRowKey(cloudSessionId)}
										restoreDisabled={restoringSessionId !== undefined}
										projectId={cloudMeta?.projectId ?? (mention ? cloud.projectId : undefined)}
										projectName={cloudMeta?.projectName ?? mention?.projectName}
										sessionName={cloudMeta?.sessionName ?? mention?.sessionTitle}
										sessionsReady={sessionsReady || Boolean(mention)}
										terminated={cloudTerminated}
										offerRestore={cloudOfferRestore}
									/>
								);
							}
							const { hostId, label, notification } = row;
							const sessionId = notification.target.sessionId || notification.sessionId;
							const sessionKey = sessionId ? sessionUiKey(sessionId, hostId) : undefined;
							const sessionReady = hostId === LOCAL_HOST ? sessionsReady : Boolean(sessionKey && loadedRemoteSessionIds.has(sessionKey));
							const meta = sessionKey ? sessionMeta.get(sessionKey) : undefined;
							const terminated = Boolean(sessionKey) && terminatedIds.has(sessionKey ?? "");
							const key = notificationKey(hostId, notification.id);
							// Restoring only makes sense when an agent is actually paused waiting
							// on input. PR outcomes (ready_to_merge, pr_merged, pr_closed_unmerged)
							// describe work that already finished — there is nothing to resume, so
							// a terminated session behind one of these should stay viewable, not
							// gated behind a restore action.
							const offerRestore = sessionReady && terminated && notification.type === "needs_input";
							return (
								<Row
									highlighted={highlightedIds.has(key) || notification.status === "unread"}
									key={key}
									notification={notification}
									onOpenSession={() => openSessionAndDismiss(notification, hostId)}
									onRestore={() => restoreAndOpen(notification, hostId)}
									onClear={() => handleClear(notification, hostId)}
									clearing={clearingNotificationIds.has(key)}
									clearDisabled={clearingNotificationIds.has(key) || clearingAll}
									restoring={restoringSessionId === sessionKey}
									restoreDisabled={restoringSessionId !== undefined}
									hostLabel={label}
									local={hostId === LOCAL_HOST}
									fromCloud={notification.type === "orchestrator_message" && meta?.fromCloud}
									projectName={revamp && meta?.projectId === STANDALONE_WORKSPACE_ID ? undefined : meta?.projectName}
									sessionName={meta?.sessionName}
									sessionsReady={sessionReady}
									terminated={terminated}
									offerRestore={offerRestore}
								/>
							);
						})}
						{allQuery.isFetchNextPageError ? (
							<div
								aria-live="polite"
								className={cn("flex items-center justify-center gap-2 text-caption text-error", revamp ? "px-2.5 py-2" : "border-t border-border bg-surface px-3 py-3")}
							>
								{t("notify.earlierLoadFailed")}
								<Button
									className="font-medium"
									variant="link"
									onClick={() => void allQuery.fetchNextPage()}
									type="button"
								>
									{t("notify.retry")}
								</Button>
							</div>
						) : allQuery.isFetchingNextPage ? (
							<div
								aria-live="polite"
								className={cn("flex items-center justify-center gap-2 text-caption text-muted-foreground", revamp ? "px-2.5 py-2" : "border-t border-border bg-surface px-3 py-3")}
							>
								<LoaderCircle className="size-icon-sm animate-spin" aria-hidden="true" />
								{t("notify.loadingEarlier")}
							</div>
						) : offerLocalEarlier ? (
							<Pressable
								className={cn("block w-full text-center text-caption font-medium text-muted-foreground transition-none hover:bg-interactive-hover hover:text-foreground", revamp ? "rounded-(--radius-overlay-row) px-2.5 py-2" : "border-t border-border bg-surface px-3 py-3")}
								onClick={() => void allQuery.fetchNextPage()}
								type="button"
							>
								{t("notify.loadEarlier")}
							</Pressable>
						) : null}
						{remoteAll.hosts.map((host) => {
							const cursor = remoteEarlierCursor(host);
							if (!cursor) return null;
							return (
								<Pressable
									className={cn("block w-full text-center text-caption font-medium text-muted-foreground transition-none hover:bg-interactive-hover hover:text-foreground disabled:opacity-50", revamp ? "rounded-(--radius-overlay-row) px-2.5 py-2" : "border-t border-border bg-surface px-3 py-3")}
									disabled={remoteLoadingEarlierHost !== null}
									key={host.hostId}
									onClick={() => void loadRemoteEarlier(host.hostId, cursor)}
									type="button"
								>
									{remoteLoadingEarlierHost === host.hostId ? t("notify.loadingEarlier") : t("notify.loadEarlierFromHost", { host: host.label })}
								</Pressable>
							);
						})}
						{remoteEarlierError ? <div aria-live="polite" className="px-4 py-2 text-caption text-error">{remoteEarlierError}</div> : null}
					</div>
						</>
				)}
						</>
					)}
				</NotificationWorkspaceState>
				</TooltipProvider>
		</>
	);

	if (dock) {
		return (
			<>
				<span className="inline-flex shrink-0" ref={anchorRef}>
					<Tooltip>
						<TooltipTrigger asChild>{trigger}</TooltipTrigger>
						{open ? null : <TooltipContent side="top">{t("notify.title")}</TooltipContent>}
					</Tooltip>
				</span>
				{open && createPortal(<SidebarNotificationsSection>{content}</SidebarNotificationsSection>, dock)}
			</>
		);
	}

	return (
		<Popover onOpenChange={setPanelOpen} open={open}>
			{/* Keep the drawer anchored to layout bounds while the bell scales on press. */}
			<PopoverAnchor asChild>
				<span className="inline-flex shrink-0" ref={anchorRef}>
					{placement === "topbar" ? (
						<PopoverTrigger asChild>{trigger}</PopoverTrigger>
					) : (
						<Tooltip>
							<TooltipTrigger asChild>
								<PopoverTrigger asChild>{trigger}</PopoverTrigger>
							</TooltipTrigger>
							{open ? null : <TooltipContent side={placement === "rail" ? "right" : "top"}>{t("notify.title")}</TooltipContent>}
						</Tooltip>
					)}
				</span>
			</PopoverAnchor>
			<PopoverContent
				{...PANEL_POSITION[placement]}
				aria-label={t("notify.title")}
				data-notifications-panel={revamp ? "" : undefined}
				data-telemetry-surface="notifications_panel"
				className={cn(
					"flex max-h-[calc(100dvh-5rem)] w-notification-width max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0 [&_button]:transition-none [&_a]:transition-none",
					revamp ? "rounded-(--radius-overlay)" : "rounded-lg",
					placement === "footer" && "origin-bottom",
				)}
				sideOffset={6}
			>
				{content}
			</PopoverContent>
		</Popover>
	);
}

function NotificationEmpty({ icon: Icon, message }: { icon: typeof Bell; message: string }) {
	return (
		<div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
			<div className="grid size-control-xl place-items-center rounded-lg bg-surface text-muted-foreground">
				<Icon className={cn("size-icon-md", Icon === LoaderCircle && "animate-spin")} aria-hidden="true" />
			</div>
			<p className="text-control text-muted-foreground">{message}</p>
		</div>
	);
}

const NOTIFICATION_ROW_CLASS =
	"notification-row group/session-row group/nav-row relative flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring";

function NotificationTitle({ children, title, highlighted, details }: {
	children: ReactNode;
	title: string;
	highlighted: boolean;
	details: (string | null | undefined)[];
}) {
	const { boxRef, textRef } = useTitleMarquee();
	const parts = details.filter(Boolean);
	return (
		<span ref={boxRef} title={[title, ...parts].join(" · ")} className="session-title relative min-w-0 flex-1">
			<span ref={textRef} className="session-title-track">
				<span
					aria-label={title}
					className={highlighted ? "font-medium text-foreground" : "text-muted-foreground group-hover/session-row:text-foreground"}
				>
					{children}
				</span>
				{parts.map((part, index) => (
					<span key={index} className="text-xs font-normal text-muted-foreground">
						<span aria-hidden="true"> · </span>
						<span>{part}</span>
					</span>
				))}
			</span>
		</span>
	);
}

function NotificationRestore({ disabled, loading, onRestore }: {
	disabled: boolean;
	loading: boolean;
	onRestore: () => void;
}) {
	const { t } = useTranslation();
	const label = loading ? t("shell.restoringSession") : t("notify.restoreArchivedPrompt");
	return (
		<Button
			aria-label={label}
			title=""
			loading={loading}
			variant="quiet"
			size="icon-xs"
			disabled={disabled}
			onClick={(event) => {
				event.stopPropagation();
				onRestore();
			}}
			onKeyDown={(event) => event.stopPropagation()}
			type="button"
		>
			<RotateCcw aria-hidden="true" />
		</Button>
	);
}

/** The time and unread dot at the row's right edge. Hover swaps them for Clear, as the sidebar's rows do. */
function NotificationRowTrailing({
	clearDisabled,
	clearing,
	createdAt,
	onClear,
	title,
	unread,
}: {
	clearDisabled: boolean;
	clearing: boolean;
	createdAt: string;
	onClear: () => void;
	title: string;
	unread: boolean;
}) {
	const { t } = useTranslation();
	return (
		<>
			<Button
				loading={clearing}
				aria-label={t("notify.clearOne", { title })}
				title=""
				className={cn(
					"notification-row-clear peer absolute right-1 inset-y-0 my-auto",
					clearing
						? "disabled:opacity-100"
						: "pointer-events-none opacity-0 group-hover/session-row:pointer-events-auto group-hover/session-row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
				)}
				disabled={clearDisabled}
				onClick={(event) => {
					event.stopPropagation();
					onClear();
				}}
				onKeyDown={(event) => event.stopPropagation()}
				size="icon-xs"
				type="button"
				variant="quiet"
			>
				<Trash2 className="size-icon-sm" aria-hidden="true" />
			</Button>
			<span
				className={cn(
					"relative flex h-5 min-w-6 shrink-0 items-center justify-end gap-1.5",
					clearing ? "invisible" : "peer-focus-visible:invisible group-hover/session-row:invisible [@media(hover:none)]:invisible",
				)}
			>
				<time className="whitespace-nowrap text-caption tabular-nums text-muted-foreground" dateTime={createdAt}>
					{formatTimeCompact(createdAt)}
				</time>
				{unread ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-status-working" data-unread-dot="" /> : null}
			</span>
		</>
	);
}

/**
 * The whole row is the click target for live sessions. A terminated session
 * behind a `needs_input` notification is not navigable — restore is the only
 * action, since there is a paused agent to resume. PR-outcome notifications
 * (`offerRestore` false) describe finished work, so a terminated session stays
 * viewable there instead of being gated behind restore. PR titles stay a real
 * link so a PR row can open the PR without a separate icon button.
 */
const NotificationItem = memo(function NotificationItem({
	highlighted,
	notification,
	offerRestore,
	onOpenSession,
	onRestore,
	onClear,
	hostLabel,
	local,
	fromCloud,
	projectName,
	clearing,
	clearDisabled,
	restoring,
	restoreDisabled,
	sessionName,
	sessionsReady,
	terminated,
}: {
	highlighted: boolean;
	notification: NotificationDTO;
	offerRestore: boolean;
	onOpenSession: (notification: NotificationDTO) => void;
	onRestore: (notification: NotificationDTO) => void;
	onClear: (notification: NotificationDTO) => Promise<boolean>;
	hostLabel?: string;
	/** This machine's notification (a remote host's opens carry no join keys). */
	local?: boolean;
	fromCloud?: boolean;
	projectName?: string;
	clearing: boolean;
	clearDisabled: boolean;
	restoring: boolean;
	restoreDisabled: boolean;
	sessionName?: string;
	sessionsReady: boolean;
	terminated: boolean;
}) {
	const { t } = useTranslation();
	const Icon = fromCloud ? CloudFilled : notificationIcon(notification.type);
	const sessionId = notification.target.sessionId || notification.sessionId;
	const canOpenSession = Boolean(sessionId) && sessionsReady && (!terminated || !offerRestore);
	const title = notificationTitle(notification, sessionName);
	const titleLink = notificationPRTitleLink(notification, title);
	const detail = notificationDetail(notification, title, t);
	const session = detail || notificationMentions({ title, body: detail }, sessionName ?? "") ? undefined : sessionName;
	const line = [detail, hostLabel, projectName, session].filter(Boolean);
	const openRow = () => {
		if (canOpenSession) onOpenSession(notification);
	};
	const rowRef = useRef<HTMLDivElement>(null);
	useSwipeToDismiss(rowRef, () => onClear(notification), !clearDisabled, { fade: false });
	return (
		<div ref={rowRef} className="touch-pan-y select-none" role="listitem">
			<div
				className={NOTIFICATION_ROW_CLASS}
				data-marquee-ready=""
				onClick={openRow}
				onKeyDown={(event) => {
					if (!canOpenSession || event.target !== event.currentTarget) return;
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					openRow();
				}}
				role={canOpenSession ? "button" : undefined}
				tabIndex={canOpenSession ? 0 : undefined}
				title={canOpenSession ? t("notify.openSessionTitle") : undefined}
			>
				<NavRowHighlight />
				<div
					className={cn(
						"relative flex size-5 shrink-0 items-center justify-center",
						fromCloud ? "text-muted-foreground" : notificationIconClass(notification.type),
					)}
				>
					<Icon className="size-icon-sm" aria-hidden="true" />
				</div>
				<NotificationTitle title={title} highlighted={highlighted} details={line}>
					{titleLink ? (
						<>
							{titleLink.before}
							<AppLink
								aria-label={t("inspector.openPR", { number: titleLink.number })}
								className="inline-flex items-center gap-0.5 underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
								href={titleLink.url}
								onClick={(event) => {
									event.stopPropagation();
									void captureRendererEvent("ao.notifications.opened", notificationOpenedProperties(notification, "pr", "in_app", local !== false));
								}}
								rel="noopener noreferrer"
								target="_blank"
							>
								{titleLink.label}
								<ArrowUpRight aria-hidden="true" className="size-icon-xs shrink-0" strokeWidth={2} />
							</AppLink>
							{titleLink.after}
						</>
					) : (
						title
					)}
				</NotificationTitle>
				{offerRestore && sessionId ? (
					<NotificationRestore loading={restoring} disabled={restoreDisabled} onRestore={() => onRestore(notification)} />
				) : null}
				<NotificationRowTrailing
					clearDisabled={clearDisabled}
					clearing={clearing}
					createdAt={notification.createdAt}
					onClear={() => void onClear(notification)}
					title={hostLabel ? `${hostLabel}: ${title}` : title}
					unread={highlighted}
				/>
			</div>
		</div>
	);
});

const cloudRowKey = (id: string) => `cloud:${id}`;

/**
 * Cloud rows mirror NotificationItem exactly (open, restore, clear, meta line,
 * motion), plus a small cloud mark. A cloud row opens only once its session is
 * in the workspace tree; otherwise the route would have nothing to render.
 */
const CloudNotificationItem = memo(function CloudNotificationItem({
	highlighted,
	notification,
	offerRestore,
	onOpenSession,
	onRestore,
	onClear,
	projectId,
	projectName,
	clearing,
	clearDisabled,
	restoring,
	restoreDisabled,
	sessionName,
	sessionsReady,
	terminated,
}: {
	highlighted: boolean;
	notification: CloudCpNotification;
	offerRestore: boolean;
	onOpenSession: (projectId: string, sessionId: string, notification: CloudCpNotification) => void;
	onRestore: (projectId: string, sessionId: string) => void;
	onClear: (notification: CloudCpNotification) => Promise<boolean>;
	projectId?: string;
	projectName?: string;
	clearing: boolean;
	clearDisabled: boolean;
	restoring: boolean;
	restoreDisabled: boolean;
	sessionName?: string;
	sessionsReady: boolean;
	terminated: boolean;
}) {
	const { t } = useTranslation();
	const Icon = notificationIcon(notification.type);
	const sessionId = notification.sessionId ?? "";
	const canOpenSession = opensSession(notification) && Boolean(projectId) && sessionsReady && (!terminated || !offerRestore);
	const showSessionMeta = Boolean(sessionName) && !notificationMentions(notification, sessionName ?? "");
	const openRow = () => {
		if (canOpenSession && projectId) onOpenSession(projectId, sessionId, notification);
	};
	const rowRef = useRef<HTMLDivElement>(null);
	useSwipeToDismiss(rowRef, () => onClear(notification), !clearDisabled, { fade: false });
	return (
		<div ref={rowRef} className="touch-pan-y select-none" data-notification-source="cloud" role="listitem">
			<div
				className={NOTIFICATION_ROW_CLASS}
				data-marquee-ready=""
				onClick={openRow}
				onKeyDown={(event) => {
					if (!canOpenSession || event.target !== event.currentTarget) return;
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					openRow();
				}}
				role={canOpenSession ? "button" : undefined}
				tabIndex={canOpenSession ? 0 : undefined}
				title={canOpenSession ? t("notify.openSessionTitle") : undefined}
			>
				<NavRowHighlight />
				<div
					className={cn(
						"relative flex size-5 shrink-0 items-center justify-center",
						notificationIconClass(notification.type),
					)}
				>
					<Icon className="size-icon-sm" aria-hidden="true" />
				</div>
				<NotificationTitle
					title={notification.title}
					highlighted={highlighted}
					details={[notification.body, projectName, showSessionMeta ? sessionName : undefined]}
				>
					{notification.title}
				</NotificationTitle>
				<CloudMark className="relative h-5" />
				{offerRestore && sessionId && projectId ? (
					<NotificationRestore loading={restoring} disabled={restoreDisabled} onRestore={() => onRestore(projectId, sessionId)} />
				) : null}
				<NotificationRowTrailing
					clearDisabled={clearDisabled}
					clearing={clearing}
					createdAt={notification.createdAt}
					onClear={() => void onClear(notification)}
					title={notification.title}
					unread={highlighted}
				/>
			</div>
		</div>
	);
});

// The rows as they were before the Notifications revamp (lib/notifications-revamp).

/**
 * The whole row is the click target for live sessions. A terminated session
 * behind a `needs_input` notification is not navigable — restore is the only
 * action, since there is a paused agent to resume. PR-outcome notifications
 * (`offerRestore` false) describe finished work, so a terminated session stays
 * viewable there instead of being gated behind restore. PR titles stay a real
 * link so a PR row can open the PR without a separate icon button.
 */
const LegacyNotificationItem = memo(function LegacyNotificationItem({
	highlighted,
	notification,
	offerRestore,
	onOpenSession,
	onRestore,
	onClear,
	hostLabel,
	local,
	fromCloud,
	projectName,
	clearing,
	clearDisabled,
	restoring,
	restoreDisabled,
	sessionName,
	sessionsReady,
	terminated,
}: {
	highlighted: boolean;
	notification: NotificationDTO;
	offerRestore: boolean;
	onOpenSession: (notification: NotificationDTO) => void;
	onRestore: (notification: NotificationDTO) => void;
	onClear: (notification: NotificationDTO) => Promise<boolean>;
	hostLabel?: string;
	/** This machine's notification (a remote host's opens carry no join keys). */
	local?: boolean;
	fromCloud?: boolean;
	projectName?: string;
	clearing: boolean;
	clearDisabled: boolean;
	restoring: boolean;
	restoreDisabled: boolean;
	sessionName?: string;
	sessionsReady: boolean;
	terminated: boolean;
}) {
	const { t } = useTranslation();
	const Icon = fromCloud ? CloudFilled : notificationIcon(notification.type);
	const sessionId = notification.target.sessionId || notification.sessionId;
	const canOpenSession = Boolean(sessionId) && sessionsReady && (!terminated || !offerRestore);
	const copy = notificationCopy(notification, sessionName);
	const titleLink = notificationPRTitleLink(notification, copy.title);
	const showSessionMeta = Boolean(sessionName) && !notificationMentions(copy, sessionName ?? "");
	const openRow = () => {
		if (canOpenSession) onOpenSession(notification);
	};
	const rowRef = useRef<HTMLDivElement>(null);
	useSwipeToDismiss(rowRef, () => onClear(notification), !clearDisabled);
	return (
		<div ref={rowRef} className="touch-pan-y select-none border-b border-border last:border-b-0" role="listitem">
			<div
				className={cn(
					"group grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2.5 pl-3.5 pr-3 py-3 text-left transition-none hover:bg-interactive-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
					highlighted && "bg-interactive-hover",
					canOpenSession && "active:bg-interactive-active",
				)}
				onClick={openRow}
				onKeyDown={(event) => {
					if (!canOpenSession || event.target !== event.currentTarget) return;
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					openRow();
				}}
				role={canOpenSession ? "button" : undefined}
				tabIndex={canOpenSession ? 0 : undefined}
				// Row actions set title="" so this native tooltip does not show over them.
				title={canOpenSession ? t("notify.openSessionTitle") : undefined}
			>
				<div
					className={cn(
						"flex h-5 shrink-0 items-center justify-center",
						fromCloud ? "text-muted-foreground" : notificationIconClass(notification.type),
					)}
				>
					<Icon className="size-icon-md" aria-hidden="true" />
				</div>
				<div className="min-w-0">
					<div className="flex min-h-5 items-start">
						<span
							aria-label={copy.title}
							className={cn(
								"min-w-0 break-words text-control leading-5 text-foreground",
								highlighted && "font-medium",
							)}
						>
							{titleLink ? (
								<>
									{titleLink.before}
									<AppLink
										aria-label={t("inspector.openPR", { number: titleLink.number })}
										className="inline-flex items-center gap-0.5 underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
										href={titleLink.url}
										onClick={(event) => {
											event.stopPropagation();
											void captureRendererEvent("ao.notifications.opened", notificationOpenedProperties(notification, "pr", "in_app", local !== false));
										}}
										rel="noopener noreferrer"
										target="_blank"
									>
										{titleLink.label}
										<ArrowUpRight aria-hidden="true" className="size-icon-xs shrink-0" strokeWidth={2} />
									</AppLink>
									{titleLink.after}
								</>
							) : (
								copy.title
							)}
						</span>
					</div>
					{copy.body ? (
						<p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
							{copy.body}
						</p>
					) : null}
					{hostLabel || projectName || showSessionMeta || (offerRestore && sessionId) ? (
						<div className="mt-2 flex min-w-0 flex-col items-start gap-1.5">
						{hostLabel || projectName || showSessionMeta ? (
							<p className="flex min-w-0 max-w-full items-center gap-1.5 text-caption leading-4 text-muted-foreground">
								{hostLabel ? <span className="shrink-0 font-medium text-muted-foreground">{hostLabel}</span> : null}
								{hostLabel && (projectName || showSessionMeta) ? <span aria-hidden="true">·</span> : null}
								{projectName ? (
									<span className="truncate font-medium text-muted-foreground">{projectName}</span>
								) : null}
								{projectName && showSessionMeta ? <span aria-hidden="true">·</span> : null}
								{showSessionMeta ? <span className="truncate">{sessionName}</span> : null}
							</p>
						) : null}
						{offerRestore && sessionId ? (
							<Button
								loading={restoring}
								title=""
								className="min-h-6 max-w-full gap-1.5 whitespace-normal text-left text-muted-foreground"
								variant="link"
								disabled={restoreDisabled}
								onClick={(event) => {
									event.stopPropagation();
									onRestore(notification);
								}}
								onKeyDown={(event) => event.stopPropagation()}
								type="button"
							>
								<span className="text-caption leading-snug">{restoring ? t("shell.restoringSession") : t("notify.restoreArchivedPrompt")}</span>
							</Button>
						) : null}
						</div>
					) : null}
				</div>
				<div className="flex min-w-14 shrink-0 flex-col items-end gap-1">
					<time className="flex h-5 items-center whitespace-nowrap text-caption tabular-nums text-muted-foreground" dateTime={notification.createdAt}>
						{formatTimeCompact(notification.createdAt)}
					</time>
					<div className="flex items-center gap-0.5">

					<Button
						loading={clearing}
						aria-label={t("notify.clearOne", { title: hostLabel ? `${hostLabel}: ${copy.title}` : copy.title })}
						title=""
						className={cn(
							"size-notification-icon",
							clearing
								? "opacity-100 disabled:opacity-100"
								: "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
						)}
						disabled={clearDisabled}
						onClick={(event) => {
							event.stopPropagation();
							void onClear(notification);
						}}
						onKeyDown={(event) => event.stopPropagation()}
						size="none"
						type="button"
						variant="quiet"
					>
						<X className="size-icon-sm" aria-hidden="true" />
					</Button>
					</div>
				</div>
			</div>
		</div>
	);
});

/**
 * Cloud rows mirror LegacyNotificationItem exactly (open, restore, clear, meta line,
 * motion), plus a small cloud mark. A cloud row opens only once its session is
 * in the workspace tree; otherwise the route would have nothing to render.
 */
const LegacyCloudNotificationItem = memo(function LegacyCloudNotificationItem({
	highlighted,
	notification,
	offerRestore,
	onOpenSession,
	onRestore,
	onClear,
	projectId,
	projectName,
	clearing,
	clearDisabled,
	restoring,
	restoreDisabled,
	sessionName,
	sessionsReady,
	terminated,
}: {
	highlighted: boolean;
	notification: CloudCpNotification;
	offerRestore: boolean;
	onOpenSession: (projectId: string, sessionId: string, notification: CloudCpNotification) => void;
	onRestore: (projectId: string, sessionId: string) => void;
	onClear: (notification: CloudCpNotification) => Promise<boolean>;
	projectId?: string;
	projectName?: string;
	clearing: boolean;
	clearDisabled: boolean;
	restoring: boolean;
	restoreDisabled: boolean;
	sessionName?: string;
	sessionsReady: boolean;
	terminated: boolean;
}) {
	const { t } = useTranslation();
	const Icon = notificationIcon(notification.type);
	const sessionId = notification.sessionId ?? "";
	const canOpenSession = opensSession(notification) && Boolean(projectId) && sessionsReady && (!terminated || !offerRestore);
	const showSessionMeta = Boolean(sessionName) && !notificationMentions(notification, sessionName ?? "");
	const openRow = () => {
		if (canOpenSession && projectId) onOpenSession(projectId, sessionId, notification);
	};
	const rowRef = useRef<HTMLDivElement>(null);
	useSwipeToDismiss(rowRef, () => onClear(notification), !clearDisabled);
	return (
		<div ref={rowRef} className="touch-pan-y select-none border-b border-border last:border-b-0" data-notification-source="cloud" role="listitem">
			<div
				className={cn(
					"group grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2.5 pl-3.5 pr-3 py-3 text-left transition-none hover:bg-interactive-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
					highlighted && "bg-interactive-hover",
					canOpenSession && "active:bg-interactive-active",
				)}
				onClick={openRow}
				onKeyDown={(event) => {
					if (!canOpenSession || event.target !== event.currentTarget) return;
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					openRow();
				}}
				role={canOpenSession ? "button" : undefined}
				tabIndex={canOpenSession ? 0 : undefined}
				// Row actions set title="" so this native tooltip does not show over them.
				title={canOpenSession ? t("notify.openSessionTitle") : undefined}
			>
				<div
					className={cn(
						"flex h-5 shrink-0 items-center justify-center",
						notificationIconClass(notification.type),
					)}
				>
					<Icon className="size-icon-md" aria-hidden="true" />
				</div>
				<div className="min-w-0">
					<div className="flex min-h-5 items-start gap-1.5">
						<span
							aria-label={notification.title}
							className={cn(
								"min-w-0 break-words text-control leading-5 text-foreground",
								highlighted && "font-medium",
							)}
						>
							{notification.title}
						</span>
						<CloudMark className="h-5" />
					</div>
					{notification.body ? (
						<p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
							{notification.body}
						</p>
					) : null}
					{projectName || showSessionMeta || (offerRestore && sessionId && projectId) ? (
						<div className="mt-2 flex min-w-0 flex-col items-start gap-1.5">
						{projectName || showSessionMeta ? (
							<p className="flex min-w-0 max-w-full items-center gap-1.5 text-caption leading-4 text-muted-foreground">
								{projectName ? (
									<span className="truncate font-medium text-muted-foreground">{projectName}</span>
								) : null}
								{projectName && showSessionMeta ? <span aria-hidden="true">·</span> : null}
								{showSessionMeta ? <span className="truncate">{sessionName}</span> : null}
							</p>
						) : null}
						{offerRestore && sessionId && projectId ? (
							<Button
								loading={restoring}
								title=""
								className="min-h-6 max-w-full gap-1.5 whitespace-normal text-left text-muted-foreground"
								variant="link"
								disabled={restoreDisabled}
								onClick={(event) => {
									event.stopPropagation();
									onRestore(projectId, sessionId);
								}}
								onKeyDown={(event) => event.stopPropagation()}
								type="button"
							>
								<span className="text-caption leading-snug">{restoring ? t("shell.restoringSession") : t("notify.restoreArchivedPrompt")}</span>
							</Button>
						) : null}
						</div>
					) : null}
				</div>
				<div className="flex min-w-14 shrink-0 flex-col items-end gap-1">
					<time className="flex h-5 items-center whitespace-nowrap text-caption tabular-nums text-muted-foreground" dateTime={notification.createdAt}>
						{formatTimeCompact(notification.createdAt)}
					</time>
					<div className="flex items-center gap-0.5">

					<Button
						loading={clearing}
						aria-label={t("notify.clearOne", { title: notification.title })}
						title=""
						className={cn(
							"size-notification-icon",
							clearing
								? "opacity-100 disabled:opacity-100"
								: "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
						)}
						disabled={clearDisabled}
						onClick={(event) => {
							event.stopPropagation();
							void onClear(notification);
						}}
						onKeyDown={(event) => event.stopPropagation()}
						size="none"
						type="button"
						variant="quiet"
					>
						<X className="size-icon-sm" aria-hidden="true" />
					</Button>
					</div>
				</div>
			</div>
		</div>
	);
});

function notificationCopy(notification: NotificationDTO, sessionName?: string): NotificationCopy {
	if (notification.type !== "ready_to_merge") {
		return { title: notification.title, body: notification.body };
	}

	const session = sessionName?.trim();
	if (!session) {
		return { title: notification.title, body: notification.body };
	}

	const legacySessionTitle = `${session} is ready to merge`;
	const title =
		notification.title.trim().toLocaleLowerCase() === legacySessionTitle.toLocaleLowerCase()
			? readyNotificationFallbackTitle(notification)
			: notification.title;

	return {
		title,
		body: `PR from session ${session} is ready to merge. CI passed with no blocking review feedback.`,
	};
}

type NotificationCopy = Pick<NotificationDTO, "body" | "title">;

function notificationPRTitleLink(
	notification: NotificationDTO,
	title: string,
): { after: string; before: string; label: string; number: string; url: string } | null {
	const url = notification.target.kind === "pr" ? notification.target.prUrl : notification.prUrl;
	if (!url) return null;
	const match = /\bPR\s*#(\d+)\b/i.exec(title);
	if (!match || match.index === undefined) return null;
	return {
		before: title.slice(0, match.index),
		label: match[0],
		number: match[1],
		after: title.slice(match.index + match[0].length),
		url,
	};
}

function notificationTitle(notification: NotificationDTO, sessionName?: string): string {
	const session = sessionName?.trim();
	if (notification.type !== "ready_to_merge" || !session) return notification.title;
	const legacySessionTitle = `${session} is ready to merge`;
	return notification.title.trim().toLocaleLowerCase() === legacySessionTitle.toLocaleLowerCase()
		? readyNotificationFallbackTitle(notification)
		: notification.title;
}

/** The daemon's stock sentences that only repeat the title. */
const REDUNDANT_BODIES = new Set([
	"Your agent is waiting on you to continue.",
	"The pull request was merged.",
	"Closed without merging. Reopen it if this wasn't intended.",
	"Orchestrator finished reviewing this pull request and found changes to address.",
]);

/** What the body adds to the title: a PR's name, an outcome or an agent's request, else nothing. */
function notificationDetail(notification: NotificationDTO, title: string, t: TFunction): string {
	const body = notification.body.trim();
	if (REDUNDANT_BODIES.has(body)) return "";
	switch (notification.type) {
		case "ready_to_merge":
			return /ready to merge/i.test(title) ? "" : t("pr.card.readyToMerge");
		case "pr_merged":
			return body.replace(/ (?:is now on \S+|was merged)\.$/, "");
		case "pr_closed_unmerged":
			return body.replace(/ was closed without merging\. Reopen it if this wasn't intended\.$/, "");
		case "review_completed":
			return body === "Orchestrator finished reviewing this pull request and approved it." ? t("pr.review.approved") : body;
		default:
			return body;
	}
}

function readyNotificationFallbackTitle(notification: NotificationDTO): string {
	const titleNumber = notification.title.match(/\bPR\s*#(\d+)\b/i)?.[1];
	const urlNumber = notification.prUrl.match(/\/pull\/(\d+)(?:\/|$)/)?.[1];
	const number = titleNumber ?? urlNumber;
	return number ? `PR #${number} is ready to merge` : "Pull request is ready to merge";
}

function notificationMentions(notification: NotificationCopy, value: string): boolean {
	const needle = value.trim().toLocaleLowerCase();
	if (!needle) return false;
	return `${notification.title}\n${notification.body}`.toLocaleLowerCase().includes(needle);
}

function notificationIcon(type: string) {
	switch (type) {
		case "mentioned":
			return AtSign;
		case "aside_reply":
		case "orchestrator_message":
			return MessageSquare;
		case "needs_input":
			return MessageSquareDot;
		case "review_feedback":
		case "review_changes_requested":
			return MessageSquareDiff;
		case "review_completed":
			return CheckCheck;
		case "ready_to_merge":
			return GitPullRequestArrow;
		case "agent_failed":
			return CircleAlert;
		case "agent_completed":
		case "turn_finished":
			return CheckCheck;
		case "pr_opened":
			return GitPullRequest;
		case "pr_merged":
			return GitMerge;
		case "pr_closed_unmerged":
			return GitPullRequestClosed;
		case "automation_run_completed":
		case "automation_run_failed":
		case "automation_run_skipped":
			return CalendarClock;
		case "share_left":
			return LogOut;
		case "share_reinvited":
		case "session_access_requested":
		case "session_access_granted":
		case "session_access_declined":
		case "write_access_requested":
		case "write_access_approved":
		case "write_access_declined":
			return UserPlus;
		default:
			return Bell;
	}
}

// Match the semantic status colors used by the board and inspector.
function notificationIconClass(type: string): string {
	switch (type) {
		case "mentioned":
			return "text-status-needs-you";
		case "aside_reply":
		case "orchestrator_message":
			return "text-status-working";
		case "needs_input":
		case "review_feedback":
		case "review_changes_requested":
			return "text-warning";
		case "agent_failed":
			return "text-error";
		case "agent_completed":
		case "turn_finished":
		case "pr_opened":
		case "ready_to_merge":
		case "review_completed":
			return "text-success";
		case "pr_merged":
			return "text-[var(--color-status-merged)]";
		case "pr_closed_unmerged":
		case "automation_run_failed":
			return "text-error";
		case "automation_run_completed":
			return "text-success";
		case "automation_run_skipped":
			return "text-warning";
		default:
			return "text-muted-foreground";
	}
}
