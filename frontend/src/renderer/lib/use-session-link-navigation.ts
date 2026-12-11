import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useRestoreSession } from "../hooks/useRestoreSession";
import { cloudProjectsQueryKey, sharedCloudWorkspacesQueryKey, useCloudProjectsQuery, useCloudSessionsQuery, remoteWorkspaceQueryKey, toCloudWorkspace, useWorkspaceQuery, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useUiStore } from "../stores/ui-store";
import { LOCAL_HOST } from "./hosts";
import { appI18n } from "../i18n/instance";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { anchorSpells, currentSettingsNavigation, missingAnchorNotice, parseAppLink, planAppLink, revealAnchor, type AppLinkProject, type AppLinkTarget } from "./app-links";
import { projectNavigateTarget, useNavigateToSession } from "./navigate-to-session";
import { parseArtifactLink, parseSessionLink, resolveSessionLink } from "./session-links";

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

export function useSessionLinkNavigation(sourceHostId?: string, sourceKind?: "cloud"): (url: string) => boolean {
	const remoteHostId = sourceHostId && sourceHostId !== LOCAL_HOST ? sourceHostId : undefined;
	const source = useSessionLinkSource(sourceHostId, sourceKind);
	const navigateToSession = useNavigateToSession();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const requestWorkspaceFileOpen = useUiStore((state) => state.requestWorkspaceFileOpen);
	const restoreSession = useRestoreSession();
	const queryClient = useQueryClient();
	const openAppLink = useAppLinkNavigation(remoteHostId);
	return useCallback((url: string) => {
		const place = parseAppLink(url);
		if (place) return openAppLink(place);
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
		if (!resolved) {
			showGlobalToast("That session is missing or is not accessible in this Orchestrator workspace.", undefined, {
				tone: "error",
				placement: "top-center",
				dismissible: true,
				dedupeKey: "session-link:error",
			});
			return false;
		}
		const mutationKey = ["resume-agent", remoteHostId ?? "local", resolved.sessionId];
		if (resolved.isTerminated && !artifact && queryClient.isMutating({ mutationKey }) === 0) {
			void queryClient.getMutationCache().build(queryClient, {
				mutationKey,
				mutationFn: async () => {
					const result = await restoreSession(resolved.sessionId, remoteHostId);
					if (result.status !== "success") throw new Error(result.message);
				},
			}).execute(undefined).catch((error: unknown) => {
				showGlobalToast(error instanceof Error ? error.message : "Unable to restore session", undefined, {
					tone: "error",
					placement: "top-center",
					dismissible: true,
					dedupeKey: `session-link:${remoteHostId ? `${remoteHostId}:` : ""}${resolved.projectId}:${resolved.sessionId}`,
				});
			});
		}
		if (artifact) requestWorkspaceFileOpen(resolved.sessionId, artifact.path, remoteHostId, "artifact");
		if (remoteHostId) navigateToSession(resolved.projectId, resolved.sessionId, remoteHostId);
		else navigateToSession(resolved.projectId, resolved.sessionId);
		return true;
	}, [navigateToSession, openAppLink, queryClient, remoteHostId, requestWorkspaceFileOpen, restoreSession, showGlobalToast, source, sourceKind]);
}

type KnownProjects = { find: (id: string) => AppLinkProject | undefined; complete: boolean };

/**
 * The projects a link may name, read from the caches when it is clicked, so
 * no chat subscribes to project lists just in case. A remote host's chat names
 * that host's projects; any other chat names local, own Cloud and shared Cloud
 * projects. `complete` is true only when every list a project could be in has
 * loaded: only then is an unlisted project gone.
 */
function knownProjects(queryClient: QueryClient, remoteHostId: string | undefined): KnownProjects {
	if (remoteHostId) {
		const state = queryClient.getQueryState<WorkspaceSummary[]>(remoteWorkspaceQueryKey(remoteHostId));
		const workspaces = state?.data ?? [];
		return { find: (id) => workspaces.some((workspace) => workspace.id === id) ? { cloud: false } : undefined, complete: state?.status === "success" };
	}
	const cache = queryClient.getQueryCache();
	const local = queryClient.getQueryState<WorkspaceSummary[]>(workspaceQueryOptions.queryKey);
	const cloud = cache.findAll({ queryKey: cloudProjectsQueryKey });
	const shared = cache.findAll({ queryKey: sharedCloudWorkspacesQueryKey });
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

type SettingsDestination = { scope: "global" | "project"; section: string; projectId?: string };

function activeSettingsBody(): HTMLElement | null {
	const bodies = [...document.querySelectorAll<HTMLElement>(".settings-dialog-body")].filter((body) => !body.closest(".hidden"));
	const visible = bodies.filter((body) => body.getClientRects().length > 0);
	return (visible.length > 0 ? visible : bodies).at(-1) ?? null;
}

function settingsDestinationMatches(body: HTMLElement, expected: SettingsDestination): boolean {
	const scope = body.dataset.settingsScope;
	if (scope && scope !== expected.scope) return false;
	const section = body.dataset.settingsSection;
	return !section || section === expected.section;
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
	const queryClient = useQueryClient();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const openProjectSettings = useUiStore((state) => state.openProjectSettings);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// Only the latest link's anchor may report that it was not found.
	const latest = useRef(0);

	return useCallback((target: AppLinkTarget) => {
		const request = ++latest.current;
		const notify = (title: string) => showGlobalToast(title, undefined, { tone: "info", placement: "top-center", dismissible: true, dedupeKey: "app-link:notice" });
		const projects = knownProjects(queryClient, remoteHostId);
		const listed = "projectId" in target && projects.find(target.projectId) !== undefined;
		const plan = planAppLink(target, projects.complete || listed ? projects.find : undefined, Boolean(remoteHostId));
		if ("notice" in plan && plan.notice) notify(plan.notice);
		const anchor = "anchor" in plan ? plan.anchor : undefined;
		// Scroll to the section once its page is on screen, and only while it stays there
		// and no newer link has replaced it. `destination` is a route's path; Settings tracks scope/section.
		const reveal = (destination: string | SettingsDestination) => {
			if (!anchor) return;
			const initialSettingsNav = typeof destination === "string" ? 0 : currentSettingsNavigation();
			const openedModal = typeof destination === "string" ? null : useUiStore.getState().settingsModal;
			let seenSettingsSection = false;
			const stillThere = (finalCheck = false) => {
				if (request !== latest.current) return false;
				if (typeof destination === "string") return router.state.location.pathname === destination;
				if (currentSettingsNavigation() !== initialSettingsNav) return false;
				const modal = useUiStore.getState().settingsModal;
				if (!modal || modal !== openedModal || modal.scope !== destination.scope) return false;
				if (modal.scope === "project" && destination.scope === "project" && modal.projectId !== destination.projectId) return false;
				const body = activeSettingsBody();
				if (!body?.dataset.settingsSection) return true;
				if (settingsDestinationMatches(body, destination)) {
					seenSettingsSection = true;
					return true;
				}
				return !seenSettingsSection && !finalCheck;
			};
			if (!stillThere()) return;
			// Settings (a dialog, or a page in the new interface) draws its open page in
			// .settings-dialog-body, beside hidden covered layers; a page's sections are in the shell's main column.
			const root = () => {
				if (!stillThere()) return null;
				if (typeof destination === "string") return document.querySelector("main");
				const body = activeSettingsBody();
				return body && settingsDestinationMatches(body, destination) ? body : null;
			};
			void revealAnchor(anchor, root, localizedAnchorLabels(anchor), () => stillThere()).then((found) => {
				if (!found && stillThere(true)) notify(missingAnchorNotice(anchor));
			});
		};
		if (plan.open === "settings") {
			openGlobalSettings(plan.section);
			reveal({ scope: "global", section: plan.section ?? "general" });
		} else if (plan.open === "projectSettings") {
			openProjectSettings(plan.projectId, { ...(plan.section ? { section: plan.section } : {}), ...(remoteHostId ? { hostId: remoteHostId } : {}) });
			reveal({ scope: "project", section: plan.section ?? "general", projectId: plan.projectId });
		} else {
			const to = plan.open === "project" ? projectNavigateTarget(plan.projectId, remoteHostId) : { to: plan.open };
			// A page can hold the navigation for a confirmation (an attachment still
			// preparing); the section is looked for once the route actually changes.
			const destination = router.buildLocation(to).pathname;
			void navigate(to).then(() => reveal(destination));
		}
		return true;
	}, [navigate, openGlobalSettings, openProjectSettings, queryClient, remoteHostId, router, showGlobalToast]);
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
