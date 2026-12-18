import { WorkerLabelContext } from "./WorkerLabelContext";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { OrchestratorStartingChat } from "./chat/OrchestratorStartingChat";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	SessionsBoardGridView,
	chipTone,
	largestSession,
	type ChipTone,
} from "@aoagents/product-ui";
import { AlertTriangle, Archive, ChartGantt, Columns2, GitFork, LogOut, RotateCw } from "@/components/app-icons";
import {
	CLOUD_PROJECT_KIND,
	isScratchpadWorkspace,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	isOrchestratorSession,
	isProjectBotWorkspace,
	newestActiveOrchestrator,
	orchestratorHealth,
	workerSessions,
} from "../types/workspace";
import { isArchivedSession } from "../lib/standalone-archive";
import { boardSearchTokens, filterBoardSessions } from "../lib/board-search";
import {
	boardKanbanColumnOrder,
	getKanbanColumnView,
	type KanbanColumnView,
} from "../lib/session-presentation";
import { useSessionMenuAvailable } from "../hooks/useAppMenuCommand";
import { isSettingsPageOpen, useAppShortcut, useSessionShortcut } from "../hooks/useAppShortcut";
import { useTerminateSession } from "../hooks/useTerminateSession";
import { useCloudCp } from "../hooks/useCloudCp";
import { useSessionParticipants } from "../hooks/useSessionParticipants";
import { useCloudProjectsQuery, useRemoteProjectQuery, useWorkspaceQuery, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { projectSandboxProvider, SHARE_FEATURE, startsInPlace as providerStartsInPlace } from "../lib/cloud-offering";
import { useTeamsEnabled } from "../hooks/useTeamsEnabled";
import { ShareSessionDialog } from "./ShareSessionDialog";
import { BoardWelcome, ProjectBoardEmpty } from "./BoardEmptyStates";
import { ProjectImportOffer } from "./ProjectImportOffer";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { ToolbarSearch } from "./PageToolbar";
import { restartProjectOrchestrator } from "../lib/restart-orchestrator";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { demoBoardSessions } from "../lib/demo-board-sessions";
import { useUiStore } from "../stores/ui-store";
import { canLeaveSharedProject, useLeaveShareSupported } from "../lib/leave-share";
import { DaemonStartupLoader } from "./DaemonStartupLoader";
import { useBoardPresentation } from "../hooks/useBoardPresentation";
import { useProjectOrchestratorAction } from "../hooks/useProjectOrchestratorAction";
import { openRemoteOrchestrator } from "../lib/remote-orchestrator";
import { labelForHost } from "../lib/host-clients";
import { HostOfflineStatus } from "./HostOfflineStatus";
import { useRemoteHostAnsweredAt } from "../lib/remote-chat-cache";
import { offlineReason } from "../lib/remote-host-offline";
import { cn } from "../lib/utils";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { LOCAL_HOST, refKey, sessionUiKey } from "../lib/hosts";
import { useShellMaybe } from "../lib/shell-context";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { ProjectTerminationFeedback } from "./SessionTopbarActions";
import { ProjectBoardActions } from "./ProjectBoardActions";
import { useDiagnosticsEnabled, usePressureState, useSessionMemory } from "../hooks/useSessionMemory";
import { AppMemoryIndicator, toSessionFacts } from "./SessionMemoryPanel";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { BaseCIBanner, WakeAgentAnyway } from "./BaseCIFailure";
import { SessionsGantt } from "./SessionsGantt";
import { SessionsGraph } from "./SessionsGraph";
import { useViewPreferencesStore, type BoardView } from "../stores/view-preferences-store";
import { recordManualWorkerOpen } from "../lib/session-management-telemetry";
import {
	BoardSessionCardAdapter,
	sessionsBoardLabels,
} from "./SessionsBoardAdapters";

/** Focus here keeps Cmd/Ctrl+F for itself (its own find, or plain text editing). */
const BOARD_FIND_YIELDS_TO = "[role='dialog'], input, textarea, [contenteditable='true'], [role='textbox'], .xterm, .terminal-surface, .monaco-editor, .cm-editor, iframe, webview, [data-chat-find-scope], [data-chat-find-surface]";

/** The session opened from a board, per history entry; null when the mouse opened it, so no card lights up on return. */
const openedSessions = new Map<string, string | null>();
const historyEntryKey = (): string => window.history.state?.__TSR_key ?? "";

type SessionsBoardProps = {
	/** When set, the board shows only this project's sessions. */
	projectId?: string;
	hostId?: string;
	cloudScope?: boolean;
};

export function SessionsBoard({ projectId, hostId, cloudScope }: SessionsBoardProps) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const shell = useShellMaybe();
	const connected = useConnectedHosts().includes(hostId ?? "");
	const hostOffline = Boolean(hostId) && !connected;
	const savedHost = hostId ? shell?.remoteHosts?.find((host) => host.hostId === hostId) : undefined;
	const hostLabel = hostId ? labelForHost(hostId) ?? savedHost?.label ?? hostId : undefined;
	const scopeKey = refKey({ host: hostId ?? LOCAL_HOST, id: projectId ?? "all" });
	// Lanes follow the daemon's delivery order: building -> validating ->
	// in review -> ready. The middle two are one review-feedback loop, split by
	// whose turn it is.
	const columns: KanbanColumnView[] = boardKanbanColumnOrder.map((column) => getKanbanColumnView(column, t));
	const localWorkspaceQuery = useWorkspaceQuery();
	const remoteProjectQuery = useRemoteProjectQuery(hostId ?? "", projectId ?? "");
	const hostAnsweredAt = useRemoteHostAnsweredAt(hostId ?? "");
	const workspaces = useMemo(() => {
		if (hostId) return remoteProjectQuery.data ? [remoteProjectQuery.data] : [];
		const all = localWorkspaceQuery.data ?? [];
		return projectId ? all.filter((candidate) => candidate.id === projectId
			&& (cloudScope === undefined || (candidate.kind === CLOUD_PROJECT_KIND) === cloudScope)) : all;
	}, [hostId, projectId, cloudScope, localWorkspaceQuery.data, remoteProjectQuery.data]);
	const workspace = projectId ? workspaces[0] : undefined;
	const workerLabels = Boolean(workspace && isProjectBotWorkspace(workspace));
	// A Freestyle or boat cloud project's orchestrator starts in place (see
	// OrchestratorStartingChat); its session does not exist yet, so the
	// project's provider decides, as the control plane's does.
	// Only this machine's cloud projects start in place: a remote host's board
	// never reads this machine's cloud settings (as useCloudCp below).
	const localCloudBoard = !hostId && workspace?.kind === CLOUD_PROJECT_KIND;
	const cloudProjects = useCloudProjectsQuery({ enabled: localCloudBoard });
	const offering = useCloudOffering(localCloudBoard);
	const cloudProject = cloudProjects.data?.find((candidate) => candidate.id === projectId);
	const startsInPlace = localCloudBoard && cloudProject !== undefined &&
		providerStartsInPlace(projectSandboxProvider(cloudProject.config, offering));
	// Board chrome stays route-oriented; project context remains in the sidebar.
	const boardLabel = t("shell.board");
	const liveSessions = workspaces.flatMap((workspace) => workerSessions(workspace.sessions)).filter((session) => !session.needsResume || isArchivedSession(session));
	const demoWorkspaceId = projectId ?? workspaces[0]?.id;
	const isDaemonSnapshot = typeof window !== "undefined" && Boolean((window as { __aoDaemonSnapshot?: boolean }).__aoDaemonSnapshot);
	const sessions = !hostId && usesPreviewWorkspaceData && !isDaemonSnapshot && demoWorkspaceId && liveSessions.length === 0
		? demoBoardSessions(demoWorkspaceId)
		: liveSessions;
	const orchestrator = projectId ? newestActiveOrchestrator(workspaces[0]?.sessions ?? []) : undefined;
	const projectActions = useProjectOrchestratorAction({
		projectId,
		project: workspace,
		orchestrator,
		source: "board",
		hostId,
	});
	const { isProjectRestarting, isProvisioning } = projectActions;
	// A boat or Freestyle cloud project just created starts its orchestrator on its own
	// (only those are flagged, see CreateProjectFlow), so it opens on the
	// orchestrator starting in place rather than on an empty board.
	const autoStartFlagged = useUiStore((state) => !hostId && projectId !== undefined && state.autoStartOrchestratorProjectIds.has(projectId));
	const autoStartPending = autoStartFlagged && !orchestrator;
	const { openOrchestrator } = projectActions;
	useEffect(() => {
		if (!autoStartFlagged || !projectId) return;
		if (orchestrator) {
			useUiStore.getState().setAutoStartOrchestrator(projectId, false);
			return;
		}
		if (workspace?.kind !== CLOUD_PROJECT_KIND || !startsInPlace) return;
		// Read the store, not this render: the flag is consumed exactly once.
		const ui = useUiStore.getState();
		if (!ui.autoStartOrchestratorProjectIds.has(projectId)) return;
		ui.setAutoStartOrchestrator(projectId, false);
		openOrchestrator();
	}, [autoStartFlagged, openOrchestrator, orchestrator, projectId, startsInPlace, workspace?.kind]);
	// A Cloud standalone agent has no board: its one session is the agent.
	// Arriving on its project route leaves for Home.
	useEffect(() => {
		if (workspace?.standaloneAgent) void navigate({ to: "/", replace: true });
	}, [navigate, workspace?.standaloneAgent]);
	useSessionShortcut("open-orchestrator", () => {
		if (!projectId || projectId === STANDALONE_WORKSPACE_ID || isScratchpadWorkspace(workspace) || workspace?.shared) return;
		projectActions.openOrchestrator();
	}, Boolean(projectId) && !projectActions.isSpawning && !isProvisioning);
	useSessionMenuAvailable(
		"open-orchestrator",
		Boolean(projectId) && projectId !== STANDALONE_WORKSPACE_ID && !isScratchpadWorkspace(workspace) && !workspace?.shared && !projectActions.isSpawning && !isProvisioning,
	);
	const setProjectRestarting = useUiStore((state) => state.setProjectRestarting);
	const setOrchestratorReplacementError = useUiStore((state) => state.setOrchestratorReplacementError);
	const setOrchestratorStartupError = useUiStore((state) => state.setOrchestratorStartupError);
	const health = workspace ? orchestratorHealth(workspace, isProjectRestarting) : { state: "ok" as const };
	// Someone this project was shared with works through what was shared and
	// the owner's orchestrator: they can't start tasks or an orchestrator
	// here, so the board offers neither and doesn't ask them to.
	const guest = Boolean(workspace?.shared);
	const leaveSupported = useLeaveShareSupported();
	const leaveOrgId = !hostId && workspace && canLeaveSharedProject(workspace.shared) && leaveSupported ? workspace.cloudOrgId : undefined;
	const leaveButton = leaveOrgId && workspace ? (
		<Button
			type="button"
			size="sm"
			variant="quiet"
			onClick={() => useUiStore.getState().openLeaveShare({
				kind: "project", orgId: leaveOrgId, projectId: workspace.id, name: workspace.name,
			})}
		>
			<LogOut className="size-icon-sm" aria-hidden="true" />
			<span data-compact-label="">{t("share.leaveProject")}</span>
		</Button>
	) : null;
	// The archive itself is the shell's modal; the board only shows its count.
	const archivedCount = sessions.filter(isArchivedSession).length;
	const activeSessions = sessions.filter((candidate) => !isArchivedSession(candidate));
	// Who is in each shared cloud session, read without joining any of them.
	const participantsBySession = useSessionParticipants(activeSessions, !hostId);
	const cloudBoard = !hostId && activeSessions.some((session) => Boolean(session.cloud));
	const { userId: cloudUserId } = useCloudCp(cloudBoard);
	// Share on a card, as the session header has it: only the session's own
	// organization shares it, once WorkOS enables sharing for that organization,
	// and a standalone agent shared with this person stays its owner's to share.
	const shareOffering = useCloudOffering(cloudBoard);
	const teams = useTeamsEnabled();
	const sharingEnabled = cloudBoard && shareOffering.features?.includes(SHARE_FEATURE) === true;
	const canShareSession = (session: WorkspaceSession): boolean => {
		if (!sharingEnabled || !session.cloud || session.isTerminated === true || isOrchestratorSession(session)) return false;
		if (session.cloud.orgId !== shareOffering.org?.id) return false;
		const owner = workspaces.find((candidate) => candidate.id === session.workspaceId);
		return !(owner?.standaloneAgent && owner.shared);
	};
	// The card the share dialog is for, kept while it closes so its content stays put.
	const [shareTarget, setShareTarget] = useState<WorkspaceSession | null>(null);
	const [shareOpen, setShareOpen] = useState(false);
	const shareTargetWorkspace = shareTarget ? workspaces.find((candidate) => candidate.id === shareTarget.workspaceId) : undefined;
	// A silent agent is not working: it waits with the stopped ones for a
	// person. The daemon's column already says so; this only places a silent
	// session an older daemon sent without one.
	const boardSessions = activeSessions.map((session) =>
		!session.kanbanColumn && (session.status === "no_signal" || (!session.cloud && session.displayStatus === "No signal"))
			? // A cloud session's lane is the cloud's; a lane-less no_signal one is still working there.
				{ ...session, kanbanColumn: session.cloud ? ("building" as const) : ("needs_attention" as const) }
			: session,
	);
	// Search narrows the cards already loaded for this board; lanes and their
	// order are the grid's, so a match stays where it was. Each board scope
	// starts unfiltered (the local project route keeps this component mounted).
	const [searchQuery, setSearchQuery] = useState("");
	const [searchScope, setSearchScope] = useState(scopeKey);
	if (searchScope !== scopeKey) {
		setSearchScope(scopeKey);
		setSearchQuery("");
	}
	// Typing narrows on a deferred render; clearing (or a new scope) restores
	// the whole board at once instead of one render with the old query.
	const deferredQuery = useDeferredValue(searchQuery);
	const deferredSearchQuery = searchQuery === "" ? "" : deferredQuery;
	const boardRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const sessionId = openedSessions.get(historyEntryKey());
		if (sessionId === undefined) return;
		const frame = requestAnimationFrame(() => {
			if (document.activeElement !== document.body) return;
			const board = boardRef.current;
			const card = sessionId === null ? null : board?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(sessionId)}"] > button`);
			(card ?? board?.querySelector("h1"))?.focus();
		});
		return () => cancelAnimationFrame(frame);
	}, [scopeKey]);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const searching = boardSearchTokens(deferredSearchQuery).length > 0;
	const visibleBoardSessions = filterBoardSessions(boardSessions, deferredSearchQuery);
	const boardView: BoardView = useViewPreferencesStore((state) => state.boardView);
	const setBoardView = useViewPreferencesStore((state) => state.setBoardView);
	// Graph and Gantt show orchestrators and archived parents too. Searching
	// them keeps each match's ancestors, which the views dim, so a match stays
	// in its tree.
	const hierarchySessions = workspaces.flatMap((candidate) => candidate.sessions);
	const hierarchyEmpty = !hierarchySessions.some((session) => !isArchivedSession(session));
	const hierarchyMatches = searching ? filterBoardSessions(hierarchySessions.filter((session) => !isArchivedSession(session)), deferredSearchQuery) : hierarchySessions;
	const searchMissed = searching && (boardView === "lanes"
		? boardSessions.length > 0 && visibleBoardSessions.length === 0
		: !hierarchyEmpty && hierarchyMatches.length === 0);
	const clearSearch = () => {
		setSearchQuery("");
		// The button that cleared it goes away with the empty state.
		requestAnimationFrame(() => searchInputRef.current?.focus());
	};
	// Cmd/Ctrl+F is find-in-chat's chord, claimed by whichever surface is in
	// front. The board takes it while its field is on screen, unless a dialog,
	// terminal, editor or another field has focus, or a chat on screen owns it.
	const canFocusSearch = useCallback(() => {
		const input = searchInputRef.current;
		if (!input || input.getClientRects().length === 0 || isSettingsPageOpen() || useUiStore.getState().archiveModal) return false;
		const focused = document.activeElement;
		if (focused === input) return true;
		if (focused instanceof Element && focused !== document.body) {
			if (focused.closest(BOARD_FIND_YIELDS_TO)) return false;
			if (boardRef.current?.contains(focused)) return true;
		}
		return !Array.from(document.querySelectorAll("[data-chat-find-surface]")).some((surface) => surface.getClientRects().length > 0);
	}, []);
	useAppShortcut("find-in-chat", () => {
		searchInputRef.current?.focus();
		searchInputRef.current?.select();
	}, true, canFocusSearch);
	const boardLabels = sessionsBoardLabels(t, workerLabels);
	const presentation = useBoardPresentation({
		projectId,
		isSuccess: localWorkspaceQuery.isSuccess,
		isError: localWorkspaceQuery.isError,
		hasProjects: workspaces.length > 0,
		hasWorkerSessions: liveSessions.length > 0,
	});
	const showStartup = !hostId && presentation.showStartup;
	const showWelcome = !hostId && presentation.showWelcome;
	const showProjectEmpty = hostId
		? connected && remoteProjectQuery.isSuccess && Boolean(workspace) && liveSessions.length === 0
		: presentation.showProjectEmpty;
	// Memory and CPU monitoring is a developer tool: the light, the card chips
	// and the window behind them only exist with Diagnostics on in Developer mode.
	// They read this machine, so another machine's board shows none of them.
	const diagnostics = useDiagnosticsEnabled();
	// The light leads the board's actions, before the Task button, not in the archive bar.
	const memoryLight = diagnostics && !hostId ? <AppMemoryIndicator /> : null;
	// Per-session readings feed each card's resource chip. Chips are grey
	// unless the machine is tight and the card is part of the fix (idle, or
	// the single largest).
	const sessionMemory = useSessionMemory(projectId, !hostId).data;
	const memoryBySession = diagnostics ? sessionMemory : undefined;
	const pressure = usePressureState(!hostId);
	const chipToneOf = useMemo(() => {
		const now = Date.now();
		const facts = sessions
			.filter((session) => session.isTerminated !== true && !isOrchestratorSession(session))
			.map((session) => toSessionFacts(session, memoryBySession?.get(session.id), now));
		const largest = largestSession(facts);
		return (session: WorkspaceSession): ChipTone =>
			chipTone(pressure ?? "fine", facts.find((f) => f.id === session.id) ?? toSessionFacts(session, memoryBySession?.get(session.id), now), largest);
	}, [sessions, memoryBySession, pressure]);
	const hasArchive = archivedCount > 0;
	const terminateSession = useTerminateSession();
	const activeScopeRef = useRef(scopeKey);
	activeScopeRef.current = scopeKey;
	const openSession = useCallback((session: WorkspaceSession) => {
		const card = document.activeElement?.closest<HTMLElement>("[data-session-id]");
		openedSessions.set(historyEntryKey(), card?.dataset.sessionId === session.id ? session.id : null);
		if (session.kind === "worker") recordManualWorkerOpen(session.id, hostId);
		void navigate(sessionNavigateTarget(session.workspaceId, session.id, hostId));
	}, [navigate, hostId]);
	// A card's next step can name the session that owns a PR it waits on; open
	// it like any card, when it is one of these workspaces' sessions.
	const sessionsById = useMemo(
		() => new Map(workspaces.flatMap((workspace) => workspace.sessions).map((session) => [session.id, session])),
		[workspaces],
	);
	const openSessionFor = useCallback((sessionId: string) => {
		const target = sessionsById.get(sessionId);
		return target ? () => openSession(target) : undefined;
	}, [sessionsById, openSession]);
	const openSessionArtifact = useCallback((session: WorkspaceSession, path: string) => {
		useUiStore.getState().requestWorkspaceFileOpen(session.id, path, hostId, "artifact");
		openSession(session);
	}, [openSession, hostId]);
	const openSessionArtifacts = useCallback((session: WorkspaceSession) => {
		const uiKey = sessionUiKey(session.id, hostId);
		useUiStore.getState().initializeInspectorSession(uiKey, Boolean(session.previewUrl), true);
		useUiStore.getState().setInspectorView(uiKey, "artifacts");
		useUiStore.getState().setInspectorOpen(uiKey, true);
		openSession(session);
	}, [openSession, hostId]);

	const restartOrchestrator = async () => {
		if (!projectId || isProjectRestarting || isProvisioning) return;
		if (hostId) {
			if (!connected) return;
			setProjectRestarting(projectId, true, hostId);
			setOrchestratorStartupError(projectId, null, hostId);
			try {
				const sessionId = await openRemoteOrchestrator(hostId, projectId, orchestrator, undefined, true, "restart");
				await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
				if (activeScopeRef.current === scopeKey) void navigate(sessionNavigateTarget(projectId, sessionId, hostId));
			} catch (error) {
				setOrchestratorStartupError(projectId, error instanceof Error ? error.message : t("shell.couldNotSpawn"), hostId);
			} finally {
				setProjectRestarting(projectId, false, hostId);
			}
			return;
		}
		await restartProjectOrchestrator({
			projectId,
			queryClient,
			navigate,
			setProjectRestarting,
			setOrchestratorReplacementError,
		});
	};

	const viewSwitch = (
		<div aria-label={t("board.view.label")} className="flex items-center gap-0.5" role="group">
			{([["lanes", Columns2, t("board.view.lanes")], ["graph", GitFork, t("board.view.graph")], ["gantt", ChartGantt, t("board.view.gantt")]] as const).map(([value, Icon, label]) => (
				<Tooltip key={value}>
					<TooltipTrigger asChild>
						<Button aria-label={label} aria-pressed={boardView === value} data-active={boardView === value} onClick={() => setBoardView(value)} size="icon-sm" type="button" variant="ghost">
							<Icon aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{label}</TooltipContent>
				</Tooltip>
			))}
		</div>
	);
	// One card for both views, so the graph has the lanes' PR, CI and review
	// facts and the same actions.
	const renderSessionCard = (session: WorkspaceSession) => (
		<BoardSessionCardAdapter
			backgroundTasks={!hostId || connected ? <WakeAgentAnyway hostId={hostId} session={session} /> : undefined}
			participants={participantsBySession.get(session.id)}
			me={cloudUserId}
			memory={memoryBySession?.get(session.id)}
			memoryTone={chipToneOf(session)}
			onOpen={() => openSession(session)}
			openSessionFor={openSessionFor}
			onOpenArtifact={(path) => openSessionArtifact(session, path)}
			onOpenArtifacts={() => openSessionArtifacts(session)}
			// An orchestrator in the graph or Gantt is archived from its own view, not by a slip on a card.
			onTerminate={(!hostId || connected) && !isOrchestratorSession(session) ? ({ deleteArtifacts, children }) => terminateSession.mutate({ ...session, deleteArtifacts, children }) : undefined}
			onShare={canShareSession(session) ? () => {
				setShareTarget(session);
				setShareOpen(true);
			} : undefined}
			session={session}
		/>
	);
	const search = (
		<>
			{viewSwitch}
			<ToolbarSearch persistent inputRef={searchInputRef} label={t("board.search")} query={searchQuery} onQueryChange={setSearchQuery} shortcut="find-in-chat" />
		</>
	);
	const actions = projectId && (!hostId || connected) ? (
		<>
			{savedHost?.missedCheck ? <HostOfflineStatus host={savedHost} hostId={hostId} label={savedHost.label} /> : null}
			<ProjectTerminationFeedback projectId={projectId} hostId={hostId} />
			{memoryLight}
			{search}
			{guest ? leaveButton : <ProjectBoardActions actions={projectActions} placement="header" quiet={showProjectEmpty} cloud={workspace?.kind === CLOUD_PROJECT_KIND} />}
		</>
	) : hostOffline ? (
		<>
			{search}
			<HostOfflineStatus host={savedHost} hostId={hostId} label={savedHost?.label ?? ""} updatedAt={workspace ? hostAnsweredAt : undefined} />
		</>
	) : (
		<>
			{memoryLight}
			{search}
		</>
	);

	useTelemetrySurface("board", !(projectId && (isProvisioning || projectActions.isSpawning || autoStartPending)));
	if (projectId && (isProvisioning || projectActions.isSpawning || autoStartPending)) {
		return <OrchestratorStartingChat
			cloud={workspace?.kind === CLOUD_PROJECT_KIND || autoStartPending}
			freestyle={startsInPlace || autoStartPending}
			coderWorkspaceUrl={workspace?.sessions.find((session) => session.kind === "orchestrator")?.cloud?.coderWorkspaceUrl}
			harness={workspace?.orchestratorAgent ?? workspace?.sessions.find((session) => session.kind === "orchestrator")?.provider}
		/>;
	}

	return (
		<WorkerLabelContext.Provider value={workerLabels}>
		<div className="relative flex h-full min-h-0 flex-col bg-background text-foreground" data-testid="board" data-telemetry-surface="board" ref={boardRef} data-host-id={hostId} data-project-id={projectId}>
			<PageTopbar
				data-telemetry-zone="board.topbar"
				lead={showWelcome ? undefined : (
					<PageTopbarTitle
						as="h1"
						tabIndex={-1}
						data-testid="board-topbar-label"
					>
						{boardView === "graph" ? t("board.view.graph") : boardView === "gantt" ? t("board.view.gantt") : boardLabel}
						{hostLabel ? <span className="truncate text-muted-foreground">· {hostLabel}</span> : null}
					</PageTopbarTitle>
				)}
				actions={showWelcome ? undefined : actions}
			/>
			{connected && remoteProjectQuery.isError ? <p role="alert" className="px-4 py-3 text-sm text-destructive">{t("shell.couldNotLoadProjects")}</p> : null}
			{hostId && remoteProjectQuery.isSuccess && !workspace ? <p role="alert" className="px-4 py-3 text-sm text-destructive">{t("session.notFound")}</p> : null}

			{!showWelcome && (!hostId || connected) ? (
				// Above the lanes, not in them: the lanes shrink to fit under it.
				<BaseCIBanner hostId={hostId} openSessionFor={openSessionFor} sessions={boardSessions} workspaces={workspaces} />
			) : null}
			<div className={cn("min-h-0 flex-1 overflow-hidden", hostOffline && workspace && "opacity-75")} data-host-offline={hostOffline && workspace ? "" : undefined}>
				{projectId && !guest && health.state !== "ok" && (!hostId || connected) ? (
					<div className="mx-3 my-3 flex items-center gap-3 rounded-md border border-border bg-surface px-3 py-2 text-xs text-muted-foreground" data-telemetry-zone="board.notice">
						<AlertTriangle className="size-icon-md shrink-0 text-warning" aria-hidden="true" />
						<span className="min-w-0 flex-1">{health.message}</span>
						{health.state === "agent_setting_changed" || health.state === "duplicates" ? (
							// A changed agent setting leaves the running orchestrator working,
							// so restarting it is offered, not pressed for.
							<Button type="button" size="sm" disabled={isProjectRestarting} onClick={() => void restartOrchestrator()} variant={health.state === "duplicates" ? "primary" : "secondary"}>
								<RotateCw className="size-icon-sm" aria-hidden="true" />
								{t("shell.restart")}
							</Button>
						) : null}
					</div>
				) : null}
			{workspace?.folderMissing ? (
				<div className="mx-3 my-3 flex items-center gap-3 rounded-md border border-border bg-surface px-3 py-2 text-xs text-muted-foreground" data-telemetry-zone="board.notice">
					<AlertTriangle className="size-icon-md shrink-0 text-warning" aria-hidden="true" />
					<span className="min-w-0 flex-1">{t("home.folderMissing")}</span>
				</div>
			) : null}
			{projectId && isProvisioning ? (
				<div
					className="mx-3 my-3 flex items-center gap-3 rounded-md border border-border bg-surface px-3 py-2 text-xs text-muted-foreground"
					data-telemetry-zone="board.notice"
					role="status"
				>
					<span
						className="size-icon-md shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent"
						aria-hidden="true"
					/>
					<span className="min-w-0 flex-1">
						{t("shell.provisioning", { defaultValue: "Setting up the project — starting the orchestrator…" })}
					</span>
				</div>
			) : null}
				{!hostId && (presentation.workspaceStartupState === "error" || localWorkspaceQuery.isError) ? (
					<p className="py-10 text-center text-xs text-passive" data-telemetry-zone="board.empty">{t(workerLabels ? "bots.sessions.loadFailed" : "shell.couldNotLoadSessions")}</p>
				) : hostOffline && !workspace ? (
					<div className="flex h-full min-h-0 items-center justify-center overflow-y-auto" data-testid="board-host-offline-empty" data-telemetry-zone="board.empty">
						<div className="flex w-full max-w-xl flex-col items-center px-4 pb-empty-offset-y text-center">
							<h2 className="text-subtitle font-semibold tracking-tight text-foreground">{hostLabel}</h2>
							<p className="mt-2 text-control leading-relaxed text-muted-foreground">{offlineReason(savedHost, t)}</p>
						</div>
					</div>
				) : hostId && !workspace ? null : showWelcome ? (
				<BoardWelcome />
				) : showProjectEmpty && (boardView === "lanes" || hierarchyEmpty) ? (
					<ProjectBoardEmpty
						actions={guest ? null : <ProjectBoardActions actions={projectActions} placement="empty" />}
						offer={projectId && !hostId ? <ProjectImportOffer className="mt-8 w-full text-left" projectId={projectId} /> : null}
					/>
				) : searchMissed ? (
					<div className="flex h-full min-h-0 flex-col items-center justify-center gap-1 px-4 pb-empty-offset-y text-center" data-testid="board-search-empty" data-telemetry-zone="board.empty">
						<p className="text-control font-medium text-foreground" role="status">
							{t(workerLabels ? "worker.noMatches" : "board.searchNoMatches", { query: deferredSearchQuery.trim() })}
						</p>
						<Button type="button" variant="quiet" size="sm" onClick={clearSearch}>
							{t("board.searchClear")}
						</Button>
					</div>
				) : boardView === "graph" ? (
					// Every live session is a node, and an archived one whose open PR a live one waits on.
					<SessionsGraph context={searching ? hierarchySessions : undefined} openSessionFor={openSessionFor} renderSessionCard={renderSessionCard} sessions={hierarchyMatches} />
				) : boardView === "gantt" ? (
					<SessionsGantt context={searching ? hierarchySessions : undefined} renderSessionCard={renderSessionCard} sessions={hierarchyMatches} />
				) : (
					<SessionsBoardGridView
						columns={columns}
						key={scopeKey}
						labels={boardLabels}
						renderSessionCard={renderSessionCard}
						sessions={visibleBoardSessions}
					/>
				)}
			</div>

			{hasArchive ? (
				// Even 4px gap to the divider and the panel's bottom and left edges; the
				// 30px button puts its text on the same line as the sidebar's Sign in.
				<div className="flex shrink-0 items-center border-t border-border p-1" data-telemetry-zone="board.footer">
					<Button
						aria-haspopup="dialog"
						aria-label={t(workerLabels ? "worker.archivedCount" : "shell.archivedSessionsAria", { count: archivedCount })}
						data-testid="board-archive-button"
						// The shell's archive modal, the same one the sidebar and Cmd+K open.
						onClick={(event) => useUiStore.getState().openArchive({ scope: workerLabels ? "workers" : undefined, projectId, hostId, cloudProject: cloudScope, returnFocus: event.currentTarget })}
						// The xs button at 30px (no Button size is 30).
						className="h-7.5 gap-1 px-2 text-xs"
						size="none"
						type="button"
						variant="quiet"
					>
						<Archive className="size-icon-sm" aria-hidden="true" />
						{t(workerLabels ? "worker.archived" : "shell.archivedSessions")}
						<span className="tabular-nums text-passive">{archivedCount}</span>
					</Button>
				</div>
			) : null}
			{showStartup ? <DaemonStartupLoader /> : null}
			{shareTarget?.cloud ? (
				<ShareSessionDialog
					open={shareOpen}
					onOpenChange={setShareOpen}
					orgId={shareTarget.cloud.orgId}
					projectId={shareTarget.workspaceId}
					sessionId={shareTarget.id}
					sessionName={shareTarget.title}
					projectName={shareTargetWorkspace?.name}
					people={teams}
					standaloneAgent={shareTargetWorkspace?.standaloneAgent}
					viewOnly={Boolean(shareTarget.cloud.automationRunId)}
				/>
			) : null}
		</div>
		</WorkerLabelContext.Provider>
	);
}
