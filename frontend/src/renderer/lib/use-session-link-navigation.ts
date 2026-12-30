import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useRestoreSession } from "../hooks/useRestoreSession";
import { cachedRemoteWorkspaces, cloudProjectsQueryKey, sharedCloudWorkspacesQueryKey, useCloudProjectsQuery, useCloudSessionsQuery, remoteWorkspaceQueryKey, toCloudWorkspace, useWorkspaceQuery, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useUiStore } from "../stores/ui-store";
import { machineIdQueryOptions } from "../hooks/useHostMove";
import { connectedHost } from "./host-clients";
import { LOCAL_HOST } from "./hosts";
import { appI18n } from "../i18n/instance";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { anchorSpells, currentSettingsNavigation, missingAnchorNotice, parseAppLink, planAppLink, revealAnchor, type AppLinkProject, type AppLinkTarget } from "./app-links";
import { OpenSessionInPanel } from "./bot-navigation";
import { projectNavigateTarget, useNavigateToSession } from "./navigate-to-session";
import { artifactLink, CLOUD_LINK_HOST, parseArtifactLink, parseSessionLink, resolveSessionLink, sessionLink } from "./session-links";
import type { SessionOpenOptions } from "./session-panel";

export const SessionLinkFallbackContext = createContext<{ open: (url: string, cloudProject: boolean) => void; cancel: () => void } | null>(null);

export type SessionLinkSource = {
	ready: boolean;
	isLoading: boolean;
	isError: boolean;
	workspaces: WorkspaceSummary[];
};

function useLocalLinkSource(_hostId: string): SessionLinkSource {
	const query = useWorkspaceQuery({ includeCloud: false });
	return { ready: query.isSuccess, isLoading: query.isLoading, isError: query.isError, workspaces: query.data ?? [] };
}

function useCloudLinkSource(_hostId: string): SessionLinkSource {
	const projects = useCloudProjectsQuery();
	const sessions = useCloudSessionsQuery();
	const { org, ready: orgReady } = useCloudOrg();
	const workspaces = useMemo(() => {
		if (!org?.id) return [];
		return (projects.data ?? []).map((project) => toCloudWorkspace(project, sessions.data ?? [], org.id));
	}, [org?.id, projects.data, sessions.data]);
	return {
		ready: orgReady && Boolean(org?.id) && projects.isSuccess && sessions.isSuccess,
		// Signed out means the source is absent, not that it is on its way.
		isLoading: orgReady && (projects.isLoading || sessions.isLoading),
		isError: projects.isError || sessions.isError,
		workspaces,
	};
}

function useRemoteLinkSource(hostId: string): SessionLinkSource {
	const queryClient = useQueryClient();
	const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient]);
	const state = useSyncExternalStore(
		subscribe,
		() => queryClient.getQueryState<WorkspaceSummary[]>(remoteWorkspaceQueryKey(hostId)),
	);
	return {
		ready: state?.status === "success",
		// A host with no running query never settles on its own, so only a live fetch counts as loading.
		isLoading: state?.status === "pending" && state.fetchStatus !== "idle",
		isError: state?.status === "error",
		workspaces: state?.data ?? [],
	};
}

export function useSessionLinkSource(sourceHostId?: string, sourceKind?: "cloud"): SessionLinkSource {
	const remoteHostId = sourceHostId && sourceHostId !== LOCAL_HOST ? sourceHostId : undefined;
	const useSource = remoteHostId ? useRemoteLinkSource : sourceKind === "cloud" ? useCloudLinkSource : useLocalLinkSource;
	return useSource(remoteHostId ?? "");
}

export function useSessionLinkNavigation(sourceHostId?: string, sourceKind?: "cloud"): (url: string, options?: SessionOpenOptions) => boolean {
	const remoteHostId = sourceHostId && sourceHostId !== LOCAL_HOST ? sourceHostId : undefined;
	const source = useSessionLinkSource(sourceHostId, sourceKind);
	const fallback = useContext(SessionLinkFallbackContext);
	const navigateToSession = useNavigateToSession();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const requestWorkspaceFileOpen = useUiStore((state) => state.requestWorkspaceFileOpen);
	const restoreSession = useRestoreSession();
	const queryClient = useQueryClient();
	const openAppLink = useAppLinkNavigation(remoteHostId);
	const openInPanel = useContext(OpenSessionInPanel);
	const router = useRouter();
	const latest = useRef(0);
	useEffect(() => () => { latest.current += 1; }, []);
	const restoreArchived = useCallback(({ projectId, sessionId }: { projectId: string; sessionId: string }, hostId?: string) => {
		const mutationKey = ["resume-agent", hostId ?? "local", sessionId];
		if (queryClient.isMutating({ mutationKey }) > 0) return;
		void queryClient.getMutationCache().build(queryClient, {
			mutationKey,
			mutationFn: async () => {
				const result = await restoreSession(sessionId, hostId);
				if (result.status !== "success") throw new Error(result.message);
			},
		}).execute(undefined).catch((error: unknown) => {
			showGlobalToast(error instanceof Error ? error.message : "Unable to restore session", undefined, {
				tone: "error",
				placement: "top-center",
				dismissible: true,
				dedupeKey: `session-link:${hostId ? `${hostId}:` : ""}${projectId}:${sessionId}`,
			});
		});
	}, [queryClient, restoreSession, showGlobalToast]);
	return useCallback((url: string, options?: SessionOpenOptions) => {
		latest.current += 1;
		const place = parseAppLink(url);
		if (place) {
			const opened = openAppLink(place);
			if (opened) fallback?.cancel();
			return opened;
		}
		const artifact = parseArtifactLink(url);
		const target = parseSessionLink(url) ?? artifact;
		if (!target) {
			showGlobalToast("This Orchestrator-managed session link is malformed or unsupported.", undefined, {
				tone: "error",
				placement: "top-center",
				dismissible: true,
				dedupeKey: "session-link:error",
			});
			return false;
		}
		if (target.hostId) {
			const { projectId, sessionId, hostId } = target;
			if (hostId === CLOUD_LINK_HOST && fallback) {
				fallback.open(artifact ? artifactLink(projectId, sessionId, artifact.path) : sessionLink(projectId, sessionId), true);
				return true;
			}
			fallback?.cancel();
			const plainLink = sessionLink(projectId, sessionId);
			const openOn = (workspaces: WorkspaceSummary[], ...host: [hostId?: string]) => {
				const listed = resolveSessionLink(plainLink, workspaces);
				if (artifact) requestWorkspaceFileOpen(sessionId, artifact.path, host[0], "artifact");
				else if (listed?.isTerminated) restoreArchived(listed, host[0]);
				navigateToSession(projectId, sessionId, ...host);
			};
			if (connectedHost(hostId)) {
				openOn(cachedRemoteWorkspaces(queryClient, hostId) ?? [], hostId);
				return true;
			}
			const request = latest.current;
			const from = router.state.location.href;
			void queryClient.fetchQuery(machineIdQueryOptions).catch(() => undefined).then((machineId) => {
				// Another link, or going anywhere else, has taken over since.
				if (latest.current !== request || router.state.location.href !== from) return;
				if (machineId === hostId) openOn(queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryOptions.queryKey) ?? []);
				else showGlobalToast(appI18n.t("deepLink.sessionHostUnavailable"), undefined, { tone: "error", placement: "top-center", dismissible: true, dedupeKey: "session-link:error" });
			});
			return true;
		}
		if (!source.ready) {
			showGlobalToast(`Orchestrator could not verify that session. Check the ${remoteHostId ? "host" : sourceKind === "cloud" ? "Cloud" : "daemon"} connection and try again.`, undefined, {
				tone: "error",
				placement: "top-center",
				dismissible: true,
				dedupeKey: "session-link:error",
			});
			return false;
		}
		const resolved = resolveSessionLink(url, source.workspaces);
		if (!resolved && fallback) {
			// Even when the worker is off the first page, its project can
			// distinguish an owned Cloud link from a same-ID machine session.
			fallback.open(url, sourceKind === "cloud" && source.workspaces.some((entry) => entry.id === target.projectId));
			return true;
		}
		if (!resolved) {
			showGlobalToast("That session is missing or is not accessible in this Orchestrator workspace.", undefined, {
				tone: "error",
				placement: "top-center",
				dismissible: true,
				dedupeKey: "session-link:error",
			});
			return false;
		}
		fallback?.cancel();
		if (resolved.isTerminated && !artifact) restoreArchived(resolved, remoteHostId);
		if (artifact) requestWorkspaceFileOpen(resolved.sessionId, artifact.path, remoteHostId, "artifact");
		else if (!options?.mainView && openInPanel?.(resolved.sessionId)) return true;
		if (remoteHostId) navigateToSession(resolved.projectId, resolved.sessionId, remoteHostId);
		else navigateToSession(resolved.projectId, resolved.sessionId);
		return true;
	}, [fallback, navigateToSession, openAppLink, openInPanel, queryClient, remoteHostId, requestWorkspaceFileOpen, restoreArchived, router, showGlobalToast, source, sourceKind]);
}

type KnownProjects = { find: (id: string) => AppLinkProject | undefined; complete: boolean };

/**
 * The projects a link may name, read from the caches when it is clicked, so
 * no chat subscribes to project lists just in case. A remote host's chat names
 * that host's projects; any other chat names local, own Cloud and shared Cloud
 * projects. `complete` is true only when every list a project could be in has
 * loaded: only then is an unlisted project gone.
 */
function knownProjects(queryClient: QueryClient, remoteHostId: string | undefined, baseUrl: string, userId: string): KnownProjects {
	if (remoteHostId) {
		const state = queryClient.getQueryState<WorkspaceSummary[]>(remoteWorkspaceQueryKey(remoteHostId));
		const workspaces = state?.data ?? [];
		return { find: (id) => workspaces.some((workspace) => workspace.id === id) ? { cloud: false } : undefined, complete: state?.status === "success" };
	}
	const cache = queryClient.getQueryCache();
	const local = queryClient.getQueryState<WorkspaceSummary[]>(workspaceQueryOptions.queryKey);
	const cloud = cache.findAll({ queryKey: cloudProjectsQueryKey });
	const shared = cache.findAll({ queryKey: [...sharedCloudWorkspacesQueryKey, baseUrl, userId], exact: true });
	// A Cloud list that never ran (signed out, Cloud off) is no list; one still
	// loading or failed leaves the answer open, so the link is trusted.
	const cloudSettled = [...cloud, ...shared].every((query) => query.state.status === "success" || (query.state.status === "pending" && query.state.fetchStatus === "idle"));
	const ids = (queries: typeof cloud) => queries.flatMap((query) => ((query.state.data ?? []) as Array<{ id: string }>).map((project) => project.id));
	const cloudIds = new Set([...ids(cloud), ...ids(shared)]);
	const localProjects = local?.data ?? [];
	return {
		find: (id) => {
			const project = localProjects.find((workspace) => workspace.id === id);
			if (project) return { cloud: project.kind === CLOUD_PROJECT_KIND };
			return cloudIds.has(id) ? { cloud: true } : undefined;
		},
		complete: local?.status === "success" && cloudSettled,
	};
}

function activeSettingsBody(): HTMLElement | null {
	return [...document.querySelectorAll<HTMLElement>(".settings-dialog-body")].filter((body) => body.getClientRects().length > 0).at(-1) ?? null;
}

/**
 * Opens an in-app place link (app-links.ts) in this window: Settings and
 * project settings as their dialog, the rest as routes, then its section
 * anchor. A missing project or section lands on the nearest page and says so.
 * A project not yet known (its lists still loading) opens at once rather than
 * waiting: the link is trusted, as when a list fails to load.
 */
function useAppLinkNavigation(remoteHostId: string | undefined): (target: AppLinkTarget) => boolean {
	const navigate = useNavigate();
	const router = useRouter();
	const { baseUrl, userId } = useCloudCp(false);
	const queryClient = useQueryClient();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const openProjectSettings = useUiStore((state) => state.openProjectSettings);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// Only the latest link's anchor may report that it was not found.
	const latest = useRef(0);

	return useCallback((target: AppLinkTarget) => {
		const request = ++latest.current;
		const notify = (title: string) => showGlobalToast(title, undefined, { tone: "info", placement: "top-center", dismissible: true, dedupeKey: "app-link:notice" });
		const projects = knownProjects(queryClient, remoteHostId, baseUrl, userId);
		const listed = "projectId" in target && projects.find(target.projectId) !== undefined;
		const plan = planAppLink(target, projects.complete || listed ? projects.find : undefined, Boolean(remoteHostId));
		if ("notice" in plan && plan.notice) notify(plan.notice);
		const anchor = "anchor" in plan ? plan.anchor : undefined;
		// Scroll to the section once its page is on screen, and only while it stays there
		// and no newer link has replaced it. `destination` is a route's path; Settings tracks its section.
		const reveal = (destination: string | { section: string }) => {
			if (!anchor) return;
			const initialSettingsNav = typeof destination === "string" ? 0 : currentSettingsNavigation();
			const openedModal = typeof destination === "string" ? null : useUiStore.getState().settingsModal;
			const stillThere = () => {
				if (request !== latest.current) return false;
				if (typeof destination === "string") return router.state.location.pathname === destination;
				return currentSettingsNavigation() === initialSettingsNav && useUiStore.getState().settingsModal === openedModal && openedModal !== null;
			};
			if (!stillThere()) return;
			const sectionMatches = () => {
				if (typeof destination === "string") return true;
				const section = activeSettingsBody()?.dataset.settingsSection;
				return !section || section === destination.section;
			};
			// Settings (a dialog, or a page in the new interface) draws its open page in
			// .settings-dialog-body, beside hidden covered layers; a page's sections are in the shell's main column.
			const root = () => {
				if (!stillThere()) return null;
				if (typeof destination === "string") return document.querySelector("main");
				const body = activeSettingsBody();
				return body && (!body.dataset.settingsSection || body.dataset.settingsSection === destination.section) ? body : null;
			};
			void revealAnchor(anchor, root, localizedAnchorLabels(anchor), stillThere).then((found) => {
				if (!found && stillThere() && sectionMatches()) notify(missingAnchorNotice(anchor));
			});
		};
		if (plan.open === "settings") {
			openGlobalSettings(plan.section);
			reveal({ section: plan.section ?? "general" });
		} else if (plan.open === "projectSettings") {
			openProjectSettings(plan.projectId, { ...(plan.section ? { section: plan.section } : {}), ...(remoteHostId ? { hostId: remoteHostId } : {}) });
			reveal({ section: plan.section ?? "general" });
		} else {
			const to = plan.open === "project" ? projectNavigateTarget(plan.projectId, remoteHostId) : { to: plan.open };
			// A page can hold the navigation for a confirmation (an attachment still
			// preparing); the section is looked for once the route actually changes.
			const destination = router.buildLocation(to).pathname;
			void navigate(to).then(() => reveal(destination));
		}
		return true;
	}, [baseUrl, navigate, openGlobalSettings, openProjectSettings, queryClient, remoteHostId, router, showGlobalToast, userId]);
}

/**
 * An anchor names a label as it reads in English (`#appearance`); the app may
 * show it in another language. The labels to look for: each English string
 * the anchor spells, as the app currently shows it.
 */
function localizedAnchorLabels(anchor: string): string[] {
	const english = (appI18n.getResourceBundle("en", "translation") ?? {}) as Record<string, unknown>;
	const labels = new Set<string>();
	for (const [key, value] of Object.entries(english)) {
		if (typeof value !== "string" || !anchorSpells(anchor, value)) continue;
		// The key comes from the catalog itself, so it is one t() knows.
		const shown = (appI18n.t as (key: string) => unknown)(key);
		if (typeof shown === "string" && shown) labels.add(shown);
	}
	return [...labels];
}
