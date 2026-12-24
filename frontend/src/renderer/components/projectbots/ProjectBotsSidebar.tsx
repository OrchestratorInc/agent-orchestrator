import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useSyncExternalStore } from "react";
import { type OrchestratorMode, useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { sessionUiKey } from "../../lib/hosts";
import { isArchivedSession } from "../../lib/standalone-archive";
import { type OrchestratorPlaces, SEPARATE_PLACES } from "../../lib/orchestrator-places";
import { applyOrder } from "../../lib/sidebar-order";
import { botFaceKey, botFaceOf, useBotFaceStore } from "../../stores/bot-face-store";
import { orchestratorActivityTime, type useSidebarViewStore } from "../../stores/sidebar-view-store";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { isSessionRowWorking } from "../../lib/session-presentation";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, isProjectBotWorkspace, isScratchpadWorkspace, newestActiveOrchestrator, type WorkspaceSummary } from "../../types/workspace";

export { isGuestOrchestrator, isProjectBotWorkspace } from "../../types/workspace";

/**
 * Whether a project shows as Orchestrator V2. A Cloud project its creator
 * switched to V2 does for everyone in it, whatever this desktop's own mode.
 */
export function showsInV2(workspace: Pick<WorkspaceSummary, "cloudOrchestratorMode">, mode: OrchestratorMode): boolean {
	return mode === "v2" || workspace.cloudOrchestratorMode === "v2";
}

/** The orchestrator a project shows as in V2, or undefined in V1 and for projects V2 leaves as they are. */
export function useProjectOrchestratorBot(workspace: WorkspaceSummary): WorkspaceSummary["identity"] | undefined {
	const mode = useOrchestratorMode();
	return showsInV2(workspace, mode) && isProjectBotWorkspace(workspace) ? workspace.identity : undefined;
}

export function sidebarWorkerOwners(projects: readonly WorkspaceSummary[], places: OrchestratorPlaces = SEPARATE_PLACES) {
	const parents = new Map<string, WorkspaceSummary>();
	const cloudParents = new Map<string, WorkspaceSummary>();
	const parentsFor = (project: WorkspaceSummary) => project.kind === CLOUD_PROJECT_KIND ? cloudParents : parents;
	for (const project of projects) {
		if (!isProjectBotWorkspace(project)) continue;
		for (const session of project.sessions) {
			if (isOrchestratorSession(session)) {
				parentsFor(project).set(sessionUiKey(session.id, session.hostId ?? project.hostId), project);
			}
		}
	}
	const owners = new Map<string, WorkspaceSummary>();
	for (const project of projects) {
		if (isScratchpadWorkspace(project)) continue;
		for (const session of project.sessions) {
			if (isOrchestratorSession(session) || isArchivedSession(session)) continue;
			const hostId = session.hostId ?? project.hostId;
			const parent = session.parentSessionId ? parentsFor(project).get(sessionUiKey(session.parentSessionId, hostId)) : undefined;
			const owner = parent ?? (isProjectBotWorkspace(project) ? project : undefined);
			if (owner) owners.set(sessionUiKey(session.id, hostId), places.homeOf(owner));
		}
	}
	return owners;
}

/** Whether the orchestrator view of this project is the page showing. */
export function useProjectBotViewActive(workspace: Pick<WorkspaceSummary, "id" | "hostId">, enabled: boolean): boolean {
	return useRouterState({
		select: (state) => {
			if (!enabled) return false;
			const id = /^\/orchestrators\/([^/]+)$/.exec(state.location.pathname)?.[1];
			if (!id || decodeURIComponent(id) !== workspace.id) return false;
			const host = (state.location.search as { host?: string }).host;
			return (host ?? "") === (workspace.hostId ?? "");
		},
	});
}

export type BotWorkspace = WorkspaceSummary & { identity: NonNullable<WorkspaceSummary["identity"]> };

export function sidebarOrchestrators(
	projects: readonly WorkspaceSummary[],
	remoteProjects: readonly WorkspaceSummary[],
	{ orchestratorProjectIds, orchestratorOrder, orchestratorSort, orchestratorActivityAt, pinnedOrchestratorIds, cloudUserId = "" }: Pick<
		ReturnType<typeof useSidebarViewStore.getState>,
		"orchestratorProjectIds" | "orchestratorOrder" | "orchestratorSort" | "orchestratorActivityAt" | "pinnedOrchestratorIds"
	> & { cloudUserId?: string },
	places: OrchestratorPlaces = SEPARATE_PLACES,
	workerOwners = sidebarWorkerOwners([...projects, ...remoteProjects], places),
) {
	const bots = [...projects, ...remoteProjects].filter((project): project is BotWorkspace => isProjectBotWorkspace(project));
	const own = (project: WorkspaceSummary) => sessionUiKey(project.id, project.hostId);
	const key = (project: WorkspaceSummary) => places.rowKey(own(project));
	const byId = new Map(bots.map((project) => [own(project), places.homeOf(project) as BotWorkspace]));
	const rowsOf = (ids: readonly string[]) => [...new Set(ids.flatMap((id) => byId.get(id) ?? []))];
	const pins = rowsOf(pinnedOrchestratorIds);
	const pinned = new Set(pins);
	const mine = (project: BotWorkspace) => !project.shared
		&& (project.kind !== CLOUD_PROJECT_KIND || !project.cloudCreatedByUserId || project.cloudCreatedByUserId === cloudUserId);
	const projectIds = new Set([...(orchestratorProjectIds ?? []), ...bots.filter((project) => mine(project) && (project.identity.setUp || project.sessions.some(isOrchestratorSession))).map(own)]);
	for (const owner of workerOwners.values()) projectIds.add(own(owner));
	const listed = rowsOf([...projectIds]).filter((project) => !pinned.has(project));
	if (orchestratorSort === "manual") return [...pins, ...applyOrder(listed, key, lastOfEach(orchestratorOrder.map(places.rowKey)), "end")];
	if (orchestratorSort === "name") return [...pins, ...listed.sort((a, b) => a.identity.name.localeCompare(b.identity.name))];
	const activity = (project: BotWorkspace) => orchestratorActivityTime(project, placesActivityAt(project, places, orchestratorActivityAt));
	return [...pins, ...listed.sort((a, b) => activity(b) - activity(a))];
}

/** A chat that opens at a new place puts that place's own key first; the row keeps the spot it had. */
function lastOfEach(keys: readonly string[]): string[] {
	return keys.filter((key, index) => keys.lastIndexOf(key) === index);
}

/** The latest activity kept for any place of an orchestrator. */
export function placesActivityAt(project: WorkspaceSummary, places: OrchestratorPlaces, activityAt: Readonly<Record<string, number>>): number | undefined {
	const latest = Math.max(0, ...places.placesOf(project).map((place) => activityAt[sessionUiKey(place.id, place.hostId)] ?? 0));
	return latest || undefined;
}

export function projectBotTarget(workspace: Pick<WorkspaceSummary, "id" | "hostId">) {
	return { to: "/orchestrators/$orchestratorId" as const, params: { orchestratorId: workspace.id }, search: workspace.hostId ? { host: workspace.hostId } : {} };
}

/** Opens a project's orchestrator view, on its host when it has one. */
export function useOpenProjectBotView(workspace: Pick<WorkspaceSummary, "id" | "hostId">): () => void {
	const navigate = useNavigate();
	return () => void navigate(projectBotTarget(workspace));
}

export type ProjectOrchestratorFace = { id: string; name: string; color: string };

/**
 * The projects' orchestrators as faces only, for the collapsed sidebar rail,
 * where the project list is hidden: this computer's and the cloud's
 * (`workspaces`), then the self-hosted machines' (`remoteWorkspaces`). Each is
 * drawn by `renderOrchestrator` in the rail's own button. Nothing in V1.
 */
export function ProjectOrchestratorsRail(props: OrchestratorsRailProps) {
	const mode = useOrchestratorMode();
	return mode === "v2" ? <OrchestratorFaces {...props} /> : null;
}

type OrchestratorsRailProps = {
	workspaces: readonly WorkspaceSummary[];
	remoteWorkspaces?: readonly WorkspaceSummary[];
	renderOrchestrator: (props: { orchestrator: ProjectOrchestratorFace; active: boolean; working: boolean; open: () => void }) => ReactNode;
};

function OrchestratorFaces({ renderOrchestrator, workspaces, remoteWorkspaces = [] }: OrchestratorsRailProps) {
	const navigate = useNavigate();
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const faces = useBotFaceStore((store) => store.faces);
	// The orchestrator whose view is showing, keyed "host:id" (the host empty on this machine).
	const showing = useRouterState({
		select: (state) => {
			const id = /^\/orchestrators\/([^/]+)$/.exec(state.location.pathname)?.[1];
			if (!id) return undefined;
			const host = (state.location.search as { host?: string }).host;
			return `${host ?? ""}:${decodeURIComponent(id)}`;
		},
	});
	return (
		<>
			{[...workspaces, ...remoteWorkspaces].filter(isProjectBotWorkspace).map((workspace) => {
				const key = `${workspace.hostId ?? ""}:${workspace.id}`;
				const session = newestActiveOrchestrator(workspace.sessions);
				const hostLabel = hosts.find((host) => host.hostId === workspace.hostId)?.label;
				const shared = session ? botFaceOf(faces, botFaceKey(workspace.hostId, session.id)) : undefined;
				return renderOrchestrator({
					working: shared ? shared === "working" : !!session && isSessionRowWorking(session),
					orchestrator: { id: key, name: [workspace.identity?.name ?? workspace.name, hostLabel].filter(Boolean).join(" · "), color: workspace.identity?.color ?? "" },
					active: key === showing,
					open: () => void navigate(projectBotTarget(workspace)),
				});
			})}
		</>
	);
}

/** The project a page belongs to: its own page, one of its sessions, or the same on a self-hosted host. */
export function projectOfPath(pathname: string): { projectId: string; hostId?: string } | undefined {
	const hosted = /^\/host\/([^/]+)\/project\/([^/]+)(?:\/|$)/.exec(pathname);
	if (hosted) return { hostId: decodeURIComponent(hosted[1]), projectId: decodeURIComponent(hosted[2]) };
	const local = /^\/projects\/([^/]+)(?:\/|$)/.exec(pathname);
	return local ? { projectId: decodeURIComponent(local[1]) } : undefined;
}

/**
 * Leaves Settings once Orchestrator V2 is on. From a project (its page, one of
 * its sessions, or its settings), it opens that project's orchestrator, whose
 * first open asks for its look and name; elsewhere it shows the page Settings
 * was over.
 */
export function useLeaveSettingsForOrchestrator(): () => void {
	const router = useRouter();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	return () => {
		const { settingsModal, leaveSettings } = useUiStore.getState();
		const fromSettings = settingsModal?.scope === "project"
			? settingsModal
			: settingsModal?.scope === "global" ? settingsModal.returnTo : undefined;
		const project = fromSettings
			? { projectId: fromSettings.projectId, hostId: fromSettings.hostId }
			: projectOfPath(router.state.location.pathname);
		leaveSettings();
		if (!project) return;
		const workspace = queryClient
			.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(project.hostId))
			?.find((candidate) => candidate.id === project.projectId);
		if (!workspace || !isProjectBotWorkspace(workspace)) return;
		void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: workspace.id }, search: project.hostId ? { host: project.hostId } : {} });
	};
}
