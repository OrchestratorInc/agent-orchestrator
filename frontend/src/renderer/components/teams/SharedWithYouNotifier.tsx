import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useTeamsEnabled } from "../../hooks/useTeamsEnabled";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { isSourceAllowed } from "../../lib/notification-preferences";
import { useNotificationPreferencesStore } from "../../stores/notification-preferences-store";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceShareSource, WorkspaceSummary } from "../../types/workspace";

const STORAGE_PREFIX = "ao.cloud.seenShares.v1:";
const MAX_TOASTS = 3;
/** The sidebar's shared-projects query (useSharedCloudWorkspacesQuery), watched rather than run again. */
const SHARED_WORKSPACES_KEY = "cloud-shared-workspaces";

const ANNOUNCED_FOR_MS = 60_000;
const announcedAt = new Map<string, number>();

const announcedKey = (baseUrl: string, userId: string, projectId: string, sessionId = "") => JSON.stringify([baseUrl, userId, projectId, sessionId]);

/** Whether this person was just told here that the session, or its whole project, was shared with them. */
export function shareJustAnnounced(baseUrl: string, userId: string, projectId: string, sessionId: string): boolean {
	return [sessionId, ""].some((id) => Date.now() - (announcedAt.get(announcedKey(baseUrl, userId, projectId, id)) ?? 0) < ANNOUNCED_FOR_MS);
}

type ShareArrival = { key: string; workspace: WorkspaceSummary; sessionId?: string; source: WorkspaceShareSource };

/** Every share in the list, one per project or session, keyed by its grant. */
export function shareArrivals(workspaces: WorkspaceSummary[]): ShareArrival[] {
	const arrivals: ShareArrival[] = [];
	for (const workspace of workspaces) {
		const share = workspace.shared;
		if (!share) continue;
		if (share.wholeProject) arrivals.push({ key: `${workspace.id}:project:${share.wholeProject.grantId ?? ""}`, workspace, source: share.wholeProject });
		for (const [sessionId, source] of Object.entries(share.sessions ?? {})) {
			arrivals.push({ key: `${workspace.id}:${sessionId}:${source.grantId ?? ""}`, workspace, sessionId, source });
		}
	}
	return arrivals;
}

function readSeen(storageKey: string): Set<string> | null {
	try {
		const raw = window.localStorage.getItem(storageKey);
		return raw ? new Set(JSON.parse(raw) as string[]) : null;
	} catch {
		return null;
	}
}

function writeSeen(storageKey: string, keys: Iterable<string>) {
	try {
		window.localStorage.setItem(storageKey, JSON.stringify([...keys].slice(-2000)));
	} catch {
		// A full or blocked store only means a share may be announced again.
	}
}

/**
 * Says once when someone shares a session or project with this person while
 * AO is open, with a way to open it. The first list after signing in is
 * remembered silently, so nothing old is announced, and a link the person
 * redeemed themselves is never announced.
 */
export function SharedWithYouNotifier() {
	const { t } = useTranslation();
	const { baseUrl, userId, ready } = useCloudCp();
	// Shares from people and teams are part of Teams: a build without it
	// announces nothing (and keeps no record, so turning Teams on later
	// starts silently, as at sign-in).
	const teams = useTeamsEnabled();
	const queryClient = useQueryClient();
	const navigateToSession = useNavigateToSession();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const navigateRef = useRef(navigateToSession);
	navigateRef.current = navigateToSession;
	const preferencesLoaded = useNotificationPreferencesStore((state) => state.loaded);

	useEffect(() => {
		if (!teams || !ready || !userId) return;
		const storageKey = `${STORAGE_PREFIX}${baseUrl}:${userId}`;
		const announce = (workspaces: WorkspaceSummary[]) => {
			const arrivals = shareArrivals(workspaces);
			const seen = readSeen(storageKey);
			if (seen === null) {
				writeSeen(storageKey, arrivals.map((arrival) => arrival.key));
				return;
			}
			const fresh = arrivals.filter((arrival) => !seen.has(arrival.key));
			if (fresh.length === 0) return;
			// Until the saved preferences load, a share waits: they decide whether it is announced.
			const device = useNotificationPreferencesStore.getState();
			if (!device.loaded) return;
			// A link the person opened themselves isn't news to them; only a
			// share someone else made (directly or through a team) is announced.
			// While this device's notifications, or its Cloud machine, are off
			// (Settings > Notifications), a share is only remembered: it is not announced
			// then or later, as an OS alert missed while off is not replayed.
			const quiet = !isSourceAllowed(device, "cloud");
			const announced = quiet ? [] : fresh.filter((arrival) => arrival.source.source === "direct" || arrival.source.source === "team");
			for (const arrival of announced.slice(0, MAX_TOASTS)) {
				const session = arrival.sessionId ? arrival.workspace.sessions.find((candidate) => candidate.id === arrival.sessionId) : undefined;
				const target = session ?? arrival.workspace.sessions.find((candidate) => candidate.kind === "orchestrator") ?? arrival.workspace.sessions[0];
				const name = arrival.source.byName || t("teams.someone");
				const thing = session?.title || arrival.workspace.name;
				const title = arrival.source.viaTeamName
					? t("teams.sharedToastViaTeam", { name, thing, team: arrival.source.viaTeamName })
					: t("teams.sharedToastWithYou", { name, thing });
				announcedAt.set(announcedKey(baseUrl, userId, arrival.workspace.id, arrival.sessionId), Date.now());
				showGlobalToast(title, undefined, {
					durationMs: 10_000,
					dedupeKey: `shared-${arrival.key}`,
					...(target ? { action: { label: t("teams.open"), run: () => navigateRef.current(arrival.workspace.id, target.id) } } : {}),
				});
			}
			writeSeen(storageKey, [...seen, ...fresh.map((arrival) => arrival.key)]);
		};
		const matches = (key: readonly unknown[]) => key[0] === SHARED_WORKSPACES_KEY && key[1] === baseUrl && key[2] === userId;
		const cache = queryClient.getQueryCache();
		for (const query of cache.findAll({ predicate: (query) => matches(query.queryKey) })) {
			const data = query.state.data as WorkspaceSummary[] | undefined;
			if (data) announce(data);
		}
		return cache.subscribe((event) => {
			if (event.type !== "updated" || event.action.type !== "success" || !matches(event.query.queryKey)) return;
			const data = event.query.state.data as WorkspaceSummary[] | undefined;
			if (data) announce(data);
		});
	}, [baseUrl, preferencesLoaded, queryClient, ready, showGlobalToast, t, teams, userId]);

	return null;
}
