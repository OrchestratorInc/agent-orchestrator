import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiErrorException } from "../lib/api-error-exception";
import { useWindowZoomFactor } from "../hooks/useWindowZoomFactor";
import { useSyncNotificationsRevamp } from "../hooks/useSyncNotificationsRevamp";
import { useAutoSpawnPauseNotice } from "../hooks/useAutoSpawnPauseNotice";
import { evictArtifactFramesForCloud, evictArtifactFramesForHost, keepArtifactFrameHosts } from "../lib/artifact-frame-cache";
import { AppBrowserLinkContext } from "../components/AppLink";
import { useSessionBrowserLink } from "../hooks/useSessionBrowserLink";
import { CatchBoundary, createFileRoute, Outlet, useMatch, useNavigate, useParams, useRouter, useRouterState } from "@tanstack/react-router";
import { isCancelledError, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { lazy, memo, Suspense, type ComponentProps, type CSSProperties, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FolderPlus } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { MainViewVisibleContext } from "../lib/main-view-visibility";
import { beginTerminalTypeAhead, cancelUnboundTerminalTypeAhead } from "../lib/terminal-type-ahead";
import { CommandPalette } from "../components/CommandPalette";
import { useLatestCallback } from "../hooks/useStable";
import { isRemoveTarget, resetRemovalForAddedProject, useRemoveProject } from "../hooks/useRemoveProject";
import { CenterPanelShell } from "../components/CenterPanelShell";
import { DaemonFailureBanner } from "../components/DaemonFailureBanner";
import { DaemonStartupLoader } from "../components/DaemonStartupLoader";
import { NotificationRuntime } from "../components/NotificationCenter";
import { HarnessUpdateNotice } from "../components/HarnessUpdateNotice";
import { TrayRuntime } from "../components/TrayRuntime";
import { BrowserTurnRuntime } from "../components/BrowserTurnRuntime";
import { CloudBotMentionRuntime } from "../components/chat/CloudBotMentionRuntime";
import { SharedWithYouNotifier } from "../components/teams/SharedWithYouNotifier";
import { CloudModelCatalogWarmer } from "../components/CloudModelCatalogWarmer";
import { NewTaskNavigator } from "../components/NewTaskNavigator";
import { FirstRunOnboarding } from "../components/onboarding/FirstRunOnboarding";
import { ArchiveOnMergeNotice } from "../components/ArchiveOnMergeNotice";
import { OrchestratorV2IntroHost } from "../components/projectbots/OrchestratorV2IntroHost";
import { projectDefaultsConfig, readProjectDefaults, remoteProjectDefaults, type ProjectDefaults } from "../lib/project-defaults";
import { FirstTaskFunnel } from "../components/onboarding/FirstTaskFunnel";
import { ArchiveModalHost } from "../components/ArchiveModalHost";
import { SidebarToastProvider } from "../components/SidebarToastSlot";
import { CloudAccessPrompt } from "../components/CloudAccessPrompt";
import { GlobalToast } from "../components/GlobalToast";
import { SettingsPane, SettingsProvider, useSettingsPage } from "../components/SettingsDialog";
import { ShareLinkHost } from "../components/OpenShareLinkDialog";
import { SharedArtifactLinkHost } from "../components/SharedArtifactLinkHost";
import { SlackConnectHost } from "../components/SlackConnectHost";
import { KeyboardShortcutsDialog } from "../components/KeyboardShortcutsDialog";
import { QuitConfirmDialog } from "../components/QuitConfirmDialog";
import { chatDraftDialogCopy, flushAndGetWindowChatDraftRisks, getWindowChatDraftRisks, hasWindowChatDraftHolds, windowChatDraftHoldsSettled } from "../lib/chat-draft-boundary";
import { unsavedFileQuitGuard } from "../lib/unsaved-file-guard";
import { ExitFeedbackPrompt } from "../components/ExitFeedbackPrompt";
import { PageTopbar } from "../components/PageTopbar";
import { SessionTopbarProvider } from "../components/SessionTopbarPortal";
import { OrchestratorReplacementDialog } from "../components/OrchestratorReplacementDialog";
import { RestartToUpdateDialog } from "../components/RestartToUpdateDialog";
import { SessionImportDialog } from "../components/SessionImportDialog";
import { MoveSessionDialog } from "../components/MoveSessionDialog";
import { NewOrchestratorDialog } from "../components/projectbots/NewOrchestratorOnboarding";
import { CloudSuggestionsHost } from "../components/cloud-suggestions/CloudSuggestionsHost";
import { MoveSessionsDialog } from "../components/cloud-suggestions/MoveSessionsDialog";
import { LeaveShareDialog } from "../components/LeaveShareDialog";
import { useFinishUnfinishedMoves } from "../lib/move-finish";
import { Sidebar } from "../components/Sidebar";
import { orchestratorSidebarLayout, projectBotTarget, shownSidebarOrchestrators, sidebarOrchestrators } from "../components/projectbots/ProjectBotsSidebar";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { SidebarV2 } from "../components/SidebarV2";
import { useLeftSidebarV2Enabled } from "../lib/left-sidebar-v2";
import type { CreateProjectInput } from "../components/CreateProjectFlow";
import { useRemoteHosts } from "../hooks/useRemoteHosts";
import { useHostUpdatePolling } from "../hooks/useHostUpdates";
import { SidebarProvider } from "../components/ui/sidebar";
import { TitlebarNav, useCanGoForward } from "../components/TitlebarNav";
import { SwipeNavigation } from "../components/SwipeNavigation";
import { WindowTitlebar } from "../components/WindowTitlebar";
import { preloadXtermTerminal, TerminalCacheProvider } from "../components/TerminalPane";
import { scheduleIdle } from "../lib/idle";
import { LazyChunkBoundary, LazyChunkErrorPanel } from "../components/LazyChunkBoundary";
import { loadedSessionView, loadSessionView } from "../lib/session-view-chunk";
import type { SessionView as LoadedSessionView } from "../components/SessionView";
import { agentModelsQueryOptions } from "../hooks/useAgentModelsQuery";
import { useDaemonStatus } from "../hooks/useDaemonStatus";
import { showsSavedProject } from "../lib/sidebar-snapshot";
import { useOpenShellTerminal } from "../hooks/useShellTerminals";
import { useDocumentFlag } from "../hooks/useElementFlag";
import { useIsMobile } from "../hooks/use-mobile";
import { useWindowFullScreen } from "../hooks/useWindowFullScreen";
import { retainLinkedCloudProject, retainLinkedCloudSession, sharedCloudWorkspacesQueryKey, useCloudProjectsQuery, useCloudSessionsQuery, useRemoteWorkspaces, useSharedCloudWorkspacesQuery, useWorkspacePolling, useWorkspaceQuery, useWorkspaceScope, workspaceQueryKey, toWorkspaceSession, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { ShownRemoteWorkspacesProvider, ShownWorkspacesProvider, useSidebarLists } from "../hooks/useSidebarLists";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useCloudGate } from "../hooks/useCloudGate";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { apiClient, apiErrorCode, apiErrorDetails, apiErrorMessage, apiErrorRequestId, getApiDaemonStatus, hasTrustedApiBaseUrl } from "../lib/api-client";
import { getEventsConnectionState } from "../lib/events-connection";
import { cachedCloudBillingMode } from "../lib/cloud-offering";
import { useReturnToUpgradeAfterSignIn } from "../lib/cloud-upgrade";
import { resolveCssColorToHex } from "../lib/css-color";
import { refreshDaemonStatus } from "../lib/daemon-status";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { skipIntroScreens } from "../lib/skip-intro-screens";
import { addRendererExceptionStep, captureRendererEvent, captureRendererException } from "../lib/telemetry";
import { captureProjectAddFailed } from "../lib/project-lifecycle-telemetry";
import { noteUpgradeSource } from "../lib/cloud-telemetry";
import { reportOnboardingProjectAdded } from "../lib/onboarding-telemetry";
import { ShellProvider, type LinkedTerminal } from "../lib/shell-context";
import { restartProjectOrchestrator } from "../lib/restart-orchestrator";
import { captureOrchestratorReplacementFailure } from "../lib/orchestrator-replacement-telemetry";
import { applyDocumentTheme, applyDocumentThemeStyle } from "../lib/theme";
import { applyPointerCursor } from "../lib/pointer-cursor";
import { applyWindowTranslucency, useWindowTranslucencyRestartRequired } from "../lib/window-translucency";
import { aoBridge } from "../lib/bridge";
import { handleModifierLinkClick } from "../lib/external-link-policy";
import { recordProjectOpened } from "../lib/project-history";
import { composerDropTargetFor, type ComposerDropTarget } from "../lib/composer-drop-targets";
import { cn } from "../lib/utils";
import {
	isLinuxPlatform,
	isMacPlatform,
	isWindowsPlatform,
	hidesShellTopbar,
} from "../lib/platform";
import { sidebarIsVisible, sidebarOccupiesLayout, useUiStore } from "../stores/ui-store";
import { useFollowSystemTheme } from "../hooks/useFollowSystemTheme";
import { LAST_PROJECT_KEY, lastProjectId } from "../lib/last-project";
import { CLOUD_PROJECT_KIND, CLOUD_STANDALONE_WORKSPACE_ID, newestActiveOrchestrator, isScratchpadWorkspace, sessionIsActive, sessionLastMessageTimestamp, STANDALONE_WORKSPACE_ID, toProjectKind, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import type { components } from "../../api/schema";
import { SessionLinkFallbackContext } from "../lib/use-session-link-navigation";
import { parseArtifactLink, parseSessionLink } from "../lib/session-links";
import { parseAppLink } from "../lib/app-links";
import { useLocalSignInDialogStore } from "../stores/local-signin-dialog-store";
import { LinkNoAccessDialog, type LinkNoAccess } from "../components/LinkNoAccessDialog";
import { useAgentInventoryTelemetry, useSetupCheckedTelemetry } from "../hooks/useAgentInventoryTelemetry";
import { useSessionSwitchSnap } from "../hooks/useSessionSwitchSnap";
import { useHeldSession } from "../hooks/useHeldSession";
import { useSwitchHistoryRead } from "../hooks/useSwitchHistoryRead";
import { useLinkThisComputerOnSignIn } from "../hooks/useLinkThisComputerOnSignIn";
import { useSyncPersonalSkillsToCloud } from "../hooks/useSyncPersonalSkillsToCloud";
import { useOrchestratorModeHostSync } from "../hooks/useOrchestratorModeHostSync";
import { useShareSkillsWithHosts } from "../hooks/useShareSkillsWithHosts";
import { remoteWorkspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { clientForHost } from "../lib/host-clients";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudAccountSwitchReset } from "../hooks/useCloudAccountSwitchReset";
import { openRemoteOrchestrator } from "../lib/remote-orchestrator";
import { projectNavigateTarget, sessionNavigateTarget } from "../lib/navigate-to-session";
import { openNewTask } from "../lib/open-new-task";
import { sessionUiKey } from "../lib/hosts";
import { pageHasTopbar } from "../lib/shell-topbar";
import { forgetRemoteHost, syncRemoteCache } from "../lib/remote-chat-cache";
import { watchRemoteUnpins } from "../lib/remote-session-unpins";
import { useRemoteUnpinStore } from "../stores/remote-unpin-store";
import { buildSidebarSessionOrder, orderedSidebarProjects, sessionWantsAttention, stepSessionNav, type SidebarNavSession } from "../lib/sidebar-order";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useAppMenuAvailable } from "../hooks/useAppMenuCommand";
import { isSettingsPageOpen, onDedicatedShortcut, useAppShortcut } from "../hooks/useAppShortcut";
import { recordManualWorkerOpen, recordSessionSurface } from "../lib/session-management-telemetry";
import { markLaunchUsable } from "../lib/launch-telemetry";
import { useSessionOpenTiming } from "../lib/performance-telemetry";
import { uiUsage } from "../lib/ui-usage-telemetry";

// Under main's one second wait for a flush (CHAT_DRAFT_FLUSH_TIMEOUT_MS).
const CHAT_DRAFT_SAVE_WAIT_MS = 800;

const SHELL_LOADER_STALE_MS = 2_000;
// The agent update notice checks every installed harness, and on a daemon that
// has just started each check can hold a connection to it for seconds. The
// renderer has few (Chromium opens six per host and the event streams keep
// several), so checks started with the app made the session and Files views
// opened first wait behind them. They start once launch has settled.
const HARNESS_UPDATE_CHECKS_DELAY_MS = 15_000;

// Only shown while an orchestrator is starting, but it pulls in the whole chat
// stack (ChatWorkspace, lexical, markdown). Lazy keeps that off every route.
const loadOrchestratorStartingChat = () => import("../components/chat/OrchestratorStartingChat");
const OrchestratorStartingChat = lazy(() =>
	loadOrchestratorStartingChat().then((module) => ({ default: module.OrchestratorStartingChat })),
);

const EMPTY_PAUSE_PROJECTS: never[] = [];
function preloadOrchestratorStartingChat(): void {
	void loadOrchestratorStartingChat().catch(() => undefined);
}
const LazySessionView = lazy(() => loadSessionView().then((module) => ({ default: module.SessionView })));
// React.lazy suspends on its first render even when the code has already loaded,
// which drew a blank pane on the first session open (the hand-off from the new
// chat page flickered once). Once loaded, the component renders directly.
function SessionView(props: ComponentProps<typeof LoadedSessionView>) {
	const [Loaded] = useState(() => loadedSessionView()?.SessionView);
	return Loaded ? <Loaded {...props} /> : <LazySessionView {...props} />;
}
function preloadSessionView(): void {
	void loadSessionView().catch(() => undefined);
}

/** The control plane hides what isn't shared with you: a link to it answers 404, or 403. */
function isNoAccess(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 404 || error.status === 403);
}

function transientLinkError(error: unknown): boolean {
	return error instanceof CloudCpError && !error.retryAfterMs && [0, 408, 500, 502, 503, 504].includes(error.status);
}

// SessionView can distinguish a Cloud project from a same-id local project
// only when the route names a session listed solely in the Cloud project.
function cloudSessionRouteAmbiguous(entries: WorkspaceSummary[], projectId: string, sessionId: string): boolean {
	const projects = entries.filter((entry) => entry.id === projectId);
	if (!projects.some((entry) => entry.kind !== CLOUD_PROJECT_KIND)) return false;
	const matches = projects.filter((entry) => entry.sessions.some((session) => session.id === sessionId));
	return matches.length !== 1 || matches[0]?.kind !== CLOUD_PROJECT_KIND;
}

export const Route = createFileRoute("/_shell")({
	// Prefetch the workspace list for the whole shell (parent loaders run before
	// children); pairs with the router's defaultPreload: "intent" so a hovered
	// nav target is warm before the click.
	loader: ({ context }) => {
		const reading = readWorkspacesForShell(context.queryClient);
		if (usesPreviewWorkspaceData || context.queryClient.getQueryData?.(workspaceQueryKey) !== undefined) return reading;
		// Nothing to show yet: the shell mounts meanwhile, with the saved sidebar or the startup screen.
		void reading.catch(() => undefined);
		return undefined;
	},
	component: ShellLayoutWithSettings,
});

async function readWorkspacesForShell(queryClient: QueryClient) {
	const liveReady =
		!usesPreviewWorkspaceData &&
		getApiDaemonStatus().state === "ready" &&
		hasTrustedApiBaseUrl() &&
		getEventsConnectionState() === "connected";
	if (!liveReady) {
		await refreshDaemonStatus().catch(() => undefined);
	}
	if (!usesPreviewWorkspaceData && !hasTrustedApiBaseUrl()) return;
	if (useUiStore.getState().firstRunLaunch) return;
	const errored = queryClient.getQueryState?.(workspaceQueryKey)?.status === "error";
	if (liveReady && !errored) {
		const cached = queryClient.getQueryData?.(workspaceQueryKey);
		if (cached !== undefined) return cached;
	}
	return queryClient
		.fetchQuery({ ...workspaceQueryOptions, staleTime: errored ? 0 : SHELL_LOADER_STALE_MS })
		.catch((error: unknown) => {
			if (isCancelledError(error)) return undefined;
			throw error;
		});
}

/**
 * Whether the routed project (a project or session page, or New Chat's chosen
 * project) is a Cloud one, so agent management opened from it lands on the
 * Cloud agents rather than this computer's.
 */
function useRoutedProjectIsCloud(): boolean {
	const params = useParams({ strict: false }) as { hostId?: string; projectId?: string; sessionId?: string };
	const search = useRouterState({ select: (state) => state.location.search as { project?: unknown; host?: unknown } });
	const hostId = params.hostId ?? (typeof search.host === "string" ? search.host : undefined);
	const projectId = params.projectId ?? (typeof search.project === "string" ? search.project : undefined);
	const scope = useWorkspaceScope(projectId, params.sessionId, hostId);
	// The scope shows Cloud records only once the local list has loaded, so a
	// "Manage agents" opened before then would show Local and flip to Cloud.
	// The Cloud lists the sidebar already keeps answer sooner, with no fetch of
	// their own beyond what the scope reads.
	const cloudProjects = useCloudProjectsQuery({ enabled: !hostId });
	const cloudSessions = useCloudSessionsQuery({ enabled: !hostId });
	const boardCloud = useMatch({
		from: "/_shell/projects/$projectId",
		shouldThrow: false,
		select: (match) => match.search.cloud,
	});
	if (hostId) return false;
	if (typeof boardCloud === "boolean") return boardCloud;
	if (projectId === CLOUD_STANDALONE_WORKSPACE_ID) return true;
	// Without a board selector, keep local-first project resolution.
	if (scope.data?.project) return scope.data.project.kind === CLOUD_PROJECT_KIND;
	if (projectId && cloudProjects.data?.some((project) => project.id === projectId)) return true;
	return Boolean(params.sessionId && cloudSessions.data?.some((session) => session.id === params.sessionId));
}

function ShellLayoutWithSettings() {
	return (
		<SettingsProvider useRoutedProjectIsCloud={useRoutedProjectIsCloud}>
			<MemoShellLayout />
			{/* Outside ShellLayout, so an open prompt survives the startup readiness swap. */}
			<ExitFeedbackPrompt />
			{/* Outside ShellLayout, so links it holds survive every route and the
			    startup loader that replaces the shell while the daemon restarts. */}
			<SharedArtifactLinkHost />
			{/* Outside ShellLayout, so a running move stays in its dialog while the daemon restarts. */}
			<MoveSessionDialog />
			<MoveSessionsDialog />
			<SlackConnectHost />
		</SettingsProvider>
	);
}

/**
 * The routed page stays mounted while settings is open (so a session's scroll,
 * drafts, and terminal survive) and is only hidden behind the settings page.
 */
function ShellOutlet({ startingChat }: { startingChat: ReactNode }) {
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	return (
		<>
			<div className={cn("relative flex min-h-0 flex-1 flex-col", settingsOpen && "hidden")}>
				{/* Settings and a starting chat hide the page but keep it mounted; videos in it pause. */}
				<MainViewVisibleContext.Provider value={!settingsOpen && !startingChat}>
					<div className={startingChat ? "absolute inset-0 invisible pointer-events-none" : "contents"} inert={startingChat ? true : undefined}><Outlet /><LocalSessionHost /></div>
				</MainViewVisibleContext.Provider>
				{startingChat}
			</div>
			<SettingsPane />
			<ShareLinkHost />
		</>
	);
}

function captureSessionViewCrash(error: Error) {
	void captureRendererException(error, { source: "react-error-boundary", operation: "session_view" });
}

function useLinkedSessionScope(projectId?: string, sessionId?: string) {
	const linked = useRouterState({ select: (state) => state.location.state?.linkedSession });
	return linked && linked.sessionId === sessionId && linked.projectId === projectId ? linked.scope : undefined;
}

/**
 * Project sessions and scratchpads are separate routes, so rendering
 * SessionView from each route remounted the whole session surface (chat,
 * terminals, inspector) on every switch between them. Both routes render
 * nothing; this host keeps one SessionView mounted at a stable position and
 * only swaps its props. Remote host routes stay keyed per session.
 */
function LocalSessionHost() {
	const scratchpadSessionId = useMatch({
		from: "/_shell/sessions/$sessionId",
		shouldThrow: false,
		select: (match) => match.params.sessionId,
	});
	const projectSession = useMatch({
		from: "/_shell/projects/$projectId_/sessions/$sessionId",
		shouldThrow: false,
		select: (match) => match.params,
	});
	const { org } = useCloudOrg();
	const cloudOrgId = org?.id;
	const liveSessionId = projectSession?.sessionId ?? scratchpadSessionId;
	const liveProjectId = projectSession?.projectId;
	const liveScope = useLinkedSessionScope(liveProjectId, liveSessionId);
	const historyPending = useSwitchHistoryRead(liveScope === "cloud" ? undefined : liveSessionId);
	const { sessionId, projectId, linkScope } = useHeldSession(liveSessionId, liveProjectId, historyPending, liveScope);
	useSessionOpenTiming(liveSessionId, sessionId);
	const view = useMemo(
		() => (sessionId ? <SessionView cloudOrgId={cloudOrgId} projectId={projectId} sessionId={sessionId} linkScope={linkScope} /> : null),
		[cloudOrgId, projectId, sessionId, linkScope],
	);
	if (!sessionId) return null;
	return (
		<CatchBoundary errorComponent={LazyChunkErrorPanel} getResetKey={() => sessionId} onCatch={captureSessionViewCrash}>
			<Suspense fallback={null}>{view}</Suspense>
		</CatchBoundary>
	);
}

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : "Could not load projects";
}

function normalizeProjectPath(path: string): string {
	if (!path) return path;
	const trimmed = path.trim().replace(/[\\/]+$/, "");
	return trimmed === "" ? path : trimmed;
}

function findRegisteredWorkspaceByPath(workspaces: WorkspaceSummary[], path: string): WorkspaceSummary | undefined {
	const normalizedPath = normalizeProjectPath(path);
	return workspaces.find((workspace) => normalizeProjectPath(workspace.path) === normalizedPath);
}

type CreateProjectConfigInput = {
	workerAgent: string;
	orchestratorAgent: string;
	reviewerAgent?: string;
	trackerIntake?: components["schemas"]["TrackerIntakeConfig"];
	defaultBranch?: string;
};

/** `defaults`: how agents finish their work, as chosen in onboarding (project-defaults.ts). */
export function createProjectConfig(input: CreateProjectConfigInput, defaults: ProjectDefaults | null = null): components["schemas"]["ProjectConfig"] {
	return {
		...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
		worker: { agent: input.workerAgent as components["schemas"]["RoleOverride"]["agent"] },
		orchestrator: { agent: input.orchestratorAgent as components["schemas"]["RoleOverride"]["agent"] },
		...(input.reviewerAgent ? { reviewers: [{ harness: input.reviewerAgent }] } : {}),
		...projectDefaultsConfig(defaults, input.reviewerAgent),
		...(input.trackerIntake ? { trackerIntake: input.trackerIntake } : {}),
	};
}

// Upper bound for the background orchestrator spawn after project creation.
// Past this the board releases the provisioning gate and shows the retry
// banner instead of staying gated forever on a hung spawn.
const PROVISIONING_TIMEOUT_MS = 120_000;

const isMac = isMacPlatform();
const isWindows = isWindowsPlatform();
const isLinux = isLinuxPlatform();
const macTrafficLightBand = hidesShellTopbar();

/**
 * The shell must observe the complete workspace list for the sidebar, but a
 * streamed update there should not reconcile the active route surface. Keep
 * the center frame behind a primitive-only memo boundary; SessionView and the
 * board own their more granular workspace subscriptions.
 */
const ShellCenter = memo(function ShellCenter({
	isSessionRoute,
	isNewChatRoute,
	selfFramedCenterPanel,
	startingOrchestrator,
	startingCloudOrchestrator,
	startingSteps,
	startingCoderWorkspaceUrl,
	startingHarness,
}: {
	isSessionRoute: boolean;
	isNewChatRoute: boolean;
	selfFramedCenterPanel: boolean;
	startingOrchestrator: boolean;
	startingCloudOrchestrator: boolean;
	startingSteps?: WorkspaceSession["provisionSteps"];
	startingCoderWorkspaceUrl?: string;
	startingHarness?: string;
}) {
	const panelClassName = isSessionRoute || startingOrchestrator ? "center-panel-shell--session" : undefined;
	// Once the new chat page sends, it takes the session's top bar so the first
	// message lands where the session will show it, and nothing moves at handoff.
	const newChatSending = useUiStore((state) => state.newChatSending);
	const startingChat = startingOrchestrator ? <LazyChunkBoundary><Suspense fallback={null}><OrchestratorStartingChat steps={startingSteps} cloud={startingCloudOrchestrator} coderWorkspaceUrl={startingCoderWorkspaceUrl} harness={startingHarness} /></Suspense></LazyChunkBoundary> : null;
	// Settings is a self-framed route, so its starting chat gets its own panel.
	const selfFramedOutlet = <>
		<div className={startingOrchestrator ? "absolute inset-0 invisible pointer-events-none" : "contents"} inert={startingOrchestrator || undefined}><Outlet /></div>
		{startingChat ? <CenterPanelShell notifications>{startingChat}</CenterPanelShell> : null}
	</>;
	// Pages own their header content; the panel owns the shared workspace controls.
	if (selfFramedCenterPanel) return selfFramedOutlet;
	return (
		<CenterPanelShell
			className={panelClassName}
			notifications
			// The unsent new chat page (Home too) has no top bar, so its panel takes the band back.
			topbar={pageHasTopbar({ isNewChatRoute: isNewChatRoute && !newChatSending, startingOrchestrator })}
		>
			<ShellOutlet startingChat={startingChat} />
		</CenterPanelShell>
	);
});

// Persistent app shell: the Sidebar + shared state survive route changes; only
// the <Outlet> content (board / session / settings / …) swaps. Lifted out of
// the old single <App>, with selection now owned by the router (route params)
// instead of Zustand. The daemon-status effect runs here exactly once.
// What useMatchRoute checked: "/" and "/new" exactly, the settings pages fuzzily, ignoring case.
function shellRouteKind(pathname: string): "home" | "new" | "settings" | "" {
	const path = pathname.toLowerCase();
	if (path === "/") return "home";
	if (path === "/new") return "new";
	return /^\/(projects\/[^/]+\/)?settings(\/|$)/.test(path) ? "settings" : "";
}

declare module "@tanstack/history" {
	interface HistoryState {
		scopeReset?: boolean;
		linkedSession?: { projectId: string; sessionId: string; scope: "cloud" | "local" };
	}
}

function ShellLayout() {
	// Reports how many agents this install has available, once per launch.
	useAgentInventoryTelemetry();
	useSetupCheckedTelemetry();
	useSessionSwitchSnap();
	useLinkThisComputerOnSignIn();
	useSyncPersonalSkillsToCloud();
	useReturnToUpgradeAfterSignIn();
	const { t } = useTranslation();
	const navigate = useNavigate();
	const router = useRouter();
	const sidebarV2 = useLeftSidebarV2Enabled();
	const settingsPage = useSettingsPage();
	const LeftSidebar = sidebarV2 ? SidebarV2 : Sidebar;
	const canGoForward = useCanGoForward();
	// One string, so a session switch (same kind of route) does not re-render the shell
	// while the router loads; useMatchRoute would on every location and status change.
	const pointerCursor = useUiStore((state) => state.pointerCursor);
	// Reads the rendered matches, the ones the Outlet and useParams show, so the shell's frame changes in the same commit as the page inside it.
	// The resolved location lands a commit later, which painted a session's tabs
	// for a frame in the bare, no-top-bar frame of the page it came from.
	const routeKind = useRouterState({
		select: (state) =>
			shellRouteKind(state.matches.at(-1)?.pathname ?? state.location.pathname),
	});
	const queryClient = useQueryClient();
	const { client: cloudClient, ready: cloudReady, baseUrl: cloudBaseUrl, userId: cloudUserId } = useCloudCp(true, { bindAccount: true });
	const cloudMeUserId = useCloudMeUserId();
	const { org: cloudOrg, isLoading: cloudOrgLoading } = useCloudOrg();
	const cloudScopeKey = `${cloudReady ? "1" : "0"}\0${cloudBaseUrl}\0${cloudUserId}\0${cloudOrg?.id ?? ""}`;
	const prevCloudScopeKey = useRef(cloudScopeKey);
	useEffect(() => {
		if (prevCloudScopeKey.current === cloudScopeKey) return;
		prevCloudScopeKey.current = cloudScopeKey;
		evictArtifactFramesForCloud();
		keepArtifactFrameHosts([]);
	}, [cloudScopeKey]);
	const { loading: cloudGateLoading, cloudEnabled } = useCloudGate();
	// The shell is on screen (even if only its startup loader), so a pending
	// macOS update restart is done. Waiting for the workspace to load let a slow
	// startup run past the update helper's budget and surface its window.
	useEffect(() => aoBridge.updates.shellShown(), []);
	useWorkspacePolling();
	useSyncNotificationsRevamp();
	const workspaceQuery = useWorkspaceQuery();
	const workspaces = workspaceQuery.data ?? [];
	const { hosts: remoteHosts, listed: remoteHostsListed, settled: remoteHostsSettled, retryNow: retryRemoteHostsNow } = useRemoteHosts();
	useHostUpdatePolling(remoteHosts);
	useOrchestratorModeHostSync();
	useShareSkillsWithHosts();
	const remoteHostIdsKey = remoteHosts.map((host) => host.hostId).join("\0");
	const remoteHostIds = useMemo(() => remoteHostIdsKey ? remoteHostIdsKey.split("\0") : [], [remoteHostIdsKey]);
	// What each host showed last stays only for the hosts still saved, and shows
	// while they connect or are offline.
	useEffect(() => {
		if (!remoteHostsListed) return;
		void syncRemoteCache(queryClient, remoteHostIds);
		// Pins removed here for a host that is no longer saved have no row left to hide.
		useRemoteUnpinStore.getState().keepHosts(remoteHostIds);
		keepArtifactFrameHosts(remoteHostIds);
	}, [queryClient, remoteHostIds, remoteHostsListed]);
	// Pins removed here while a host was unreachable reach it once its list loads.
	useEffect(() => watchRemoteUnpins(queryClient), [queryClient]);
	const refusedRemoteHostKey = remoteHosts.filter((host) => host.failureReason === "unauthorized").map((host) => host.hostId).join("\0");
	useEffect(() => {
		for (const hostId of refusedRemoteHostKey ? refusedRemoteHostKey.split("\0") : []) {
			evictArtifactFramesForHost(hostId);
			void forgetRemoteHost(queryClient, hostId);
		}
	}, [queryClient, refusedRemoteHostKey]);
	const { data: remoteWorkspaces, failedHostIds: remoteFailedHostIds, loadedProjectHostIds: remoteLoadedProjectHostIds, loadedSessionHostIds: remoteLoadedSessionHostIds } = useRemoteWorkspaces({ cachedHostIds: remoteHostIds });
	useAutoSpawnPauseNotice([...(workspaceQuery.data ?? EMPTY_PAUSE_PROJECTS), ...(remoteWorkspaces ?? EMPTY_PAUSE_PROJECTS)]);
	const daemonStatus = useDaemonStatus(queryClient);
	const daemonIsReady = daemonStatus.state === "ready";
	const [workspaceStartupState, setWorkspaceStartupState] = useState<"loading" | "ready" | "error">("loading");
	const isStartupLoading =
		!usesPreviewWorkspaceData &&
		!daemonStatus.code &&
		(daemonStatus.state !== "ready" || workspaceStartupState === "loading" || (!workspaceQuery.isSuccess && !workspaceQuery.isError));
	const sidebarLists = useSidebarLists({
		workspaces: workspaceQuery.data, localFailed: workspaceQuery.isError && !isStartupLoading, cloudSources: workspaceQuery.cloudSources, remoteWorkspaces, remoteHosts, remoteHostsSettled,
		remoteLoadedProjectHostIds, remoteLoadedSessionHostIds, remoteFailedHostIds,
	});
	// Global shortcut listeners need the latest workspace list, but recreating
	// those subscriptions for every streamed activity update is avoidable.
	const sidebarListsRef = useRef(sidebarLists);
	sidebarListsRef.current = sidebarLists;
	const workspacesRef = useRef(workspaces);
	workspacesRef.current = workspaces;
	const remoteWorkspacesRef = useRef(remoteWorkspaces);
	remoteWorkspacesRef.current = remoteWorkspaces;
	// Warm the lazy chunks the first session open needs once the app is idle, so
	// moving them off the startup path does not add a wait on first use.
	useEffect(() => {
		if (!daemonIsReady || isStartupLoading) return;
		return scheduleIdle(() => {
			preloadXtermTerminal();
			preloadOrchestratorStartingChat();
			preloadSessionView();
			void router.preloadRoute?.({ to: "/new" })?.catch(() => undefined);
		});
	}, [daemonIsReady, isStartupLoading, router]);
	// Keyed by the daemon that waited out its launch, so a replacement is not
	// checked on its first render, before the cleanup below resets the flag.
	const harnessUpdateDaemonKey = `${daemonStatus.pid}:${daemonStatus.port}`;
	const [harnessUpdateChecksDueFor, setHarnessUpdateChecksDueFor] = useState<string | null>(null);
	const harnessUpdateChecksDue = harnessUpdateChecksDueFor === harnessUpdateDaemonKey;
	useEffect(() => {
		if (!daemonIsReady) return;
		const timer = setTimeout(() => setHarnessUpdateChecksDueFor(harnessUpdateDaemonKey), HARNESS_UPDATE_CHECKS_DELAY_MS);
		// A daemon that comes back, or a new one that replaces it, has cold checks
		// again: wait out its launch too.
		return () => {
			clearTimeout(timer);
			setHarnessUpdateChecksDueFor(null);
		};
	}, [daemonIsReady, harnessUpdateDaemonKey]);
	const startupReadChecked = useRef(false);
	const workspaceStartupBaselineRef = useRef(0);
	const sidebarDragStripRef = useRef<HTMLDivElement>(null);
	const centerPaneRef = useRef<HTMLDivElement>(null);
	const resolvedTheme = useUiStore((state) => state.resolvedTheme);
	const themeStyle = useUiStore((state) => state.themeStyle);
	const windowTranslucency = useUiStore((state) => state.windowTranslucency);
	const developerMode = useUiStore((state) => state.developerMode);
	const firstRunOnboardingOpen = useUiStore((state) => state.firstRunOnboardingOpen);
	const firstRunLaunch = useUiStore((state) => state.firstRunLaunch);
	// While the full-window onboarding shows, the shell behind it takes no
	// focus or clicks; Settings opened from it lifts that, as it steps aside.
	const onboardingCoversShell = useUiStore((state) => state.firstRunOnboardingOpen && state.settingsModal?.scope !== "global");
	// One chain per daemon setting Developer Mode drives: each request waits for
	// its own previous one, so an older enable cannot finish after a disable.
	const developerModeSyncRef = useRef<Record<"chatHibernation" | "limitHistory", Promise<void>>>({
		chatHibernation: Promise.resolve(),
		limitHistory: Promise.resolve(),
	});
	const toggleSidebar = useUiStore((state) => state.toggleSidebar);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const openProjectSettings = useUiStore((state) => state.openProjectSettings);
	const requestCreateProjectFromPath = useUiStore((state) => state.requestCreateProjectFromPath);
	const requestNewShellTerminal = useUiStore((state) => state.requestNewShellTerminal);
	const newShellTerminalNonce = useUiStore((state) => state.newShellTerminalNonce);
	const setActiveShellTerminal = useUiStore((state) => state.setActiveShellTerminal);
	// Single subscription for sidebar clearance + drag strip (macOS no-ops inside the hook).
	const isFullScreen = useWindowFullScreen();
	const isMobile = useIsMobile();
	const inlineSidebarToggle = sidebarV2 && isFullScreen && !isMobile;
	// Body-level popout portals sit outside #root; they read the platform here.
	useDocumentFlag("data-shell-windows", isWindows);
	useDocumentFlag("data-shell-linux", isLinux);
	useDocumentFlag("data-native-fullscreen", isFullScreen);
	const windowZoomFactor = useWindowZoomFactor();
	// Drag is on immediately for a normal windowed launch. After leaving fullscreen,
	// wait for the pad/height transition so the growing strip cannot steal clicks.
	const [trafficLightDragActive, setTrafficLightDragActive] = useState(isMac);
	const leftFullScreenRef = useRef(false);
	useEffect(() => {
		if (!isMac) return;
		if (isFullScreen) {
			leftFullScreenRef.current = true;
			setTrafficLightDragActive(false);
			return;
		}
		if (!leftFullScreenRef.current) {
			setTrafficLightDragActive(true);
			return;
		}
		const reducedMotion =
			typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		if (reducedMotion) {
			setTrafficLightDragActive(true);
			return;
		}
		const timer = window.setTimeout(() => setTrafficLightDragActive(true), 200);
		return () => window.clearTimeout(timer);
	}, [isFullScreen]);
	// Seeded to the current value so a mount never opens a terminal unasked.
	const handledShellNonceRef = useRef(newShellTerminalNonce);
	const linkedTerminal = useRef<LinkedTerminal | null>(null);
	const [isKeyboardShortcutsOpen, setIsKeyboardShortcutsOpen] = useState(false);
	const customizeKeyboardShortcuts = useCallback(() => {
		setIsKeyboardShortcutsOpen(false);
		useUiStore.getState().openGlobalSettings("shortcuts", { preserveProject: true });
	}, []);
	const routeParams = useParams({ strict: false }) as { hostId?: string; projectId?: string; sessionId?: string; orchestratorId?: string };
	const linkedScope = useLinkedSessionScope(routeParams.hostId ? undefined : routeParams.projectId, routeParams.sessionId);
	const openShellTerminal = useOpenShellTerminal(routeParams.hostId);
	const routeParamsRef = useRef(routeParams);
	routeParamsRef.current = routeParams;
	const remoteHostsEnabled = useUiStore((state) => state.remoteHosts);
	const { status: accountStatus, session: cloudAccount } = useCloudSession();
	useEffect(() => {
		if (!remoteHostsEnabled && routeParams.hostId) void navigate({ to: "/", replace: true, state: { scopeReset: true } });
	}, [navigate, remoteHostsEnabled, routeParams.hostId]);
	useCloudAccountSwitchReset({
		userId: cloudAccount?.user.id ?? null,
		ready: accountStatus !== "loading",
		queryClient,
		onLocalPage: linkedScope ? linkedScope === "local" : !routeParams.hostId && (!routeParams.projectId ||
			workspaces.some((workspace) => workspace.id === routeParams.projectId && workspace.kind !== CLOUD_PROJECT_KIND)),
		leavePage: () => void navigate({ to: "/", replace: true, state: { scopeReset: true } }),
	});
	const linkSession = (routeParams.hostId ? remoteWorkspaces ?? [] : workspaces)
		.filter((workspace) => !linkedScope || (workspace.id === routeParams.projectId && (workspace.kind === CLOUD_PROJECT_KIND) === (linkedScope === "cloud")))
		.flatMap((workspace) => workspace.sessions)
		.find((session) => session.id === routeParams.sessionId && session.hostId === routeParams.hostId);
	const openBrowserLink = useSessionBrowserLink(linkSession);
	const canOpenBrowserLink = linkSession?.kind === "worker" && !linkSession.cloud && sessionIsActive(linkSession);
	useEffect(() => {
		document.addEventListener("click", handleModifierLinkClick);
		return () => document.removeEventListener("click", handleModifierLinkClick);
	}, []);
	// Drop a folder anywhere in the app window to add it as a project, mirroring
	// VS Code's "drop a folder to open it". Drop files anywhere to attach them
	// to the nearest chat composer. A depth counter (not a relatedTarget
	// check) tracks dragenter/dragleave so the overlay doesn't flicker as the
	// pointer crosses child-element boundaries. XtermTerminal's own drop handler
	// only swallows (preventDefault/stopPropagation) a drop that is NOT a
	// directory — a dropped folder is left untouched so it bubbles here even
	// when it lands on an active terminal pane.
	const [isDragActive, setIsDragActive] = useState(false);
	const dragDepthRef = useRef(0);
	useEffect(() => {
		const isFileDrag = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
		const firstEntryIsDirectory = (event: DragEvent) => {
			const item = event.dataTransfer?.items?.[0];
			return item?.webkitGetAsEntry?.()?.isDirectory ?? false;
		};
		// Files (not folders) dropped anywhere go to the nearest chat composer,
		// unless something under the pointer (a terminal, a PR comment box, the
		// composer itself) already claimed the drag with preventDefault.
		let highlighted: ComposerDropTarget | undefined;
		const highlight = (target: ComposerDropTarget | undefined) => {
			if (highlighted === target) return;
			highlighted?.setDragging(false);
			highlighted = target;
			target?.setDragging(true);
		};
		const handleDragEnter = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			event.preventDefault();
			dragDepthRef.current += 1;
			if (dragDepthRef.current === 1 && firstEntryIsDirectory(event)) setIsDragActive(true);
		};
		const handleDragOver = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			if (event.defaultPrevented) {
				// Claimed below; a composer under the pointer highlights itself.
				if (highlighted && !highlighted.element()?.contains(event.target as Node)) highlight(undefined);
				else highlighted = undefined;
			} else if (!firstEntryIsDirectory(event)) {
				const target = composerDropTargetFor(event.target);
				highlight(target?.accepts() ? target : undefined);
			}
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
		};
		const handleDragLeave = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
			if (dragDepthRef.current === 0) {
				setIsDragActive(false);
				highlight(undefined);
			}
		};
		const handleDrop = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			const claimed = event.defaultPrevented;
			event.preventDefault();
			dragDepthRef.current = 0;
			setIsDragActive(false);
			highlight(undefined);
			if (claimed) return;
			const item = event.dataTransfer?.items?.[0];
			if (!item?.webkitGetAsEntry?.()?.isDirectory) {
				composerDropTargetFor(event.target)?.attach(Array.from(event.dataTransfer?.files ?? []));
				return;
			}
			const file = item.getAsFile();
			if (!file) return;
			// Must be synchronous, on the File taken directly from dataTransfer, in
			// the same tick as the native drop event — see preload.ts's comment.
			const path = aoBridge.app.getPathForFile(file);
			if (path) requestCreateProjectFromPath(path);
		};
		window.addEventListener("dragenter", handleDragEnter);
		window.addEventListener("dragover", handleDragOver);
		window.addEventListener("dragleave", handleDragLeave);
		window.addEventListener("drop", handleDrop);
		return () => {
			window.removeEventListener("dragenter", handleDragEnter);
			window.removeEventListener("dragover", handleDragOver);
			window.removeEventListener("dragleave", handleDragLeave);
			window.removeEventListener("drop", handleDrop);
		};
	}, [requestCreateProjectFromPath]);
	// Project in scope for a new-session shortcut: the route's project, or the
	// workspace owning the open session (so the shortcut works from a worker's
	// detail view, where the URL carries only a sessionId).
	const scopedProjectId = routeParams.hostId ? undefined : routeParams.projectId
		? routeParams.projectId
		: routeParams.sessionId
			? workspaces.find((workspace) => workspace.sessions.some((session) => session.id === routeParams.sessionId))?.id
			: undefined;
	// The last project the user was in, so a new session started from outside any
	// project opens there rather than in the scratchpad.
	const scopedIsProject = Boolean(scopedProjectId) && workspaces.some(
		(workspace) => workspace.id === scopedProjectId && !isScratchpadWorkspace(workspace),
	);
	useEffect(() => {
		if (!scopedIsProject || !scopedProjectId || scopedProjectId === STANDALONE_WORKSPACE_ID) return;
		try {
			localStorage.setItem(LAST_PROJECT_KEY, scopedProjectId);
		} catch {
			// Without it a new session outside a project starts in the scratchpad.
		}
	}, [scopedIsProject, scopedProjectId]);
	const scopedSession = linkedScope ? linkSession : routeParams.sessionId
		? (routeParams.hostId ? remoteWorkspaces : workspaces)
			.flatMap((workspace) => workspace.sessions)
			.find((session) => session.id === routeParams.sessionId)
		: undefined;
	useEffect(() => {
		recordSessionSurface(
			scopedSession?.kind === "orchestrator" || scopedSession?.kind === "worker"
				? { kind: scopedSession.kind, sessionId: sessionUiKey(scopedSession.id, routeParams.hostId) }
				: null,
		);
	}, [routeParams.hostId, scopedSession?.id, scopedSession?.kind]);
	// Counts a switch to another session and where it started (sidebar, tab, Cmd+K…).
	useEffect(() => {
		if (scopedSession?.id) uiUsage.sessionViewed(sessionUiKey(scopedSession.id, routeParams.hostId));
	}, [routeParams.hostId, scopedSession?.id]);
	useEffect(() => {
		if (scopedSession?.id) useUiStore.setState({ lastOpenSessionKey: sessionUiKey(scopedSession.id, routeParams.hostId) });
	}, [routeParams.hostId, scopedSession?.id]);
	// Warms the New Task composer's model-catalog cache while the user is just
	// looking at the project, so the picker never shows a loading flash the
	// first time they actually open the dialog.
	useEffect(() => {
		if (!scopedProjectId || scopedProjectId === STANDALONE_WORKSPACE_ID) return;
		const projectQueryKey = ["project", scopedProjectId];
		void queryClient
			.prefetchQuery({
				queryKey: projectQueryKey,
				queryFn: async () => {
					const { data, error: apiError } = await apiClient.GET("/api/v1/projects/{id}", {
						params: { path: { id: scopedProjectId } },
					});
					if (apiError) throw apiErrorException(apiError);
					if (data?.status !== "ok") throw new Error("Project config unavailable");
					return data.project as components["schemas"]["Project"];
				},
			})
			.then(() => {
				const project = queryClient.getQueryData<components["schemas"]["Project"]>(projectQueryKey);
				const defaultWorkerAgent = project?.config?.worker?.agent || project?.agent || "";
				if (defaultWorkerAgent) {
					void queryClient.prefetchQuery(agentModelsQueryOptions(defaultWorkerAgent, ""));
				}
			});
	}, [queryClient, scopedProjectId]);
	// Home is the New session page with its recents.
	const isHomeRoute = routeKind === "home";
	// The new chat page is a session that does not exist yet, so it takes the
	// session frame and the session view replaces it without the chrome moving.
	const isNewChatRoute = routeKind === "new" || isHomeRoute;
	// The new chat page keeps its host in the search, not the path.
	const newChatHost = useRouterState({
		select: (state) => (isNewChatRoute ? (state.location.search as { host?: string }).host : undefined),
	});
	// The new chat page's project is a search param, so routeParams never carries it.
	const newChatProject = useRouterState({
		select: (state) => (isNewChatRoute ? (state.location.search as { project?: string }).project : undefined),
	});
	// An Orchestrator V2 page carries its project as orchestratorId and its host in the search.
	const openOrchestratorId = routeParams.orchestratorId;
	const openOrchestratorHost = useRouterState({
		select: (state) => (openOrchestratorId ? (state.location.search as { host?: string }).host : undefined),
	});
	useEffect(() => {
		if (!routeParams.hostId && routeParams.projectId) recordProjectOpened(routeParams.projectId);
	}, [routeParams.hostId, routeParams.projectId]);
	const isSettingsRoute = routeKind === "settings";
	// Welcome/settings always self-frame. Platforms that hide the shell-owned
	// topbar (macOS) use the same full-height inset; session actions mount
	// inside SessionView.
	// Home keeps the shell's topbar hidden, but still renders inside the shared
	// rounded center panel. Settings owns its complete frame and remains
	// self-framed.
	const selfFramedCenterPanel = isSettingsRoute;
	// macOS and settings reserve only the traffic-light band above the sidebar;
	// other routes reserve a full toolbar row.
	const trafficLightBand = selfFramedCenterPanel || macTrafficLightBand;
	const restartingProjectIds = useUiStore((state) => state.restartingProjectIds);
	const setProjectRestarting = useUiStore((state) => state.setProjectRestarting);
	const orchestratorReplacementErrors = useUiStore((state) => state.orchestratorReplacementErrors);
	const setOrchestratorReplacementError = useUiStore((state) => state.setOrchestratorReplacementError);
	const setOrchestratorStartupError = useUiStore((state) => state.setOrchestratorStartupError);
	const setProjectProvisioning = useUiStore((state) => state.setProjectProvisioning);
	const openingOrchestrator = useUiStore((state) =>
		state.projectCreationPending || Boolean(
			routeParams.projectId && state.provisioningProjectIds.has(sessionUiKey(routeParams.projectId, routeParams.hostId)),
		),
	);
	const startingWorkspace = workspaces.find((workspace) => workspace.id === routeParams.projectId);
	const startingOrchestratorSession = openingOrchestrator
		? startingWorkspace?.sessions.find((session) => session.kind === "orchestrator")
		: undefined;
	const startingSteps = startingOrchestratorSession?.provisionSteps;
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const replacementErrorProjectId = Object.keys(orchestratorReplacementErrors)[0] ?? null;
	const replacementErrorCount = Object.keys(orchestratorReplacementErrors).length;
	// Launch timing: the second frame runs once the first frame that shows the
	// workspace is on screen. A daemon failure is not a launch, and main logs the
	// first report only, so nothing is reported while one is showing.
	const workspaceShown = !isStartupLoading && !daemonStatus.code && workspaceQuery.data !== undefined;
	useEffect(() => {
		if (!workspaceShown) return;
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				markLaunchUsable();
				aoBridge.app.reportSessionsShown();
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [workspaceShown]);
	// Session shortcuts walk the sidebar's own order (pinned, projects in the
	// user's drag order, scratchpad), not the daemon's raw list, so "next" always
	// means the row below the current one on screen.
	const sidebarSessionOrder = useCallback((includeCollapsed = false) => {
		const { projectOrder, pinnedProjectIds, sessionOrders } = useSidebarOrderStore.getState();
		return buildSidebarSessionOrder({
			includeCollapsed,
			workspaces: sidebarListsRef.current.workspaces,
			remoteWorkspaces: sidebarListsRef.current.remoteWorkspaces,
			projectOrder,
			pinnedProjectIds,
			sessionOrders,
		});
	}, []);
	const openNavSession = useCallback(
		(entry: SidebarNavSession) => {
			if (entry.session.kind === "worker") recordManualWorkerOpen(sessionUiKey(entry.sessionId, entry.hostId));
			void navigate(sessionNavigateTarget(entry.projectId, entry.sessionId, entry.hostId));
		},
		[navigate],
	);
	const navigateSession = useCallback(
		(direction: -1 | 1, onlyNeedingAttention = false) => {
			// The settings page owns these chords while it is open (they step its sections).
			if (useUiStore.getState().settingsModal?.scope === "global") return;
			const target = stepSessionNav(
				sidebarSessionOrder(onlyNeedingAttention),
				{ sessionId: routeParams.sessionId, hostId: routeParams.hostId },
				direction,
				onlyNeedingAttention ? (entry) => sessionWantsAttention(entry.session) : undefined,
			);
			if (target) {
				openNavSession(target);
			} else if (onlyNeedingAttention) {
				useUiStore.getState().showGlobalToast(t("shortcut.noAttentionSessions"));
			}
		},
		[openNavSession, routeParams.hostId, routeParams.sessionId, sidebarSessionOrder, t],
	);

	const updateWorkspaces = useCallback(
		(updater: (workspaces: WorkspaceSummary[]) => WorkspaceSummary[]) => {
			queryClient.setQueryData<WorkspaceSummary[]>(workspaceQueryKey, (current = []) => updater(current));
		},
		[queryClient],
	);

	// Background orchestrator provisioning for a newly created project. Owns
	// the provisioning flag, the hung-spawn timeout, the session refresh, and
	// the retry error end to end — callers must fire and forget it, never await.
	const provisionOrchestrator = useCallback(
		async (
			workspace: WorkspaceSummary,
			input: CreateProjectConfigInput,
			source: "project_add" | "project_clone",
		) => {
		// Safety: a hung spawn must never wedge the board behind the
		// provisioning gate. If it outlives this budget, release the gate and
		// surface the retry banner; a late success still navigates below and
		// the board clears the banner once the orchestrator appears.
		const provisioningGuard = window.setTimeout(() => {
			if (!useUiStore.getState().provisioningProjectIds.has(workspace.id)) return;
			setProjectProvisioning(workspace.id, false);
			setOrchestratorStartupError(
				workspace.id,
				"Project added, but the orchestrator is taking longer than expected to start. Retry from the board if it does not appear.",
			);
		}, PROVISIONING_TIMEOUT_MS);
		try {
			const {
				data: spawnData,
				error: spawnError,
				response: spawnResponse,
			} = await apiClient.POST("/api/v1/sessions", {
				body: {
					projectId: workspace.id,
					kind: "orchestrator",
					harness: input.orchestratorAgent as components["schemas"]["SpawnSessionRequest"]["harness"],
					// The daemon already starts orchestrators in the background; say so
					// explicitly, as the CLI does, so the request never holds a Setup.
					async: true,
				},
			});
			if (spawnError || !spawnData?.session?.id) {
				const message = spawnError
					? apiErrorMessage(spawnError, `Failed to spawn orchestrator (${spawnResponse.status})`)
					: `Failed to spawn orchestrator (${spawnResponse.status})`;
				throw new Error(message);
			}
			void captureRendererEvent("ao.orchestrators.spawned", {
				project_id: workspace.id,
				source,
			});
			const sessionId = spawnData.session.id;
			// Publish before navigating so Chat does not wait for a list refresh.
			await queryClient.cancelQueries({ queryKey: workspaceQueryKey });
			queryClient.setQueryData<WorkspaceSummary[]>(workspaceQueryKey, (current = []) =>
				current.map((item) => item.id === workspace.id
					? { ...item, sessions: [toWorkspaceSession(spawnData.session, { id: workspace.id, name: workspace.name }), ...item.sessions.filter((session) => session.id !== sessionId)] }
					: item),
			);
			// Follow the new orchestrator only if the user is still waiting on
			// this project's board; do not pull them back from another page.
			// The provisioning gate stays up until the session route has landed,
			// otherwise the board shows through for a beat between the two.
			const current = routeParamsRef.current;
			if (current.projectId === workspace.id && !current.sessionId && !current.hostId) {
				// A failed navigation is not a failed start: the session exists.
				await navigate({
					to: "/projects/$projectId/sessions/$sessionId",
					params: { projectId: workspace.id, sessionId },
				}).catch(() => undefined);
			}
			// The session now exists, so the sidebar button can open it even if
			// the user left while it spawned.
			window.clearTimeout(provisioningGuard);
			setProjectProvisioning(workspace.id, false);
		} catch (spawnError) {
			window.clearTimeout(provisioningGuard);
			setProjectProvisioning(workspace.id, false);
			void captureRendererEvent("ao.orchestrators.spawn_failed", {
				project_id: workspace.id,
				source,
			});
			const message = spawnError instanceof Error ? spawnError.message : "Could not start orchestrator";
			const startupMessage = `Project added, but orchestrator did not start: ${message}`;
			setOrchestratorStartupError(workspace.id, startupMessage);
		}
	},
	[navigate, queryClient, setOrchestratorStartupError, setProjectProvisioning],
);

	const completeProjectCreation = useCallback(
		async (
			project: components["schemas"]["Project"],
			input: CreateProjectConfigInput,
			source: "project_add" | "project_clone",
			// The onboarding tour's project source; a prepared clone is added as a project but came from a clone.
			onboardingSource: "clone" | "local_folder" = source === "project_add" ? "local_folder" : "clone",
		) => {
			const workspace: WorkspaceSummary = {
				id: project.id,
				name: project.name,
				kind: toProjectKind(project.kind),
				path: project.path,
				workspaceRepos: project.workspaceRepos,
				type: "main",
				orchestratorAgent: input.orchestratorAgent as WorkspaceSummary["orchestratorAgent"],
				sessions: [],
			};
			void captureRendererEvent(source === "project_add" ? "ao.projects.added" : "ao.renderer.project_clone_succeeded", { project_id: workspace.id });
			reportOnboardingProjectAdded(onboardingSource, workspace.id);
			// A pre-create list request must not erase the newly registered project.
			await queryClient.cancelQueries({ queryKey: workspaceQueryKey });
			// Ids come from the folder name: a folder removed and added again is the same id.
			resetRemovalForAddedProject(workspace.id);
			useSidebarOrderStore.getState().moveProjectToTop(workspace.id);
			updateWorkspaces((current) => [workspace, ...current.filter((item) => item.id !== workspace.id)]);
			setOrchestratorStartupError(workspace.id, null);
			setProjectProvisioning(workspace.id, true);
			await navigate({ to: "/projects/$projectId", params: { projectId: workspace.id } });
			void provisionOrchestrator(workspace, input, source);
		},
		[navigate, provisionOrchestrator, queryClient, setOrchestratorStartupError, setProjectProvisioning, updateWorkspaces],
	);

	const createProject = useCallback(
		async (input: {
			path: string;
			workerAgent: string;
			orchestratorAgent: string;
			reviewerAgent?: string;
			trackerIntake?: components["schemas"]["TrackerIntakeConfig"];
			asWorkspace?: boolean;
			clonePreparationId?: string;
		}) => {
			void addRendererExceptionStep("Project add requested", {
				source: "project-add",
				operation: "project_add",
				surface: "project_board",
			});
			const reportFailure = (code: string | undefined) => captureProjectAddFailed(
				(event, properties) => { void captureRendererEvent(event, properties); },
				code,
			);
			const status = await refreshDaemonStatus();
			if (status.state !== "ready" || !status.port) {
				reportFailure("DAEMON_NOT_READY");
				throw new AoError("DAEMON_NOT_READY", status.message || "Daemon is not ready.");
			}
			const { data, error } = await apiClient.POST("/api/v1/projects", {
				body: {
					path: input.path,
					asWorkspace: input.asWorkspace || undefined,
					clonePreparationId: input.clonePreparationId,
					config: createProjectConfig(input, readProjectDefaults()),
				},
			}).catch((requestError: unknown) => {
				reportFailure("REQUEST_FAILED");
				throw requestError;
			});
			if (error) {
				const failure = apiErrorException(error) as Error & {
					code?: string;
					details?: Record<string, unknown>;
					requestId?: string;
				};
				failure.code = apiErrorCode(error);
				failure.details = apiErrorDetails(error);
				failure.requestId = apiErrorRequestId(error);
				if (failure.code === "PATH_ALREADY_REGISTERED") {
					const existingProjectId = failure.details?.existingProjectId;
					const findRegisteredWorkspace = (items: WorkspaceSummary[]) => {
						const local = items.filter((workspace) => workspace.kind !== "cloud");
						// The daemon resolves symlinks/canonical paths. Prefer its identity
						// over renderer path spelling, but only open a known local project.
						return typeof existingProjectId === "string" && existingProjectId !== ""
							? local.find((workspace) => workspace.id === existingProjectId)
							: findRegisteredWorkspaceByPath(local, input.path);
					};
					let registeredWorkspace = findRegisteredWorkspace(
						queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey) ?? workspacesRef.current,
					);
					if (!registeredWorkspace) {
						try {
							registeredWorkspace = findRegisteredWorkspace(await queryClient.fetchQuery({
								...workspaceQueryOptions, staleTime: 0, retry: false,
							}));
						} catch {
							// Keep the original conflict and selection if refresh is unavailable.
						}
					}
					if (registeredWorkspace) {
						if (input.clonePreparationId) {
							// The clone registered before its response was lost: still a clone for the tour.
							reportOnboardingProjectAdded("clone", registeredWorkspace.id);
							setOrchestratorStartupError(registeredWorkspace.id, null);
							setProjectProvisioning(registeredWorkspace.id, true);
							await navigate({ to: "/projects/$projectId", params: { projectId: registeredWorkspace.id } });
							// Registration may have committed before its response was lost.
							// The daemon reuses an active orchestrator under its project lock.
							void provisionOrchestrator(registeredWorkspace, input, "project_add");
							return;
						}
						showGlobalToast("Project already added", "Opened the registered project for this folder.");
						void navigate({ to: "/projects/$projectId", params: { projectId: registeredWorkspace.id } });
						return;
					}
				}
				reportFailure(failure.code);
				void captureRendererException(failure, {
					source: "project-add",
					operation: "project_add",
					surface: "project_board",
				});
				throw failure;
			}
			if (!data?.project) {
				reportFailure("NO_PROJECT");
				throw new Error("Project creation returned no project");
			}
			await completeProjectCreation(data.project, input, "project_add", input.clonePreparationId ? "clone" : "local_folder");
		},
		[completeProjectCreation, navigate, provisionOrchestrator, queryClient, setOrchestratorStartupError, setProjectProvisioning, showGlobalToast],
	);

	const cloneProject = useCallback(
		async (input: {
			remoteUrl: string;
			destinationParent: string;
			workerAgent: string;
			orchestratorAgent: string;
			reviewerAgent?: string;
			trackerIntake?: components["schemas"]["TrackerIntakeConfig"];
			signal?: AbortSignal;
		}) => {
			void addRendererExceptionStep("Project clone requested", {
				source: "project-clone",
				operation: "project_clone",
				surface: "project_board",
			});
			const reportFailure = (code: string | undefined) => {
				void captureRendererEvent("ao.projects.clone_failed", { error_code: code || "unknown" });
			};
			const status = await refreshDaemonStatus();
			if (status.state !== "ready" || !status.port) {
				reportFailure("DAEMON_NOT_READY");
				throw new Error(status.message || "Daemon is not ready.");
			}
			const { data, error } = await apiClient.POST("/api/v1/projects/clone", {
				signal: input.signal,
				body: {
					remoteUrl: input.remoteUrl,
					destinationParent: input.destinationParent,
					config: createProjectConfig(input, readProjectDefaults()),
				},
			}).catch((requestError: unknown) => {
				// A clone the user cancelled is not a failure.
				if (!input.signal?.aborted) reportFailure("REQUEST_FAILED");
				throw requestError;
			});
			if (error) {
				const failure = apiErrorException(error) as Error & {
					code?: string;
					details?: Record<string, unknown>;
					requestId?: string;
				};
				failure.code = apiErrorCode(error);
				failure.details = apiErrorDetails(error);
				failure.requestId = apiErrorRequestId(error);
				reportFailure(failure.code);
				void captureRendererException(failure, {
					source: "project-clone",
					operation: "project_clone",
					surface: "project_board",
				});
				throw failure;
			}
			if (!data?.project) {
				reportFailure("NO_PROJECT");
				throw new Error("Project clone returned no project");
			}
			await completeProjectCreation(data.project, input, "project_clone");
		},
		[completeProjectCreation],
	);

	const initializeProjectRepository = useCallback(async (path: string) => {
		const { error } = await apiClient.POST("/api/v1/projects/initialize", {
			body: { path },
		});
		if (error) {
			const failure = apiErrorException(error) as Error & { code?: string };
			failure.code = apiErrorCode(error);
			throw failure;
		}
	}, []);
	const createRemoteProject = useCallback(async (hostId: string, input: CreateProjectInput) => {
		const host = remoteHosts.find((candidate) => candidate.hostId === hostId);
		if (host?.status !== "connected") throw new Error(`Connect to ${host?.label ?? hostId} before adding a project.`);
		const client = clientForHost(hostId);
		const { data, error } = await client.POST("/api/v1/projects", { body: {
			path: input.path,
			asWorkspace: input.asWorkspace || undefined,
			clonePreparationId: input.clonePreparationId,
			config: createProjectConfig(input, remoteProjectDefaults(readProjectDefaults())),
		} });
		let projectId = error ? undefined : data?.project.id;
		if (input.clonePreparationId && apiErrorCode(error) === "PATH_ALREADY_REGISTERED") {
			const existingProjectId = apiErrorDetails(error)?.existingProjectId;
			if (typeof existingProjectId === "string" && existingProjectId !== "") {
				const existing = await client.GET("/api/v1/projects/{id}", { params: { path: { id: existingProjectId } } });
				if (!existing.error && existing.data?.status === "ok" && existing.data.project.id === existingProjectId) projectId = existingProjectId;
			}
		}
		if (!projectId) throw Object.assign(apiErrorException(error, "Could not add project on this host."), { code: apiErrorCode(error) });
		resetRemovalForAddedProject(projectId, hostId);
		const showProject = (sessionId?: string) => {
			void queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey(hostId) });
			void navigate(sessionId ? sessionNavigateTarget(projectId, sessionId, hostId) : projectNavigateTarget(projectId, hostId));
		};
		showProject();
		setOrchestratorStartupError(projectId, null, hostId);
		setProjectProvisioning(projectId, true, hostId);
		const provisioningGuard = window.setTimeout(() => {
			setProjectProvisioning(projectId, false, hostId);
			setOrchestratorStartupError(projectId, "Project added, but orchestrator startup timed out. Try starting it again.", hostId);
		}, PROVISIONING_TIMEOUT_MS);
		void client.POST("/api/v1/orchestrators", { body: { projectId } }).then(({ data, error }) => {
			if (error || !data?.orchestrator?.id) throw apiErrorException(error, "Could not start the orchestrator.");
			window.clearTimeout(provisioningGuard);
			setProjectProvisioning(projectId, false, hostId);
			setOrchestratorStartupError(projectId, null, hostId);
			showProject(data.orchestrator.id);
		}).catch((cause) => {
			window.clearTimeout(provisioningGuard);
			setProjectProvisioning(projectId, false, hostId);
			const message = cause instanceof Error ? cause.message : "Try starting it from project settings.";
			setOrchestratorStartupError(projectId, `Project added, but orchestrator did not start: ${message}`, hostId);
			showGlobalToast("Orchestrator did not start", message, "error");
		});
	}, [navigate, queryClient, remoteHosts, setOrchestratorStartupError, setProjectProvisioning, showGlobalToast]);
	const initializeRemoteProject = useCallback(async (hostId: string, path: string) => {
		const { error } = await clientForHost(hostId).POST("/api/v1/projects/initialize", { body: { path } });
		if (error) throw Object.assign(apiErrorException(error), { code: apiErrorCode(error) });
	}, []);

	const validateImport = useCallback(
		async (input: { path: string; importKind: "project" | "workspace" }) => {
			const { data, error } = await apiClient.POST("/api/v1/imports/validate", { body: input });
			if (error) throw apiErrorException(error);
			if (!data) throw new Error("Import validation returned no result");
			return data;
		},
		[],
	);

	// Removal is optimistic: the project leaves every list on confirm and the
	// daemon's teardown runs in the background (see useRemoveProject).
	const findWorkspaceToRemove = useCallback((projectId: string, hostId?: string, cloud?: boolean) => {
		const isTarget = (workspace: WorkspaceSummary) => isRemoveTarget(workspace, projectId, hostId, cloud);
		const listed = (hostId ? remoteWorkspacesRef.current ?? [] : workspacesRef.current).find(isTarget);
		const shown = (hostId ? sidebarListsRef.current.remoteWorkspaces : sidebarListsRef.current.workspaces).find(isTarget);
		// A saved row may name a project whose id another folder has since taken: only the current list confirms it.
		if (listed && (cloud || !shown || shown.path === listed.path)) return listed;
		if (shown) showGlobalToast(t("shell.couldNotRemoveProjectNamed", { name: shown.name }), t(hostId ? "remote.hostOffline" : cloud ? "cloudError.unreachable" : "shell.couldNotLoadProjects"), "error");
		return undefined;
	}, [showGlobalToast, t]);
	const isViewingProject = useCallback((workspace: WorkspaceSummary) => {
		const route = routeParamsRef.current;
		if (route.hostId !== workspace.hostId) return false;
		return route.projectId === workspace.id ||
			(route.sessionId !== undefined && workspace.sessions.some((session) => session.id === route.sessionId));
	}, []);
	const removeProjectById = useRemoveProject({
		findWorkspace: findWorkspaceToRemove,
		isViewing: isViewingProject,
		cloud: { client: cloudClient, orgId: cloudOrg?.id, baseUrl: cloudBaseUrl, userId: cloudUserId },
	});
	// The flag tells a local project from a cloud project with the same id.
	const removeProject = useCallback(
		(projectId: string, cloud: boolean) => removeProjectById(projectId, undefined, cloud),
		[removeProjectById],
	);
	const removeRemoteProjectFromSidebar = useCallback(
		(hostId: string, projectId: string) => removeProjectById(projectId, hostId),
		[removeProjectById],
	);
	const openRemoteProjectOrchestrator = useCallback(async (hostId: string, projectId: string) => {
		const isProject = (item: WorkspaceSummary) => item.hostId === hostId && item.id === projectId;
		const listed = showsSavedProject(projectId, hostId) ? undefined : remoteWorkspaces.find(isProject);
		const workspace = listed ?? sidebarListsRef.current.remoteWorkspaces.find(isProject);
		if (!workspace) return;
		// A saved row opens a page, which waits for the machine; it never starts an orchestrator.
		if (!listed) {
			const saved = newestActiveOrchestrator(workspace.sessions);
			void navigate(saved ? sessionNavigateTarget(projectId, saved.id, hostId) : projectNavigateTarget(projectId, hostId));
			return;
		}
		const projectKey = sessionUiKey(projectId, hostId);
		const uiState = useUiStore.getState();
		if (uiState.provisioningProjectIds.has(projectKey) || uiState.restartingProjectIds.has(projectKey)) return;
		setOrchestratorStartupError(projectId, null, hostId);
		try {
			const activeOrchestrator = newestActiveOrchestrator(workspace.sessions);
			const sessionId = await openRemoteOrchestrator(hostId, projectId, activeOrchestrator);
			const refresh = queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey(hostId) });
			// Only a new orchestrator must be in the list before its route can find it.
			if (!workspace.sessions.some((session) => session.id === sessionId)) await refresh;
			void navigate(sessionNavigateTarget(projectId, sessionId, hostId));
		} catch (cause) {
			if (apiErrorCode(cause) === "AGENT_REQUIRED") {
				openProjectSettings(projectId, { hostId, section: "agents" });
				return;
			}
			const message = cause instanceof Error ? cause.message : t("shell.couldNotSpawn");
			setOrchestratorStartupError(projectId, message, hostId);
			showGlobalToast(t("shell.couldNotSpawn"), message, "error");
		}
	}, [navigate, openProjectSettings, queryClient, remoteWorkspaces, setOrchestratorStartupError, showGlobalToast, t]);
	// The sidebar is memoized, and the shell re-renders several times per route
	// change. Handlers that keep their identity let those renders skip it.
	const openRemoteProjectFromSidebar = useCallback((hostId: string, projectId: string) => {
		void navigate(projectNavigateTarget(projectId, hostId));
	}, [navigate]);
	const openRemoteOrchestratorFromSidebar = useLatestCallback((hostId: string, projectId: string) => {
		void openRemoteProjectOrchestrator(hostId, projectId);
	});
	const configureRemoteProjectFromSidebar = useCallback(
		(hostId: string, projectId: string) => openProjectSettings(projectId, hostId),
		[openProjectSettings],
	);
	const retryRemoteHosts = useCallback(async () => {
		void queryClient.invalidateQueries({ queryKey: ["remote-workspaces"] });
		await retryRemoteHostsNow();
	}, [queryClient, retryRemoteHostsNow]);
	// Read the current visibility from the store inside the handler so toggling
	// the sidebar never invalidates this callback or re-renders AppShell.
	const handleSidebarOpenChange = useCallback((open: boolean) => {
		if (open !== sidebarIsVisible(useUiStore.getState())) toggleSidebar();
	}, [toggleSidebar]);

	const restartOrchestrator = useCallback(
		async (projectId: string, mode?: "chat" | "tui", approvalMode?: "bypass-permissions") => {
			await restartProjectOrchestrator({
				projectId,
				queryClient,
				navigate,
				setProjectRestarting,
				setOrchestratorReplacementError,
				mode,
				approvalMode,
				onError: (error) => {
					captureOrchestratorReplacementFailure(error, projectId);
				},
			});
		},
		[navigate, queryClient, setOrchestratorReplacementError, setProjectRestarting],
	);

	useEffect(() => {
		applyDocumentTheme(resolvedTheme);
	}, [resolvedTheme]);

	useEffect(() => {
		applyDocumentThemeStyle(themeStyle);
	}, [themeStyle]);

	// The renderer owns Developer Mode; the daemon must know its value before
	// either the view-close path or the idle sweep can hibernate a provider.
	// Each setting syncs and retries on its own: one failing request must not
	// leave another stuck at its old value.
	useEffect(() => {
		if (usesPreviewWorkspaceData || daemonStatus.state !== "ready" || !daemonStatus.port) return;
		let cancelled = false;
		const retries = new Set<ReturnType<typeof setTimeout>>();
		const chains = developerModeSyncRef.current;
		const sync = (key: keyof typeof chains, send: () => Promise<{ error?: unknown }>) => {
			chains[key] = chains[key].then(async () => {
				if (cancelled) return;
				const { error } = await send();
				if (error) throw error;
			}).catch(() => {
				if (cancelled) return;
				const retry = setTimeout(() => {
					retries.delete(retry);
					sync(key, send);
				}, 5_000);
				retries.add(retry);
			});
		};
		sync("chatHibernation", () => apiClient.PATCH("/api/v1/settings/chat-hibernation", { body: { enabled: developerMode } }));
		sync("limitHistory", () => apiClient.PUT("/api/v1/usage/limit-history", { body: { enabled: developerMode } }));
		return () => {
			cancelled = true;
			for (const retry of retries) clearTimeout(retry);
		};
	}, [daemonStatus.pid, daemonStatus.port, daemonStatus.state, developerMode]);

	// A daemon port is not enough to render a trustworthy empty state. Read each
	// ready daemon's list before the board decides between projects and the
	// first-run import flow; the first one may be the route loader's read of it.
	// Per-session recovery renders on the cards themselves.
	useEffect(() => {
		let active = true;
		if (usesPreviewWorkspaceData) {
			workspaceStartupBaselineRef.current = 0;
			setWorkspaceStartupState("ready");
			return () => {
				active = false;
			};
		}
		if (daemonStatus.state !== "ready" || !daemonStatus.port) {
			workspaceStartupBaselineRef.current = 0;
			setWorkspaceStartupState("loading");
			return () => {
				active = false;
			};
		}

		const staleTime = startupReadChecked.current ? 0 : SHELL_LOADER_STALE_MS;
		startupReadChecked.current = true;
		workspaceStartupBaselineRef.current =
			queryClient.getQueryState(workspaceQueryKey)?.dataUpdatedAt ?? 0;
		setWorkspaceStartupState("loading");
		void queryClient
			.fetchQuery({ ...workspaceQueryOptions, staleTime })
			.then(() => {
				if (active) setWorkspaceStartupState("ready");
			})
			.catch((error) => {
				if (active && !isCancelledError(error)) setWorkspaceStartupState("error");
			});

		return () => {
			active = false;
		};
	}, [daemonStatus.port, daemonStatus.state, queryClient]);

	// The first confirmed fetch may fail transiently even though the daemon is
	// ready. React Query keeps polling and the event transport may invalidate
	// the workspace query later, so let a newer successful result recover the
	// shell without requiring a daemon restart or port change.
	useEffect(() => {
		if (
			usesPreviewWorkspaceData ||
			daemonStatus.state !== "ready" ||
			workspaceStartupState === "ready" ||
			!workspaceQuery.isSuccess ||
			workspaceQuery.dataUpdatedAt <= workspaceStartupBaselineRef.current
		) {
			return;
		}
		setWorkspaceStartupState("ready");
	}, [
		daemonStatus.state,
		workspaceQuery.dataUpdatedAt,
		workspaceQuery.isSuccess,
		workspaceStartupState,
	]);

	// Cursor Agent reads TERM_THEME at spawn from this file. Persist the same
	// resolved light/dark scheme the terminal uses, not nativeTheme alone.
	useEffect(() => {
		void aoBridge.theme?.persistTerminal(resolvedTheme);
	}, [resolvedTheme]);

	// macOS Appearance preference: the shell becomes one
	// translucent plate over the native vibrancy blur (styles.css, "macOS window
	// transparency").
	const windowTranslucent = isMac && windowTranslucency;
	const windowTranslucencyRestartRequired = useWindowTranslucencyRestartRequired();
	const activeWindowTranslucent = windowTranslucent && !windowTranslucencyRestartRequired;

	const nativeBackgroundToken = isWindows && onboardingCoversShell ? "--background" : "--sidebar";
	// Match the native window background to the visible surface, following both the
	// mode and the color theme. Deferred a frame so data-theme and
	// data-style-theme have been applied before the token is read. A translucent
	// window paints no background, and the read forces a whole-document style
	// recalc mid-switch, so it is skipped there.
	useEffect(() => {
		if (activeWindowTranslucent) return;
		const syncColors = () => {
			const color = resolveCssColorToHex(nativeBackgroundToken);
			if (color) {
				const symbolColor = isWindows ? resolveCssColorToHex("--fg-muted") : null;
				void aoBridge.theme?.setWindowBackground(color, symbolColor ?? undefined);
			}
		};
		const frame = requestAnimationFrame(syncColors);
		const observer = isWindows ? new MutationObserver(syncColors) : null;
		observer?.observe(document.documentElement, { attributeFilter: ["data-style-theme"] });
		return () => {
			cancelAnimationFrame(frame);
			observer?.disconnect();
		};
	}, [resolvedTheme, themeStyle, activeWindowTranslucent, nativeBackgroundToken]);
	useEffect(() => {
		if (!isMac) return;
		applyWindowTranslucency(windowTranslucent);
	}, [windowTranslucent]);
	useEffect(() => {
		applyPointerCursor(pointerCursor);
	}, [pointerCursor]);

	useFollowSystemTheme();

	// These arrive from the main process (see main/app-shortcuts.ts) so they also
	// fire while xterm or a native Browser view holds focus.
	useAppShortcut("toggle-sidebar", () => toggleSidebar());
	useAppShortcut("jump-to-session", ({ index }) => {
		// The palette's own list claims the digits while it is open.
		if (useUiStore.getState().isCommandPaletteOpen) return;
		if (useUiStore.getState().settingsModal?.scope === "global") return;
		if (index === undefined) return;
		if (sidebarV2) {
			const { projectOrder, pinnedProjectIds } = useSidebarOrderStore.getState();
			const projects = orderedSidebarProjects(sidebarListsRef.current.workspaces, projectOrder, pinnedProjectIds);
			const view = useSidebarViewStore.getState();
			const layout = orchestratorSidebarLayout(sidebarOrchestrators(projects, sidebarListsRef.current.remoteWorkspaces, { ...view, cloudUserId: cloudMeUserId }), view.pinnedOrchestratorIds, sidebarListsRef.current.remoteHosts, view.placeOrder);
			const bots = useUiStore.getState().isSidebarOpen ? shownSidebarOrchestrators(layout, view) : [...layout.pinned, ...layout.places.flatMap((place) => place.projects)];
			const bot = bots[index];
			if (bot) void navigate(projectBotTarget(bot));
			return;
		}
		const target = sidebarSessionOrder()[index];
		if (target) openNavSession(target);
	});
	useAppShortcut("previous-attention-session", () => navigateSession(-1, true));
	useAppShortcut("next-attention-session", () => navigateSession(1, true));
	useAppShortcut("history-back", () => {
		// Settings covers the current route without adding a router history entry.
		if (settingsPage) {
			settingsPage.close();
			return;
		}
		if (router.history.canGoBack()) router.history.back();
	});
	useAppShortcut("history-forward", () => router.history.forward());
	// The shell is mounted on every route, so these menu items always apply.
	useAppMenuAvailable("new-session", true);
	useAppMenuAvailable("toggle-sidebar", true);
	useAppMenuAvailable("history-back", true);
	useAppMenuAvailable("history-forward", true);

	// New session (⌘N / Ctrl+Shift+N) is detected in the main process and
	// delivered here, so it fires even when focus is inside xterm or a native
	// Browser-preview view. The shell owns the routing: open the New Task flow
	// for the in-scope project, or a standalone agent when no project is in scope.
	useEffect(
		() =>
			onDedicatedShortcut("new-session", (handler) => aoBridge.app.onNewSessionShortcut(handler), () => {
				if (newChatHost) {
					requestNewTask(newChatProject ?? STANDALONE_WORKSPACE_ID, newChatHost);
					return;
				}
				if (routeParams.hostId) {
					requestNewTask(routeParams.projectId ?? STANDALONE_WORKSPACE_ID, routeParams.hostId);
					return;
				}
				if (openOrchestratorId && openOrchestratorHost) {
					requestNewTask(openOrchestratorId, openOrchestratorHost);
					return;
				}
				// An orchestrator shared from another organization takes no new session.
				const openOrchestrator = workspaces.some((workspace) => workspace.id === openOrchestratorId && workspace.shared) ? undefined : openOrchestratorId;
				let targetProject = isNewChatRoute ? newChatProject : scopedProjectId ?? openOrchestrator;
				if (!isNewChatRoute && !targetProject) {
					targetProject = routeParams.sessionId
						? queryClient.getQueryData<WorkspaceSession>(["session", routeParams.sessionId])?.workspaceId
						: lastProjectId(openOrchestratorId ? workspaces.filter((workspace) => !workspace.shared && !workspace.standaloneAgent) : workspaces);
				}
				openNewTask({
					projectId: targetProject ?? STANDALONE_WORKSPACE_ID,
					isNewChatRoute,
					localWorkspaces: queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey),
					navigate,
					requestNewTask,
				});
			}),
		[isNewChatRoute, navigate, newChatHost, newChatProject, openOrchestratorHost, openOrchestratorId, queryClient, routeParams.hostId, routeParams.projectId, routeParams.sessionId, scopedProjectId, requestNewTask, workspaces],
	);

	// ⌘/ toggles: a second press closes the sheet.
	useEffect(() => aoBridge.app.onKeyboardShortcutsHelp(() => setIsKeyboardShortcutsOpen((open) => !open)), []);
	// The command palette runs the help shortcut through the app shortcut bus.
	useAppShortcut("keyboard-shortcuts", () => setIsKeyboardShortcutsOpen((open) => !open));

	// macOS ⌘Q asks before quitting; the main process quits once confirmed.
	const [isQuitConfirmOpen, setIsQuitConfirmOpen] = useState(false);
	const [quitKeepsRunning, setQuitKeepsRunning] = useState(false);
	useEffect(
		() =>
			aoBridge.app.onQuitConfirmRequest(({ keepsRunning }) => {
				// Edited Cloud files ask Save, Discard or Cancel in place of "Quit AO?".
				const unsavedFiles = unsavedFileQuitGuard();
				if (unsavedFiles) {
					void unsavedFiles().then((proceed) => aoBridge.app.resolveQuitConfirm(proceed), () => aoBridge.app.resolveQuitConfirm(false));
					return;
				}
				setQuitKeepsRunning(keepsRunning);
				setIsQuitConfirmOpen(true);
			}),
		[],
	);
	const resolveQuitConfirm = useCallback((confirmed: boolean) => {
		setIsQuitConfirmOpen(false);
		aoBridge.app.resolveQuitConfirm(confirmed);
	}, []);
	useEffect(
		() =>
			aoBridge.app.onChatDraftFlushRequest?.((requestId) => {
				const risks = flushAndGetWindowChatDraftRisks();
				if (!hasWindowChatDraftHolds()) {
					aoBridge.app.resolveChatDraftFlush?.(requestId, risks, chatDraftDialogCopy(risks));
					return;
				}
				// A save on its way, as an artifact's text just handed over: the close or quit waits for it, within main's
				// wait for this answer. Told first, so main still asks should it stop waiting.
				aoBridge.app.setChatDraftRisk?.(risks, chatDraftDialogCopy(risks));
				void windowChatDraftHoldsSettled(CHAT_DRAFT_SAVE_WAIT_MS).then(() => {
					const left = getWindowChatDraftRisks();
					aoBridge.app.resolveChatDraftFlush?.(requestId, left, chatDraftDialogCopy(left));
				});
			}),
		[],
	);
	useEffect(() => {
		const onBeforeUnload = (event: BeforeUnloadEvent) => {
			const risks = flushAndGetWindowChatDraftRisks({ unload: true });
			if (risks.length === 0) return;
			aoBridge.app.setChatDraftRisk?.(risks, chatDraftDialogCopy(risks));
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, []);

	// A folder was dropped on the app's taskbar icon/shortcut (main process,
	// cold start or an already-running instance) — feeds the same drop flow as
	// dragging a folder into the open window.
	useEffect(
		() => aoBridge.app.onOpenFolderPath((path) => requestCreateProjectFromPath(path)),
		[requestCreateProjectFromPath],
	);

	// New session terminal (⌘T / Ctrl+T), also detected in the main process so it
	// fires from inside a terminal pane. Terminals only live in a session's tab
	// strip, so the shortcut does nothing outside a session (#4772).
	useEffect(
		() =>
			onDedicatedShortcut("new-shell-terminal", (handler) => aoBridge.app.onNewShellTerminalShortcut(handler), () => {
				if (!routeParams.sessionId || isSettingsPageOpen()) return;
				beginTerminalTypeAhead();
				requestNewShellTerminal();
			}),
		[requestNewShellTerminal, routeParams.sessionId],
	);

	// The shell layout is the single consumer of that signal, because it is the
	// only component mounted on every route. The new shell joins the tab strip
	// of the session on screen; with no session on screen there is nowhere to
	// show it, so the request is dropped.
	useEffect(() => {
		if (handledShellNonceRef.current === newShellTerminalNonce) return;
		handledShellNonceRef.current = newShellTerminalNonce;
		if (!routeParams.sessionId) return;
		if (linkedScope === "cloud") {
			const resolved = cloudReady && scopedProjectId && !cloudSessionRouteAmbiguous(workspacesRef.current, scopedProjectId, routeParams.sessionId);
			// Only the view has the verified off-page worker. Use its normal
			// terminal action synchronously, never a delayed or local fallback.
			if (resolved && !scopedSession?.cloud) {
				const terminal = linkedTerminal.current;
				if (terminal?.projectId === scopedProjectId && terminal.sessionId === routeParams.sessionId) return terminal.open();
			}
			if (!resolved || !scopedSession?.cloud) {
				cancelUnboundTerminalTypeAhead();
				useUiStore.getState().showGlobalToast(t("terminal.shellOpenFailed"));
				return;
			}
		}
		const shell = openShellTerminal.open({
			projectId: routeParams.hostId ? routeParams.projectId : scopedProjectId,
			sessionId: routeParams.sessionId,
			cloud: scopedSession?.cloud,
		});
		cancelUnboundTerminalTypeAhead();
		if (!shell) return;
		setActiveShellTerminal(shell.handleId);
	}, [
		newShellTerminalNonce,
		openShellTerminal,
		linkedScope,
		cloudReady,
		t,
		scopedProjectId,
		scopedSession?.cloud,
		routeParams.sessionId,
		routeParams.hostId,
		routeParams.projectId,
		setActiveShellTerminal,
	]);

	// ao-app://billing (Stripe's return page) opens Upgrade only for a
	// self-serve org; any other org has no plans and lands on general settings.
	useEffect(
		() => aoBridge.app.onOpenSettingsShortcut((section) => {
			// Reopening Settings remounts its page and would drop what is typed in Add host.
			if (section === "remoteHosts" && useUiStore.getState().remoteHostsPageOpen) return;
			const billing = section === "billing" && cachedCloudBillingMode(queryClient) === "self_serve";
			if (billing) noteUpgradeSource("checkout_return");
			useUiStore.getState().openGlobalSettings(billing ? "billing" : section === "remoteHosts" ? "remoteHosts" : undefined);
		}),
		[queryClient],
	);

	// ao-app://sessions/… deep links from external tools. The raw URL is
	// re-read as its in-app ao:// form and resolved through the same
	// session-links path as ao:// links, so both schemes behave alike:
	// artifact routes open the file in the destination session, a terminated
	// session refuses with the same toast, and a stale link focuses the app
	// with a quiet toast instead of navigating to a wrong session.
	//
	// A link is handled only once its evidence can be trusted, and held until
	// then (flushed as soon as that flips true):
	// - the confirmed startup fetch has landed — a green query alone is not
	//   enough, since the route loader can cache a stale [] from before the
	//   daemon port was known (same gate the startup loader uses);
	// - remote hosts that are on have finished loading (or failed) — a
	//   cold-start link must not race a host's project query, whose workspaces
	//   carry sessions only after the session query lands too. An offline host
	//   has concluded its connect attempt, so it counts as settled and never
	//   holds the gate open;
	// - the remote side has concluded — useRemoteHosts' settled flag mirrors
	//   its own enable rule (disabled or signed out never lists), so the gate
	//   cannot drift from it; a listed host counts as settled once offline,
	//   failed, or its project and session queries have both landed.
	const remoteWorkspaceLoadSettled = remoteHostsSettled
		&& (!remoteHostsListed || remoteHostIds.every((hostId) => remoteHosts.some((host) => host.hostId === hostId && host.status === "offline")
			|| (remoteLoadedProjectHostIds.includes(hostId) && remoteLoadedSessionHostIds.includes(hostId))
			|| remoteFailedHostIds.includes(hostId)));
	const sessionDeepLinksReady = workspaceQuery.isSuccess && workspaceStartupState === "ready" && remoteWorkspaceLoadSettled;
	const { isLoading: sharedCloudLoading } = useSharedCloudWorkspacesQuery();
	const cloudLookupPending = cloudGateLoading || accountStatus === "loading" || cloudOrgLoading || sharedCloudLoading;
	// Keep the destination chosen before Chat held the link. An empty host
	// means this computer. An absent destination still needs resolution.
	type MachineTarget = Pick<WorkspaceSummary, "hostId" | "path">;
	type LinkDelivery = { rawUrl: string; destination?: "cloud" | MachineTarget; pending?: boolean; projectLookup?: boolean; deferred?: () => void };
	const externalLink = useRef<LinkDelivery | null>(null);
	const chatLink = useRef<LinkDelivery | null>(null);
	const chatSequence = useRef(0);
	const signInLink = useRef<string | null>(null);
	const signInStartedAt = useRef<number | undefined>(undefined);
	// The link opens after the sign-in it started, never after a later one.
	useEffect(() => aoBridge.cloud?.onSignInState?.((state) => {
		if (state.phase === "failed") signInLink.current = null;
		if (state.phase !== "waiting" || !signInLink.current) return;
		if (signInStartedAt.current === undefined) signInStartedAt.current = state.startedAt;
		else if (signInStartedAt.current !== state.startedAt) signInLink.current = null;
	}), []);
	const [linkNoAccess, setLinkNoAccess] = useState<LinkNoAccess | null>(null);
	// Another account's lookup must not answer for this one.
	useEffect(() => {
		setLinkNoAccess(null);
	}, [cloudScopeKey]);
	// Someone just added by the sender is told no until the shared list's next read, so read it now.
	const sharedListHas = useCallback(async (found: (entry: WorkspaceSummary) => boolean) => {
		const queryKey = [...sharedCloudWorkspacesQueryKey, cloudBaseUrl, cloudUserId];
		try {
			await queryClient.refetchQueries({ queryKey, exact: true }, { throwOnError: true });
		} catch {
			return undefined;
		}
		// A paused or inactive query has no fresh decision about this grant.
		const rows = queryClient.getQueriesData<WorkspaceSummary[]>({ queryKey, exact: true, type: "active", fetchStatus: "idle" })[0]?.[1];
		return rows?.some(found);
	}, [cloudBaseUrl, cloudUserId, queryClient]);
	// An external Cloud result can expire while a newer Chat link takes
	// priority. Recheck on release, before retaining data or navigating.
	const readForLink = useCallback(<T,>(delivery: LinkDelivery, request: () => Promise<T>, answer: (value: T) => void, failed?: (error: unknown) => void) => {
		const current = () => externalLink.current === delivery || chatLink.current === delivery;
		const held = () => externalLink.current === delivery && chatLink.current !== null;
		const read = (rechecking = false) => {
			const started = chatSequence.current;
			void request().then((value) => {
				if (!current()) return;
				if (held()) delivery.deferred = () => read(true);
				// Chat may have both started and finished during this read.
				else if (started !== chatSequence.current) read(true);
				else answer(value);
			}, (error: unknown) => {
				if (!current()) return;
				// Retry a lost connection or temporary server failure once on
				// release. Never fall back to the earlier authorization.
				if (rechecking && transientLinkError(error)) {
					if (held()) delivery.deferred = read;
					else read();
				} else failed?.(error);
			});
		};
		if (held()) delivery.deferred = () => read(true);
		else read();
	}, []);
	// A plain project link: it opens a project this person owns or was given, and says so to anyone else.
	const handleProjectDeepLink = useCallback(
		(projectId: string, delivery: LinkDelivery, finish: (action: () => void) => void) => {
			const listed = workspacesRef.current.find((entry) => entry.id === projectId)
				?? remoteWorkspacesRef.current.find((entry) => entry.id === projectId);
			const open = (destination: "cloud" | MachineTarget) => finish(() => {
				if (useUiStore.getState().settingsModal?.scope === "global") useUiStore.getState().closeSettings();
				// Project boards accept the same Cloud selector as the sidebar.
				void navigate(destination !== "cloud" && destination.hostId
					? projectNavigateTarget(projectId, destination.hostId)
					: { to: "/projects/$projectId", params: { projectId }, search: { cloud: destination === "cloud" } });
			});
			const showMiss = () => finish(() => useUiStore.getState().showGlobalToast(t("deepLink.projectUnavailable")));
			const checkShare = () => readForLink(delivery, () => sharedListHas((entry) => entry.id === projectId), (shared) => {
				if (shared === undefined) return showMiss();
				if (shared) open("cloud");
				else finish(() => setLinkNoAccess({ kind: "project", signedOut: false, email: cloudAccount?.user.email }));
			});
			if (delivery.destination && delivery.destination !== "cloud") return open(delivery.destination);
			// Don't hold a snapshot of Cloud membership across a Chat lookup.
			if (chatLink.current && listed?.kind === CLOUD_PROJECT_KIND && !listed.shared) delivery.destination = "cloud";
			if (!delivery.destination && listed) {
				const destination = listed.kind === CLOUD_PROJECT_KIND ? "cloud" : { hostId: listed.hostId, path: listed.path };
				if (chatLink.current) delivery.destination = destination;
				if (listed.shared && chatLink.current) return checkShare();
				return open(destination);
			}
			if (cloudLookupPending) {
				delivery.pending = true;
				return;
			}
			if (!cloudReady) return cloudEnabled ? finish(() => setLinkNoAccess({ kind: "project", signedOut: true })) : showMiss();
			if (!cloudOrg) return showMiss();
			const orgId = cloudOrg.id;
			delivery.destination = "cloud";
			delivery.projectLookup = true;
			readForLink(delivery, () => cloudClient.getProject(orgId, projectId), ({ project }) => {
				retainLinkedCloudProject(queryClient, cloudBaseUrl, cloudUserId, orgId, project);
				open("cloud");
			}, (error: unknown) => {
				if (!isNoAccess(error)) return showMiss();
				checkShare();
			});
		},
		[cloudAccount, cloudBaseUrl, cloudClient, cloudEnabled, cloudUserId, cloudLookupPending, cloudOrg, cloudReady, navigate, queryClient, readForLink, sharedListHas, t],
	);
	const cancelSessionLink = useCallback(() => {
		signInLink.current = null;
		chatLink.current = null;
		externalLink.current = null;
	}, []);
	// Sidebar Settings opens a modal without changing the route.
	useEffect(() => useUiStore.subscribe((next, previous) => {
		if (next.settingsModal && next.settingsModal !== previous.settingsModal) cancelSessionLink();
	}), [cancelSessionLink]);
	useEffect(() => router.subscribe("onBeforeNavigate", ({ hrefChanged, fromLocation, toLocation }) => {
		if (!hrefChanged || (!chatLink.current && !externalLink.current)) return;
		// Only the reset itself is automatic. Going back to its history entry
		// or removing a project (also a replace to Home) is a user choice.
		if (toLocation.state?.scopeReset && fromLocation?.state.__TSR_index === toLocation.state.__TSR_index) return;
		cancelSessionLink();
	}), [cancelSessionLink, router]);
	const linkScope = useRef({ cloudBaseUrl, cloudUserId, orgId: cloudOrg?.id, cloudReady });
	useLayoutEffect(() => {
		const previous = linkScope.current;
		linkScope.current = { cloudBaseUrl, cloudUserId, orgId: cloudOrg?.id, cloudReady };
		if (
			(previous.cloudBaseUrl && previous.cloudBaseUrl !== cloudBaseUrl)
			|| (previous.cloudUserId && previous.cloudUserId !== cloudUserId)
			|| (previous.orgId && previous.orgId !== cloudOrg?.id)
			|| (previous.cloudReady && !cloudReady)
		) chatLink.current = null;
		return () => {
			if (!chatLink.current?.pending) chatLink.current = null;
			const external = externalLink.current;
			if (!external) return;
			// Drop in-flight project lookups. A result held behind Chat still
			// needs delivery, but its old authorization cannot cross scopes.
			externalLink.current = external.projectLookup && !external.deferred
				? null
				: { rawUrl: external.rawUrl, destination: external.destination, pending: true };
		};
	}, [cloudBaseUrl, cloudUserId, cloudOrg?.id, cloudReady]);
	// Recheck the selected machine at delivery, including when a Chat refusal
	// releases an external result without another Cloud scope change.
	const machineStillHas = useLatestCallback(({ hostId, path }: MachineTarget, projectId: string, sessionId?: string) => {
		if (hostId && !remoteHosts.some((host) => host.hostId === hostId && host.status === "connected")) return false;
		const entries = hostId ? remoteWorkspacesRef.current : workspacesRef.current;
		return entries.some((entry) => entry.id === projectId && entry.hostId === hostId && entry.path === path && entry.kind !== CLOUD_PROJECT_KIND
			&& (!sessionId || entry.sessions.some((session) => session.id === sessionId)));
	});
	const handleSessionDeepLink = useCallback(
		(rawUrl: string, source: "external" | "chat" | "pendingExternal" = "external", destination?: LinkDelivery["destination"], afterGrant = false) => {
			// Main hands over ao-app://sessions/… (ao:// links arrive in that form too).
			const link = rawUrl.replace(/^ao(?:-app)?:\/\//i, "ao://");
			const artifact = parseArtifactLink(link);
			const place = parseAppLink(link);
			const target = place?.kind === "project" ? place : parseSessionLink(link) ?? artifact;
			if (!target || ("sessionId" in target && (target.sessionId === "." || target.sessionId === ".."))) {
				useUiStore.getState().showGlobalToast(t("deepLink.sessionNotFound"));
				return;
			}
			signInLink.current = null;
			if (source === "external") chatLink.current = null;
			const fromChat = source === "chat";
			if (fromChat) chatSequence.current++;
			const slot = fromChat ? chatLink : externalLink;
			const delivery: LinkDelivery = { rawUrl, destination };
			slot.current = delivery;
			setLinkNoAccess(null);
			if (!sessionDeepLinksReady) {
				delivery.pending = true;
				return;
			}
			const finish = (action: () => void) => {
				if (slot.current !== delivery) return;
				const deliver = () => {
					const destination = delivery.destination;
					const sessionId = "sessionId" in target ? target.sessionId : undefined;
					const unavailable = destination === "cloud"
						? sessionId !== undefined && cloudSessionRouteAmbiguous(workspacesRef.current, target.projectId, sessionId)
						: destination && !machineStillHas(destination, target.projectId, sessionId);
					if (unavailable) {
						const paired = destination !== "cloud" && destination?.hostId;
						const message = "kind" in target ? "deepLink.projectUnavailable" : paired ? "deepLink.sessionHostUnavailable" : "deepLink.sessionNotFound";
						useUiStore.getState().showGlobalToast(t(message));
						return;
					}
					action();
				};
				if (!fromChat && chatLink.current) {
					delivery.deferred = () => finish(action);
					return;
				}
				slot.current = null;
				deliver();
				if (fromChat && externalLink.current?.deferred) {
					const resume = externalLink.current.deferred;
					externalLink.current.deferred = undefined;
					resume();
				}
			};
			if ("kind" in target) {
				handleProjectDeepLink(target.projectId, delivery, finish);
				return;
			}
			const showMiss = (unavailable: boolean) => finish(() => {
				useUiStore.getState().showGlobalToast(t(unavailable ? "deepLink.sessionHostUnavailable" : "deepLink.sessionNotFound"));
			});
			const holders = (entries: WorkspaceSummary[]) => entries.flatMap((entry) => {
				const session = entry.id === target.projectId ? entry.sessions.find((candidate) => candidate.id === target.sessionId) : undefined;
				return session ? [{ entry, lastUsed: sessionLastMessageTimestamp(session) }] : [];
			});
			const local = holders(workspacesRef.current);
			const remote = holders(remoteWorkspacesRef.current);
			if (fromChat && !delivery.destination) {
				if (local.length + remote.length > 1) return showMiss(false);
				const hostId = remote[0]?.entry.hostId;
				if (hostId && !remoteHosts.some((host) => host.hostId === hostId && host.status === "connected")) return showMiss(true);
			}
			const open = (projectId: string, sessionId: string, hostId?: string) => finish(() => {
				cancelSessionLink();
				// Global settings hides the routed page; close it (its manual close path) so the session shows.
				if (useUiStore.getState().settingsModal?.scope === "global") useUiStore.getState().closeSettings();
				if (artifact) useUiStore.getState().requestWorkspaceFileOpen(sessionId, artifact.path, hostId, "artifact");
				const route = sessionNavigateTarget(projectId, sessionId, hostId);
				// A draft confirmation can delay the commit beyond this list snapshot.
				if (delivery.destination && route.to === "/projects/$projectId/sessions/$sessionId") {
					const scope = delivery.destination === "cloud" ? "cloud" : "local";
					void navigate({ ...route, state: { linkedSession: { projectId, sessionId, scope } } });
				} else void navigate(route);
			});
			if (delivery.destination && delivery.destination !== "cloud") return open(target.projectId, target.sessionId, delivery.destination.hostId);
			const listed = local[0]?.entry ?? remote.sort((a, b) => b.lastUsed - a.lastUsed)[0]?.entry;
			if (!fromChat && chatLink.current && listed?.kind === CLOUD_PROJECT_KIND && !listed.shared) delivery.destination = "cloud";
			const workspace = delivery.destination === "cloud" ? undefined : listed;
			const checkShare = () => {
				readForLink(delivery, () => sharedListHas((entry) => entry.id === target.projectId
					&& (!workspace?.cloudOrgId || entry.cloudOrgId === workspace.cloudOrgId)
					&& entry.sessions.some((session) => session.id === target.sessionId)), (shared) => {
					if (shared === undefined) return showMiss(true);
					if (shared) open(target.projectId, target.sessionId);
					else if (afterGrant) showMiss(true);
					else finish(() => setLinkNoAccess({ kind: "session", signedOut: false, email: cloudAccount?.user.email, projectId: target.projectId, sessionId: target.sessionId, rawUrl: cloudBaseUrl ? rawUrl : undefined }));
				});
			};
			// A share can be revoked while the last successful list is still visible.
			if (workspace?.shared && (fromChat || chatLink.current)) {
				if (!cloudReady) return showMiss(true);
				delivery.destination = "cloud";
				return checkShare();
			}
			if (!workspace) {
				// A failed host query settles the gate with that host's projects
				// holding empty session lists, so a miss on such a project is
				// "could not load", not "does not exist" (CodeRabbit round 4).
				const missOnFailedHost = remoteFailedHostIds.some((hostId) =>
					remoteWorkspacesRef.current.some((entry) => entry.hostId === hostId && entry.id === target.projectId));
				if (cloudLookupPending) {
					delivery.pending = true;
					return;
				}
				// Signing in can't bring back a session of a project known to live on this computer or a paired one.
				const knownElsewhere = workspacesRef.current.some((entry) => entry.id === target.projectId && entry.kind !== CLOUD_PROJECT_KIND)
					|| remoteWorkspacesRef.current.some((entry) => entry.id === target.projectId);
				if (!cloudReady && cloudEnabled && !missOnFailedHost && !knownElsewhere) return finish(() => setLinkNoAccess({ kind: "session", signedOut: true, rawUrl }));
				if (!cloudReady) return showMiss(missOnFailedHost);
				if (!cloudOrg) return showMiss(true);
				delivery.destination = "cloud";
				readForLink(delivery, () => cloudClient.getSession(cloudOrg.id, target.sessionId), ({ session }) => {
					if (session.id === target.sessionId && session.projectId === target.projectId && session.orgId === cloudOrg.id) open(session.projectId, session.id);
					else showMiss(missOnFailedHost);
				}, (error: unknown) => {
					if (missOnFailedHost || !isNoAccess(error)) return showMiss(true);
					checkShare();
				});
				return;
			}
			if (fromChat || chatLink.current || workspace.kind === CLOUD_PROJECT_KIND) delivery.destination = workspace.kind === CLOUD_PROJECT_KIND ? "cloud" : { hostId: workspace.hostId, path: workspace.path };
			open(target.projectId, target.sessionId, workspace.hostId);
		},
		[cancelSessionLink, cloudAccount, cloudBaseUrl, cloudClient, cloudEnabled, cloudLookupPending, cloudOrg, cloudReady, handleProjectDeepLink, machineStillHas, navigate, readForLink, remoteFailedHostIds, remoteHosts, sessionDeepLinksReady, sharedListHas, t],
	);
	const openSessionLinkFallback = useLatestCallback((url: string, cloudProject: boolean) => handleSessionDeepLink(url, "chat", cloudProject ? "cloud" : undefined));
	const sessionLinkFallback = useMemo(() => ({ open: openSessionLinkFallback, cancel: cancelSessionLink }), [openSessionLinkFallback, cancelSessionLink]);
	const deliverSessionDeepLink = useLatestCallback(handleSessionDeepLink);
	useEffect(() => {
		if (cloudReady && cloudOrg && signInLink.current) deliverSessionDeepLink(signInLink.current);
	}, [cloudReady, cloudOrg, deliverSessionDeepLink]);
	useEffect(() => aoBridge.app.onOpenSessionDeepLink(deliverSessionDeepLink), [deliverSessionDeepLink]);
	useEffect(() => {
		if (!sessionDeepLinksReady) return;
		if (chatLink.current?.pending) handleSessionDeepLink(chatLink.current.rawUrl, "chat", chatLink.current.destination);
		if (externalLink.current?.pending) handleSessionDeepLink(externalLink.current.rawUrl, "pendingExternal", externalLink.current.destination);
	}, [cloudScopeKey, handleSessionDeepLink, sessionDeepLinksReady]);

	useEffect(() => {
		const disposePrevious = onDedicatedShortcut("previous-session", (handler) => aoBridge.app.onPreviousSessionShortcut(handler), () => navigateSession(-1));
		const disposeNext = onDedicatedShortcut("next-session", (handler) => aoBridge.app.onNextSessionShortcut(handler), () => navigateSession(1));
		return () => {
			disposePrevious();
			disposeNext();
		};
	}, [navigateSession]);

	const openProject = useCallback(
		(projectId: string) => void navigate({ to: "/projects/$projectId", params: { projectId } }),
		[navigate],
	);
	// Keep context action identities permanent so workspace updates never push a
	// new ShellContext value through every useShell() consumer in the app.
	const stableCloneProject = useLatestCallback(cloneProject);
	const stableCreateProject = useLatestCallback(createProject);
	const stableInitializeProjectRepository = useLatestCallback(initializeProjectRepository);
	const stableOpenRemoteProjectSettings = useLatestCallback((hostId: string, projectId: string) => openProjectSettings(projectId, hostId));
	const stableRemoveProject = useLatestCallback(removeProject);
	const stableRetryRemoteHosts = useLatestCallback(retryRemoteHosts);
	const stableValidateImport = useLatestCallback(validateImport);
	const shellContextValue = useMemo(
		() => ({
			daemonStatus,
			workspaceStartupState,
			linkedTerminal,
			cloneProject: stableCloneProject,
			createProject: stableCreateProject,
			initializeProjectRepository: stableInitializeProjectRepository,
			openRemoteProjectSettings: stableOpenRemoteProjectSettings,
			openProject,
			remoteHosts,
			remoteHostsSettled,
			removeProject: stableRemoveProject,
			retryRemoteHosts: stableRetryRemoteHosts,
			validateImport: stableValidateImport,
		}),
		[
			daemonStatus,
			openProject,
			remoteHosts,
			remoteHostsSettled,
			stableCloneProject,
			stableCreateProject,
			stableInitializeProjectRepository,
			stableOpenRemoteProjectSettings,
			stableRemoveProject,
			stableRetryRemoteHosts,
			stableValidateImport,
			workspaceStartupState,
		],
	);

	// Keep the shell chrome and its first route behind the same readiness gate.
	// Rendering the sidebar with an empty query while the home outlet shows its
	// loader creates a visible two-stage launch and can make the home page flash
	// before the project list arrives.
	// ⌘Q can arrive at any time, including during startup or a daemon
	// reconnect, so the quit confirm renders outside the readiness gate.
	const quitConfirmDialog = (
		<QuitConfirmDialog open={isQuitConfirmOpen} keepsRunning={quitKeepsRunning} onResolve={resolveQuitConfirm} />
	);
	// A first run opens straight onto the onboarding instead of the startup
	// screen. The onboarding covers the window, so nothing renders behind it
	// until the shell is ready, and it sits in the same place in both trees so
	// the daemon coming up does not remount it. If it closes before then, the
	// startup screen takes over.
	const shellReady = !isStartupLoading;
	const savedSidebarShown = isStartupLoading && !firstRunLaunch && sidebarLists.saved;
	const shellShown = shellReady || savedSidebarShown;
	if (!shellShown && !firstRunLaunch) {
		return (
			<>
				<div className="flex h-full min-h-0 flex-col"><PageTopbar /><DaemonStartupLoader /></div>
				{quitConfirmDialog}
			</>
		);
	}

	return (
		<ShellProvider
			value={shellContextValue}
		>
			<ShownWorkspacesProvider value={sidebarLists.workspaces}>
			<SessionLinkFallbackContext.Provider value={sessionLinkFallback}>
			<AppBrowserLinkContext.Provider value={canOpenBrowserLink ? openBrowserLink : undefined}>
			<SessionTopbarProvider>
			<SidebarToastProvider>
				{shellReady ? (<>
				<NotificationRuntime />
				{firstRunOnboardingOpen || skipIntroScreens ? null : <HarnessUpdateNotice enabled={daemonIsReady && harnessUpdateChecksDue} />}
				<TrayRuntime workspaces={workspaces} remoteWorkspaces={remoteWorkspaces} remoteHosts={remoteHosts} />
				<BrowserTurnRuntime />
				<CloudBotMentionRuntime />
				<SharedWithYouNotifier />
				{/* Logged-in Cloud harnesses' model lists, ready before any picker or the Models tab asks. */}
				<CloudModelCatalogWarmer />
				{isDragActive ? (
					<div
						aria-hidden="true"
						className="dialog-overlay pointer-events-none flex items-center justify-center"
						data-testid="folder-drop-overlay"
					>
						<div className="relative isolate flex w-[min(420px,calc(100vw-48px))] flex-col items-center gap-3 rounded-welcome-panel border border-dashed border-(--color-border-overlay) bg-[var(--color-bg-import-modal)] p-8 text-center shadow-[var(--shadow-import-modal)]">
							<span className="grid size-11 place-items-center rounded-xl bg-[var(--color-bg-import-chip)] text-[var(--color-text-import-muted)]">
								<FolderPlus className="size-icon-lg" aria-hidden="true" />
							</span>
							<p className="text-subtitle font-semibold text-[var(--color-text-import-title)]">
								{t("createProject.dropToAdd")}
							</p>
						</div>
					</div>
				) : null}
				<NewTaskNavigator />
				<LinkNoAccessDialog
					noAccess={linkNoAccess}
					onOpenChange={(next) => {
						if (!next) setLinkNoAccess(null);
					}}
					onSignIn={() => {
						signInLink.current = linkNoAccess?.rawUrl ?? null;
						signInStartedAt.current = undefined;
						setLinkNoAccess(null);
						if (!signInLink.current || !cloudBaseUrl) {
							void aoBridge.cloud.signIn();
							return;
						}
						void aoBridge.cloud.localAuthAvailable(cloudBaseUrl).then(async (local) => {
							if (local) useLocalSignInDialogStore.getState().openDialog(() => { signInLink.current = null; });
							else await aoBridge.cloud.signIn();
						}).catch(() => {
							signInLink.current = null;
							useUiStore.getState().showGlobalToast(t("deepLink.sessionHostUnavailable"));
						});
					}}
					onGranted={(url, orgId) => {
						const { projectId, sessionId } = linkNoAccess ?? {};
						if (orgId && projectId && sessionId && orgId !== cloudOrg?.id) {
							retainLinkedCloudSession(cloudBaseUrl, cloudUserId, { orgId, projectId, sessionId });
						}
						setLinkNoAccess(null);
						deliverSessionDeepLink(url, "external", "cloud", true);
					}}
				/>
				</>) : null}
				<FirstRunOnboarding shellReady={shellReady} />
				{shellReady ? (<>
				<ArchiveOnMergeNotice />
				<OrchestratorV2IntroHost />
				{skipIntroScreens ? null : <FirstTaskFunnel />}
				<ArchiveModalHost />
				<CloudAccessPrompt />
				{onboardingCoversShell ? null : <RestartToUpdateDialog />}
				<SessionImportDialog />
				<NewOrchestratorDialog />
				<CloudSuggestionsHost />
				<LeaveShareDialog />
				<UnfinishedMoves />
				</>) : null}
				{shellShown ? (<>
				<GlobalToast />
				{quitConfirmDialog}
				<KeyboardShortcutsDialog
					orchestratorV2={sidebarV2}
					open={isKeyboardShortcutsOpen}
					onOpenChange={setIsKeyboardShortcutsOpen}
					onCustomize={customizeKeyboardShortcuts}
				/>
				<TerminalCacheProvider
					daemonReady={daemonStatus.state === "ready"}
					theme={resolvedTheme}
				>

			{/* Shell chrome: Win/Linux hang the sidebar under a topbar. macOS uses a
          titlebar strip above the off-canvas sidebar. Session and board actions
          render inside the center panel when the shell topbar is hidden. */}
			<div
				className={cn(
					// `app-shell-root` is the platform-independent hook the native-composition
					// cascade needs to clear this opaque `bg-sidebar` while the live browser
					// page shows through. Windows/Linux were already covered by their
					// platform classes; macOS adds none, so without this the shell painted
					// over the live page whenever an overlay raised it.
					"app-shell-root flex h-screen min-h-0 flex-col bg-sidebar text-foreground",
					isWindows && "platform-windows",
					isLinux && "platform-linux",
					isFullScreen && "native-fullscreen",
				)}
				inert={onboardingCoversShell}
			>
				{/* App menu, sidebar toggle and history. Windows merges it with the native
            caption buttons; Linux shows it under the system title bar. Null on macOS. */}
				<WindowTitlebar onBack={settingsPage?.close} />
				{/* Controlled by the ui-store inside ShellSidebarFrame so toggling the
			    sidebar does not re-render AppShell, Outlet, or dialogs. */}
				<ShellSidebarFrame
					isStartupLoading={!shellShown}
					isFullScreen={isFullScreen}
					trafficLightBand={trafficLightBand}
					trafficLightDragActive={trafficLightDragActive}
					sidebarDragStripRef={sidebarDragStripRef}
					onOpenChange={handleSidebarOpenChange}
					sidebar={
						<LeftSidebar
							inlineSidebarToggle={inlineSidebarToggle}
							underTopbar={isMac || isWindows || isLinux}
							topbarOffset={isWindows || isLinux ? "titlebar" : trafficLightBand ? "trafficLights" : "toolbar"}
							onCloneProject={cloneProject}
							onCreateProject={createProject}
							onInitializeProject={initializeProjectRepository}
							onRemoveProject={removeProject}
							resizeAuxiliaryTargetRef={sidebarDragStripRef}
							workspaceError={shellReady && workspaceQuery.isError ? errorMessage(workspaceQuery.error) : undefined}
							loading={sidebarLists.loading}
							workspaces={sidebarLists.workspaces}
							remoteHosts={sidebarLists.remoteHosts}
							onCreateRemoteProject={createRemoteProject}
							onInitializeRemoteProject={initializeRemoteProject}
							onOpenRemoteProject={openRemoteProjectFromSidebar}
							onOpenRemoteOrchestrator={openRemoteOrchestratorFromSidebar}
							onConfigureRemoteProject={configureRemoteProjectFromSidebar}
							onRemoveRemoteProject={removeRemoteProjectFromSidebar}
							onRetryRemoteHosts={retryRemoteHosts}
							remoteWorkspaces={sidebarLists.remoteWorkspaces}
							remoteFailedHostIds={remoteFailedHostIds}
						/>
					}
					center={
						<div className="relative min-h-0 flex-1 overflow-x-hidden" ref={centerPaneRef}>
							{/* Board/session routes render inside the same inset box the welcome board and settings paint for themselves, so every screen sits within the app's outer boundary. */}
							{shellReady ? <ShellCenter
								isSessionRoute={Boolean(routeParams.sessionId) || isNewChatRoute}
								isNewChatRoute={isNewChatRoute}
								selfFramedCenterPanel={selfFramedCenterPanel}
								startingOrchestrator={openingOrchestrator}
								startingCloudOrchestrator={!routeParams.hostId && startingWorkspace?.kind === CLOUD_PROJECT_KIND}
								startingSteps={startingSteps}
								startingCoderWorkspaceUrl={startingOrchestratorSession?.cloud?.coderWorkspaceUrl}
								startingHarness={startingWorkspace?.orchestratorAgent ?? startingOrchestratorSession?.provider}
							/> : <DaemonStartupLoader besideSidebar />}
							<SwipeNavigation containerRef={centerPaneRef} navigation={settingsPage?.navigation ?? {
								canGoBack: !isHomeRoute && router.history.canGoBack(),
								canGoForward,
								back: () => router.history.back(),
								forward: () => router.history.forward(),
							}} />
						</div>
					}
					afterContent={
						<>
							<DaemonFailureBanner status={daemonStatus} />
						</>
					}
					titlebarNav={
						<TitlebarNav
							inlineSidebarToggle={inlineSidebarToggle}
							sidebarV2={sidebarV2}
							onBack={settingsPage?.close}
							historyLocked={isHomeRoute}
							isFullScreen={isFullScreen}
							zoomFactor={windowZoomFactor}
						/>
					}
				/>
				<OrchestratorReplacementDialog
					pending={Boolean(replacementErrorProjectId && restartingProjectIds.has(replacementErrorProjectId))}
					pendingCount={replacementErrorCount}
					error={replacementErrorProjectId ? orchestratorReplacementErrors[replacementErrorProjectId] : undefined}
					onOpenChange={(open) => {
						if (!open && replacementErrorProjectId) setOrchestratorReplacementError(replacementErrorProjectId, null);
					}}
					onRetry={(projectId) => void restartOrchestrator(projectId)}
					onRetryAsTui={(projectId) => void restartOrchestrator(projectId, "tui")}
					onRetryWithoutApprovals={(projectId) =>
						void restartOrchestrator(projectId, undefined, "bypass-permissions")
					}
					projectId={replacementErrorProjectId}
					workspaces={workspaces}
				/>
					{shellReady ? <ShownRemoteWorkspacesProvider value={sidebarLists.remoteWorkspaces}><CommandPalette /></ShownRemoteWorkspacesProvider> : null}
				</div>
				</TerminalCacheProvider>
				</>) : quitConfirmDialog}
			</SidebarToastProvider>
			</SessionTopbarProvider>
			</AppBrowserLinkContext.Provider>
			</SessionLinkFallbackContext.Provider>
			</ShownWorkspacesProvider>
		</ShellProvider>
	);
}

// The shell takes no props. Without the memo, every render of its parent (which
// reads the Cloud project and session lists to place the route) re-rendered the
// whole app beneath it.
const MemoShellLayout = memo(ShellLayout);

/** Retries the last step of moves that failed after their session started elsewhere. */
function UnfinishedMoves() {
	useFinishUnfinishedMoves();
	return null;
}

const SIDEBAR_PROVIDER_STYLE = {
	"--sidebar-width": "var(--size-sidebar-default)",
	"--sidebar-width-icon": "var(--size-sidebar-icon)",
} as CSSProperties;

/** Isolates sidebar open/collapsed subscriptions from the 1,900-line ShellLayout
 *  so pressing ⌘B does not re-render ShellLayout, ShellCenter, or dialogs. */
function ShellSidebarFrame({
	isStartupLoading,
	isFullScreen,
	trafficLightBand,
	trafficLightDragActive,
	sidebarDragStripRef,
	onOpenChange,
	sidebar,
	center,
	afterContent,
	titlebarNav,
}: {
	isStartupLoading: boolean;
	isFullScreen: boolean;
	trafficLightBand: boolean;
	trafficLightDragActive: boolean;
	sidebarDragStripRef: React.RefObject<HTMLDivElement | null>;
	onOpenChange: (open: boolean) => void;
	sidebar: React.ReactNode;
	center: React.ReactNode;
	afterContent: React.ReactNode;
	titlebarNav: React.ReactNode;
}) {
	const isSidebarOpen = useUiStore(sidebarIsVisible);
	const sidebarHasLayout = useUiStore(sidebarOccupiesLayout);
	useLayoutEffect(() => {
		const strip = sidebarDragStripRef.current;
		if (!strip || !sidebarHasLayout || isStartupLoading) return;
		const sidebar = document.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
		const width = sidebar?.style.getPropertyValue("--ao-sidebar-w");
		if (width) strip.style.setProperty("--ao-sidebar-w", width);
	}, [sidebarDragStripRef, sidebarHasLayout, isStartupLoading, trafficLightBand]);

	return (
		<SidebarProvider
			className="min-h-0 flex-1 flex-col overflow-x-hidden"
			keyboardShortcut={false}
			onOpenChange={onOpenChange}
			open={!isStartupLoading && isSidebarOpen}
			style={SIDEBAR_PROVIDER_STYLE}
		>
			<div
				className="flex min-h-0 w-full flex-1 overflow-x-hidden"
				data-testid="shell-content-row"
			>
				{sidebar}
				<main className={cn("flex min-w-0 flex-1 flex-col overflow-x-hidden", !sidebarHasLayout && "sidebar-hidden")}>
					{center}
				</main>
			</div>
			{afterContent}
			{trafficLightBand && isMac ? (
				<div
					aria-hidden="true"
					data-slot="titlebar-drag-region"
					className={cn(
						"fixed top-0 left-0 z-chrome",
						sidebarHasLayout ? "w-(--ao-sidebar-w,var(--size-sidebar-default))" : "w-titlebar-content-offset",
						isFullScreen ? "pointer-events-none h-0" : sidebarHasLayout ? "h-traffic-light-clearance" : "h-mac-panel-header-bottom",
					)}
					ref={sidebarDragStripRef}
					style={trafficLightDragActive ? ({ WebkitAppRegion: "drag" } as CSSProperties) : undefined}
				>
					<div
						className="pointer-events-none absolute inset-y-0 left-0 w-full bg-sidebar"
						style={{
							transform: sidebarHasLayout ? "translate3d(0%, 0, 0)" : "translate3d(-100%, 0, 0)",
						}}
					/>
				</div>
			) : null}
			{titlebarNav}
		</SidebarProvider>
	);
}
