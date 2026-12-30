import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useCloudSession } from "../lib/cloud-session";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { composeSidebar, keepOnlySidebarSnapshot, publishSavedRows, readSidebarSnapshot, refreshInPlace, savedSidebarScope, sidebarScope, writeSidebarSnapshot, type SidebarLists, type SourceState } from "../lib/sidebar-snapshot";
import type { WorkspaceSummary } from "../types/workspace";
import { applyOptimisticProjectRemovals, optimisticProjectRemovalsVersion, subscribeOptimisticProjectRemovals } from "./optimistic-project-removals";
import { useOptimisticRenamesVersion } from "./optimistic-renames";
import { applyOptimisticSessionKills, optimisticSessionKillsVersion, subscribeOptimisticSessionKills } from "./optimistic-session-kills";
import { applyOptimisticSessionTitles } from "./optimistic-session-titles";
import type { RemoteHost } from "./useRemoteHosts";
import { foldersToSave, showSavedFolders, useFoldersPending } from "./useSessionFolders";
import { useSettings } from "./useSettings";
import type { CloudSources } from "./useWorkspaceQuery";

/** How long the first list waits for a source that has not answered. */
export const SIDEBAR_WAIT_MS = 3_000;
const SAVE_DELAY_MS = 1_000;
const NO_WORKSPACES: WorkspaceSummary[] = [];
const NO_HOST_IDS: readonly string[] = [];

/** A source whose rows are missing or saved ones: still being read, or not answering. */
export type SidebarSourceNotice = { hostId?: string; label?: string; error?: unknown; state: "pending" | "failed" };

type SidebarInput = {
	/** This computer's and the Cloud's projects; undefined until this computer's are read. */
	workspaces: WorkspaceSummary[] | undefined;
	/** This computer's list could not be read. */
	localFailed?: boolean;
	cloudSources: CloudSources | undefined;
	remoteWorkspaces: WorkspaceSummary[] | undefined;
	remoteHosts: RemoteHost[];
	remoteHostsSettled: boolean;
	remoteLoadedProjectHostIds?: readonly string[];
	remoteLoadedSessionHostIds?: readonly string[];
	remoteFailedHostIds?: readonly string[];
};

function localShape(workspaces: readonly WorkspaceSummary[]): string {
	return JSON.stringify(workspaces.filter((workspace) => workspace.kind !== "cloud").map((workspace) => [
		workspace.id, workspace.sessions.map((session) => [session.id, session.isPinned, session.isTerminated, session.title]),
	]));
}

/**
 * What the sidebar lists. At start it is the list this account last saw, or
 * nothing yet (`loading`), until every source has answered or SIDEBAR_WAIT_MS
 * passed; then all changes land in one step. A source that is later than that
 * keeps its saved rows and lands in one step of its own.
 */
export function useSidebarLists(input: SidebarInput) {
	const { cloudSources, remoteHosts, remoteHostsSettled, remoteLoadedProjectHostIds, remoteLoadedSessionHostIds, remoteFailedHostIds } = input;
	const localReady = input.workspaces !== undefined;
	const localFailed = !localReady && input.localFailed === true;
	const localSettled = localReady || localFailed;
	const live = useMemo<SidebarLists>(
		() => ({ workspaces: input.workspaces ?? NO_WORKSPACES, remoteWorkspaces: input.remoteWorkspaces ?? NO_WORKSPACES }),
		[input.workspaces, input.remoteWorkspaces],
	);
	const { status, session } = useCloudSession();
	const { settings, error: settingsError } = useSettings();
	const userId = session?.user.id ?? "";
	const readScope = status === "loading" || (status === "authenticated" && !settings) ? undefined : sidebarScope(settings?.cloudControlPlaneUrl ?? "", userId);
	// The daemon says which environment it uses; until it does, this account's saved list shows.
	const guessedScope = useMemo(() => (status === "authenticated" ? savedSidebarScope(userId) : undefined), [status, userId]);
	const scope = readScope ?? guessedScope;
	const saved = useMemo(() => {
		const snapshot = scope === undefined ? undefined : readSidebarSnapshot(scope);
		if (snapshot?.folders) showSavedFolders(snapshot.folders);
		return snapshot;
	}, [scope]);

	const lastUserId = useRef(userId);
	const switchedAccount = useRef(false);
	if (lastUserId.current !== userId) {
		switchedAccount.current = Boolean(lastUserId.current && userId);
		lastUserId.current = userId;
	}
	const cloudState = status === "loading" ? "pending" : status === "unauthenticated" ? "ready" : cloudSources?.own ?? "ready";
	const sharedState = status === "loading" ? "pending" : status === "unauthenticated" ? "ready" : cloudSources?.shared ?? "ready";
	if (cloudState === "pending") switchedAccount.current = false;
	const otherAccount = switchedAccount.current;

	const states = useMemo(() => {
		// The Cloud projects are listed only together with this computer's.
		const withLocal = (state: SourceState) => (state === "ready" && !localReady ? "pending" : state);
		const next = new Map<string, SourceState>([
			["local", localReady ? "ready" : localFailed ? "failed" : "pending"],
			["cloud", otherAccount ? "pending" : withLocal(cloudState)],
			["shared", withLocal(sharedState)],
		]);
		const listed = new Map(remoteHosts.map((host) => [host.hostId, host]));
		for (const hostId of new Set([...listed.keys(), ...(saved?.hosts ?? []).map((host) => host.hostId)])) {
			const host = listed.get(hostId);
			next.set(`host:${hostId}`, !host ? (remoteHostsSettled ? "ready" : "pending")
				: host.status === "offline" || remoteFailedHostIds?.includes(hostId) ? "failed"
				: remoteLoadedProjectHostIds?.includes(hostId) && remoteLoadedSessionHostIds?.includes(hostId) ? "ready" : "pending");
		}
		return next;
	}, [cloudState, localFailed, localReady, otherAccount, remoteFailedHostIds, remoteHosts, remoteHostsSettled, remoteLoadedProjectHostIds, remoteLoadedSessionHostIds, saved, sharedState]);

	const answered = useRef<{ scope: string | undefined; sources: Set<string> }>({ scope, sources: new Set() });
	if (answered.current.scope !== scope) answered.current = { scope, sources: new Set() };
	for (const [source, state] of states) if (state === "ready") answered.current.sources.add(source);

	const [waited, setWaited] = useState(false);
	useEffect(() => {
		if (!localSettled) return;
		const timer = setTimeout(() => setWaited(true), SIDEBAR_WAIT_MS);
		return () => clearTimeout(timer);
	}, [localSettled]);
	// An account's own and shared projects land together, also after a sign-in while the app runs.
	const [cloudWaitedScope, setCloudWaitedScope] = useState<string>();
	useEffect(() => {
		if (readScope === undefined) return;
		const timer = setTimeout(() => setCloudWaitedScope(readScope), SIDEBAR_WAIT_MS);
		return () => {
			clearTimeout(timer);
			setCloudWaitedScope(undefined);
		};
	}, [readScope]);
	const cloudHeld = cloudWaitedScope !== scope && (states.get("cloud") === "pending" || states.get("shared") === "pending");
	const settingsRead = usesPreviewWorkspaceData || settings !== undefined || settingsError !== undefined;
	const foldersPending = useFoldersPending(remoteLoadedProjectHostIds ?? NO_HOST_IDS);
	const allAnswered = settingsRead && remoteHostsSettled && !foldersPending && [...states.values()].every((state) => state !== "pending");
	const released = useRef(false);
	const firstLocal = useRef<string | undefined>(undefined);
	const shape = useMemo(() => (localReady && !released.current ? localShape(live.workspaces) : undefined), [live.workspaces, localReady]);
	if (!released.current && localSettled) {
		firstLocal.current ??= shape;
		// Something the person did here (a pin, an archive, a new session) shows at once.
		const localChanged = saved !== undefined && shape !== undefined && firstLocal.current !== shape;
		if (waited || allAnswered || localChanged) released.current = true;
	}
	const shown = released.current;

	const removals = useSyncExternalStore(subscribeOptimisticProjectRemovals, optimisticProjectRemovalsVersion);
	const kills = useSyncExternalStore(subscribeOptimisticSessionKills, optimisticSessionKillsVersion);
	const renames = useOptimisticRenamesVersion();
	const lists = useMemo<SidebarLists>(() => {
		const stateOf = (source: string) => cloudHeld && (source === "cloud" || source === "shared") ? "pending" : (answered.current.sources.has(source) ? "ready" : states.get(source) ?? "ready");
		const composed = shown ? composeSidebar(live, saved, stateOf)
			: { workspaces: refreshInPlace(saved?.workspaces ?? NO_WORKSPACES, live.workspaces), remoteWorkspaces: refreshInPlace(saved?.remoteWorkspaces ?? NO_WORKSPACES, live.remoteWorkspaces) };
		const withPendingChanges = (rows: WorkspaceSummary[]) => {
			const kept = applyOptimisticProjectRemovals(rows);
			return applyOptimisticSessionTitles(applyOptimisticSessionKills(kept) ?? kept);
		};
		return { workspaces: withPendingChanges(composed.workspaces), remoteWorkspaces: withPendingChanges(composed.remoteWorkspaces) };
		// The versions stand for the pending removals, archives and renames read outside React.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [cloudHeld, kills, live, removals, renames, saved, shown, states]);

	const hosts = useMemo(
		() => !saved || (shown && (remoteHosts.length > 0 || remoteHostsSettled)) ? remoteHosts
			: saved.hosts.map((host): RemoteHost => remoteHosts.find((now) => now.hostId === host.hostId) ?? { ...host, status: "connecting" }),
		[remoteHosts, remoteHostsSettled, saved, shown],
	);

	useLayoutEffect(() => {
		publishSavedRows(scope, saved, live, (source) => {
			const state = states.get(source) ?? "ready";
			if (state === "ready" && cloudHeld && (source === "cloud" || source === "shared")) return "pending";
			return localFailed && (source === "local" || (state === "pending" && (source === "cloud" || source === "shared"))) ? "unread" : state;
		}, !shown && saved !== undefined);
	}, [cloudHeld, live, localFailed, saved, scope, shown, states]);

	const latest = useRef<(() => void) | undefined>(undefined);
	latest.current = readScope !== undefined && shown && settingsRead && !otherAccount && !cloudHeld
		? () => writeSidebarSnapshot(readScope, { ...lists, hosts: hosts.map(({ hostId, label, url }) => ({ hostId, label, url })), folders: foldersToSave(hosts.map((host) => host.hostId), lists.workspaces) })
		: undefined;
	useEffect(() => {
		if (readScope !== undefined) keepOnlySidebarSnapshot(readScope);
	}, [readScope]);
	useEffect(() => {
		if (!shown) return;
		const timer = setTimeout(() => latest.current?.(), SAVE_DELAY_MS);
		return () => clearTimeout(timer);
	}, [hosts, lists, readScope, shown]);
	useEffect(() => {
		const save = () => latest.current?.();
		window.addEventListener("pagehide", save);
		return () => window.removeEventListener("pagehide", save);
	}, []);

	const cloudError = cloudSources?.error;
	const notices = useMemo(() => {
		if (!shown) return [];
		const found: SidebarSourceNotice[] = [];
		const cloud = [states.get("cloud"), states.get("shared")];
		if (cloud.includes("failed")) found.push({ error: cloudError, state: "failed" });
		else if (cloud.includes("pending")) found.push({ state: "pending" });
		for (const host of hosts) {
			const state = states.get(`host:${host.hostId}`);
			if (state === "failed" || state === "pending") found.push({ hostId: host.hostId, label: host.label, state });
		}
		return found;
	}, [cloudError, hosts, shown, states]);

	return { ...lists, remoteHosts: hosts, loading: !shown && !saved, saved: saved !== undefined, notices };
}

const ShownWorkspacesContext = createContext<WorkspaceSummary[] | undefined>(undefined);
export const ShownWorkspacesProvider = ShownWorkspacesContext.Provider;

/** This computer's and the Cloud's projects as the sidebar shows them, so a page changes in the same step; undefined outside the shell. */
export function useShownWorkspaces(): WorkspaceSummary[] | undefined {
	return useContext(ShownWorkspacesContext);
}
