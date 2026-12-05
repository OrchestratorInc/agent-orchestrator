import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRestoreSession } from "../hooks/useRestoreSession";
import { useCloudProjectsQuery, useCloudSessionsQuery, remoteWorkspaceQueryKey, toCloudWorkspace, useSharedCloudWorkspacesQuery, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useUiStore } from "../stores/ui-store";
import { LOCAL_HOST } from "./hosts";
import { appI18n } from "../i18n/instance";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { anchorSpells, missingAnchorNotice, parseAppLink, planAppLink, revealAnchor, type AppLinkTarget } from "./app-links";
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
	const openAppLink = useAppLinkNavigation(source, remoteHostId, sourceKind);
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

/**
 * Opens an in-app place link (app-links.ts) in this window: Settings and
 * project settings as their dialog, the rest as routes, then its section
 * anchor. A missing project or section lands on the nearest page and says so.
 */
type AppLinkProjects = Pick<SessionLinkSource, "ready" | "isError" | "workspaces">;

/**
 * The projects a local chat's links can name: local and Cloud alike. A Cloud
 * project would read as deleted until Cloud lists load, so it waits for them.
 */
function useLocalAppLinkProjects(): AppLinkProjects {
	const allProjects = useWorkspaceQuery();
	const cloudProjects = useCloudProjectsQuery();
	// Projects shared from other organizations merge in from their own list.
	const sharedProjects = useSharedCloudWorkspacesQuery();
	const cloudOrg = useCloudOrg();
	// Signed out there are no Cloud projects; signed in, wait for the org, then its own and shared projects.
	// A failed org lookup or project list is not "no Cloud projects": the link is then trusted.
	const signedInOrg = Boolean(cloudOrg.org?.id);
	const cloudFailed = cloudOrg.ready && (Boolean(cloudOrg.error) || (signedInOrg && (cloudProjects.isError || sharedProjects.isError)));
	const cloudSettled = !cloudOrg.ready || (!cloudOrg.isLoading && !cloudOrg.error && (!signedInOrg || (cloudProjects.isSuccess && sharedProjects.isSuccess)));
	return { ready: allProjects.isSuccess && cloudSettled, isError: allProjects.isError || cloudFailed, workspaces: allProjects.data ?? [] };
}

function useAppLinkNavigation(source: SessionLinkSource, remoteHostId: string | undefined, sourceKind: "cloud" | undefined): (target: AppLinkTarget) => boolean {
	const navigate = useNavigate();
	const router = useRouter();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const openProjectSettings = useUiStore((state) => state.openProjectSettings);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// A remote host's or a Cloud chat's links name that source's own projects,
	// which the chat's link source already lists; only a local chat looks further.
	// The source kind is fixed for a chat, so the hook chosen never changes.
	const useProjects = remoteHostId || sourceKind === "cloud" ? () => source : useLocalAppLinkProjects;
	const projects: AppLinkProjects = useProjects();
	// A project link clicked before projects are known waits for them, so a deleted one still lands on Home with its notice.
	const [pending, setPending] = useState<AppLinkTarget | null>(null);
	// Only the latest link's anchor may report that it was not found.
	const latest = useRef(0);

	const open = useCallback((target: AppLinkTarget) => {
		const request = ++latest.current;
		const notify = (title: string) => showGlobalToast(title, undefined, { tone: "info", placement: "top-center", dismissible: true, dedupeKey: "app-link:notice" });
		const lookup = (id: string) => {
			const project = projects.workspaces.find((workspace) => workspace.id === id);
			return project ? { cloud: project.kind === CLOUD_PROJECT_KIND } : undefined;
		};
		// A listed project is known now; an unlisted one is gone only once every list has settled.
		const listed = "projectId" in target && lookup(target.projectId) !== undefined;
		const findProject = projects.ready || listed ? lookup : undefined;
		const plan = planAppLink(target, findProject, Boolean(remoteHostId));
		if ("notice" in plan && plan.notice) notify(plan.notice);
		const anchor = "anchor" in plan ? plan.anchor : undefined;
		// Scroll to the section once its page is on screen, and only while it stays there
		// and no newer link has replaced it. `destination` is a route's path; Settings has none.
		const reveal = (destination?: string) => {
			if (!anchor) return;
			const stillThere = () => request === latest.current && (destination === undefined ? useUiStore.getState().settingsModal !== null : router.state.location.pathname === destination);
			if (!stillThere()) return;
			// Settings (a dialog, or a page in the new interface) draws its open page in
			// .settings-dialog-body, beside hidden covered layers; a page's sections are in the shell's main column.
			const root = () => !stillThere()
				? null
				: destination === undefined
					? [...document.querySelectorAll<HTMLElement>(".settings-dialog-body")].filter((body) => body.getClientRects().length > 0).at(-1) ?? null
					: document.querySelector("main");
			void revealAnchor(anchor, root, localizedAnchorLabels(anchor)).then((found) => {
				if (!found && stillThere()) notify(missingAnchorNotice(anchor));
			});
		};
		if (plan.open === "settings") {
			openGlobalSettings(plan.section);
			reveal();
		} else if (plan.open === "projectSettings") {
			openProjectSettings(plan.projectId, { ...(plan.section ? { section: plan.section } : {}), ...(remoteHostId ? { hostId: remoteHostId } : {}) });
			reveal();
		} else {
			const to = plan.open === "project" ? projectNavigateTarget(plan.projectId, remoteHostId) : { to: plan.open };
			// A page can hold the navigation for a confirmation (an attachment still
			// preparing); the section is looked for once the route actually changes.
			const destination = router.buildLocation(to).pathname;
			void navigate(to).then(() => reveal(destination));
		}
	}, [navigate, openGlobalSettings, openProjectSettings, projects, remoteHostId, router, showGlobalToast]);

	useEffect(() => {
		if (!pending) return;
		// Its project listed opens it at once; an unlisted one waits for every list to settle.
		const listed = "projectId" in pending && projects.workspaces.some((workspace) => workspace.id === pending.projectId);
		if (!listed && !projects.ready && !projects.isError) return;
		setPending(null);
		open(pending);
	}, [open, pending, projects.isError, projects.ready, projects.workspaces]);

	return useCallback((target: AppLinkTarget) => {
		const needsProject = target.kind === "project" || target.kind === "projectSettings";
		const listed = "projectId" in target && projects.workspaces.some((workspace) => workspace.id === target.projectId);
		// A newer link always replaces one still waiting for the project list.
		if (needsProject && !listed && !projects.ready && !projects.isError) setPending(target);
		else {
			setPending(null);
			open(target);
		}
		return true;
	}, [open, projects.isError, projects.ready, projects.workspaces]);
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
