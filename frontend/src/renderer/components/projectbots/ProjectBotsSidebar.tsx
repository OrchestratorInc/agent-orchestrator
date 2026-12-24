import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useSyncExternalStore } from "react";
import { type OrchestratorMode, useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { sessionUiKey } from "../../lib/hosts";
import { isArchivedSession } from "../../lib/standalone-archive";
import { applyOrder } from "../../lib/sidebar-order";
import { orchestratorActivityTime, type useSidebarViewStore } from "../../stores/sidebar-view-store";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { isSessionRowWorking } from "../../lib/session-presentation";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, isScratchpadWorkspace, newestActiveOrchestrator, type WorkspaceSummary } from "../../types/workspace";

/**
 * A project V2 shows as a bot: a local or self-hosted one whose daemon knows
 * bots, or a cloud one whose control plane offers orchestrators, as long as
 * its orchestrator agent can run in Chat. A project on an agent with no Chat
 * UI, a standalone agent and a project shared from another organization stay
 * as they are.
 */
export function isProjectBotWorkspace(workspace: WorkspaceSummary): boolean {
	return Boolean(workspace.identity) && workspace.identity?.chatUnsupported !== true && !isScratchpadWorkspace(workspace) && !workspace.standaloneAgent
		&& (!workspace.shared || isGuestOrchestrator(workspace));
}

/**
 * A whole Cloud project shared from another organization that its creator
 * switched to V2: the guest sees that orchestrator and talks to it, but can't
 * start or change it. Single shared sessions stay in their project's list.
 */
export function isGuestOrchestrator(workspace: Pick<WorkspaceSummary, "shared" | "cloudOrchestratorMode">): boolean {
	return Boolean(workspace.shared?.wholeProject) && workspace.cloudOrchestratorMode === "v2";
}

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

export function sidebarWorkerOwners(projects: readonly WorkspaceSummary[]) {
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
			if (owner) owners.set(sessionUiKey(session.id, hostId), owner);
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
	workerOwners = sidebarWorkerOwners([...projects, ...remoteProjects]),
) {
	const bots = [...projects, ...remoteProjects].filter((project): project is BotWorkspace => isProjectBotWorkspace(project));
	const key = (project: WorkspaceSummary) => sessionUiKey(project.id, project.hostId);
	const byId = new Map(bots.map((project) => [key(project), project]));
	const pinned = new Set(pinnedOrchestratorIds);
	const own = (project: BotWorkspace) => !project.shared
		&& (project.kind !== CLOUD_PROJECT_KIND || !project.cloudCreatedByUserId || project.cloudCreatedByUserId === cloudUserId || Boolean(orchestratorActivityAt[key(project)]));
	const projectIds = new Set([...(orchestratorProjectIds ?? []), ...bots.filter((project) => own(project) && (project.identity.setUp || project.sessions.some(isOrchestratorSession))).map(key)]);
	for (const owner of workerOwners.values()) projectIds.add(key(owner));
	const listed = [...projectIds].flatMap((id) => (pinned.has(id) ? [] : byId.get(id) ?? []));
	const pins = pinnedOrchestratorIds.flatMap((id) => byId.get(id) ?? []);
	if (orchestratorSort === "manual") return [...pins, ...applyOrder(listed, key, orchestratorOrder, "end")];
	if (orchestratorSort === "name") return [...pins, ...listed.sort((a, b) => a.identity.name.localeCompare(b.identity.name))];
	const activity = (project: BotWorkspace) => orchestratorActivityTime(project, orchestratorActivityAt[key(project)]);
	return [...pins, ...listed.sort((a, b) => activity(b) - activity(a))];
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
				return renderOrchestrator({
					working: !!session && isSessionRowWorking(session),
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
