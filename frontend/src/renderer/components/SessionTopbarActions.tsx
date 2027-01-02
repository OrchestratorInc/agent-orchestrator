import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams } from "@tanstack/react-router";
import { LayoutDashboard, MessageSquare, Plus, SquareTerminal } from "@/components/app-icons";
import { useEffect, useState, type ReactNode } from "react";
import type { OpenTargetId } from "../../shared/editor-handoff";
import { useSettings } from "../hooks/useSettings";
import { useSavedTerminal } from "../hooks/useSavedTerminal";
import { useProjectOrchestratorAction } from "../hooks/useProjectOrchestratorAction";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { shownParentOrchestrator } from "../hooks/useParentOrchestrator";
import { useEditorHandoffState, useOpenSessionTarget } from "../hooks/useEditorHandoff";
import { useOrchestratorReplyState } from "../stores/orchestrator-reply-store";
import { useUiStore } from "../stores/ui-store";
import {
	isOrchestratorSession,
	resolveNextNavigationAfterSessionKill,
	canArchiveWorkerSession,
	CLOUD_PROJECT_KIND,
	isScratchpadWorkspace,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { useWorkspaceScope, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { projectNavigateTarget, sessionNavigateTarget } from "../lib/navigate-to-session";
import { focusedPaneSessionId, useFocusedPaneSessionId } from "../lib/session-pane-target";
import {
	clearTerminateSessionState,
	useProjectTerminateSessionStates,
	useTerminateSession,
	useTerminateSessionState,
} from "../hooks/useTerminateSession";
import { OrchestratorReplyIcon, orchestratorReplyLabel } from "./OrchestratorReplyIcon";
import { CoderWorkspaceTopbarButton } from "./CoderWorkspaceLinkButton";
import { useAppMenuAction, useSessionMenuAvailable } from "../hooks/useAppMenuCommand";
import { useSessionShortcut } from "../hooks/useAppShortcut";
import { noDragStyle, PageTopbarActions } from "./PageTopbar";
import { Button } from "./ui/button";
import { TopbarActionError } from "./TopbarActionError";
import { SessionArchiveDialog, type SessionArchiveChoice } from "./SessionArchiveDialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { captureTopbarAction } from "../lib/topbar-telemetry";
import { SessionOwnerTag } from "./SessionOwnerTag";
import { projectBotTarget } from "./projectbots/ProjectBotsSidebar";
import { FreeCloudChip } from "./FreeCloud";

const newerChatKey = (chatId: string) => `ao.newerChat.${chatId}`;

// The action cluster a session's tab strip hosts: the orchestrator / board /
// new-task launchers. The page frame itself is SessionTabsTopbar (PageTopbar.tsx);
// this renders only the actions, so it has no frame of its own. Orchestrators
// open the Kanban board and workers open their orchestrator.
type SessionTopbarRoute = { hostId?: string; projectId?: string; sessionId?: string };
type SessionTopbarActionsProps = {
	sessionAction?: ReactNode;
	compactActions?: boolean;
	startingOrchestrator?: boolean;
	/** The session this cluster belongs to. A session view passes its own so a
	 *  switch still rendering in the background never pairs the old view with
	 *  the new route's actions. Defaults to the route. */
	route?: SessionTopbarRoute;
	/** The view's own read of that session, for one the workspace list leaves out. */
	viewedSession?: WorkspaceSession;
};

export function SessionTopbarActions({
	sessionAction,
	compactActions = false,
	startingOrchestrator = false,
	route,
	viewedSession,
}: SessionTopbarActionsProps = {}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const routeParams = useParams({ strict: false }) as SessionTopbarRoute;
	const params = route ?? routeParams;
	const hostId = params.hostId;
	const currentSessionId = startingOrchestrator ? undefined : params.sessionId;
	const workspaceQuery = useWorkspaceScope(params.projectId, params.sessionId, hostId, viewedSession);
	const workspaceScope = workspaceQuery.data;
	const session = startingOrchestrator ? undefined : workspaceScope?.session;
	const isOrchestrator = startingOrchestrator || (session ? isOrchestratorSession(session) : false);
	// The session's workspace wins over the route param so the cross-project
	// /sessions/$sessionId route still resolves its project.
	const projectId = session?.workspaceId ?? params.projectId;
	const project = workspaceScope?.project;
	const { settings } = useSettings(undefined, false);
	const orchestrator = workspaceScope?.orchestrator;
	const inV2 = settings?.orchestratorMode === "v2";
	const parent = shownParentOrchestrator(workspaceScope, useOrchestratorMode());
	const openTarget = parent?.project ?? workspaceScope?.guestProject;
	const knownSession = session ?? (project ? viewedSession : undefined);
	const isKnownWorker = Boolean(workspaceScope?.guestProject) || (knownSession !== undefined && !isOrchestratorSession(knownSession));
	const terminalOrchestratorId = inV2 ? undefined : workspaceScope?.terminalOrchestratorId;
	const chatOrchestratorId = inV2 ? undefined : workspaceScope?.chatOrchestratorId;
	const opensTerminal = settings && currentSessionId && routeParams.sessionId === currentSessionId && terminalOrchestratorId && window.localStorage.getItem(newerChatKey(currentSessionId)) === null ? terminalOrchestratorId : undefined;
	const replacedTerminal = useSavedTerminal(opensTerminal, { hostId, cloudOrgId: session?.cloud?.orgId });
	const replacedByV2 = Boolean(opensTerminal && replacedTerminal.data?.movedAt);
	useEffect(() => {
		// Back in V1, a project V2 started a new chat for opens the terminal chat it had, until its newer chat is chosen.
		if (replacedByV2 && projectId && opensTerminal) void navigate({ ...sessionNavigateTarget(projectId, opensTerminal, hostId), replace: true });
	}, [hostId, navigate, opensTerminal, projectId, replacedByV2]);
	// A scratchpad session, local or a Cloud standalone agent, has no orchestrator or board.
	const supportsProjectActions = !isScratchpadWorkspace(project) && projectId !== STANDALONE_WORKSPACE_ID;
	const projectActions = useProjectOrchestratorAction({
		projectId: supportsProjectActions ? projectId : undefined,
		project: supportsProjectActions ? project : undefined,
		orchestrator: supportsProjectActions ? orchestrator : undefined,
		source: "topbar",
		sessionId: currentSessionId,
		hostId,
	});
	const { isSpawning, isProjectRestarting, isProvisioning, openNewTask, openOrchestrator } = projectActions;
	const orchestratorReply = useOrchestratorReplyState({
		projectId: supportsProjectActions ? projectId : undefined,
		hostId,
		orchestrator: supportsProjectActions ? orchestrator : undefined,
		viewing: isOrchestrator,
	});
	// ⌘⇧O / Ctrl+Shift+G does what the orchestrator crumb does, or without one
	// the Orchestrator button for the project in scope: open, resume, or spawn. The board registers the same
	// shortcut, but a session page and the board are never mounted together,
	// so it fires once. No-op without a project (root board).
	useSessionShortcut("open-orchestrator", () => {
		if (openTarget) {
			void navigate(projectBotTarget(openTarget));
			return;
		}
		if (!supportsProjectActions || startingOrchestrator) return;
		openOrchestrator();
	});
	useSessionMenuAvailable("open-orchestrator", Boolean(openTarget) || (!isOrchestrator && supportsProjectActions && !isSpawning && !isProjectRestarting && !isProvisioning));
	const orchestratorTooltip = isProjectRestarting ? t("shell.restarting") : isSpawning
		? t("shell.spawning") : orchestrator || openTarget ? t("shell.openOrchestrator") : t("shell.spawnOrchestrator");
	const orchestratorTooltipShortcut = !isProjectRestarting && !isSpawning && (orchestrator || openTarget) ? "open-orchestrator" : undefined;

	const view = isOrchestrator ? "orchestrator" : "worker";
	const openBoard = () => {
		captureTopbarAction("open_board", view);
		void navigate(projectId ? projectNavigateTarget(projectId, hostId) : { to: "/" });
	};
	const archiveTarget = !isOrchestrator && session && canArchiveWorkerSession(session) ? session : undefined;

	// Reading order, left to right. Workers: Orchestrator (quiet, labeled); no
	// emphasized action, the session is the focus. Orchestrators: Board, then
	// New task, the one emphasized action. Open-in and Archive live in the
	// session context / three-dot menus; here only their shortcuts (⌘O and ⌘⇧A)
	// stay.
	return (
		<PageTopbarActions
			data-compact-actions={compactActions ? "true" : "false"}
			data-testid="workspace-topbar-actions"
		>
			{session ? <SessionOwnerTag session={session} /> : null}
			{/* While the org runs on the free hour, the minutes it has left. */}
			{session?.cloud && !hostId ? <FreeCloudChip session={session} /> : null}
			{isOrchestrator ? <ProjectTerminationFeedback projectId={projectId} hostId={hostId} /> : null}
			{/* A worker's way back to its orchestrator, unless the crumb before its tab is one. */}
			{!isOrchestrator && supportsProjectActions && !parent && (!inV2 || isKnownWorker) ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="inline-flex" style={noDragStyle}>
							<Button type="button" size="sm"
								data-telemetry-id="topbar.open_orchestrator"
								aria-label={orchestratorReplyLabel(t("shell.openOrchestrator"), orchestratorReply, t)}
								data-priority="secondary"
								disabled={isSpawning || isProjectRestarting || isProvisioning}
								onClick={() => {
									captureTopbarAction("open_orchestrator", view);
									if (openTarget) void navigate(projectBotTarget(openTarget));
									else void openOrchestrator();
								}}
								variant="quiet"
							>
								<OrchestratorReplyIcon className="size-icon-sm" reply={orchestratorReply} surface="topbar" />
								<span data-compact-label>{t("shell.orchestrator")}</span>
							</Button>
						</span>
					</TooltipTrigger>
					<TooltipContent shortcut={orchestratorTooltipShortcut} side="bottom">{orchestratorReplyLabel(orchestratorTooltip, orchestratorReply, t)}</TooltipContent>
				</Tooltip>
			) : null}
			{sessionAction ? (
				<div className="inline-flex shrink-0 items-center" style={noDragStyle}>
					{sessionAction}
				</div>
			) : null}
			{/* Cloud sessions have no local workspace to hand off to an editor: the
			    local daemon has never heard of them, so querying it just surfaces
			    its 404 as a confusing "Unknown session" error (see workspace.ts's
			    `kind` doc). */}
			{session && !hostId && project?.kind !== CLOUD_PROJECT_KIND ? (
				<SessionOpenEditorShortcut
					key={`open-workspace-${session.id}`}
					sessionId={session.id}
					projectId={session.workspaceId}
					sessionCreatedAt={session.createdAt}
					sessionTerminated={session.isTerminated}
				/>
			) : null}
			{/* A bring-your-own Coder session names the workspace it runs in, so
			    the customer can find it in their own Coder. */}
			{session?.cloud?.coderWorkspaceUrl ? (
				<CoderWorkspaceTopbarButton
					key={`coder-workspace-${session.id}`}
					url={session.cloud.coderWorkspaceUrl}
					style={noDragStyle}
				/>
			) : null}
			{archiveTarget ? (
				<SessionArchiveShortcut
					key={archiveTarget.id}
					session={archiveTarget}
					orchestratorId={orchestrator?.id}
					onKilled={(workspaceId, _orchestratorId, children) => {
						const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? [];
						const fullWorkspace = workspaces.find((w: WorkspaceSummary) => w.id === workspaceId);
						const nextRoute = resolveNextNavigationAfterSessionKill(fullWorkspace, archiveTarget.id, undefined, children === "archive");
						if (nextRoute.target === "session") {
							void navigate(sessionNavigateTarget(workspaceId, nextRoute.sessionId, hostId));
							return;
						}
						if (workspaceId === STANDALONE_WORKSPACE_ID || (workspaceId === project?.id && isScratchpadWorkspace(project))) {
							void navigate({ to: "/" });
							return;
						}
						void navigate(projectNavigateTarget(workspaceId, hostId));
					}}
				/>
			) : null}
			{projectId && terminalOrchestratorId ? (
				<Button type="button" size="sm"
					aria-label={t("shell.earlierTerminalChat")}
					data-priority="secondary"
					onClick={() => void navigate(sessionNavigateTarget(projectId, terminalOrchestratorId, hostId))}
					variant="quiet"
				>
					<SquareTerminal className="size-icon-sm" aria-hidden="true" />
					<span data-compact-label>{t("shell.earlierTerminalChat")}</span>
				</Button>
			) : null}
			{projectId && chatOrchestratorId ? (
				<Button type="button" size="sm"
					aria-label={t("shell.newerChat")}
					data-priority="secondary"
					onClick={() => {
						window.localStorage.setItem(newerChatKey(chatOrchestratorId), "1");
						void navigate(sessionNavigateTarget(projectId, chatOrchestratorId, hostId));
					}}
					variant="quiet"
				>
					<MessageSquare className="size-icon-sm" aria-hidden="true" />
					<span data-compact-label>{t("shell.newerChat")}</span>
				</Button>
			) : null}
			{isOrchestrator ? (
				<>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button type="button" size="sm"
								data-telemetry-id="topbar.open_board"
								aria-label={t("shell.board")}
								data-priority="secondary"
								disabled={startingOrchestrator}
								onClick={openBoard}
								style={noDragStyle}
								variant="quiet"
							>
								<LayoutDashboard className="size-icon-sm" aria-hidden="true" />
								<span data-compact-label>{t("shell.board")}</span>
							</Button>
						</TooltipTrigger>
						<TooltipContent side="bottom">{t("shell.board")}</TooltipContent>
					</Tooltip>
					<Tooltip>
						<TooltipTrigger asChild>
							<span className="inline-flex" style={noDragStyle}>
								<Button type="button" size="sm"
									data-telemetry-id="topbar.new_task"
									aria-label={t("shell.newTask")}
									data-priority="primary"
									disabled={startingOrchestrator || isProjectRestarting || isProvisioning}
									onClick={() => {
										captureTopbarAction("new_task", view);
										openNewTask();
									}}
									variant="primary"
								>
									<Plus className="size-icon-sm" aria-hidden="true" />
									<span data-compact-label>{t("newTask.task")}</span>
								</Button>
							</span>
						</TooltipTrigger>
						<TooltipContent shortcut="new-session" side="bottom">{t("shell.newTask")}</TooltipContent>
					</Tooltip>
				</>
			) : null}
			{/* Separates the session's actions from the inspector and global
			    controls that follow in the same row. */}
			{session || startingOrchestrator ? <span aria-hidden="true" className="topbar-divider" data-testid="session-actions-divider" /> : null}
		</PageTopbarActions>
	);
}

// The keyboard shortcut (⌘O) and native Session menu commands ("Open in Editor",
// "Open in Finder") for local sessions. The visible Open-in menu lives in the
// session right-click and three-dot menus (SessionContextMenuItems).
export function SessionOpenEditorShortcut({
	sessionId,
	projectId,
	sessionCreatedAt,
	sessionTerminated,
}: {
	sessionId: string;
	projectId: string;
	sessionCreatedAt?: string;
	sessionTerminated?: boolean;
}) {
	const { t } = useTranslation();
	const stateQuery = useEditorHandoffState(sessionId, { sessionCreatedAt, sessionTerminated });
	const open = useOpenSessionTarget();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const state = stateQuery.data;
	const targets = state?.targets ?? [];
	const editors = targets.filter((target) => target.kind === "editor");
	const preferred = editors.find((target) => target.id === state?.preferredEditorId);
	const fileManager = targets.find((target) => target.kind === "file_manager");
	const mainTarget = preferred ?? fileManager;
	const workspaceAvailable = state?.workspaceAvailable === true;
	const busy = stateQuery.isPending || open.isPending;
	const mainDisabled = busy || !workspaceAvailable || !mainTarget;

	const launch = (targetId?: OpenTargetId) => {
		const target = targetId ? targets.find((entry) => entry.id === targetId) : preferred;
		open.mutateAsync({ sessionId, projectId, ...(targetId ? { targetId } : {}) }).catch((error: unknown) => {
			showGlobalToast(t("editor.openInTarget", { name: target?.name ?? "" }), error instanceof Error ? error.message : undefined, "error");
		});
	};
	const launchMain = () => (preferred ? launch() : mainTarget && launch(mainTarget.id));

	useSessionShortcut("open-in-editor", () => {
		if (busy || !workspaceAvailable) return;
		launchMain();
	});
	useSessionMenuAvailable("open-in-editor", !mainDisabled);
	useSessionMenuAvailable("open-in-file-manager", !busy && workspaceAvailable && Boolean(fileManager));
	useAppMenuAction("open-in-file-manager", () => {
		if (fileManager) launch(fileManager.id);
	});

	return null;
}

// The archive confirmation behind ⌘⇧A. The visible Archive controls live in the
// inspector's Summary and the sidebar's session menu; the top bar keeps only
// the shortcut. Confirming closes the dialog and returns to the project's
// orchestrator while the daemon finishes, where ProjectTerminationFeedback
// reports progress. Mutation-cache state is filtered by worker ID so rapid
// route switches never carry another worker's error into the current topbar.
export function SessionArchiveShortcut({
	session,
	orchestratorId,
	onKilled,
}: {
	session: WorkspaceSession;
	orchestratorId?: string;
	onKilled: (workspaceId: string, orchestratorId?: string, children?: SessionArchiveChoice["children"]) => void;
}) {
	const [confirmOpen, setConfirmOpen] = useState(false);
	const queryClient = useQueryClient();
	const kill = useTerminateSession();
	const { error, isPending } = useTerminateSessionState(session.id, session.hostId);
	const paneFocused = useFocusedPaneSessionId(session.id) !== undefined;

	const confirmKill = ({ deleteArtifacts, children }: SessionArchiveChoice) => {
		setConfirmOpen(false);
		kill.mutate({ ...session, deleteArtifacts, children });
		onKilled(session.workspaceId, orchestratorId, children);
	};
	useSessionShortcut("archive-session", () => {
		// Another session's pane has focus: archiving this one would act on a
		// session other than the one underlined.
		if (isPending || focusedPaneSessionId(session.id)) return;
		clearTerminateSessionState(queryClient, session.id, session.hostId);
		setConfirmOpen(true);
	});
	useSessionMenuAvailable("archive-session", !isPending && !paneFocused);

	return (
		<>
			<SessionArchiveDialog onConfirm={confirmKill} onOpenChange={setConfirmOpen} open={confirmOpen} session={session} />
			{error ? <TopbarActionError style={noDragStyle}>{error}</TopbarActionError> : null}
		</>
	);
}

export function ProjectTerminationFeedback({ projectId, hostId }: { projectId: string | undefined; hostId?: string }) {
	const { t } = useTranslation();
	const states = useProjectTerminateSessionStates(projectId, hostId);
	if (states.length === 0) return null;

	return (
		<div aria-label={t("shell.sessionTerminationStatus")} className="flex max-w-content-max items-center gap-2">
			{states.map((state) =>
				state.error ? (
					<TopbarActionError className="max-w-48 truncate" key={state.session.id} title={`${state.session.title}: ${state.error}`}>
						{state.error}
					</TopbarActionError>
				) : (
					<span
						className="max-w-40 truncate text-caption text-muted-foreground"
						key={state.session.id}
						role="status"
						title={t(state.cleanupPending ? "shell.workspaceCleanupPending" : "shell.archivingNamed", { title: state.session.title })}
					>
						{t(state.cleanupPending ? "shell.workspaceCleanupPending" : "shell.archivingNamed", { title: state.session.title })}
					</span>
				),
			)}
		</div>
	);
}
