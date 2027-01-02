import type { SideChatTabs } from "../lib/side-chats";
import { useWorkerLabels } from "./WorkerLabelContext";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import type { UiSurface } from "../lib/ui-surfaces";
import { apiErrorException } from "../lib/api-error-exception";
import { BrowserIcon, SubagentIcon } from "./icons";
import { GitHubIcon } from "./GitHubIcon";
import { artifactFileIcon, artifactTypeLabel } from "./artifact-file-icon";
import { ArtifactShareMark } from "./ArtifactShareMark";
import { useReconciledShareLinks, type ShareAccessByUrl } from "./ShareArtifactPopover";
import { Chat, CheckWaves, Folder, Frame, List, Monitor, MousePointerClick, Package, Smartphone, SquareTerminal } from "@/components/app-icons";
import { CloudDesktopPanel } from "./CloudDesktopPanel";
import { useCloudDesktopStats } from "./CloudDesktopRevealWatcher";
import { SessionCanvasView } from "./SessionCanvasView";
import { type CanvasFrame, useSessionCanvas } from "../hooks/useSessionCanvas";
import { useCanvasDrawing } from "../hooks/usePendingCanvasDraws";
import { ComputerUsePanel } from "./ComputerUsePanel";
import { localComputerUseSessionId, pollsComputerUseTimeline, useComputerUseTimeline } from "../hooks/useComputerUseTimeline";
import { useComputerUseRunsElsewhere } from "../hooks/useComputerUseRunsElsewhere";
import { useSettings } from "../hooks/useSettings";
import { useOrchestratorV2Cached } from "../hooks/useOrchestratorMode";
import { DevicePanel, useSessionDeviceOn } from "./DevicePanel";
import { AppLink } from "./AppLink";
import { buildReviewBlocks, type ReviewComment, type ReviewPRBlock } from "../lib/review-comments";
import { reviewCommentsWorkerMessage, reviewCommentWorkerMessage } from "../../../../packages/shared/review/review-messages";
import { ReviewCommentsSection, type ReviewCommentActions } from "./review/ReviewComments";
import { ArtifactTileThumbnail } from "./ArtifactSnapshotThumbnail";
import { artifactTitle, type ArtifactRow } from "../lib/artifacts";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useTranslation } from "react-i18next";
import { useNavigate } from "@tanstack/react-router";
import { createPortal } from "react-dom";
import { Activity, memo, useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import {
	InspectorActivityTimelineView,
	InspectorPullRequestCardView,
	InspectorSection as Section,
	SessionInspectorShellView,
	SessionInspectorSummaryView,
	inspectorEmptyClass,
	type InspectorLauncherItem,
	type InspectorTab,
	type InspectorTabDragStart,
	type InspectorPullRequest,
	type InspectorTimelineEvent,
	inspectorViewKind,
	type InspectorPanel,
	type InspectorView,
} from "@aoagents/product-ui";
import {
	Archive,
	ArrowUpRight,
	CircleStop,
	GitPullRequest,
	GitMerge,
	Info,
	Loader2,
	MoreVertical,
	VolumeOff,
	VolumeOn,
} from "@/components/app-icons";
import { InfoRow, InfoRowLabelButton, InfoRowLink } from "./InspectorInfoRow";
import { InspectorPolicyRow } from "./InspectorPolicyRow";
import type { components } from "../../api/schema";
import { usePRDetailsLoad } from "../hooks/usePRDetailsLoad";
import { usePRNoChecksClock } from "../hooks/usePRNoChecksClock";
import { interfaceTransitionIsActive, useSessionInterfaceTransitionStatus } from "../hooks/useSessionInterfaceTransition";
import { reviewerConversationQueryKey } from "../hooks/useReviewerConversation";
import { apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST, sessionHostId, sessionUiKey } from "../lib/hosts";
import { useBackgroundTasks, useReleaseTaskOutputs } from "../hooks/useBackgroundTasks";
import { BackgroundTasksPanel } from "./BackgroundTaskPanel";
import { supportsBackgroundTasks } from "./BackgroundTasks";
import { projectNavigateTarget, sessionNavigateTarget } from "../lib/navigate-to-session";
import { inheritedReviewerConfig, projectConfigQueryOptions, resolveDefaultReviewerHarness, type ReviewerModelConfig } from "../lib/reviewer-defaults";
import { defaultReviewerHarness } from "../lib/reviewer-harnesses";
import { cloudSessionsQueryKey, noteSessionStopRequested, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { captureRendererEvent } from "../lib/telemetry";
import { formatTimeCompact } from "../lib/format-time";
import { AgentAvatar } from "./AgentAvatar";
import { SessionArtifactsView, type ArtifactOpenRequest } from "./SessionArtifactsView";
import { SessionPullRequestsList } from "./PullRequestsView";
import { OrchestratorChildrenSection } from "./OrchestratorChildrenSection";
import { SessionForksSection } from "./SessionForksSection";
import { ProductExternalLink } from "./ProductExternalLink";
import { activatePRTab, closePRTab, deactivatePRTab, openPR, prSidebarUrl, prSidebarView, usePRTabs, type PRTabSection } from "../lib/pr-tabs";
import { PRTabPane } from "./PRTabPane";
import { CopyButton } from "./chat/CopyButton";
import type { SubagentEntry, SubagentState } from "./chat/subagent-team";
import { ScriptRunPanel } from "./ScriptRunPanel";
import { useCloudScriptRuns } from "../hooks/useCloudScriptRuns";
import { latestScriptRun } from "../lib/cloud-script-runs";
import { ResumeAgentControl } from "./ResumeAgentControl";
import { SessionBranchSummary, useOtherPRConflictStep, type BranchWork } from "./SessionBranchSummary";
import { SessionAccountSummary } from "./SessionAccountSummary";
import { CloudPRGitStepButton, PRActionButton, PRMaintainerMergeNotice, PRMergeOutsideAO } from "./PRActions";
import { PRPills, prFocusKey, prStateIcon, sortSessionPRs } from "./PRPills";
import { listedChecks, PRChecksGroups, PRConflictFiles, PRLabels } from "./PRCardDetails";
import {
	cloudPRSummaryToSessionPRSummary,
	sessionScmSummaryQueryKey,
	sessionScmSummaryQueryOptions,
	useSessionScmSummary,
	type SessionPRReference,
	type SessionPRSummary,
} from "../hooks/useSessionScmSummary";
import { sessionWorkspaceFilesQueryKey, sessionWorkspaceFilesQueryOptions, sessionWorkspaceHistoryQueryOptions, useSessionWorkspaceFilesChangedCount, type FilesSource, type WorkspaceFilesResponse } from "../hooks/useSessionWorkspaceFiles";
import { useCloudCp } from "../hooks/useCloudCp";
import { useSharedSelections } from "../hooks/useSharedSelections";
import { SharedSelectionsContext } from "./SharedArtifactSelection";
import { useCachedQueryData } from "../hooks/useCloudScriptRuns";
import { cloudPRDetailsQueryKey, mergeCloudPRDetails, useCloudPRAccess, useCloudPRDetails } from "../hooks/useCloudPRDetails";
import { useSessionFilesReady } from "../hooks/useCloudWorkspaceReady";
import { sessionWorkerMessageMaxBytes, useSendToSessionWorker } from "../hooks/useSendToSessionWorker";
import { pendingMergeRequestFor, useMergeRequestActions, useProjectMergeRequests } from "../hooks/useProjectMergeRequests";
import { useSessionBrowserLink } from "../hooks/useSessionBrowserLink";
import { clearTerminateSessionState, useTerminateSession } from "../hooks/useTerminateSession";
import { prAwaitingChecks, prBrowserUrl, prCanMerge, prCardPresentation, prCommitCount, prHasNoChecks, prMergeRoute, prNounKeys, prRepositoryFromUrl, prRepositoryLabels, prsSpanRepositories, sessionBranchPR, sessionPRDisplaySummaries, sessionPRLookup, prRepositoryShortName, samePRUrl, prQuickStatus } from "../lib/pr-display";
import type { SessionArtifact, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import {
	openPRs,
	resolveNextNavigationAfterSessionKill,
	sessionDeliverables,
	sortedPRs,
	STANDALONE_WORKSPACE_ID,
} from "../types/workspace";
import { getAgentActivityView, getSessionStatusDotView, getSessionTimelinePillView } from "../lib/session-presentation";
import { BrowserPanelView, BrowserTabIcon, type BrowserAnnotationQueueModel } from "./BrowserPanel";
import { browserTabLabel } from "../lib/browser-tab-label";
import { terminalTabActionClassName } from "./TerminalTabFrame";
import type { BrowserViewModel, ClosedBrowserTab } from "../hooks/useBrowserView";
import { useTabScrollEdges } from "../hooks/useTabScrollEdges";
import { FilesActionsHostContext, FilesTopbarHostContext } from "./files-topbar-host";
import { inspectorIsOpen, isBrowserInspectorView, mergeVisibleInspectorTabOrder, normalizeInspectorOpenTabs, useUiStore } from "../stores/ui-store";
import { aoBridge } from "../lib/bridge";
import { isSettingsPageOpen, onDedicatedShortcut, useSessionShortcut } from "../hooks/useAppShortcut";
import { leaveInspectorShortcutScope, tabShortcutsTargetInspector, useTabShortcutsTargetInspector } from "../lib/inspector-shortcut-scope";
import { isMacPlatform } from "../lib/platform";
import { beginPaneTabDrag } from "../lib/pane-drag";
import { sidebarDragKey } from "../lib/tab-dock";
import { isDockableView, panelTabId, panelTabView, registerSidebarTabCloser, useDockPanelHosts } from "../lib/dock-panels";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { sessionTabId, sessionTabView, shownSidebarTab, sidebarTabState, type SidebarTabState } from "../lib/session-panel";
import { useSessionTabSessions } from "../hooks/useSessionTabSessions";
import { useLatestCallback } from "../hooks/useStable";
import { SessionTabChat } from "./SessionTabChat";
import { InspectorPanelVisibleContext } from "./InspectorPanelVisibleContext";
import { prefetchSessionsMenu, SessionsSubmenu } from "./SessionsSubmenu";
import { ChangedFilesSubmenu, ClosedBrowserTabsSubmenu, PullRequestsSubmenu } from "./InspectorLauncherSubmenus";
import { effectiveShortcutBindings, shortcutBindingLabel } from "../../shared/shortcuts";
import { useKeybindingsStore } from "../stores/keybindings-store";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { cn } from "../lib/utils";
import { ConfirmDialog } from "./ConfirmDialog";
import { SessionArchiveDialog, type SessionArchiveChoice } from "./SessionArchiveDialog";
import { ReviewerPicker } from "./ReviewerPicker";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { formatEffortLabel } from "./settings/EffortPicker";
import { Textarea } from "./ui/textarea";
import { agentModelDisplayLabel } from "../lib/agent-model-choices";
import { agentLabel } from "../lib/agent-options";
import type { AgentInfo } from "../lib/agent-select-options";
import { useAgentReadinessQuery, useEnsureAgentReadiness } from "../hooks/useAgentReadinessQuery";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { HoverCard, HoverCardContent, HoverCardTrigger, useHoverCardDismiss } from "./ui/hover-card";
import { SessionPreviewCardAdapter } from "./SessionsBoardAdapters";
import { appI18n } from "../i18n";
import type { MessageKey } from "../i18n";
import { usesPreviewWorkspaceData as usePreviewData } from "../lib/preview-mode";
import { skipIntroScreens } from "../lib/skip-intro-screens";
import {
	openReviewStatesFor,
	reviewIsRunning,
	reviewPhase,
	reviewPhaseRun,
	reviewRunDisabled,
	sessionReviewsQueryOptions,
	sessionReviewsQueryKey,
	type PRReviewState,
	type ReviewRunFacts,
} from "../lib/session-reviews";
import { cloudWorkerStartingDelay, isCloudWorkerNotReady } from "../lib/cloud-worker-starting";
import type { CloudCpAOReviewRun, CloudCpProjectRepo, CloudCpSession, CloudCpSessionReviewState, CloudCpPullRequestSummary } from "../lib/cloud-cp";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { pullRequestDragProps } from "../lib/reference-drag";

const INSPECTOR_SURFACES: Record<InspectorPanel, UiSurface> = {
	summary: "inspector_summary",
	reviews: "inspector_reviews",
	browser: "inspector_browser",
	desktop: "inspector_desktop",
	device: "inspector_device",
	sideChat: "inspector_side_chat",
	subagents: "inspector_subagents",
	files: "inspector_files",
	artifacts: "inspector_artifacts",
	canvas: "inspector_canvas",
	task: "inspector_background_tasks",
	computerUse: "inspector_computer_use",
	pr: "pr_tab",
	pullRequests: "inspector_pull_requests",
	session: "inspector_session",
};

type ProjectConfig = components["schemas"]["ProjectConfig"];
type OpenReviewerTerminal = (target: { handleId: string; harness: string }) => void;
type ReviewerSurface = components["schemas"]["DomainReviewerSurface"];

export type { InspectorView } from "@aoagents/product-ui";

type ListedPanel = Exclude<InspectorPanel, "session">;
// Computer use is listed only once the session has made a call (availableViewDefs).
const LAUNCHER_ORDER: readonly ListedPanel[] = ["summary", "browser", "desktop", "files", "reviews", "pullRequests", "device", "computerUse", "artifacts", "canvas", "sideChat", "subagents", "task"];

const VIEW_DEFS: {
	id: ListedPanel;
	labelKey: "inspector.summary" | "inspector.reviewTab" | "inspector.browser" | "inspector.desktop" | "inspector.device" | "inspector.computerUse" | "inspector.sideChat" | "inspector.subagents" | "inspector.files" | "artifacts.title" | "inspector.canvas" | "backgroundTasks.title" | "inspector.pullRequest" | "pullRequests.title";
	icon: ReactNode;
}[] = [
	{ id: "summary", labelKey: "inspector.summary", icon: <List /> },
	{ id: "files", labelKey: "inspector.files", icon: <Folder data-testid="files-viewer-icon" /> },
	{ id: "reviews", labelKey: "inspector.reviewTab", icon: <CheckWaves /> },
	{ id: "browser", labelKey: "inspector.browser", icon: <BrowserIcon aria-hidden="true" /> },
	{ id: "desktop", labelKey: "inspector.desktop", icon: <Monitor aria-hidden="true" /> },
	{ id: "device", labelKey: "inspector.device", icon: <Smartphone aria-hidden="true" /> },
	{ id: "computerUse", labelKey: "inspector.computerUse", icon: <MousePointerClick aria-hidden="true" /> },
	{ id: "sideChat", labelKey: "inspector.sideChat", icon: <Chat /> },
	{ id: "subagents", labelKey: "inspector.subagents", icon: <SubagentIcon aria-hidden="true" /> },
	{ id: "artifacts", labelKey: "artifacts.title", icon: <Package /> },
	{ id: "canvas", labelKey: "inspector.canvas", icon: <Frame aria-hidden="true" /> },
	{ id: "task", labelKey: "backgroundTasks.title", icon: <SquareTerminal /> },
	{ id: "pr", labelKey: "inspector.pullRequest", icon: <GitPullRequest /> },
	{ id: "pullRequests", labelKey: "pullRequests.title", icon: <GitPullRequest /> },
];

/** A panel's icon and the key of its name, for a tab that shows it outside the sidebar. */
export function inspectorPanelDef(id: string): { icon: ReactNode; labelKey: (typeof VIEW_DEFS)[number]["labelKey"] } | undefined {
	return VIEW_DEFS.find((entry) => entry.id === id);
}

const prStateLabelKeys: Record<SessionPRSummary["state"], MessageKey> = {
	open: "pr.state.open",
	draft: "pr.state.draft",
	merged: "pr.state.merged",
	closed: "pr.state.closed",
};

export { InspectorPanelVisibleContext };

/**
 * Tabbed inspector rail beside the terminal (Summary · Files · Reviews · Browser · Computer use · Side chat · Artifacts).
 */
export const SessionInspector = memo(function SessionInspector({
	orchestrator = false,
	session,
	hostId: hostIdProp,
	onOpenReviewerTerminal,
	browserPoppedOut = false,
	filesMaximized = false,
	browserAnnotationQueue,
	isInspectorVisible: isInspectorVisibleProp,
	onToggleBrowserPopOut,
	artifactRequest,
	onArtifactRequestConsumed,
	onOpenArtifact,
	onOpenFiles,
	onOpenReviewFile,
	onOpenReviewerChat,
	onViewPRThreadInDiff,
	onWorkerMessageSent,
	filesView,
	browserView,
	sideChatTabs,
	sideChatView,
	subagentsView,
	view: viewProp,
	onViewChange,
	standaloneAgent = false,
	summaryTab,
	prSessions,
	sessionTabs,
	subagentTabs,
	cloudDesktopOffered = false,
}: {
	/** The control plane offers Cloud Desktop (offering.features cloud-desktop): the Desktop tab shows, and polls, only then. Null until the offering is read. */
	cloudDesktopOffered?: boolean | null;
	/** An orchestrator's rail has Summary, Browser, and contextual Artifacts. */
	orchestrator?: boolean;
	/** A bot's page makes Summary the bot's: its name and face in the strip and the + menu, its details (`lead`) above the tab's own sections. */
	summaryTab?: { label: string; icon: ReactNode; lead: ReactNode };
	/** A bot's page: its sessions, whose PRs can open in this rail's PR tabs too. */
	prSessions?: readonly WorkspaceSession[];
	/** A bot's rail: the sessions whose chats open as tabs here (`session:<id>`), how one is drawn, and how it opens on its own page. */
	sessionTabs?: { sessions: readonly WorkspaceSession[]; pending: boolean; render: (session: WorkspaceSession) => ReactNode; onOpenPage: (session: WorkspaceSession) => void };
	/** An orchestrator's rail: the subagents that open as tabs here (`subagent:<id>`), and the box the chat draws the open one in. */
	subagentTabs?: { items: readonly SubagentEntry[]; pending: boolean; view: ReactNode };
	session?: WorkspaceSession;
	/** The session is a Cloud standalone agent's, alone in its own project. */
	standaloneAgent?: boolean;
	hostId?: string;
	onOpenReviewerTerminal?: OpenReviewerTerminal;
	browserPoppedOut?: boolean;
	/** The maximized Files view covers the panels docked beside the chat. */
	filesMaximized?: boolean;
	browserAnnotationQueue?: BrowserAnnotationQueueModel;
	/** Overrides InspectorPanelVisibleContext. */
	isInspectorVisible?: boolean;
	onToggleBrowserPopOut?: (next: boolean) => void;
	/** The artifact the Artifacts view should show, e.g. one clicked in the Summary. */
	artifactRequest?: ArtifactOpenRequest | null;
	onArtifactRequestConsumed?: (key: number) => void;
	onOpenArtifact?: (target: { feedback?: boolean; path: string }) => void;
	onOpenFiles?: () => void;
	onOpenReviewFile?: (target: { line?: number; path: string }) => void;
	onOpenReviewerChat?: (reviewId: string) => void;
	/** Opens a PR review thread's file at its line, for the PR tab's "View in diff". */
	onViewPRThreadInDiff?: (target: { line?: number; path: string; threadId?: string; source?: FilesSource }) => void;
	onWorkerMessageSent?: () => void;
	filesView?: ReactNode;
	browserView?: BrowserViewModel;
	sideChatTabs?: SideChatTabs;
	sideChatView?: ReactNode;
	/** The chat's Subagents panel; the tab shows only while the chat has subagents to list. */
	subagentsView?: ReactNode;
	/** Controlled active tab. Omit to let the inspector own its own selection. */
	view?: InspectorView;
	onViewChange?: (view: InspectorView) => void;
}) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels();
	const panelVisible = useContext(InspectorPanelVisibleContext);
	const isInspectorVisible = isInspectorVisibleProp ?? panelVisible;
	const orchestratorV2 = useOrchestratorV2Cached();
	const hostId = hostIdProp ?? session?.hostId;
	const uiSessionId = session ? sessionUiKey(session.id, hostId) : undefined;
	const [internalView, setInternalView] = useState<InspectorView>("summary");
	const [internalOpenTabs, setInternalOpenTabs] = useState<InspectorView[]>(["summary"]);
	// The `+` button's menu of panels.
	const [tabMenuOpen, setTabMenuOpen] = useState(false);
	// A launcher row whose submenu is open stays one until the menu closes, whatever its list does meanwhile.
	const [openLauncherSubmenu, setOpenLauncherSubmenu] = useState<string>();
	useEffect(() => {
		if (!tabMenuOpen) setOpenLauncherSubmenu(undefined);
	}, [tabMenuOpen]);
	const [browserTopbarHost, setBrowserTopbarHost] = useState<HTMLDivElement | null>(null);
	const [filesTopbarHost, setFilesTopbarHost] = useState<HTMLDivElement | null>(null);
	const [filesActionsHost, setFilesActionsHost] = useState<HTMLDivElement | null>(null);
	const requestedView = viewProp ?? internalView;
	const storedOpenTabs = useUiStore((state) => (uiSessionId ? state.inspectorSessions[uiSessionId]?.openTabs : undefined));
	const storedFallback = useUiStore((state) => {
		const stored = uiSessionId ? state.inspectorSessions[uiSessionId] : undefined;
		return stored && (stored.fallbackView ?? null);
	});
	const setInspectorFallbackView = useUiStore((state) => state.setInspectorFallbackView);
	const openInspectorTab = useUiStore((state) => state.openInspectorTab);
	const closeInspectorTab = useUiStore((state) => state.closeInspectorTab);
	const reorderInspectorTabs = useUiStore((state) => state.reorderInspectorTabs);
	// Badge the Browser tab when a preview target arrived without us opening it.
	const browserUnseen = useUiStore((state) =>
		uiSessionId ? Boolean(state.inspectorSessions[uiSessionId]?.browserUnseen) : false,
	);
	// Badge the Artifacts tab when an artifact was registered while Browser or Files was in use.
	const artifactsUnseen = useUiStore((state) =>
		uiSessionId ? Boolean(state.inspectorSessions[uiSessionId]?.artifactsUnseen) : false,
	);
	// The design canvas is served by this computer's daemon, so only local sessions have one.
	const canvasAvailable = session !== undefined && !session.cloud && !hostId;
	const canvasQuery = useSessionCanvas(session?.id, canvasAvailable);
	const canvas = canvasAvailable ? canvasQuery.data : undefined;
	const canvasFrameCount = canvas?.frames.length ?? 0;
	// The agent is drawing a new frame: the tab is there from that moment, not
	// only once the frame lands. Read once the canvas has loaded, so a frame
	// already on it is not taken for one being drawn.
	const canvasDrawing = useCanvasDrawing(session?.id, hostId, canvas?.frames ?? NO_CANVAS_FRAMES, canvas !== undefined);
	const canvasShown = canvasFrameCount > 0 || canvasDrawing;
	const canvasUnseen = useUiStore((state) =>
		session ? Boolean(state.inspectorSessions[sessionUiKey(session.id, hostId)]?.canvasUnseen) : false,
	);
	const computerUseUnseen = useUiStore((state) =>
		session ? Boolean(state.inspectorSessions[sessionUiKey(session.id, hostId)]?.computerUseUnseen) : false,
	);
	// The Background tasks tab: every task this chat ran, and one at a time when opened.
	const uiKey = session ? sessionUiKey(session.id, hostId) : "";
	const taskTabs = useUiStore((state) => (uiKey ? state.inspectorSessions[uiKey]?.taskTabs : undefined));
	useReleaseTaskOutputs(uiKey, taskTabs);
	const activeTaskTabId = useUiStore((state) => (uiKey ? state.inspectorSessions[uiKey]?.activeTaskTab : undefined));
	const activeTaskTab = taskTabs?.find((tab) => tab.task.id === activeTaskTabId);
	const tasksWatchable = Boolean(session && supportsBackgroundTasks(session));
	// Polls every 2 s only while the tab shows; each reading asks the provider.
	const tasksQuery = useBackgroundTasks(session?.id ?? "", tasksWatchable, requestedView === "task" && isInspectorVisible, hostId);
	const tasksReading = tasksQuery.data;
	// A failed refresh keeps the last reading: still shown, but marked stale.
	const tasksStale = tasksQuery.isError && tasksReading !== undefined;
	useEffect(() => {
		if (!uiKey) return;
		// An ended session sends no more readings, and an unavailable one means its
		// agent isn't reporting: a task still shown as live would offer a Stop that
		// can't land. Mark it ended; a reading that lists it again restores it.
		if (!tasksWatchable || tasksReading?.availability === "unavailable") useUiStore.getState().syncTaskTabs(uiKey, []);
		else if (tasksReading) useUiStore.getState().syncTaskTabs(uiKey, tasksReading.tasks);
	}, [tasksReading, tasksWatchable, uiKey]);
	useEffect(() => {
		setTabMenuOpen(false);
	}, [setTabMenuOpen, uiSessionId]);
	useEffect(() => {
		if (!isInspectorVisible) setTabMenuOpen(false);
	}, [isInspectorVisible, setTabMenuOpen]);
	// An explicit reveal closes the `+` menu: a newly requested view, each new
	// artifact link (its key covers the already-selected panel), or a shortcut.
	// Data refreshes leave it open, including the save of a tab's own id below,
	// which marks the view it switches to in namedViewRef.
	const namedViewRef = useRef<InspectorView | null>(null);
	// Each PR asked for (its request key) is an explicit reveal too.
	const prTabState = usePRTabs(uiSessionId ?? "");
	// Panels dragged out to the center pane: they leave this strip, and are
	// drawn from here into the room the center pane offers (lib/dock-panels).
	const dockedViews = prTabState.open.flatMap((id) => panelTabView(id) ?? []);
	const dockedKey = dockedViews.join("\n");
	const dockedSet = new Set(dockedViews);
	const dockHosts = useDockPanelHosts(uiSessionId ?? "");
	const tabSessionIds = [...new Set([...(storedOpenTabs ?? internalOpenTabs), requestedView, ...dockedViews].flatMap((id) => sessionTabId(id) ?? []))]
		.filter((id) => id !== session?.id && !sessionTabs?.sessions.some((candidate) => candidate.id === id));
	const otherTabSessions = useSessionTabSessions(tabSessionIds);
	const navigateToSession = useNavigateToSession();
	const sessionTabOwn = (tabSession: WorkspaceSession) => sessionTabs?.sessions.includes(tabSession) === true;
	const renderSessionTab = (tabSession: WorkspaceSession) => sessionTabOwn(tabSession) ? sessionTabs!.render(tabSession) : <SessionTabChat key={tabSession.id} session={tabSession} />;
	const openSessionTabPage = (tabSession: WorkspaceSession) => {
		if (sessionTabOwn(tabSession)) sessionTabs!.onOpenPage(tabSession);
		else navigateToSession(tabSession.workspaceId, tabSession.id);
	};
	const revealSignalKey = `${artifactRequest?.key ?? ""}:${prTabState.sidebar?.key ?? ""}`;
	const lastRevealRef = useRef({ view: viewProp, signal: revealSignalKey });
	// Uncontrolled, the inspector owns its selection: a PR asked for selects its tab.
	const sidebarRequestKey = prTabState.sidebar?.key;
	const lastSidebarRequestRef = useRef(sidebarRequestKey);
	useEffect(() => {
		if (lastSidebarRequestRef.current === sidebarRequestKey) return;
		lastSidebarRequestRef.current = sidebarRequestKey;
		const url = prTabState.sidebar?.url;
		if (viewProp !== undefined || !url) return;
		const next = prSidebarView(url);
		setInternalOpenTabs((prev) => normalizeInspectorOpenTabs(prev, next));
		setInternalView(next);
	}, [prTabState.sidebar?.url, sidebarRequestKey, viewProp]);
	useEffect(() => {
		const last = lastRevealRef.current;
		if (last.view === viewProp && last.signal === revealSignalKey) return;
		lastRevealRef.current = { view: viewProp, signal: revealSignalKey };
		const namedView = namedViewRef.current;
		namedViewRef.current = null;
		const explicitView = last.view !== viewProp && viewProp !== namedView;
		if (!explicitView && last.signal === revealSignalKey) return;
		setTabMenuOpen(false);
	}, [revealSignalKey, setTabMenuOpen, viewProp]);
	const inspectorQueryClient = useQueryClient();
	// Computer use runs on this machine only, so only a local session has a
	// timeline. The tab appears once the session has made a call.
	const computerUseSessionId = localComputerUseSessionId(session, hostId);
	const { settings: localSettings } = useSettings(undefined, computerUseSessionId !== undefined);
	// Calls also come while computer use runs on another computer, even with it
	// off here or no Cua Driver on this one; the tab then holds the Runs on picker.
	const computerUseRunsElsewhere = useComputerUseRunsElsewhere(computerUseSessionId !== undefined);
	const computerUseTimeline = useComputerUseTimeline(computerUseSessionId, {
		live: pollsComputerUseTimeline(session, localSettings?.computerUse === true || computerUseRunsElsewhere),
		open: requestedView === "computerUse" && isInspectorVisible,
	});
	const computerUseEntries = computerUseTimeline.data ?? [];
	const hasComputerUse = computerUseEntries.length > 0;
	const shared = useSharedSelections(session?.cloud?.orgId, session?.id, Boolean(session?.cloud && session.isTerminated !== true));
	// An imported chat has no AO workspace until it is opened and resumes.
	const filesHostId = sessionHostId(session, hostId);
	const filesReady = useSessionFilesReady(session);
	const filesSessionId = orchestrator && !session?.cloud ? undefined : session?.id;
	const filesChangedCount = useSessionWorkspaceFilesChangedCount(filesSessionId, filesHostId, isInspectorVisible, filesReady);
	const filesMenuSessionId = filesReady && onOpenReviewFile ? filesSessionId : undefined;
	const menuFiles = useCachedQueryData<WorkspaceFilesResponse>(sessionWorkspaceFilesQueryKey(filesMenuSessionId ?? "", filesHostId), filesMenuSessionId !== undefined)?.files;
	const prefetchTabMenu = () => {
		prefetchSessionsMenu(inspectorQueryClient);
		if (filesMenuSessionId) void inspectorQueryClient.ensureQueryData(sessionWorkspaceFilesQueryOptions(filesMenuSessionId, t("files.error.loadWorkspace"), filesHostId)).catch(() => undefined);
	};
	const hasWorkspaceInventory = Boolean(session && inspectorQueryClient.getQueryData<{ files?: unknown[] }>(sessionWorkspaceFilesQueryKey(session.id, filesHostId))?.files?.length);
	// An artifact link can open the Artifacts tab before a session refresh lists
	// the file. The request keeps the tab available until the file is listed or
	// another tab is picked.
	const [settledArtifactRequestKey, setSettledArtifactRequestKey] = useState<number>();
	const artifactRequestPending = artifactRequest != null && artifactRequest.key !== settledArtifactRequestKey;
	useEffect(() => {
		if (artifactRequest && session?.artifactFiles?.some((file) => file.path === artifactRequest.path)) {
			setSettledArtifactRequestKey(artifactRequest.key);
		}
	}, [artifactRequest, session?.artifactFiles]);
	const sideItems = sideChatView && !dockedSet.has("sideChat") ? sideChatTabs?.items : undefined;
	const sideTabs = useMemo(() => {
		const tabs = new Map<InspectorView, SideChatTabs["items"][number]>();
		for (const item of sideItems ?? []) tabs.set(`sideChat:${item.id}`, item);
		return tabs;
	}, [sideItems]);
	const setView = useCallback((target: InspectorView) => {
		const side = sideTabs.get(target);
		side?.select();
		const next = side ? "sideChat" : target;
		// Asked for here, a panel docked in the center pane comes back.
		if (uiSessionId && dockedKey.split("\n").includes(next)) closePRTab(uiSessionId, panelTabId(next));
		const nextBrowserTabId = browserTabIdFromView(next);
		if (nextBrowserTabId && nextBrowserTabId !== PENDING_BROWSER_TAB_ID && browserView && browserView.activeTabId !== nextBrowserTabId) {
			void browserView.selectTab(nextBrowserTabId);
		}
		setTabMenuOpen(false);
		setInternalView(next);
		setInternalOpenTabs((prev) => normalizeInspectorOpenTabs(prev, next));
		if (uiSessionId) openInspectorTab(uiSessionId, next);
		onViewChange?.(next);
		if (next === "files") onOpenFiles?.();
		if (next !== "artifacts" && artifactRequest) setSettledArtifactRequestKey(artifactRequest.key);
	}, [sideTabs, artifactRequest, browserView, dockedKey, onOpenFiles, onViewChange, openInspectorTab, setTabMenuOpen, uiSessionId]);
	const openReviews = useCallback(() => setView("reviews"), [setView]);
	const openFilesView = useCallback(() => setView("files"), [setView]);
	const openArtifactsView = useCallback(() => setView("artifacts"), [setView]);
	// The agent's first frame opens the canvas beside the chat, as a preview opens
	// Browser; later drawing while another tab shows badges Canvas instead.
	const seenCanvasRevision = useRef<{ key: string; revision: number; frames: number } | undefined>(undefined);
	const canvasWatchedSince = useRef<{ key: string; at: number } | undefined>(undefined);
	if (uiKey && canvasWatchedSince.current?.key !== uiKey) canvasWatchedSince.current = { key: uiKey, at: Date.now() };
	// The session whose first frame already opened Canvas as it started drawing.
	const canvasRevealedByDraw = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!uiKey || !canvas) return;
		const revealedByDraw = canvasRevealedByDraw.current === uiKey;
		if (canvas.frames.length > 0) canvasRevealedByDraw.current = undefined;
		const previous = seenCanvasRevision.current?.key === uiKey ? seenCanvasRevision.current : undefined;
		seenCanvasRevision.current = { key: uiKey, revision: canvas.revision, frames: canvas.frames.length };
		const watching = isInspectorVisible && requestedView === "canvas";
		if (!previous) {
			// The first reading after a mount or session switch is history, unless
			// every frame on it was written since then (the agent's first frame
			// landed while the canvas was loading). A frame's revision does not
			// tell: a new frame on a canvas with history starts past 1.
			const since = canvasWatchedSince.current?.at ?? Date.now();
			const allNew = canvas.frames.length > 0
				&& canvas.frames.every((frame) => Date.parse(frame.updatedAt) >= since);
			if (allNew && !watching) {
				useUiStore.getState().setInspectorOpen(uiKey, true);
				setView("canvas");
			}
			return;
		}
		if (canvas.revision <= previous.revision) return;
		if (watching) return;
		// Once its drawing opened Canvas, the first frame landing does not pull
		// back a reader who moved on: it badges the tab like later frames.
		if (previous.frames === 0 && canvas.frames.length > 0 && !revealedByDraw) {
			useUiStore.getState().setInspectorOpen(uiKey, true);
			setView("canvas");
			return;
		}
		useUiStore.getState().setCanvasUnseen(uiKey, true);
	}, [canvas, isInspectorVisible, requestedView, setView, uiKey]);
	// The first frame opens the canvas as soon as the agent starts drawing it,
	// so its skeleton is in view instead of a tab that is not there yet.
	const drawingSeen = useRef<{ key: string; drawing: boolean } | undefined>(undefined);
	useEffect(() => {
		if (!uiKey) return;
		const wasDrawing = drawingSeen.current?.key === uiKey && drawingSeen.current.drawing;
		drawingSeen.current = { key: uiKey, drawing: canvasDrawing };
		if (!canvasDrawing || wasDrawing || canvasFrameCount > 0) return;
		canvasRevealedByDraw.current = uiKey;
		if (isInspectorVisible && requestedView === "canvas") return;
		useUiStore.getState().setInspectorOpen(uiKey, true);
		setView("canvas");
	}, [canvasDrawing, canvasFrameCount, isInspectorVisible, requestedView, setView, uiKey]);
	// A persisted/controlled Reviews selection can outlive the last reviewable PR.
	// Keep the shell on a real, visible tab instead of rendering an empty, unlabelled body.
	const reviewsAvailable = reviewsTabVisible(session);
	// The modular sidebar is where a session's PRs open, local or Cloud: its PR tab shows
	// the one last opened, or the session's first PR (open ones first) when the
	// tab comes from the launcher or that PR is gone.
	// Candidates come from the same list the Summary card shows, so a PR
	// known only from the SCM summary stays selectable once clicked.
	const sidebarPRsEnabled = session !== undefined;
	const keptPROwnersRef = useRef(new Map<string, string>());
	const sidebarScmSummary = useSessionScmSummary(
		sidebarPRsEnabled ? session.id : undefined,
		sidebarPRsEnabled,
		session?.cloud?.orgId,
		session?.cloud ? session.autoInjectCI === true : false,
		hostId,
	);
	const summaries = sidebarScmSummary.data?.prs;
	const { prs: sidebarPRs, findPR } = useMemo(() => sessionPRLookup(session, prSessions, summaries), [session, prSessions, summaries]);
	usePRNoChecksClock(sidebarPRs);
	const sidebarPROwnerFor = (target: InspectorView | undefined) => {
		const url = prSidebarUrl(target);
		if (!url) return;
		const key = `${uiKey}\n${url}`;
		const owner = findPR(url, keptPROwnersRef.current.get(key));
		if (owner && owner.session !== session) keptPROwnersRef.current.set(key, owner.session.id);
		else keptPROwnersRef.current.delete(key);
		return owner;
	};
	const sidebarPRFor = (target: InspectorView | undefined) => sidebarPROwnerFor(target)?.pr;
	const sessionTabFor = (target: InspectorView | undefined) => {
		const id = sessionTabId(target);
		if (id === undefined) return undefined;
		return sessionTabs?.sessions.find((candidate) => candidate.id === id) ?? otherTabSessions.sessions.find((candidate) => candidate.id === id);
	};
	const subagentTabFor = (target: InspectorView | undefined) => {
		const id = subagentTabId(target);
		return id === undefined ? undefined : subagentTabs?.items.find((candidate) => candidate.id === id);
	};
	const storedTabIds = uiSessionId ? (storedOpenTabs ?? internalOpenTabs) : internalOpenTabs;
	// The launcher's Pull request opens the next listed PR without a tab, or the first.
	const launcherPR = sidebarPRs.find((pr) => !storedTabIds.some((id) => samePRUrl(prSidebarUrl(id), pr.url))) ?? sidebarPRs[0];
	const launcherPROpen = sidebarPRs.length > 0 && launcherPR !== undefined && storedTabIds.some((id) => samePRUrl(prSidebarUrl(id), launcherPR.url));
	// A bare "pr" (the launcher's entry) means that PR's tab: the one already
	// open, under whatever spelling of its URL it was opened with, or a new one.
	const launcherPRView = launcherPR
		? (storedTabIds.find((id) => samePRUrl(prSidebarUrl(id), launcherPR.url)) ?? prSidebarView(launcherPR.url))
		: undefined;
	const modularBrowserTabs = browserView !== undefined;
	const browserTabsRef = useRef<BrowserViewModel["tabs"]>(browserView?.tabs ?? NO_BROWSER_TABS);
	browserTabsRef.current = browserView?.tabs ?? NO_BROWSER_TABS;
	const [optimisticBrowserTab, setOptimisticBrowserTab] = useState<{ key: string; prevIds: Set<string> } | null>(null);
	const optimisticForSession = modularBrowserTabs && optimisticBrowserTab !== null && optimisticBrowserTab.key === uiKey
		? optimisticBrowserTab
		: null;
	const createdRealBrowserTab = optimisticForSession
		? browserView?.tabs.find((tab) => !optimisticForSession.prevIds.has(tab.id))
		: undefined;
	const hasOptimisticBrowserTab = optimisticForSession !== null && createdRealBrowserTab === undefined;
	const liveBrowserTabs = (() => {
		if (!modularBrowserTabs) return NO_BROWSER_TABS;
		if (!hasOptimisticBrowserTab) return browserView.tabs;
		return [...browserView.tabs, { id: PENDING_BROWSER_TAB_ID, title: "", url: "", active: true }];
	})();
	const liveBrowserTabById = new Map(liveBrowserTabs.map((tab) => [tab.id, tab]));
	const realActiveBrowserTabId = browserView?.activeTabId && liveBrowserTabById.has(browserView.activeTabId)
		? browserView.activeTabId
		: browserView?.tabs[0]?.id;
	const activeBrowserTabId = hasOptimisticBrowserTab
		? PENDING_BROWSER_TAB_ID
		: (createdRealBrowserTab?.id ?? realActiveBrowserTabId);
	const [browserFocusUrlRequest, setBrowserFocusUrlRequest] = useState(0);
	const pendingNewBrowserTabRef = useRef(false);
	const resolvedRequestedView: InspectorView = (() => {
		if (requestedView === "pr" && launcherPRView) return launcherPRView;
		if (modularBrowserTabs) {
			if (requestedView === "browser") {
				return activeBrowserTabId ? browserTabView(activeBrowserTabId) : "browser";
			}
			const tabId = browserTabIdFromView(requestedView);
			if (tabId === PENDING_BROWSER_TAB_ID && createdRealBrowserTab) {
				return browserTabView(createdRealBrowserTab.id);
			}
			if (tabId !== undefined && !liveBrowserTabById.has(tabId)) {
				return activeBrowserTabId ? browserTabView(activeBrowserTabId) : requestedView;
			}
			return requestedView;
		}
		if (browserTabIdFromView(requestedView) !== undefined) return "browser";
		return requestedView;
	})();
	const { ready: cloudReady, loading: cloudLoading, baseUrl: cloudBaseUrl } = useCloudCp();
	// The cached PR list can predate the PR asked for, so it is read once more before falling back.
	const unlistedPR = sidebarPRsEnabled && prSidebarUrl(resolvedRequestedView) !== undefined && sidebarPRFor(resolvedRequestedView) === undefined
		? `${uiKey}\n${resolvedRequestedView}\n${prTabState.sidebar?.key ?? ""}` : undefined;
	const newPRLookup = () => ({
		id: Symbol(),
		key: unlistedPR,
		askedAt: Date.now(),
		// The cache, unlike the hook's result, does not count the read this render is about to start.
		midRead: unlistedPR !== undefined && session !== undefined
			&& inspectorQueryClient.getQueryState(sessionScmSummaryQueryOptions(session.id, hostId, session.cloud?.orgId, cloudBaseUrl).queryKey)?.fetchStatus === "fetching",
		done: false,
	});
	const [prLookup, setPRLookup] = useState(newPRLookup);
	if (prLookup.key !== unlistedPR) setPRLookup(newPRLookup());
	const { dataUpdatedAt, errorUpdatedAt, isEnabled: prListEnabled, isPending: prListPending, refetch: refetchPRList } = sidebarScmSummary;
	const prListReadable = prListEnabled || (session?.cloud !== undefined && cloudLoading);
	const prListKnown = sidebarScmSummary.data !== undefined && !sidebarScmSummary.isError;
	const awaitingPR = unlistedPR !== undefined && prListReadable && !(prLookup.key === unlistedPR && prLookup.done);
	const prLookupId = prLookup.id;
	const prListBusy = awaitingPR && (prListPending || sidebarScmSummary.isFetching);
	// A list whose read began before the PR was asked for may predate it; a failed read still ends the wait.
	const prListAnswered = errorUpdatedAt > prLookup.askedAt || (!prLookup.midRead && dataUpdatedAt > prLookup.askedAt);
	useEffect(() => {
		if (!awaitingPR || prListBusy || !isInspectorVisible) return;
		const update = (next: Partial<typeof prLookup>) => setPRLookup((lookup) => lookup.id === prLookupId ? { ...lookup, ...next } : lookup);
		if (prListAnswered) {
			update({ done: true });
			return;
		}
		update({ askedAt: Date.now(), midRead: false });
		// No cleanup: a read with nothing cached makes the list pending again, which would drop its own answer.
		void refetchPRList({ cancelRefetch: false }).then(() => update({ done: true }));
	}, [awaitingPR, isInspectorVisible, prListAnswered, prListBusy, prLookupId, refetchPRList]);
	// Simulators and emulators run on this machine: the Device tab serves
	// local worker sessions only until remote and cloud providers exist.
	const deviceAvailable = session !== undefined && !session.cloud && !hostId && !orchestrator;
	// Isolated Linux virtual desktop runs inside Cloud sandboxes only; local and remote sessions stay untouched.
	const cloudDesktopAvailable = Boolean(session?.cloud && cloudReady && cloudBaseUrl && cloudDesktopOffered);
	const cloudDesktopOn = useCloudDesktopStats(
		session?.cloud && cloudDesktopAvailable && cloudBaseUrl ? { baseUrl: cloudBaseUrl, orgId: session.cloud.orgId, sessionId: session.id } : undefined,
		cloudDesktopAvailable && session?.isTerminated !== true,
	).data?.running === true && session?.isTerminated !== true;
	// A device the session holds is running: the Device tab keeps its dot, so
	// it shows from any tab (and on + while the tab is closed).
	const deviceOn = useSessionDeviceOn(session?.id ?? "", deviceAvailable);
	// The orchestrator's rail also offers its chat's Side chat and Subagents panels
	// while the host passes them, and Background tasks once its composer strip has
	// opened one. Its chat accepts /btw, so Side chat must be able to open here.
	// V2 has no Summary: its card holds the session's controls. A bot's page keeps its own.
	const summaryShown = !orchestratorV2 || summaryTab !== undefined;
	const availableViewDefs = (orchestrator ? VIEW_DEFS.filter((entry) =>
		entry.id === "summary" || entry.id === "browser"
		// A bot's rail brings its own Files, which its chat's Changes card opens.
		|| (entry.id === "files" && Boolean(filesView))
		|| (entry.id === "desktop" && cloudDesktopAvailable)
		|| (entry.id === "computerUse" && hasComputerUse)
		|| (entry.id === "sideChat" && sideChatView !== undefined)
		|| (entry.id === "subagents" && subagentsView !== undefined)
		|| (entry.id === "task" && Boolean(taskTabs?.length))
		|| (entry.id === "artifacts" && ((session?.artifactFiles?.length ?? 0) > 0 || artifactRequestPending))
		|| (entry.id === "canvas" && canvasShown))
		: VIEW_DEFS.filter((entry) => (!hostId || entry.id !== "browser" || browserView) && (reviewsAvailable || entry.id !== "reviews")
			// The host passes a side chat view only where side chats can run.
			&& (entry.id !== "sideChat" || sideChatView !== undefined)
			&& (entry.id !== "subagents" || subagentsView !== undefined)
			&& (entry.id !== "desktop" || cloudDesktopAvailable)
			&& (entry.id !== "device" || deviceAvailable)
			&& (entry.id !== "computerUse" || hasComputerUse)
			&& ((entry.id !== "pr" && entry.id !== "pullRequests") || sidebarPRs.length > 0)
			// Artifacts shows whenever the session lists files, or while an artifact
			// link waits for the list to refresh.
			&& (entry.id !== "artifacts" || (session?.artifactFiles?.length ?? 0) > 0 || artifactRequestPending)
			// Canvas shows once the agent starts drawing on it.
			&& (entry.id !== "canvas" || canvasShown)
			// Background tasks shows once the chat has run one.
			&& (entry.id !== "task" || Boolean(taskTabs?.length))))
		.filter((entry) => summaryShown || entry.id !== "summary");
	const availableById = new Map(availableViewDefs.map((entry) => [entry.id, entry]));
	const subagentsAvailable = useUiStore((state) => (uiKey ? state.inspectorSessions[uiKey]?.subagentsAvailable : undefined));
	const panelKnown = (target: InspectorView): boolean => {
		switch (target) {
			case "pr":
			case "pullRequests":
				return prListKnown;
			case "canvas":
				return !canvasAvailable || canvas !== undefined;
			case "computerUse":
				return computerUseSessionId === undefined || computerUseTimeline.data !== undefined;
			case "subagents":
				return subagentsAvailable !== undefined || session?.mode !== "chat";
			case "desktop":
				return !session?.cloud || (cloudReady && cloudDesktopOffered !== null);
			case "artifacts":
				return !session?.artifactFilesPending;
			case "task":
				return !tasksWatchable || (tasksReading !== undefined && (taskTabs !== undefined || tasksReading.tasks.every((task) => task.kind === "agent")));
			default:
				return true;
		}
	};
	// The one place that says whether a tab is still loading or really gone.
	const tabState = (target: InspectorView): SidebarTabState => {
		if (target === "summary") return sidebarTabState(summaryShown && !dockedSet.has(target), true);
		if (dockedSet.has(target)) return "gone";
		if (!session) return "loading";
		if (prSidebarUrl(target) !== undefined) return sidebarTabState(sidebarPRFor(target) !== undefined, prListKnown && !(awaitingPR && target === resolvedRequestedView));
		if (sessionTabId(target) !== undefined) return sidebarTabState(sessionTabFor(target) !== undefined, sessionTabs?.pending !== true && !otherTabSessions.pending);
		if (subagentTabId(target) !== undefined) return sidebarTabState(subagentTabFor(target) !== undefined, subagentTabs?.pending !== true);
		const browserTabId = browserTabIdFromView(target);
		if (browserTabId !== undefined) return sidebarTabState(liveBrowserTabById.has(browserTabId), browserView?.tabsLoaded !== false);
		if (target.startsWith("sideChat:")) return sidebarTabState(sideTabs.has(target), true);
		return sidebarTabState(target !== "pr" && availableById.has(target as ListedPanel), panelKnown(target));
	};
	const stripIds = (() => {
		const stored = normalizeInspectorOpenTabs(storedTabIds, resolvedRequestedView);
		const missingSides = [...sideTabs.keys()].filter((id) => !stored.includes(id));
		const sideMarker = stored.indexOf("sideChat");
		if (sideMarker >= 0 && sideTabs.size) stored.splice(sideMarker, 1, ...missingSides);
		else stored.push(...missingSides);
		if (liveBrowserTabs.length === 0 || !stored.some((id) => isBrowserInspectorView(id))) return stored;
		const result = new Set(stored.flatMap((id) => {
			if (id === "browser") return liveBrowserTabs.map((tab) => browserTabView(tab.id));
			return id === browserTabView(PENDING_BROWSER_TAB_ID) && createdRealBrowserTab ? [browserTabView(createdRealBrowserTab.id)] : [id];
		}));
		const ordered = [...result];
		const lastBrowser = ordered.findLastIndex((id) => browserTabIdFromView(id) !== undefined);
		ordered.splice(lastBrowser + 1, 0, ...liveBrowserTabs.map((tab) => browserTabView(tab.id)).filter((id) => !result.has(id)));
		return ordered;
	})();
	// The panel a tab belongs to: a side chat's shows the selected one, a page's the browser's front page.
	const panelOf = (target: InspectorView): InspectorView =>
		target.startsWith("sideChat:") ? "sideChat"
			: browserTabIdFromView(target) !== undefined && activeBrowserTabId ? browserTabView(activeBrowserTabId) : target;
	const requestedState = tabState(resolvedRequestedView);
	const shownTab = shownSidebarTab(resolvedRequestedView, stripIds, tabState);
	// Its last tab closed, the V2 sidebar still counts as visible while it slides shut.
	const closingEmpty = useUiStore((state) =>
		!summaryShown && requestedView === "summary" && uiSessionId !== undefined
		&& state.inspectorSessions[uiSessionId] !== undefined && !inspectorIsOpen(state.inspectorSessions, uiSessionId));
	// An empty sidebar opened by hand shows its first panel, which is not one of the session's tabs.
	const placeholderView = shownTab === undefined && requestedView === "summary" && !closingEmpty ? availableViewDefs[0]?.id : undefined;
	const view: InspectorView = placeholderView
		?? (shownTab === undefined || shownTab === resolvedRequestedView ? resolvedRequestedView : panelOf(shownTab));
	const viewLoading = session !== undefined && tabState(view) === "loading";
	const activePROwner = sidebarPROwnerFor(view);
	const activePR = activePROwner?.pr;
	const shownPRUrl = activePR?.url ?? (viewLoading ? prSidebarUrl(view) : undefined);
	const shownPRSession = activePROwner?.session ?? session;
	const activeSessionTab = sessionTabFor(view);
	// Canvas on screen has been seen, however it got there. The tab is only
	// shown once a reading has frames, so a pending or failed load keeps the badge.
	useEffect(() => {
		if (uiKey && canvasUnseen && isInspectorVisible && view === "canvas") useUiStore.getState().setCanvasUnseen(uiKey, false);
	}, [canvasUnseen, isInspectorVisible, uiKey, view]);
	useTelemetrySurface(INSPECTOR_SURFACES[inspectorViewKind(view)], Boolean(isInspectorVisible));
	// A failure shown in its tab has been seen: the composer strip stops raising it.
	const shownFailure = view === "task" && isInspectorVisible && activeTaskTab && !activeTaskTab.ended && activeTaskTab.task.state === "failed"
		? activeTaskTab.task
		: undefined;
	useEffect(() => {
		if (uiKey && shownFailure) useUiStore.getState().acknowledgeFailedTask(uiKey, shownFailure);
	}, [shownFailure, uiKey]);
	// A panel docked in the center pane and asked for from outside the sidebar
	// (a subagent's row, an artifact's link) comes forward where it is, and the
	// sidebar lets go of it.
	useEffect(() => {
		if (!uiSessionId || !dockedKey.split("\n").includes(requestedView)) return;
		activatePRTab(uiSessionId, panelTabId(requestedView));
		closeInspectorTab(uiSessionId, requestedView);
		const ui = useUiStore.getState();
		if (!ui.inspectorSessions[uiSessionId]?.openTabs?.some((id) => id !== "summary" || summaryShown)) ui.setInspectorOpen(uiSessionId, false);
	}, [closeInspectorTab, dockedKey, requestedView, summaryShown, uiSessionId]);
	const fallbackView = view === requestedView ? undefined : view;
	useLayoutEffect(() => {
		if (uiSessionId && storedFallback !== undefined && (storedFallback ?? undefined) !== fallbackView) setInspectorFallbackView(uiSessionId, fallbackView);
	}, [fallbackView, setInspectorFallbackView, storedFallback, uiSessionId]);
	// The launcher's bare "pr" and "browser" are kept as the tab they opened.
	const namedView = (requestedView === "pr" || requestedView === "browser") && resolvedRequestedView !== requestedView && requestedState === "there"
		? resolvedRequestedView : undefined;
	useLayoutEffect(() => {
		if (!isInspectorVisible || !namedView) return;
		namedViewRef.current = namedView;
		setInternalView(namedView);
		onViewChange?.(namedView);
	}, [isInspectorVisible, namedView, onViewChange]);
	const storedSummary = !summaryShown && storedOpenTabs?.includes("summary") === true;
	const dockedSummary = !summaryShown && dockedSet.has("summary");
	useEffect(() => {
		if (!uiSessionId) return;
		if (storedSummary) closeInspectorTab(uiSessionId, "summary");
		if (dockedSummary) closePRTab(uiSessionId, panelTabId("summary"));
	}, [closeInspectorTab, dockedSummary, storedSummary, uiSessionId]);
	const selectedTab: InspectorView = view === "sideChat" && sideChatTabs?.activeId
		? `sideChat:${sideChatTabs.activeId}` : view;
	const openTabIds = placeholderView ? [placeholderView] : stripIds.filter((id) => tabState(id) !== "gone");
	const openTabSet = new Set(openTabIds);
	const requestedBrowserTabId = browserTabIdFromView(requestedView);
	const chosenBrowserTabId = browserView?.tabs.some((tab) => tab.id === requestedBrowserTabId) ? requestedBrowserTabId : undefined;
	const lastBrowserActiveTabRef = useRef<{ key: string; tabId: string }>({ key: uiKey, tabId: realActiveBrowserTabId ?? "" });
	useEffect(() => {
		if (!modularBrowserTabs) {
			lastBrowserActiveTabRef.current = { key: uiKey, tabId: realActiveBrowserTabId ?? "" };
			return;
		}
		const prev = lastBrowserActiveTabRef.current;
		const nextTabId = realActiveBrowserTabId ?? "";
		lastBrowserActiveTabRef.current = { key: uiKey, tabId: nextTabId };
		// The tabs were just read: the browser follows the sidebar's tab, not the other way round.
		if ((prev.key !== uiKey || !prev.tabId) && chosenBrowserTabId && chosenBrowserTabId !== nextTabId) void browserView?.selectTab(chosenBrowserTabId);
		if (prev.key !== uiKey) {
			setOptimisticBrowserTab(null);
			pendingNewBrowserTabRef.current = false;
			return;
		}
		if (createdRealBrowserTab) {
			setOptimisticBrowserTab(null);
			pendingNewBrowserTabRef.current = false;
			if (requestedView === browserTabView(PENDING_BROWSER_TAB_ID) || requestedView === "browser") {
				setView(browserTabView(createdRealBrowserTab.id));
			}
			return;
		}
		if (hasOptimisticBrowserTab) return;
		if (!nextTabId || nextTabId === prev.tabId) return;
		if (pendingNewBrowserTabRef.current) {
			pendingNewBrowserTabRef.current = false;
			setView(browserTabView(nextTabId));
			setBrowserFocusUrlRequest((count) => count + 1);
			return;
		}
		if (prev.tabId && chosenBrowserTabId) setView(browserTabView(nextTabId));
	}, [browserView, chosenBrowserTabId, createdRealBrowserTab, hasOptimisticBrowserTab, modularBrowserTabs, realActiveBrowserTabId, requestedView, setView, uiKey]);
	// Closed tabs, newest last, for Reopen closed tab while working in the sidebar.
	const closedTabsRef = useRef<InspectorView[]>([]);
	const closeSidebar = useCallback((keepOpen = false) => {
		setInternalOpenTabs(["summary"]);
		setInternalView("summary");
		if (uiSessionId) {
			for (const id of useUiStore.getState().inspectorSessions[uiSessionId]?.openTabs ?? []) closeInspectorTab(uiSessionId, id);
			// Summary is kept as a tab, so the next panel opened joins it. V2 drops it, so the next one opens alone.
			openInspectorTab(uiSessionId, "summary");
			if (!keepOpen) useUiStore.getState().setInspectorOpen(uiSessionId, false);
		}
		onViewChange?.("summary");
	}, [closeInspectorTab, onViewChange, openInspectorTab, uiSessionId]);
	const closeSidebarRef = useRef(closeSidebar);
	closeSidebarRef.current = closeSidebar;
	const nothingLeft = shownTab === undefined && requestedView !== "summary";
	const openedByHand = useRef({ key: uiKey, visible: isInspectorVisible, waiting: false });
	useEffect(() => {
		const was = openedByHand.current;
		openedByHand.current = {
			key: uiKey,
			// An orchestrator's page shows a sidebar left open one render after the store has it.
			visible: isInspectorVisible || (uiSessionId !== undefined && inspectorIsOpen(useUiStore.getState().inspectorSessions, uiSessionId)),
			waiting: isInspectorVisible && was.key === uiKey && requestedState !== "there" && (was.waiting || !was.visible),
		};
		if (!nothingLeft) return undefined;
		// A tab replaced by another is missing for a moment, which must not close the sidebar.
		const timer = window.setTimeout(() => closeSidebarRef.current(openedByHand.current.waiting), EMPTY_SIDEBAR_CLOSE_MS);
		return () => window.clearTimeout(timer);
	}, [isInspectorVisible, nothingLeft, requestedState, uiKey, uiSessionId]);
	const handleCloseTab = useLatestCallback((target: InspectorView) => {
		const closingSide = sideTabs.get(target);
		if (closingSide) {
			closingSide.close?.();
			return;
		}
		const matchesTarget = (id: InspectorView) => id === target || (target === "sideChat" && sideTabs.has(id));
		const index = openTabIds.findIndex(matchesTarget);
		if (index === -1) return;
		const closingBrowserTabId = browserTabIdFromView(target);
		if (closingBrowserTabId === PENDING_BROWSER_TAB_ID) {
			setOptimisticBrowserTab(null);
			pendingNewBrowserTabRef.current = false;
		} else if (closingBrowserTabId && browserView) {
			void browserView.closeTab(closingBrowserTabId);
		}
		const nextTabIds = openTabIds.filter((id) => !matchesTarget(id));
		if (!closingBrowserTabId) {
			closedTabsRef.current = [...closedTabsRef.current.filter((id) => id !== target), target].slice(-20);
		}
		// Every tab can close, Summary too. Closing the last one closes the
		// sidebar, which opens on Summary next time, or in V2 on its first panel.
		if (nextTabIds.length === 0) {
			closeSidebar();
			return;
		}
		const neighbor = target === view
			? nextTabIds[Math.min(Math.max(index - 1, 0), nextTabIds.length - 1)]!
			: view;
		const nextSide = sideTabs.get(neighbor);
		nextSide?.select();
		const nextView = nextSide ? "sideChat" : neighbor;
		const nextBrowserTabId = target === view ? browserTabIdFromView(nextView) : undefined;
		if (nextBrowserTabId && nextBrowserTabId !== PENDING_BROWSER_TAB_ID && browserView) {
			void browserView.selectTab(nextBrowserTabId);
		}
		setInternalOpenTabs(nextTabIds);
		if (uiSessionId) {
			closeInspectorTab(uiSessionId, target);
			if (closingBrowserTabId && !nextTabIds.some((id) => isBrowserInspectorView(id))) {
				closeInspectorTab(uiSessionId, "browser");
			}
		}
		if (target === view) {
			setInternalView(nextView);
			onViewChange?.(nextView);
		}
	});
	// A tab dragged to the center pane closes here the same way a click on its
	// close button does: the neighbour comes forward, or the sidebar closes.
	const closeTabRef = useRef(handleCloseTab);
	closeTabRef.current = handleCloseTab;
	useEffect(() => {
		if (!uiSessionId) return undefined;
		return registerSidebarTabCloser(uiSessionId, (target) => closeTabRef.current(target as InspectorView));
	}, [uiSessionId]);
	const handleReorderTabs = useCallback((orderedVisible: InspectorView[]) => {
		setInternalOpenTabs((prev) => mergeVisibleInspectorTabOrder(prev, orderedVisible));
		if (uiSessionId) reorderInspectorTabs(uiSessionId, orderedVisible);
		if (modularBrowserTabs && browserView) {
			const orderedBrowserIds = orderedVisible
				.map((id) => browserTabIdFromView(id))
				.filter((id): id is string => id !== undefined && id !== PENDING_BROWSER_TAB_ID);
			if (orderedBrowserIds.length > 1) {
				browserView.reorderTabs(orderedBrowserIds);
			}
		}
	}, [browserView, modularBrowserTabs, reorderInspectorTabs, uiSessionId]);
	// A tab pulled out of the strip follows the pointer as the same ghost a
	// center tab does, and can land in the center pane.
	const startSidebarTabDrag = useCallback<InspectorTabDragStart>((event, id, element, settle) => {
		beginPaneTabDrag(event, sidebarDragKey(id.startsWith("sideChat:") ? "sideChat" : id), element, settle);
	}, []);
	const labelOf = (entry: (typeof VIEW_DEFS)[number]) => (entry.id === "summary" && summaryTab ? summaryTab.label : t(entry.labelKey));
	const iconOf = (entry: (typeof VIEW_DEFS)[number]) => (entry.id === "summary" && summaryTab ? summaryTab.icon : entry.icon);
	const buildTab = (entry: (typeof VIEW_DEFS)[number]) => {
		const label = labelOf(entry);
		return {
			...entry,
			icon: iconOf(entry),
			badge: (entry.id === "browser" && browserUnseen) || (entry.id === "desktop" && cloudDesktopOn) || (entry.id === "artifacts" && artifactsUnseen) || (entry.id === "canvas" && canvasUnseen) || (entry.id === "computerUse" && computerUseUnseen) || (entry.id === "device" && deviceOn),
			closable: true,
			count: entry.id === "files" ? filesChangedCount : undefined,
			displayLabel:
				entry.id === "files" && filesChangedCount !== undefined && (filesChangedCount > 0 || hasWorkspaceInventory)
					? t("files.tabCount", { count: filesChangedCount })
					: label,
			label,
		};
	};
	// A PR's tab shows its number and its state's icon and colour, as Quick
	// Details does; a status needing attention (or ready to land) adds a dot.
	// Its name says which PR it is and where it stands.
	const buildPRTab = (id: InspectorView, pr: SessionPRSummary): InspectorTab => {
		const number = t("pr.others.short", { number: pr.number });
		const facts = session ? sortedPRs(session).find((candidate) => samePRUrl(candidate.url, pr.url)) : undefined;
		// The shown summary's state wins: just after a merge the session's facts can
		// still say open and mergeable. The facts add checks, review and conflicts.
		const status = prQuickStatus(
			{
				state: pr.state,
				ci: facts?.ci && facts.ci !== "unknown" ? facts.ci : pr.ci?.state,
				mergeability: facts?.mergeability && facts.mergeability !== "unknown" ? facts.mergeability : pr.mergeability?.state,
				review: facts?.review && facts.review !== "none" ? facts.review : pr.review?.decision,
			},
			pr.ci.checks,
			pr.ci.state,
			prAwaitingChecks(pr),
		);
		const state = prStateIcon[pr.state];
		const Icon = state.icon;
		return {
			closable: true,
			displayLabel: number,
			icon: <Icon aria-hidden="true" className={state.className} data-pr-state={pr.state} />,
			id,
			label: `${t("inspector.pullRequest")} ${number}, ${status.label}`,
			statusDotClassName: status.dotClassName,
		};
	};
	const buildSessionTab = (id: InspectorView, tabSession: WorkspaceSession): InspectorTab => {
		const openLabel = t("inspector.workersOpenSession");
		return {
			closable: true,
			icon: tabSession.provider ? <AgentAvatar className="size-icon-sm" decorative provider={tabSession.provider} /> : <Chat />,
			id,
			label: tabSession.title || tabSession.id,
			statusDotClassName: getSessionStatusDotView(tabSession, t).className,
			wrap: (tab) => (
				<SessionTabPreview
					onOpenPR={(url, section) => {
						openPR(sessionUiKey(tabSession.id, tabSession.hostId), url, section);
						openSessionTabPage(tabSession);
					}}
					session={tabSession}
				>
					{tab}
				</SessionTabPreview>
			),
			trailingAction: (
				<Pressable
					aria-label={openLabel}
					className={terminalTabActionClassName}
					onClick={(event) => {
						event.stopPropagation();
						openSessionTabPage(tabSession);
					}}
					onDoubleClick={(event) => event.stopPropagation()}
					title={openLabel}
					type="button"
				>
					<ArrowUpRight aria-hidden="true" className="size-icon-sm" />
				</Pressable>
			),
		};
	};
	const buildSubagentTab = (id: InspectorView, subagent: SubagentEntry): InspectorTab => ({
		closable: true,
		icon: <AgentAvatar className="size-icon-sm" decorative provider={subagent.harness ?? "claude-code"} />,
		id,
		label: subagent.title,
		statusDotClassName: SUBAGENT_STATE_DOT[subagent.state],
	});
	const buildBrowserTab = (id: InspectorView, tab: BrowserViewModel["tabs"][number]): InspectorTab => {
		const isActiveBrowserTab = tab.id === activeBrowserTabId;
		const pendingUrl = tab.pendingUrl ?? (isActiveBrowserTab ? browserView?.navState.pendingUrl : undefined);
		const tabUrl = !tab.url || tab.url === "about:blank" ? (pendingUrl ?? "") : tab.url;
		const label = browserTabLabel(tab.title, tabUrl);
		const tabLoading = Boolean(tab.isLoading) || (isActiveBrowserTab && Boolean(browserView?.navState.isLoading));
		const muted = tab.muted === true;
		const showMute = tab.remote === undefined && (muted || tab.audible === true);
		const muteLabel = muted ? t("browser.unmuteTab") : t("browser.muteTab");
		const activity = browserView?.agentBrowserActivity;
		const agentTabId = activity?.active ? activity.tabId : activity?.turnTabId;
		return {
			agentRing: agentTabId === tab.id ? (activity?.active ? "working" : "waiting") : undefined,
			badge: browserUnseen && isActiveBrowserTab,
			closable: true,
			displayLabel: label.title,
			icon: <BrowserTabIcon favicon={tab.favicon} isLoading={tabLoading} />,
			id,
			label: label.title,
			trailingAction: showMute ? (
				<Pressable
					aria-label={muteLabel}
					aria-pressed={muted}
					className={terminalTabActionClassName}
					onClick={(event) => {
						event.stopPropagation();
						void browserView?.muteTab(tab.id, !muted);
					}}
					onDoubleClick={(event) => event.stopPropagation()}
					type="button"
				>
					{muted ? (
						<VolumeOff aria-hidden="true" className="size-icon-sm" />
					) : (
						<VolumeOn aria-hidden="true" className="size-icon-sm" />
					)}
				</Pressable>
			) : undefined,
		};
	};
	const tabs: InspectorTab[] = openTabIds.flatMap((id): InspectorTab[] => {
		const side = sideTabs.get(id);
		if (side) return [{ id, label: side.label, icon: <Chat />, renderTab: side.render }];
		const pr = sidebarPRFor(id);
		if (pr) return [buildPRTab(id, pr)];
		const loading = tabState(id) === "loading";
		if (loading && prSidebarUrl(id) !== undefined) {
			const { icon: Icon, className } = prStateIcon.open;
			return [{ closable: true, icon: <Icon aria-hidden="true" className={className} />, id, label: t("pr.tab.loading") }];
		}
		const tabSession = sessionTabFor(id);
		if (tabSession) return [buildSessionTab(id, tabSession)];
		const subagent = subagentTabFor(id);
		if (subagent) return [buildSubagentTab(id, subagent)];
		const browserTabId = browserTabIdFromView(id);
		if (browserTabId !== undefined) {
			const browserTab = liveBrowserTabById.get(browserTabId);
			return [browserTab ? buildBrowserTab(id, browserTab) : { closable: true, icon: <BrowserTabIcon isLoading />, id, label: t("inspector.browser") }];
		}
		if (loading && sessionTabId(id) !== undefined) return [{ closable: true, icon: <Chat />, id, label: t("common.loading") }];
		if (loading && subagentTabId(id) !== undefined) return [{ closable: true, icon: <SubagentIcon aria-hidden="true" />, id, label: t("common.loading") }];
		const entry = VIEW_DEFS.find((candidate) => candidate.id === id);
		return entry ? [buildTab(entry)] : [];
	});
	// The tab shortcuts act on these tabs while the person works in the sidebar
	// (lib/inspector-shortcut-scope); the centre pane's own handlers stand aside.
	const tabShortcutsLive = Boolean(isInspectorVisible) && session !== undefined;
	const inspectorScoped = useTabShortcutsTargetInspector();
	const tabShortcuts = useRef({ cycle: (_step: number) => {}, close: () => {}, reopen: () => {} });
	tabShortcuts.current = {
		cycle: (step) => {
			const ids = tabs.map((tab) => tab.id);
			if (ids.length < 2) return;
			const index = ids.indexOf(selectedTab);
			setView(ids[(Math.max(index, 0) + step + ids.length) % ids.length]!);
		},
		close: () => handleCloseTab(selectedTab),
		reopen: () => {
			const id = closedTabsRef.current.pop();
			if (id) {
				setView(id);
				return;
			}
			if (modularBrowserTabs && browserView && browserView.closedTabs.length > 0) {
				pendingNewBrowserTabRef.current = true;
				void browserView.reopenClosedTab();
			}
		},
	};
	useEffect(() => {
		if (!tabShortcutsLive) return;
		const when = (run: () => void) => () => {
			if (!isSettingsPageOpen() && tabShortcutsTargetInspector()) run();
		};
		const disposers = [
			onDedicatedShortcut("previous-tab", (handler) => aoBridge.app.onPreviousTabShortcut(handler), when(() => tabShortcuts.current.cycle(-1))),
			onDedicatedShortcut("next-tab", (handler) => aoBridge.app.onNextTabShortcut(handler), when(() => tabShortcuts.current.cycle(1))),
			onDedicatedShortcut("close-shell-terminal", (handler) => aoBridge.app.onCloseShellTerminalShortcut(handler), when(() => tabShortcuts.current.close())),
		];
		return () => {
			for (const dispose of disposers) dispose();
		};
	}, [tabShortcutsLive]);
	useSessionShortcut("reopen-closed-tab", () => {
		if (tabShortcutsTargetInspector()) tabShortcuts.current.reopen();
	}, tabShortcutsLive);
	// A closed sidebar hands the tab shortcuts straight back to the centre pane.
	const wasVisibleRef = useRef(isInspectorVisible);
	useEffect(() => {
		if (wasVisibleRef.current && !isInspectorVisible) leaveInspectorShortcutScope();
		wasVisibleRef.current = isInspectorVisible;
	}, [isInspectorVisible]);
	// Working in the sidebar, Close tab is ours to handle (every tab can close).
	useEffect(() => {
		if (!tabShortcutsLive || !inspectorScoped) return;
		aoBridge.app.setCloseShellTerminalShortcutEnabled(true);
		return () => aoBridge.app.setCloseShellTerminalShortcutEnabled(false);
	}, [inspectorScoped, tabShortcutsLive]);
	const totalModularTabs = tabs.length;
	const {
		scrollRef: modularTabScrollRef,
		scrollToEnd: scrollModularTabsToEnd,
	} = useTabScrollEdges([totalModularTabs, isInspectorVisible]);
	const previousModularTabCountRef = useRef(totalModularTabs);
	useEffect(() => {
		if (totalModularTabs > previousModularTabCountRef.current && view !== "sideChat") {
			scrollModularTabsToEnd();
		} else {
			modularTabScrollRef.current
				?.querySelector<HTMLElement>("[data-terminal-tab-frame][data-active]")
				?.scrollIntoView({ block: "nearest", inline: "nearest" });
		}
		previousModularTabCountRef.current = totalModularTabs;
	}, [modularTabScrollRef, scrollModularTabsToEnd, totalModularTabs, selectedTab, view]);
	const isMac = isMacPlatform();
	// The person's own binding when they changed it, as the shortcut runs.
	const keybindingOverrides = useKeybindingsStore((state) => state.overrides);
	const diffShortcutBinding = effectiveShortcutBindings("toggle-diff", isMac, keybindingOverrides)[0];
	const diffShortcutLabel = diffShortcutBinding ? shortcutBindingLabel(diffShortcutBinding, isMac) : undefined;
	const launcherTabs: InspectorLauncherItem[] = LAUNCHER_ORDER
		.map((id) => id === "sideChat" && sideChatTabs
			? sideChatTabs.create ? VIEW_DEFS.find(entry => entry.id === id) : undefined
			: availableById.get(id) ?? (id === openLauncherSubmenu ? VIEW_DEFS.find((entry) => entry.id === id) : undefined))
		.filter((entry): entry is (typeof VIEW_DEFS)[number] => entry !== undefined)
		.map((entry) => ({
			badge: (entry.id === "browser" && browserUnseen) || (entry.id === "artifacts" && artifactsUnseen) || (entry.id === "computerUse" && computerUseUnseen) || (entry.id === "device" && deviceOn),
			count:
				entry.id === "files"
					? filesChangedCount
					: entry.id === "artifacts"
						? session?.artifactFiles?.length
						: entry.id === "pullRequests"
							? sidebarPRs.length
							: undefined,
			icon: iconOf(entry),
			id: entry.id,
			isOpen: entry.id === "pr"
				? launcherPROpen
				: entry.id === "browser"
					? openTabIds.some((id) => isBrowserInspectorView(id))
					: openTabSet.has(entry.id),
			label: labelOf(entry),
			shortcut: entry.id === "files" ? diffShortcutLabel : undefined,
		}));
	const openSessionPullRequest = (url: string) => setView(storedTabIds.find((id) => samePRUrl(prSidebarUrl(id), url)) ?? prSidebarView(url));
	const reopenClosedBrowserTab = (tab: ClosedBrowserTab) => {
		if (!browserView) return;
		setTabMenuOpen(false);
		const prevIds = new Set(browserView.tabs.map((open) => open.id));
		const settle = () => queueMicrotask(() => {
			if (!browserTabsRef.current.some((open) => !prevIds.has(open.id))) pendingNewBrowserTabRef.current = false;
		});
		pendingNewBrowserTabRef.current = true;
		// The list was read when it opened; the agent may have pushed this tab out of the history since.
		const reopened: Promise<unknown> = browserView.closedTabs.some((closed) => closed.id === tab.id)
			? browserView.reopenClosedTab(tab.id)
			: browserView.openTab(tab.url);
		void reopened.then(settle, settle);
	};
	// Opens the panel's tab, or goes to it when it is already open.
	const openLauncherTab = (next: InspectorView) => {
		if (next === "sideChat" && sideChatTabs?.create) {
			setView("sideChat");
			sideChatTabs.create();
			return;
		}
		if (next === "browser" && modularBrowserTabs && browserView) {
			setTabMenuOpen(false);
			if (browserView.tabsLoaded === false) {
				setView("browser");
				void browserView.openTab(undefined, { ifEmpty: true }).catch(() => undefined);
				return;
			}
			const addingToBrowser = isBrowserInspectorView(view) && !placeholderView;
			if (addingToBrowser || browserView.tabs.length === 0) {
				const prevIds = new Set(browserView.tabs.map((tab) => tab.id));
				pendingNewBrowserTabRef.current = true;
				setOptimisticBrowserTab({ key: uiKey, prevIds });
				setView(browserTabView(PENDING_BROWSER_TAB_ID));
				void browserView.openTab().then(
					() => {
						queueMicrotask(() => {
							if (browserTabsRef.current.some((tab) => !prevIds.has(tab.id))) return;
							setOptimisticBrowserTab((cur) => (cur?.prevIds === prevIds ? null : cur));
							pendingNewBrowserTabRef.current = false;
							if (uiSessionId) closeInspectorTab(uiSessionId, browserTabView(PENDING_BROWSER_TAB_ID));
							if (!addingToBrowser) setView("browser");
						});
					},
					() => {
						setOptimisticBrowserTab((cur) => (cur?.prevIds === prevIds ? null : cur));
						pendingNewBrowserTabRef.current = false;
					},
				);
				return;
			}
			setView(realActiveBrowserTabId ? browserTabView(realActiveBrowserTabId) : "browser");
			return;
		}
		setView(next === "pr" && launcherPRView ? launcherPRView : next);
	};
	const toolbar = isBrowserInspectorView(view) && !browserPoppedOut ? (
		<div className="browser-panel__topbar-host min-w-0 flex-1" ref={setBrowserTopbarHost} />
	) : view === "files" && filesView ? (
		<>
			{/* The row is the Files header: SessionFileExplorer lays its whole header out in it. */}
			<div className="files-panel__topbar-host min-w-0 flex-1" data-files-toolbar-row="" ref={setFilesTopbarHost} />
			{/* No trailing reserve: that keeps the top bar clear of its floating controls, and this second row sits under them. */}
			<div className="session-inspector__trailing flex shrink-0 items-center pr-0!">
				<div className="flex items-center gap-1" ref={setFilesActionsHost} />
			</div>
		</>
	) : undefined;
	// The panels that can show on either side, built once.
	const panelNodes: Record<string, ReactNode> = {
		sideChat: sideChatView ?? <p className="p-4 text-xs text-muted-foreground">{t("sideChat.unavailable")}</p>,
		subagents: subagentsView,
		artifacts: session ? (
						<SessionArtifactsView active={dockedSet.has("artifacts") ? prTabState.active === panelTabId("artifacts") : isInspectorVisible && view === "artifacts"} hostId={hostId} key={sessionUiKey(session.id, hostId)} onRequestConsumed={onArtifactRequestConsumed} request={artifactRequest} session={session} />
					) : undefined,
		canvas: session && canvasAvailable ? (
						<SessionCanvasView canvas={canvas} hostId={hostId} key={sessionUiKey(session.id, hostId)} onOpenArtifacts={openArtifactsView} sessionId={session.id} />
					) : undefined,
		computerUse: computerUseSessionId && hasComputerUse ? (
						<ComputerUsePanel entries={computerUseEntries} key={computerUseSessionId} sessionId={computerUseSessionId} />
					) : undefined,
		reviews: session ? <ReviewsView hostId={hostId} key={sessionUiKey(session.id, hostId)} onOpenReviewFile={onOpenReviewFile} onOpenReviewerTerminal={onOpenReviewerTerminal} onOpenReviewerChat={onOpenReviewerChat} onWorkerMessageSent={onWorkerMessageSent} session={session} /> : undefined,
		summary: session && summaryShown ? (
						<SummaryView
							canOpenReviews={reviewsAvailable}
							hostId={hostId}
							key={sessionUiKey(session.id, hostId)}
							lead={summaryTab?.lead}
							onOpenArtifact={onOpenArtifact}
							onOpenFiles={openFilesView}
							onOpenReviews={openReviews}
							onOpenReviewFile={onOpenReviewFile}
							orchestrator={orchestrator}
							session={session}
							standaloneAgent={standaloneAgent}
						/>
					) : undefined,
	};
	for (const docked of dockedViews) {
		const dockedSession = sessionTabId(docked) !== undefined ? sessionTabFor(docked as InspectorView) : undefined;
		if (dockedSession) panelNodes[docked] = <Activity mode={prTabState.active === panelTabId(docked) ? "visible" : "hidden"}>{renderSessionTab(dockedSession)}</Activity>;
	}
	// A docked panel in front with nothing to show (its chat closed, so no
	// Subagents) would cover the chat or terminal with an empty pane. The
	// tab stays, for when its content returns; what it covered comes forward.
	const emptyDocked = session
		? dockedViews.find((docked) => isDockableView(docked) && prTabState.active === panelTabId(docked) && panelNodes[docked] == null)
		: undefined;
	useEffect(() => {
		// Only that tab: another one brought forward in the same commit stays in front.
		if (emptyDocked && uiSessionId) deactivatePRTab(uiSessionId, panelTabId(emptyDocked));
	}, [emptyDocked, uiSessionId]);
	const panelLoading = viewLoading ? (
		<div aria-label={t("common.loading")} className="grid h-full place-items-center text-muted-foreground" role="status">
			<Loader2 aria-hidden="true" className="size-icon-lg animate-spin" />
		</div>
	) : undefined;
	return (
		// SessionInspectorShellView (packages/product-ui) doesn't accept a
		// className, but styles.css's native-composition transparency cascade
		// targets a `.session-inspector` ancestor around it (to punch a
		// see-through hole for the live browser page when the compositor's
		// shell is raised for an overlay). `contents` keeps this wrapper out of
		// layout/flex entirely — it exists purely as a CSS selector anchor.
		<div className="session-inspector contents">
			<SharedSelectionsContext.Provider value={shared.selections}>
			<InspectorPanelVisibleContext.Provider value={isInspectorVisible}>
			<SessionInspectorShellView
				sideChatView={dockedSet.has("sideChat") ? undefined : panelNodes.sideChat}
				subagentsView={panelLoading ?? (subagentTabFor(view) ? subagentTabs?.view : dockedSet.has("subagents") ? undefined : panelNodes.subagents)}
				activeView={selectedTab}
				ariaLabel={t(workerLabels ? "worker.details" : "inspector.aria")}
				artifactsView={dockedSet.has("artifacts") ? undefined : panelNodes.artifacts}
				pullRequestsView={panelLoading ?? (session && sidebarPRs.length > 0 ? <SessionPullRequestsList onOpen={openSessionPullRequest} prs={sidebarPRs} session={session} /> : undefined)}
				browserPoppedOut={browserPoppedOut}
				canvasView={panelLoading ?? (dockedSet.has("canvas") ? undefined : panelNodes.canvas)}
				desktopView={panelLoading ?? (
					session?.cloud && cloudDesktopAvailable && cloudBaseUrl ? (
						<CloudDesktopPanel
							baseUrl={cloudBaseUrl}
							detectedRunning={cloudDesktopOn}
							ended={session.isTerminated === true}
							isActive={isInspectorVisible && view === "desktop"}
							key={session.id}
							orgId={session.cloud.orgId}
							people={shared.people}
							sessionId={session.id}
						/>
					) : undefined
				)}
				deviceView={session && deviceAvailable ? <DevicePanel isActive={isInspectorVisible} key={session.id} sessionId={session.id} /> : undefined}
				computerUseView={panelLoading ?? (dockedSet.has("computerUse") ? undefined : panelNodes.computerUse)}
				browserView={
					session && (!hostId || browserView) ? (
						<BrowserView
							browserPoppedOut={browserPoppedOut}
							browserAnnotationQueue={browserAnnotationQueue}
							browserView={browserView}
							externalTabs
							focusUrlRequest={browserFocusUrlRequest}
							isActive={isInspectorVisible && !browserPoppedOut && !(hasOptimisticBrowserTab && browserTabIdFromView(view) === PENDING_BROWSER_TAB_ID)}
							onTogglePopOut={onToggleBrowserPopOut}
							pendingNewTab={hasOptimisticBrowserTab && browserTabIdFromView(view) === PENDING_BROWSER_TAB_ID}
							session={session}
							topbarHost={browserTopbarHost}
						/>
					) : undefined
				}
				closeTabLabel={(tabLabel) => t("inspector.closeTab", { tab: tabLabel })}
				filesView={
					session ? (
						<FilesTopbarHostContext.Provider value={filesTopbarHost}>
							<FilesActionsHostContext.Provider value={filesActionsHost}>
								<FilesView filesView={filesView} onOpenFiles={onOpenFiles} />
							</FilesActionsHostContext.Provider>
						</FilesTopbarHostContext.Provider>
					) : undefined
				}
				isVisible={isInspectorVisible}
				launcherTabs={launcherTabs}
				loadingText={session ? undefined : t("inspector.loadingSession")}
				addTabLabel={t("inspector.launcherAria")}
				onCloseTab={handleCloseTab}
				renderAddTab={(button) => (
					<DropdownMenu onOpenChange={setTabMenuOpen} open={tabMenuOpen}>
						<DropdownMenuTrigger asChild onFocus={prefetchTabMenu} onPointerDown={prefetchTabMenu} onPointerEnter={prefetchTabMenu}>{button}</DropdownMenuTrigger>
						{/* Marked so the shell is raised above a live Browser page while the menu is open. */}
						<DropdownMenuContent align="start" aria-label={t("inspector.launcherAria")} className="min-w-52" data-browser-native-overlay="true" data-testid="inspector-tab-menu">
							{launcherTabs.map((item) => {
								const row = (
									<>
										<span className="inline-flex size-icon-sm shrink-0 items-center justify-center [&_svg]:size-icon-sm">{item.icon}</span>
										<span className="flex min-w-0 flex-1 items-center gap-2.5">
											<span className="truncate">{item.label}</span>
											{item.badge ? <span aria-hidden="true" className="inline-flex size-dot-sm shrink-0 rounded-full bg-primary" /> : null}
										</span>
										{item.shortcut || item.count ? (
											<DropdownMenuShortcut className="inline-flex items-center gap-2">
												{item.count ? <span className="tabular-nums">{item.count > 99 ? "99+" : item.count}</span> : null}
												{item.shortcut ? <span>{item.shortcut}</span> : null}
											</DropdownMenuShortcut>
										) : null}
									</>
								);
								const keepSubmenu = openLauncherSubmenu === item.id;
								const submenu = {
									onOpenChange: (open: boolean) => setOpenLauncherSubmenu((current) => (open ? item.id : current === item.id ? undefined : current)),
									trigger: row,
									triggerTestId: `inspector-launcher-item-${item.id}`,
									onTriggerSelect: () => {
										setTabMenuOpen(false);
										openLauncherTab(item.id);
									},
								};
								if (item.id === "pullRequests" && session && (keepSubmenu || sidebarPRs.length > 0)) {
									return <PullRequestsSubmenu key={item.id} {...submenu} onOpen={openSessionPullRequest} prs={sidebarPRs} session={session} />;
								}
								if (item.id === "files" && onOpenReviewFile && (keepSubmenu || (item.count && menuFiles?.length))) {
									return <ChangedFilesSubmenu key={item.id} {...submenu} files={menuFiles} onOpen={(path) => onOpenReviewFile?.({ path })} />;
								}
								if (item.id === "browser" && modularBrowserTabs && browserView && (keepSubmenu || browserView.closedTabs.length > 0)) {
									return <ClosedBrowserTabsSubmenu key={item.id} {...submenu} onReopen={reopenClosedBrowserTab} tabs={browserView.closedTabs} />;
								}
								return (
									// A panel already open is still listed: picking it goes to its tab.
									<DropdownMenuItem data-testid={`inspector-launcher-item-${item.id}`} key={item.id} onSelect={() => openLauncherTab(item.id)}>
										{row}
									</DropdownMenuItem>
								);
							})}
							{session ? <SessionsSubmenu exclude={[session.id]} icon onOpen={(picked) => setView(sessionTabView(picked.id))} testId="inspector-sessions-menu" /> : null}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
				onReorderTabs={handleReorderTabs}
				onTabDragStart={startSidebarTabDrag}
				onViewChange={setView}
				prView={
					session && shownPRUrl && shownPRSession ? (
						<PRTabPane
							// The inspector reports this view's surface; the pane's own would count it twice.
							active={false}
							hostId={hostId}
							key={`${sessionUiKey(session.id, hostId)}:${shownPRSession.id}:${shownPRUrl}`}
							onViewInDiff={onViewPRThreadInDiff ?? onOpenReviewFile}
							request={samePRUrl(prTabState.sidebar?.url, shownPRUrl) ? prTabState.sidebar : undefined}
							session={shownPRSession}
							url={shownPRUrl}
							variant="sidebar"
						/>
					) : undefined
				}
				reviewsView={dockedSet.has("reviews") ? undefined : panelNodes.reviews}
				sessionView={panelLoading ?? (activeSessionTab ? <Activity mode={isInspectorVisible ? "visible" : "hidden"}>{renderSessionTab(activeSessionTab)}</Activity> : undefined)}
				summaryView={dockedSet.has("summary") ? undefined : panelNodes.summary}
				tabStripRef={modularTabScrollRef}
				tabs={tabs}
				taskView={panelLoading ?? (session && taskTabs?.length ? (
					<BackgroundTasksPanel hostId={hostId} isVisible={isInspectorVisible} openTask={activeTaskTab} sessionId={session.id} stale={tasksStale} tasks={taskTabs} uiKey={uiKey} />
				) : undefined)}
				toolbar={toolbar}
			/>
			</InspectorPanelVisibleContext.Provider>
			{dockedViews.map((docked) => {
				const host = dockHosts.get(docked);
				if (!host || !isDockableView(docked)) return null;
				return createPortal(
					<InspectorPanelVisibleContext.Provider value={prTabState.active === panelTabId(docked) && !filesMaximized}>
						<div
							className={cn(
								"min-h-0 flex-1",
								docked === "reviews"
									? "board-scrollbar overflow-x-hidden overflow-y-auto select-text"
									: sessionTabId(docked) !== undefined ? "flex flex-col overflow-hidden" : "overflow-hidden",
							)}
							data-testid={`docked-panel-${docked}`}
						>
							{docked === "reviews"
								? <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col pt-2 pb-6">{panelNodes[docked]}</div>
								: panelNodes[docked]}
						</div>
					</InspectorPanelVisibleContext.Provider>,
					host,
					docked,
				);
			})}
			</SharedSelectionsContext.Provider>
		</div>
	);
});

const NO_CANVAS_FRAMES: CanvasFrame[] = [];
const SUBAGENT_STATE_DOT: Record<SubagentState, string | undefined> = {
	working: "bg-status-working",
	waiting: "bg-status-needs-you",
	failed: "bg-destructive",
	done: undefined,
	stopped: undefined,
	unknown: undefined,
};
const NO_BROWSER_TABS: BrowserViewModel["tabs"] = [];
const BROWSER_TAB_PREFIX = "browser:";
const EMPTY_SIDEBAR_CLOSE_MS = 300;
const PENDING_BROWSER_TAB_ID = "__pending__";
const browserTabView = (tabId: string): InspectorView => `${BROWSER_TAB_PREFIX}${tabId}`;

/** The right sidebar's tab id for one subagent's conversation. */
export const subagentTabView = (subagentId: string): InspectorView => `subagent:${subagentId}`;

export const subagentTabId = (view: InspectorView | undefined): string | undefined =>
	view?.startsWith("subagent:") ? view.slice("subagent:".length) : undefined;

const browserTabIdFromView = (view: InspectorView | undefined | null): string | undefined =>
	view?.startsWith(BROWSER_TAB_PREFIX) ? view.slice(BROWSER_TAB_PREFIX.length) : undefined;

function SessionTabPreviewTrigger({ children }: { children: ReactNode }) {
	const close = useHoverCardDismiss();
	return (
		<HoverCardTrigger
			asChild
			onPointerDownCapture={close}
			onPointerEnter={(event) => {
				if (event.buttons !== 0) event.preventDefault();
			}}
			onFocus={(event) => {
				if (!event.target.matches(":focus-visible")) event.preventDefault();
			}}
		>
			{children}
		</HoverCardTrigger>
	);
}

function SessionTabPreview({
	children,
	onOpenPR,
	session,
}: {
	children: ReactNode;
	onOpenPR: (url: string, section?: PRTabSection) => void;
	session: WorkspaceSession;
}) {
	return (
		<HoverCard>
			<SessionTabPreviewTrigger>{children}</SessionTabPreviewTrigger>
			{/* oxlint-disable-next-line shadcn/no-restyle -- the session card inside draws its own frame, as on the sidebar rows */}
			<HoverCardContent className="w-68 border-0 bg-transparent p-0" collisionPadding={8} data-browser-native-overlay="true">
				<SessionPreviewCardAdapter onOpenPR={onOpenPR} session={session} />
			</HoverCardContent>
		</HoverCard>
	);
}

function reviewsTabVisible(session: WorkspaceSession | undefined): boolean {
	if (!session) return true;
	// Cloud PR facts are queried directly by CloudReviewsSection instead of
	// piggybacking on the local daemon workspace projection.
	if (session.cloud) return true;
	const prs = sortedPRs(session);
	// A worker that has not opened a PR yet shows where reviews will start; a
	// session whose PRs all merged or closed has nothing left to review.
	if (prs.length === 0) return session.workspaceId !== STANDALONE_WORKSPACE_ID;
	return prs.some((pr) => pr.state === "open" || pr.state === "draft");
}

const SummaryView = memo(function SummaryView({
	canOpenReviews,
	lead,
	onOpenArtifact,
	hostId,
	onOpenFiles,
	onOpenReviewFile,
	onOpenReviews,
	orchestrator,
	session,
	standaloneAgent = false,
}: {
	canOpenReviews: boolean;
	/** Drawn above the workers: a bot's details on its page. */
	lead?: ReactNode;
	onOpenArtifact?: (target: { feedback?: boolean; path: string }) => void;
	hostId?: string;
	onOpenFiles: () => void;
	/** Opens a file's diff at a line, for a review thread's "View in diff". */
	onOpenReviewFile?: (target: { line?: number; path: string }) => void;
	onOpenReviews: () => void;
	orchestrator: boolean;
	session: WorkspaceSession;
	standaloneAgent?: boolean;
}) {
	const { t } = useTranslation();
	const query = useSessionScmSummary(session.id, true, session.cloud?.orgId, session.cloud ? session.autoInjectCI === true : false, hostId);
	const linkedPRs = query.data?.linkedPrs ?? [];
	const projectQuery = useQuery({
		queryKey: hostId ? ["project", hostId, session.workspaceId] : ["project", session.workspaceId],
		enabled: linkedPRs.length > 0 && !session.cloud,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}", {
				params: { path: { id: session.workspaceId } },
			});
			if (error) throw error;
			return data?.status === "ok" && "repo" in data.project ? data.project : undefined;
		},
	});
	// A Cloud project's repositories come from the control plane: its own and
	// the additional ones its sessions check out.
	const { client: cloudClient, ready: cloudReady, baseUrl: cloudBaseUrl } = useCloudCp(Boolean(session.cloud));
	const cloudProjectQuery = useQuery({
		queryKey: ["cloud-project-repositories", cloudBaseUrl, session.cloud?.orgId ?? "", session.workspaceId],
		enabled: linkedPRs.length > 0 && Boolean(session.cloud) && cloudReady,
		staleTime: 60_000,
		queryFn: async () => {
			const { project } = await cloudClient.getProject(session.cloud!.orgId, session.workspaceId);
			const repos = (project.config as { repos?: CloudCpProjectRepo[] } | undefined)?.repos ?? [];
			return [project.repositoryUrl, ...repos.map((repo) => repo.url)];
		},
	});
	const projectRepositories = session.cloud ? cloudProjectQuery.data : projectRepositoryUrls(projectQuery.data);
	const prSummaries = sessionPRDisplaySummaries(session, query.data?.prs);
	const prCount = prSummaries.length + linkedPRs.length;
	const hasPRs = prCount > 0;
	const artifacts = sessionDeliverables(session);
	const hasArtifacts = artifacts.length > 0;
	const opensPR = hasPRs || session.outputType === "pr" || session.outputType === "pr_artifact";
	const prSectionTitle = prCount > 1 ? t("inspector.pullRequests", { count: prCount }) : opensPR ? t("inspector.pullRequest") : t("inspector.branch");
	const artifactSectionTitle = artifacts.length > 1
		? t("inspector.artifacts", { count: artifacts.length })
		: t("inspector.artifact");
	const branchPR = sessionBranchPR(session, prSummaries);
	const openPRNumber = branchPR?.number;
	const branch = session.branchState;
	const merged = prSummaries.some((pr) => {
		if (!branch || pr.state !== "merged" || !pr.headSha) return false;
		if (branch.remoteHead) return pr.headSha === branch.remoteHead;
		return !branchPR && !branch.remoteBranch && pr.headSha === branch.head && Boolean(branch.base) && pr.targetBranch === branch.base;
	});
	// One PR on screen: the one picked, else the PR the branch updates, else the
	// newest open one; with several, pills over the card pick another. Until a
	// pick, it follows the branch, which settles once the PR details load.
	const focusStore = `${hostId ?? ""}:${session.id}`;
	const [focusChoice, setFocusChoice] = useState<string | undefined>(() => prFocus.get(focusStore));
	const focusedPR = prSummaries.find((pr) => prFocusKey(pr) === focusChoice)
		?? branchPR
		?? sortSessionPRs(prSummaries)[0];
	const cloudFocusedPR = useCloudPRDetails(session.cloud ? focusedPR : undefined, session).pr;
	const focusPR = (pr: SessionPRSummary) => {
		prFocus.set(focusStore, prFocusKey(pr));
		setFocusChoice(prFocusKey(pr));
	};
	const focusedIsBranchPR = Boolean(branchPR && focusedPR && prFocusKey(focusedPR) === prFocusKey(branchPR));
	// Another PR of the session that conflicts: its card hands that to the agent.
	// A Cloud session has no local branch rows to plan from, so its focused PR,
	// the branch's own included, takes the same step; a guest leaves it to the owner.
	const conflictStepPR = session.cloud ? (session.cloud.shared ? undefined : focusedPR) : focusedIsBranchPR ? undefined : focusedPR;
	const otherPRConflict = useOtherPRConflictStep(session, hostId, conflictStepPR);
	// CI, review, and merge policies act on a PR. Standalone sessions, local or
	// a Cloud standalone agent, keep the row for Archive, except on a bot's page
	// (its details lead Summary): that session is the bot, and archiving it would end it.
	const scratchpadSession = (session.workspaceId === STANDALONE_WORKSPACE_ID || standaloneAgent) && lead === undefined;
	const stopEligible = canStopTurn(session);
	const agentsQuery = useAgentReadinessQuery(stopEligible, hostId);
	const stopTurn = stopEligible && agentsQuery.data?.agents.some((agent) => agent.id === session.provider && agent.canStopTurn) === true;
	// Stop turn needs no PR, so a busy worker without one still gets the section.
	const showSessionControls = hasPRs || scratchpadSession || stopTurn;
	// Cloud orchestrators list the workers they spawned; local orchestrators
	// have no parent/child model and every other session has no children.
	// A bot's page lists them under Sessions, in its own details.
	const showWorkers =
		session.kind === "orchestrator" && (session.cloud !== undefined || usePreviewData) && lead === undefined;
	// Reached through a share: this person sees the session's pull requests but
	// leaves managing them, and the session's policies, to its owner.
	const guest = session.cloud?.shared === true;
	return (
		<SessionInspectorSummaryView
			// Activity is hidden for now. To restore it, uncomment these two props:
			// activity={<ActivityTimeline hostId={hostId} prs={prSummaries} session={session} />}
			// activityTitle={t("inspector.activity")}
			footer={
				<>
					{lead === undefined ? <SessionAccountSummary session={session} hostId={hostId} /> : null}
					<ResumeAgentControl
						className="w-full"
						containerClassName="mt-3 border-t border-(--color-border-settings-input) pt-3"
						hostId={hostId}
						session={session}
					/>
				</>
			}
			artifactCards={
				hasArtifacts ? <ArtifactSummaryList artifacts={artifacts} onOpenArtifact={onOpenArtifact} session={session} /> : undefined
			}
			artifactTitle={hasArtifacts ? artifactSectionTitle : undefined}
			branch={orchestrator ? undefined : (
				<SessionBranchSummary
					conflictFiles={branchPR?.mergeability.conflictFiles?.map((file) => file.path)}
					openPRConflicting={branchPR?.mergeability.state === "conflicting"}
					hostId={hostId}
					onOpenFile={onOpenReviewFile}
					merged={merged}
					onOpenFiles={onOpenFiles}
					openPRNumber={openPRNumber}
					shippedHeadShas={prSummaries.filter((pr) => pr.state === "merged" || pr.state === "closed").map((pr) => pr.headSha)}
					pullRequests={hasPRs ? (work: BranchWork | undefined) => (
						<>
							{focusedPR ? (
								// One card, one PR; with several, pills over it pick which.
								<div className="flex min-w-0 flex-col rounded-lg border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-3 py-1" data-testid="pr-card">
									{prSummaries.length > 1 ? (
										<div className="pt-2 pb-1">
											<PRPills
												branchPR={branchPR}
												focused={focusedPR}
												onFocus={focusPR}
												prs={prSummaries}
												showRepository={prsSpanRepositories(prSummaries)}
											/>
										</div>
									) : null}
									<PRSummaryCard
										canOpenReviews={canOpenReviews}
										cloudOrgId={session.cloud?.orgId}
										elsewhere={branchPR && prFocusKey(focusedPR) !== prFocusKey(branchPR) ? (
											<BranchWorkElsewhere branchPR={branchPR} />
										) : undefined}
										guest={guest}
										hostId={hostId}
										key={prFocusKey(focusedPR)}
										layout="focus"
										onOpenReviews={onOpenReviews}
										pr={cloudFocusedPR ?? focusedPR}
										projectId={session.workspaceId}
										sessionId={session.id}
										showRepository={prsSpanRepositories(prSummaries)}
										work={focusedIsBranchPR && !session.cloud ? work : otherPRConflict ? { content: null, hasRows: false, git: otherPRConflict } : undefined}
									/>
								</div>
							) : null}
							{linkedPRs.map((pr) => <LinkedPRCard external={isExternalRepository(pr, projectRepositories)} key={pr.url} pr={pr} />)}
						</>
					) : null}
					session={session}
					title={prSectionTitle}
				/>
			)}
			completion={showSessionControls && !guest ? <SessionControls hostId={hostId} policies={hasPRs} scratchpad={scratchpadSession} session={session} stopTurn={stopTurn} /> : undefined}
			scripts={session.cloud ? <CloudScriptRunSections cloud={session.cloud} sessionId={session.id} /> : undefined}
			workers={<>{lead}{showWorkers ? <OrchestratorChildrenSection session={session} /> : <SessionForksSection session={session} />}</>}
		/>
	);
});

/**
 * The latest Setup and Cleanup runs, collapsed: a terminal session's agent
 * covers the startup loader once it starts, and Cleanup only runs after the
 * session is deleted, so this is where both stay reachable.
 */
function CloudScriptRunSections({ cloud, sessionId }: { cloud: NonNullable<WorkspaceSession["cloud"]>; sessionId: string }) {
	const { t } = useTranslation();
	const runs = useCloudScriptRuns(cloud.orgId, sessionId, { lifecycle: cloud });
	const setup = latestScriptRun(runs, "setup");
	const cleanup = latestScriptRun(runs, "cleanup");
	if (!setup && !cleanup) return null;
	return (
		<>
			{setup ? (
				<Section defaultOpen={false} surface={false} title={t("scriptRun.setup")}>
					<ScriptRunPanel run={setup} showTitle={false} />
				</Section>
			) : null}
			{cleanup ? (
				<Section defaultOpen={false} surface={false} title={t("scriptRun.cleanup")}>
					<ScriptRunPanel run={cleanup} showTitle={false} />
				</Section>
			) : null}
		</>
	);
}

const ReviewsView = memo(function ReviewsView({
	session,
	hostId,
	onOpenReviewFile,
	onOpenReviewerTerminal,
	onOpenReviewerChat,
	onWorkerMessageSent,
}: {
	session: WorkspaceSession;
	hostId?: string;
	onOpenReviewFile?: (target: { line?: number; path: string }) => void;
	onOpenReviewerTerminal?: OpenReviewerTerminal;
	onOpenReviewerChat?: (reviewId: string) => void;
	onWorkerMessageSent?: () => void;
}) {
	return (
		<div className="flex min-h-full flex-1 flex-col" role="tabpanel">
			<ReviewsSection hostId={hostId} onOpenReviewFile={onOpenReviewFile} onOpenReviewerTerminal={onOpenReviewerTerminal} onOpenReviewerChat={onOpenReviewerChat} onWorkerMessageSent={onWorkerMessageSent} session={session} />
		</div>
	);
});

function projectRepositoryUrls(project: components["schemas"]["Project"] | undefined): Array<string | undefined> | undefined {
	if (!project) return undefined;
	return [project.repo, project.config?.canonicalRepoURL, ...(project.workspaceRepos?.map((repo) => repo.repo) ?? [])];
}

function isExternalRepository(pr: SessionPRReference, repositories: Array<string | null | undefined> | undefined): boolean {
	if (!repositories) return false;
	const identities = repositories.flatMap((repository) => {
		if (!repository) return [];
		try {
			const url = new URL(repository.replace(/^git@([^:]+):/, "ssh://git@$1/"));
			return [`${url.hostname.toLowerCase()}/${url.pathname.replace(/^\/|\/$|\.git$/g, "").toLowerCase()}`];
		} catch {
			return [];
		}
	});
	return identities.length > 0 && !identities.includes(`${pr.host.toLowerCase()}/${pr.repo.toLowerCase()}`);
}

function LinkedPRCard({ external, pr }: { external: boolean; pr: SessionPRReference }) {
	const { t } = useTranslation();
	return (
		<article className="min-w-0 w-full rounded-lg border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-3 py-2.5">
			<div className="flex min-w-0 items-center justify-between gap-2">
				<ProductExternalLink className="inline-flex min-w-0 items-center gap-1 font-mono text-xs font-medium text-settings-label underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60" href={pr.url}>
					<GitPullRequest className="size-icon-sm shrink-0" aria-hidden="true" />
					<span className="truncate">{pr.host}/{pr.repo} {pr.provider === "gitlab" ? "MR" : "PR"} #{pr.number}</span>
					<ArrowUpRight aria-hidden="true" className="size-icon-xs shrink-0" />
				</ProductExternalLink>
				<CopyButton compact label={t("link.copy")} text={pr.url} />
			</div>
			<div className="mt-1.5 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1 text-xs text-settings-muted">
					<span>{t("inspector.reportedByWorker")}</span>
					<Tooltip>
						<TooltipTrigger asChild>
							<Pressable aria-label={t("inspector.linkedPRInfo")} className="inline-flex size-5 shrink-0 items-center justify-center rounded-full hover:bg-muted hover:text-foreground">
								<Info aria-hidden="true" className="size-icon-xs" />
							</Pressable>
						</TooltipTrigger>
						<TooltipContent className="max-w-72 leading-normal text-pretty">{t("inspector.linkedPRInfo")}</TooltipContent>
					</Tooltip>
				</div>
				{external ? <span className="shrink-0 rounded-full border border-(--color-border-settings-input) px-1.5 py-0.5 text-caption leading-none text-settings-muted">{t("inspector.externalRepository")}</span> : null}
			</div>
		</article>
	);
}

function AutoInjectCIPolicyControl({ session, hostId, compact = false }: { session: WorkspaceSession; hostId?: string; compact?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const workspaceKey = workspaceQueryKeyForHost(hostId);
	const { client: cloudClient } = useCloudCp();
	const [enabled, setEnabled] = useState(session.autoInjectCI ?? true);
	useEffect(() => {
		setEnabled(session.autoInjectCI ?? true);
	}, [hostId, session.id, session.autoInjectCI]);
	const save = useMutation({
		mutationFn: async (autoInjectCI: boolean) => {
			if (usePreviewData) return;
			if (session.cloud) {
				await cloudClient.setSessionAutoInjectCI(session.cloud.orgId, session.id, autoInjectCI);
				return;
			}
			const { error, response } = await clientForSessionHost(hostId).PATCH("/api/v1/sessions/{sessionId}/auto-inject-ci", {
				params: { path: { sessionId: session.id } },
				body: { autoInjectCI },
			});
			if (error) throw apiErrorException(error, t("inspector.ci.autoInjectError", { status: response.status }));
		},
		onMutate: async (autoInjectCI) => {
			await queryClient.cancelQueries({ queryKey: workspaceKey });
			const previous = queryClient.getQueryData<WorkspaceSummary[]>(workspaceKey);
			queryClient.setQueryData<WorkspaceSummary[]>(workspaceKey, (current) =>
				updateSessionAutoInjectCI(current, session.id, autoInjectCI),
			);
			return { previous };
		},
		onError: (_error, _next, context) => {
			setEnabled(session.autoInjectCI ?? true);
			if (context?.previous) queryClient.setQueryData(workspaceKey, context.previous);
		},
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: workspaceKey });
		},
	});
	const error = save.error instanceof Error ? save.error.message : null;

	return (
		<>
			<InspectorPolicyRow
				checked={enabled}
				description={t("inspector.ci.autoInjectDescription")}
				disabled={save.isPending}
				id={`auto-inject-ci-${sessionUiKey(session.id, hostId)}`}
				label={t(compact ? "inspector.ci.autoInjectShort" : "inspector.ci.autoInject")}
				onCheckedChange={(next) => {
					setEnabled(next);
					save.mutate(next);
				}}
				tooltipClassName="max-w-64"
			/>
			{error ? (
				<p className="mt-1 text-xs leading-normal text-error" role="status">
					{error}
				</p>
			) : null}
		</>
	);
}

function AutoInjectReviewPolicyControl({ session, hostId, compact = false }: { session: WorkspaceSession; hostId?: string; compact?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const workspaceKey = workspaceQueryKeyForHost(hostId);
	const { client: cloudClient } = useCloudCp();
	const [enabled, setEnabled] = useState(session.autoInjectReview ?? true);
	useEffect(() => {
		setEnabled(session.autoInjectReview ?? true);
	}, [hostId, session.id, session.autoInjectReview]);
	const save = useMutation({
		mutationFn: async (autoInjectReview: boolean) => {
			if (usePreviewData) return;
			if (session.cloud) {
				await cloudClient.setSessionAutoInjectReview(session.cloud.orgId, session.id, autoInjectReview);
				return;
			}
			const { error } = await clientForSessionHost(hostId).PATCH("/api/v1/sessions/{sessionId}/auto-inject-review", {
				params: { path: { sessionId: session.id } },
				body: { autoInjectReview },
			});
			if (error) throw apiErrorException(error, t("inspector.review.autoInjectError"));
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: workspaceKey });
		},
		onError: () => {
			setEnabled(session.autoInjectReview ?? true);
		},
	});
	const error = save.error instanceof Error ? save.error.message : null;

	return (
		<>
			<InspectorPolicyRow
				checked={enabled}
				description={t("inspector.review.autoInjectDescription")}
				disabled={save.isPending}
				id={`auto-inject-review-${sessionUiKey(session.id, hostId)}`}
				label={t(compact ? "inspector.review.autoInjectShort" : "inspector.review.autoInject")}
				onCheckedChange={(next) => {
					setEnabled(next);
					save.mutate(next);
				}}
				tooltipClassName="max-w-60"
			/>
			{error ? (
				<p className="mt-1 text-xs leading-normal text-error" role="status">
					{error}
				</p>
			) : null}
		</>
	);
}

function PRSettingsHint({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { t } = useTranslation();
	const seen = useUiStore((state) => state.prSettingsHintSeen);
	const markSeen = useUiStore((state) => state.markPrSettingsHintSeen);
	const openProjectSettings = useUiStore((state) => state.openProjectSettings);
	if (seen || skipIntroScreens) return null;
	return (
		<div className="my-1 rounded-md bg-muted px-3 pt-2 pb-1" data-testid="pr-settings-hint" role="note">
			<p className="text-xs leading-normal text-muted-foreground">{t("inspector.prSettingsHint")}</p>
			<div className="-ms-2 mt-1 flex items-center gap-1">
				<Button
					size="sm"
					type="button"
					variant="quiet"
					onClick={() => openProjectSettings(session.workspaceId, session.cloud ? { cloudOrgId: session.cloud.orgId } : { hostId })}
				>
					{t("inspector.prSettingsHintSettings")}
				</Button>
				<Button size="sm" type="button" variant="quiet" onClick={markSeen}>
					{t("inspector.prSettingsHintDismiss")}
				</Button>
			</div>
		</div>
	);
}

function updateSessionAutoInjectCI(
	workspaces: WorkspaceSummary[] | undefined,
	sessionId: string,
	autoInjectCI: boolean,
): WorkspaceSummary[] | undefined {
	return workspaces?.map((workspace) => ({
		...workspace,
		sessions: workspace.sessions.map((candidate) =>
			candidate.id === sessionId ? { ...candidate, autoInjectCI } : candidate,
		),
	}));
}

function canStopTurn(session: WorkspaceSession): boolean {
	return !session.isTerminated && !session.cloud && session.mode !== "chat" && session.activity?.state === "active";
}

type SessionControlsFrame = ComponentType<{ title: string; children: ReactNode }>;

/** The session's controls without Summary: the V2 card's Session controls, in its own frame. */
export function QuickSessionControls({ session, hostId, frame }: { session: WorkspaceSession; hostId?: string; frame: SessionControlsFrame }) {
	const policies = sortedPRs(session).length > 0;
	const scratchpad = session.workspaceId === STANDALONE_WORKSPACE_ID;
	const stopEligible = canStopTurn(session);
	const agentsQuery = useAgentReadinessQuery(stopEligible, hostId);
	const stopTurn = stopEligible && agentsQuery.data?.agents.some((agent) => agent.id === session.provider && agent.canStopTurn) === true;
	if (session.cloud?.shared === true || session.isTerminated === true || !(policies || scratchpad || stopTurn)) return null;
	return <SessionControls compact frame={frame} hostId={hostId} policies={policies} scratchpad={scratchpad} session={session} stopTurn={stopTurn} />;
}

function SessionControls({ session, hostId, policies, scratchpad, stopTurn, compact = false, frame: Frame = Section }: { session: WorkspaceSession; hostId?: string; policies: boolean; scratchpad: boolean; stopTurn: boolean; compact?: boolean; frame?: SessionControlsFrame }) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const workspaceKey = workspaceQueryKeyForHost(hostId);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [stoppedTurn, setStoppedTurn] = useState<string>();
	const turnKey = JSON.stringify([hostId, session.id, session.activity?.state, session.activity?.lastActivityAt, session.lastUserMessageAt, session.lastInteractionAt]);
	const terminate = useTerminateSession();
	const { client: cloudClient } = useCloudCp();
	// The Settings switch reaches only this computer's daemon, so a session on a
	// remote host or in Cloud keeps its own switch.
	const ownMergePolicy = Boolean(session.cloud) || Boolean(hostId && hostId !== LOCAL_HOST);
	const policy = useMutation({
		mutationFn: async (terminateOnPrMerge: boolean) => {
			if (usePreviewData) return;
			if (session.cloud) {
				await cloudClient.setSessionMergePolicy(session.cloud.orgId, session.id, terminateOnPrMerge);
				return;
			}
			const { error, response } = await clientForSessionHost(hostId).PATCH("/api/v1/sessions/{sessionId}/merge-policy", {
				params: { path: { sessionId: session.id } },
				body: { terminateOnPrMerge },
			});
			if (error) throw apiErrorException(error, `Failed to update merge policy (${response.status})`);
		},
		onMutate: async (terminateOnPrMerge) => {
			await queryClient.cancelQueries({ queryKey: workspaceKey });
			const previous = queryClient.getQueryData<WorkspaceSummary[]>(workspaceKey);
			queryClient.setQueryData<WorkspaceSummary[]>(workspaceKey, (current) =>
				updateSessionMergePolicy(current, session.id, terminateOnPrMerge),
			);
			return { previous };
		},
		onError: (_error, _next, context) => {
			if (context?.previous) queryClient.setQueryData(workspaceKey, context.previous);
		},
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: workspaceKey });
		},
	});
	const policyError = policy.error instanceof Error ? policy.error.message : null;
	const interrupt = useMutation({
		mutationFn: async (_turn: string) => {
			if (usePreviewData) return;
			const { error, response } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/stop-turn",
				{ params: { path: { sessionId: session.id } } },
			);
			if (error?.code === "SESSION_TURN_STOP_PENDING") return;
			if (error) throw apiErrorException(error, `Unable to stop turn (${response.status})`);
		},
		onSuccess: (_data, turn) => {
			noteSessionStopRequested(session.id);
			setStoppedTurn(turn);
		},
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: workspaceKey });
		},
	});
	const canTerminateNow = session.status === "merged";
	// Its project has no board to return to, and no policies apart from Archive.
	const isStandaloneSession = scratchpad;

	const confirmTermination = ({ deleteArtifacts }: SessionArchiveChoice) => {
		const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceKey) ?? [];
		const workspace = workspaces.find((w) => w.id === session.workspaceId);
		const nextNav = resolveNextNavigationAfterSessionKill(workspace, session.id);
		
		setConfirmOpen(false);
		terminate.mutate(hostId ? { ...session, hostId, deleteArtifacts } : { ...session, deleteArtifacts });
		
		if (nextNav.target === "session") {
			void navigate(sessionNavigateTarget(session.workspaceId, nextNav.sessionId, hostId));
		} else {
			if (isStandaloneSession) {
				void navigate({ to: "/" });
				return;
			}
			void navigate(projectNavigateTarget(session.workspaceId, hostId));
		}
	};

	if (session.isTerminated === true) return null;

	const terminateAction = (
		<div className="flex items-center justify-between gap-3 py-1">
			<span className="min-w-0 text-sm text-settings-label">{t("inspector.archiveShort")}</span>
			<span className="inline-flex">
				<SessionArchiveDialog
					onConfirm={confirmTermination}
					onOpenChange={setConfirmOpen}
					open={confirmOpen}
					session={session}
					trigger={
						<Button
							aria-label={t(workerLabels ? "worker.archive" : "inspector.archive")}
							size="icon-sm"
							variant="quiet"
							onClick={() => {
								clearTerminateSessionState(queryClient, session.id, hostId);
								// Always open the confirm; the modal owns its own dismissal.
								setConfirmOpen(true);
							}}
							type="button"
						>
							<Archive className="size-icon-sm" aria-hidden="true" />
						</Button>
					}
				/>
			</span>
		</div>
	);
	const interruptAction = stopTurn ? (
		<div className="py-1">
			<div className="flex items-center justify-between gap-3">
				<span className="text-xs font-medium text-settings-label">{t("inspector.currentTurn")}</span>
				<Button loading={interrupt.isPending} loadingLabel={t("inspector.stoppingTurn")} disabled={stoppedTurn === turnKey} onClick={() => interrupt.mutate(turnKey)} size="sm" type="button" variant="outline">
					{stoppedTurn === turnKey ? t("inspector.stopRequested") : t("inspector.stopTurn")}
				</Button>
			</div>
			{interrupt.error ? <p className="mt-1 text-caption text-error" role="alert">{interrupt.error.message}</p> : null}
		</div>
	) : null;

	if (isStandaloneSession) {
		return (
			<Frame title={t(workerLabels ? "worker.actions" : "inspector.sessionControls")}>
				{interruptAction}
				{terminateAction}
			</Frame>
		);
	}

	if (!policies) {
		return <Frame title={t(workerLabels ? "worker.actions" : "inspector.sessionControls")}>{interruptAction}</Frame>;
	}

	return (
		<Frame title={t(workerLabels ? "worker.actions" : "inspector.sessionControls")}>
			{interruptAction}
			<AutoInjectCIPolicyControl compact={compact} hostId={hostId} session={session} />
			<AutoInjectReviewPolicyControl compact={compact} hostId={hostId} session={session} />
			<PRSettingsHint hostId={hostId} session={session} />
			{session.kind === "orchestrator" ? null : canTerminateNow ? (
				terminateAction
			) : ownMergePolicy ? (
				<>
					<InspectorPolicyRow
						ariaLabel={t(workerLabels ? "inspector.terminateOnMergeShort" : "inspector.terminateOnMerge")}
						checked={Boolean(session.terminateOnPrMerge)}
						description={t(workerLabels ? "worker.mergeHint" : "inspector.terminateOnMergeDescription")}
						disabled={policy.isPending}
						id={`merge-policy-${sessionUiKey(session.id, hostId)}`}
						label={t("inspector.terminateOnMergeShort")}
						onCheckedChange={(checked) => policy.mutate(checked)}
						tooltipClassName="max-w-60"
					/>
					{policyError ? (
						<p className="mt-1 text-xs leading-normal text-error" role="status">
							{policyError}
						</p>
					) : null}
				</>
			) : null}
		</Frame>
	);
}

function updateSessionMergePolicy(
	workspaces: WorkspaceSummary[] | undefined,
	sessionId: string,
	terminateOnPrMerge: boolean,
): WorkspaceSummary[] | undefined {
	return workspaces?.map((workspace) => ({
		...workspace,
		sessions: workspace.sessions.map((candidate) =>
			candidate.id === sessionId ? { ...candidate, terminateOnPrMerge } : candidate,
		),
	}));
}

/** The PR each session's card shows, once the person picked one; outlives the card's unmount. */
const prFocus = new Map<string, string>();

/** Forgets every remembered PR choice; for tests. */
export function resetPRFocus() {
	prFocus.clear();
}

/** Under a PR that is not the branch's: the git rows and actions belong to the PR the branch updates. */
function BranchWorkElsewhere({ branchPR }: { branchPR: SessionPRSummary }) {
	const { t } = useTranslation();
	return (
		<p className="m-0 border-t border-(--color-border-settings-input) pt-2 pb-2 text-xs text-passive" data-testid="branch-work-elsewhere">
			{t("pr.others.branchOn", { number: branchPR.number })}
		</p>
	);
}

export function PRSummaryCard({
	elsewhere,
	hostId,
	cloudOrgId,
	guest = false,
	pr,
	projectId,
	liveSessionId,
	sessionId,
	layout = "card",
	showRepository = false,
	work,
}: {
	/** Opens the Reviews tab; the classic card links to it from its review row. */
	canOpenReviews: boolean;
	/** In focus without the branch's work: where that work is instead. */
	elsewhere?: ReactNode;
	hostId?: string;
	cloudOrgId?: string;
	/** Reached through a share: this person asks the project's owner to merge. */
	guest?: boolean;
	onOpenReviews: () => void;
	pr: SessionPRSummary;
	/** The cloud project, for a guest's merge requests. */
	projectId?: string;
	/** The session on screen, whose live stream says when merge requests change; the card's own by default. */
	liveSessionId?: string;
	sessionId: string;
	/** "focus" is the inspector's one PR at a time, under a header row; "card" stands alone. */
	layout?: "card" | "focus";
	/** Label the card with its repository: the session has PRs on several. */
	showRepository?: boolean;
	/** The branch rows and git action, when new commits land on this PR. */
	work?: BranchWork;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const workspaceKey = workspaceQueryKeyForHost(hostId);
	const { client: cloudClient, baseUrl: cloudBaseUrl } = useCloudCp();
	usePRNoChecksClock([pr]);
	const noChecks = prHasNoChecks(pr);
	// Labels, reviewers and checks on the card come from the PR's details.
	usePRDetailsLoad(pr, sessionId, hostId, !cloudOrgId);
	const presentation = prCardPresentation(pr, { noChecks });
	const canMerge = prCanMerge(pr, { noChecks }) && Boolean(pr.url && pr.headSha);
	const mergeOutsideAO = cloudMergeOutsideAO(pr, canMerge, cloudOrgId);
	const mergePr = useMutation({
		// Cloud sessions merge from here; a local session merges from its action button.
		mutationFn: async () => {
			if (usePreviewData || !cloudOrgId) return;
			await cloudClient.mergePullRequest(cloudOrgId, sessionId, pr.number, pr.url, pr.headSha);
		},
		onSuccess: () => Promise.all([
			queryClient.invalidateQueries({ queryKey: ["cloud-session-scm-summary", cloudBaseUrl, cloudOrgId, sessionId] }),
			queryClient.invalidateQueries({ queryKey: workspaceKey }),
		]),
		// A refused merge can change what the card offers: the control plane
		// records who may merge when GitHub refuses, and the PR may have moved.
		onError: () => queryClient.invalidateQueries({ queryKey: ["cloud-session-scm-summary", cloudBaseUrl, cloudOrgId, sessionId] }),
	});
	const asksToMerge = guest && Boolean(cloudOrgId);
	const mergeRequests = useProjectMergeRequests(cloudOrgId, projectId, asksToMerge, liveSessionId ?? sessionId);
	const mergeRequestActions = useMergeRequestActions(cloudOrgId, projectId);
	const pendingRequest = pendingMergeRequestFor(mergeRequests.data, pr.url);
	const requestMerge = mergeRequestActions.request;
	const mergeFailure = asksToMerge ? requestMerge.error : mergePr.error;
	const mergeError = mergeFailure instanceof Error ? mergeFailure.message : null;
	const viewModel: InspectorPullRequest = {
		...pr,
		card: presentation,
		href: prBrowserUrl(pr),
		stateLabel: t(prStateLabelKeys[pr.state]),
		// The provider's count, once the PR's details are read; the branch rows count local commits.
		commitCount: prCommitCount(pr),
		repositoryLabel: showRepository ? pr.repo || prRepositoryFromUrl(pr.htmlUrl || pr.url) : undefined,
	};
	const cardView = (
		<InspectorPullRequestCardView
			compact
			countNounLabel={(count, noun) => `${count} ${t(prNounKeys[noun], { count })}`}
			headerless={layout === "focus"}
			// The commits row under this card states the same diff: say it once, there.
			hideDiffCounts={layout === "focus" && Boolean(work?.diff && work.diff.additions === pr.additions && work.diff.deletions === pr.deletions)}
			externalIcon={<ArrowUpRight aria-hidden="true" className="size-icon-xs shrink-0" strokeWidth={2} />}
			externalLink={ProductExternalLink}
			mergeAction={
				mergeOutsideAO ? mergeOutsideAO : canMerge && asksToMerge ? (
					<Button
						loading={requestMerge.isPending} loadingLabel={t("browser.sending")}
						aria-label={t("pr.merge.requestFor", { number: pr.number })}
						className="gap-1 px-2"
						disabled={Boolean(pendingRequest)}
						onClick={() => requestMerge.mutate({ sessionId, number: pr.number, prUrl: pr.url })}
						size="sm"
						type="button"
						variant="secondary"
						data-request-merge
					>
						<GitMerge className="size-icon-sm" aria-hidden="true" />
						{pendingRequest ? t("pr.merge.requested") : t("pr.merge.request")}
					</Button>
				) : !cloudOrgId && !guest ? (
					// A local session acts from the one action button at the card's foot.
					undefined
				) : canMerge ? (
					<Button
						aria-label={t("pr.merge.actionFor", { number: pr.number })}
						className="gap-1 px-2 text-on-foreground [--button-color:var(--color-success)]"
						loading={mergePr.isPending} loadingLabel={t("pr.merge.merging")}
						onClick={() => mergePr.mutate()}
						size="sm"
						type="button"
					>
						<GitMerge className="size-icon-sm" aria-hidden="true" />
						{t("pr.merge.action")}
					</Button>
				) : undefined
			}
			mergeError={mergeError}
			statusNotice={cloudMaintainerMergeNotice(pr, cloudOrgId)}
			openLabel={t("inspector.openPR", { number: pr.number })}
			openedViaLabel={t("pr.openedVia")}
			pr={viewModel}
			pullRequestIcon={<GitPullRequest className="size-icon-sm shrink-0" aria-hidden="true" />}
			details={<PRLabels pr={pr} />}
			readinessDetails={{
				...(listedChecks(pr).checks.length > 0 ? { ci: <PRChecksGroups pr={pr} /> } : {}),
				...(pr.mergeability.state === "conflicting" ? { merge: <PRConflictFiles pr={pr} /> } : {}),
			}}
		/>
	);
	if (layout === "card") return cardView;
	const state = prStateIcon[pr.state];
	// A PR, local or Cloud, opens in its own tab: description, conversation and checks.
	const opensTab = Boolean(pr.url);
	const titleLabel = (
		<>
			{/* The chips above name the repository in full on hover; here its short name leaves room for the title. */}
			<span className="font-medium">{viewModel.repositoryLabel ? `${prRepositoryShortName(viewModel.repositoryLabel)} ` : ""}PR #{pr.number}</span>
			{pr.title ? <span> {pr.title}</span> : null}
			{/* The icon carries the state; keep it for screen readers. */}
			<span className="sr-only"> {viewModel.stateLabel}</span>
		</>
	);
	// The logo says this one leaves for GitHub; the row itself stays in the app.
	const providerLink = (
		<InfoRowLink
			ariaLabel={t("inspector.openPR", { number: pr.number })}
			href={viewModel.href}
			icon={pr.provider === "github" ? <GitHubIcon className="size-icon-sm shrink-0 text-passive" /> : undefined}
		/>
	);
	// A local PR's tab has Open on GitHub, so its title takes the row's full width;
	// where the title can't open a tab (AO Cloud, a guest), the logo still links out.
	const action = opensTab ? undefined : providerLink;
	return (
		<section className="flex min-w-0 flex-col py-1" data-testid="pr-focus">
			{/* The title opens the PR's tab, where its description already is. Dragged onto a chat, it is the PR's chip. */}
			<div className="min-w-0" {...(pr.url ? pullRequestDragProps(pr.url) : {})}>
				{opensTab ? (
					<InfoRowLabelButton
						action={action}
						icon={state.icon}
						iconClassName={state.className}
						label={titleLabel}
						onClick={(event) => {
							// ⌘-click (Ctrl-click off macOS) opens it on its provider, as a link would.
							if (isMacPlatform() ? event.metaKey : event.ctrlKey) void aoBridge.app.openExternal(viewModel.href).catch(() => undefined);
							else openPR(sessionUiKey(sessionId, hostId), pr.url);
						}}
						title={pr.title}
					/>
				) : (
					<InfoRow action={action} icon={state.icon} iconClassName={state.className} label={titleLabel} title={pr.title} />
				)}
			</div>
			{cardView}
			{work?.hasRows ? (
				<div className="flex min-w-0 flex-col border-t border-(--color-border-settings-input) pt-2 pb-1">{work.content}</div>
			) : elsewhere}
			{/* One button for everything on this PR, at the foot of its card: the branch's next git step, then the PR's own. */}
			{!cloudOrgId && !guest && pr.state !== "merged" ? (
				<div className={cn("pt-2 pb-2", !work?.hasRows && !elsewhere && "border-t border-(--color-border-settings-input)")}>
					<PRActionButton canMerge={canMerge} git={work?.git} hostId={hostId} pr={pr} sessionId={sessionId} />
				</div>
			) : cloudOrgId && !guest && pr.state !== "merged" && work?.git ? (
				<div className={cn("pt-2 pb-2", !work.hasRows && !elsewhere && "border-t border-(--color-border-settings-input)")}>
					<CloudPRGitStepButton git={work.git} />
				</div>
			) : null}
		</section>
	);
}

/**
 * A Cloud PR's merge control when AO can't merge it as the person (its
 * mergeAccess): "Merge on GitHub" once it is ready, or, without write access,
 * a note that a maintainer has to merge it while it is open. Undefined when
 * Merge works as usual, as on every local PR.
 */
function cloudMergeOutsideAO(pr: SessionPRSummary, canMerge: boolean, cloudOrgId?: string): ReactNode {
	if (!cloudOrgId) return undefined;
	const route = prMergeRoute(pr);
	if (route === "maintainer" && pr.state === "open") return <PRMergeOutsideAO pr={pr} route="maintainer" />;
	if (route === "github" && canMerge) return <PRMergeOutsideAO pr={pr} route="github" />;
	return undefined;
}

/** Why an open Cloud PR's merge is a maintainer's: the line under its merge status. */
function cloudMaintainerMergeNotice(pr: SessionPRSummary, cloudOrgId?: string): ReactNode {
	return cloudOrgId && pr.state === "open" && prMergeRoute(pr) === "maintainer" ? <PRMaintainerMergeNotice pr={pr} /> : undefined;
}

/** The row holds as many previews as fit at this width or wider, up to the maximum. */
const ARTIFACT_PREVIEW_MIN_WIDTH = 88;
const ARTIFACT_PREVIEW_GAP = 8;
const ARTIFACT_PREVIEW_MAX = 4;
const ARTIFACT_ROWS_COLLAPSED = 3;

/**
 * The Summary's artifacts: previews of the most recently updated ones, as many
 * as fit the width, then the rest by name. Each opens its file in the
 * inspector's Artifacts tab.
 */
function ArtifactSummaryList({
	artifacts,
	onOpenArtifact,
	session,
}: {
	artifacts: SessionArtifact[];
	onOpenArtifact?: (target: { feedback?: boolean; path: string }) => void;
	session: WorkspaceSession;
}) {
	// Off while the inspector is closed, so hidden pages and PDFs unload. Read
	// here, not passed down, so opening or closing the rail re-renders only the
	// previews and not the whole Summary (its PR cards are a large tree).
	const previewLive = useContext(InspectorPanelVisibleContext);
	const { t } = useTranslation();
	// Who each published file's link opens for, marked as on the Artifacts page.
	const shareAccess = useReconciledShareLinks();
	const container = useRef<HTMLDivElement>(null);
	const [columns, setColumns] = useState(3);
	const [expanded, setExpanded] = useState(false);
	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;
		const measure = (width: number) => {
			if (width <= 0) return;
			const fit = Math.floor((width + ARTIFACT_PREVIEW_GAP) / (ARTIFACT_PREVIEW_MIN_WIDTH + ARTIFACT_PREVIEW_GAP));
			setColumns(Math.min(ARTIFACT_PREVIEW_MAX, Math.max(1, fit)));
		};
		measure(element.getBoundingClientRect().width);
		const observer = new ResizeObserver(([entry]) => {
			if (entry) measure(entry.contentRect.width);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [previewLive]);
	const previews = artifacts.slice(0, columns);
	const rest = artifacts.slice(columns);
	const rows = expanded ? rest : rest.slice(0, ARTIFACT_ROWS_COLLAPSED);
	return (
		<div className="flex min-w-0 flex-col" ref={container}>
			<div className="grid" style={{ gap: ARTIFACT_PREVIEW_GAP, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
				{previews.map((artifact) => (
					<ArtifactPreviewTile artifact={artifact} key={artifact.path} onOpenArtifact={onOpenArtifact} previewLive={previewLive} session={session} shareAccess={shareAccess} />
				))}
			</div>
			{rest.length > 0 ? (
				<ul className="mt-2 flex min-w-0 flex-col border-t border-border pt-1">
					{rows.map((artifact) => (
						<li key={artifact.path}>
							<ArtifactSummaryRow artifact={artifact} onOpenArtifact={onOpenArtifact} shareAccess={shareAccess} />
						</li>
					))}
					{rest.length > ARTIFACT_ROWS_COLLAPSED ? (
						<li>
							<Pressable
								aria-expanded={expanded}
								className="flex min-h-8 w-full min-w-0 items-center rounded-md px-1 text-sm text-muted-foreground transition-colors hover:bg-interactive-hover focus-visible:bg-interactive-hover focus-visible:ring-1 focus-visible:ring-ring"
								onClick={() => setExpanded((current) => !current)}
							>
								{t(expanded ? "inspector.showLess" : "inspector.showMore")}
							</Pressable>
						</li>
					) : null}
				</ul>
			) : null}
		</div>
	);
}

/** One Summary preview: a small thumbnail with the file's name, how it is shared and last update. */
function ArtifactPreviewTile({
	artifact,
	onOpenArtifact,
	previewLive,
	session,
	shareAccess,
}: {
	artifact: SessionArtifact;
	onOpenArtifact?: (target: { feedback?: boolean; path: string }) => void;
	previewLive: boolean;
	session: WorkspaceSession;
	shareAccess: ShareAccessByUrl;
}) {
	const { t } = useTranslation();
	const row: ArtifactRow = { ...artifact, sessionId: session.id, sessionTitle: session.title ?? "", cloud: session.cloud, hostId: session.hostId, shareAccess: artifact.shareUrl ? shareAccess.get(artifact.shareUrl) ?? artifact.shareAccess : undefined };
	return (
		<Pressable
			className="group flex min-w-0 flex-col gap-1.5 rounded-md focus-visible:ring-1 focus-visible:ring-ring"
			onClick={() => onOpenArtifact?.({ path: artifact.path })}
			title={artifact.path}
		>
			<span className="relative block aspect-[5/4] overflow-hidden rounded-md bg-[var(--solid-muted,var(--muted))] ring-1 ring-border transition-shadow group-hover:ring-foreground/20 group-focus-visible:ring-foreground/20">
				<ArtifactTileThumbnail key={`${row.rawUrl}:${row.inlineUrl}:${row.updatedAt}`} previewLive={previewLive} row={row} />
			</span>
			<span className="flex min-w-0 flex-col">
				<span className="truncate text-caption font-medium leading-4 text-foreground">{artifactTitle(artifact.name)}</span>
				<span className="flex min-w-0 items-center gap-1">
					<ArtifactShareMark row={row} iconClassName="size-3" />
					<span className="truncate text-caption leading-4 text-passive">
						{artifactTypeLabel(t, artifact)}
						{artifact.updatedAt ? (
							<>
								{" · "}
								<time className="tabular-nums" dateTime={artifact.updatedAt} title={new Date(artifact.updatedAt).toLocaleString()}>
									{formatTimeCompact(artifact.updatedAt)}
								</time>
							</>
						) : null}
					</span>
				</span>
			</span>
		</Pressable>
	);
}

/** One Summary row: icon, name, how it is shared and last update. */
function ArtifactSummaryRow({
	artifact,
	onOpenArtifact,
	shareAccess,
}: {
	artifact: SessionArtifact;
	onOpenArtifact?: (target: { feedback?: boolean; path: string }) => void;
	shareAccess: ShareAccessByUrl;
}) {
	const { t } = useTranslation();
	const KindIcon = artifactFileIcon(artifact);
	return (
		<Pressable
			className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-1 text-sm transition-colors hover:bg-interactive-hover focus-visible:bg-interactive-hover focus-visible:ring-1 focus-visible:ring-ring"
			onClick={() => onOpenArtifact?.({ path: artifact.path })}
			title={artifact.path}
		>
			<KindIcon aria-hidden="true" className="size-icon-sm shrink-0 text-settings-muted" />
			<span className="min-w-0 flex-1 truncate">{artifactTitle(artifact.name)}</span>
			<span className="shrink-0 text-caption text-settings-muted">{artifactTypeLabel(t, artifact)}</span>
			<ArtifactShareMark row={{ shareUrl: artifact.shareUrl, shareAccess: artifact.shareUrl ? shareAccess.get(artifact.shareUrl) ?? artifact.shareAccess : undefined }} iconClassName="size-icon-sm" />
			{artifact.updatedAt ? (
				<time
					className="shrink-0 text-caption tabular-nums text-settings-muted"
					dateTime={artifact.updatedAt}
					title={new Date(artifact.updatedAt).toLocaleString()}
				>
					{formatTimeCompact(artifact.updatedAt)}
				</time>
			) : null}
		</Pressable>
	);
}

type SortableTimelineEvent = InspectorTimelineEvent & { sortTime: number };

// ponytail: newest 5 commits only; a "show all" control when long sessions need it.
const TIMELINE_COMMIT_LIMIT = 5;

export function ActivityTimeline({ hostId, prs, session }: { hostId?: string; prs: SessionPRSummary[]; session: WorkspaceSession }) {
	// Keyed on the daemon's commit count, not the shared history query that every
	// file edit invalidates, so only a new commit refetches. Cloud sends no count.
	const filesHostId = sessionHostId(session, hostId);
	const filesReady = useSessionFilesReady(session);
	const cloudVersion = useCachedQueryData<{ workspaceVersion?: string }>(sessionWorkspaceFilesQueryKey(session.id, filesHostId), Boolean(session.cloud))?.workspaceVersion;
	const history = useQuery({
		queryKey: ["session-activity-commits", filesHostId ?? "", session.id, session.cloud ? cloudVersion : session.branchState?.commits ?? 0],
		queryFn: sessionWorkspaceHistoryQueryOptions(session.id, undefined, filesHostId).queryFn,
		staleTime: Infinity,
		placeholderData: (previous) => previous,
		enabled: session.kind !== "orchestrator" && filesReady,
	});
	const commits = history.data?.commits;
	const events: SortableTimelineEvent[] = [];
	const pushEvent = (event: InspectorTimelineEvent, timestamp?: string | null) => {
		events.push({ ...event, sortTime: timelineSortTime(timestamp) });
	};
	const createdAt = session.createdAt ?? session.updatedAt;
	const isStandalone = session.workspaceId === STANDALONE_WORKSPACE_ID;
	const creationLabel = appI18n.t(isStandalone ? "inspector.timeline.createdSession" : "inspector.timeline.createdWorkspace");

	pushEvent(
		{
			tone: "neutral",
			content: <>{creationLabel}</>,
			timestamp: formatTimeCompact(createdAt),
		},
		createdAt,
	);

	for (const commit of commits?.slice(0, TIMELINE_COMMIT_LIMIT) ?? []) {
		pushEvent(
			{
				tone: "neutral",
				content: (
					<>
						{appI18n.t("inspector.timeline.committed")} <span className="text-passive">{commit.subject}</span>
					</>
				),
				timestamp: formatTimeCompact(commit.timestamp),
			},
			commit.timestamp,
		);
	}

	for (const pr of prs.filter((pr) => pr.state === "draft")) {
		pushEvent(
			{
				tone: "neutral",
				content: <PRTimelineLink pr={pr} verb={appI18n.t("inspector.timeline.draft")} />,
				timestamp: prStateTime(pr),
			},
			pr.stateChangedAt,
		);
	}

	for (const pr of prs.filter((pr) => pr.state !== "draft")) {
		pushEvent(
			{
				tone: "neutral",
				content: <PRTimelineLink pr={pr} verb={appI18n.t("inspector.timeline.opened")} />,
				timestamp: prCreatedTime(pr),
			},
			pr.createdAt,
		);
	}

	for (const pr of prs.filter((pr) => pr.state === "merged")) {
		pushEvent(
			{
				tone: "merged",
				content: <PRTimelineLink pr={pr} verb={appI18n.t("inspector.timeline.merged")} />,
				timestamp: prStateTime(pr),
			},
			pr.stateChangedAt,
		);
	}

	if (session.status === "merged") {
		const mergedAt = latestMergedTimestamp(prs);
		pushEvent(
			{
				tone: "merged",
				content: <>{appI18n.t("inspector.timeline.done")}</>,
				timestamp: mergedAt ? formatTimeCompact(mergedAt) : null,
			},
			mergedAt,
		);
	}

	// An account move stops the old agent before the new one starts. That stop
	// is not the session ending, so the move stands in for "Exited" meanwhile.
	// The session's own host: a remote session's id means nothing to the local daemon.
	const { transition } = useSessionInterfaceTransitionStatus(session.cloud ? undefined : session.id, hostId);
	const accountMoving = Boolean(transition?.targetAccountId) && interfaceTransitionIsActive(transition);
	const activityView = accountMoving
		? { ...getAgentActivityView({ state: "active", lastActivityAt: transition?.updatedAt ?? "" }), label: appI18n.t("settings.agentAccounts.switchingAccount") }
		: getAgentActivityView(session.activity);
	const activityAt = (accountMoving ? transition?.createdAt : undefined) ?? session.activity?.lastActivityAt ?? session.updatedAt ?? session.createdAt;
	pushEvent(
		{
			tone: "now",
			content: (
				<span className="inline-flex flex-wrap items-center gap-1.5">
					<span className="inline-flex align-middle">
						{accountMoving ? <TimelinePill {...activityView} /> : <InspectorActivityPill activity={session.activity} />}
					</span>
					{session.status === "no_signal" ? (
						<span className="inline-flex align-middle">
							<TimelinePill {...getSessionTimelinePillView("no_signal")} />
						</span>
					) : null}
					{scmTimelineStates(session).map((state) => (
						<span key={state} className="inline-flex align-middle">
							<InspectorScmPill state={state} />
						</span>
					))}
				</span>
			),
			timestamp: activityAt ? formatTimeCompact(activityAt) : null,
			markerTone: activityView.tone,
			markerBreathe: activityView.breathe,
		} satisfies InspectorTimelineEvent,
		activityAt,
	);

	return <InspectorActivityTimelineView events={[...events].sort((a, b) => b.sortTime - a.sortTime)} />;
}

function PRTimelineLink({ pr, verb }: { pr: SessionPRSummary; verb: string }) {
	return (
		<AppLink
			aria-label={`${verb} PR #${pr.number}`}
			className="inline-flex min-w-0 items-center gap-1 rounded-xs text-foreground underline-offset-2 transition-colors hover:text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent/50"
			href={prBrowserUrl(pr)}
			rel="noopener noreferrer"
			target="_blank"
		>
			<span>{verb} </span>
			<b>PR #{pr.number}</b>
			<ArrowUpRight aria-hidden="true" className="size-icon-xs shrink-0" strokeWidth={2} />
		</AppLink>
	);
}

function prStateTime(pr: SessionPRSummary): string | null {
	return pr.stateChangedAt ? formatTimeCompact(pr.stateChangedAt) : null;
}

function prCreatedTime(pr: SessionPRSummary): string | null {
	return pr.createdAt ? formatTimeCompact(pr.createdAt) : null;
}

function latestMergedTimestamp(prs: SessionPRSummary[]): string | null {
	let latest: { timestamp: string; milliseconds: number } | undefined;
	for (const pr of prs) {
		if (pr.state !== "merged" || !pr.stateChangedAt) continue;
		const milliseconds = Date.parse(pr.stateChangedAt);
		if (!Number.isFinite(milliseconds)) continue;
		if (!latest || milliseconds > latest.milliseconds) {
			latest = { timestamp: pr.stateChangedAt, milliseconds };
		}
	}
	return latest?.timestamp ?? null;
}

function timelineSortTime(timestamp: string | null | undefined): number {
	if (!timestamp) return Number.NEGATIVE_INFINITY;
	const milliseconds = Date.parse(timestamp);
	return Number.isFinite(milliseconds) ? milliseconds : Number.NEGATIVE_INFINITY;
}

type ScmTimelineState = "ci_failed" | "changes_requested" | "commented" | "conflict";

function conflictPill() {
	return { label: appI18n.t("inspector.conflict"), tone: "var(--color-danger)", breathe: false };
}

function InspectorActivityPill({ activity }: { activity?: WorkspaceSession["activity"] }) {
	return <TimelinePill {...getAgentActivityView(activity)} />;
}

function InspectorScmPill({ state }: { state: ScmTimelineState }) {
	if (state === "conflict") return <TimelinePill {...conflictPill()} />;
	return <TimelinePill {...getSessionTimelinePillView(state)} />;
}

function TimelinePill({ label, tone }: { label: string; tone: string; breathe: boolean }) {
	return (
		<span className="inline-flex shrink-0 whitespace-nowrap text-xs font-semibold" style={{ color: tone }}>
			{label}
		</span>
	);
}

function scmTimelineStates(session: WorkspaceSession): ScmTimelineState[] {
	const states: ScmTimelineState[] = [];
	const seen = new Set<ScmTimelineState>();
	const add = (state: ScmTimelineState) => {
		if (seen.has(state)) return;
		seen.add(state);
		states.push(state);
	};

	if (session.status === "ci_failed") add("ci_failed");
	if (session.status === "changes_requested") add("changes_requested");
	if (session.status === "commented") add("commented");
	// Only open and draft PRs contribute live PR signals.
	for (const pr of openPRs(session)) {
		if (pr.ci === "failing") add("ci_failed");
		if (pr.review === "changes_requested") add("changes_requested");
		// Read the raw fact directly rather than session.status: status collapses
		// to "working" while the agent is active, but unresolved comments from a
		// non-blocking review must stay visible regardless of agent activity.
		if (pr.reviewComments) add("commented");
		if (pr.mergeability === "conflicting") add("conflict");
	}

	return states;
}

/** Reviewer harness the daemon accepts, typed from the generated schema. */
type ReviewerHarness = NonNullable<components["schemas"]["TriggerReviewRequest"]["harness"]>;
type AgentCatalog = components["schemas"]["AgentReadinessResponse"];

const AUTO_REVIEW_IDLE_THRESHOLD_MS = 60_000;
const AUTO_REVIEW_IDLE_FOLLOWUP_BUFFER_MS = 1_000;
const AUTO_REVIEW_IDLE_FOLLOWUP_RETRY_MS = 10_000;
const AUTO_REVIEW_IDLE_FOLLOWUP_MAX_ATTEMPTS = 2;

function idleThresholdFollowUpDelayMs(
	lastActivityAt: string | undefined,
	evaluatedAt: string | undefined,
	attempt: number,
	nowMs: number,
	evaluatedAtObservedMs?: number,
): number {
	if (attempt > 0) return AUTO_REVIEW_IDLE_FOLLOWUP_RETRY_MS;
	const lastActivityMs = lastActivityAt ? Date.parse(lastActivityAt) : Number.NaN;
	const evaluatedAtMs = evaluatedAt ? Date.parse(evaluatedAt) : Number.NaN;
	if (Number.isFinite(lastActivityMs)) {
		const hasEvaluatedAt = Number.isFinite(evaluatedAtMs);
		const referenceMs = hasEvaluatedAt ? evaluatedAtMs : nowMs;
		const elapsedMs = referenceMs - lastActivityMs;
		if (elapsedMs >= 0 && elapsedMs < AUTO_REVIEW_IDLE_THRESHOLD_MS) {
			const baseDelayMs = AUTO_REVIEW_IDLE_THRESHOLD_MS - elapsedMs + AUTO_REVIEW_IDLE_FOLLOWUP_BUFFER_MS;
			const clientElapsedMs =
				hasEvaluatedAt && evaluatedAtObservedMs !== undefined && Number.isFinite(evaluatedAtObservedMs)
					? Math.max(0, nowMs - evaluatedAtObservedMs)
					: 0;
			return Math.max(0, baseDelayMs - clientElapsedMs);
		}
		return AUTO_REVIEW_IDLE_FOLLOWUP_RETRY_MS;
	}
	if (Number.isFinite(evaluatedAtMs)) {
		const remainingMs = evaluatedAtMs + AUTO_REVIEW_IDLE_THRESHOLD_MS - nowMs;
		if (remainingMs > 0 && remainingMs <= AUTO_REVIEW_IDLE_THRESHOLD_MS) {
			return remainingMs + AUTO_REVIEW_IDLE_FOLLOWUP_BUFFER_MS;
		}
	}
	return AUTO_REVIEW_IDLE_FOLLOWUP_RETRY_MS;
}

function findMatchingReviewState(
	pr: SessionPRSummary,
	reviews: readonly PRReviewState[],
): PRReviewState | undefined {
	const byUrl = reviews.find(
		(review) =>
			samePRUrl(review.prUrl, pr.url) ||
			samePRUrl(review.prUrl, pr.htmlUrl) ||
			samePRUrl(review.prUrl, pr.mergeability?.prUrl),
	);
	if (byUrl) return byUrl;
	const prRepo = prRepositoryFromUrl(pr.htmlUrl || pr.url);
	const byNumber = reviews.filter((review) => {
		if (review.prNumber !== pr.number) return false;
		const reviewRepo = prRepositoryFromUrl(review.prUrl);
		return !prRepo || !reviewRepo || prRepo.toLowerCase() === reviewRepo.toLowerCase();
	});
	return byNumber.length === 1 ? byNumber[0] : undefined;
}

function reviewsMismatchScmHeads(
	reviews: readonly PRReviewState[],
	scmPrs: readonly SessionPRSummary[],
): boolean {
	return scmPrs.some((pr) => {
		if (!pr.headSha) return false;
		const matched = findMatchingReviewState(pr, reviews);
		if (matched) return matched.targetSha !== pr.headSha;
		return pr.state === "open" || pr.state === "draft";
	});
}

function ReviewsSection({
	session,
	hostId,
	onOpenReviewFile,
	onOpenReviewerTerminal,
	onOpenReviewerChat,
	onWorkerMessageSent,
}: {
	session: WorkspaceSession;
	hostId?: string;
	onOpenReviewFile?: (target: { line?: number; path: string }) => void;
	onOpenReviewerTerminal?: OpenReviewerTerminal;
	onOpenReviewerChat?: (reviewId: string) => void;
	onWorkerMessageSent?: () => void;
}) {
	if (session.cloud) {
		return (
			<CloudReviewsSection
				onOpenReviewFile={onOpenReviewFile}
				onWorkerMessageSent={onWorkerMessageSent}
				session={session}
			/>
		);
	}
	return (
		<LocalReviewsSection
			hostId={hostId}
			onOpenReviewFile={onOpenReviewFile}
			onOpenReviewerTerminal={onOpenReviewerTerminal}
			onOpenReviewerChat={onOpenReviewerChat}
			onWorkerMessageSent={onWorkerMessageSent}
			session={session}
		/>
	);
}

type ReviewRequestTarget = { prUrl?: string; focus?: string };
type ReviewRequest = ReturnType<typeof useReviewRequest>;

const MAX_REVIEW_FOCUS = 4000;
const SAVED_REVIEWER_READ_LIMIT_MS = 10_000;

/** The commits a request covers. A re-review is confirmed for these, so it is asked again once one changes. */
function reviewHeads(states: PRReviewState[], request: ReviewRequestTarget): string {
	return states
		.filter((review) => !request.prUrl || review.prUrl === request.prUrl)
		.map((review) => `${review.prUrl}@${review.targetSha}`)
		.sort()
		.join("\n");
}

/** What the next pass covers: one pull request or all of them, and what to focus on. Neither is saved. */
function useReviewRequest(session: WorkspaceSession, ownerKey: string, unstarted?: ReviewRequestTarget) {
	const blank = { ownerKey, prUrl: "", focus: "", spent: {} as ReviewRequestTarget, touched: false };
	const [state, setState] = useState(blank);
	const own = state.ownerKey === ownerKey ? state : blank;
	const current = !unstarted
		? own
		: !own.touched
			? { ...own, prUrl: unstarted.prUrl ?? "", focus: unstarted.focus ?? "" }
			: own.spent.focus && own.spent.focus === unstarted.focus && (!own.spent.prUrl || !unstarted.prUrl || own.spent.prUrl === unstarted.prUrl)
				? { ...own, focus: own.spent.focus }
				: own;
	const edit = (change: { prUrl?: string; focus?: string }) => setState({ ...current, ...change, spent: {}, touched: true });
	const openPRs = sortedPRs(session).filter((pr) => pr.state === "open" || pr.state === "draft");
	const focus = current.focus.trim();
	// A chosen pull request that closed is kept as the choice, so the pass never widens to the others.
	const prUrl = current.prUrl || (focus && openPRs.length === 1 ? openPRs[0].url : "");
	const target: ReviewRequestTarget = { ...(prUrl ? { prUrl } : {}), ...(focus ? { focus } : {}) };
	return {
		openPRs,
		prUrl: current.prUrl,
		focus: current.focus,
		closed: current.prUrl !== "" && !openPRs.some((pr) => pr.url === current.prUrl),
		setPR: (next: string) => edit({ prUrl: next }),
		setFocus: (next: string) => edit({ focus: next }),
		/** Keeps what is shown as the choice, whatever happens to the pass it asks for. */
		submit: () => edit({}),
		/** A focus lasts for the pass it started; it comes back if that pass never starts. */
		spend: (request: ReviewRequestTarget) =>
			setState((latest) => (latest.ownerKey === ownerKey && latest.focus.trim() === (request.focus ?? "") ? { ...latest, focus: "", spent: request } : latest)),
		/** What the button asks for. Beside a reviewed pull request, Retry asks only for the newest one that failed. */
		scope: (states: PRReviewState[], autoReviewEnabled: boolean) => {
			const isReviewed = (review: PRReviewState) => review.latestRun?.targetSha === review.targetSha && review.latestRun.status === "completed";
			const chosen = prUrl ? states.filter((review) => review.prUrl === prUrl) : states;
			const failed = chosen.some(isReviewed) ? failedReviewRuns(chosen, autoReviewEnabled)[0] : undefined;
			return {
				reviewed: failed === undefined && chosen.some(isReviewed),
				target: failed ? { ...target, prUrl: failed.prUrl } : target,
			};
		},
	};
}

function LocalReviewsSection({
	session,
	hostId,
	onOpenReviewFile,
	onOpenReviewerTerminal,
	onOpenReviewerChat,
	onWorkerMessageSent,
}: {
	session: WorkspaceSession;
	hostId?: string;
	onOpenReviewFile?: (target: { line?: number; path: string }) => void;
	onOpenReviewerTerminal?: OpenReviewerTerminal;
	onOpenReviewerChat?: (reviewId: string) => void;
	onWorkerMessageSent?: () => void;
}) {
	const { t } = useTranslation();
	const hasPr = sortedPRs(session).length > 0;
	const queryClient = useQueryClient();
	const workspaceKey = workspaceQueryKeyForHost(hostId);
	const reviewsKey = sessionReviewsQueryKey(session.id, hostId);
	const reviewsEnabled = hasPr || session.autoReviewEnabled === true;
	const [rerunConfirmation, setRerunConfirmation] = useState<{ ownerKey: string; heads: string; request: ReviewRequestTarget } | null>(null);
	const reviewsQuery = useQuery(
		sessionReviewsQueryOptions(session, reviewsEnabled, undefined, hostId),
	);
	const agentsQuery = useAgentReadinessQuery(true, hostId);
	useEnsureAgentReadiness({ hostId });
	const projectConfigQuery = useQuery({ ...projectConfigQueryOptions(session.workspaceId, hostId), enabled: hasPr });
	// The reviewer preference belongs to the worker session, not this component
	// or the whole project. Keep local state responsive while the daemon persists
	// it, and resync when the inspector moves to another session.
	const currentDefaultReviewerHarness = resolveDefaultReviewerHarness(projectConfigQuery.data, session.provider);
	const [reviewerOverride, setReviewerOverride] = useState<ReviewerHarness | "">(
		session.reviewerHarness ?? "",
	);
	const [reviewerModel, setReviewerModel] = useState(session.reviewerConfig?.model ?? "");
	const [reviewerMode, setReviewerMode] = useState(session.reviewerConfig?.mode ?? "");
	const [reviewerEffort, setReviewerEffort] = useState(session.reviewerConfig?.effort ?? "");
	const reviewerOwnerKey = sessionUiKey(session.id, hostId);
	const openReviewStates = openReviewStatesFor(session, reviewsQuery.data?.reviews ?? []);
	const reviewRequest = useReviewRequest(session, reviewerOwnerKey);
	const { reviewed: currentHeadReviewed, target: reviewTarget } = reviewRequest.scope(openReviewStates, session.autoReviewEnabled === true);
	const confirmRerun = (ownerKey: string, request: ReviewRequestTarget) =>
		setRerunConfirmation({ ownerKey, request, heads: reviewHeads(openReviewStates, request) });
	const rerunIsCurrent = rerunConfirmation?.ownerKey === reviewerOwnerKey && rerunConfirmation.heads === reviewHeads(openReviewStates, rerunConfirmation.request);
	useEffect(() => {
		if (!rerunIsCurrent) setRerunConfirmation(null);
	}, [rerunIsCurrent]);
	useEnsureAgentReadiness({
		agentIds: reviewerOverride ? [reviewerOverride] : [],
		enabled: reviewerOverride !== "",
		hostId,
	});
	useEffect(() => {
		setReviewerOverride(session.reviewerHarness ?? "");
		setReviewerModel(session.reviewerConfig?.model ?? "");
		setReviewerMode(session.reviewerConfig?.mode ?? "");
		setReviewerEffort(session.reviewerConfig?.effort ?? "");
	}, [hostId, session.id, session.reviewerConfig?.effort, session.reviewerConfig?.mode, session.reviewerConfig?.model, session.reviewerHarness]);
	const saveReviewer = useMutation({
		mutationKey: [...reviewsKey, "switch-reviewer"],
		mutationFn: async ({ harness, model, mode, effort }: { harness: ReviewerHarness | ""; model: string; mode: string; effort: string }) => {
			const clearingToProjectDefault = harness === "" && model === "" && mode === "" && effort === "";
			const currentEffectiveReviewerHarness = (session.reviewerHarness ?? "") || currentDefaultReviewerHarness;
			const nextEffectiveReviewerHarness = harness || currentDefaultReviewerHarness;
			const existingReviewerConfig =
				!clearingToProjectDefault && currentEffectiveReviewerHarness === nextEffectiveReviewerHarness
					? session.reviewerConfig
					: undefined;
			const nextReviewerConfig = buildReviewerAgentConfig(existingReviewerConfig, model, mode, effort);
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/switch", {
				params: { path: { sessionId: session.id } },
				body: {
					harness: harness || undefined,
					agentConfig: nextReviewerConfig,
				},
			});
			if (error) throw apiErrorException(error, "Unable to save reviewer");
			if (data) queryClient.setQueryData(reviewsKey, data);
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: reviewsKey });
			void queryClient.invalidateQueries({ queryKey: workspaceKey });
		},
	});
	const saveAutoReview = useMutation({
		mutationFn: async (enabled: boolean) => {
			// Intent, not effect: emitted before the PUT, so a failed save still
			// counts as the user reaching for the switch.
			void captureRendererEvent("ao.renderer.review_auto_review_toggled", { enabled });
			const { error } = await clientForSessionHost(hostId).PUT("/api/v1/sessions/{sessionId}/auto-review", {
				params: { path: { sessionId: session.id } },
				body: { enabled },
			});
			if (error) throw apiErrorException(error, t("inspector.reviewRequestFailed"));
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: reviewsKey });
			void queryClient.invalidateQueries({ queryKey: workspaceKey });
		},
	});
	const triggerReview = useMutation({
		mutationFn: async ({ ownerKey, rerun = false, request }: { ownerKey: string; rerun?: boolean; request: ReviewRequestTarget }) => {
			// Keep agent/model/effort overrides scoped to this pass; the daemon selects the surface.
			const reviewerConfig = reviewerModel || reviewerMode || reviewerEffort
				? { ...(reviewerModel ? { model: reviewerModel } : {}), ...(reviewerMode ? { mode: reviewerMode } : {}), ...(reviewerEffort ? { effort: reviewerEffort } : {}) }
				: undefined;
			const selectedHarness = reviewerOverride || undefined;
			const { data, error, response } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/trigger", {
				params: { path: { sessionId: session.id } },
				body: { ...(selectedHarness ? { harness: selectedHarness } : {}), ...(reviewerConfig ? { agentConfig: reviewerConfig } : {}), ...(rerun ? { rerun: true } : {}), ...(request.prUrl ? { prUrl: request.prUrl } : {}), ...(request.focus ? { instructions: request.focus } : {}) },
			});
			if (error) throw apiErrorException(error, t("inspector.unableStartReview"));
			return { data, reused: response?.status === 200, rerun, ownerKey, request, reviewsKey, workspaceKey };
		},
		onMutate: async () => {
			await queryClient.cancelQueries({ queryKey: reviewsKey });
			return { reviewsKey };
		},
		onSuccess: ({ data, reused, rerun, ownerKey, request, reviewsKey: requestReviewsKey, workspaceKey: requestWorkspaceKey }) => {
			if (data) queryClient.setQueryData(requestReviewsKey, data);
			void queryClient.invalidateQueries({ queryKey: requestReviewsKey });
			void queryClient.invalidateQueries({ queryKey: requestWorkspaceKey });
			if (ownerKey !== reviewerOwnerKey) return;
			const started = data?.reviews?.some((review) => review.status === "running" && review.latestRun);
			if (!started && reused && !rerun) confirmRerun(ownerKey, request);
			else if (started) reviewRequest.spend(request);
		},
		onError: (error, { ownerKey, rerun, request }, context) => {
			if (!rerun && ownerKey === reviewerOwnerKey && apiErrorCode(error) === "REVIEW_HEAD_ALREADY_REVIEWED") confirmRerun(ownerKey, request);
			void queryClient.invalidateQueries({ queryKey: context?.reviewsKey ?? reviewsKey });
		},
	});
	const cancelReview = useMutation({
		mutationFn: async () => {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/cancel", {
				params: { path: { sessionId: session.id } },
			});
			if (error) throw apiErrorException(error, t("inspector.unableCancelReview"));
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: reviewsKey });
			void queryClient.invalidateQueries({ queryKey: workspaceKey });
		},
	});
	const killReview = useMutation({
		mutationFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/kill", {
				params: { path: { sessionId: session.id } },
			});
			if (error) throw apiErrorException(error, t("inspector.unableKillReviewSession"));
			return {
				data,
				requestReviewsKey: reviewsKey,
				requestWorkspaceKey: workspaceKey,
				reviewId: reviewsQuery.data?.reviewerSurface?.reviewId,
				requestHostId: hostId,
			};
		},
		onSuccess: ({ data, requestReviewsKey, requestWorkspaceKey, reviewId, requestHostId }) => {
			if (data) queryClient.setQueryData(requestReviewsKey, data);
			void queryClient.invalidateQueries({ queryKey: requestReviewsKey });
			void queryClient.invalidateQueries({ queryKey: requestWorkspaceKey });
			if (reviewId) {
				void queryClient.invalidateQueries({ queryKey: reviewerConversationQueryKey(reviewId, requestHostId) });
			}
		},
	});
	const reviewStates = reviewsQuery.data?.reviews ?? [];
	const autoReviewEnabled = session.autoReviewEnabled === true;
	const scmSummary = useSessionScmSummary(session.id, true, session.cloud?.orgId, session.cloud ? session.autoInjectCI === true : false, hostId);
	const sessionReviewKey = [
		session.branchState?.remoteHead ?? "",
		...sortedPRs(session).map((pr) => `${pr.url}:${pr.state}`),
		autoReviewEnabled ? (session.activity?.state ?? "") : "",
	].join("\n");
	const scmPrHeads = scmSummary.data
		? scmSummary.data.prs
				.filter((pr) => pr.headSha)
				.map((pr) => `${pr.url || pr.htmlUrl || pr.number}@${pr.headSha}`)
				.sort()
				.join("\n")
		: undefined;
	const reviewRefreshBaseline = useRef({
		ownerKey: reviewerOwnerKey,
		enabled: reviewsEnabled,
		sessionKey: sessionReviewKey,
		scmPrHeads,
	});
	const reconciledReviewHeads = useRef("");
	const pendingReviewRefresh = useRef(false);
	const refetchReviews = reviewsQuery.refetch;
	useEffect(() => {
		const prev = reviewRefreshBaseline.current;
		const ownerChanged = prev.ownerKey !== reviewerOwnerKey;
		const nextScmPrHeads = ownerChanged ? scmPrHeads : (scmPrHeads ?? prev.scmPrHeads);
		reviewRefreshBaseline.current = {
			ownerKey: reviewerOwnerKey,
			enabled: reviewsEnabled,
			sessionKey: sessionReviewKey,
			scmPrHeads: nextScmPrHeads,
		};
		if (ownerChanged) {
			reconciledReviewHeads.current = "";
			pendingReviewRefresh.current = false;
		}
		if (!reviewsEnabled) {
			reconciledReviewHeads.current = "";
			pendingReviewRefresh.current = false;
			return;
		}
		const sessionChanged = !ownerChanged && prev.enabled && prev.sessionKey !== sessionReviewKey;
		const scmHeadsChanged =
			!ownerChanged &&
			prev.enabled &&
			scmPrHeads !== undefined &&
			prev.scmPrHeads !== undefined &&
			prev.scmPrHeads !== scmPrHeads;
		const reconcileKey = scmPrHeads ? `${reviewerOwnerKey}\n${scmPrHeads}` : "";
		if (sessionChanged || scmHeadsChanged) {
			pendingReviewRefresh.current = true;
		}
		if (reviewsQuery.isFetching) return;
		if (pendingReviewRefresh.current) {
			pendingReviewRefresh.current = false;
			if (reconcileKey) reconciledReviewHeads.current = reconcileKey;
			void refetchReviews();
			return;
		}
		if (
			!reconcileKey ||
			reconciledReviewHeads.current === reconcileKey ||
			!reviewsQuery.data ||
			!scmSummary.data
		) {
			return;
		}
		if (reviewsMismatchScmHeads(reviewsQuery.data.reviews ?? [], scmSummary.data.prs)) {
			reconciledReviewHeads.current = reconcileKey;
			void refetchReviews();
		}
	}, [
		refetchReviews,
		reviewerOwnerKey,
		reviewsEnabled,
		reviewsQuery.data,
		reviewsQuery.isFetching,
		scmPrHeads,
		scmSummary.data,
		sessionReviewKey,
	]);
	const autoReviewDecisionCode = reviewsQuery.data?.autoReviewDecision?.code;
	const autoReviewDecisionEvaluatedAt = reviewsQuery.data?.autoReviewDecision?.evaluatedAt ?? "";
	const lastActivityAt = session.activity?.lastActivityAt ?? "";
	const idleThresholdFollowUp = useRef({ key: "", attempts: 0 });
	const idleThresholdObserved = useRef<{ key: string; observedAtMs: number | undefined }>({
		key: "",
		observedAtMs: undefined,
	});
	useEffect(() => {
		if (!reviewsEnabled || !autoReviewEnabled || autoReviewDecisionCode !== "idle_threshold_not_met") {
			idleThresholdFollowUp.current = { key: "", attempts: 0 };
			idleThresholdObserved.current = { key: "", observedAtMs: undefined };
			return;
		}
		if (reviewsQuery.isFetching) return;
		const nowMs = Date.now();
		const key = `${reviewerOwnerKey}\n${lastActivityAt}`;
		if (idleThresholdFollowUp.current.key !== key) {
			idleThresholdFollowUp.current = { key, attempts: 0 };
		}
		const observedKey = autoReviewDecisionEvaluatedAt ? `${reviewerOwnerKey}\n${autoReviewDecisionEvaluatedAt}` : "";
		if (idleThresholdObserved.current.key !== observedKey) {
			idleThresholdObserved.current = {
				key: observedKey,
				observedAtMs: observedKey ? nowMs : undefined,
			};
		}
		if (idleThresholdFollowUp.current.attempts >= AUTO_REVIEW_IDLE_FOLLOWUP_MAX_ATTEMPTS) return;
		const delayMs = idleThresholdFollowUpDelayMs(
			lastActivityAt,
			autoReviewDecisionEvaluatedAt,
			idleThresholdFollowUp.current.attempts,
			nowMs,
			idleThresholdObserved.current.observedAtMs,
		);
		const timer = window.setTimeout(() => {
			idleThresholdFollowUp.current.attempts += 1;
			void refetchReviews();
		}, delayMs);
		return () => window.clearTimeout(timer);
	}, [
		autoReviewDecisionCode,
		autoReviewDecisionEvaluatedAt,
		autoReviewEnabled,
		lastActivityAt,
		refetchReviews,
		reviewerOwnerKey,
		reviewsEnabled,
		reviewsQuery.dataUpdatedAt,
		reviewsQuery.isFetching,
	]);
	const prSummaries = sessionPRDisplaySummaries(session, scmSummary.data?.prs);
	const openProviderPRs = prSummaries.filter((pr) => pr.state === "open" || pr.state === "draft");
	// Review now, from the controls or a PR's reviewer list: a commit already
	// reviewed asks before it is reviewed again.
	const reviewNow = () => {
		if (currentHeadReviewed) confirmRerun(reviewerOwnerKey, reviewTarget);
		else triggerReview.mutate({ ownerKey: reviewerOwnerKey, request: reviewTarget });
	};
	return (
		<>
			{/* Running a review is an action; reading them is a list. The action stays
			    on top, then one list carrying both sources keyed by PR. */}
			<ReviewPanel
				autoReviewEnabled={autoReviewEnabled}
				config={projectConfigQuery.data}
				error={
					reviewsQuery.error ??
					triggerReview.error ??
					cancelReview.error ??
					killReview.error ??
					saveReviewer.error ??
					saveAutoReview.error
				}
				isLoading={reviewsQuery.isLoading}
				isCancelling={cancelReview.isPending}
				isAutoReviewSaving={saveAutoReview.isPending}
				isKilling={killReview.isPending}
				isSwitchingReviewer={saveReviewer.isPending}
				isTriggering={triggerReview.isPending}
				hostId={hostId}
				onCancel={() => cancelReview.mutate()}
				onAutoReviewChange={(enabled) => saveAutoReview.mutate(enabled)}
				autoReviewDecision={reviewsQuery.data?.autoReviewDecision}
				onKill={() => killReview.mutate()}
				onTrigger={reviewNow}
				request={reviewRequest}
				reviewerHandleId={reviewsQuery.data?.reviewerHandleId ?? ""}
				reviewerSurface={reviewsQuery.data?.reviewerSurface}
				reviewerActivityState={reviewsQuery.data?.reviewerActivityState}
				reviewerActivityHarness={reviewsQuery.data?.reviewerHarness}
				activeReviewers={reviewsQuery.data?.activeReviewers ?? []}
				onOpenReviewer={(surface) => {
					if (surface.mode === "chat") onOpenReviewerChat?.(surface.reviewId);
					else if (surface.handleId) onOpenReviewerTerminal?.({ handleId: surface.handleId, harness: surface.harness });
				}}
				reviewStates={reviewStates}
				agentCatalog={agentsQuery.data}
				reviewerOverride={reviewerOverride}
				reviewerModel={reviewerModel}
				reviewerMode={reviewerMode}
				reviewerEffort={reviewerEffort}
				onReviewerOverrideChange={(next, config) => {
					setReviewerOverride(next);
					setReviewerModel(config.model ?? "");
					setReviewerMode(config.mode ?? "");
					setReviewerEffort(config.effort ?? "");
					saveReviewer.mutate({ harness: next, model: config.model ?? "", mode: config.mode ?? "", effort: config.effort ?? "" });
				}}
				session={session}
			/>
			<ConfirmDialog
				open={rerunIsCurrent}
				title={t("inspector.rerunReviewTitle")}
				description={t("inspector.rerunReviewWarning")}
				confirmLabel={t("inspector.rerunReviewConfirm")}
				onOpenChange={(open) => { if (!open) setRerunConfirmation(null); }}
				onConfirm={() => {
					if (!rerunConfirmation || !rerunIsCurrent) return;
					setRerunConfirmation(null);
					triggerReview.mutate({ ownerKey: reviewerOwnerKey, rerun: true, request: rerunConfirmation.request });
				}}
			/>

			<MergedReviewsSection
				hostId={hostId}
				githubPRs={openProviderPRs}
				isLoading={scmSummary.isLoading || reviewsQuery.isLoading}
				onOpenReviewFile={onOpenReviewFile}
				onWorkerMessageSent={onWorkerMessageSent}
				reviewStates={reviewStates}
				runs={reviewsQuery.data?.runs ?? []}
				session={session}
			/>
		</>
	);
}

function CloudReviewsSection({
	session,
	onOpenReviewFile,
	onWorkerMessageSent,
}: {
	session: WorkspaceSession;
	onOpenReviewFile?: (target: { line?: number; path: string }) => void;
	onWorkerMessageSent?: () => void;
}) {
	const { t } = useTranslation();
	const { client, ready, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const orgId = session.cloud!.orgId;
	const [reviewNotice, setReviewNotice] = useState<string | null>(null);
	const pullRequestsQuery = useQuery({
		queryKey: ["cloud-session-pull-requests", baseUrl, orgId, session.id],
		enabled: ready,
		queryFn: () => client.listSessionPullRequests(orgId, session.id),
		retry: 1,
	});
	// The board and Summary hear of a pull request from the session's own facts.
	// This list is read once, so it is read again when those facts change: a
	// draft the agent opened after the panel mounted counts for reviews at once.
	const prFactsKey = session.prs.map((pr) => `${pr.url} ${pr.state}`).join("\n");
	const lastPrFactsKey = useRef(prFactsKey);
	const refetchPullRequests = pullRequestsQuery.refetch;
	useEffect(() => {
		if (lastPrFactsKey.current === prFactsKey) return;
		lastPrFactsKey.current = prFactsKey;
		if (ready) void refetchPullRequests();
	}, [prFactsKey, ready, refetchPullRequests]);
	const reviewsQueryOptions = {
		queryKey: ["cloud-session-reviews", baseUrl, orgId, session.id],
		queryFn: (): Promise<CloudReviewState> => client.getSessionReviewState(orgId, session.id),
		retry: 1,
	};
	const reviewsQuery = useQuery({
		...reviewsQueryOptions,
		enabled: ready,
		refetchInterval: (query) =>
			query.state.data?.reviewerUnread || query.state.data?.reviews.some((review) => review.status === "running") ? 2500 : false,
	});
	const harnessesKey = ["cloud-session-reviewer-harnesses", baseUrl, orgId, session.id];
	const harnessesQuery = useQuery({
		queryKey: harnessesKey,
		enabled: ready && session.runtimeConnected !== false,
		queryFn: () => client.inspectSessionReviewerHarnesses(orgId, session.id),
		retry: (failures, error) => isCloudWorkerNotReady(error) || failures < 1,
		retryDelay: (failures, error) => (isCloudWorkerNotReady(error) ? cloudWorkerStartingDelay(failures + 1, error) : 1_000),
	});
	// With no reviewer chosen, the worker's agent maps to its default reviewer
	// the way a local project's does (WORKER_DEFAULT_REVIEWERS).
	const defaultReviewer = defaultReviewerHarness(session.provider, true);
	const effectiveReviewerHarness = reviewsQuery.data?.reviewerHarness || session.reviewerHarness || defaultReviewer;
	const [selectedReviewerHarness, setSelectedReviewerHarness] = useState(effectiveReviewerHarness);
	useEffect(() => setSelectedReviewerHarness(effectiveReviewerHarness), [effectiveReviewerHarness, session.id]);
	// The picker's value, as a local session's: empty follows the default reviewer.
	const cloudReviewerValue = selectedReviewerHarness === defaultReviewer ? "" : selectedReviewerHarness;
	// An agent picked that waits for Install before it is saved.
	const reviewerPending = selectedReviewerHarness !== effectiveReviewerHarness;
	const [autoReviewEnabled, setAutoReviewEnabled] = useState(session.autoReviewEnabled === true);
	useEffect(
		() => setAutoReviewEnabled(session.autoReviewEnabled === true),
		[session.autoReviewEnabled, session.id],
	);
	const scopedReviews = reviewsQuery.data?.scopedReviews === true;
	const [rerunConfirmation, setRerunConfirmation] = useState<{ heads: string; request: ReviewRequestTarget }>();
	// A read started before the click would bring back the state from before it, so it is cancelled first.
	const applyReviewState = async (data: CloudCpSessionReviewState) => {
		const reviewsKey = ["cloud-session-reviews", baseUrl, orgId, session.id];
		await queryClient.cancelQueries({ queryKey: reviewsKey });
		queryClient.setQueryData(reviewsKey, data);
	};
	const triggerReview = useMutation({
		mutationFn: ({ request, rerun }: { request: ReviewRequestTarget; rerun?: boolean }) => {
			const body = {
				...(request.prUrl ? { pullRequestUrl: request.prUrl } : {}),
				...(request.focus ? { instructions: request.focus } : {}),
				...(rerun ? { rerun: true } : {}),
			};
			return client.triggerSessionReviews(orgId, session.id, Object.keys(body).length > 0 ? body : undefined);
		},
		onMutate: () => {
			setReviewNotice(null);
			reviewRequest.submit();
		},
		onSuccess: async (data, { request }) => {
			await applyReviewState(data);
			void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
			if (data.reviews.some((review) => review.status === "running")) {
				reviewRequest.spend(request);
			} else if (!data.reviews.some((review) => review.status !== "ineligible" && review.latestRun?.failureCode && (!request.prUrl || review.pullRequestUrl === request.prUrl))) {
				setReviewNotice(t("inspector.reviewAlreadyRanForCommit"));
			}
		},
		// The review can be recorded as failed, or even be running, when the answer is an error.
		onError: (error, { request, rerun }) => {
			if (!rerun && error instanceof CloudCpError && error.code === "REVIEW_HEAD_ALREADY_REVIEWED") confirmRerun(request);
			return queryClient.invalidateQueries({ queryKey: ["cloud-session-reviews", baseUrl, orgId, session.id] });
		},
	});
	const cancelReview = useMutation({
		mutationFn: () => client.cancelSessionReviews(orgId, session.id),
		onSuccess: async (data) => {
			setReviewNotice(null);
			await applyReviewState(data);
		},
	});
	// Puts a saved reviewer into the review state. A read started before the save
	// would bring back the old pick, so it is cancelled first. A newly saved agent's
	// inherited model and effort are unknown until the review state is read again,
	// so they are dropped, which hides the Model and Effort rows meanwhile.
	const applySavedReviewer = async (agentChanged: boolean, saved?: CloudCpSession) => {
		const reviewsKey = ["cloud-session-reviews", baseUrl, orgId, session.id];
		await queryClient.cancelQueries({ queryKey: reviewsKey });
		const applied = queryClient.setQueryData<CloudReviewState>(reviewsKey, (current) =>
			current
				? {
						...current,
						...(saved ? {
							reviewerHarness: saved.reviewerHarness || (agentChanged ? defaultReviewer : current.reviewerHarness),
							reviewerModel: saved.reviewerModel ?? "",
							reviewerEffort: saved.reviewerEffort ?? "",
							...(agentChanged ? { inheritedReviewerModel: undefined, inheritedReviewerEffort: undefined } : {}),
						} : {}),
						...(agentChanged ? { reviewerUnread: true } : {}),
					}
				: current,
		);
		if (saved) void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
		if (agentChanged || applied?.reviewerUnread) void queryClient.invalidateQueries({ queryKey: reviewsKey });
	};
	const updateReviewer = useMutation({
		// An empty model or effort clears the session's own pick, so the reviewer inherits again.
		mutationFn: ({ harness, config }: { harness?: string; config?: ReviewerModelConfig }) =>
			client.updateSessionPreferences(orgId, session.id, {
				...(harness !== undefined ? { reviewerHarness: harness } : {}),
				...(config ? { reviewerModel: config.model ?? "", reviewerEffort: config.effort ?? "" } : {}),
			}),
		onSuccess: (data, { harness }) => applySavedReviewer(harness !== undefined, data.session),
		onError: (_error, { harness }) => {
			if (harness === undefined) return;
			setSelectedReviewerHarness(effectiveReviewerHarness);
			return applySavedReviewer(true);
		},
	});
	const savingConfig = updateReviewer.isPending ? updateReviewer.variables.config : undefined;
	const installReviewerHarness = useMutation({
		mutationFn: async (harness: string) => {
			const reviewer = (state?: CloudReviewState) => [state?.reviewerHarness, state?.reviewerModel, state?.reviewerEffort].map((value) => value ?? "").join("\n");
			const shown = reviewer(reviewsQuery.data);
			const status = await client.installSessionReviewerHarness(orgId, session.id, harness);
			// Another window may have saved a reviewer this one has not read yet.
			await queryClient.cancelQueries({ queryKey: reviewsQueryOptions.queryKey });
			const saved = await queryClient
				.fetchQuery({
					...reviewsQueryOptions,
					queryFn: (): Promise<CloudReviewState> => client.getSessionReviewState(orgId, session.id, { signal: AbortSignal.timeout(SAVED_REVIEWER_READ_LIMIT_MS) }),
					staleTime: 0,
				})
				.catch(() => undefined);
			return { status, unchanged: saved !== undefined && reviewer(saved) === shown };
		},
		onSuccess: ({ status, unchanged }, harness) => {
			queryClient.setQueryData<Awaited<ReturnType<typeof client.inspectSessionReviewerHarnesses>>>(harnessesKey, (current) =>
				current ? { ...current, harnesses: current.harnesses.map((entry) => (entry.harness === harness ? status : entry)) } : current,
			);
			void queryClient.invalidateQueries({ queryKey: harnessesKey });
			// The pick is dropped if the VM goes off meanwhile.
			if (unchanged && harness === selectedReviewerHarness) updateReviewer.mutate({ harness: harness === defaultReviewer ? "" : harness });
			else setSelectedReviewerHarness(effectiveReviewerHarness);
		},
	});
	const updateAutoReview = useMutation({
		mutationFn: (autoReviewEnabled: boolean) =>
			client.updateSessionPreferences(orgId, session.id, { autoReviewEnabled }),
		onMutate: (enabled) => {
			const previous = autoReviewEnabled;
			setAutoReviewEnabled(enabled);
			return { previous };
		},
		onError: (_error, _enabled, context) => {
			setAutoReviewEnabled(context?.previous ?? session.autoReviewEnabled === true);
		},
		onSuccess: (data) => {
			setAutoReviewEnabled(data.session.autoReviewEnabled === true);
			void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
		},
	});
	// A VM that is off cannot be inspected: the review waits for it instead.
	const vmOff = session.runtimeConnected === false || isCloudWorkerNotReady(harnessesQuery.failureReason);
	const dropUnsavedPick = useEffectEvent(() => setSelectedReviewerHarness(effectiveReviewerHarness));
	useEffect(() => {
		if (vmOff) dropUnsavedPick();
	}, [vmOff]);
	const harnessStatuses = vmOff ? [] : harnessesQuery.data?.harnesses ?? [];
	const selectedHarnessStatus = harnessStatuses.find((entry) => entry.harness === selectedReviewerHarness);
	// The currently running worker proves its own harness binary exists. Keep
	// review available while the optional inspection request is still loading
	// (and for older control planes that do not expose it yet).
	const selectedHarnessReady =
		selectedHarnessStatus?.status === "ready" ||
		(selectedHarnessStatus === undefined && (vmOff || selectedReviewerHarness === session.provider));
	const credentialHarnesses = reviewsQuery.data?.availableReviewerHarnesses ?? [];
	const selectedCredentialReady =
		credentialHarnesses.includes(selectedReviewerHarness) ||
		(credentialHarnesses.length === 0 && selectedReviewerHarness === session.provider);
	const listedPRs = (pullRequestsQuery.data?.pullRequests ?? []).map(cloudPullRequestFacts);
	const prAccess = useCloudPRAccess(session);
	const openPRSummaries = (pullRequestsQuery.data?.pullRequests ?? [])
		.filter((pr) => pr.state === "open" || pr.state === "draft")
		.map((pr) => cloudPRSummaryToSessionPRSummary(pr, session.autoInjectCI === true));
	const openPRDetails = useQueries({
		queries: openPRSummaries.map((pr) => ({
			queryKey: [...cloudPRDetailsQueryKey(orgId, session.id, pr.url), baseUrl, pr.headSha, pr.updatedAt, pr.state],
			enabled: ready && prAccess.details && pr.provider === "github" && Boolean(pr.url),
			staleTime: 30_000,
			retry: 2,
			queryFn: () => client.getPullRequestDetails(orgId, session.id, pr.number, pr.url),
		})),
	});
	// Only PRs whose Cloud details have arrived: a pending one would send the block's details read to this computer's daemon.
	const providerPRs = openPRSummaries.flatMap((pr, index) => {
		const details = openPRDetails[index]?.data;
		return details?.detailsObservedAt ? [mergeCloudPRDetails(pr, details)] : [];
	});
	const cloudSession = {
		...session,
		// A pull request the session's facts already show counts while the list catches up.
		prs: [...listedPRs, ...session.prs.filter((pr) => !listedPRs.some((listed) => listed.url === pr.url))],
	};
	const reviewState = cloudReviewsToLocal(reviewsQuery.data, effectiveReviewerHarness);
	const openReviewStates = openReviewStatesFor(cloudSession, reviewState.reviews);
	const reviewRequest = useReviewRequest(cloudSession, session.id, scopedReviews ? unstartedCloudReview(openReviewStates, reviewsQuery.data?.runs ?? [], autoReviewEnabled) : undefined);
	const reviewScope = reviewRequest.scope(openReviewStates, autoReviewEnabled);
	const confirmRerun = (request: ReviewRequestTarget) => setRerunConfirmation({ request, heads: reviewHeads(openReviewStates, request) });
	const startState = cloudReviewStartState(reviewsQuery.data);
	const reviewWaits = Boolean(startState);
	const reviewWaited = useRef(false);
	const inspectAgain = useEffectEvent(() => {
		void queryClient.cancelQueries({ queryKey: harnessesKey }).then(() => queryClient.invalidateQueries({ queryKey: harnessesKey }));
	});
	useEffect(() => {
		if (reviewWaited.current && !reviewWaits) inspectAgain();
		reviewWaited.current = reviewWaits;
	}, [reviewWaits]);
	const guest = session.cloud?.shared === true;
	return (
		<>
			<ReviewPanel
				cloud
				cloudRuns={reviewsQuery.data?.runs}
				cloudStartState={startState}
				readOnly={guest}
				autoReviewEnabled={autoReviewEnabled}
				error={
					pullRequestsQuery.error ??
					reviewsQuery.error ??
					(vmOff || startState ? null : harnessesQuery.error) ??
					triggerReview.error ??
					cancelReview.error ??
					updateReviewer.error ??
					installReviewerHarness.error ??
					updateAutoReview.error
				}
				isAutoReviewSaving={updateAutoReview.isPending}
				isCancelling={cancelReview.isPending}
				isKilling={false}
				isLoading={pullRequestsQuery.isLoading || reviewsQuery.isLoading}
				isSwitchingReviewer={updateReviewer.isPending}
				activeReviewers={[]}
				onOpenReviewer={() => undefined}
				isTriggering={triggerReview.isPending}
				notice={reviewNotice}
				onAutoReviewChange={(enabled) => updateAutoReview.mutate(enabled)}
				onCancel={() => cancelReview.mutate()}
				onKill={() => undefined}
				onReviewerOverrideChange={() => undefined}
				cloudReviewerHarnesses={reviewsQuery.data?.availableReviewerHarnesses ?? []}
				cloudReviewerHarness={cloudReviewerValue}
				cloudReviewerDefault={defaultReviewer}
				// The saved model and effort belong to the saved agent, not one still pending.
				cloudReviewerModel={savingConfig ? savingConfig.model ?? "" : reviewerPending ? "" : reviewsQuery.data?.reviewerModel ?? ""}
				cloudReviewerEffort={savingConfig ? savingConfig.effort ?? "" : reviewerPending ? "" : reviewsQuery.data?.reviewerEffort ?? ""}
				cloudReviewerInherited={reviewerPending ? {} : {
					model: reviewsQuery.data?.inheritedReviewerModel || undefined,
					effort: reviewsQuery.data?.inheritedReviewerEffort || undefined,
				}}
				// A control plane that reports what the reviewer inherits also saves its
				// model and effort; an older one picks only the agent.
				cloudReviewerAgentOnly={reviewsQuery.data?.inheritedReviewerModel === undefined}
				cloudHarnessStatuses={harnessStatuses}
				cloudReviewerReady={selectedHarnessReady && selectedCredentialReady && !reviewerPending && !reviewsQuery.data?.reviewerUnread}
				isInstallingCloudHarness={installReviewerHarness.isPending}
				onCloudInstallHarness={() => installReviewerHarness.mutate(selectedReviewerHarness)}
				onCloudReviewerChange={(harness, config) => {
					// Empty is the default reviewer, saved as empty so it keeps following it.
					const agent = harness || defaultReviewer;
					const named = Boolean(config.model || config.effort);
					if (agent === selectedReviewerHarness) {
						updateReviewer.mutate({ ...(reviewerPending ? { harness } : {}), config });
						return;
					}
					setSelectedReviewerHarness(agent);
					const status = harnessStatuses.find((entry) => entry.harness === agent);
					if (named || status === undefined || status.status === "ready") updateReviewer.mutate({ harness, ...(named ? { config } : {}) });
				}}
				onTrigger={() => {
					if (scopedReviews && reviewScope.reviewed) confirmRerun(reviewScope.target);
					else triggerReview.mutate({ request: scopedReviews ? reviewScope.target : {} });
				}}
				request={scopedReviews ? reviewRequest : undefined}
				reviewerHandleId={reviewsQuery.data?.reviewerHandleId ?? ""}
				reviewerEffort=""
				reviewerMode=""
				reviewerModel=""
				reviewerOverride=""
				reviewStates={reviewState.reviews}
				session={cloudSession}
			/>
			<ConfirmDialog
				open={rerunConfirmation !== undefined && rerunConfirmation.heads === reviewHeads(openReviewStates, rerunConfirmation.request)}
				title={t("inspector.rerunReviewTitle")}
				description={t("inspector.rerunReviewWarning")}
				confirmLabel={t("inspector.rerunReviewConfirm")}
				onOpenChange={(open) => { if (!open) setRerunConfirmation(undefined); }}
				onConfirm={() => {
					if (!rerunConfirmation) return;
					setRerunConfirmation(undefined);
					triggerReview.mutate({ request: rerunConfirmation.request, rerun: true });
				}}
			/>
			<MergedReviewsSection
				githubPRs={providerPRs}
				readOnly={guest}
				isLoading={pullRequestsQuery.isLoading || reviewsQuery.isLoading}
				prsLoaded={pullRequestsQuery.isSuccess}
				onOpenReviewFile={onOpenReviewFile}
				onWorkerMessageSent={onWorkerMessageSent}
				reviewStates={reviewState.reviews}
				runs={reviewState.runs}
				session={cloudSession}
			/>
		</>
	);
}

/** The reviewer agents AO Cloud can run. */
const CLOUD_REVIEWER_HARNESSES = ["claude-code", "codex", "cursor", "agy"] as const;

/**
 * Cloud's reviewer agents in the readiness shape the reviewer picker ranks:
 * signed in when the session owner has a credential for it (or, with none
 * listed, the worker's own agent, which the review gate runs), installed as the
 * session runtime reports.
 */
function cloudReviewerAgents(
	credentialHarnesses: string[],
	statuses: Array<{ harness: string; status: string }>,
	workerHarness: string,
): components["schemas"]["AgentReadinessSnapshot"][] {
	return CLOUD_REVIEWER_HARNESSES.map((id): components["schemas"]["AgentReadinessSnapshot"] => {
		const signedIn = credentialHarnesses.includes(id) || (credentialHarnesses.length === 0 && id === workerHarness);
		const status = statuses.find((entry) => entry.harness === id)?.status;
		const installation = status === undefined ? "unknown" : status === "ready" ? "installed" : "not_installed";
		return {
			id,
			label: agentLabel(id),
			usageCount: 0,
			lastUsedAt: null,
			// Cloud reports no check times or reasons; the picker reads only the states.
			installation: { state: installation, freshness: "fresh", attemptedAt: null, checkedAt: null, reason: "", reasonCode: "" },
			authentication: { state: signedIn ? "authorized" : "unauthorized", freshness: "fresh", attemptedAt: null, checkedAt: null, reason: "", reasonCode: "" },
			effectiveReadiness: !signedIn || installation === "not_installed" ? "not_ready" : installation === "installed" ? "ready" : "unknown",
		};
	});
}

/** A Cloud reviewer the owner is signed in to can be picked; one not installed yet installs from the Reviews panel. */
function cloudReviewerSelectable(agent: AgentInfo): boolean {
	return agent.authentication.state === "authorized";
}

function cloudPullRequestFacts(pr: CloudCpPullRequestSummary): WorkspaceSession["prs"][number] {
	return {
		url: pr.url,
		number: pr.number,
		state: pr.state,
		ci: "unknown",
		review: "none",
		mergeability: "unknown",
		reviewComments: false,
		updatedAt: pr.updatedAt,
	};
}

function cloudReviewRun(run: CloudCpAOReviewRun, harness: string): ReviewRunFacts {
	return {
		autoInjectReview: false,
		batchId: run.batchId || `cloud:${run.id}`,
		body: run.body,
		createdAt: run.createdAt,
		githubReviewId: run.providerReviewId,
		harness: run.harness || harness,
		id: run.id,
		prUrl: run.pullRequestUrl,
		reviewId: run.reviewId,
		sessionId: run.sessionId,
		status: cloudReviewRunStatus(run.status),
		targetSha: run.targetSha,
		triggerSource: run.triggerSource,
		verdict: run.verdict,
		reviewerModel: run.reviewerModel ?? "",
		reviewerEffort: run.reviewerEffort,
		instructions: run.instructions,
	};
}

function newestReviewRuns(states: PRReviewState[]): ReviewRunFacts[] {
	return states
		.flatMap((review) => [review.latestRun, review.previousRun])
		.filter((run): run is ReviewRunFacts => Boolean(run))
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Each reviewable pull request's latest pass that failed, newest first. An automatic one counts only while auto-review is on. */
function failedReviewRuns(states: PRReviewState[], autoReviewEnabled: boolean): ReviewRunFacts[] {
	return states
		.filter((review) => review.status !== "ineligible")
		.flatMap((review) => newestReviewRuns([review]).slice(0, 1))
		.filter((run) => run.status === "failed" && (run.triggerSource !== "auto" || autoReviewEnabled))
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * What the newest failed review asked for, when it was asked for by hand and never started. A reopened panel
 * knows only the runs, so it asks for all pull requests only if every one was asked for the same way.
 */
function unstartedCloudReview(states: PRReviewState[], runs: CloudCpAOReviewRun[], autoReviewEnabled: boolean): ReviewRequestTarget | undefined {
	const unstarted = (id?: string) => runs.find((run) => run.id === id && run.failureCode && run.triggerSource === "manual");
	const run = unstarted(failedReviewRuns(states, autoReviewEnabled)[0]?.id);
	if (!run) return undefined;
	const all = states.every((review) => {
		if (review.status === "ineligible") return true;
		const other = unstarted(review.latestRun?.id);
		return other && (other.instructions ?? "") === (run.instructions ?? "");
	});
	return { ...(all ? {} : { prUrl: run.pullRequestUrl }), focus: run.instructions };
}

/** A review state changed here by a reviewer save. The server may run another agent, so Review now waits for its next answer. */
type CloudReviewState = CloudCpSessionReviewState & { reviewerUnread?: boolean };

/** What the running reviews wait for, unless one of them is already reviewing. */
function cloudReviewStartState(data: CloudCpSessionReviewState | undefined): string | undefined {
	const running = data?.reviews.filter((review) => review.status === "running") ?? [];
	return running.every((review) => review.latestRun?.startState) ? running[0]?.latestRun?.startState : undefined;
}

const CLOUD_REVIEW_WAIT_KEYS = {
	waking: "inspector.review.wait.waking",
	starting: "inspector.review.wait.starting",
	waiting_capacity: "inspector.review.wait.vm",
	waiting_provider: "inspector.review.wait.vm",
	queued: "inspector.review.starting",
} as const;

const CLOUD_REVIEW_FAILURE_KEYS = {
	vm_paused: "inspector.review.failure.vmPaused",
	vm_stopped: "inspector.review.failure.vmStopped",
	start_timeout: "inspector.review.failure.startTimeout",
	capacity_unavailable: "inspector.review.failure.capacity",
	provider_unavailable: "inspector.review.failure.provider",
	resume_failed: "inspector.review.failure.resumeFailed",
	review_start_failed: "inspector.review.failure.reviewStart",
	session_busy: "inspector.review.failure.sessionBusy",
	vm_lost: "inspector.review.failure.vmLost",
} as const;

/** AO Cloud keeps its original run vocabulary; read it as the daemon's states. */
function cloudReviewRunStatus(status: CloudCpAOReviewRun["status"]): ReviewRunFacts["status"] {
	switch (status) {
		case "complete":
		case "delivered":
			return "completed";
		default:
			return status;
	}
}

function cloudReviewsToLocal(
	data: CloudCpSessionReviewState | undefined,
	harness: string,
): { reviews: PRReviewState[]; runs: ReviewRunFacts[] } {
	if (!data) return { reviews: [], runs: [] };
	const convert = (run: CloudCpAOReviewRun | undefined) => (run ? cloudReviewRun(run, harness) : undefined);
	return {
		reviews: data.reviews.map((review) => ({
			prNumber: review.pullRequestNumber,
			prUrl: review.pullRequestUrl,
			targetSha: review.targetSha,
			title: review.title,
			status: review.status,
			latestRun: convert(review.latestRun),
			previousRun: convert(review.previousRun),
		})),
		runs: data.runs.map((run) => cloudReviewRun(run, harness)),
	};
}

/**
 * The Reviews tab's Comments: the Orchestrator reviewer's passes and inline
 * comments beside the provider's reviews, threads and top-level comments, in
 * one list per open PR (see buildReviewBlocks). Each row's actions call the
 * same endpoints as the PR tab's comments: send to the worker, resolve, reply,
 * ask a reviewer again.
 */
function MergedReviewsSection({
	githubPRs,
	hostId,
	readOnly = false,
	isLoading,
	onOpenReviewFile,
	onWorkerMessageSent,
	prsLoaded = true,
	reviewStates,
	runs,
	session,
}: {
	/** The provider's PR summaries, with their threads once the details are read. */
	githubPRs: SessionPRSummary[];
	hostId?: string;
	/** Reached through a share: the reviews show, but only the owner acts on them. */
	readOnly?: boolean;
	isLoading: boolean;
	onOpenReviewFile?: (target: { line?: number; path: string }) => void;
	onWorkerMessageSent?: () => void;
	/** Whether the session's PR list is known; Cloud fetches it, so "no PR" waits for it. */
	prsLoaded?: boolean;
	reviewStates: PRReviewState[];
	runs: ReviewRunFacts[];
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { client: cloudClient, baseUrl: cloudBaseUrl } = useCloudCp();
	const cloudWrites = useCloudPRAccess(session).writes;
	const openInAOBrowser = useSessionBrowserLink(session);
	const workspaceKey = workspaceQueryKeyForHost(hostId);
	const sendMessageToWorker = useSendToSessionWorker(session, hostId);
	// Only a terminal session's /send limits a message's size; chat and Cloud take one whole.
	const workerMessageMaxBytes = sessionWorkerMessageMaxBytes(session);
	const openPRs = sortedPRs(session).filter((pr) => pr.state === "open" || pr.state === "draft");
	const blocks = buildReviewBlocks({
		openPRs: openPRs.map((pr) => ({ url: pr.url, number: pr.number })),
		providerPRs: githubPRs,
		// Unfiltered: a PR the SCM summary adds before the session lists it still finds its state.
		reviewStates,
		runs,
	});
	const providerUrl = (block: ReviewPRBlock) => block.provider?.url ?? block.prUrl;
	const refreshProvider = () => Promise.all([
		queryClient.invalidateQueries({ queryKey: sessionScmSummaryQueryKey(session.id, hostId) }),
		queryClient.invalidateQueries({ queryKey: workspaceKey }),
		...(session.cloud ? [
			queryClient.invalidateQueries({ queryKey: cloudPRDetailsQueryKey(session.cloud.orgId, session.id) }),
			queryClient.invalidateQueries({ queryKey: ["cloud-session-scm-summary", cloudBaseUrl, session.cloud.orgId, session.id] }),
		] : []),
	]);
	const cloud = session.cloud;
	const sendOne = async (comment: ReviewComment, block: ReviewPRBlock) => {
		if (session.cloud && comment.runId && comment.source === "orchestrator" && comment.kind === "summary") {
			// Cloud delivers the stored review through the durable control-plane queue.
			await cloudClient.sendSessionReviewToWorker(session.cloud.orgId, session.id, comment.runId);
			return;
		}
		await sendMessageToWorker(reviewCommentWorkerMessage(comment, block, workerMessageMaxBytes), t("inspector.sendToWorkerAgentError"));
	};
	const actions: ReviewCommentActions = {
		onSend: async (comment, block) => {
			await sendOne(comment, block);
			onWorkerMessageSent?.();
		},
		onSendAll: async (block, comments, onSent) => {
			if (session.cloud) {
				// One delivery per comment: each is marked as it lands, so a failure partway
				// leaves only the rest to send again.
				for (const comment of comments) {
					await sendOne(comment, block);
					onSent(comment);
				}
			} else {
				// A batch too large for one message leaves its last comments out; they stay unsent.
				const message = reviewCommentsWorkerMessage(block, comments, workerMessageMaxBytes);
				await sendMessageToWorker(message.text, t("inspector.sendToWorkerAgentError"));
				for (const comment of message.included) onSent(comment);
			}
			onWorkerMessageSent?.();
		},
		onResolve: cloud ? (cloudWrites ? async (comment, block) => {
			if (!comment.threadId) throw new AoError("CLOUD_PR_THREAD_NOT_FOUND", t("pr.comments.resolveFailed"));
			try {
				await cloudClient.resolvePullRequestThread(cloud.orgId, session.id, block.number, comment.threadId, providerUrl(block));
			} catch (error) {
				throw new AoError("CLOUD_PR_THREAD_RESOLVE_FAILED", error instanceof Error && error.message ? error.message : t("pr.comments.resolveFailed"));
			}
			void refreshProvider();
		} : undefined) : async (comment, block) => {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/comments/resolve", {
				params: { path: { sessionId: session.id } },
				body: { pullRequestUrl: providerUrl(block), commentUrl: comment.url ?? "" },
			});
			if (error) throw apiErrorException(error, t("pr.comments.resolveFailed"));
			void refreshProvider();
		},
		// Replies post as the signed-in GitHub account, as on the PR tab.
		onReply: usePreviewData || (cloud && !cloudWrites) ? undefined : cloud ? async (comment, block, body) => {
			try {
				await cloudClient.postPullRequestComment(cloud.orgId, session.id, block.number, { prUrl: providerUrl(block), body, ...(comment.threadId ? { threadId: comment.threadId } : {}) });
			} catch (error) {
				throw new AoError("CLOUD_PR_COMMENT_FAILED", error instanceof Error && error.message ? error.message : t("pr.comments.postFailed"));
			}
			await refreshProvider();
		} : async (comment, block, body) => {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/prs/{id}/comments", {
				params: { path: { id: String(block.number) } },
				body: { prUrl: providerUrl(block), body, ...(comment.threadId ? { threadId: comment.threadId } : {}) },
			});
			if (error) throw apiErrorException(error, t("pr.comments.postFailed"));
			await refreshProvider();
		},
		onRerequest: session.cloud ? undefined : async (reviewerId, block) => {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/rerequest", {
				params: { path: { sessionId: session.id } },
				body: { pullRequestUrl: providerUrl(block), reviewerId },
			});
			if (error) throw apiErrorException(error, t("inspector.rereviewRequestFailed"));
			void refreshProvider();
		},
		onViewInFile: onOpenReviewFile ? (comment) => {
			if (comment.file) onOpenReviewFile({ line: comment.line, path: comment.file });
		} : undefined,
		// A Cloud session's link has no Browser to open in here; the forge link stays.
		onOpenInBrowser: session.cloud ? undefined : openInAOBrowser,
	};
	return (
		<ReviewCommentsSection
			actions={actions}
			blocks={blocks}
			hostId={hostId}
			loading={isLoading}
			noPR={prsLoaded && blocks.length === 0}
			readOnly={readOnly}
			sessionId={session.id}
		/>
	);
}

function buildReviewerAgentConfig(
	existing: WorkspaceSession["reviewerConfig"] | undefined,
	model: string,
	mode: string,
	effort: string,
): { model?: string; mode?: string; effort?: string; permissions?: string } | undefined {
	const next = { ...existing };
	if (model) next.model = model;
	else delete next.model;
	if (mode) next.mode = mode;
	else delete next.mode;
	if (effort) next.effort = effort;
	else delete next.effort;
	return Object.keys(next).length > 0 ? next : undefined;
}

const AUTO_REVIEW_DECISION_KEYS = {
	disabled: "inspector.review.decision.disabled",
	not_worker: "inspector.review.decision.not_worker",
	terminated: "inspector.review.decision.terminated",
	not_idle: "inspector.review.decision.not_idle",
	idle_threshold_not_met: "inspector.review.decision.idle_threshold_not_met",
	session_not_found: "inspector.review.decision.session_not_found",
	missing_reviewer_harness: "inspector.review.decision.missing_reviewer_harness",
	no_pr: "inspector.review.decision.no_pr",
	review_running: "inspector.review.decision.review_running",
	already_approved: "inspector.review.decision.already_approved",
	changes_requested_same_sha: "inspector.review.decision.changes_requested_same_sha",
	cancelled_same_sha: "inspector.review.decision.cancelled_same_sha",
	failed_not_retryable: "inspector.review.decision.failed_not_retryable",
	failed_same_sha_retry_limit: "inspector.review.decision.failed_same_sha_retry_limit",
	draft_pr: "inspector.review.decision.draft_pr",
	merged_pr: "inspector.review.decision.merged_pr",
	closed_pr: "inspector.review.decision.closed_pr",
	missing_head_sha: "inspector.review.decision.missing_head_sha",
	eligible_pending_sweep: "inspector.review.decision.eligible_pending_sweep",
	triggered: "inspector.review.decision.triggered",
	planner_ineligible: "inspector.review.decision.planner_ineligible",
	planner_up_to_date: "inspector.review.decision.planner_up_to_date",
} as const;

function ReviewPanel({
	cloud = false,
	cloudRuns,
	cloudStartState,
	readOnly = false,
	notice,
	cloudReviewerHarnesses = [],
	cloudReviewerHarness = "",
	cloudReviewerDefault = "",
	cloudHarnessStatuses = [],
	cloudReviewerReady = true,
	cloudReviewerModel = "",
	cloudReviewerEffort = "",
	cloudReviewerInherited,
	isInstallingCloudHarness = false,
	cloudReviewerAgentOnly = false,
	onCloudReviewerChange,
	onCloudInstallHarness,
	request,
	autoReviewEnabled,
	autoReviewDecision,
	session,
	hostId,
	config,
	reviewStates,
	reviewerHandleId,
	reviewerSurface,
	reviewerActivityState,
	reviewerActivityHarness,
	activeReviewers,
	onOpenReviewer,
	isLoading,
	isTriggering,
	isCancelling,
	isAutoReviewSaving,
	isKilling,
	isSwitchingReviewer,
	error,
	agentCatalog,
	reviewerOverride,
	reviewerModel,
	reviewerMode,
	reviewerEffort,
	onReviewerOverrideChange,
	onTrigger,
	onCancel,
	onAutoReviewChange,
	onKill,
}: {
	autoReviewEnabled: boolean;
	autoReviewDecision?: components["schemas"]["AutoReviewDecision"];
	session: WorkspaceSession;
	hostId?: string;
	config?: ProjectConfig;
	reviewStates: PRReviewState[];
	reviewerHandleId: string;
	reviewerSurface?: components["schemas"]["ListReviewsResponse"]["reviewerSurface"];
	reviewerActivityState?: components["schemas"]["ListReviewsResponse"]["reviewerActivityState"];
	/** The reviewer reviewerActivityState describes; the selected one, not necessarily the one running. */
	reviewerActivityHarness?: string;
	activeReviewers: ReviewerSurface[];
	onOpenReviewer: (surface: ReviewerSurface) => void;
	isLoading: boolean;
	isTriggering: boolean;
	isCancelling: boolean;
	isKilling: boolean;
	isSwitchingReviewer: boolean;
	error: unknown;
	agentCatalog?: AgentCatalog;
	reviewerOverride: ReviewerHarness | "";
	reviewerModel: string;
	reviewerMode: string;
	reviewerEffort: string;
	onReviewerOverrideChange: (next: ReviewerHarness | "", config: { model?: string; mode?: string; effort?: string }) => void;
	onTrigger: () => void;
	onCancel: () => void;
	onAutoReviewChange: (enabled: boolean) => void;
	isAutoReviewSaving: boolean;
	onKill: () => void;
	/** Cloud sessions choose from only credentials connected for the session owner. */
	cloud?: boolean;
	/** Reached through a share: the reviews show, but only the owner runs them. */
	readOnly?: boolean;
	/** Cloud-only: the trigger declined to run and says why. */
	notice?: string | null;
	cloudReviewerHarnesses?: string[];
	/** Cloud-only: the session's reviewer agent; empty follows cloudReviewerDefault. */
	cloudReviewerHarness?: string;
	/** Cloud-only: the reviewer an empty cloudReviewerHarness follows (the worker's default reviewer). */
	cloudReviewerDefault?: string;
	cloudHarnessStatuses?: Array<{ harness: string; status: string; error?: string }>;
	cloudReviewerReady?: boolean;
	/** Cloud-only: the session's own reviewer model and effort; empty inherits. */
	cloudReviewerModel?: string;
	cloudReviewerEffort?: string;
	/** Cloud-only: the recorded runs, which say why one never started. */
	cloudRuns?: CloudCpAOReviewRun[];
	/** Cloud-only: what the review waits for before it starts. */
	cloudStartState?: string;
	/** Cloud-only: what an empty reviewer model and effort run with. */
	cloudReviewerInherited?: ReviewerModelConfig;
	isInstallingCloudHarness?: boolean;
	/** Cloud-only: a control plane that cannot save the reviewer's model and effort. */
	cloudReviewerAgentOnly?: boolean;
	onCloudReviewerChange?: (harness: string, config: ReviewerModelConfig) => void;
	/** What the next pass covers. Absent on a control plane that always reviews every open pull request. */
	request?: ReviewRequest;
	onCloudInstallHarness?: () => void;
}) {
	const { t } = useTranslation();
	// Cloud learns of a session's PRs from the control plane, so it counts as having one
	// while that list loads; once loaded, the list says.
	const hasOpenPR = sortedPRs(session).some((pr) => pr.state === "open" || pr.state === "draft") || (Boolean(cloud) && isLoading);
	if (hasOpenPR && isLoading) {
		return <Section surface={false} title={t("settings.models.reviewerRole")}><p className={inspectorEmptyClass}>{t("inspector.loadingReviews")}</p></Section>;
	}

	const openReviewStates = openReviewStatesFor(session, reviewStates);
	// Whichever PR happens to come first is not the reviewer to name. With one PR
	// reviewed earlier by claude-code and another running under codex, taking the
	// first run reported the wrong agent as the one working. Prefer the run
	// actually in flight, then the newest recorded one.
	const runningStates = openReviewStates.filter((review) => review.status === "running");
	const phase = reviewPhase(openReviewStates, reviewerActivityState, reviewerActivityHarness);
	// The phase and the run it describes come together: the run waiting for input, not whichever PR is first.
	// With no run for the phase, the label shows alone rather than another run's commit and timer.
	const runningRun = reviewPhaseRun(openReviewStates, phase, reviewerActivityHarness);
	// A push since the last pass leaves that pass as previousRun, and it still says when the PR was last reviewed.
	const latest = runningRun ?? newestReviewRuns(openReviewStates)[0];
	// A failed pass after a completed one still leaves the PR reviewed at that earlier pass.
	const lastCompletedRun = newestReviewRuns(openReviewStates).find((run) => run.status === "completed");
	const resolvedDefaultHarness = resolveDefaultReviewerHarness(config, session.provider);
	const selectedHarness = cloud ? cloudReviewerHarness || cloudReviewerDefault : reviewerOverride || resolvedDefaultHarness;
	const activeReviewerHarness = latest?.harness || selectedHarness;
	// The daemon records why a run failed as a code for diagnostics; people see
	// one generic line with Retry review, for manual triggers too. An automatic
	// pass's failure only shows while auto-review is on.
	const failedRuns = failedReviewRuns(openReviewStates, autoReviewEnabled);
	const reviewFailure = failedRuns[0];
	const retriesFailure = failedRuns.some((run) => !request?.prUrl || run.prUrl === request.prUrl);
	const failedPR = openReviewStates.length > 1 ? openReviewStates.find((review) => review.prUrl === reviewFailure?.prUrl) : undefined;
	const failedPRLabel = failedPR
		? reviewPRNames(sortedPRs(session).filter((pr) => pr.state === "open" || pr.state === "draft"))({ url: failedPR.prUrl, number: failedPR.prNumber })
		: undefined;
	const cloudFailure = reviewFailure ? cloudRuns?.find((run) => run.id === reviewFailure.id) : undefined;
	const reviewRunning = reviewIsRunning(openReviewStates);
	// Auto-review does not lock the reviewer or Review now: a manual pass reuses one
	// already running, and a reviewed head asks before reviewing it again.
	const reviewerControlsLocked = reviewRunning || isKilling || isSwitchingReviewer || isTriggering || isCancelling;
	const runDisabled = !hasOpenPR || isKilling || isSwitchingReviewer || isCancelling || (cloud && !cloudReviewerReady) || request?.closed || reviewRunDisabled(openReviewStates, isTriggering);
	const hasReviewerSession = reviewerHandleId.trim() !== "" ||
		Boolean(reviewerSurface?.mode === "chat" && reviewerSurface.reviewId);
	// Each live reviewer can be opened; an agent may have asked one other than the selected reviewer.
	// A Cloud reviewer runs on the control plane and has no local surface to open.
	const openableReviewers = cloud ? [] : [
		...activeReviewers,
		...(reviewerSurface && !activeReviewers.some((surface) => surface.reviewId === reviewerSurface.reviewId) ? [reviewerSurface] : []),
	];
	const canEndSession = !cloud && hasReviewerSession;
	const showMore = !readOnly && (openableReviewers.length > 0 || canEndSession);
	const killDisabled = isKilling || isCancelling || isTriggering || isSwitchingReviewer;

	return (
		<Section surface={false} title={t("settings.models.reviewerRole")}>
			<div className="flex min-w-0 select-none flex-col">
				{error ? (
					<p className="m-0 pb-2 text-xs leading-normal text-error" role="alert">
						{apiErrorMessage(error, t("inspector.reviewRequestFailed"))}
					</p>
				) : null}
				{readOnly ? null : (
					<>
						{cloud ? (
							// The same pill and menu as a local session's: agent, model, and effort.
							<div className="flex min-h-8 min-w-0 items-center justify-between gap-3 py-1">
								<span className="shrink-0 text-sm text-settings-label">{t("inspector.agent")}</span>
								<div className="flex min-w-0 items-center justify-end gap-1.5">
									<ReviewerPicker
										ariaLabel={t("inspector.selectReviewerAgent")}
										agents={cloudReviewerAgents(cloudReviewerHarnesses, cloudHarnessStatuses, session.provider)}
										isSelectable={cloudReviewerSelectable}
										defaultHarness={cloudReviewerDefault}
										value={cloudReviewerHarness}
										model={cloudReviewerModel}
										mode=""
										effort={cloudReviewerEffort}
										inheritedFor={(harness) => (harness === selectedHarness ? cloudReviewerInherited ?? {} : {})}
										projectId={session.workspaceId}
										cloudOrgId={session.cloud?.orgId}
										agentOnly={cloudReviewerAgentOnly}
										disabled={reviewerControlsLocked || isInstallingCloudHarness}
										onChange={(harness, config) => onCloudReviewerChange?.(harness, config)}
									/>
									{cloudHarnessStatuses.some(
										(entry) => entry.harness === selectedHarness && entry.status !== "ready",
									) ? (
										<Button
											loading={isInstallingCloudHarness} loadingLabel={t("settings.harness.installing")}
											disabled={reviewRunning}
											onClick={onCloudInstallHarness}
											size="sm"
											type="button"
											variant="secondary"
										>
											{t("settings.harness.install")}
										</Button>
									) : null}
								</div>
							</div>
						) : (
							// Agent, model, and effort in one menu, picked the way the chat box picks them.
							<div className="flex min-h-8 min-w-0 items-center justify-between gap-3 py-1">
								<span className="shrink-0 text-sm text-settings-label">{t("inspector.agent")}</span>
								<ReviewerPicker
									ariaLabel={t("inspector.selectReviewerAgent")}
									agents={agentCatalog?.agents}
									defaultHarness={resolvedDefaultHarness}
									value={reviewerOverride}
									model={reviewerModel}
									mode={reviewerMode}
									effort={reviewerEffort}
									inheritedFor={(harness) => inheritedReviewerConfig(config, harness)}
									projectId={session.workspaceId}
									hostId={hostId}
									disabled={reviewerControlsLocked}
									onChange={(harness, next) => onReviewerOverrideChange(harness as ReviewerHarness | "", next)}
								/>
							</div>
						)}
						<InspectorPolicyRow
							checked={autoReviewEnabled}
							description={t("inspector.review.autoReviewHint")}
							disabled={isAutoReviewSaving}
							id={`auto-review-${sessionUiKey(session.id, hostId)}`}
							label={t("inspector.review.autoReviewLabel")}
							onCheckedChange={onAutoReviewChange}
							tooltipClassName="max-w-64"
						/>
						{autoReviewDecision && (autoReviewEnabled || autoReviewDecision.code !== "disabled" || autoReviewDecision.isError) ? (
							<p
								className={cn(
									"m-0 flex min-w-0 flex-wrap items-baseline gap-x-1.5 pb-1 text-xs leading-normal",
									autoReviewDecision.isError ? "text-error" : "text-muted-foreground",
								)}
								data-auto-review-decision={autoReviewDecision.code}
								role="status"
							>
								<span className="min-w-0 break-words">
									{Object.hasOwn(AUTO_REVIEW_DECISION_KEYS, autoReviewDecision.code)
										? t(AUTO_REVIEW_DECISION_KEYS[autoReviewDecision.code as keyof typeof AUTO_REVIEW_DECISION_KEYS])
										: autoReviewDecision.reason}
								</span>
								{autoReviewDecision.evaluatedAt ? (
									<time
										className="shrink-0 tabular-nums text-passive"
										dateTime={autoReviewDecision.evaluatedAt}
										title={new Date(autoReviewDecision.evaluatedAt).toLocaleString()}
									>
										· {formatTimeCompact(autoReviewDecision.evaluatedAt)}
									</time>
								) : null}
							</p>
						) : null}
						{request && hasOpenPR && !reviewRunning ? <ReviewRequestFields disabled={isTriggering} request={request} reviewStates={openReviewStates} /> : null}
						<div className="mt-2 flex min-w-0 items-center gap-1.5">
							{reviewRunning ? (
								<Button
									loading={isCancelling} loadingLabel={t("inspector.review.cancelling")}
									className="min-w-0 flex-1 [&_svg]:size-icon-sm"
									disabled={isKilling || isSwitchingReviewer}
									onClick={onCancel}
									size="sm"
									type="button"
									variant="secondary"
								>
									<CircleStop aria-hidden="true" />
									{t("inspector.review.cancel")}
								</Button>
							) : (
								<Button
									loading={isTriggering} loadingLabel={t("inspector.review.starting")}
									className="min-w-0 flex-1"
									disabled={runDisabled}
									onClick={onTrigger}
									size="sm"
									type="button"
									variant="primary"
								>
									{retriesFailure
											? t("inspector.review.retryReview")
											: t("inspector.review.reviewNow")}
								</Button>
							)}
							{showMore ? (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button aria-label={t("inspector.review.moreActions")} size="icon-sm" title={t("inspector.review.moreActions")} type="button" variant="quiet">
											<MoreVertical aria-hidden="true" className="size-icon-sm" />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end" className="min-w-52">
										{openableReviewers.map((surface) => (
											<DropdownMenuItem
												disabled={surface.mode !== "chat" && !surface.handleId}
												key={surface.reviewId}
												onSelect={() => onOpenReviewer(surface)}
											>
												<AgentAvatar className="size-4" decorative provider={surface.harness} />
												{t("inspector.review.openReviewerNamed", { agent: agentLabel(surface.harness) })}
											</DropdownMenuItem>
										))}
										{canEndSession ? (
											<>
												{openableReviewers.length > 0 ? <DropdownMenuSeparator /> : null}
												<DropdownMenuItem disabled={killDisabled} onSelect={onKill} variant="destructive">
													<CircleStop aria-hidden="true" />
													{isKilling ? t("inspector.review.endingSession") : t("inspector.review.endSession")}
												</DropdownMenuItem>
											</>
										) : null}
									</DropdownMenuContent>
								</DropdownMenu>
							) : null}
						</div>
					</>
				)}
				<div className="mt-2">
					<ReviewStatusLine
						activeHarness={activeReviewerHarness}
						failed={Boolean(reviewFailure)}
						failedPR={failedPRLabel}
						failureCode={cloudFailure?.failureCode}
						failureMessage={cloudFailure?.failureMessage}
						hasOpenPR={hasOpenPR}
						isCancelling={isCancelling}
						lastCompleted={lastCompletedRun}
						notice={notice ?? null}
						phase={phase}
						phaseRun={runningRun}
						running={runningStates}
						selectedHarness={selectedHarness}
						startState={cloudStartState}
					/>
				</div>
			</div>
		</Section>
	);
}

/** Names a pull request in the Reviews panel: its number, after its repository when several are open across repositories. */
function reviewPRNames(openPRs: WorkspaceSession["prs"]) {
	const repositories = prsSpanRepositories(openPRs) ? prRepositoryLabels(openPRs) : undefined;
	return (pr: { url: string; number: number }) => `${repositories?.get(prRepositoryFromUrl(pr.url) ?? "") ?? ""}#${pr.number}`;
}

function ReviewRequestFields({ disabled, request, reviewStates }: { disabled: boolean; request: ReviewRequest; reviewStates: PRReviewState[] }) {
	const { t } = useTranslation();
	const hintId = useId();
	const { openPRs } = request;
	const name = reviewPRNames(openPRs);
	const label = (pr: WorkspaceSession["prs"][number]) =>
		[name(pr), reviewStates.find((review) => review.prUrl === pr.url)?.title].filter(Boolean).join(" ");
	return (
		<>
			{openPRs.length > 1 || request.closed ? (
				<div className="flex min-h-8 min-w-0 items-center justify-between gap-3 py-1">
					<span className="shrink-0 text-sm text-settings-label">{t("inspector.review.target")}</span>
					<SettingsOptionMenu
						aria-label={t("inspector.review.target")}
						disabled={disabled}
						onChange={request.setPR}
						options={[{ value: "", label: t("inspector.review.targetAll") }, ...openPRs.map((pr) => ({ value: pr.url, label: label(pr) }))]}
						placeholder={t("inspector.review.targetClosed")}
						triggerClassName="w-fit min-w-0 max-w-full"
						triggerVariant="ghost"
						value={request.prUrl}
					/>
				</div>
			) : null}
			<Textarea
				aria-describedby={hintId}
				aria-label={t("inspector.review.focus")}
				className="mt-1 field-sizing-content max-h-40 min-h-9 resize-none"
				disabled={disabled}
				maxLength={MAX_REVIEW_FOCUS}
				onChange={(event) => request.setFocus(event.target.value)}
				placeholder={t("inspector.review.focusPlaceholder")}
				rows={1}
				value={request.focus}
			/>
			<span className="sr-only" id={hintId}>{t("inspector.review.focusHint")}</span>
		</>
	);
}

/** "0:42" while a review runs; minutes past an hour keep counting ("74:05"). */
function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function useNowWhile(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	return now;
}

/**
 * One line under the Reviewer controls: what the reviewer is doing now (with
 * the commit and the time it has run), why the last pass failed, or when it
 * last reviewed. The verdict itself lives on the review in Comments.
 */
function ReviewStatusLine({
	activeHarness,
	failed,
	failedPR,
	failureCode,
	failureMessage,
	hasOpenPR,
	isCancelling,
	lastCompleted,
	notice,
	phase,
	phaseRun: runningRun,
	running,
	selectedHarness,
	startState,
}: {
	activeHarness: string;
	failed: boolean;
	/** The pull request the failure belongs to, when several are open. */
	failedPR?: string;
	/** Why a Cloud review never started. */
	failureCode?: string;
	failureMessage?: string;
	hasOpenPR: boolean;
	isCancelling: boolean;
	/** The newest completed pass, which says when the PR was last reviewed. */
	lastCompleted?: ReviewRunFacts;
	notice: string | null;
	phase: ReturnType<typeof reviewPhase>;
	/** The run behind the phase, whose commit and start time show. */
	phaseRun?: PRReviewState["latestRun"];
	running: PRReviewState[];
	selectedHarness: string;
	/** What a Cloud review waits for before it starts. */
	startState?: string;
}) {
	const { t } = useTranslation();
	const startedAt = runningRun ? runningRun.startedAt || runningRun.launchingAt || runningRun.createdAt : undefined;
	const now = useNowWhile(Boolean(phase && startedAt));
	const lineClass = "m-0 flex min-h-5 min-w-0 items-center gap-1.5 text-xs leading-normal";
	if (!hasOpenPR) return <p className={cn(lineClass, "text-muted-foreground")}>{t("inspector.review.noPRStatus")}</p>;
	if (phase) {
		const waitKey = startState && !isCancelling
			? Object.hasOwn(CLOUD_REVIEW_WAIT_KEYS, startState)
				? CLOUD_REVIEW_WAIT_KEYS[startState as keyof typeof CLOUD_REVIEW_WAIT_KEYS]
				: CLOUD_REVIEW_WAIT_KEYS.queued
			: undefined;
		const label = waitKey
			? t(waitKey)
			: isCancelling || phase === "stopping"
			? t("inspector.review.cancelling")
			: phase === "starting"
				? t("inspector.review.starting")
				: phase === "waiting_input"
					? t("inspector.review.waitingForInput")
					: t("inspector.review.reviewingPR", { prs: running.map((review) => `#${review.prNumber}`).join(", ") });
		const facts = [
			// Name the agent when it is not the one picked above (an agent asked for another).
			phase === "waiting_input" || activeHarness !== selectedHarness ? agentLabel(activeHarness) : "",
			runningRun?.targetSha && !waitKey ? runningRun.targetSha.slice(0, 7) : "",
			startedAt ? formatElapsed(now - Date.parse(startedAt)) : "",
		].filter(Boolean);
		const model = [runningRun?.reviewerModel ? agentModelDisplayLabel(activeHarness, runningRun.reviewerModel) : "", runningRun?.reviewerEffort ? formatEffortLabel(runningRun.reviewerEffort, t) : ""].filter(Boolean).join(" · ");
		return (
			<>
			<p className={lineClass} role="status">
				<Loader2 aria-hidden="true" className="size-icon-xs shrink-0 animate-spin text-working" />
				<span className="min-w-0 truncate text-foreground">{label}</span>
				{facts.length > 0 ? <span className="shrink-0 tabular-nums text-passive">{facts.join(" · ")}</span> : null}
			</p>
			{model ? <p className={cn(lineClass, "text-muted-foreground")}>{model}</p> : null}
			{runningRun?.instructions ? <p className={cn(lineClass, "text-muted-foreground")} title={runningRun.instructions}><span className="min-w-0 truncate">{t("inspector.review.focusLine", { focus: runningRun.instructions })}</span></p> : null}
			</>
		);
	}
	if (notice) return <p className={cn(lineClass, "text-muted-foreground")} role="status">{notice}</p>;
	if (failed) {
		const reason = failureCode && Object.hasOwn(CLOUD_REVIEW_FAILURE_KEYS, failureCode)
			? t(CLOUD_REVIEW_FAILURE_KEYS[failureCode as keyof typeof CLOUD_REVIEW_FAILURE_KEYS])
			: failureMessage;
		return (
			<p className={cn(lineClass, "text-error", failedPR && !failedPR.startsWith("#") && "flex-wrap gap-y-0")} role="status">
				<span className="min-w-0">{reason || t("inspector.review.lastFailed")}</span>
				{failedPR ? <span className="max-w-full shrink-0 wrap-anywhere tabular-nums text-passive">· {failedPR}</span> : null}
			</p>
		);
	}
	const lastReviewed = lastCompleted;
	if (!lastReviewed) return <p className={cn(lineClass, "text-muted-foreground")}>{t("inspector.review.notReviewedYet")}</p>;
	return (
		<p className={cn(lineClass, "text-muted-foreground")}>
			<span className="min-w-0 truncate">{t("inspector.review.lastReviewed", { time: formatTimeCompact(lastReviewed.createdAt) })}</span>
			{lastReviewed.targetSha ? <span className="shrink-0 tabular-nums text-passive">· {lastReviewed.targetSha.slice(0, 7)}</span> : null}
		</p>
	);
}

function BrowserView({
	session,
	isActive,
	browserPoppedOut,
	browserAnnotationQueue,
	onTogglePopOut,
	browserView,
	topbarHost,
	externalTabs = false,
	focusUrlRequest = 0,
	pendingNewTab = false,
}: {
	session: WorkspaceSession;
	isActive: boolean;
	browserPoppedOut: boolean;
	browserAnnotationQueue?: BrowserAnnotationQueueModel;
	onTogglePopOut?: (next: boolean) => void;
	browserView?: BrowserViewModel;
	topbarHost?: HTMLElement | null;
	externalTabs?: boolean;
	focusUrlRequest?: number;
	pendingNewTab?: boolean;
}) {
	// While maximized, the browser is a full-window overlay that covers the rail,
	// so the inspector's Browser tab has nothing to show (and must not mount a
	// second BrowserPanelView — it would fight the overlay over the shared native
	// view slot). Exit is via the overlay's own minimize button.
	const { t } = useTranslation();
	// Stable, so the memoized panel skips this view's unrelated renders.
	const togglePopOut = useCallback((next: boolean) => onTogglePopOut?.(next), [onTogglePopOut]);
	if (browserPoppedOut) {
		return (
			<div className="h-full min-h-0" data-browser-dock-target="" role="tabpanel">
				<div className={cn(inspectorEmptyClass, "flex flex-col items-center gap-2 py-10 px-5 text-center")}>
					<p className="text-control text-muted-foreground">{t("inspector.browserInCenter")}</p>
					<Button onClick={() => onTogglePopOut?.(false)} size="sm" type="button" variant="secondary">
						{t("inspector.returnToPanel")}
					</Button>
				</div>
			</div>
		);
	}

	if (!browserView || !browserAnnotationQueue) {
		return null;
	}

	return (
		<BrowserPanelView
			active={isActive}
			annotationQueue={browserAnnotationQueue}
			browserView={browserView}
			externalTabs={externalTabs}
			focusUrlRequest={focusUrlRequest}
			onTogglePopOut={onTogglePopOut ? togglePopOut : undefined}
			pendingNewTab={pendingNewTab}
			poppedOut={false}
			session={session}
			topbarHost={topbarHost}
		/>
	);
}

function FilesView({ filesView, onOpenFiles }: { filesView?: ReactNode; onOpenFiles?: () => void }) {
	const { t } = useTranslation();
	if (filesView) {
		return (
			<div className="h-full min-h-0" role="tabpanel">
				{filesView}
			</div>
		);
	}
	return (
		<div role="tabpanel">
			<div className={cn(inspectorEmptyClass, "flex flex-col items-center gap-2 px-5 py-10 text-center")}>
				<p className="text-control text-muted-foreground">{t("inspector.filesUnavailable")}</p>
				<Button disabled={!onOpenFiles} onClick={() => onOpenFiles?.()} size="sm" type="button" variant="secondary">
					{t("inspector.openFiles")}
				</Button>
			</div>
		</div>
	);
}
