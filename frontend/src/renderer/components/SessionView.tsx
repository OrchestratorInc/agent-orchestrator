import { ChatPROwners, useChatPROwners } from "../hooks/usePullRequestPreview";
import { WorkerLabelContext } from "./WorkerLabelContext";
import type { CloudErrorCopy } from "../lib/cloud-error-copy";
import { artifactTitle } from "../lib/artifacts";
import { apiErrorException } from "../lib/api-error-exception";
import { clearQuickDetailsEntry, quickDetailsEntryPending } from "../lib/quick-details-entry";
import { beginTerminalTypeAhead, cancelUnboundTerminalTypeAhead } from "../lib/terminal-type-ahead";
import { DeviceRevealWatcher } from "./DeviceRevealWatcher";
import { CloudDesktopRevealWatcher } from "./CloudDesktopRevealWatcher";
import { getApiBaseUrl } from "../lib/api-client";
import { baseUrlForHost } from "../lib/host-clients";
import { artifactAtPath } from "../../../../packages/shared/artifacts/deliverables";
import { useTransferState } from "../hooks/useSessionMovedTo";
import { isCancelledError, useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, PanelRight, SquareTerminal } from "@/components/app-icons";
import { useBlocker, useRouterState } from "@tanstack/react-router";
import { motion } from "motion/react";
import {
	Activity,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type CSSProperties,
	type ReactNode,
	type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { isFileViewCapture } from "../../shared/chat-file-reference";
import { cloudFileAnnotationOpen, fileAnnotationRange } from "../lib/file-annotation-open";
import { BrowserPanelView, useBrowserAnnotationQueue } from "./BrowserPanel";
import { CenterPane } from "./CenterPane";
import { MoveBanner, Row as BannerRow } from "./MoveBanner";
import { CloudMark } from "./CloudMark";
import { AgentAvatar } from "./AgentAvatar";
import { SplitCloseFocusedContext, SplitHiddenTabKeysContext } from "./split-pane-context";
import { agentLabel } from "../lib/agent-options";
import { useCloudAgentSwitch } from "../hooks/useCloudAgentSwitch";
import { SessionTabAgentMenuContext, SessionTabMenuButton, TabSplitMenuContext, type SessionTabAgentMenu, type TabMenuSpec, type TabSplitActions } from "./TabContextMenu";
import { useSplitPanesEnabled } from "../lib/split-panes";
import { MainViewVisibleContext, useMainViewVisible } from "../lib/main-view-visibility";
import { useSessionSplitGroups, useSplitPanesStore } from "../stores/split-panes-store";
import { SessionPane } from "./SessionPane";
import { EarlyTypingSessionContext } from "./chat/ChatComposer";
import { notifySessionPaneFocus, registerSessionPaneTarget } from "../lib/session-pane-target";
import { isArchivedSession } from "../lib/standalone-archive";
import { PANE_HEADER_PX, SplitDivider, SplitGroupTab, SplitJunction, SplitPaneHeader, SplitPaneTerminal, findJunctions, type SplitGroupMember } from "./SplitView";
import { WorkspaceEntryIcon } from "./WorkspaceEntryIcon";
import { registerPaneDropTarget, tabDropLine, type PaneDropResolution } from "../lib/pane-drag";
import {
	containsPoint,
	halfOf,
	edgeAt,
	expandGroupTabOrder,
	evenOutAround,
	GROUP_KEY_PREFIX,
	groupContaining,
	groupTabKey,
	layoutBoxes,
	layoutCss,
	leafKeys,
	MIN_PANE_PX,
	newGroupId,
	placeInGroup,
	reconcileGroups,
	SESSION_TAB_KEY,
	sessionPaneId,
	sessionPaneKey,
	setRatioAt,
	splitBeside,
	toClientRect,
	ungroupById,
	withoutTab,
	type ClientRect,
	type SplitSide,
	type TabGroup,
} from "../lib/pane-split";
import {
	describePaneLayout,
	latestPaneLayout,
	PaneCommandError,
	registerPaneSession,
	reportPaneLayout,
	type PaneCommandHandler,
	type PaneLayout,
	type PaneTabDescription,
} from "../lib/pane-relay";
import { useShellAgentStore } from "../stores/shell-agent-store";
import { createTerminalMux, muxUrlFromApiBase } from "../lib/terminal-mux";
import type { FileOpenOptions, FileViewMode } from "./FileContentPane";
import { SessionChatSurface } from "./chat/SessionChatSurface";
import { ComposerBrowserControl } from "./chat/ComposerBrowserControl";
import { openingStartFor } from "./chat/LaunchSettingsBar";
import { OrchestratorBotEra } from "./bots/OrchestratorBotEra";
import { orchestratorChatItems } from "../lib/bot-chat";
import { CHAT_EVENTS_SAFETY_POLL_MS, CloudSessionChatSurface } from "./chat/CloudSessionChatSurface";
import { useCloudOpening } from "../lib/cloud-opening";
import { ReviewerChatSurface } from "./chat/ReviewerChatSurface";
import { CloudReviewerChatSurface } from "./chat/CloudReviewerChatSurface";
import { SessionInspectorRail, initialInspectorSize, inspectorSizing, sizingGeometryEqual, INSPECTOR_SPRING_MS, type InspectorSizing } from "./SessionInspectorRail";
import { SessionFiles } from "./SessionFiles";
import { CloudSuggestionSessionBanner } from "./cloud-suggestions/CloudSuggestionSessionBanner";
import { FilesTopbarHostContext } from "./files-topbar-host";
import { CloudSessionStartupError } from "./CloudSessionStartupError";
import { FreeCloudUsedDock, useFreeCloudUsedSession } from "./FreeCloud";
import { planHoldsOpenWake } from "../lib/cloud-plan-pause";
import { CloudSessionStartupLoader } from "./CloudSessionStartupLoader";
import { DirtyFileCloseDialog } from "./DirtyFileCloseDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { setUnsavedFileQuitGuard } from "../lib/unsaved-file-guard";
import type { WorkspaceSession } from "../types/workspace";
import { parseChatDraftBoundaryKinds, type ChatDraftBoundaryKind } from "../../shared/chat-draft-risk";
import { SessionFileTab } from "./SessionFileTabs";
import { SessionFileWorkspace } from "./SessionFileWorkspace";
import { SessionFilesPopOut } from "./SessionFilesPopOut";
import { sessionPreviewUnavailable, warmSessionArtifactPreviews } from "../lib/artifact-preview";
import { nextArtifactRequestKey } from "../lib/artifact-requests";
import { SessionBrowserPopOut } from "./SessionBrowserPopOut";
import { inspectorPanelDef, InspectorPanelVisibleContext, SessionInspector } from "./SessionInspector";
import { sessionTabId, sessionTabView } from "../lib/session-panel";
import { openArtifactPath } from "../lib/open-artifact";
import { CenterNewTabMenu, CHAT_ONLY_AGENTS } from "./CenterNewTabMenu";
import { ComputerUsePreview } from "./ComputerUsePreview";
import {
	QUICK_DETAILS_DOCK_MIN_WIDTH_PX,
	QUICK_DETAILS_INSET_PX,
	QUICK_DETAILS_RESERVE_PX,
	SessionQuickDetailsFloatingPanel,
	SessionQuickDetailsPanel,
	SessionQuickDetailsTrigger,
} from "./SessionQuickDetails";
import { SessionArchiveDialog, type SessionArchiveChoice } from "./SessionArchiveDialog";
import { useTabChats } from "../hooks/useTabChats";
import { useTerminateSession } from "../hooks/useTerminateSession";
import { useLatestCallback } from "../hooks/useStable";
import { useNavigate } from "@tanstack/react-router";
import { consumeInputReveal, projectNavigateTarget, sessionNavigateTarget, useNavigateToSession } from "../lib/navigate-to-session";
import { getSessionRowIndicator } from "../lib/session-presentation";
import { SessionStatusDot } from "./Sidebar";
import { PRTabChip, PRTabPane } from "./PRTabPane";
import { activatePRTab, closePRTab, deactivatePRTab, movePRTabToCenter, movePRTabToSidebar, openPRTab, prTabKey, prTabUrl, tabChatId, tabChatTab, usePRTabs } from "../lib/pr-tabs";
import { createDockDropTarget, registerDockMover } from "../lib/tab-dock";
import { closeSidebarTab, isDockableView, panelTabId, panelTabView } from "../lib/dock-panels";
import { DockedPanelChip, DockedPanelHost, DockedSessionChip } from "./DockedPanel";
import { samePRUrl, sessionPRDisplaySummaries } from "../lib/pr-display";
import { useSessionScmSummary } from "../hooks/useSessionScmSummary";
import { useFullscreenArtifact, type ArtifactOpenRequest } from "./SessionArtifactsView";
import { SessionTopbarActions } from "./SessionTopbarActions";
import { captureTopbarAction } from "../lib/topbar-telemetry";
import { PageTopbar, PageTopbarTrailingAction } from "./PageTopbar";
import { SessionTopbarHost, SessionTopbarScope } from "./SessionTopbarPortal";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useAgentAccountLabel } from "../hooks/useAgentAccounts";
import { cloudAgentAccountName, useCloudAgentAccounts } from "../hooks/useCloudAgentAccounts";
import { useIsCloudSessionCreator } from "../hooks/useCloudAgentSwitch";
import { useBrowserActivityReveal } from "../hooks/useBrowserActivityReveal";
import { useBrowserView } from "../hooks/useBrowserView";
import { useSessionBrowserLink } from "../hooks/useSessionBrowserLink";
import { AppBrowserLinkContext } from "./AppLink";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import {
	adoptedShellHandle,
	shellTabIdentity,
	useCloseShellTerminal,
	useOpenShellTerminal,
	useRenameShellTerminal,
	useShellTerminals,
} from "../hooks/useShellTerminals";
import { useSessionInterfaceSwitch } from "../hooks/useSessionInterfaceSwitch";
import { SESSION_WORKSPACE_ID } from "../hooks/useHeldSession";
import { canResumeAgent, resumeAgentOnOpen, resumeMayRecover, resumeOpenElsewhere } from "../hooks/useCanResumeAgent";
import { trackImportFirstOpen, useImportedAgentBlock } from "../lib/session-import";
import { useSessionInterfaceTransitionStatus } from "../hooks/useSessionInterfaceTransition";
import { conversationQueryKey } from "../hooks/useConversation";
import { capturePendingFileAttachmentsForSession, discardCapturedPendingFileAttachments } from "../hooks/useFileAttachments";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { CloudCpError, type CloudCpAOReviewRun, type CloudCpClientEvent, type CloudCpSessionReviewState } from "../lib/cloud-cp";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { sessionWasSharedWithYou } from "../lib/shared-session-memory";
import {
	refetchCloudProjectsForUnknownSessions,
	refreshCloudSessionLifecycle,
	markSessionArchived,
	toCloudWorkspaceSession,
	useCloudSessionQuery,
	useRemoteHostWorkspacesQuery,
	useRemoteSessionProject,
	useRemoteWorkspaces,
	sameActivityIgnoringClock,
	useWorkspaceQuery,
	useWorkspaceSession,
	workspaceQueryKeyForHost,
} from "../hooks/useWorkspaceQuery";
import { withOptimisticSessionTitle } from "../hooks/optimistic-session-titles";
import { subscribeChatReveal } from "../lib/chat-context-bus";
import { cloudCheckoutOnOpen } from "../../../../packages/shared/cloud/session-lifecycle";
import { cloudChatStartingInPlace, cloudLifecycleStage, cloudSessionFacts, cloudStartupProblem, cloudWaitingOnProvider, isCloudPausedStage, isWorkspaceFailure, requestCloudWorkspaceCheckout, resumeCloudSession } from "../lib/cloud-lifecycle";
import { cloudWorkerStartingWait, recordCloudWorkspaceStartupEvent, WORKSPACE_STARTUP_EVENT_TYPES } from "../lib/cloud-worker-starting";
import { CLOUD_DESKTOP_FEATURE, SHARE_FEATURE, startsInPlace } from "../lib/cloud-offering";
import { takeCloudPaneSplit } from "../lib/cloud-pane";
import { useCloudSessionEventListener, useCloudSessionEventStream } from "../hooks/useCloudSessionEvents";
import { latestScriptRun, SCRIPT_RUN_END_EVENTS, SCRIPT_STEP_EVENT } from "../lib/cloud-script-runs";
import { CLOUD_CHAT_NEWEST, cloudChatHistoryKey, type CloudChatHistory } from "../lib/cloud-chat-history";
import { cloudChatEventsQueryKey, cloudScriptStepsQueryKey, recordCloudScriptStepEvents, useCachedQueryData, useCloudScriptRuns } from "../hooks/useCloudScriptRuns";
import { useTerminalResetStore } from "../stores/terminal-reset-store";
import { useSessionSwitchStore } from "../stores/session-switch-store";
import { sessionReadKey, useSessionReadStore } from "../stores/session-read-store";
import { apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { useChatViewLease } from "../hooks/useChatViewLease";
import { useHostConnection } from "../hooks/useHostConnection";
import { sessionReviewsQueryKey } from "../lib/session-reviews";
import { useSavedRowState } from "../lib/sidebar-snapshot";
import { SavedRowGone } from "./SavedRowGone";
import { HOST_UNREACHABLE_CODES, sessionHostId, sessionUiKey } from "../lib/hosts";
import { localFileDetailFromInspect, resolveSessionWorkspacePath, sessionLocalFileQueryKey, sessionWorkspaceFilesQueryOptions, type FilesSource, type WorkspaceFilesResponse } from "../hooks/useSessionWorkspaceFiles";
import { isAbsoluteFileReference, matchWorkspaceFilePath, normalizeWorkspaceFileReference } from "../lib/workspace-file-path";
import { isKnownTextFilePath, isUnpreviewableBinaryPath } from "../../shared/local-file";
import { fileMediaKind } from "../lib/file-media";
import { openLocalFileInDefaultApp } from "../lib/open-default-app";
import { markFileViewerPerformance } from "../lib/file-viewer-performance";
import { filesProjectKind } from "../lib/files-review-selection";
import { aoBridge } from "../lib/bridge";
import {
	chatDraftDialogCopy,
	chatDraftDiscardWarning,
	getChatDraftBoundaries,
	getWindowChatDraftRisks,
	setWindowChatDraftRisk,
	subscribeChatDraftBoundaries,
} from "../lib/chat-draft-boundary";
import {
	activateSessionFile,
	closeSessionFile,
	EMPTY_SESSION_FILE_TABS,
	openSessionFile,
 sessionFileTabKey,
	type SessionFileTabState,
} from "../lib/session-file-tabs";
import { isMacPlatform } from "../lib/platform";
import { useShell, useShellMaybe } from "../lib/shell-context";
import { HostReconnectingEmpty } from "./HostOfflineStatus";
import { cn } from "../lib/utils";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { canArchiveWorkerSession, isOrchestratorSession, isWorkerTarget, isScratchpadWorkspace, resolveNextNavigationAfterSessionKill, sessionAgentExited, sessionIsActive, STANDALONE_WORKSPACE_ID, type SessionArtifact, type WorkspaceSummary } from "../types/workspace";
import { terminalTargetBelongsToSession, type TerminalTarget } from "../types/terminal";
import { useCloudSessionPresence } from "../hooks/useCloudSessionPresence";
import { CloudSessionNotificationReader } from "./CloudSessionNotificationReader";
import { SessionNotificationReader } from "./SessionNotificationReader";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { SessionPeopleControl } from "./SessionPeople";
import { SessionAccessTag } from "./teams/SessionAccessTag";
import { SharedProjectPanel } from "./SharedProjectPanel";
import { useSessionMenuAvailable } from "../hooks/useAppMenuCommand";
import { focusAfterPaint, useSessionShortcut } from "../hooks/useAppShortcut";
import { tabShortcutsTargetInspector } from "../lib/inspector-shortcut-scope";
import { queryShown } from "../lib/dom-selectors";
import { KeepRecentAlive } from "./KeepRecentAlive";
import { openComposerModelPicker, toggleComposerDictation } from "../lib/composer-shortcuts";
import { inspectorIsOpen, isBrowserInspectorView, shownInspectorView, useResolvedTheme, useUiStore, type InspectorView } from "../stores/ui-store";
import { localComputerUseSessionId, pollsComputerUseTimeline, useComputerUseTimeline } from "../hooks/useComputerUseTimeline";
import { useComputerUseRunsElsewhere } from "../hooks/useComputerUseRunsElsewhere";
import { useReportSessionRead } from "../hooks/useReportSessionRead";
import { useSettings } from "../hooks/useSettings";
import { useSideChatTab, useSideChatsAvailable } from "../lib/side-chats";
import {
	INSPECTOR_SEPARATOR_RESERVE_PX,
	inspectorMaxWidthCss,
} from "../lib/inspector-width";

type CenterFileOpenRequest = { path?: string; source?: FileOpenOptions["source"]; annotationRange?: FileOpenOptions["annotationRange"]; previousPath?: string; commitSha?: string; editing: boolean; key: number; line?: number; mode: FileViewMode; scope?: FileOpenOptions["scope"] };
const EMPTY_AUXILIARY_TAB_ORDER: string[] = [];
// Centre-file open requests take keys from this process-wide counter, not a
// per-mount one: the display mode remembered for a request (ui-store) outlives a
// SessionView remount, so a new request must never reuse a recorded key.
let lastCenterFileRequestKey = 0;
function nextCenterFileRequestKey(): number {
	lastCenterFileRequestKey += 1;
	return lastCenterFileRequestKey;
}
// The inspector tab labels respond to the tablist's remaining width. The
// 239px tablist breakpoint plus the 76px pinned-action reserve and 10px leading
// inset gives a 325px inspector breakpoint for the animation lock.
const INSPECTOR_COMPACT_MAX_PX = 325;
const TOPBAR_SECONDARY_COMPACT_MAX_PX = 759;
const isMac = isMacPlatform();
const noDragStyle = isMac ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;

type ReviewsResponse = components["schemas"]["ListReviewsResponse"];
type ReviewerSurface = components["schemas"]["DomainReviewerSurface"];
type ReviewerTerminalTarget = { handleId: string; harness: string };
type ReviewerChatTarget = { reviewId: string; harness: string };

type BrowserPopOutPhase = "docked" | "mounting" | "open";
type BrowserPopOutState = {
	sessionId: string;
	phase: BrowserPopOutPhase;
};

function topbarSecondaryLabelMode(width: number): "compact" | "expanded" {
	return width <= TOPBAR_SECONDARY_COMPACT_MAX_PX ? "compact" : "expanded";
}

function previewRevealKey(previewUrl?: string, previewRevision?: number): string {
	const target = previewUrl?.trim();
	if (!target) return "";
	if (typeof previewRevision === "number") return `revision:${previewRevision}`;
	return `url:${target}`;
}

function browserIsVisible(sessionId: string, browserPoppedOut: boolean): boolean {
	if (browserPoppedOut) return true;
	const { inspectorSessions } = useUiStore.getState();
	return inspectorIsOpen(inspectorSessions, sessionId) && isBrowserInspectorView(shownInspectorView(inspectorSessions, sessionId));
}

// workingReviewerSurface is the live reviewer to show when the selected one is
// idle but another is working (an agent asked a different reviewer). The
// selected reviewer fields keep meaning the session's selected reviewer.
function workingReviewerSurface(data?: ReviewsResponse): ReviewerSurface | undefined {
	const active = data?.activeReviewers ?? [];
	if (active.some((surface) => surface.reviewId === data?.reviewerSurface?.reviewId)) return undefined;
	return active[0];
}

function reviewerTerminalFromReviews(data?: ReviewsResponse, selected?: TerminalTarget): ReviewerTerminalTarget | undefined {
	// Several reviewers can run on one worker at once. The reviewer tab follows
	// whichever live reviewer the user opened (from the inspector), and
	// otherwise shows the selected reviewer, or the working one when it is idle.
	if (selected?.kind === "reviewer") {
		const opened = data?.activeReviewers?.find((surface) => surface.mode !== "chat" && surface.handleId === selected.handleId);
		if (opened?.handleId) return { handleId: opened.handleId, harness: opened.harness || selected.harness };
	}
	const working = workingReviewerSurface(data);
	if (working) return working.mode !== "chat" && working.handleId ? { handleId: working.handleId, harness: working.harness || "codex" } : undefined;
	if (data?.reviewerSurface?.mode === "chat") return undefined;
	const handleId = data?.reviewerHandleId?.trim();
	if (!handleId) return undefined;
	const latest = data?.reviews?.find((review) => review.latestRun)?.latestRun;
	return { handleId, harness: data?.reviewerHarness || latest?.harness || "codex" };
}

function cloudReviewRunForTerminal(
	data: CloudCpSessionReviewState | undefined,
	terminalID: string,
): CloudCpAOReviewRun | undefined {
	return data?.runs.find((run) => run.reviewerTerminalId === terminalID);
}

function cloudReviewerChatFromReviews(data: CloudCpSessionReviewState | undefined): ReviewerChatTarget | undefined {
	const surface = data?.reviewerSurface;
	return surface?.mode === "chat" && surface.reviewId ? { reviewId: surface.reviewId, harness: surface.harness || "claude-code" } : undefined;
}

function reviewerChatFromReviews(data?: ReviewsResponse): ReviewerChatTarget | undefined {
	const surface = workingReviewerSurface(data) ?? data?.reviewerSurface;
	if (surface?.mode !== "chat" || !surface.reviewId) return undefined;
	return { reviewId: surface.reviewId, harness: surface.harness || "codex" };
}

/**
 * Owns the inspector rail's open state. Opening or closing the rail re-renders
 * this host, the rail and the top bar button, not SessionView: a toggle used to
 * re-render the whole chat and the inspector's content before the slide could
 * start, a few hundred milliseconds in a long chat. The content reads whether
 * it is on screen from InspectorPanelVisibleContext.
 */
function SessionInspectorRailHost({
	uiSessionId,
	deferMount = false,
	hasDockedPanels = false,
	children,
	onPanelVisibleChange,
	onRestoreSessionLayout,
	renderQuickDetails,
	floatingPreview,
	sizing,
	splitRef,
	stopTerminalLiveResize,
}: {
	uiSessionId: string;
	deferMount?: boolean;
	hasDockedPanels?: boolean;
	children: ReactNode;
	onPanelVisibleChange: (visible: boolean) => void;
	onRestoreSessionLayout: () => void;
	/** The floating Quick Details card, rendered under the rail, given whether the full inspector is open. */
	renderQuickDetails?: (inspectorOpen: boolean) => ReactNode;
	floatingPreview?: ReactNode;
	sizing: InspectorSizing;
	splitRef: RefObject<HTMLDivElement | null>;
	stopTerminalLiveResize: () => void;
}) {
	const isOpen = useUiStore((state) => inspectorIsOpen(state.inspectorSessions, uiSessionId));
	const [settledClosed, setSettledClosed] = useState(!isOpen);
	// Clear settledClosed during render on open so SessionInspector un-hides in
	// the same commit instead of triggering a second render inside useEffect.
	if (isOpen && settledClosed) setSettledClosed(false);
	// A closed sidebar must not count as visible because the last session's was open.
	const [settledKey, setSettledKey] = useState(uiSessionId);
	if (settledKey !== uiSessionId) {
		setSettledKey(uiSessionId);
		setSettledClosed(!isOpen);
	}
	const panelVisible = isOpen || !settledClosed;
	const [deferredReadyKey, setDeferredReadyKey] = useState<string | null>(null);
	const [wasClosedKey, setWasClosedKey] = useState<string | null>(() => (isOpen ? null : uiSessionId));
	if (!isOpen && wasClosedKey !== uiSessionId) {
		setWasClosedKey(uiSessionId);
	}
	if (
		deferredReadyKey !== uiSessionId &&
		(hasDockedPanels || !deferMount || (isOpen && wasClosedKey === uiSessionId))
	) {
		setDeferredReadyKey(uiSessionId);
	}
	const deferredReady = deferredReadyKey === uiSessionId;
	const shouldMountChildren = hasDockedPanels || !deferMount || deferredReady;
	useEffect(() => {
		if (shouldMountChildren) return;
		let cancelled = false;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		const frameId = window.requestAnimationFrame(() => {
			if (cancelled) return;
			if (panelVisible) {
				setDeferredReadyKey(uiSessionId);
				return;
			}
			timeoutId = setTimeout(() => {
				if (!cancelled) setDeferredReadyKey(uiSessionId);
			}, 0);
		});
		return () => {
			cancelled = true;
			window.cancelAnimationFrame(frameId);
			if (timeoutId !== undefined) clearTimeout(timeoutId);
		};
	}, [panelVisible, shouldMountChildren, uiSessionId]);
	const motionReadyRef = useRef<string | null>(null);
	const handleCloseAnimationComplete = useCallback(() => {
		setSettledClosed(true);
	}, []);
	// Another session's layout lands at once, settled.
	useLayoutEffect(() => {
		if (motionReadyRef.current === uiSessionId) return;
		setSettledClosed(!isOpen);
		stopTerminalLiveResize();
		onRestoreSessionLayout();
	}, [isOpen, uiSessionId, stopTerminalLiveResize, onRestoreSessionLayout]);
	useEffect(() => {
		if (motionReadyRef.current !== uiSessionId) return;
		if (isOpen) {
			setSettledClosed(false);
		}
	}, [isOpen, uiSessionId]);
	useEffect(() => {
		motionReadyRef.current = uiSessionId;
		return () => {
			motionReadyRef.current = null;
		};
	}, [uiSessionId]);
	useEffect(() => stopTerminalLiveResize, [stopTerminalLiveResize]);
	useLayoutEffect(() => {
		onPanelVisibleChange(panelVisible);
	}, [panelVisible, onPanelVisibleChange]);
	useEffect(() => () => onPanelVisibleChange(false), [onPanelVisibleChange]);
	return (
		<SessionInspectorRail
			sessionKey={uiSessionId}
			isOpen={isOpen}
			onCloseAnimationComplete={handleCloseAnimationComplete}
			quickDetails={renderQuickDetails?.(isOpen)}
			floatingPreview={floatingPreview}
			sizing={sizing}
			settledClosed={!isOpen && settledClosed}
			splitRef={splitRef}
		>
			{shouldMountChildren ? (
				<InspectorPanelVisibleContext.Provider value={panelVisible}>{children}</InspectorPanelVisibleContext.Provider>
			) : null}
		</SessionInspectorRail>
	);
}

/** Whether two session snapshots differ only in per-second activity timestamps. */
function sameSessionIgnoringActivityClock(a: WorkspaceSession | undefined, b: WorkspaceSession | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const keysA = Object.keys(a) as (keyof WorkspaceSession)[];
	const keysB = Object.keys(b) as (keyof WorkspaceSession)[];
	if (keysA.length !== keysB.length) return false;
	for (const key of keysA) {
		if (key === "updatedAt") continue;
		if (key === "activity") {
			if (!sameActivityIgnoringClock(a.activity, b.activity)) return false;
			continue;
		}
		if (!Object.is(a[key], b[key])) return false;
	}
	return true;
}

/** Keeps the previous session identity while only activity timestamps tick. */
function useStableSessionForChat(session: WorkspaceSession | undefined): WorkspaceSession | undefined {
	const ref = useRef<WorkspaceSession | undefined>(session);
	if (!sameSessionIgnoringActivityClock(ref.current, session)) {
		ref.current = session;
	}
	return ref.current;
}

/** The top bar's Quick Details toggle: hidden while the full inspector is open, subscribed on its own like the inspector's. */
function QuickDetailsTriggerSlot({ uiSessionId, isOpen, onToggle }: { uiSessionId: string; isOpen: boolean; onToggle: () => void }) {
	const inspectorOpen = useUiStore((state) => inspectorIsOpen(state.inspectorSessions, uiSessionId));
	return inspectorOpen ? null : <SessionQuickDetailsTrigger isOpen={isOpen} onToggle={onToggle} />;
}

/** The top bar's inspector toggle, subscribed on its own so its label follows the rail without re-rendering SessionView. */
function InspectorToggleButton({ uiSessionId, showBrowserUnseen, onToggle }: { uiSessionId: string; showBrowserUnseen: boolean; onToggle: () => void }) {
	const { t } = useTranslation();
	const isOpen = useUiStore((state) => inspectorIsOpen(state.inspectorSessions, uiSessionId));
	const label = isOpen ? t("shell.closeInspector") : t("shell.openInspector");
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button type="button" size="icon-sm"
					data-telemetry-id="topbar.inspector"
					aria-label={label}
					aria-pressed={isOpen}
					onClick={onToggle}
					style={noDragStyle}
					variant="quiet"
				>
					<span className="relative inline-flex">
						<PanelRight className="size-icon-sm" aria-hidden="true" />
						{showBrowserUnseen && !isOpen ? (
							<span
								aria-hidden="true"
								className="pointer-events-none absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-primary ring-2 ring-background"
								data-testid="orchestrator-browser-unseen-indicator"
							/>
						) : null}
					</span>
				</Button>
			</TooltipTrigger>
			<TooltipContent shortcut="toggle-inspector" side="bottom">
				{label}
			</TooltipContent>
		</Tooltip>
	);
}

type SessionViewProps = {
	linkScope?: "cloud" | "local";
	sessionId: string;
	cloudOrgId?: string;
	projectId?: string;
	hostId?: string;
};

// The session detail screen: terminal + git rail, with shared tab-strip chrome
// and session actions inside the center panel on every desktop platform.
// Rendered by both the project-scoped and cross-project session routes.
// The persistent shell cache owns terminal lifetime by logical session + handle:
// route switches retain the xterm instance and latest output, while a replacement
// handle gets a clean xterm/mux binding.
//
// The inspector uses the same Motion spring as the left sidebar (gap width +
// x-transform). Summary/Reviews/Files share a utility width, while Browser
// automatically grows into a co-work canvas. Chat readability clamps either
// profile before the conversation can become unusably narrow.
// Startup steps: 0 creating the workspace, 1 connecting to the worker,
// 2 preparing the repository and agent, 3 connecting the terminal. The
// workspace exists once the sandbox reaches "bootstrapping" (the provider
// reports it running and AO is starting its worker inside); "requested" and
// "provisioning" are still creating it.
function cloudStartupStage(observedState: string | undefined, workerConnected: boolean, terminalOnly = false): number {
	return terminalOnly ? 3
		: workerConnected && (observedState === "bootstrapping" || observedState === "running") ? 2
		: observedState === "bootstrapping" || observedState === "running" ? 1
		: 0;
}

/** How often the startup screen reads the session's events while their stream is down or still opening. */
const STARTUP_EVENTS_POLL_MS = 2_000;

/**
 * The furthest startup step a session's events confirm, with when it was
 * reached. Events from before the cutoff are an earlier epoch's: one can hold
 * agent.ready long before this workspace restarted.
 */
function startupEventProgress(events: readonly CloudCpClientEvent[], cutoff: number): { index: number; since: string } | undefined {
	let latest: { index: number; since: string } | undefined;
	for (const event of events) {
		const occurredAt = Date.parse(event.createdAt);
		if (!Number.isFinite(occurredAt) || occurredAt < cutoff) continue;
		const index = event.type === "worker.connected" || event.type === "worker.ready" ? 2
			: event.type === "agent.ready" ? 3
			: undefined;
		if (index !== undefined) latest = { index, since: event.createdAt };
	}
	return latest;
}

const STARTUP_EVENT_TYPES: readonly string[] = [...new Set([...WORKSPACE_STARTUP_EVENT_TYPES, SCRIPT_STEP_EVENT, ...SCRIPT_RUN_END_EVENTS])];
/** The longest a running Setup step can go without an event: its 120 minute limit, with room to report. */
const SETUP_STEP_QUIET_MAX_MS = 150 * 60_000;
const PANE_SPLIT_EVENT_TYPES: readonly string[] = ["pane.split"];

function CloudSessionLifecycleLoader({ sessionId, orgId, createdAt, observedState, workerConnected, terminalOnly, completed = false, startupNote, coderWorkspaceUrl, eventsFromChat = false, resolving = false, queuedMessage, onArchive }: {
	sessionId: string; orgId: string; createdAt?: string; observedState?: string; workerConnected: boolean; terminalOnly: boolean; completed?: boolean; startupNote?: string; coderWorkspaceUrl?: string; queuedMessage?: string;
	/** Archives the session: the way out of a start that does not finish. */
	onArchive?: () => void;
	/**
	 * The session's events are the chat's to read: its Chat surface is mounted
	 * under this screen (it reads them as it opens, then polls only as a safety
	 * net while the stream is up), or the session has not resolved yet and may
	 * be one. The steps then follow the chat's list rather than a poll here.
	 */
	eventsFromChat?: boolean;
	/** The session has not resolved, so no chat is mounted to read its events yet. */
	resolving?: boolean;
}) {
	const { baseUrl, client } = useCloudCp();
	const queryClient = useQueryClient();
	// Under a Chat session the steps follow the chat's own list of the events.
	const chatEventsKey = cloudChatEventsQueryKey(orgId, sessionId);
	const followsChat = Boolean(orgId) && !terminalOnly && eventsFromChat;
	const chatEvents = useCachedQueryData<CloudCpClientEvent[]>(chatEventsKey, followsChat);
	const chatHistory = useCachedQueryData<CloudChatHistory>(cloudChatHistoryKey(orgId, sessionId), followsChat);
	// A chat holding only its newest events can lack this start's Setup run: read the step log itself.
	const setupBeforeChat = Boolean(chatEvents && chatHistory?.hasOlder);
	const chatGeneration = chatHistory?.generation;
	useEffect(() => {
		if (setupBeforeChat) void queryClient.invalidateQueries({ queryKey: cloudScriptStepsQueryKey(orgId, sessionId), exact: true });
	}, [chatGeneration, orgId, queryClient, sessionId, setupBeforeChat]);
	const replayCutoff = useRef(Date.now() - 60 * 60 * 1_000);
	const runningSetupCutoff = useRef(Date.now() - SETUP_STEP_QUIET_MAX_MS);
	// The project's Setup log, fed by this loader's own stream and poll below,
	// or read from the chat's own list under a Chat session.
	const scriptRuns = useCloudScriptRuns(orgId || undefined, sessionId, { fetch: setupBeforeChat });
	const newestSetup = terminalOnly ? undefined : latestScriptRun(scriptRuns, "setup");
	// One from before both the chat's window and the cutoff is an earlier start's.
	const earlierSetup = setupBeforeChat && newestSetup && newestSetup.lastSequence < (chatEvents?.[0]?.sequence ?? 0)
		&& Date.parse(newestSetup.lastEventAt ?? "") < (newestSetup.status === "running" ? runningSetupCutoff : replayCutoff).current;
	const latestSetup = earlierSetup ? undefined : newestSetup;
	const setupRun = latestSetup?.status === "running" || latestSetup?.status === "failed" ? latestSetup : undefined;
	const factIndex = cloudStartupStage(observedState, workerConnected, terminalOnly);
	const [factProgress, setFactProgress] = useState({ index: factIndex, since: createdAt ?? new Date().toISOString() });
	const [remoteProgress, setRemoteProgress] = useState({ index: factIndex, since: createdAt ?? new Date().toISOString() });
	const [progress, setProgress] = useState({ index: terminalOnly ? 3 : 0, since: createdAt ?? new Date().toISOString() });
	// The loader comes down once the sessions list says the worker connected.
	// Its own stream and poll learn that first, and refresh the list then
	// instead of leaving the loader up until the list's next poll.
	const listedConnected = useRef(workerConnected);
	listedConnected.current = workerConnected;
	const mountedAt = useRef(Date.now());
	// The loader's own poll learns the workspace link as soon as the workspace
	// exists, ahead of the session list's slower refresh.
	const [polledWorkspaceUrl, setPolledWorkspaceUrl] = useState<string>();
	// The session's shared event stream, from its start: the Setup log and the
	// stages need every one of their events. Once a mounted chat has its list they
	// follow that, and asking from the start would replay the conversation to it.
	const streamOpen = useCloudSessionEventStream({
		baseUrl,
		orgId,
		sessionId,
		enabled: !terminalOnly && (!eventsFromChat || resolving || !chatEvents),
		types: STARTUP_EVENT_TYPES,
		resumeAfter: () => (eventsFromChat ? queryClient.getQueryData<CloudCpClientEvent[]>(chatEventsKey)?.at(-1)?.sequence : undefined) ?? 0,
		onEvent: (event) => {
			if (event.sessionId === sessionId) recordCloudScriptStepEvents(queryClient, orgId, sessionId, [event]);
			if (orgId) recordCloudWorkspaceStartupEvent(orgId, sessionId, event);
			const occurredAt = Date.parse(event.createdAt);
			if (event.sessionId !== sessionId || !Number.isFinite(occurredAt) || occurredAt < replayCutoff.current) return;
			// sandbox.provisioning only marks the start of workspace creation;
			// the workspace's completion comes from the observed state above.
			const index = event.type === "worker.connected" || event.type === "worker.ready" ? 2
				: event.type === "agent.ready" ? 3
				: undefined;
			if (index !== undefined) setProgress((current) => index > current.index ? { index, since: event.createdAt } : current);
			// A connect from before this loader (allowing for clock skew) is an
			// earlier worker's, not the one it waits for.
			if (index === 2 && !listedConnected.current && occurredAt >= mountedAt.current - 5_000) void refreshCloudSessionLifecycle(queryClient);
		},
	});
	useEffect(() => {
		setFactProgress((current) => current.index === factIndex ? current : { index: factIndex, since: new Date().toISOString() });
	}, [factIndex]);
	useEffect(() => {
		if (!orgId || terminalOnly) return;
		const controller = new AbortController();
		let timer: number | undefined;
		const poll = async () => {
			try {
				const { session } = await client.getSession(orgId, sessionId, { signal: controller.signal });
				if (controller.signal.aborted) return;
				refetchCloudProjectsForUnknownSessions(queryClient, baseUrl, orgId, [session]);
				if (session.runtimeConnected && !listedConnected.current) void refreshCloudSessionLifecycle(queryClient);
				const index = cloudStartupStage(session.observedState, session.runtimeConnected);
				setPolledWorkspaceUrl(session.coderWorkspaceUrl);
				setRemoteProgress((current) => current.index === index ? current : { index, since: new Date().toISOString() });
			} catch {
				// Keep the last confirmed stage and retry while the loader is visible.
			} finally {
				if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 2_000);
			}
		};
		void poll();
		return () => {
			controller.abort();
			if (timer !== undefined) window.clearTimeout(timer);
		};
	}, [baseUrl, client, orgId, queryClient, sessionId, terminalOnly]);
	useEffect(() => {
		const latest = chatEvents && startupEventProgress(chatEvents, replayCutoff.current);
		if (latest) setProgress((current) => latest.index > current.index ? latest : current);
	}, [chatEvents]);
	// Otherwise this screen reads them: once as it opens, then, while the stream
	// carries them, only as the chat's safety net does, and every two seconds
	// only while the stream is down. A boot takes minutes.
	const streamOpenRef = useRef(streamOpen);
	streamOpenRef.current = streamOpen;
	const pollEvents = Boolean(orgId) && !terminalOnly && !eventsFromChat;
	useEffect(() => {
		if (!pollEvents) return;
		const controller = new AbortController();
		let after = 0;
		let readAt: number | undefined;
		let timer: number | undefined;
		const poll = async () => {
			try {
				const interval = streamOpenRef.current ? CHAT_EVENTS_SAFETY_POLL_MS : STARTUP_EVENTS_POLL_MS;
				if (readAt !== undefined && Date.now() - readAt < interval) return;
				readAt = Date.now();
				const events: CloudCpClientEvent[] = [];
				for (;;) {
					const page = await client.listChatEvents(orgId, sessionId, { after, limit: 500 }, { signal: controller.signal });
					if (controller.signal.aborted) return;
					recordCloudScriptStepEvents(queryClient, orgId, sessionId, page.events);
					events.push(...page.events);
					after = page.nextAfter;
					if (!page.hasMore) break;
				}
				// The whole replay is read before a stage is painted.
				const latest = startupEventProgress(events, replayCutoff.current);
				if (latest) setProgress((current) => latest.index > current.index ? latest : current);
			} catch {
				// Keep the current stage and retry while the session is loading.
			} finally {
				// Checked every two seconds, so a stream that drops is noticed soon.
				if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), STARTUP_EVENTS_POLL_MS);
			}
		};
		void poll();
		return () => {
			controller.abort();
			if (timer !== undefined) window.clearTimeout(timer);
		};
	}, [client, orgId, pollEvents, queryClient, sessionId]);
	const confirmedFacts = remoteProgress.index > factProgress.index ? remoteProgress : factProgress;
	const target = confirmedFacts.index > progress.index ? confirmedFacts : progress;
	// A new session's start runs from its creation; a resume or a reconnect from when this screen came up.
	const created = createdAt ? Date.parse(createdAt) : Number.NaN;
	const startedAt = Number.isFinite(created) ? created : mountedAt.current;
	return <CloudSessionStartupLoader activeIndex={target.index} completed={completed} startupNote={startupNote} coderWorkspaceUrl={polledWorkspaceUrl ?? coderWorkspaceUrl} setupRun={setupRun} queuedMessage={terminalOnly ? undefined : queuedMessage} startedAt={terminalOnly ? undefined : startedAt} onArchive={onArchive} />;
}

function CloudInterfaceSwitchLoader({ target, agent }: { target: "chat" | "tui"; agent?: string }) {
	// An agent switch keeps the interface and names the agent it switches to.
	const label = agent ? `Switching to ${agentLabel(agent)}` : `Switching to ${target === "chat" ? "Chat UI" : "Terminal UI"}`;
	return (
		<div className="absolute inset-0 z-chrome grid place-items-center bg-background" data-testid="cloud-interface-switch-loader-screen" data-startup-cover="">
			<div role="status" aria-live="polite" aria-label={label} className="flex flex-col items-center gap-3 text-muted-foreground">
				<Loader2 aria-hidden="true" className="size-icon-display animate-spin" />
				<span className="text-sm">{label}</span>
			</div>
		</div>
	);
}

/** Paused-sandbox chip. Names Coder only for a Coder session; any other provider reads "Paused". */
/**
 * The corner status of a cloud session that is not running and not behind
 * the startup screen: paused (by AO or by Coder), or a boat or Freestyle Chat session
 * waiting on its sandbox provider while the control plane retries.
 */
function CloudPausedStatus({ stage }: { stage: "paused" | "paused_by_coder" | "waiting_on_provider" }) {
	const { t } = useTranslation();
	return (
		<motion.div
			animate={{ opacity: 1, y: 0 }}
			aria-live="polite"
			className={cn(
				"absolute right-3 top-3 z-20 flex h-7 items-center gap-2 rounded-sm border px-2.5",
				"bg-background/92 font-mono text-caption tracking-tight shadow-sm backdrop-blur-sm",
				"border-border/80 text-foreground",
			)}
			data-cloud-lifecycle-stage={stage}
			initial={{ opacity: 0, y: -4 }}
			role="status"
		>
			<span
				aria-hidden="true"
				className="size-1.5 rounded-full bg-warning"
			/>
			{stage === "paused_by_coder" ? t("cloud.lifecycle.pausedByCoder") : stage === "waiting_on_provider" ? t("cloud.lifecycle.waitingOnProvider") : t("cloud.lifecycle.paused")}
		</motion.div>
	);
}

/** Quiet time after which the next computer-use step starts a new run, which opens the inspector. */
const COMPUTER_USE_RUN_GAP_MS = 2 * 60_000;

/** A Save, Discard or Cancel question about edited Cloud files: one tab being closed, or all of them before leaving the session or quitting. */
type PendingFileClose =
	| { kind: "close"; sessionId: string; path: string }
	| { kind: "leave" | "quit"; sessionId: string; paths: readonly string[]; resolve: (proceed: boolean) => void };

/** A session pane joins a split and the row (or column) it joins is evened out. */
function splitSessionPaneBeside(groups: TabGroup[], anchor: string, key: string, side: SplitSide): TabGroup[] {
	return splitBeside(groups, anchor, key, side).map((group) =>
		leafKeys(group.root).includes(key) ? { ...group, root: evenOutAround(group.root, key) } : group,
	);
}

export function SessionView({ sessionId, cloudOrgId, projectId, hostId, linkScope }: SessionViewProps) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const uiSessionId = sessionUiKey(sessionId, hostId);
	const sessionTopbarRoute = useMemo(() => ({ hostId, projectId, sessionId }), [hostId, projectId, sessionId]);
	const { baseUrl: remoteBase, label: hostLabel } = useHostConnection(hostId);
	const refreshWorkspaces = useCallback(
		() => queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
		[hostId, queryClient],
	);
	const workspaceQuery = useWorkspaceQuery({ enabled: !hostId });
	const remoteSessionQuery = useWorkspaceSession(sessionId, hostId, false);
	const workspaces = hostId ? [] : workspaceQuery.data ?? [];
	const routedWorkspaces = projectId ? workspaces.filter((workspace) => workspace.id === projectId) : [];
	const listedMatches = (projectId ? routedWorkspaces : workspaces.filter((workspace) => workspace.kind !== "cloud"))
		.flatMap((workspace) => workspace.sessions.filter((candidate) => candidate.id === sessionId));
	const listedSession = listedMatches.length === 1 ? listedMatches[0] : undefined;
	const routedWorkspace = projectId
		? routedWorkspaces.find((workspace) => listedSession && workspace.sessions.includes(listedSession)) ??
			(routedWorkspaces.length === 1 ? routedWorkspaces[0] : undefined)
		: undefined;
	// A confirmation can outlive the listing used to resolve a link.
	// Keep the chosen host even if only its same-ID twin is listed now.
	const isCloudRoute = routedWorkspace?.kind === "cloud";
	const ambiguousRoute = listedMatches.length > 1 || Boolean(projectId && routedWorkspaces.length > 1 && !listedSession)
		|| Boolean(linkScope && routedWorkspace && (linkScope === "cloud") !== isCloudRoute);
	// The unscoped /sessions/:id route is local; Cloud sessions have project routes.
	// Newly-created Cloud sessions can be routed before the list cache refreshes.
	const cloudLookupEnabled = Boolean(linkScope !== "local" && cloudOrgId && projectId && !ambiguousRoute && (isCloudRoute || (!routedWorkspace && !listedSession)));
	// A project shared from another organization is looked up in that one.
	const routeCloudOrgId = routedWorkspace?.cloudOrgId ?? cloudOrgId;
	const cloudRouteSession = useCloudSessionQuery(
		routeCloudOrgId,
		sessionId,
		cloudLookupEnabled,
		!listedSession,
		linkScope === "cloud",
	);
	// The person's own workspace: a missing session in another one was shared
	// with them, so it is gone because it no longer is.
	const { org: ownCloudOrg } = useCloudOrg(Boolean(routeCloudOrgId) && !hostId);
	const localLookupEnabled = linkScope !== "cloud" && !ambiguousRoute && !isCloudRoute && !(listedSession && !listedSession.cloud) && (
		linkScope === "local" || !cloudOrgId || !projectId ||
		Boolean(routedWorkspace) || cloudRouteSession.isError ||
		Boolean(projectId && cloudRouteSession.data && cloudRouteSession.data.projectId !== projectId)
	);
	const workspaceSessionQuery = useWorkspaceSession(sessionId, undefined, !hostId && localLookupEnabled);
	const directCloudWorkspace = cloudRouteSession.data
		? workspaces.find((workspace) => workspace.kind === "cloud" && workspace.id === cloudRouteSession.data?.projectId)
		: undefined;
	const cloudSessionWorkspace = directCloudWorkspace ?? (isCloudRoute ? routedWorkspace : undefined);
	const directCloudSession = linkScope !== "local" && routeCloudOrgId && cloudRouteSession.data && (!routedWorkspace || isCloudRoute) &&
		projectId === cloudRouteSession.data.projectId &&
		(linkScope !== "cloud" || (!cloudRouteSession.isError && cloudRouteSession.data.id === sessionId && cloudRouteSession.data.orgId === routeCloudOrgId))
		? withOptimisticSessionTitle(toCloudWorkspaceSession(cloudRouteSession.data, {
			id: cloudSessionWorkspace?.id ?? cloudRouteSession.data.projectId,
			displayName: cloudSessionWorkspace?.name ?? "Cloud project",
			orchestratorMode: cloudSessionWorkspace?.cloudOrchestratorMode,
		}, routeCloudOrgId))
		: undefined;
	const fallbackSession = !projectId || workspaceSessionQuery.data?.workspaceId === projectId
		? workspaceSessionQuery.data : undefined;
	// useWorkspaceSession can return a Cloud result even without a listed project.
	const scopedFallback = linkScope === "cloud"
		|| (linkScope === "local" && fallbackSession?.cloud)
		|| (routedWorkspace && fallbackSession && Boolean(fallbackSession.cloud) !== isCloudRoute)
		? undefined : fallbackSession;
	// What a host showed last stays until a read replaces it, also across a failed
	// read or a reconnect; only a host that refuses this device takes it away.
	const remoteCode = hostId && remoteSessionQuery.error ? apiErrorCode(remoteSessionQuery.error) : undefined;
	const hostUnreachable = Boolean(hostId) && (!remoteBase || HOST_UNREACHABLE_CODES.has(remoteCode));
	const hostRefused = remoteCode === "BAD_PASSWORD" || remoteCode === "HOST_API_INCOMPATIBLE";
	const session = hostId ? (!hostRefused && remoteSessionQuery.data?.workspaceId === (projectId ?? remoteSessionQuery.data?.workspaceId) ? remoteSessionQuery.data : undefined)
		: ambiguousRoute ? undefined : listedSession ?? directCloudSession ?? scopedFallback;
	useReportSessionRead(session, hostId);
	// The Files review offers only what the session's kind of project has.
	const remoteSessionProject = useRemoteSessionProject(sessionId, hostId);
	const sessionWorkspace = hostId ? undefined : workspaces.find((workspace) => workspace.id === session?.workspaceId);
	const sessionWorkspaceKind = hostId ? remoteSessionProject?.kind : sessionWorkspace?.kind;
	const filesHostId = sessionHostId(session, hostId);
	const filesKind = session ? filesProjectKind(session, sessionWorkspaceKind) : undefined;
	const interfaceContext = hostId ?? (session ? session.cloud ?? null : cloudOrgId && projectId ? { orgId: cloudOrgId } : undefined);
	const interfaceUi = useSessionInterfaceSwitch(sessionId, session, interfaceContext);
	const accountLabel = useAgentAccountLabel(Boolean(interfaceUi.accountMoveTarget && !session?.cloud), hostId);
	// A Cloud session's accounts are its creator's: they name the target, as a
	// local session's do; anyone else sees that the account is changing.
	const cloudCreator = useIsCloudSessionCreator(session?.cloud ? session : undefined);
	const cloudAccounts = useCloudAgentAccounts(Boolean(interfaceUi.accountMoveTarget && session?.cloud && cloudCreator));
	const cloudMoveAccount = session?.cloud && cloudCreator ? cloudAccounts.data?.find((account) => account.id === interfaceUi.accountMoveTarget) : undefined;
	const accountSwitchingLabel = !interfaceUi.accountMoveTarget
		? undefined
		: !session?.cloud
			? t("settings.agentAccounts.switching", { email: accountLabel(interfaceUi.accountMoveTarget) })
			: cloudMoveAccount
				? t("settings.agentAccounts.switching", { email: cloudAgentAccountName(cloudMoveAccount, t) })
				: t("settings.agentAccounts.switchingAccount");
	// Reading a cloud session counts as using it, so it is not idle-paused
	// under someone who is watching the agent work.
	useCloudSessionPresence(session?.cloud?.orgId, session?.cloud ? session.id : undefined, Boolean(session?.cloud));
	const { draftBoundaries: chatDraftBoundaries, confirmUnsafeDraftLeave } = interfaceUi;
	const remoteHostsEnabled = useUiStore((state) => state.remoteHosts);
	const setRemoteHosts = useUiStore((state) => state.setRemoteHosts);
	useEffect(
		() => () => {
			const remaining = getWindowChatDraftRisks(uiSessionId);
			if (remaining.length > 0) aoBridge.app.setChatDraftRisk?.(remaining, chatDraftDialogCopy(remaining));
			else aoBridge.app.setChatDraftRisk?.([]);
		},
		[sessionId, uiSessionId],
	);
	const { client: cloudCpClient, ready: cloudCpReady, baseUrl: cloudCpBaseUrl, userId: cloudCpUserId } = useCloudCp(true, { bindAccount: true });
	// The session's own organization decides whether it can be shared (feature=share).
	const sessionOffering = useCloudOffering(Boolean(session?.cloud), session?.cloud?.orgId);
	const theme = useResolvedTheme();
	const browserOnly = Boolean(session && isOrchestratorSession(session));
	// Only Browser needs this view to re-render when the rail opens or closes (its
	// native page follows the rail). Every other toggle stays inside the rail's
	// host and the top bar button, so it never re-renders the chat beside it.
	const browserInspectorOpen = useUiStore((state) =>
		inspectorIsOpen(state.inspectorSessions, uiSessionId) && isBrowserInspectorView(shownInspectorView(state.inspectorSessions, uiSessionId)),
	);
	const computerUseInspectorOpen = useUiStore((state) =>
		inspectorIsOpen(state.inspectorSessions, uiSessionId) && shownInspectorView(state.inspectorSessions, uiSessionId) === "computerUse",
	);
	// Quick Details shows only while the inspector is closed. One derived flag,
	// so an inspector toggle without Quick Details never re-renders this view.
	const [floatingDetailsSession, setFloatingDetailsSession] = useState<string>();
	const floatingDetailsOpen = floatingDetailsSession === uiSessionId;
	const quickDetailsShown = useUiStore((state) =>
		(state.isQuickDetailsOpen || floatingDetailsOpen) && !inspectorIsOpen(state.inspectorSessions, uiSessionId),
	);
	// Wanted even while the inspector covers it, so its room can hand over to
	// the rail's column.
	const quickDetailsWanted = useUiStore((state) => state.isQuickDetailsOpen);
	const [sideChatContainer, setSideChatContainer] = useState<HTMLDivElement | null>(null);
	const sideChatsAvailable = useSideChatsAvailable(session, hostId);
	const [connectorsContainer, setConnectorsContainer] = useState<HTMLDivElement | null>(null);
	const [quickDetailsCardVisible, setQuickDetailsCardVisible] = useState(false);
	const connectorsOn = useUiStore((state) => state.developerMode);
	const [subagentContainer, setSubagentContainer] = useState<HTMLDivElement | null>(null);
	// The chat reports this while it lists any subagents; it clears it when it unmounts.
	const subagentsAvailable = useUiStore((state) => Boolean(state.inspectorSessions[uiSessionId]?.subagentsAvailable));
	const inspectorView = useUiStore((state) => shownInspectorView(state.inspectorSessions, uiSessionId));
	const chosenInspectorView = useUiStore((state) => state.inspectorSessions[uiSessionId]?.view ?? "summary");
	const browserUnseen = useUiStore((state) => Boolean(state.inspectorSessions[uiSessionId]?.browserUnseen));
	const setInspectorOpenForSession = useUiStore((state) => state.setInspectorOpen);
	const toggleInspector = useUiStore((state) => state.toggleInspector);
	const setQuickDetailsOpen = useUiStore((state) => state.setQuickDetailsOpen);
	const toggleQuickDetails = useUiStore((state) => state.toggleQuickDetails);
	const setInspectorViewForSession = useUiStore((state) => state.setInspectorView);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const { showTab: showSideChatTab, sideChatTabs, onSideChatTabsChange, onSideChatsChange } = useSideChatTab(uiSessionId, sideChatsAvailable);
	const setFilesChangedOnly = useUiStore((state) => state.setFilesChangedOnly);
	const resetFilesSelection = useUiStore((state) => state.resetFilesSelection);
	const workspaceFileOpenRequest = useUiStore((state) => state.workspaceFileOpenRequest);
	const clearWorkspaceFileOpenRequest = useUiStore((state) => state.clearWorkspaceFileOpenRequest);
	const initializeInspectorSession = useUiStore((state) => state.initializeInspectorSession);
	const setBrowserContentRevealed = useUiStore((state) => state.setBrowserContentRevealed);
	const setBrowserUnseen = useUiStore((state) => state.setBrowserUnseen);
	const setComputerUseUnseen = useUiStore((state) => state.setComputerUseUnseen);
	const setArtifactsUnseen = useUiStore((state) => state.setArtifactsUnseen);
	const { daemonStatus, linkedTerminal } = useShell();
	const refusingHost = useShellMaybe()?.remoteHosts?.some((host) => host.hostId === hostId && host.status === "offline" && host.failureReason);
	const resumeStatus = useSessionInterfaceTransitionStatus(canResumeAgent(session) ? session?.id : undefined, hostId);
	const canResume = canResumeAgent(session, resumeStatus.transition) && !resumeStatus.isLoading && !resumeStatus.statusError;
	const importBlock = useImportedAgentBlock(session, hostId);
	const openedSession = useRef({ key: uiSessionId, checked: false });
	const autoResume = useMutation({
		mutationKey: ["resume-agent", hostId ?? "local", sessionId],
		mutationFn: async (id: string) => {
			const opening = openedSession.current;
			try {
				await resumeAgentOnOpen(id, hostId);
			} catch (error) {
				if (apiErrorCode(error) === "AGENT_NOT_EXITED") return;
				if (!resumeMayRecover(error)) throw error;
				await new Promise((resolve) => setTimeout(resolve, 3_000));
				if (openedSession.current !== opening) throw error;
				await resumeAgentOnOpen(id, hostId).catch((retryError: unknown) => {
					const code = apiErrorCode(retryError);
					if (code !== "AGENT_NOT_EXITED" && code !== "AGENT_RESUME_IN_PROGRESS") throw retryError;
				});
			}
		},
		onSettled: async (_data, error, id) => {
			const archived = apiErrorCode(error) === "SESSION_TERMINATED";
			if (archived) await markSessionArchived(queryClient, id, hostId);
			const chat = { queryKey: conversationQueryKey(id, hostId) };
			const firstReadPredatesResume = queryClient.getQueryData(chat.queryKey) === undefined;
			await Promise.all([!archived && refreshWorkspaces(), queryClient.invalidateQueries(chat)]);
			if (firstReadPredatesResume) await queryClient.invalidateQueries(chat, { cancelRefetch: false });
		},
	});
	// True while a background resume owns the chat surface: hide the stopped
	// banner and disable sending, but keep history readable. Covers the initial
	// check (before the mutation fires) and the mutation in flight. Once checked
	// is set, only the in-flight mutation keeps it true — switching back to an
	// already-resumed session no longer flashes "Resuming agent…" while the
	// workspace query catches up with the new activity state.
	const quietResume = (autoResume.variables === sessionId && autoResume.isPending) ||
		(!usesPreviewWorkspaceData && !hostUnreachable && canResumeAgent(session, resumeStatus.transition) &&
		!resumeStatus.statusError && !importBlock.block && (openedSession.current.key !== uiSessionId || !openedSession.current.checked));
	const resumeOnOpen = autoResume.mutateAsync;
	// This session's background resume failed; the chat shows why.
	const autoResumeFailed = autoResume.variables === sessionId && autoResume.isError;
	const pendingResume = autoResumeFailed && apiErrorCode(autoResume.error) === "TRANSFER_PENDING";
	const transferState = useTransferState(pendingResume ? session ?? undefined : undefined);
	const remoteConnection = useRef({ key: "", base: remoteBase, at: 0 });
	const refetchRemoteSession = remoteSessionQuery.refetch;
	// Read only for a remote session. For a local one this is the local
	// workspace list, disabled here but still told of every refetch: reading
	// these fields re-rendered the whole session view as each one started and
	// ended, several times a second while agents work.
	const remoteReadAt = hostId ? Math.max(remoteSessionQuery.dataUpdatedAt, remoteSessionQuery.errorUpdatedAt) : 0;
	const remoteSessionFetching = hostId ? remoteSessionQuery.isFetching : false;
	const remoteSessionFailed = hostId ? remoteSessionQuery.isError : false;
	useEffect(() => {
		if (openedSession.current.key !== uiSessionId) openedSession.current = { key: uiSessionId, checked: false };
		if (hostId && (remoteConnection.current.key !== uiSessionId || remoteConnection.current.base !== remoteBase)) {
			const reconnected = remoteConnection.current.base !== remoteBase;
			remoteConnection.current = { key: uiSessionId, base: remoteBase, at: remoteBase ? Date.now() : 0 };
			if (remoteBase && !openedSession.current.checked) {
				if (reconnected) void queryClient.cancelQueries({ queryKey: workspaceQueryKeyForHost(hostId), exact: true }).then(() => refetchRemoteSession());
				else void refetchRemoteSession({ cancelRefetch: false });
			}
		}
		if (usesPreviewWorkspaceData || session?.cloud || !session || (hostId ? hostUnreachable || remoteSessionFetching || remoteReadAt < remoteConnection.current.at : daemonStatus.state !== "ready") ||
			(session.statusReadiness && session.statusReadiness !== "ready") || openedSession.current.checked) return;
		if (!session.needsResume && !sessionAgentExited(session)) {
			if (remoteSessionFailed) return;
			openedSession.current.checked = true;
			return;
		}
		if (!canResume || importBlock.block || importBlock.checking) return;
		// One resume per route opening; a failed resume or a later agent exit
		// stays stopped rather than entering an automatic restart loop.
		openedSession.current.checked = true;
		const resuming = resumeOnOpen(session.id);
		resuming.catch(() => {});
		if (session.needsResume) trackImportFirstOpen(session.provider, resuming);
	}, [canResume, daemonStatus.state, hostId, importBlock.block, importBlock.checking, hostUnreachable, queryClient, refetchRemoteSession, remoteBase, remoteReadAt, remoteSessionFailed, remoteSessionFetching, resumeOnOpen, session, uiSessionId]);
	useEffect(() => () => {
		openedSession.current = { key: "", checked: true };
	}, []);
	const previewBaselineRef = useRef<{ sessionId: string; key: string } | null>(null);
	const sessionSplitRef = useRef<HTMLDivElement | null>(null);
	const terminalLiveResizeTimerRef = useRef<number | null>(null);
	const workspaceResizeTimerRef = useRef<number | null>(null);
	// Browser's slot stays live while the rail slides closed. The rail's host
	// reports its visibility; this view keeps it only while Browser is the view.
	const inspectorPanelVisibleRef = useRef(browserInspectorOpen);
	const [browserPanelVisible, setBrowserPanelVisible] = useState(browserInspectorOpen);
	const inspectorViewRef = useRef(inspectorView);
	inspectorViewRef.current = inspectorView;
	const handleInspectorPanelVisibleChange = useCallback((visible: boolean) => {
		inspectorPanelVisibleRef.current = visible;
		if (isBrowserInspectorView(inspectorViewRef.current)) setBrowserPanelVisible(visible);
	}, []);
	useLayoutEffect(() => {
		setBrowserPanelVisible(isBrowserInspectorView(inspectorView) && inspectorPanelVisibleRef.current);
	}, [inspectorView]);
	const [terminalTarget, setTerminalTarget] = useState<TerminalTarget>({ kind: "worker" });
	const [reviewerChatId, setReviewerChatId] = useState<string | null>(null);
	const [browserPopOutState, setBrowserPopOutState] = useState<BrowserPopOutState>({
		sessionId,
		phase: "docked",
	});
	const [filesPoppedOut, setFilesPoppedOut] = useState(false);
	const [filesSplit, setFilesSplit] = useState(() => window.localStorage.getItem("ao.files.diffStyle") === "split");
	const [artifactRequestsBySession, setArtifactRequestsBySession] = useState<Record<string, ArtifactOpenRequest>>({});
	const [fileTabsBySession, setFileTabsBySession] = useState<Record<string, SessionFileTabState>>({});
	const fileTabs = fileTabsBySession[uiSessionId] ?? EMPTY_SESSION_FILE_TABS;
	const prTabs = usePRTabs(uiSessionId);
	// Split panes are a Developer mode preview; off, no split is shown and
	// turning it off mid-split puts every tab back in the strip.
	const splitPanes = useSplitPanesEnabled();
	const storedGroups = useSessionSplitGroups(uiSessionId);
	// Chats the user opened in tabs of this session. The daemon lists them, so
	// they come back after a restart; one placed in a split leaves the strip.
	const tabChatsOffered = Boolean(session && !session.cloud && !isOrchestratorSession(session));
	const { chats: tabChats, open: openTabChat, close: endTabChat } = useTabChats(session, hostId, tabChatsOffered);
	const tabChatsById = useMemo(() => new Map(tabChats?.map((chat) => [chat.id, chat])), [tabChats]);
	const stripTabChats = useMemo(
		() => (tabChats ?? []).filter((chat) => !splitPanes || !groupContaining(storedGroups, sessionPaneKey(chat.id))),
		[splitPanes, storedGroups, tabChats],
	);
	const frontTabChatId = tabChatId(prTabs.active);
	const activeTabChat = stripTabChats.find((chat) => chat.id === frontTabChatId);
	// The PR, docked panel or tab chat whose tab is in front.
	const activePRUrl = frontTabChatId && !activeTabChat ? undefined : prTabs.active ?? undefined;
	// A PR that left the session (moved to another session) takes its tab with it.
	// The PRs are the ones the inspector shows, its summary as well as the
	// session's facts, so a PR the summary found first keeps the tab it opened.
	// Nothing closes until the summary has loaded, and nothing asks for it while
	// no PR tab is open.
	const prSummaryQuery = useSessionScmSummary(session?.id, prTabs.open.length > 0 && Boolean(session), session?.cloud?.orgId, session?.cloud ? session.autoInjectCI === true : false, hostId);
	const prSummaries = prSummaryQuery.data?.prs;
	const routedHostIds = useMemo(() => (hostId ? [hostId] : undefined), [hostId]);
	const remoteWorkspaces = useRemoteWorkspaces({ enabled: false, cachedHostIds: routedHostIds }).data;
	const remoteCachedWorkspaces = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: false }).data;
	const remoteSessionWorkspace = hostId
		? remoteWorkspaces?.find((workspace) => workspace.hostId === hostId && workspace.id === session?.workspaceId) ??
			remoteCachedWorkspaces?.find((workspace) => workspace.id === session?.workspaceId)
		: undefined;
	const remoteListedSession = remoteSessionWorkspace?.sessions.find((candidate) => candidate.id === session?.id);
	const claimantSession = remoteListedSession && session && Date.parse(remoteListedSession.updatedAt) > Date.parse(session.updatedAt) ? remoteListedSession : session;
	const projectSessions = (routedWorkspace ?? sessionWorkspace ?? remoteSessionWorkspace)?.sessions;
	const chatPROwners = useChatPROwners(claimantSession, projectSessions, prSummaries);
	const sessionPRUrls = session && prSummaries ? sessionPRDisplaySummaries(session, prSummaries).map((pr) => pr.url).join("\n") : undefined;
	useEffect(() => {
		if (sessionPRUrls === undefined) return;
		const urls = sessionPRUrls.split("\n");
		// A docked sidebar panel's tab is not a PR's: it stays.
		for (const url of prTabs.open) if (!urls.some((listed) => samePRUrl(listed, url)) && !panelTabView(url)) closePRTab(uiSessionId, url);
	}, [prTabs.open, sessionPRUrls, uiSessionId]);
	const [dirtyFilesBySession, setDirtyFilesBySession] = useState<Record<string, Record<string, true>>>({});
	const dirtyFiles = dirtyFilesBySession[uiSessionId] ?? {};
	const [centerFileRequestsBySession, setCenterFileRequestsBySession] = useState<
		Record<string, Record<string, CenterFileOpenRequest>>
	>({});
	const consumedCenterEditingRequestsRef = useRef(new Set<string>());
	const consumedCenterLineRequestsRef = useRef(new Set<string>());
	const [auxiliaryTabOrderBySession, setAuxiliaryTabOrderBySession] = useState<Record<string, string[]>>({});
	const auxiliaryTabOrder = auxiliaryTabOrderBySession[uiSessionId] ?? EMPTY_AUXILIARY_TAB_ORDER;
	const setAuxiliaryTabOrder = useCallback(
		(nextOrder: string[]) => {
			setAuxiliaryTabOrderBySession((current) => {
				const currentOrder = current[uiSessionId] ?? [];
				const visibleKeys = new Set(nextOrder);
				let nextIndex = 0;
				const mergedOrder = currentOrder.map((key) =>
					visibleKeys.has(key) ? nextOrder[nextIndex++]! : key,
				);
				while (nextIndex < nextOrder.length) mergedOrder.push(nextOrder[nextIndex++]!);
				return { ...current, [uiSessionId]: mergedOrder };
			});
		},
		[uiSessionId],
	);
	const removeAuxiliaryTab = useCallback(
		(key: string) => {
			setAuxiliaryTabOrderBySession((current) => {
				const currentOrder = current[uiSessionId];
				if (!currentOrder?.includes(key)) return current;
				const nextOrder = currentOrder.filter((candidate) => candidate !== key);
				if (nextOrder.length === 0) {
					const { [uiSessionId]: _removed, ...rest } = current;
					return rest;
				}
				return { ...current, [uiSessionId]: nextOrder };
			});
		},
		[uiSessionId],
	);
	const browserPopOutPhase = browserPopOutState.sessionId === sessionId ? browserPopOutState.phase : "docked";
	const browserPopOutMounted = browserPopOutPhase !== "docked";
	const browserPoppedOut = browserPopOutPhase === "open";
	const mainViewVisible = useMainViewVisible();
	const [browserPopoutTopbarHost, setBrowserPopoutTopbarHost] = useState<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		if (browserPopOutPhase !== "mounting" || !browserPopoutTopbarHost) return;
		// Establish the portal destination before moving the browser. This layout
		// effect completes before paint, so the user sees one atomic geometry change
		// and the address/tabs never spend a frame underneath the native view.
		setBrowserPopOutState({ sessionId, phase: "open" });
	}, [browserPopOutPhase, browserPopoutTopbarHost, sessionId]);
	// One SessionView serves every local session, so session-scoped UI state must
	// reset on a switch. Reset during render, not in an effect: children must never
	// mount (or fetch) against the previous session's reviewer, popout, or dialog.
	const [stateSessionId, setStateSessionId] = useState(sessionId);
	if (stateSessionId !== sessionId) {
		setStateSessionId(sessionId);
		setTerminalTarget({ kind: "worker" });
		setReviewerChatId(null);
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
	}
	const stopTerminalLiveResize = useCallback(() => {
		if (terminalLiveResizeTimerRef.current !== null) {
			window.clearTimeout(terminalLiveResizeTimerRef.current);
			terminalLiveResizeTimerRef.current = null;
		}
		sessionSplitRef.current?.removeAttribute("data-terminal-live-resize");
		sessionSplitRef.current?.removeAttribute("data-inspector-label-mode");
		sessionSplitRef.current?.removeAttribute("data-topbar-secondary-label-mode");
	}, []);
	const startTerminalLiveResize = useCallback(
		(labelMode: "compact" | "expanded", topbarLabelMode: "compact" | "expanded") => {
			const split = sessionSplitRef.current;
			if (!split) return;
			if (terminalLiveResizeTimerRef.current !== null) {
				window.clearTimeout(terminalLiveResizeTimerRef.current);
			}
			split.setAttribute("data-terminal-live-resize", "true");
			split.setAttribute("data-inspector-label-mode", labelMode);
			split.setAttribute("data-topbar-secondary-label-mode", topbarLabelMode);
			terminalLiveResizeTimerRef.current = window.setTimeout(() => {
				split.removeAttribute("data-terminal-live-resize");
				split.removeAttribute("data-inspector-label-mode");
				split.removeAttribute("data-topbar-secondary-label-mode");
				terminalLiveResizeTimerRef.current = null;
			}, INSPECTOR_SPRING_MS);
		},
		[],
	);

	useEffect(() => stopTerminalLiveResize, [stopTerminalLiveResize]);

	const cloudStage = cloudLifecycleStage(session);
	// The first message this device sent to a new Chat session. The startup
	// screen shows it while it covers the chat the message went to; the session
	// may not have resolved yet, so the interface comes from the send.
	const cloudOpening = useCloudOpening(session?.cloud?.orgId ?? cloudOrgId, sessionId);
	const startupQueuedMessage = cloudOpening && (session ? session.mode === "chat" : cloudOpening.interfaceMode === "chat")
		? cloudOpening.text
		: undefined;
	// A startup failure AO gave up on (or a runtime that ended without one)
	// replaces the pane; while AO still retries, the loader carries the reason.
	const startupProblem = cloudStartupProblem(session);
	// The control plane is waiting on the sandbox provider and retrying: the
	// session says so, in the app's language, rather than looking failed.
	const waitingOnProvider = cloudWaitingOnProvider(session);
	const startupFailure = startupProblem && startupProblem.phase !== "retrying" ? startupProblem : undefined;
	// Set by a restore and cleared only by the session's terminal pane once the
	// fresh worker's terminal exists, so it means anything only while that pane
	// can mount: a Chat-mode session never mounts one, and would otherwise keep
	// the "Connecting your terminal" loader up for good. Its own lifecycle stage
	// still raises the loader while the restored workspace comes up.
	const cloudReconnectRequested = useTerminalResetStore((state) => Boolean(state.reconnecting[sessionId]));
	const [terminalAttachment, setTerminalAttachment] = useState({ sessionId: "", attached: false });
	const terminalAttached = terminalAttachment.sessionId === sessionId && terminalAttachment.attached;
	const onSessionTerminalAttached = useCallback((attached: boolean) => {
		setTerminalAttachment((current) => current.sessionId === sessionId && current.attached === attached
			? current
			: { sessionId, attached });
	}, [sessionId]);
	// Latch the session that has reached "connected" at least once (keyed on
	// sessionId so it resets cleanly when the view switches sessions). After the
	// first successful connect, a transient runtime-connection drop while the
	// sandbox is still running (stage flips to "restoring_agent", e.g. the worker
	// relay row cycles mid-turn) or a terminal reconnect must NOT re-raise the
	// full-screen lifecycle loader over the terminal for the rest of the turn.
	// Only a genuine workspace (re)start — VM stopped/resuming/provisioning/
	// bootstrapping — should block after the session has connected once.
	// Checkout and agent startup continue after the worker connects. Wait for
	// the actual terminal attachment before dismissing the startup view.
	// browserOnly limits the orchestrator's inspector tabs, not its terminal.
	const expectsTerminal = session?.mode !== "chat" && (!browserOnly || Boolean(session?.cloud));
	const cloudReconnecting = cloudReconnectRequested && expectsTerminal;
	const sessionReady = expectsTerminal ? terminalAttached : cloudStage === "connected";
	useEffect(() => {
		if (session?.kind !== "orchestrator" || session.cloud || session.mode === "chat") return;
		if (terminalAttached || session.provisionState === "failed") {
			useUiStore.getState().setProjectProvisioning(session.workspaceId, false, hostId);
		}
	}, [hostId, session?.kind, session?.cloud, session?.mode, session?.provisionState, session?.workspaceId, terminalAttached]);
	const connectedSessionRef = useRef("");
	if (sessionReady) connectedSessionRef.current = sessionId;
	const hasConnectedOnce = connectedSessionRef.current === sessionId;
	const workspaceRestarting = cloudStage === "resuming_workspace"
		|| cloudStage === "waiting_for_coder_agent"
		|| cloudStage === "starting_ao_worker";
	// After the first connect, the ONLY case we stop blocking on is
	// "restoring_agent" while the sandbox is still running (a transient runtime
	// relay drop mid-turn). A terminal re-mint (cloudReconnecting, covers a blank
	// flash) and a genuine workspace restart still raise the loader.
	const savedRow = useSavedRowState("session", sessionId, hostId);
	const cloudSessionResolving = (cloudLookupEnabled && cloudRouteSession.isLoading) || (!hostId && savedRow === "pending");
	// A boat or Freestyle Chat session starting or waking stays on its conversation, not
	// the startup screen: its composer shimmers and its messages queue until the
	// worker connects (cloudChatStartingInPlace). Latched until it connects, so
	// the moment its sandbox reports running before the worker does never
	// flashes the screen in. Other providers keep the startup screen: a Coder
	// start shows its steps and its workspace link there.
	const chatStartingInPlaceRef = useRef("");
	const freestyleChat = session?.mode === "chat" && startsInPlace(session.cloud?.sandboxProvider);
	if (cloudChatStartingInPlace(session)) chatStartingInPlaceRef.current = sessionId;
	else if (!freestyleChat || cloudStage === "connected" || isCloudPausedStage(cloudStage)) chatStartingInPlaceRef.current = "";
	const chatStartingInPlace = chatStartingInPlaceRef.current === sessionId;
	// Waking an idle-paused session keeps its paused badge until the worker is
	// back, rather than raising the startup screen over the conversation.
	const chatWakingRef = useRef("");
	if (freestyleChat && (isCloudPausedStage(cloudStage) || cloudStage === "resuming_workspace")) chatWakingRef.current = sessionId;
	else if (!chatStartingInPlace) chatWakingRef.current = "";
	const chatWaking = chatWakingRef.current === sessionId && chatStartingInPlace;
	// Paused because the free hour is used, or its wake was refused for it: the
	// free-hour-used card says so under the topbar, and nothing is starting.
	const freeCloudReason = useFreeCloudUsedSession(session, hostId);
	// The account handoff owns restart progress while the current surface stays visible.
	const showLifecycleLoader = !interfaceUi.accountMoveTarget && !freeCloudReason && !startupFailure && !chatStartingInPlace && ((!session && cloudSessionResolving) || (hasConnectedOnce
		? (cloudReconnecting || workspaceRestarting)
		: (cloudReconnecting || (cloudStage != null && !isCloudPausedStage(cloudStage) && !sessionReady))));
	const loaderVisibleLongEnoughRef = useRef("");
	const [completionDismissed, setCompletionDismissed] = useState(false);
	useEffect(() => {
		if (!showLifecycleLoader) return;
		loaderVisibleLongEnoughRef.current = "";
		setCompletionDismissed(false);
		const timer = window.setTimeout(() => { loaderVisibleLongEnoughRef.current = sessionId; }, 200);
		return () => window.clearTimeout(timer);
	}, [sessionId, showLifecycleLoader]);
	const showCompletedLoader = !interfaceUi.accountMoveTarget && !showLifecycleLoader && sessionReady && loaderVisibleLongEnoughRef.current === sessionId && !completionDismissed;
	useEffect(() => {
		if (!showCompletedLoader) return;
		const timer = window.setTimeout(() => setCompletionDismissed(true), 360);
		return () => window.clearTimeout(timer);
	}, [showCompletedLoader]);
	const cloudResumeRef = useRef("");
	const requestCloudResume = useCallback(async (prepareWorkspace: boolean) => {
		if (!session?.cloud) return;
		await resumeCloudSession(cloudCpClient, session.cloud.orgId, session.id, { baseUrl: cloudCpBaseUrl, userId: cloudCpUserId });
		// A worker that just said it is still preparing the workspace is already
		// doing what this asks; the request would only wait on it. A recorded
		// startup failure (a checkout or conversation restore) is not being
		// prepared: it waits for this request, so it is always sent.
		const startupFailed = cloudStartupProblem(session)?.phase === "failed";
		if (prepareWorkspace && (startupFailed || !cloudWorkerStartingWait(session.cloud.orgId, session.id))) {
			await requestCloudWorkspaceCheckout(cloudCpClient, session.cloud.orgId, session.id);
		}
		await refreshWorkspaces();
	}, [cloudCpBaseUrl, cloudCpClient, cloudCpUserId, refreshWorkspaces, session]);
	useEffect(() => {
		if (!session?.cloud || cloudResumeRef.current === session.id) return;
		// The plan holds it paused for its usage window or week: a wake would only
		// be refused (and open Upgrade). Chat's limit nudge says why and when it
		// picks up again; once the control plane resumes it, this runs then.
		// So too once its auto-resume is off: the person resumes it from the nudge.
		// The ref is cleared, so a session opened before this one is woken when
		// it is opened again.
		if (planHoldsOpenWake(session.cloud)) {
			cloudResumeRef.current = "";
			return;
		}
		cloudResumeRef.current = session.id;
		// Opening the session asks the worker to prepare its workspace, which
		// retries a failed checkout. A failed Setup is not re-run just because
		// the session is viewed: its scripts can have side effects, so only the
		// failure card's Retry runs it again.
		// Only a connected worker can prepare its workspace again. A session
		// still waking has none (the request is refused), and the worker it
		// wakes prepares the workspace as it starts. A recorded checkout failure
		// still asks, in case the list has not yet seen its worker connect
		// (cloudCheckoutOnOpen, the phone's rule too).
		const facts = cloudSessionFacts(session);
		void requestCloudResume(Boolean(facts && cloudCheckoutOnOpen(facts))).catch(() => {
			// Keep the paused lifecycle projection visible. A later message, shell
			// open, or route visit can issue a fresh explicit resume intent.
		});
	}, [requestCloudResume, session]);
	const reviewerQuery = useQuery({
		queryKey: sessionReviewsQueryKey(sessionId, hostId),
		enabled: Boolean(
			(hostId ? remoteBase : window.ao) && session && !session.cloud && sessionIsActive(session) && !isOrchestratorSession(session) && session.prs.length > 0,
		),
		refetchInterval: (query) => {
			const data = query.state.data as ReviewsResponse | undefined;
			return data?.reviews?.some((review) => review.status === "running") ? 2500 : false;
		},
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/reviews", {
				params: { path: { sessionId } },
			});
			if (error) throw apiErrorException(error, "Unable to load reviews");
			return data ?? ({ reviewerHandleId: "", reviews: [], runs: [], activeReviewers: [] } satisfies ReviewsResponse);
		},
	});
	const reviewerSwitchPending = useIsMutating({
		mutationKey: [...sessionReviewsQueryKey(sessionId, hostId), "switch-reviewer"],
	}) > 0;
	// Cloud reviews come from the control plane; local reviews stay on the daemon path above.
	const cloudReviewerQuery = useQuery({
		queryKey: ["cloud-session-reviews", cloudCpBaseUrl, session?.cloud?.orgId, sessionId],
		enabled: Boolean(session?.cloud && cloudCpReady && sessionIsActive(session)),
		queryFn: () => {
			if (!session?.cloud) throw new Error("Cloud session is unavailable");
			return cloudCpClient.getSessionReviewState(session.cloud.orgId, sessionId);
		},
		retry: 1,
		// The agent (`ao review trigger`) and automatic review start reviews too, so
		// keep watching while the session has a PR; a running review polls faster.
		refetchInterval: (query) =>
			query.state.data?.reviews.some((review) => review.status === "running")
				? 2500
				: session?.prs.length ? 5000 : false,
	});
	const availableReviewerTerminal = session?.cloud
		? cloudReviewerQuery.data?.reviewerHandleId?.trim()
			? {
					handleId: cloudReviewerQuery.data.reviewerHandleId,
					harness: cloudReviewerQuery.data.reviewerHarness || session.provider,
			  }
			: undefined
		: reviewerTerminalFromReviews(reviewerQuery.data, terminalTarget);
	const retainedCloudReviewerTerminal =
		session?.cloud && terminalTarget.kind === "reviewer"
			? cloudReviewRunForTerminal(cloudReviewerQuery.data, terminalTarget.handleId)
				? { handleId: terminalTarget.handleId, harness: terminalTarget.harness }
				: undefined
			: undefined;
	const reviewerTerminal = session && sessionIsActive(session)
		? availableReviewerTerminal ?? retainedCloudReviewerTerminal
		: undefined;
	// A Cloud review that runs in Chat shows as a reviewer chat tab, as a local one does.
	const availableReviewerChat = session?.cloud
		? cloudReviewerChatFromReviews(cloudReviewerQuery.data)
		: reviewerChatFromReviews(reviewerQuery.data);
	const reviewerChat = session && sessionIsActive(session) ? availableReviewerChat : undefined;
	// The selected reviewer chat: a Cloud review's conversation lives on the
	// control plane, a local one on this session's daemon.
	const renderReviewerChat = (reviewId: string) => session?.cloud ? (
		<CloudReviewerChatSurface hideHeader session={session} reviewId={reviewId} harness={reviewerChat?.harness ?? "claude-code"} />
	) : (
		<ReviewerChatSurface
			hideHeader
			hostId={hostId}
			hostUnreachable={hostUnreachable}
			workerSessionId={sessionId}
			reviewId={reviewId}
			// The reviewer runs in this session's worktree, so its stopped banner's
			// Open shell opens the same shell the worker's banner does.
			onOpenShell={addShellTerminal}
			openingShell={openShellTerminal.isPending}
			shellError={openShellTerminal.error ? apiErrorMessage(openShellTerminal.error) : undefined}
		/>
	);

	// Shell terminals opened inside a session live beside its pane as extra tabs,
	// scoped to the session on screen so each session has its own shell set.
	const shellTerminalsQuery = useShellTerminals(hostId);
	const allShellTerminals = shellTerminalsQuery.data ?? [];
	const shellTerminals = useMemo(
		() => allShellTerminals.filter((shell) => shell.sessionId === sessionId),
		[allShellTerminals, sessionId],
	);

	const openShellTerminal = useOpenShellTerminal(hostId);
	// Tabs can be shown together: they merge into one group tab in the strip and
	// the screen splits into one pane per member, where any pane can split
	// again. Every view stays mounted where it is and is only placed into its
	// pane, so terminals, chats and editors survive each move.
	// Layouts live in the split panes store and are remembered across reloads;
	// members that did not come back (a file tab, a closed shell) drop out
	// when the tabs are reconciled (storedGroups, read further up).
	// Other sessions on this computer can be shown in panes of this one's split,
	// such as workers beside their orchestrator, to watch and answer them side
	// by side. A remote or Cloud session's view takes none.
	const sessionPanesAllowed = splitPanes && !hostId && Boolean(session) && !session?.cloud;
	const localWorkspaces = workspaceQuery.data;
	const localSessionsById = useMemo(() => {
		const byId = new Map<string, WorkspaceSession>();
		for (const workspace of localWorkspaces ?? []) for (const candidate of workspace.sessions) byId.set(candidate.id, candidate);
		return byId;
	}, [localWorkspaces]);
	const paneSessionsById = useMemo(() => new Map([...localSessionsById, ...tabChatsById]), [localSessionsById, tabChatsById]);
	// An orchestrator pane names its project too, so two projects' orchestrators side by side read apart.
	const sessionPaneTitle = useCallback(
		(shown: WorkspaceSession) => {
			if (!isOrchestratorSession(shown)) return shown.title;
			const project = localWorkspaces?.find((workspace) => workspace.id === shown.workspaceId)?.name;
			return project ? `${t("shell.orchestrator")} · ${project}` : t("shell.orchestrator");
		},
		[localWorkspaces, t],
	);
	const canShowSessionPane = useCallback(
		(id: string) => {
			if (tabChatsById.has(id)) return splitPanes;
			const candidate = localSessionsById.get(id);
			// An archived or ended session leaves the split, as it leaves the sidebar.
			return Boolean(sessionPanesAllowed && candidate && candidate.id !== sessionId && !candidate.cloud && !candidate.hostId && !isArchivedSession(candidate));
		},
		[localSessionsById, sessionId, sessionPanesAllowed, splitPanes, tabChatsById],
	);
	const navigateToSession = useNavigateToSession();
	// Until this session and the session list load, a session pane is unknown
	// rather than gone, so a saved split keeps it.
	const sessionPanesKnown = localWorkspaces !== undefined && Boolean(session);
	const resolvedAuxiliaryTabOrder = useMemo(() => {
		const openFileKeys = fileTabs.openPaths.map((path) => `file:${path}`);
		const openShellKeys = shellTerminals.map((shell) => shell.handleId);
		const available = [
			...(reviewerTerminal ? [`reviewer:${reviewerTerminal.handleId}`] : []),
			...(!reviewerTerminal && reviewerChat ? [`reviewer-chat:${reviewerChat.reviewId}`] : []),
			...prTabs.open.map(prTabKey),
			...openFileKeys,
			...openShellKeys,
			...stripTabChats.map((chat) => prTabKey(tabChatTab(chat.id))),
		];
		const availableKeys = new Set(available);
		// A pending shell tab keeps its place once it becomes its shell.
		const resolved = [
			...new Set(auxiliaryTabOrder.map((key) => adoptedShellHandle(key) ?? key)),
		].filter((key) => availableKeys.has(key));
		for (const key of available) {
			if (!resolved.includes(key)) resolved.push(key);
		}
		return resolved;
	}, [auxiliaryTabOrder, fileTabs.openPaths, prTabs.open, reviewerChat, reviewerTerminal, shellTerminals, stripTabChats]);
	useEffect(() => {
		setAuxiliaryTabOrderBySession((current) => {
			const storedOrder = current[uiSessionId] ?? [];
			const currentOrder = [...new Set(storedOrder.map((key) => adoptedShellHandle(key) ?? key))];
			const newKeys = resolvedAuxiliaryTabOrder.filter((key) => !currentOrder.includes(key));
			if (newKeys.length === 0 && currentOrder.length === storedOrder.length
				&& currentOrder.every((key, index) => key === storedOrder[index])) {
				return current;
			}
			return { ...current, [uiSessionId]: [...currentOrder, ...newKeys] };
		});
	}, [resolvedAuxiliaryTabOrder, uiSessionId]);
	// Each pane chat's last unsafe draft state while its split is off screen (see below).
	const heldPaneDraftRisksRef = useRef(new Map<string, string>());
	const sessionPaneKeysSignature = storedGroups
		.flatMap((group) => leafKeys(group.root))
		.filter((key) => {
			const id = sessionPaneId(key);
			if (!id) return false;
			if (!sessionPanesKnown || (!tabChats && !localSessionsById.has(id))) return id !== sessionId;
			// A session that ended while its pane holds a draft that is not safely
			// saved keeps the pane, so the text is not lost; its close asks first.
			return canShowSessionPane(id) ||
				(localSessionsById.has(id) && (getChatDraftBoundaries(id).length > 0 || Boolean(heldPaneDraftRisksRef.current.get(id))));
		})
		.join("\n");
	// A Cloud session shows one file view at a time, so its files are never split.
	// A PR's tab covers the whole center area, so it is never split either.
	const splittableKeys = useMemo(
		() => new Set([
			SESSION_TAB_KEY,
			...resolvedAuxiliaryTabOrder.filter((key) => !prTabUrl(key) && !(session?.cloud && key.startsWith("file:"))),
			...(sessionPaneKeysSignature ? sessionPaneKeysSignature.split("\n") : []),
		]),
		[resolvedAuxiliaryTabOrder, session?.cloud, sessionPaneKeysSignature],
	);
	// Until the shell list loads, an absent shell is unknown rather than closed.
	const shellListKnown = shellTerminalsQuery.data !== undefined;
	// Placeholders of shells being opened that the shell list has shown.
	const seenPendingShellsRef = useRef(new Set<string>());
	for (const key of splittableKeys) if (key.startsWith(PENDING_SHELL_KEY_PREFIX)) seenPendingShellsRef.current.add(key);
	// Until the session's reviews load, a saved reviewer pane is unknown rather than closed.
	const reviewersKnown = Boolean(session) && !(session?.cloud
		? !cloudCpReady || cloudReviewerQuery.isLoading || (cloudReviewerQuery.isError && !cloudReviewerQuery.data)
		: (hostId && !remoteBase) || reviewerQuery.isLoading || (reviewerQuery.isError && !reviewerQuery.data));
	const groups = useMemo(() => {
		if (!splitPanes) return EMPTY_TAB_GROUPS;
		if (!shellListKnown) return storedGroups;
		// A shell opened into a split is a placeholder until the daemon answers:
		// keep its pane until the list shows it, then follow it to the shell it
		// becomes. One that left the list without becoming a shell failed to
		// open, and is dropped like a closed shell.
		let available: ReadonlySet<string> = splittableKeys;
		for (const group of storedGroups) {
			for (const key of leafKeys(group.root)) {
				if (available.has(key)) continue;
				if (!reviewersKnown && key.startsWith("reviewer")) {
					available = new Set([...available, key]);
					continue;
				}
				if (!key.startsWith(PENDING_SHELL_KEY_PREFIX) || adoptedShellHandle(key)) continue;
				if (seenPendingShellsRef.current.has(key)) continue;
				available = new Set([...available, key]);
			}
		}
		return reconcileGroups(storedGroups, available, adoptedShellHandle);
	}, [reviewersKnown, shellListKnown, splitPanes, splittableKeys, storedGroups]);
	const updateGroups = useCallback(
		(update: (current: TabGroup[]) => TabGroup[]) => useSplitPanesStore.getState().updateGroups(uiSessionId, update),
		[uiSessionId],
	);
	// A closed member leaves its group; a group of one becomes a plain tab.
	// While split panes are off the stored layouts are kept for when they return.
	useEffect(() => {
		if (splitPanes && groups !== storedGroups) updateGroups(() => groups);
	}, [groups, splitPanes, storedGroups, updateGroups]);
	const groupedKeysSignature = groups.flatMap((group) => leafKeys(group.root)).join("\n");
	const groupedKeySet = useMemo<ReadonlySet<string>>(
		() => new Set(groupedKeysSignature ? groupedKeysSignature.split("\n") : []),
		[groupedKeysSignature],
	);
	// The tab the selection points at. A grouped tab shows its whole group,
	// with its own pane focused.
	const selectedTabKey = activePRUrl
		? prTabKey(activePRUrl)
		: fileTabs.activePath
			? `file:${fileTabs.activePath}`
			: reviewerChatId
				? `reviewer-chat:${reviewerChatId}`
				: terminalTargetBelongsToSession(terminalTarget, sessionId)
					? terminalTabKey(terminalTarget)
					: SESSION_TAB_KEY;
	const shownGroup = groupContaining(groups, selectedTabKey);
	// Another session's pane is focused in place: it is never selected itself,
	// so the tab selected under it (one of this session's own) keeps the split on
	// screen. The focus lapses once that selection moves or the pane leaves.
	// It belongs to one session's view: this view stays mounted across session
	// switches, so focus kept from another session's split does not carry over.
	const [sessionPaneFocus, setSessionPaneFocus] = useState<{ key: string; under: string; sessionId: string } | null>(null);
	// The pane the person last pressed or put the caret in, if any: it wins, so
	// the underline, Cmd-W and Cmd-Shift-M never point at one pane while the
	// person works in another (an agent's `ao pane focus` brings a pane on
	// screen without taking either).
	const [caretPaneKey, setCaretPaneKey] = useState<string | null>(null);
	const shownLeafKeys = shownGroup ? leafKeys(shownGroup.root) : [];
	// Other sessions' chats mounted in this view's splits keep their own draft
	// risks; quitting asks about them as it does about this session's. A pane
	// in a split off screen sits in a hidden Activity, whose composer lets its
	// boundary go while keeping the text, so its last risk is held until it is
	// shown again (and reports afresh) or leaves the split.
	// A tab chat in the strip counts too, shown while its tab is in front.
	const paneSessionIdsSignature = [...[...groupedKeySet].flatMap((key) => sessionPaneId(key) ?? []), ...stripTabChats.map((chat) => chat.id)].join(" ");
	const shownPaneSessionIdsSignature = [...shownLeafKeys.flatMap((key) => sessionPaneId(key) ?? []), ...(activeTabChat ? [activeTabChat.id] : [])].join(" ");
	const livePaneDraftSignature = useSyncExternalStore(subscribeChatDraftBoundaries, () =>
		(shownPaneSessionIdsSignature ? shownPaneSessionIdsSignature.split(" ") : [])
			.map((id) => `${id}=${getChatDraftBoundaries(id).join("+")}`)
			.join(" "),
	);
	// Session panes a layout change would unmount, while one of them holds a
	// draft that is not safely saved: the change waits for the person's answer.
	const [paneDraftClose, setPaneDraftClose] = useState<{
		keys: string[];
		boundaries: readonly ChatDraftBoundaryKind[];
		/** The layout the change leads to, from whatever layout is current. */
		next: (current: TabGroup[]) => TabGroup[];
		proceed: () => void;
	} | null>(null);
	/** The unsafe draft state of the session a pane key shows, live or held while hidden. */
	const paneDraftRisks = (key: string): readonly ChatDraftBoundaryKind[] => {
		const id = sessionPaneId(key);
		if (!id) return [];
		const held = heldPaneDraftRisksRef.current.get(id);
		return parseChatDraftBoundaryKinds([...getChatDraftBoundaries(id), ...(held ? held.split("+") : [])]) ?? [];
	};
	/** Moving a tab chat into a split mounts it anew, so an unsafe draft is asked about first. Says whether it asked. */
	const askBeforeMovingTabChat = (id: string, proceed: () => void): boolean => {
		const key = sessionPaneKey(id);
		const boundaries = stripTabChats.some((chat) => chat.id === id) ? paneDraftRisks(key) : [];
		if (boundaries.length === 0) return false;
		setPaneDraftClose({ keys: [key], boundaries, next: (current) => current, proceed });
		return true;
	};
	// An agent never discards a draft: closing that pane is left to the user.
	const unsavedPaneDraft = (key: string) =>
		new PaneCommandError("UNSAVED_DRAFT", `The chat in pane "${key}" has a draft that is not safely saved. Leave that pane for the user to close.`);
	/** The session panes with an unsafe draft that going from this layout to `next` unmounts. */
	const departingUnsafePanes = (next: readonly TabGroup[]): string[] => {
		// Reconciling drops a group left with one pane or only other sessions' panes, so those leave too.
		const kept = next.filter((group) => group.root.type !== "leaf" && !leafKeys(group.root).every((key) => sessionPaneId(key)));
		const staying = new Set(kept.flatMap((group) => leafKeys(group.root)));
		return groups.flatMap((group) => leafKeys(group.root)).filter((key) => !staying.has(key) && paneDraftRisks(key).length > 0);
	};
	/** Runs `proceed` now, or once the person agrees to drop the unsafe drafts the change to `next` takes away. */
	const askBeforeDropping = (next: (current: TabGroup[]) => TabGroup[], proceed: () => void) => {
		const departing = departingUnsafePanes(next(groups));
		if (departing.length === 0) return proceed();
		setPaneDraftClose({ keys: departing, boundaries: parseChatDraftBoundaryKinds(departing.flatMap(paneDraftRisks)) ?? [], next, proceed });
	};
	/** `updateGroups` for the person's own layout changes: one that unmounts an unsafe pane asks first. */
	const changeLayout = (update: (current: TabGroup[]) => TabGroup[], then?: () => void) => askBeforeDropping(update, () => {
		updateGroups(update);
		then?.();
	});
	const changeLayoutRef = useRef(changeLayout);
	changeLayoutRef.current = changeLayout;
	const paneDraftSignature = useMemo(() => {
		const held = heldPaneDraftRisksRef.current;
		const mounted = new Set(paneSessionIdsSignature ? paneSessionIdsSignature.split(" ") : []);
		for (const id of [...held.keys()]) if (!mounted.has(id)) held.delete(id);
		for (const entry of livePaneDraftSignature ? livePaneDraftSignature.split(" ") : []) {
			const at = entry.lastIndexOf("=");
			held.set(entry.slice(0, at), entry.slice(at + 1));
		}
		return [...held.values()].flatMap((kinds) => (kinds ? kinds.split("+") : [])).join(",");
	}, [livePaneDraftSignature, paneSessionIdsSignature]);
	const quitDraftBoundaries = useMemo<readonly ChatDraftBoundaryKind[]>(
		() => (paneDraftSignature
			? (parseChatDraftBoundaryKinds([...chatDraftBoundaries, ...paneDraftSignature.split(",")]) ?? chatDraftBoundaries)
			: chatDraftBoundaries),
		[chatDraftBoundaries, paneDraftSignature],
	);
	const focusedPaneKey = caretPaneKey && shownLeafKeys.includes(caretPaneKey)
		? caretPaneKey
		: sessionPaneFocus && sessionPaneFocus.sessionId === sessionId && sessionPaneFocus.under === selectedTabKey && shownLeafKeys.includes(sessionPaneFocus.key)
			? sessionPaneFocus.key
			: selectedTabKey;
	const singleAuxiliaryTabOrder = useMemo(
		() => resolvedAuxiliaryTabOrder.filter((key) => !groupedKeySet.has(key)),
		[groupedKeySet, resolvedAuxiliaryTabOrder],
	);
	// Strip order: a group stands where its first member stood, or first when
	// it holds the session's own tab.
	const mainAuxiliaryTabOrder = useMemo(() => {
		if (groups.length === 0) return resolvedAuxiliaryTabOrder;
		const placed = new Set<string>();
		const order: string[] = [];
		const place = (group: TabGroup) => {
			if (placed.has(group.id)) return;
			placed.add(group.id);
			order.push(groupTabKey(group));
		};
		for (const group of groups) if (leafKeys(group.root).includes(SESSION_TAB_KEY)) place(group);
		for (const key of resolvedAuxiliaryTabOrder) {
			const group = groupedKeySet.has(key) ? groupContaining(groups, key) : undefined;
			if (group) place(group);
			else order.push(key);
		}
		for (const group of groups) place(group);
		return order;
	}, [groupedKeySet, groups, resolvedAuxiliaryTabOrder]);
	const setMainAuxiliaryTabOrder = useCallback(
		(order: string[]) => setAuxiliaryTabOrder(expandGroupTabOrder(order, groups)),
		[groups, setAuxiliaryTabOrder],
	);
	// While a group is on screen, the session's own surface shows its own view
	// (chat or agent terminal); the other members have panes of their own.
	const mainActiveFilePath = shownGroup || !fileTabs.activePath ? null : fileTabs.activePath;
	const mainReviewerChatId = shownGroup ? null : reviewerChatId;
	const closeShellTerminal = useCloseShellTerminal(hostId);
	const renameShellTerminal = useRenameShellTerminal(hostId);
	const activeShellTerminalHandleId = useUiStore((state) => state.activeShellTerminalHandleId);
	const setActiveShellTerminal = useUiStore((state) => state.setActiveShellTerminal);
	const setVisibleTerminalKind = useUiStore((state) => state.setVisibleTerminalKind);
	const clearVisibleTerminalKind = useUiStore((state) => state.clearVisibleTerminalKind);
	const renameShellTerminalByHandle = useCallback(
		(handleId: string, title: string) => renameShellTerminal.mutate({ handleId, title }),
		[renameShellTerminal],
	);

	// Scoped to the session on screen so the daemon roots the shell in that
	// session's worktree (the project id is only the fallback when the session's
	// workspace can no longer be resolved).
	const openShellTab = useCallback((agent?: string) => {
		beginTerminalTypeAhead();
		const shell = openShellTerminal.open({ projectId: session?.workspaceId, sessionId, cloud: session?.cloud, agent });
		cancelUnboundTerminalTypeAhead();
		if (!shell) return;
		deactivatePRTab(uiSessionId);
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
		setActiveShellTerminal(shell.handleId);
		setTerminalTarget({
			generation: shell.createdAt,
			kind: "shell",
			handleId: shell.handleId,
			sessionId,
			title: shell.title,
		});
	}, [
		openShellTerminal,
		sessionId,
		session?.cloud,
		session?.workspaceId,
		setActiveShellTerminal,
		uiSessionId,
	]);
	const addShellTerminal = useCallback(() => openShellTab(), [openShellTab]);
	useLayoutEffect(() => {
		if (!linkedTerminal || linkScope !== "cloud" || !cloudCpReady || !projectId || !session?.cloud || listedSession) return;
		const action = { projectId, sessionId, open: addShellTerminal };
		linkedTerminal.current = action;
		return () => {
			if (linkedTerminal.current === action) linkedTerminal.current = null;
		};
	}, [linkedTerminal, linkScope, cloudCpReady, projectId, sessionId, session?.cloud, listedSession, addShellTerminal]);

	const activateAuxiliaryTab = useCallback(
		(key?: string) => {
			const prUrl = prTabUrl(key);
			if (prUrl) {
				setReviewerChatId(null);
				// As for a file tab: a shell left selected would take the view back when it changes.
				setActiveShellTerminal(null);
				setTerminalTarget({ kind: "worker" });
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
				}));
				activatePRTab(uiSessionId, prUrl);
				return;
			}
			deactivatePRTab(uiSessionId);
			if (key?.startsWith("file:")) {
				const path = key.slice("file:".length);
				setActiveShellTerminal(null);
				setTerminalTarget({ kind: "worker" });
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
				}));
				return;
			}
			if (reviewerTerminal && key === `reviewer:${reviewerTerminal.handleId}`) {
				setActiveShellTerminal(null);
				setTerminalTarget({
					kind: "reviewer",
					handleId: reviewerTerminal.handleId,
					harness: reviewerTerminal.harness,
					sessionId,
				});
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
				}));
				return;
			}
			if (reviewerChat && key === `reviewer-chat:${reviewerChat.reviewId}`) {
				setActiveShellTerminal(null);
				setTerminalTarget({ kind: "worker" });
				setReviewerChatId(reviewerChat.reviewId);
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
				}));
				return;
			}
			const shell = shellTerminals.find((candidate) => candidate.handleId === key);
			if (shell) {
				setActiveShellTerminal(shell.handleId);
				setTerminalTarget({
					generation: shell.createdAt,
					kind: "shell",
					handleId: shell.handleId,
					sessionId,
					title: shell.title,
				});
				setFileTabsBySession((current) => ({
					...current,
					[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
				}));
				return;
			}
			setActiveShellTerminal(null);
			setTerminalTarget({ kind: "worker" });
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
			}));
		},
		[reviewerChat, reviewerTerminal, sessionId, shellTerminals, setActiveShellTerminal, uiSessionId],
	);
	const adjacentAuxiliaryTab = useCallback(
		(closingKey: string) => {
			const closingIndex = singleAuxiliaryTabOrder.indexOf(closingKey);
			if (closingIndex < 0) return undefined;
			return singleAuxiliaryTabOrder[closingIndex - 1] ?? singleAuxiliaryTabOrder[closingIndex + 1];
		},
		[singleAuxiliaryTabOrder],
	);

	const selectShellTerminal = useCallback(
		(handleId: string) => {
			const shell = shellTerminals.find((s) => s.handleId === handleId);
			if (!shell) return;
			deactivatePRTab(uiSessionId);
			setReviewerChatId(null);
			setActiveShellTerminal(shell.handleId);
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
			}));
			setTerminalTarget({
				generation: shell.createdAt,
				kind: "shell",
				handleId: shell.handleId,
				sessionId,
				title: shell.title,
			});
		},
		[sessionId, shellTerminals, setActiveShellTerminal, uiSessionId],
	);

	// Closes a terminal and settles when the daemon has, rejecting if it
	// refused. The tab is removed at once; the strip follows on success.
	const closeShellTerminalAsync = useCallback(
		async (handleId: string): Promise<void> => {
			if (terminalTarget.kind === "shell" && terminalTarget.handleId === handleId) {
				// Match the visible mixed strip, not the shell-only creation order.
				activateAuxiliaryTab(adjacentAuxiliaryTab(handleId));
			} else if (activeShellTerminalHandleId === handleId) {
				setActiveShellTerminal(null);
			}
			try {
				await closeShellTerminal.mutateAsync(handleId);
				removeAuxiliaryTab(handleId);
			} catch (error) {
				if (apiErrorCode(error) === "SHELL_TERMINAL_NOT_FOUND") removeAuxiliaryTab(handleId);
				else throw error;
			}
		},
		[
			activeShellTerminalHandleId,
			activateAuxiliaryTab,
			adjacentAuxiliaryTab,
			closeShellTerminal,
			removeAuxiliaryTab,
			setActiveShellTerminal,
			terminalTarget,
		],
	);
	const closeShellTerminalByHandle = useCallback(
		(handleId: string) => {
			// A refusal leaves the terminal listed, which is what the user sees.
			void closeShellTerminalAsync(handleId).catch(() => undefined);
		},
		[closeShellTerminalAsync],
	);

	// Selecting the session's own pane also drops the active shell, so the effect
	// above does not immediately pull the view back to that shell.
	const selectSessionTerminal = useCallback(() => {
		// Bringing any tab forward puts an open PR description away.
		deactivatePRTab(uiSessionId);
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "worker" });
		setReviewerChatId(null);
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
	}, [setActiveShellTerminal, uiSessionId]);
	// "Ask in chat" from a file tab brings the session's Chat surface forward.
	useEffect(() => subscribeChatReveal(uiSessionId, selectSessionTerminal), [selectSessionTerminal, uiSessionId]);
	const selectReviewerTerminal = useCallback((target: ReviewerTerminalTarget) => {
		deactivatePRTab(uiSessionId);
		setReviewerChatId(null);
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "reviewer", handleId: target.handleId, harness: target.harness, sessionId });
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
	}, [sessionId, setActiveShellTerminal, uiSessionId]);
	const selectReviewerChat = useCallback((reviewId: string) => {
		deactivatePRTab(uiSessionId);
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "worker" });
		setReviewerChatId(reviewId);
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
	}, [setActiveShellTerminal, uiSessionId]);
	// Reveal the requested transcript before it scrolls to the palette hit.
	const chatFocusRequest = useUiStore((state) => {
		const request = state.chatMessageFocusRequest;
		return request?.sessionId === uiSessionId ? request : undefined;
	});
	useEffect(() => {
		if (chatFocusRequest?.reviewId) selectReviewerChat(chatFocusRequest.reviewId);
		else if (chatFocusRequest && session?.mode === "chat") selectSessionTerminal();
	}, [chatFocusRequest, session?.mode, selectReviewerChat, selectSessionTerminal]);
	const openCenterFile = useCallback(
		(path: string, options?: FileOpenOptions) => {
			const filePath = path;
			// Live paths retain their existing identities; snapshots coexist with them.
			path = sessionFileTabKey(path, options?.source);
			deactivatePRTab(uiSessionId);
			setReviewerChatId(null);
			setActiveShellTerminal(null);
			setTerminalTarget({ kind: "worker" });
			const key = nextCenterFileRequestKey();
			setCenterFileRequestsBySession((current) => {
				const sessionRequests = current[uiSessionId] ?? {};
				if (dirtyFiles[path] && sessionRequests[path]) return current;
				return {
					...current,
					[uiSessionId]: {
						...sessionRequests,
						[path]: {
							path: filePath,
							source: options?.source,
 annotationRange: options?.annotationRange ? {...options.annotationRange,requestKey:key}:undefined,
							previousPath: options?.previousPath,
							commitSha: options?.commitSha,
							editing: options?.editing ?? false,
							key,
							line: options?.line,
							mode: options?.mode ?? "file",
							scope: options?.scope,
						},
					},
				};
			});
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: openSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
			}));
		},
		[setActiveShellTerminal, uiSessionId, dirtyFiles],
	);

	const markCenterFileEditingConsumed = useCallback((path: string, requestKey: number) => {
		consumedCenterEditingRequestsRef.current.add(`${uiSessionId}:${path}:${requestKey}`);
	}, [uiSessionId]);
	const markCenterFileLineConsumed = useCallback((path: string, requestKey: number) => {
		consumedCenterLineRequestsRef.current.add(`${uiSessionId}:${path}:${requestKey}`);
	}, [uiSessionId]);
	const setCenterFileDirty = useCallback((path: string, dirty: boolean) => {
		setDirtyFilesBySession((current) => {
			const sessionFiles = current[uiSessionId] ?? {};
			if (dirty) {
				if (sessionFiles[path]) return current;
				return { ...current, [uiSessionId]: { ...sessionFiles, [path]: true } };
			}
			if (!sessionFiles[path]) return current;
			const nextSessionFiles = { ...sessionFiles };
			delete nextSessionFiles[path];
			return { ...current, [uiSessionId]: nextSessionFiles };
		});
	}, [uiSessionId]);
	const activateCenterFile = useCallback((path: string) => {
		deactivatePRTab(uiSessionId);
		setReviewerChatId(null);
		setActiveShellTerminal(null);
		setTerminalTarget({ kind: "worker" });
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
		}));
	}, [setActiveShellTerminal, uiSessionId]);
	// Closed file tabs, newest last, so ⌘⇧T can bring them back.
	const closedFilePathsRef = useRef<Record<string, string[]>>({});
	const [pendingFileClose, setPendingFileClose] = useState<PendingFileClose | null>(null);
	const pendingFileCloseRef = useRef(pendingFileClose);
	pendingFileCloseRef.current = pendingFileClose;
	// Edited Cloud files, by tab key. A local file's edits are this computer's
	// own and keep their existing behavior.
	const cloudDirtyPaths = useMemo(() => (session?.cloud ? Object.keys(dirtyFiles) : []), [dirtyFiles, session?.cloud]);
	const cloudDirtyPathsRef = useRef(cloudDirtyPaths);
	cloudDirtyPathsRef.current = cloudDirtyPaths;
	// Quitting, closing the window or reloading goes through the main process,
	// which asks before it lets a renderer with unsafe state go.
	const draftRisks = useMemo<readonly ChatDraftBoundaryKind[]>(
		() => (cloudDirtyPaths.length > 0 ? [...quitDraftBoundaries, "unsaved-files"] : quitDraftBoundaries),
		[quitDraftBoundaries, cloudDirtyPaths.length],
	);
	useEffect(() => {
		setWindowChatDraftRisk("unsaved-files", cloudDirtyPaths.length > 0);
		return () => setWindowChatDraftRisk("unsaved-files", false);
	}, [cloudDirtyPaths.length]);
	useEffect(() => {
		const windowRisks = getWindowChatDraftRisks();
		const published = windowRisks.length > 0 ? windowRisks : draftRisks;
		aoBridge.app.setChatDraftRisk?.(published, chatDraftDialogCopy(published));
	}, [draftRisks, t]);
	// Leaving this session for another page, reloading or quitting asks about
	// every chat mounted here: its own and its split panes'.
	useBlocker({
		disabled: quitDraftBoundaries.length === 0,
		enableBeforeUnload: quitDraftBoundaries.length > 0,
		shouldBlockFn: async () => {
			// Leaving unmounts the panes too, and a draft whose save failed lives
			// only in its composer, so their risks are asked about with this one's.
			const decision = await confirmUnsafeDraftLeave(paneDraftSignature ? (parseChatDraftBoundaryKinds(paneDraftSignature.split(",")) ?? []) : []);
			if (decision.kind === "cancelled") {
				if (hostId && !remoteHostsEnabled) setRemoteHosts(true);
				return true;
			}
			if (decision.kind === "confirmed") {
				// Route navigation is the boundary itself, so confirmed in-flight file
				// work can be invalidated now. Interface switches defer this until the
				// exact durable transition reports completed.
				discardCapturedPendingFileAttachments(decision.pendingAttachments);
				// The split's panes leave with this view, and the dialog spoke for them too.
				for (const key of [...groupedKeySet, ...stripTabChats.map((chat) => sessionPaneKey(chat.id))]) {
					const id = sessionPaneId(key);
					if (id && paneDraftRisks(key).length > 0) discardCapturedPendingFileAttachments(capturePendingFileAttachmentsForSession(id));
				}
			}
			return false;
		},
	});
	// Opens Save, Discard or Cancel for every edited Cloud file and resolves
	// whether the person may go on (saved, or discarded on purpose).
	const askAboutDirtyFiles = useCallback((intent: "leave" | "quit") => new Promise<boolean>((resolve) => {
		const paths = cloudDirtyPathsRef.current;
		if (paths.length === 0) {
			resolve(true);
			return;
		}
		const previous = pendingFileCloseRef.current;
		if (previous && previous.kind !== "close") previous.resolve(false);
		const request: PendingFileClose = { kind: intent, sessionId: uiSessionId, paths, resolve };
		pendingFileCloseRef.current = request;
		setPendingFileClose(request);
	}), [uiSessionId]);
	// Switching to another session or page unmounts this session's file views,
	// and their drafts with them.
	// Read when the window is about to unload, not when this rendered: a quit
	// that just saved or discarded the files must not be held by stale state.
	const dirtyFilesBlockUnload = useCallback(() => cloudDirtyPathsRef.current.length > 0, []);
	const blockLeavingDirtyFiles = useCallback(async ({ current, next }: { current: { pathname: string }; next: { pathname: string } }) => {
		if (current.pathname === next.pathname) return false;
		return !(await askAboutDirtyFiles("leave"));
	}, [askAboutDirtyFiles]);
	useBlocker({
		disabled: cloudDirtyPaths.length === 0,
		enableBeforeUnload: dirtyFilesBlockUnload,
		shouldBlockFn: blockLeavingDirtyFiles,
	});
	// macOS ⌘Q asks in the window before quitting; with edited files that ask
	// is this one, so Save is offered there too.
	useEffect(() => {
		if (cloudDirtyPaths.length === 0) return;
		return setUnsavedFileQuitGuard(() => askAboutDirtyFiles("quit"));
	}, [askAboutDirtyFiles, cloudDirtyPaths.length]);
	const fileSavesRef = useRef(new Map<string, () => Promise<true | CloudErrorCopy>>());
	const registerFileSave = useCallback((path: string, save: (() => Promise<true | CloudErrorCopy>) | null) => {
		const key = `${uiSessionId}:${path}`;
		if (save) fileSavesRef.current.set(key, save);
		else fileSavesRef.current.delete(key);
	}, [uiSessionId]);
	useEffect(() => {
		const pending = pendingFileCloseRef.current;
		if (pending && pending.kind !== "close") pending.resolve(false);
		pendingFileCloseRef.current = null;
		setPendingFileClose(null);
	}, [uiSessionId]);
	const finishCloseCenterFile = useCallback((path: string) => {
		const closed = (closedFilePathsRef.current[uiSessionId] ??= []);
		closed.push(path);
		if (closed.length > 20) closed.shift();
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: closeSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
		}));
		if (fileTabs.activePath === path) {
			activateAuxiliaryTab(adjacentAuxiliaryTab(`file:${path}`));
		}
		removeAuxiliaryTab(`file:${path}`);
	}, [activateAuxiliaryTab, adjacentAuxiliaryTab, fileTabs.activePath, removeAuxiliaryTab, uiSessionId]);
	const closeCenterFile = useCallback((path: string) => {
		if (session?.cloud && dirtyFiles[path]) {
			// ⌘W while a Save/Discard/Cancel question is open must not replace it:
			// that question already covers this file, and a leave or quit waits
			// on its answer.
			if (pendingFileCloseRef.current) return;
			activateCenterFile(path);
			const request: PendingFileClose = { kind: "close", sessionId: uiSessionId, path };
			pendingFileCloseRef.current = request;
			setPendingFileClose(request);
			return;
		}
		finishCloseCenterFile(path);
	}, [activateCenterFile, dirtyFiles, finishCloseCenterFile, session?.cloud, uiSessionId]);
	// The shell layout owns opening (it is mounted on every route, so the button
	// and ⌘T / Ctrl+T work everywhere); this view only follows the result. When a new
	// shell becomes active while a session is on screen, switch the pane to it —
	// that is what makes the shortcut feel like it opened a terminal *here*.
	useEffect(() => {
		// A chat that comes forward as it mounts has already put the shell away.
		if (!activeShellTerminalHandleId || useUiStore.getState().activeShellTerminalHandleId !== activeShellTerminalHandleId) return;
		const shell = shellTerminals.find((s) => s.handleId === activeShellTerminalHandleId);
		if (!shell) return;
		if (terminalTarget.kind === "shell" && terminalTarget.handleId === shell.handleId &&
			terminalTarget.generation === shell.createdAt && terminalTarget.title === shell.title &&
			!fileTabs.activePath && !reviewerChatId) return;
		selectShellTerminal(shell.handleId);
	}, [activeShellTerminalHandleId, fileTabs.activePath, reviewerChatId, selectShellTerminal, shellTerminals, terminalTarget]);
	// A tab selected while it was pending follows it to the shell it became.
	// Only what still points at the pending tab moves: the user may have
	// selected another tab in the meantime.
	useEffect(() => {
		const adoptedActive = activeShellTerminalHandleId ? adoptedShellHandle(activeShellTerminalHandleId) : undefined;
		if (adoptedActive) {
			setActiveShellTerminal(adoptedActive);
			return;
		}
		if (terminalTarget.kind !== "shell") return;
		const adoptedTarget = adoptedShellHandle(terminalTarget.handleId);
		if (adoptedTarget && shellTerminals.some((shell) => shell.handleId === adoptedTarget)) {
			selectShellTerminal(adoptedTarget);
		}
	}, [activeShellTerminalHandleId, selectShellTerminal, setActiveShellTerminal, shellTerminals, terminalTarget]);

	const inputNotification = useRouterState({
		select: (state) => state.location?.state.inputNotification,
	});
	useEffect(() => {
		if (inputNotification?.sessionId !== uiSessionId || !consumeInputReveal(inputNotification.nonce)) return;
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
		selectSessionTerminal();
	}, [inputNotification, selectSessionTerminal, sessionId, uiSessionId]);

	// If the pane is pointed at a shell that is not in THIS session's strip — e.g.
	// after navigating to a different session whose globally-active shell belongs
	// elsewhere — fall back to the session's own pane rather than render a tab
	// that isn't shown here.
	useEffect(() => {
		setTerminalTarget((current) =>
			current.kind === "shell" &&
				!shellTerminals.some((s) => s.handleId === (adoptedShellHandle(current.handleId) ?? current.handleId))
				? { kind: "worker" }
				: current,
		);
	}, [shellTerminals]);
	// Reviewer selection belongs to the tab, not its replaceable controller.
	// Keep it through switch teardown, then follow the replacement surface.
	useEffect(() => {
		if (session?.cloud) return;
		if ((!reviewerChatId && terminalTarget.kind !== "reviewer") || !reviewerQuery.isFetched || reviewerSwitchPending) return;
		if (availableReviewerChat) {
			if (reviewerChatId !== availableReviewerChat.reviewId) selectReviewerChat(availableReviewerChat.reviewId);
		} else if (availableReviewerTerminal) {
			if (terminalTarget.kind !== "reviewer" || terminalTarget.handleId !== availableReviewerTerminal.handleId || terminalTarget.harness !== availableReviewerTerminal.harness) {
				selectReviewerTerminal(availableReviewerTerminal);
			}
		} else {
			selectSessionTerminal();
		}
	}, [availableReviewerChat, availableReviewerTerminal, reviewerChatId, reviewerQuery.isFetched, reviewerSwitchPending, selectReviewerChat, selectReviewerTerminal, selectSessionTerminal, session?.cloud, terminalTarget]);
	useEffect(() => {
		if (!session?.cloud) return;
		setTerminalTarget((current) =>
			current.kind === "reviewer" &&
			cloudReviewerQuery.isFetched &&
			(!availableReviewerTerminal || availableReviewerTerminal.handleId !== current.handleId) &&
			!cloudReviewRunForTerminal(cloudReviewerQuery.data, current.handleId)
				? { kind: "worker" }
				: current,
		);
	}, [availableReviewerTerminal, cloudReviewerQuery.data, cloudReviewerQuery.isFetched, session?.cloud]);
	useEffect(() => {
		if (!session?.cloud) return;
		setTerminalTarget((current) => {
			if (current.kind !== "reviewer") return current;
			const run = cloudReviewRunForTerminal(cloudReviewerQuery.data, current.handleId);
			if (!run || current.reviewStatus === run.status) return current;
			return { ...current, reviewStatus: run.status };
		});
	}, [cloudReviewerQuery.data, session?.cloud]);
	// A Cloud trigger can replace a previously ended reviewer with a new terminal
	// while the inspector remains mounted. Make that replacement visible even if
	// the trigger response raced the inspector callback: the shared Cloud review
	// query is the durable source of truth for the active reviewer handle.
	const cloudReviewIsRunning = Boolean(
		session?.cloud && cloudReviewerQuery.data?.reviews.some((review) => review.status === "running"),
	);
	// Open each newly started reviewer once, then leave the tab choice to the
	// user so Chat stays reachable while it runs. Automatic reviews only add
	// the Reviewer tab, as they do in local sessions.
	const openedCloudReviewersRef = useRef(new Set<string>());
	const cloudReviewerHandleId = reviewerTerminal?.handleId;
	const cloudReviewerHarness = reviewerTerminal?.harness;
	const cloudReviewerTrigger = cloudReviewerHandleId
		? cloudReviewRunForTerminal(cloudReviewerQuery.data, cloudReviewerHandleId)?.triggerSource
		: undefined;
	useEffect(() => {
		if (!session?.cloud || !cloudReviewerHandleId || !cloudReviewerHarness || !cloudReviewIsRunning) return;
		if (openedCloudReviewersRef.current.has(cloudReviewerHandleId)) return;
		openedCloudReviewersRef.current.add(cloudReviewerHandleId);
		if (cloudReviewerTrigger === "auto") return;
		setTerminalTarget((current) =>
			current.kind === "reviewer" && current.handleId === cloudReviewerHandleId
				? current
				: {
						kind: "reviewer",
						handleId: cloudReviewerHandleId,
						harness: cloudReviewerHarness,
						sessionId,
					},
		);
	}, [cloudReviewIsRunning, cloudReviewerHandleId, cloudReviewerHarness, cloudReviewerTrigger, session?.cloud, sessionId]);
	const isOrchestrator = session ? isOrchestratorSession(session) : false;
	const workerLabels = hostId ? Boolean(remoteSessionProject?.workerLabels) : isWorkerTarget(session ?? undefined, workspaces);
	const hasInspector = Boolean(session);
	const sizing = useMemo(() => inspectorSizing(inspectorView), [inspectorView]);

	// Arm the shared width transition before the selected inspector surface
	// changes its CSS variable. Browser becomes a co-work canvas; utility views
	// return to their stable rail width on the same spring as the shell sidebar.
	const armWorkspaceTransition = useCallback(() => {
		const split = sessionSplitRef.current;
		if (!split) return;
		if (workspaceResizeTimerRef.current !== null) window.clearTimeout(workspaceResizeTimerRef.current);
		split.setAttribute("data-workspace-resizing", "true");
		void split.offsetWidth;
		workspaceResizeTimerRef.current = window.setTimeout(() => {
			split.removeAttribute("data-workspace-resizing");
			workspaceResizeTimerRef.current = null;
		}, INSPECTOR_SPRING_MS);
	}, []);

	useEffect(
		() => () => {
			if (workspaceResizeTimerRef.current !== null) window.clearTimeout(workspaceResizeTimerRef.current);
			sessionSplitRef.current?.removeAttribute("data-workspace-resizing");
		},
		[],
	);

	const prepareWorkspaceProfile = useCallback(
		(nextSizing: InspectorSizing) => {
			armWorkspaceTransition();
			const groupWidth = sessionSplitRef.current?.clientWidth || window.innerWidth;
			const availableWidth = Math.max(0, groupWidth - INSPECTOR_SEPARATOR_RESERVE_PX);
			const targetInspectorWidth = Number.parseFloat(initialInspectorSize(nextSizing, availableWidth));
			startTerminalLiveResize(
				targetInspectorWidth <= INSPECTOR_COMPACT_MAX_PX ? "compact" : "expanded",
				topbarSecondaryLabelMode(Math.max(0, availableWidth - targetInspectorWidth)),
			);
		},
		[armWorkspaceTransition, startTerminalLiveResize],
	);

	const transitionInspectorView = useCallback(
		(next: InspectorView) => {
			if (next === chosenInspectorView) return;
			const nextSizing = inspectorSizing(next);
			if (!sizingGeometryEqual(sizing, nextSizing)) prepareWorkspaceProfile(nextSizing);
			setInspectorViewForSession(uiSessionId, next);
		},
		[
			chosenInspectorView,
			prepareWorkspaceProfile,
			uiSessionId,
			setInspectorViewForSession,
			sizing,
		],
	);

	const newTerminalError = openShellTerminal.error ? apiErrorMessage(openShellTerminal.error) : undefined;
	const openSessionInCenter = useCallback((picked: WorkspaceSession) => {
		const view = sessionTabView(picked.id);
		if (useUiStore.getState().inspectorSessions[uiSessionId]?.openTabs?.includes(view) && !closeSidebarTab(uiSessionId, view)) {
			useUiStore.getState().closeInspectorTab(uiSessionId, view);
		}
		openPRTab(uiSessionId, panelTabId(view));
	}, [uiSessionId]);
	// ⌘D and ⌘⇧D open the new-tab menu; what is picked there opens in a split
	// on that side of the focused pane (set further down), or as a tab while
	// split panes are off.
	const newTabMenuOpenerRef = useRef<((side: SplitSide) => void) | null>(null);
	const openInSplitRef = useRef<{
		terminal: (side: SplitSide, agent?: string) => boolean;
		session: (picked: WorkspaceSession, side: SplitSide) => boolean;
	}>({ terminal: () => false, session: () => false });
	const openNewTabTerminal = useCallback((side?: SplitSide) => {
		if (!side || !openInSplitRef.current.terminal(side)) addShellTerminal();
	}, [addShellTerminal]);
	const openNewTabAgent = useCallback((agent: string, side?: SplitSide) => {
		if (!side || !openInSplitRef.current.terminal(side, agent)) openShellTab(agent);
	}, [openShellTab]);
	const openNewTabSession = useCallback((picked: WorkspaceSession, side?: SplitSide) => {
		if (!side || !openInSplitRef.current.session(picked, side)) openSessionInCenter(picked);
	}, [openSessionInCenter]);
	const [tabChatSplit, setTabChatSplit] = useState<{ id: string; side: SplitSide } | null>(null);
	// A chat the daemon refuses to start opens in a terminal, as an agent without one does.
	const openNewTabChat = useLatestCallback(async (agent: { id: string; label: string }, terminal: boolean, side?: SplitSide) => {
		try {
			const id = await openTabChat(agent);
			if (side && splitPanes) setTabChatSplit({ id, side });
			else activatePRTab(uiSessionId, tabChatTab(id));
		} catch (error) {
			if (terminal) openNewTabAgent(agent.id, side);
			else showGlobalToast(apiErrorMessage(error), undefined, { tone: "error" });
		}
	});
	// Placed once the chat is listed, so its pane has something to show.
	useEffect(() => {
		const chat = tabChatSplit ? tabChatsById.get(tabChatSplit.id) : undefined;
		if (!tabChatSplit || !chat) return;
		setTabChatSplit(null);
		if (!openInSplitRef.current.session(chat, tabChatSplit.side)) activatePRTab(uiSessionId, tabChatTab(chat.id));
	}, [tabChatSplit, tabChatsById, uiSessionId]);
	const newShellTerminalAction = useMemo(() =>
		session && !isOrchestrator ? (
			<CenterNewTabMenu
				hostId={hostId}
				offerAgents={!session.cloud}
				onNewTerminal={openNewTabTerminal}
				onOpenAgent={openNewTabAgent}
				onOpenChat={openNewTabChat}
				onOpenSession={openNewTabSession}
				openerRef={newTabMenuOpenerRef}
				sessionId={session.id}
				terminalError={newTerminalError}
			/>
		) : null,
		[hostId, isOrchestrator, newTerminalError, openNewTabAgent, openNewTabChat, openNewTabSession, openNewTabTerminal, session],
	);
	const fileAnnotation = useFileAnnotation(sessionId, { hostId: filesHostId });
	const centerFileTabs = useMemo(
		() =>
			fileTabs.openPaths.map((path) => ({
				key: `file:${path}`,
				content: (
					<SessionFileTab
						active={mainActiveFilePath === path}
						dirty={Boolean(dirtyFiles[path])}
						onActivate={() => activateCenterFile(path)}
						onClose={() => closeCenterFile(path)}
						path={centerFileRequestsBySession[uiSessionId]?.[path]?.path ?? path}
						sourceLabel={
							centerFileRequestsBySession[uiSessionId]?.[path]?.source?.kind === "snapshot"
								? (centerFileRequestsBySession[uiSessionId]?.[path]?.source as { label?: string })?.label
								: undefined
						}
					/>
				),
				onSelect: () => activateCenterFile(path),
				onClose: () => closeCenterFile(path),
				menu: {
					kind: "file",
					tabKey: `file:${path}`,
					onClose: () => closeCenterFile(path),
					file: {
						path: centerFileRequestsBySession[uiSessionId]?.[path]?.path ?? path,
						remote: Boolean(hostId || session?.cloud),
						sessionId,
						source: centerFileRequestsBySession[uiSessionId]?.[path]?.source,
					},
				} satisfies TabMenuSpec,
			})),
		[activateCenterFile, closeCenterFile, dirtyFiles, mainActiveFilePath, fileTabs.openPaths, centerFileRequestsBySession, uiSessionId, hostId, session?.cloud, sessionId],
	);

	const closeCenterPR = useCallback((url: string) => {
		if (activePRUrl === url) activateAuxiliaryTab(adjacentAuxiliaryTab(prTabKey(url)));
		closePRTab(uiSessionId, url);
		removeAuxiliaryTab(prTabKey(url));
	}, [activateAuxiliaryTab, activePRUrl, adjacentAuxiliaryTab, removeAuxiliaryTab, uiSessionId]);
	const stopTabChat = useCallback((id: string) => {
		endTabChat(id).catch((error: unknown) => showGlobalToast(apiErrorMessage(error), undefined, { tone: "error" }));
	}, [endTabChat, showGlobalToast]);
	const closeTabChat = useLatestCallback((id: string, discardDraft = false): void => {
		const paneKey = sessionPaneKey(id);
		const boundaries = discardDraft ? [] : paneDraftRisks(paneKey);
		if (boundaries.length > 0) {
			setPaneDraftClose({ keys: [paneKey], boundaries, next: (current) => current, proceed: () => closeTabChat(id, true) });
			return;
		}
		const key = prTabKey(tabChatTab(id));
		if (activePRUrl === tabChatTab(id)) activateAuxiliaryTab(adjacentAuxiliaryTab(key));
		removeAuxiliaryTab(key);
		stopTabChat(id);
	});
	const workspaceTabs = useMemo(
		() => [
			...stripTabChats.map((chat) => {
				const key = prTabKey(tabChatTab(chat.id));
				const onSelect = () => activateAuxiliaryTab(key);
				const onClose = () => closeTabChat(chat.id);
				return {
					key,
					content: (
						<DockedPanelChip
							active={activePRUrl === tabChatTab(chat.id)}
							icon={<AgentAvatar className="size-icon-md" decorative provider={chat.provider} />}
							label={chat.title}
							onActivate={onSelect}
							onClose={onClose}
						/>
					),
					onSelect,
					onClose,
				};
			}),
			...prTabs.open.map((url) => ({
				key: prTabKey(url),
				content: sessionTabId(panelTabView(url)) ? (
					<DockedSessionChip
						active={activePRUrl === url}
						onActivate={() => activateAuxiliaryTab(prTabKey(url))}
						onClose={() => closeCenterPR(url)}
						sessionId={sessionTabId(panelTabView(url))!}
					/>
				) : panelTabView(url) ? (
					<DockedPanelChip
						active={activePRUrl === url}
						icon={inspectorPanelDef(panelTabView(url)!)?.icon}
						label={t(inspectorPanelDef(panelTabView(url)!)?.labelKey ?? "inspector.summary")}
						onActivate={() => activateAuxiliaryTab(prTabKey(url))}
						onClose={() => closeCenterPR(url)}
					/>
				) : (
					<PRTabChip
						active={activePRUrl === url}
						hostId={hostId}
						onActivate={() => activateAuxiliaryTab(prTabKey(url))}
						onClose={() => closeCenterPR(url)}
						session={session}
						url={url}
					/>
				),
				onSelect: () => activateAuxiliaryTab(prTabKey(url)),
				onClose: () => closeCenterPR(url),
			})),
			...centerFileTabs,
		],
		[activateAuxiliaryTab, activePRUrl, centerFileTabs, closeCenterPR, closeTabChat, hostId, prTabs.open, session, stripTabChats, t],
	);
	// Opening a PR's tab from the card puts the file tab in front away, and
	// lets go of a selected shell, which would take the view back when it changes.
	useEffect(() => {
		if (!activePRUrl) return;
		setReviewerChatId(null);
		setActiveShellTerminal(null);
		setTerminalTarget((current) => (current.kind === "worker" ? current : { kind: "worker" }));
		setFileTabsBySession((current) => {
			const tabs = current[uiSessionId];
			return tabs?.activePath ? { ...current, [uiSessionId]: activateSessionFile(tabs, null) } : current;
		});
	}, [activePRUrl, setActiveShellTerminal, uiSessionId]);
	// A group without the session's tab is selected like a workspace tab. With
	// it, the session surface is on screen and stays the selected tab there. A
	// PR's tab is never in a group.
	const activeWorkspaceTabKey = activePRUrl
		? prTabKey(activePRUrl)
		: mainActiveFilePath
			? `file:${mainActiveFilePath}`
			: shownGroup && !leafKeys(shownGroup.root).includes(SESSION_TAB_KEY)
				? groupTabKey(shownGroup)
				: undefined;
	const previewUrl = session?.previewUrl?.trim() || undefined;
	const previewRevision = session?.previewRevision;
	const browserSlotVisible = Boolean(
		session &&
			hasInspector &&
			(browserPoppedOut || (browserPanelVisible && isBrowserInspectorView(inspectorView))),
	);
	useEffect(() => {
		if (hostId && remoteBase && browserSlotVisible) void remoteSessionQuery.refetch();
	}, [hostId, remoteBase, browserSlotVisible, remoteSessionQuery.refetch]);
	const terminated = session ? !sessionIsActive(session) : false;
	// An agent's `ao device open` reveals the Device tab, as `ao preview` reveals
	// Browser: a lease opened while this session is on screen opens the tab once;
	// entering a session that already holds one does not.
	const deviceAvailable = Boolean(session) && !session?.cloud && !hostId && !isOrchestrator;
	// A maximized Files or Browser would cover the revealed tab, so both go back
	// to the inspector first, as opening an artifact does.
	const revealDevice = useCallback(() => {
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
		transitionInspectorView("device");
		setInspectorOpenForSession(uiSessionId, true);
	}, [sessionId, setInspectorOpenForSession, transitionInspectorView, uiSessionId]);
	// An agent's `ao computer ...` call in a Cloud sandbox auto-reveals the
	// Desktop tab, matching how `ao preview` reveals Browser.
	// Only while the control plane offers Cloud Desktop (AO_CLOUD_DESKTOP): off,
	// there is no tab, no reveal and no /stats polling.
	const cloudDesktopAvailable = Boolean(session?.cloud && cloudCpReady && cloudCpBaseUrl)
		&& sessionOffering.features.includes(CLOUD_DESKTOP_FEATURE);
	const revealCloudDesktop = useCallback(() => {
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
		transitionInspectorView("desktop");
		setInspectorOpenForSession(uiSessionId, true);
	}, [sessionId, setInspectorOpenForSession, transitionInspectorView, uiSessionId]);
	// A completed session's HTML artifact is static output the daemon keeps
	// serving, so an artifact preview stays live; every other preview of a
	// terminated session is a stale DB fact and is suppressed while keeping manual browsing available.
	const previewUnavailable = sessionPreviewUnavailable(session, hostId);
	const browserView = useBrowserView({
		sessionId: uiSessionId,
		origin: hostId ? { hostId, sessionId, proxyBase: remoteBase ?? "" } : undefined,
		cloudAgentBrowser: session?.cloud && cloudCpReady ? { baseUrl: cloudCpBaseUrl, orgId: session.cloud.orgId, sessionId: session.id } : undefined,
		isCloudSession: Boolean(session?.cloud),
		active: browserSlotVisible,
		poppedOut: browserPoppedOut,
		previewUnavailable,
		sessionEnded: terminated,
		previewUrl,
		previewRevision,
	});
	const shellBrowserLink = useContext(AppBrowserLinkContext);
	const cloudBrowserLink = useSessionBrowserLink(session, browserView.openLink);
	const browserAnnotationQueue = useBrowserAnnotationQueue({
		sessionId: session?.id,
		hostId,
		sourcePreviewUrl: session?.previewUrl,
		navUrl: browserView.navState.url,
	});
	const browserViewId = browserView.viewId;
	useEffect(
		() =>
			window.ao?.browser.onClosePanel((targetViewId) => {
				if (!browserViewId || targetViewId !== browserViewId) return;
				setBrowserPopOutState({ sessionId, phase: "docked" });
				setInspectorOpenForSession(uiSessionId, false);
			}),
		[browserViewId, sessionId, uiSessionId, setInspectorOpenForSession],
	);
	const browserUrl = browserView.navState.url.trim();
	const hasBrowserContent = Boolean((!previewUnavailable && previewUrl) || browserUrl);

	// A session with no saved tabs starts on Summary; saved ones stay as they were. This
	// must fire exactly once per session's *lifetime*, not once per "was this
	// the last session I looked at" or "is this view currently mounted" — so
	// the initialized flag lives in the ui-store (inspectorSessions[sessionId])
	// rather than a component-local ref, and survives both re-entering a
	// different previously-visited session and unmounting/remounting this view
	// entirely (e.g. across route transitions). Treat browser content that
	// already existed when the route resolved as the baseline for that visit;
	// only preview work arriving afterward may reveal Browser automatically.
	useLayoutEffect(() => {
		if (!session) return;
		initializeInspectorSession(uiSessionId, hasBrowserContent, hasInspector);
	}, [hasBrowserContent, hasInspector, session, uiSessionId, initializeInspectorSession]);

	// Keep rejecting another session's shell/reviewer handle here as well, so it
	// can never be cached under the destination session.
	const routedTerminalTarget = terminalTargetBelongsToSession(terminalTarget, sessionId) && !shownGroup
		? terminalTarget
		: ({ kind: "worker" } satisfies TerminalTarget);
	// Chat surface stays mounted in chat mode for worker, reviewer, and shell
	// targets. A terminal pane (reviewer or shell) renders as a tab inside the
	// chat surface, so opening one never costs the user the conversation.
	const chatTargetKind = routedTerminalTarget.kind;
	const renderedSessionMode = interfaceUi.renderedMode;
	const showChatSurface =
		session !== undefined &&
		(renderedSessionMode === "chat" || session.needsResume || (session.cloud && session.isTerminated)) &&
		(chatTargetKind === "worker" || chatTargetKind === "reviewer" || chatTargetKind === "shell");
	// In Chat, a failed checkout or Setup shows in the conversation, as a failed local start does.
	const coveringFailure = startupFailure && session?.cloud && !(showChatSurface && isWorkspaceFailure(startupFailure)) ? startupFailure : undefined;
	const chatViewActive =
		session?.mode === "chat" &&
		!session.cloud &&
		(hostId ? Boolean(remoteBase) : daemonStatus.state === "ready") &&
		routedTerminalTarget.kind === "worker" &&
		(!activeShellTerminalHandleId ||
			(shellTerminalsQuery.data !== undefined &&
				!shellTerminals.some((shell) => shell.handleId === activeShellTerminalHandleId))) &&
		!mainReviewerChatId &&
		!mainActiveFilePath &&
		!activePRUrl;

	// Routes the selection to a tab; a grouped tab brings its group with it.
	// Another session's pane is focused instead, over one of this session's own
	// members of its split, which is selected if it is not already.
	const selectTab = useCallback(
		(key: string) => {
			if (sessionPaneId(key)) {
				const group = groupContaining(groups, key);
				const members = group ? leafKeys(group.root) : [];
				// A pane just placed is not in `groups` yet; it went beside the selection.
				const under = !group || members.includes(selectedTabKey)
					? selectedTabKey
					: group.focus && members.includes(group.focus) && !sessionPaneId(group.focus)
						? group.focus
						: members.find((member) => !sessionPaneId(member));
				if (!under) return;
				if (under !== selectedTabKey) {
					if (under === SESSION_TAB_KEY) selectSessionTerminal();
					else activateAuxiliaryTab(under);
				}
				setSessionPaneFocus({ key, under, sessionId });
				return;
			}
			setSessionPaneFocus(null);
			if (key === SESSION_TAB_KEY) selectSessionTerminal();
			else activateAuxiliaryTab(key);
		},
		[activateAuxiliaryTab, groups, selectSessionTerminal, selectedTabKey, sessionId],
	);
	// Opens a new terminal in a split, set further down; tab menus, ⌘D's menu
	// and an agent's `ao pane split terminal` use it.
	const splitNewTerminalRef = useRef<(side: SplitSide, anchorKey?: string, paneRequestId?: string, agent?: string) => string | undefined>(() => undefined);
	// Tab menus split their tab beside the one on screen, as dropping it on
	// that pane's edge does; the tab on screen splits off a new terminal. Only
	// while split panes are on.
	const splitTabMenu = useMemo(() => {
		if (!splitPanes) return undefined;
		return (key: string): TabSplitActions => {
			const anchor = selectedTabKey;
			if (key === anchor) {
				if (!session || isOrchestrator) return {};
				return {
					right: () => splitNewTerminalRef.current("right"),
					down: () => splitNewTerminalRef.current("bottom"),
				};
			}
			const chatId = tabChatId(prTabUrl(key));
			if (chatId) {
				if (!splittableKeys.has(anchor)) return {};
				const place = (side: SplitSide) => () => incomingSessionRef.current.place(anchor, sessionPaneKey(chatId), side);
				return { right: place("right"), down: place("bottom") };
			}
			if (!splittableKeys.has(anchor) || !splittableKeys.has(key)) return {};
			const split = (side: "right" | "bottom") => () =>
				changeLayoutRef.current((current) => splitBeside(current, anchor, key, side), () => selectTab(key));
			return { right: split("right"), down: split("bottom") };
		};
	}, [isOrchestrator, selectTab, selectedTabKey, session, splitPanes, splittableKeys]);
	const splitScreenRef = useRef<HTMLDivElement | null>(null);
	// Clicking into a pane focuses its member, as clicking its name does. This
	// listens natively: terminals are portaled from the shared cache, so React
	// would deliver their events elsewhere, while the topbar strip (portaled
	// the other way) is outside this element and never counts.
	const focusPaneRef = useRef<(key: string) => void>(() => undefined);
	focusPaneRef.current = (key) => {
		if (shownLayout?.leaves.has(key) && key !== focusedPaneKey) selectTab(key);
	};
	// A press in a pane (its transcript too, which takes no focus) or the caret
	// arriving in it (a Tab, a click on its composer) focuses it, so the
	// underline and Cmd-W follow the person, not an agent's `ao pane focus`.
	// The latest request to put the caret in a pane; a later press, or the caret
	// arriving in another pane, drops it so a pane that loads late never takes
	// the caret back.
	const paneFocusRequestRef = useRef<{ key: string } | null>(null);
	useEffect(() => {
		const onFocusMove = (event: Event) => {
			const screen = splitScreenRef.current;
			const pane = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-split-pane]") : null;
			const key = screen && pane?.dataset.splitPane && screen.contains(pane) ? pane.dataset.splitPane : null;
			if (event.type === "pointerdown" || key !== paneFocusRequestRef.current?.key) paneFocusRequestRef.current = null;
			if (event.type === "focusin" || key) setCaretPaneKey(key);
			if (key) focusPaneRef.current(key);
		};
		document.addEventListener("pointerdown", onFocusMove, true);
		document.addEventListener("focusin", onFocusMove, true);
		return () => {
			document.removeEventListener("pointerdown", onFocusMove, true);
			document.removeEventListener("focusin", onFocusMove, true);
			paneFocusRequestRef.current = null;
		};
	}, []);
	// Puts the caret in a pane's composer or terminal once it is on screen. A
	// pane still loading its conversation shows only a loader, so the request
	// waits for the input until a press elsewhere replaces it (or a minute passes).
	const focusPaneInput = useCallback((key: string) => {
		const request = { key };
		paneFocusRequestRef.current = request;
		const deadline = performance.now() + 60_000;
		const attempt = () => {
			if (paneFocusRequestRef.current !== request) return;
			const pane = [...(splitScreenRef.current?.querySelectorAll<HTMLElement>("[data-split-pane]") ?? [])].find((candidate) => candidate.dataset.splitPane === key);
			const input = pane ? queryShown<HTMLElement>(".xterm-helper-textarea, [contenteditable='true'][role='combobox']", pane) : null;
			if (input) {
				paneFocusRequestRef.current = null;
				input.focus({ preventScroll: true });
			} else if (performance.now() < deadline) requestAnimationFrame(attempt);
			else paneFocusRequestRef.current = null;
		};
		requestAnimationFrame(attempt);
	}, []);
	const centerColumnRef = useRef<HTMLDivElement | null>(null);
	// Another session dragged in from outside the split (its sidebar row), set
	// further down beside Open to the side, which places it the same way.
	const incomingSessionRef = useRef<SplitDropState["incomingSession"]>({ takes: () => false, place: () => undefined });
	const splitDropStateRef = useRef<SplitDropState | null>(null);
	splitDropStateRef.current = {
		groups,
		shownGroup,
		selectedTabKey,
		splittableKeys,
		selectTab,
		incomingSession: {
			takes: (key) => incomingSessionRef.current.takes(key),
			place: (anchor, key, side) => incomingSessionRef.current.place(anchor, key, side),
		},
		// A drop that would unmount a pane with an unsafe draft asks first.
		updateGroups: changeLayout,
	};
	useEffect(
		() =>
			!splitPanes ? undefined : registerPaneDropTarget({
				// Other tabs come to the tab on screen; it never leaves itself. A
				// member of the group on screen can still move within or out of it.
				canDrag: (key) => {
					const state = splitDropStateRef.current;
					if (!splitScreenRef.current || !(state?.splittableKeys.has(key) || state?.incomingSession.takes(key))) return false;
					return key !== state.selectedTabKey || Boolean(state.shownGroup);
				},
				resolve: (key, x, y) => {
					const state = splitDropStateRef.current;
					return state ? resolveSplitDrop(state, splitScreenRef.current, centerColumnRef.current, key, x, y) : null;
				},
			}),
		[splitPanes],
	);
	// The tab dock: a PR's tab drags between this
	// strip and the sidebar's. Each kind of tab that can cross registers a
	// mover; the dock's drop target asks them, so it knows nothing about PRs.
	const dockStateRef = useRef<TabDockState | null>(null);
	dockStateRef.current = {
		order: mainAuxiliaryTabOrder,
		setOrder: setMainAuxiliaryTabOrder,
		closeCenterPR,
	};
	useEffect(() => {
		const removeTarget = registerPaneDropTarget(createDockDropTarget({
			sidebarOpen: () => inspectorIsOpen(useUiStore.getState().inspectorSessions, uiSessionId),
		}));
		// One mover for the tabs that live on either side. Beside the chat a PR's
		// tab is `pr:<url>` and a docked panel's `pr:panel:<view>`; in the sidebar
		// they are `pr:<url>` and the panel's own view.
		const removeMover = registerDockMover({
			canMove: (tabId, from) => from === "sidebar"
				? Boolean(prTabUrl(tabId)) || isDockableView(tabId)
				: Boolean(prTabUrl(tabId)) && !tabChatId(prTabUrl(tabId)),
			move: ({ tabId, from, to, before }) => {
				const state = dockStateRef.current;
				if (!state) return;
				if (to === "sidebar") {
					const id = prTabUrl(tabId);
					if (!id) return;
					const panel = panelTabView(id);
					// A PR's tab is moved first, while the part it shows can still be
					// read; closing it here then steps the center pane to its neighbour.
					if (!panel) movePRTabToSidebar(uiSessionId, id, before);
					state.closeCenterPR(id);
					if (panel) showPanelInSidebar(uiSessionId, panel as InspectorView, before);
					return;
				}
				if (from !== "sidebar") return;
				const id = prTabUrl(tabId) ?? panelTabId(tabId);
				// The inspector closes its tab its own way; without one, the store does.
				if (!closeSidebarTab(uiSessionId, tabId)) useUiStore.getState().closeInspectorTab(uiSessionId, tabId as InspectorView);
				movePRTabToCenter(uiSessionId, id);
				const key = prTabKey(id);
				const order = state.order.filter((candidate) => candidate !== key);
				const at = before === null ? -1 : order.indexOf(before);
				order.splice(at === -1 ? order.length : at, 0, key);
				state.setOrder(order);
			},
		});
		return () => {
			removeTarget();
			removeMover();
		};
	}, [uiSessionId]);
	const shownGroupId = shownGroup?.id;
	const resizeSplit = useCallback(
		(path: string, ratio: number) => {
			if (!shownGroupId) return;
			updateGroups((current) => {
				let changed = false;
				const next = current.map((group) => {
					if (group.id !== shownGroupId) return group;
					const root = setRatioAt(group.root, path, ratio);
					if (root === group.root) return group;
					changed = true;
					return { ...group, root };
				});
				return changed ? next : current;
			});
		},
		[shownGroupId, updateGroups],
	);
	const shownLayout = useMemo(() => (shownGroup ? layoutCss(shownGroup.root) : null), [shownGroup]);
	const paneStyle = (key: string): CSSProperties => {
		const box = shownLayout?.leaves.get(key);
		// Each pane keeps a title bar on top; the content takes what is below it.
		return box
			? { position: "absolute", left: box.left, width: box.width, top: `calc(${box.top} + ${PANE_HEADER_PX}px)`, height: `calc(${box.height} - ${PANE_HEADER_PX}px)` }
			: FULL_PANE_STYLE;
	};
	// The reviewer chat stays mounted while it is a member of a split, so it
	// survives moving between panes and leaving its group's tab. Otherwise it
	// is only mounted while selected, as before split panes.
	const groupedReviewerChatId = reviewerChat && groupedKeySet.has(`reviewer-chat:${reviewerChat.reviewId}`) ? reviewerChat.reviewId : null;
	const retainedReviewerChatId = reviewerChatId ?? groupedReviewerChatId;
	const reviewerPaneKey = retainedReviewerChatId ? `reviewer-chat:${retainedReviewerChatId}` : undefined;
	const reviewerInPane = Boolean(reviewerPaneKey && shownLayout?.leaves.has(reviewerPaneKey));
	const reviewerVisible = reviewerInPane || Boolean(retainedReviewerChatId && mainReviewerChatId === retainedReviewerChatId);
	const sessionPaneHidden = Boolean(shownLayout && !shownLayout.leaves.has(SESSION_TAB_KEY));
	const notificationsRevamp = useNotificationsRevampEnabled();
	const paneCreateMux = useMemo(
		() => (remoteBase ? () => createTerminalMux(muxUrlFromApiBase(remoteBase)) : undefined),
		[remoteBase],
	);
	const paneDaemonReady = hostId ? Boolean(remoteBase) : daemonStatus.state === "ready";
	const paneTerminalTarget = (key: string): TerminalTarget | undefined => {
		if (reviewerTerminal && key === `reviewer:${reviewerTerminal.handleId}`) {
			return { kind: "reviewer", handleId: reviewerTerminal.handleId, harness: reviewerTerminal.harness, sessionId };
		}
		const shell = shellTerminals.find((candidate) => candidate.handleId === key);
		return shell
			? { kind: "shell", handleId: shell.handleId, generation: shell.createdAt, sessionId, title: shell.title }
			: undefined;
	};
	// A group remembers the member last focused, so its tab names that member
	// and selecting it returns there.
	useEffect(() => {
		if (!shownGroup || shownGroup.focus === focusedPaneKey) return;
		const id = shownGroup.id;
		updateGroups((current) => current.map((group) => (group.id === id ? { ...group, focus: focusedPaneKey } : group)));
	}, [focusedPaneKey, shownGroup, updateGroups]);
	// Closing a pane (⌘W, or the ✕ on its group tab) keeps the rest of the
	// split on screen. The session's own pane and reviewers are not closable,
	// so they return to the strip as tabs of their own.
	const closePaneRef = useRef<(key: string, discardDraft?: boolean) => Promise<void>>(async () => undefined);
	closePaneRef.current = async (key, discardDraft = false) => {
		const group = groupContaining(groups, key);
		if (!group) return;
		// Closing another session's pane unmounts its composer, and a draft whose
		// save failed lives only there: ask first, as leaving the chat would.
		// Closing one pane can dissolve the split and take the others with it.
		if (!discardDraft) {
			const next = (current: TabGroup[]) => withoutTab(current, key);
			if (departingUnsafePanes(next(groups)).length > 0) {
				askBeforeDropping(next, () => void closePaneRef.current(key, true).catch(() => undefined));
				return;
			}
		}
		const members = leafKeys(group.root);
		const index = members.indexOf(key);
		// Closing the pane in use hands it to a neighbour, a session pane included.
		const sibling = selectedTabKey === key || focusedPaneKey === key ? (members[index - 1] ?? members[index + 1]) : undefined;
		if (key.startsWith("file:")) {
			const path = key.slice("file:".length);
			// An edited Cloud file asks first, whichever control closed it. Cloud
			// files are never split (see splittableKeys), so no sibling waits on it.
			if (session?.cloud && dirtyFiles[path]) {
				closeCenterFile(path);
				return;
			}
			const closed = (closedFilePathsRef.current[uiSessionId] ??= []);
			closed.push(path);
			if (closed.length > 20) closed.shift();
			setFileTabsBySession((current) => ({
				...current,
				[uiSessionId]: closeSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, path),
			}));
			removeAuxiliaryTab(key);
		} else if (shellTerminals.some((shell) => shell.handleId === key)) {
			if (activeShellTerminalHandleId === key) setActiveShellTerminal(null);
			// The rest of the split takes the selection at once; the caller
			// waits for the daemon to close the terminal.
			if (sibling) selectTab(sibling);
			try {
				await closeShellTerminal.mutateAsync(key);
				removeAuxiliaryTab(key);
			} catch (error) {
				if (apiErrorCode(error) === "SHELL_TERMINAL_NOT_FOUND") removeAuxiliaryTab(key);
				else throw error;
			}
			return;
		} else {
			updateGroups((current) => withoutTab(current, key, Boolean(sessionPaneId(key))));
			const id = sessionPaneId(key);
			if (id && tabChatsById.has(id)) stopTabChat(id);
		}
		if (sibling) {
			selectTab(sibling);
			focusPaneInput(sibling);
		}
	};
	const focusedPaneKeyRef = useRef(focusedPaneKey);
	const hoveredPaneHeaderRef = useRef<HTMLElement | null>(null);
	// A pane's title bar shows as hovered while the pointer is anywhere in the pane, set on the DOM so hovering re-renders nothing.
	const markHoveredPane = (key: string | null) => {
		const header = key ? splitScreenRef.current?.querySelector<HTMLElement>(`[data-split-pane-header="${CSS.escape(key)}"]`) ?? null : null;
		if (header === hoveredPaneHeaderRef.current) return;
		hoveredPaneHeaderRef.current?.removeAttribute("data-pane-hovered");
		header?.setAttribute("data-pane-hovered", "");
		hoveredPaneHeaderRef.current = header;
	};
	focusedPaneKeyRef.current = focusedPaneKey;
	// Menu items that stand down while another session's pane has focus follow it.
	useEffect(() => notifySessionPaneFocus(), [focusedPaneKey]);
	const closePane = useCallback((key: string) => void closePaneRef.current(key).catch(() => undefined), []);
	const closeFocusedPane = useCallback(() => void closePaneRef.current(focusedPaneKeyRef.current).catch(() => undefined), []);

	// The group tabs only change with the groups, the selection and the
	// members' names, so the strips do not redo their work on every render.
	const sessionLabel = session ? (isOrchestrator ? t("shell.orchestrator") : session.title) : t("terminal.noSession");
	const sessionProvider = session?.provider;
	const reviewerHarness = reviewerTerminal?.harness ?? reviewerChat?.harness;
	const groupMember = useCallback((key: string): SplitGroupMember => {
			const onSelect = () => selectTab(key);
			const onClose = () => closePane(key);
			const paneSessionId = sessionPaneId(key);
			if (paneSessionId) {
				// Picked from the strip, as from its header: the caret goes in.
				const onSelectPane = () => {
					selectTab(key);
					focusPaneInput(key);
				};
				const shown = paneSessionsById.get(paneSessionId);
				if (!shown) return { key, onSelect: onSelectPane, onClose, label: paneSessionId, icon: null };
				const paneIndicator = getSessionRowIndicator(shown);
				return {
					key,
					onSelect: onSelectPane,
					onClose,
					onOpen: tabChatsById.has(shown.id) ? undefined : () => navigateToSession(shown.workspaceId, shown.id),
					label: sessionPaneTitle(shown),
					icon: <AgentAvatar className="size-icon-sm!" decorative provider={shown.provider} />,
					// A working or flagged session shows its sidebar mark beside the logo,
					// so a pane waiting on the user reads the same as its row. A quiet one
					// shows nothing: being on screen keeps it read.
					status: paneIndicator === null ? undefined : <SessionStatusDot indicator={paneIndicator} session={shown} />,
				};
			}
			if (key === SESSION_TAB_KEY) {
				return {
					key,
					onSelect,
					onClose,
					label: sessionLabel,
					icon: sessionProvider ? <AgentAvatar className="size-icon-sm!" decorative provider={sessionProvider} /> : null,
				};
			}
			if (key.startsWith("file:")) {
				const path = key.slice("file:".length);
				const request = centerFileRequestsBySession[uiSessionId]?.[path];
				const sourceLabel = request?.source?.kind === "snapshot" ? (request.source as { label?: string }).label : undefined;
				const name = `${(request?.path ?? path).split("/").pop() || path}${sourceLabel ? ` · ${sourceLabel}` : ""}`;
				return { key, onSelect, onClose, label: name, icon: <WorkspaceEntryIcon className="size-icon-sm shrink-0" kind="file" name={name} /> };
			}
			if (key.startsWith("reviewer")) {
				return {
					key,
					onSelect,
					onClose,
					label: t("terminal.reviewer"),
					icon: reviewerHarness ? <AgentAvatar className="size-icon-sm!" decorative provider={reviewerHarness} /> : null,
				};
			}
			const shell = shellTerminals.find((candidate) => candidate.handleId === key);
			// Like a strip tab, a local shell shows the agent running in it; the
			// group tab looks the agent up.
			const tracksAgent = shell && !shell.optimistic && !shell.cloud && !shell.hostId;
			return {
				key,
				onSelect,
				onClose,
				label: shell?.title ?? key,
				icon: <SquareTerminal aria-hidden="true" className="size-icon-sm" />,
				agentHandleId: tracksAgent ? key : undefined,
				resumeHarness: shell?.resumeHarness,
			};
	}, [centerFileRequestsBySession, closePane, focusPaneInput, navigateToSession, paneSessionsById, reviewerHarness, sessionPaneTitle, selectTab, sessionLabel, sessionProvider, shellTerminals, t, tabChatsById, uiSessionId]);
	// Pressing a file pane's title bar moves keyboard focus into that file.
	const [paneFocusRequests, setPaneFocusRequests] = useState<Record<string, number>>({});
	const groupWorkspaceTabs = useMemo(() => {
		const groupFocus = (group: TabGroup) => {
			const members = leafKeys(group.root);
			return group.focus && members.includes(group.focus) ? group.focus : members[0]!;
		};
		// The focused member's own tab menu, below the group's Ungroup. A
		// member's title is not edited in the group tab, so it has no rename.
		const memberMenu = (key: string, shown: boolean): TabMenuSpec | undefined => {
			const filePath = key.startsWith("file:") ? key.slice("file:".length) : undefined;
			const request = filePath ? centerFileRequestsBySession[uiSessionId]?.[filePath] : undefined;
			const base = { tabKey: key, closeShortcut: shown, onClose: () => closePane(key) };
			if (key === SESSION_TAB_KEY) {
				if (!session) return { ...base, kind: "plain" };
				const canArchive = !isOrchestrator && canArchiveWorkerSession(session);
				return { ...base, kind: "session", session, canArchive };
			}
			if (filePath) {
				return { ...base, kind: "file", file: { path: request?.path ?? filePath, remote: Boolean(hostId || session?.cloud), sessionId, source: request?.source } };
			}
			return { ...base, kind: "plain" };
		};
		return groups.map((group) => ({
			key: groupTabKey(group),
			content: (
				<SplitGroupTab
					active={group === shownGroup}
					focusedKey={group === shownGroup ? focusedPaneKey : groupFocus(group)}
					members={leafKeys(group.root).map(groupMember)}
					menu={{
						kind: "group",
						onUngroup: () => changeLayoutRef.current((current) => ungroupById(current, group.id)),
						member: memberMenu(group === shownGroup ? focusedPaneKey : groupFocus(group), group === shownGroup),
					}}
				/>
			),
			onSelect: () => selectTab(groupFocus(group)),
		}));
	}, [
		centerFileRequestsBySession,
		closePane,
		focusedPaneKey,
		groupMember,
		groups,
		hostId,
		isOrchestrator,
		reviewerHarness,
		selectTab,
		session,
		sessionId,
		sessionLabel,
		sessionProvider,
		shellTerminals,
		shownGroup,
		t,
		uiSessionId,
	]);


	// A new terminal beside the focused pane, splitting the tab on screen if it
	// is not split yet.
	splitNewTerminalRef.current = (side, anchorKey, paneRequestId, agent) => {
		if (!session || isOrchestrator || !splitPanes) return undefined;
		const anchor = anchorKey ?? (activeTabChat ? sessionPaneKey(activeTabChat.id) : splittableKeys.has(focusedPaneKey) ? focusedPaneKey : splittableKeys.has(selectedTabKey) ? selectedTabKey : SESSION_TAB_KEY);
		if (!anchorKey && activeTabChat && askBeforeMovingTabChat(activeTabChat.id, () => void splitNewTerminalRef.current(side, anchor, paneRequestId, agent))) return undefined;
		const shell = openShellTerminal.open({ projectId: session.workspaceId, sessionId, cloud: session.cloud, paneRequestId, agent });
		if (!shell) return undefined;
		const key = shell.handleId;
		updateGroups((current) => splitBeside(current, anchor, key, side));
		deactivatePRTab(uiSessionId);
		setReviewerChatId(null);
		setFileTabsBySession((current) => ({
			...current,
			[uiSessionId]: activateSessionFile(current[uiSessionId] ?? EMPTY_SESSION_FILE_TABS, null),
		}));
		setActiveShellTerminal(key);
		setTerminalTarget({ generation: shell.createdAt, kind: "shell", handleId: key, sessionId, title: shell.title });
		return key;
	};
	// Another session opens beside the pane in focus, from its menu. One
	// already in a split of this session is brought on screen there instead.
	const openSessionPaneRef = useRef<(id: string, side: SplitSide) => void>(() => undefined);
	openSessionPaneRef.current = (id, side) => {
		if (id === sessionId) {
			selectTab(SESSION_TAB_KEY);
			focusPaneInput(SESSION_TAB_KEY);
			return;
		}
		if (!canShowSessionPane(id)) return;
		const key = sessionPaneKey(id);
		if (groupContaining(groups, key)) {
			selectTab(key);
			focusPaneInput(key);
			return;
		}
		const anchor = splittableKeys.has(focusedPaneKey) ? focusedPaneKey : splittableKeys.has(selectedTabKey) ? selectedTabKey : SESSION_TAB_KEY;
		placeSessionPane(id, anchor, side);
	};
	// Puts another session's pane on `side` of `anchor`, as its menu's Open to
	// the side does beside the focused pane and a dropped sidebar row does
	// beside the pane it lands on.
	const placeSessionPane = (id: string, anchor: string, side: SplitSide, discardDraft = false): void => {
		const key = sessionPaneKey(id);
		// With no room that way it stacks the other way. With none either, the
		// view stays as it is and a toast offers to open the session on its own.
		const fits = [side, side === "right" || side === "left" ? "bottom" : "right"].find((candidate) =>
			sessionPaneFits(anchor, key, candidate as SplitSide),
		) as SplitSide | undefined;
		if (!fits && tabChatsById.has(id)) {
			activatePRTab(uiSessionId, tabChatTab(id));
			return;
		}
		if (!fits) {
			const shown = localSessionsById.get(id);
			showGlobalToast(t("splitPane.noRoom"), undefined, {
				tone: "info",
				dedupeKey: "session-pane-no-room",
				action: shown ? { label: t("command.open"), run: () => navigateToSession(shown.workspaceId, shown.id) } : undefined,
			});
			return;
		}
		if (!discardDraft && askBeforeMovingTabChat(id, () => placeSessionPane(id, anchor, side, true))) return;
		// The pane is focused over the anchor, or over the selection a focused session pane sits on.
		const under = sessionPaneId(anchor) ? selectedTabKey : anchor;
		if (under !== selectedTabKey) selectTab(under);
		updateGroups((current) => splitSessionPaneBeside(current, anchor, key, fits));
		setSessionPaneFocus({ key, under, sessionId });
		// Someone opened the pane to talk to it, so the caret follows.
		focusPaneInput(key);
	};
	// Whether every pane of the split stays at least MIN_PANE_PX across and
	// down once this session pane joins it, at the size the split has now.
	const sessionPaneFits = (anchor: string, key: string, side: SplitSide) => {
		const rect = (splitScreenRef.current ?? centerColumnRef.current)?.getBoundingClientRect();
		const group = groupContaining(splitSessionPaneBeside(groups, anchor, key, side), key);
		if (!rect?.width || !group) return true;
		// A pane's height counts below its header.
		return [...layoutBoxes(group.root).leaves.values()].every((box) => box.w * rect.width >= MIN_PANE_PX && box.h * rect.height - PANE_HEADER_PX >= MIN_PANE_PX);
	};
	const shownPaneKeysRef = useRef<string[]>([]);
	shownPaneKeysRef.current = shownGroup ? leafKeys(shownGroup.root) : [];
	const canShowSessionPaneRef = useRef(canShowSessionPane);
	canShowSessionPaneRef.current = canShowSessionPane;
	// Only the view in use takes panes: not one held while another session
	// loads, nor one covered by a starting chat or Settings.
	const routed = useRouterState({ select: (state) => (state.matches.at(-1)?.params as { sessionId?: string } | undefined)?.sessionId === sessionId });
	const takesPanes = sessionPanesAllowed && routed && mainViewVisible;
	incomingSessionRef.current = {
		takes: (key) => {
			const chatId = tabChatId(prTabUrl(key));
			if (chatId) return splitPanes && routed && mainViewVisible && tabChatsById.has(chatId);
			const id = sessionPaneId(key);
			return Boolean(id && takesPanes && !groupContaining(groups, key) && canShowSessionPane(id));
		},
		place: (anchor, key, side) => {
			const id = tabChatId(prTabUrl(key)) ?? sessionPaneId(key);
			if (id) placeSessionPane(id, anchor, side);
		},
	};
	useEffect(() => {
		if (!takesPanes) return undefined;
		return registerSessionPaneTarget({
			sessionId,
			canOpen: (id) => canShowSessionPaneRef.current(id),
			open: (id, side) => openSessionPaneRef.current(id, side),
			showing: (id) => shownPaneKeysRef.current.includes(sessionPaneKey(id)),
			focusedPaneSessionId: () => sessionPaneId(focusedPaneKeyRef.current),
			dropAt: (id, x, y) => {
				const state = splitDropStateRef.current;
				const key = sessionPaneKey(id);
				if (!state?.incomingSession.takes(key)) return null;
				return resolveSplitDrop(state, splitScreenRef.current, centerColumnRef.current, key, x, y);
			},
		});
	}, [sessionId, takesPanes]);
	// A session watched in a pane is being read, like the routed one: its
	// finished turns don't pile up as unread in the sidebar.
	const markRead = useSessionReadStore((state) => state.markRead);
	// A watched worker that ends (merged, archived) drops out of the split. Say
	// so, with a way back to its last reply, instead of the pane just vanishing.
	const paneSessionIds = groups.flatMap((group) => leafKeys(group.root).flatMap((key) => sessionPaneId(key) ?? [])).join(" ");
	const previousPaneSessionIdsRef = useRef(paneSessionIds);
	useEffect(() => {
		// While Settings or a loading session covers the view the baseline stays,
		// so a pane that ended meanwhile is announced once the view is back.
		if (!takesPanes) return;
		const before = previousPaneSessionIdsRef.current;
		previousPaneSessionIdsRef.current = paneSessionIds;
		if (!before) return;
		const now = new Set(paneSessionIds.split(" "));
		for (const id of before.split(" ")) {
			const ended = now.has(id) ? undefined : localSessionsById.get(id);
			if (!ended || !isArchivedSession(ended)) continue;
			showGlobalToast(t("splitPane.sessionEnded", { name: sessionPaneTitle(ended) }), undefined, {
				tone: "info",
				dedupeKey: `session-pane-ended:${id}`,
				action: { label: t("command.open"), run: () => navigateToSession(ended.workspaceId, ended.id) },
			});
		}
	}, [paneSessionIds, takesPanes]); // eslint-disable-line react-hooks/exhaustive-deps -- only a change in the panes should toast
	const watchedReadMarks = takesPanes
		? shownPaneKeysRef.current.flatMap((key) => {
			const shown = localSessionsById.get(sessionPaneId(key) ?? "");
			return shown ? [`${sessionReadKey(shown)} ${shown.updatedAt}`] : [];
		}).join("\n")
		: "";
	useEffect(() => {
		for (const mark of watchedReadMarks ? watchedReadMarks.split("\n") : []) {
			const at = mark.lastIndexOf(" ");
			const updated = Date.parse(mark.slice(at + 1));
			if (Number.isFinite(updated)) markRead(mark.slice(0, at), updated);
		}
	}, [markRead, watchedReadMarks]);
	openInSplitRef.current = {
		terminal: (side, agent) => {
			const asks = Boolean(splitPanes && activeTabChat && paneDraftRisks(sessionPaneKey(activeTabChat.id)).length > 0);
			beginTerminalTypeAhead();
			const opened = Boolean(splitNewTerminalRef.current(side, undefined, undefined, agent));
			cancelUnboundTerminalTypeAhead();
			return opened || asks;
		},
		session: (picked, side) => {
			if (!canShowSessionPane(picked.id)) return false;
			openSessionPaneRef.current(picked.id, side);
			return true;
		},
	};
	useSessionShortcut("split-shell-terminal", () => newTabMenuOpenerRef.current?.("right"), Boolean(session) && !isOrchestrator);
	useSessionShortcut("split-shell-terminal-down", () => newTabMenuOpenerRef.current?.("bottom"), Boolean(session) && !isOrchestrator);

	const cloudSplitEnabled = Boolean(session?.cloud && cloudCreator && splitPanes && !isOrchestrator && !hostId);
	const cloudSplitVisible = mainViewVisible && !browserPopOutMounted && !filesPoppedOut;
	const cloudSplitTarget = useRef<string | null>(null);
	useLayoutEffect(() => {
		cloudSplitTarget.current = cloudSplitEnabled && cloudSplitVisible ? uiSessionId : null;
		return () => { cloudSplitTarget.current = null; };
	}, [cloudSplitEnabled, cloudSplitVisible, uiSessionId]);

	const openCloudPaneSplit = (event: CloudCpClientEvent) => {
		const split = takeCloudPaneSplit(event, sessionId, cloudSplitVisible && !document.hidden);
		if (!split) return;
		void aoBridge.cloud.claimPaneSplit(sessionId, split.requestId).then(async (claimed) => {
			if (!claimed) return;
			let opened = false;
			try {
				if (document.hidden || cloudSplitTarget.current !== uiSessionId) return;
				if (Math.abs(Date.now() - Date.parse(event.createdAt)) >= 30_000) return;
				opened = Boolean(splitNewTerminalRef.current(split.side, undefined, split.requestId));
			} finally {
				await aoBridge.cloud.finishPaneSplit(sessionId, split.requestId, opened);
			}
		}).catch((error: unknown) => console.warn("Cloud pane split failed", error));
	};
	const openCloudPaneSplitRef = useRef(openCloudPaneSplit);
	openCloudPaneSplitRef.current = openCloudPaneSplit;
	useCloudSessionEventListener({
		baseUrl: cloudCpBaseUrl,
		orgId: session?.cloud?.orgId,
		sessionId,
		enabled: cloudSplitEnabled,
		types: PANE_SPLIT_EVENT_TYPES,
		onEvent: openCloudPaneSplit,
		// What the stream skipped is in the chat's list, or below its newest page; a request already taken is not taken again.
		onSkip: () => {
			const orgId = session?.cloud?.orgId ?? "";
			for (const event of queryClient.getQueryData<CloudCpClientEvent[]>(cloudChatEventsQueryKey(orgId, sessionId)) ?? []) openCloudPaneSplit(event);
			void cloudCpClient.listChatEvents(orgId, sessionId, { before: CLOUD_CHAT_NEWEST, limit: 20, types: PANE_SPLIT_EVENT_TYPES })
				.then((page) => page.events.forEach((event) => openCloudPaneSplitRef.current(event)), () => undefined);
		},
	});

	// Agents split this session's panes with `ao pane` (where split panes are
	// on, local sessions only). While this view is on screen the relay hands it their
	// requests, and it reports what it shows whenever that changes.
	const paneRelayEnabled = splitPanes && Boolean(session) && !hostId && !session?.cloud;
	const describePaneTab = (key: string): PaneTabDescription => {
		if (key === SESSION_TAB_KEY) return { key, kind: "session", title: sessionLabel };
		const paneSessionId = sessionPaneId(key);
		if (paneSessionId) {
			const shown = paneSessionsById.get(paneSessionId);
			return { key, kind: "session", title: shown ? sessionPaneTitle(shown) : paneSessionId };
		}
		if (key.startsWith("file:")) {
			const path = key.slice("file:".length);
			return { key, kind: "file", title: centerFileRequestsBySession[uiSessionId]?.[path]?.path ?? path };
		}
		if (key.startsWith("reviewer")) return { key, kind: "reviewer", title: t("terminal.reviewer") };
		const shell = shellTerminals.find((candidate) => candidate.handleId === key);
		const agent = useShellAgentStore.getState().agents[key]?.harness;
		return { key, kind: "terminal", title: shell?.title ?? key, ...(agent ? { agent } : {}) };
	};
	const describeSessionPanesRef = useRef<() => PaneLayout>(() => ({ enabled: false, selected: SESSION_TAB_KEY, tabs: [], groups: [] }));
	describeSessionPanesRef.current = () =>
		describePaneLayout({
			enabled: splitPanes,
			selected: selectedTabKey,
			shownGroupId: shownGroup?.id,
			tabs: [...splittableKeys].map(describePaneTab),
			groups,
		});
	const lastPaneReportRef = useRef("");
	const reportSessionPanesRef = useRef(() => undefined as void);
	reportSessionPanesRef.current = () => {
		if (!paneRelayEnabled) {
			lastPaneReportRef.current = "";
			return;
		}
		const layout = describeSessionPanesRef.current();
		const signature = `${sessionId}\n${JSON.stringify(layout)}`;
		if (signature === lastPaneReportRef.current) return;
		lastPaneReportRef.current = signature;
		reportPaneLayout(sessionId, layout);
	};
	// Changes whenever this view's relay registration starts or ends (the session
	// changed, or the relay was switched off), so a command that waited on a slow
	// lookup can tell the view it was sent to is gone.
	const paneRegistrationRef = useRef(0);
	// A command that waits across renders must select with the latest callback,
	// which knows the terminals listed by then.
	const selectTabRef = useRef(selectTab);
	selectTabRef.current = selectTab;
	const paneCommandRef = useRef<PaneCommandHandler>(async () => describeSessionPanesRef.current());
	paneCommandRef.current = async (request) => {
		if (!splitPanes) {
			throw new PaneCommandError("SPLIT_PANES_OFF", "Split panes is off in the AO window. Turn it on in Settings → General (Developer Mode).");
		}
		const tab = request.tab?.trim() ?? "";
		const requireTab = (key: string) => {
			if (!splittableKeys.has(key)) throw new PaneCommandError("TAB_NOT_FOUND", `This session has no tab "${key}". Run \`ao pane\` to list its tab keys.`);
		};
		if (request.action === "split") {
			const anchor = request.beside?.trim() || (splittableKeys.has(selectedTabKey) ? selectedTabKey : SESSION_TAB_KEY);
			requireTab(anchor);
			const side: SplitSide = request.side ?? "right";
			if (tab === "terminal") {
				if (isOrchestrator) throw new PaneCommandError("UNSUPPORTED", "The orchestrator's view does not open split terminals.");
				const opened = splitNewTerminalRef.current(side, anchor);
				if (!opened) throw new PaneCommandError("TERMINAL_NOT_OPENED", "The AO window could not open a terminal.");
				// A new shell is a placeholder until the daemon creates it. Wait for
				// the real terminal to be listed: its key is the one later commands
				// must use, and a failed creation must not read as success.
				let seen = false;
				let confirmed: string | undefined;
				for (let waited = 0; waited < 15_000 && !confirmed; waited += 100) {
					await new Promise((resolve) => setTimeout(resolve, 100));
					const keys = new Set(latestPaneLayout(sessionId)?.tabs.map((candidate) => candidate.key) ?? []);
					const real = adoptedShellHandle(opened);
					if (real && keys.has(real)) {
						confirmed = real;
					} else if (keys.has(opened)) {
						seen = true;
					} else if (!real && (seen || waited >= 1_000)) {
						throw new PaneCommandError("TERMINAL_NOT_OPENED", "The AO window could not open a terminal.");
					}
				}
				if (!confirmed) throw new PaneCommandError("TERMINAL_TIMEOUT", "The terminal did not open in time.");
				// Selection can still name the placeholder; the agent types into the
				// selected terminal, so point it at the real one.
				selectTabRef.current(confirmed);
			} else if (tab.startsWith("file:")) {
				const registration = paneRegistrationRef.current;
				const path = await resolvePaneFile(tab.slice("file:".length));
				if (anchor === `file:${path}`) throw new PaneCommandError("INVALID_PANE_COMMAND", "A tab cannot be split beside itself.");
				// Opening a file resets this view's selection, so it must still be
				// the view the command was sent to.
				if (paneRegistrationRef.current !== registration) {
					throw new PaneCommandError("VIEW_CHANGED", "The AO window moved to another session before the file could be split.");
				}
				const [departing] = departingUnsafePanes(splitBeside(groups, anchor, `file:${path}`, side));
				if (departing) throw unsavedPaneDraft(departing);
				openCenterFile(path);
				updateGroups((current) => splitBeside(current, anchor, `file:${path}`, side));
			} else if (sessionPaneId(tab)) {
				// Another session on this computer, such as an orchestrator's worker.
				const id = sessionPaneId(tab)!;
				if (id === sessionId) throw new PaneCommandError("INVALID_PANE_COMMAND", "A session cannot be split beside itself.");
				if (!canShowSessionPane(id)) {
					throw new PaneCommandError(
						"TAB_NOT_FOUND",
						`No session "${id}" on this computer can be shown here. Use another local, unarchived session's id (ao session ls).`,
					);
				}
				if (tab === anchor) throw new PaneCommandError("INVALID_PANE_COMMAND", "A tab cannot be split beside itself.");
				// The pane comes on screen, but focus and the caret stay with the
				// person, so their next Cmd-W or keystroke goes where it did.
				if (!sessionPaneFits(anchor, tab, side)) {
					throw new PaneCommandError("NO_ROOM", `A pane there would be under ${MIN_PANE_PX}px. Close or remove a pane, or split the other way (--side).`);
				}
				if (stripTabChats.some((chat) => chat.id === id) && paneDraftRisks(tab).length > 0) throw unsavedPaneDraft(tab);
				const [departing] = departingUnsafePanes(splitSessionPaneBeside(groups, anchor, tab, side));
				if (departing) throw unsavedPaneDraft(departing);
				const under = sessionPaneId(anchor) ? selectedTabKey : anchor;
				if (under !== selectedTabKey) selectTab(under);
				updateGroups((current) => splitSessionPaneBeside(current, anchor, tab, side));
			} else {
				requireTab(tab);
				if (tab === anchor) throw new PaneCommandError("INVALID_PANE_COMMAND", "A tab cannot be split beside itself.");
				const [departing] = departingUnsafePanes(splitBeside(groups, anchor, tab, side));
				if (departing) throw unsavedPaneDraft(departing);
				updateGroups((current) => splitBeside(current, anchor, tab, side));
				selectTab(tab);
			}
		} else if (request.action === "remove") {
			if (!groupContaining(groups, tab)) throw new PaneCommandError("NOT_IN_SPLIT", `"${tab}" is not in a split.`);
			const [departing] = departingUnsafePanes(withoutTab(groups, tab));
			if (departing) throw unsavedPaneDraft(departing);
			updateGroups((current) => withoutTab(current, tab, Boolean(sessionPaneId(tab))));
		} else if (request.action === "ungroup") {
			const groupId = request.group?.trim() || shownGroup?.id;
			if (!groupId || !groups.some((group) => group.id === groupId)) {
				throw new PaneCommandError("NO_SPLIT", groupId ? `This session has no split "${groupId}".` : "No split is on screen.");
			}
			const [departing] = departingUnsafePanes(ungroupById(groups, groupId));
			if (departing) throw unsavedPaneDraft(departing);
			updateGroups((current) => ungroupById(current, groupId));
		} else if (request.action === "close") {
			// Close a terminal as its tab's ✕ does, so the strip, the split and
			// the selection all follow. Other tabs are left to the user.
			if (!shellTerminals.some((shell) => shell.handleId === tab)) {
				throw new PaneCommandError("TAB_NOT_FOUND", `"${tab}" is not one of this session's terminal tabs.`);
			}
			// Wait for the daemon, so a refused close is the agent's error and the
			// layout it gets back no longer lists the terminal.
			const [departing] = departingUnsafePanes(withoutTab(groups, tab));
			if (departing) throw unsavedPaneDraft(departing);
			if (groupContaining(groups, tab)) await closePaneRef.current(tab);
			else await closeShellTerminalAsync(tab);
		} else if (request.action === "focus") {
			requireTab(tab);
			selectTab(tab);
		} else {
			throw new PaneCommandError("INVALID_PANE_COMMAND", `Unknown pane action "${String(request.action)}".`);
		}
		// The new layout is reported once React has rendered the change.
		await new Promise((resolve) => setTimeout(resolve, 60));
		return latestPaneLayout(sessionId) ?? describeSessionPanesRef.current();
	};
	// A file named by an agent: workspace-relative, or absolute inside this
	// session's workspace.
	const resolvePaneFile = async (rawPath: string): Promise<string> => {
		if (session?.cloud) throw new PaneCommandError("UNSUPPORTED", "Files of a Cloud session are not split.");
		const reference = normalizeWorkspaceFileReference(rawPath);
		if (!isAbsoluteFileReference(reference)) {
			const data = await fetchWorkspaceFiles();
			return matchWorkspaceFilePath(rawPath, data.files ?? []);
		}
		const resolved = await resolveSessionWorkspacePath(sessionId, reference, hostId);
		if (resolved?.kind === "workspace") return resolved.path;
		throw new PaneCommandError("FILE_OUTSIDE_WORKSPACE", `${rawPath} is not in this session's workspace.`);
	};
	useEffect(() => {
		if (!paneRelayEnabled) return undefined;
		paneRegistrationRef.current += 1;
		const unregister = registerPaneSession(sessionId, (request) => paneCommandRef.current(request));
		return () => {
			paneRegistrationRef.current += 1;
			unregister();
		};
	}, [paneRelayEnabled, sessionId]);
	// Report after every render (only a changed layout is sent), and when a
	// terminal's agent changes, which this view does not render on.
	useEffect(() => reportSessionPanesRef.current());
	useEffect(() => (paneRelayEnabled ? useShellAgentStore.subscribe(() => reportSessionPanesRef.current()) : undefined), [paneRelayEnabled]);

	const mainWorkspaceTabs = useMemo(
		() => (groupWorkspaceTabs.length ? [...workspaceTabs, ...groupWorkspaceTabs] : workspaceTabs),
		[groupWorkspaceTabs, workspaceTabs],
	);
	useChatViewLease(sessionId, hostId, chatViewActive);
	// A session's tab menus hold the interface switch and, in a terminal, its agent: a Cloud
	// terminal's where its control plane can switch the session's agent.
	const agentWorking = chatDraftBoundaries.length > 0 || session?.isTerminated === true ||
		session?.activity?.state === "active" || session?.activity?.state === "waiting_input" || session?.activity?.state === "blocked";
	const cloudAgentSwitch = useCloudAgentSwitch(session?.cloud ? session : undefined);
	// The agent rows apply while there is a switch to offer, or a local
	// terminal's agent to pick and no switch running.
	const sessionTabAgentMenu = useMemo<SessionTabAgentMenu | undefined>(() => {
		if (!session) return undefined;
		const picksAgent = (!session.cloud || cloudAgentSwitch.available) && interfaceUi.target === "chat";
		if (!interfaceUi.switchAction && !(picksAgent && !interfaceUi.switchControl)) return undefined;
		return { session, hostId, blocked: agentWorking || cloudAgentSwitch.switching, picksAgent, switchTarget: interfaceUi.target, switchAction: interfaceUi.switchAction };
	}, [agentWorking, cloudAgentSwitch.available, cloudAgentSwitch.switching, hostId, interfaceUi.switchAction, interfaceUi.switchControl, interfaceUi.target, session]);
	// Cmd+K offers the same switch for the session on screen.
	useEffect(() => {
		if (!session) return;
		const id = session.id;
		useSessionSwitchStore.getState().publish(id, sessionTabAgentMenu);
		return () => useSessionSwitchStore.getState().publish(id, undefined);
	}, [session?.id, sessionTabAgentMenu]);
	// The session tab always shows its ⋮ menu after the title, where the other
	// tabs show their close button. While an interface switch is requested or
	// running, the switch's status (cancel on hover) takes the ⋮'s place.
	const sessionTabActions = !session
		? null
		: interfaceUi.switchPending
			? interfaceUi.switchControl
			: <SessionTabMenuButton key={uiSessionId} />;
	const sessionHeaderActions = (
		<div
			className="session-topbar-session-chrome workspace-topbar-actions flex shrink-0 items-center"
			data-compact-session-chrome="false"
		>
			{hostLabel ? <span className="max-w-40 truncate px-3 text-xs text-muted-foreground" title={hostId}>{hostLabel}</span> : null}
			{/* On a session shared with this person: what they can do in it, and through which team. */}
			{session ? <SessionAccessTag session={session} /> : null}
			{/* A shared project's pull requests and merge requests, on its orchestrator. */}
			{isOrchestrator && session?.cloud && routedWorkspace ? (
				<SharedProjectPanel hostId={hostId} orchestrator={session} sessions={routedWorkspace.sessions} />
			) : null}
			{/* Who else is here, or Share; only the session's own organization can share it, and only once WorkOS enables sharing for it. */}
			{session?.cloud && session.isTerminated !== true ? (
				<SessionPeopleControl
					orgId={session.cloud.orgId}
					projectId={session.workspaceId}
					sessionId={session.id}
					// A standalone agent shared with this person is its owner's to share.
					canShare={session.cloud.orgId === cloudOrgId && sessionOffering.features.includes(SHARE_FEATURE) &&
						!(sessionWorkspace?.standaloneAgent && sessionWorkspace.shared)}
					sessionName={session.title}
					projectName={sessionWorkspace?.name}
					standaloneAgent={sessionWorkspace?.standaloneAgent}
					// The orchestrator is the project's: sharing it shares the whole project.
					shareProject={isOrchestrator && !sessionWorkspace?.standaloneAgent}
					viewOnly={Boolean(session.cloud.automationRunId)}
				/>
			) : null}
			<SessionTopbarActions route={sessionTopbarRoute} viewedSession={session} />
		</div>
	);

	// The pane shows one terminal at a time, so selecting a shell or the reviewer
	// takes the agent's terminal off screen while the route still points here.
	// Publish which one is showing: the notification runtime lives outside this
	// subtree and must not treat "on the session route" as "watching the agent".
	// A file, PR or group tab in front covers it too.
	const terminalCovered = Boolean(mainActiveFilePath || activeWorkspaceTabKey || sessionPaneHidden || activePRUrl || filesPoppedOut);
	useEffect(() => {
		if (terminalCovered) return;
		setVisibleTerminalKind(uiSessionId, reviewerChatId ? "reviewer" : routedTerminalTarget.kind);
		return () => clearVisibleTerminalKind(uiSessionId);
	}, [clearVisibleTerminalKind, reviewerChatId, routedTerminalTarget.kind, terminalCovered, uiSessionId, setVisibleTerminalKind]);

	const prepareFilesInspector = useCallback(() => {
		if (browserOnly) return;
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
		setFilesChangedOnly(uiSessionId, true);
		transitionInspectorView("files");
		setInspectorOpenForSession(uiSessionId, true);
	}, [browserOnly, sessionId, uiSessionId, setFilesChangedOnly, setInspectorOpenForSession, transitionInspectorView]);

	const fetchWorkspaceFiles = useCallback(async () => {
		const options = sessionWorkspaceFilesQueryOptions(sessionId, t("files.error.loadWorkspace"), filesHostId);
		for (let attempt = 1; ; attempt++) {
			try {
				return await queryClient.fetchQuery(options);
			} catch (error) {
				if (!isCancelledError(error) || attempt === 3) throw error;
			}
		}
	}, [filesHostId, queryClient, sessionId, t]);

	const { fullscreenArtifact, openFullscreenArtifact } = useFullscreenArtifact(session, hostId);
	const fullscreenArtifactOpen = fullscreenArtifact !== null;
	const handleOpenArtifact = useCallback(
		(target: { feedback?: boolean; fullscreen?: boolean; path: string }) => {
			if (target.fullscreen) {
				openFullscreenArtifact(target.path);
				return;
			}
			setBrowserPopOutState({ sessionId, phase: "docked" });
			setFilesPoppedOut(false);
			transitionInspectorView("artifacts");
			setInspectorOpenForSession(uiSessionId, true);
			setArtifactsUnseen(uiSessionId, false);
			setArtifactRequestsBySession((current) => ({
				...current,
				[uiSessionId]: { feedback: target.feedback, path: target.path, key: nextArtifactRequestKey() },
			}));
		},
		[openFullscreenArtifact, sessionId, setArtifactsUnseen, setInspectorOpenForSession, transitionInspectorView, uiSessionId],
	);

	// A deliverable the agent registers with `ao artifact add` while the user
	// watches opens in the Artifacts tab, whatever its file type; agents no
	// longer hand artifacts to the Browser panel. Artifacts already registered
	// when the session is entered are the baseline and never reveal anything.
	// While the user is watching a live page in Browser or reviewing Files,
	// docked or popped out, a registration only badges Artifacts instead of
	// taking the view, so an agent registering screenshots as it iterates on a
	// UI does not steal the running app.
	// A remote host's session can first show what the sidebar kept from an
	// earlier read, which can predate artifacts registered since. Fresh data is
	// authoritative at once; stale data is refetched on mount, and until that
	// read lands the baseline keeps absorbing what it sees. A cloud session's
	// artifact list loads after the session itself, so it waits for that too.
	// A local session whose listing failed reads as having none; the next good
	// read can then open an existing artifact, which is harmless.
	const registeredArtifactsBaselineRef = useRef<{ sessionId: string; keys: Set<string>; settled: boolean } | null>(null);
	const artifactFiles = session?.artifactFiles;
	const artifactListUnsettled = (Boolean(hostId) && remoteSessionQuery.isStale) || Boolean(session?.artifactFilesPending);
	useEffect(() => {
		if (!hasInspector) return;
		const registered = (artifactFiles ?? []).filter((file) => file.registered);
		const keyOf = (file: SessionArtifact) => file.id ?? file.path;
		const baseline = registeredArtifactsBaselineRef.current;
		if (!baseline || baseline.sessionId !== uiSessionId) {
			registeredArtifactsBaselineRef.current = { sessionId: uiSessionId, keys: new Set(registered.map(keyOf)), settled: !artifactListUnsettled };
			return;
		}
		if (!baseline.settled) {
			for (const file of registered) baseline.keys.add(keyOf(file));
			baseline.settled = !artifactListUnsettled;
			return;
		}
		const openPath = openArtifactPath(uiSessionId);
		// A rename keeps its id; a file without one counts as known under an old path.
		const added = registered.filter(
			(file) => file.path !== openPath && !baseline.keys.has(keyOf(file)) && !(file.previousPaths ?? []).some((previous) => baseline.keys.has(previous)),
		);
		for (const file of registered) baseline.keys.add(keyOf(file));
		if (added.length === 0 || terminated) return;
		const { inspectorSessions } = useUiStore.getState();
		const inspector = inspectorSessions[uiSessionId];
		const view = shownInspectorView(inspectorSessions, uiSessionId);
		const busy = fullscreenArtifactOpen || filesPoppedOut || (browserPoppedOut && hasBrowserContent)
			|| Boolean(inspector?.isOpen && (view === "files" || (isBrowserInspectorView(view) && hasBrowserContent)));
		const newest = added.reduce((latest, file) => ((Date.parse(file.updatedAt) || 0) > (Date.parse(latest.updatedAt) || 0) ? file : latest));
		// The panel keeps its view while closed, so one closed on anything but Summary stays closed.
		const keptView = inspector?.isOpen ? view : inspector?.view ?? "summary";
		const panelInUse = openPath !== undefined
			|| (keptView === "artifacts" ? !inspector?.isOpen : isBrowserInspectorView(keptView) ? hasBrowserContent : keptView !== "summary");
		if (busy || panelInUse) {
			setArtifactsUnseen(uiSessionId, true);
			// The badge sits on the rail, which a maximized Browser covers and a
			// screen reader does not announce; the toast stays above overlays and
			// is a polite status. One per session, so a burst of screenshots
			// replaces it rather than stacking.
			showGlobalToast(t("artifacts.newArtifact", { name: artifactTitle(newest.name) }), undefined, {
				tone: "info",
				dedupeKey: `artifact-registered:${uiSessionId}`,
				action: { label: t("artifacts.openNew"), run: () => handleOpenArtifact({ path: newest.path }) },
			});
			return;
		}
		handleOpenArtifact({ path: newest.path });
	}, [artifactFiles, browserPoppedOut, filesPoppedOut, fullscreenArtifactOpen, handleOpenArtifact, hasBrowserContent, artifactListUnsettled, hasInspector, setArtifactsUnseen, showGlobalToast, t, terminated, uiSessionId]);

	// The toast's Open writes this session's inspector state through its own
	// closure, so it must not outlive the session it was raised for.
	useEffect(() => () => {
		const dedupeKey = `artifact-registered:${uiSessionId}`;
		const { dismissGlobalToast, globalToasts } = useUiStore.getState();
		for (const toast of globalToasts) if (toast.dedupeKey === dedupeKey) dismissGlobalToast(toast.nonce);
	}, [uiSessionId]);

	// A file written moments ago, or one past the artifact list cap, is not in
	// the cached session, and the Files inspector can only show listed
	// artifacts. Refresh once before deciding it cannot be opened.
	const revealResolvedArtifact = useCallback(
		async (path: string) => {
			const listed = (artifacts: SessionArtifact[] | undefined) => artifactAtPath(artifacts, path) !== undefined;
			if (!listed(session?.artifactFiles)) {
				await refreshWorkspaces();
				const refreshed = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId))
					?.flatMap((workspace) => workspace.sessions)
					.find((candidate) => candidate.id === sessionId);
				if (!listed(refreshed?.artifactFiles)) return false;
			}
			handleOpenArtifact({ path });
			return true;
		},
		[handleOpenArtifact, hostId, queryClient, refreshWorkspaces, session?.artifactFiles, sessionId],
	);

	const activeSessionKeyRef = useRef<string | null>(null);
	useLayoutEffect(() => {
		activeSessionKeyRef.current = `${hostId ?? ""}:${sessionId}`;
		return () => {
			activeSessionKeyRef.current = null;
		};
	}, [hostId, sessionId]);

	const canOpenLocalDesktopFile = !hostId && !session?.cloud && Boolean(window.ao?.localFile);

	const openLocalDesktopFile = useCallback(
		async (reference: string, options: FileOpenOptions | undefined, originKey: string, toastOnError = true): Promise<boolean> => {
			try {
				const inspected = await aoBridge.localFile.inspect({ sessionId, path: reference });
				if (activeSessionKeyRef.current !== originKey) return true;
				if (inspected.kind === "media" || (inspected.kind === "text" && !inspected.truncated)) {
					queryClient.setQueryData(
						sessionLocalFileQueryKey(sessionId, inspected.path),
						localFileDetailFromInspect(sessionId, inspected),
					);
					openCenterFile(inspected.path, { ...options, mode: "file", source: { kind: "local" } });
					return true;
				}
				await openLocalFileInDefaultApp({ sessionId, path: inspected.path });
				return true;
			} catch (error) {
				if (activeSessionKeyRef.current !== originKey) return true;
				if (toastOnError) {
					showGlobalToast(
						t("files.error.loadFile"),
						error instanceof Error && error.message.trim() ? error.message : reference,
						"error",
					);
				}
				return false;
			}
		},
		[openCenterFile, queryClient, sessionId, showGlobalToast, t],
	);

	const maybeOpenWorkspaceBinaryInDefaultApp = useCallback(
		async (relativePath: string, manifestBinary: boolean | undefined, options: FileOpenOptions | undefined, originKey: string): Promise<boolean> => {
			if (!canOpenLocalDesktopFile || options?.mode === "diff" || fileMediaKind(relativePath)) return false;
			if (manifestBinary === false && !isUnpreviewableBinaryPath(relativePath)) return false;
			if (manifestBinary === undefined && !isUnpreviewableBinaryPath(relativePath) && isKnownTextFilePath(relativePath)) return false;
			try {
				const inspected = await aoBridge.localFile.inspect({ sessionId, path: relativePath });
				if (activeSessionKeyRef.current !== originKey) return true;
				if (inspected.kind === "binary" || inspected.kind === "directory") {
					await openLocalFileInDefaultApp({ sessionId, path: relativePath });
					return true;
				}
			} catch {
				if (activeSessionKeyRef.current !== originKey) return true;
				// Let the workspace file pane report missing or unreadable workspace files.
			}
			return false;
		},
		[canOpenLocalDesktopFile, sessionId],
	);

	const handleOpenFileDefault = useLatestCallback(
		async (rawPath: string) => {
			if (!canOpenLocalDesktopFile) return;
			const originKey = `${hostId ?? ""}:${sessionId}`;
			const reference = normalizeWorkspaceFileReference(rawPath);
			if (isAbsoluteFileReference(reference)) {
				await openLocalFileInDefaultApp({ sessionId, path: reference });
				return;
			}
			let target = reference;
			try {
				const data = await fetchWorkspaceFiles();
				if (activeSessionKeyRef.current !== originKey) return;
				target = matchWorkspaceFilePath(rawPath, data.files ?? []);
			} catch {
				if (activeSessionKeyRef.current !== originKey) return;
				// Fall back to opening the relative reference directly; openLocalFileInDefaultApp reports errors.
			}
			await openLocalFileInDefaultApp({ sessionId, path: target });
		},
	);

	// Only links and review actions call these, never a render: a permanent
	// identity keeps the memoized inspector and chat links from redrawing each
	// time SessionView does.
	const revealResolvedWorkspaceFile = useLatestCallback(
		async (rawPath: string, options?: FileOpenOptions) => {
			const originKey = `${hostId ?? ""}:${sessionId}`;
			const reference = normalizeWorkspaceFileReference(rawPath);
			if (!isAbsoluteFileReference(reference)) {
				const data = await fetchWorkspaceFiles();
				if (activeSessionKeyRef.current !== originKey) return;
				const matched = matchWorkspaceFilePath(rawPath, data.files ?? []);
				const manifestEntry = data.files?.find((entry) => entry.path === matched);
				if (await maybeOpenWorkspaceBinaryInDefaultApp(matched, manifestEntry?.binary, options, originKey)) return;
				if (activeSessionKeyRef.current !== originKey) return;
				openCenterFile(matched, options);
				return;
			}
			// The renderer is never told where a session's worktree lives, so the
			// daemon decides which root an absolute path belongs to.
			const resolved = await resolveSessionWorkspacePath(sessionId, reference, hostId);
			if (activeSessionKeyRef.current !== originKey) return;
			if (resolved?.kind === "workspace") {
				const cachedFiles = queryClient.getQueryData<WorkspaceFilesResponse>(
					sessionWorkspaceFilesQueryOptions(sessionId, t("files.error.loadWorkspace"), filesHostId).queryKey,
				)?.files;
				const manifestEntry = cachedFiles?.find((entry) => entry.path === resolved.path);
				if (await maybeOpenWorkspaceBinaryInDefaultApp(resolved.path, manifestEntry?.binary, options, originKey)) return;
				if (activeSessionKeyRef.current !== originKey) return;
				openCenterFile(resolved.path, options);
				return;
			}
			if (resolved?.kind === "memory") {
				openCenterFile(resolved.path, { ...options, mode: "file", source: { kind: "memory", rootId: resolved.rootId } });
				return;
			}
			if (resolved?.kind === "artifact" && await revealResolvedArtifact(resolved.path)) return;
			if (activeSessionKeyRef.current !== originKey) return;
			if (resolved?.kind === "artifact" && canOpenLocalDesktopFile && await openLocalDesktopFile(reference, options, originKey, false)) return;
			if (activeSessionKeyRef.current !== originKey) return;
			if (resolved?.kind === "outside") {
				if (canOpenLocalDesktopFile) {
					await openLocalDesktopFile(reference, options, originKey);
					return;
				}
				// Remote/cloud/web clients cannot read arbitrary paths off the host.
				showGlobalToast(t("files.error.outsideWorkspace"), reference);
				return;
			}
			// The daemon could not say. Nothing shows the path belongs here, so open
			// it as written and let the file pane say so, rather than a workspace
			// file that happens to share its name.
			openCenterFile(reference, options);
		},
	);

	const sessionForPrewarmRef = useRef(session);
	sessionForPrewarmRef.current = session;
	const sessionArtifactFiles = session?.artifactFiles;
	const sessionOutputType = session?.outputType;
	useEffect(() => {
		if (!sessionArtifactFiles?.length) return;
		warmSessionArtifactPreviews(sessionForPrewarmRef.current, queryClient, hostId);
	}, [hostId, queryClient, session?.id, sessionArtifactFiles, sessionOutputType]);

	const handleOpenFiles = useCallback(() => {
		markFileViewerPerformance("files-click");
		// Opens on the checked-out branch's default review: its uncommitted
		// changes, or its commits when the worktree is clean.
		resetFilesSelection(uiSessionId);
		prepareFilesInspector();
		void queryClient.prefetchQuery(sessionWorkspaceFilesQueryOptions(sessionId, t("files.error.loadWorkspace"), filesHostId));
	}, [filesHostId, prepareFilesInspector, queryClient, resetFilesSelection, sessionId, t, uiSessionId]);

	const handleOpenReviewFile = useCallback(
		(target: { line?: number; path: string; source?: FilesSource }) => {
			// A Cloud session's files are not in this machine's workspace manifest.
			if (session?.cloud) openCenterFile(target.path, { line: target.line, mode: "diff", source: target.source });
			else void revealResolvedWorkspaceFile(target.path, { line: target.line, mode: "diff" });
		},
		[openCenterFile, revealResolvedWorkspaceFile, session?.cloud],
	);

	// A review thread the Files review should bring into view, until it has.
	const [diffThreadRequest, setDiffThreadRequest] = useState<{ sessionId: string; threadId: string; key: number; path: string; line?: number }>();
	// The file and line of each request, so one the review can't show still opens there.
	const threadRequestTargets = useRef(new Map<number, { line?: number; path: string }>());
	const setFilesSelection = useUiStore((state) => state.setFilesSelection);
	const handleViewThreadInDiff = useLatestCallback(
		(target: { line?: number; path: string; threadId?: string; source?: FilesSource }) => {
			const { threadId } = target;
			// Cloud's Files view takes no thread request: its threads open on the file's diff.
			if (session?.cloud || !threadId) {
				handleOpenReviewFile(target);
				return;
			}
			setFilesSelection(uiSessionId, { branch: { kind: "checked_out" }, changes: { kind: "commits", shas: [] } });
			prepareFilesInspector();
			setDiffThreadRequest((current) => {
				const key = (current?.key ?? 0) + 1;
				threadRequestTargets.current.set(key, { path: target.path, line: target.line });
				for (const old of threadRequestTargets.current.keys()) if (old < key - 10) threadRequestTargets.current.delete(old);
				return { sessionId: uiSessionId, threadId, key, path: target.path, line: target.line };
			});
		},
	);
	const shownThreadRequest = diffThreadRequest?.sessionId === uiSessionId ? diffThreadRequest : undefined;
	const handleThreadRequestHandled = useCallback(() => setDiffThreadRequest((current) => (current ? { ...current, sessionId: "" } : current)), []);
	// Taken once: the docked and popped-out reviews may both report the same request.
	const handleThreadRequestMissed = useCallback((key: number) => {
		const target = threadRequestTargets.current.get(key);
		threadRequestTargets.current.delete(key);
		if (target) handleOpenReviewFile(target);
	}, [handleOpenReviewFile]);

	const handleOpenFile = useCallback(
		(path: string, line?: number) => {
			void revealResolvedWorkspaceFile(path, { line, mode: "file" });
		},
		[revealResolvedWorkspaceFile],
	);

	const tabChatPaneProps = (chat: WorkspaceSession) => ({
		tabChat: true,
		assetBaseUrl: remoteBase,
		onOpenFile: handleOpenFile,
		onOpenLinkInBrowser: browserView.openLink,
		onOpenTerminal: CHAT_ONLY_AGENTS.has(chat.provider) ? undefined : () => {
			if (groupContaining(groups, sessionPaneKey(chat.id))) closePane(sessionPaneKey(chat.id));
			else closeTabChat(chat.id);
			openShellTab(chat.provider);
		},
	});

	const handleArtifactRequestConsumed = useCallback((key: number) => {
		setArtifactRequestsBySession((current) => {
			const request = current[uiSessionId];
			if (!request || request.key !== key || !request.feedback) return current;
			return {
				...current,
				[uiSessionId]: { ...request, feedback: undefined },
			};
		});
	}, [uiSessionId]);
	useEffect(() => {
		if (!workspaceFileOpenRequest || !session) return;
		if (sessionUiKey(workspaceFileOpenRequest.sessionId, workspaceFileOpenRequest.hostId) !== uiSessionId) return;
		const { line, nonce, path, source } = workspaceFileOpenRequest;
		if (source === "artifact") {
			handleOpenArtifact({ path });
		} else if (session.cloud) {
			prepareFilesInspector();
			openCenterFile(path, { mode: "file" });
		} else {
			handleOpenFile(path, line);
		}
		clearWorkspaceFileOpenRequest(nonce);
	}, [
		clearWorkspaceFileOpenRequest,
		handleOpenArtifact,
		handleOpenFile,
		openCenterFile,
		prepareFilesInspector,
		session,
		uiSessionId,
		workspaceFileOpenRequest,
	]);

	const handleToggleFilesPopOut = useCallback(
		(next: boolean) => {
			if (next) setBrowserPopOutState({ sessionId, phase: "docked" });
			setFilesPoppedOut(next);
			transitionInspectorView("files");
			setInspectorOpenForSession(uiSessionId, true);
		},
		[sessionId, uiSessionId, setInspectorOpenForSession, transitionInspectorView],
	);

	const handleToggleBrowserPopOut = useCallback(
		(next: boolean) => {
			if (next) setFilesPoppedOut(false);
			setBrowserPopOutState((current) => {
				if (next) {
					if (current.sessionId === sessionId && current.phase !== "docked") return current;
					return { sessionId, phase: "mounting" };
				}
				if (current.sessionId !== sessionId || current.phase === "docked") return current;
				return { sessionId, phase: "docked" };
			});
		},
		[sessionId],
	);

	useEffect(() => {
		if (!hasInspector) return;
		const current = useUiStore.getState().inspectorSessions[uiSessionId];
		if (browserOnly) {
			if (terminated && current?.browserUnseen) setBrowserUnseen(uiSessionId, false);
			return;
		}
		if (!hasBrowserContent) {
			if (current?.browserContentRevealed) setBrowserContentRevealed(uiSessionId, false);
			else if (current?.browserUnseen) setBrowserUnseen(uiSessionId, false);
			return;
		}
		if (current?.browserContentRevealed) return;
		setBrowserContentRevealed(uiSessionId, true);
	}, [
		hasBrowserContent,
		browserOnly,
		hasInspector,
		previewRevision,
		uiSessionId,
		setBrowserContentRevealed,
		setBrowserUnseen,
		terminated,
	]);

	const revealSubagentsPanel = useCallback(() => {
		transitionInspectorView("subagents");
		setInspectorOpenForSession(uiSessionId, true);
	}, [setInspectorOpenForSession, transitionInspectorView, uiSessionId]);

	const revealBrowserPanel = useCallback(() => {
		setBrowserContentRevealed(uiSessionId, true);
		setBrowserUnseen(uiSessionId, false);
		if (browserIsVisible(uiSessionId, browserPoppedOut)) return;
		setFilesPoppedOut(false);
		transitionInspectorView("browser");
		setInspectorOpenForSession(uiSessionId, true);
	}, [browserPoppedOut, uiSessionId, setBrowserContentRevealed, setBrowserUnseen, transitionInspectorView, setInspectorOpenForSession]);

	useEffect(() => {
		if (!hasInspector) return;
		const previewKey = previewRevealKey(previewUrl, previewRevision);
		const baseline = previewBaselineRef.current;
		if (!baseline || baseline.sessionId !== uiSessionId) {
			previewBaselineRef.current = { sessionId: uiSessionId, key: previewKey };
			return;
		}
		if (baseline.key === previewKey) return;
		previewBaselineRef.current = { sessionId: uiSessionId, key: previewKey };
		if (!previewKey || terminated) return;
		// Only the routed session mounts SessionView. A new explicit preview
		// reveals its panel; entering a session with an existing target does not.
		revealBrowserPanel();
	}, [
		hasInspector,
		previewRevision,
		previewUrl,
		uiSessionId,
		terminated,
		revealBrowserPanel,
	]);

	const isBrowserVisibleNow = useCallback(
		() => browserIsVisible(uiSessionId, browserPoppedOut),
		[browserPoppedOut, uiSessionId],
	);
	const handlePassiveBrowserActivity = useCallback(() => {
		// Passive activity only badges Browser, including an orchestrator's.
		if (browserOnly && !useUiStore.getState().inspectorSessions[uiSessionId]?.browserContentRevealed) {
			setBrowserContentRevealed(uiSessionId, true);
		}
	}, [browserOnly, setBrowserContentRevealed, uiSessionId]);
	useBrowserActivityReveal({
		enabled: hasInspector && !terminated,
		clearUnseenOnVisible: hasInspector,
		uiSessionId,
		viewId: browserView.viewId,
		agentBrowserActive: browserView.agentBrowserActive,
		agentBrowserActivity: browserView.agentBrowserActivity,
		lastUserMessageAt: session?.lastUserMessageAt,
		browserVisible: browserPoppedOut || (browserInspectorOpen && isBrowserInspectorView(inspectorView)),
		isBrowserVisible: isBrowserVisibleNow,
		onReveal: revealBrowserPanel,
		onPassiveActivity: handlePassiveBrowserActivity,
	});

	// A cloud or remote-host session's browser is not this app's panel to hand over.
	const browserHandoff = useMemo(
		() =>
			hasInspector && !terminated && !hostId && !session?.cloud ? (
				<ComposerBrowserControl
					viewId={browserView.viewId}
					personControl={browserView.agentBrowserActivity?.personControl}
					onReveal={revealBrowserPanel}
				/>
			) : null,
		[hasInspector, terminated, hostId, session?.cloud, browserView.viewId, browserView.agentBrowserActivity?.personControl, revealBrowserPanel],
	);

	const navigate = useNavigate();
	const terminateSession = useTerminateSession();
	const [quickDetailsArchiveOpen, setQuickDetailsArchiveOpen] = useState(false);
	useEffect(() => {
		setQuickDetailsArchiveOpen(false);
	}, [uiSessionId]);

	const [canDockQuickDetails, setCanDockQuickDetails] = useState(() =>
		typeof window !== "undefined" ? window.innerWidth >= QUICK_DETAILS_DOCK_MIN_WIDTH_PX + 240 : true,
	);
	useEffect(() => {
		const split = sessionSplitRef.current;
		if (!split) return;
		const applyWidth = (width: number) => {
			if (width > 0) {
				setCanDockQuickDetails(width >= QUICK_DETAILS_DOCK_MIN_WIDTH_PX);
			}
		};
		const update = () => applyWidth(split.clientWidth);
		update();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			const width = entries[0]?.contentRect.width ?? split.clientWidth;
			applyWidth(width);
		});
		observer.observe(split);
		return () => {
			observer.disconnect();
		};
	}, [hasInspector]);
	// Signal `.center-panel-surface` that this session view clips its own rounded
	// body below the topbar via GPU `border-radius` + `overflow: clip`, so CSS
	// can skip the full-viewport 7-gradient `-webkit-mask`. Only while this view
	// is actually visible (not covered by Settings or a starting chat).
	const hasSession = Boolean(session);
	useLayoutEffect(() => {
		const surface = sessionSplitRef.current?.closest(".center-panel-surface");
		if (!surface || !mainViewVisible) return;
		surface.setAttribute("data-native-rounded-body", "");
		return () => surface.removeAttribute("data-native-rounded-body");
	}, [mainViewVisible, hasSession]);
	// A new chat hands over to this view with Quick Details already on, and the
	// card (in the rail, which waits for the session's record) would appear all at
	// once. For a session the new chat page marked, or one whose record arrives
	// while this view is open, the card is held closed for its first frames, so it
	// slides in as a toggle does, with the chat making room in step. A switch to a
	// loaded session still shows it in place.
	const quickDetailsEntryWanted = !session || quickDetailsEntryPending(uiSessionId);
	const [quickDetailsEntry, setQuickDetailsEntry] = useState<{ id: string; arrived: boolean } | null>(() =>
		quickDetailsEntryWanted ? { id: uiSessionId, arrived: Boolean(session) } : null);
	if (quickDetailsEntryWanted && quickDetailsEntry?.id !== uiSessionId) setQuickDetailsEntry({ id: uiSessionId, arrived: Boolean(session) });
	if (session && quickDetailsEntry?.id === uiSessionId && !quickDetailsEntry.arrived) setQuickDetailsEntry({ id: uiSessionId, arrived: true });
	if (!quickDetailsEntryWanted && quickDetailsEntry && quickDetailsEntry.id !== uiSessionId) setQuickDetailsEntry(null);
	useEffect(() => {
		if (!quickDetailsEntry?.arrived) return;
		// The closed card paints first, so the slide has a start. The session's first
		// render keeps the main thread busy for a few hundred ms, and a slide begun
		// in it froze halfway with the chat's padding jumping after; so it opens once
		// that work settles, or after half a second at most.
		const { id } = quickDetailsEntry;
		let idle = 0;
		let frame = requestAnimationFrame(() => {
			const open = () => {
				frame = requestAnimationFrame(() => {
					clearQuickDetailsEntry(id);
					setQuickDetailsEntry(null);
				});
			};
			if (typeof requestIdleCallback === "function") idle = requestIdleCallback(open, { timeout: 500 });
			else open();
		});
		return () => {
			cancelAnimationFrame(frame);
			if (idle && typeof cancelIdleCallback === "function") cancelIdleCallback(idle);
		};
	}, [quickDetailsEntry]);
	const quickDetailsEntering = quickDetailsEntry?.id === uiSessionId;
	useEffect(() => {
		if (floatingDetailsSession && (canDockQuickDetails || !quickDetailsShown || !floatingDetailsOpen)) setFloatingDetailsSession(undefined);
	}, [canDockQuickDetails, floatingDetailsOpen, floatingDetailsSession, quickDetailsShown]);
	const quickDetailsOffered = Boolean(session) && !session?.cloudOrigin;
	const isQuickDetailsVisible = quickDetailsOffered && quickDetailsShown && (canDockQuickDetails || floatingDetailsOpen) && !quickDetailsEntering;

	const handleToggleQuickDetails = useCallback(() => {
		if (canDockQuickDetails) toggleQuickDetails(uiSessionId, { closeInspector: true });
		else setFloatingDetailsSession((current) => current === uiSessionId ? undefined : uiSessionId);
	}, [canDockQuickDetails, toggleQuickDetails, uiSessionId]);

	const handleCloseQuickDetails = useCallback(() => {
		if (canDockQuickDetails) setQuickDetailsOpen(false);
		else setFloatingDetailsSession(undefined);
	}, [canDockQuickDetails, setQuickDetailsOpen]);

	const handleOpenQuickDetailsInspectorView = useCallback(
		(view: InspectorView) => {
			if (view === "files" && !browserOnly) {
				handleOpenFiles();
				return;
			}
			if (isBrowserInspectorView(view)) setBrowserContentRevealed(uiSessionId, true);
			transitionInspectorView(view);
			setInspectorOpenForSession(uiSessionId, true);
		},
		[
			browserOnly,
			handleOpenFiles,
			setBrowserContentRevealed,
			setInspectorOpenForSession,
			transitionInspectorView,
			uiSessionId,
		],
	);

	const handleQuickDetailsArchiveConfirm = useCallback(
		({ deleteArtifacts }: SessionArchiveChoice) => {
			setQuickDetailsArchiveOpen(false);
			if (!session) return;
			const allWorkspaces = hostId
				? (queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? [])
				: workspaces;
			const fullWorkspace = allWorkspaces.find(
				(workspace) =>
					workspace.id === session.workspaceId &&
					(!session.cloud?.orgId || workspace.cloudOrgId === session.cloud.orgId),
			);
			terminateSession.mutate({ ...session, deleteArtifacts });
			const nextRoute = resolveNextNavigationAfterSessionKill(fullWorkspace, session.id);
			if (nextRoute.target === "session") {
				void navigate(sessionNavigateTarget(session.workspaceId, nextRoute.sessionId, hostId));
				return;
			}
			if (session.workspaceId === STANDALONE_WORKSPACE_ID || (fullWorkspace && isScratchpadWorkspace(fullWorkspace))) {
				void navigate({ to: "/" });
				return;
			}
			void navigate(projectNavigateTarget(session.workspaceId, hostId));
		},
		[hostId, navigate, queryClient, session, terminateSession, workspaces],
	);

	// Computer use: each run of calls that starts while this session is on
	// screen (its first step, or one after COMPUTER_USE_RUN_GAP_MS of quiet)
	// shows a live preview under Quick Details, until the run ends or the user
	// dismisses it; it opens the tab. Every step badges the tab while it is not visible.
	// quiet: the run had no step for COMPUTER_USE_RUN_GAP_MS; a late step of the same run clears it.
	const [computerUsePreview, setComputerUsePreview] = useState<{ sessionId: string; dismissed: boolean; quiet: boolean } | null>(null);
	const computerUseSessionId = localComputerUseSessionId(session, hostId);
	const computerUsePreviewShown = hasInspector && computerUseSessionId !== undefined && mainViewVisible && !terminated &&
		!computerUseInspectorOpen && panelTabView(activePRUrl) !== "computerUse" &&
		computerUsePreview?.sessionId === uiSessionId && !computerUsePreview.dismissed && !computerUsePreview.quiet;
	const { settings: computerUseSettings } = useSettings(undefined, computerUseSessionId !== undefined);
	// Calls also come while computer use runs on another computer, even with it
	// off here or no Cua Driver on this one.
	const computerUseRunsElsewhere = useComputerUseRunsElsewhere(computerUseSessionId !== undefined);
	const computerUseTimeline = useComputerUseTimeline(computerUseSessionId, {
		live: pollsComputerUseTimeline(session, computerUseSettings?.computerUse === true || computerUseRunsElsewhere),
		open: computerUseInspectorOpen || computerUsePreviewShown,
	});
	const latestComputerUseStep = computerUseTimeline.data?.at(-1)?.id ?? null;
	const latestComputerUseAt = computerUseTimeline.data?.at(-1)?.at;
	// One visit to this session: steps made before it came on screen are
	// history; steps made after are news, even when they land in the visit's
	// first read. Reset on every session switch, before any read is checked.
	// lastAt is the newest step's time this visit has read, so a run's next
	// step is not taken for a run start once the window drops the step before it.
	const computerUseVisitRef = useRef<{ sessionId: string; enteredAt: number; seen: string | null; lastAt: number | null } | null>(
		null,
	);
	useEffect(() => {
		computerUseVisitRef.current = { sessionId: uiSessionId, enteredAt: Date.now(), seen: null, lastAt: null };
		setComputerUsePreview(null);
	}, [uiSessionId]);
	useEffect(() => {
		if (!hasInspector || !computerUseTimeline.isSuccess) return;
		const visit = computerUseVisitRef.current;
		if (!visit || visit.sessionId !== uiSessionId || latestComputerUseStep === visit.seen) return;
		const previousSeen = visit.seen;
		visit.seen = latestComputerUseStep;
		const entries = computerUseTimeline.data ?? [];
		const latest = entries.at(-1);
		const previousAt = visit.lastAt;
		visit.lastAt = latest ? Date.parse(latest.at) : previousAt;
		if (!latest || Date.parse(latest.at) < visit.enteredAt || terminated) return;
		// The steps that are news: after the last one seen, made on this visit.
		const seenIndex = previousSeen === null ? -1 : entries.findIndex((entry) => entry.id === previousSeen);
		const fresh = entries
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry, index }) => index > seenIndex && Date.parse(entry.at) >= visit.enteredAt);
		// A run starts with a step that has no step before it, or only one
		// longer ago than the gap. The window's first step falls back to the
		// newest step an earlier read showed.
		const runStarted = fresh.some(({ entry, index }) => {
			const beforeAt = index > 0 ? Date.parse(entries[index - 1].at) : previousAt;
			return beforeAt === null || Date.parse(entry.at) - beforeAt >= COMPUTER_USE_RUN_GAP_MS;
		});
		setComputerUsePreview((current) =>
			runStarted ? { sessionId: uiSessionId, dismissed: false, quiet: false } : current?.quiet ? { ...current, quiet: false } : current,
		);
		const inspector = useUiStore.getState().inspectorSessions;
		if (!(inspectorIsOpen(inspector, uiSessionId) && shownInspectorView(inspector, uiSessionId) === "computerUse")) {
			setComputerUseUnseen(uiSessionId, true);
		}
	}, [
		computerUseTimeline.data,
		computerUseTimeline.isSuccess,
		hasInspector,
		latestComputerUseStep,
		setComputerUseUnseen,
		terminated,
		uiSessionId,
	]);
	// The run ends after COMPUTER_USE_RUN_GAP_MS with no new step.
	useEffect(() => {
		if (!computerUsePreview || computerUsePreview.quiet || !latestComputerUseAt) return;
		const timer = window.setTimeout(
			() => setComputerUsePreview((current) => current && { ...current, quiet: true }),
			Math.max(0, Date.parse(latestComputerUseAt) + COMPUTER_USE_RUN_GAP_MS - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [computerUsePreview, latestComputerUseAt]);
	const handleOpenComputerUsePreview = useCallback(() => {
		// A maximized Browser or Files would hide the tab it opens.
		setBrowserPopOutState({ sessionId, phase: "docked" });
		setFilesPoppedOut(false);
		transitionInspectorView("computerUse");
		setInspectorOpenForSession(uiSessionId, true);
	}, [sessionId, setInspectorOpenForSession, transitionInspectorView, uiSessionId]);
	const handleDismissComputerUsePreview = useCallback(() => {
		setComputerUsePreview((current) => current && { ...current, dismissed: true });
	}, []);
	// Reopening the inspector while parked on Computer Use also clears its badge.
	useEffect(() => {
		if (hasInspector && computerUseInspectorOpen) setComputerUseUnseen(uiSessionId, false);
	}, [computerUseInspectorOpen, hasInspector, setComputerUseUnseen, uiSessionId]);

	const handleToggleInspector = useCallback(() => {
		if (browserOnly && isBrowserInspectorView(inspectorView)) setBrowserContentRevealed(uiSessionId, true);
		toggleInspector(uiSessionId);
	}, [browserOnly, inspectorView, uiSessionId, toggleInspector, setBrowserContentRevealed]);

	// Keyboard commands scoped to the session on screen. The main process matches
	// the chord (see main/app-shortcuts.ts), so these also work from xterm and the
	// native Browser view.
	useSessionShortcut("toggle-inspector", handleToggleInspector, hasInspector);
	useSessionMenuAvailable("toggle-inspector", hasInspector);
	useSessionMenuAvailable("new-shell-terminal", Boolean(session) && !isOrchestrator);
	useSessionShortcut(
		"toggle-diff",
		() => {
			if (browserOnly) return;
			const showingDiff =
				inspectorIsOpen(useUiStore.getState().inspectorSessions, uiSessionId) &&
				inspectorView === "files" &&
				(useUiStore.getState().inspectorSessions[uiSessionId]?.filesChangedOnly ?? true);
			if (showingDiff) {
				setInspectorOpenForSession(uiSessionId, false);
				return;
			}
			prepareFilesInspector();
		},
		hasInspector,
	);
	useSessionShortcut(
		"toggle-terminal",
		() => {
			if (terminalTarget.kind === "shell") {
				selectSessionTerminal();
				focusAfterPaint("[aria-label='Message the agent']");
				return;
			}
			const shell = shellTerminals[shellTerminals.length - 1];
			if (!shell && !isOrchestrator) {
				addShellTerminal();
				return;
			}
			if (shell) selectShellTerminal(shell.handleId);
			focusAfterPaint(".xterm-helper-textarea");
		},
		hasInspector,
	);
	useSessionShortcut(
		"reopen-closed-tab",
		() => {
			// Working in the right sidebar, it reopens the sidebar's last closed tab.
			if (tabShortcutsTargetInspector()) return;
			const path = closedFilePathsRef.current[uiSessionId]?.pop();
			if (path) {const request=centerFileRequestsBySession[uiSessionId]?.[path];openCenterFile(request?.path ?? path, { ...request, editing:false, mode: "file" });}
		},
		hasInspector,
	);
	useSessionShortcut(
		"copy-session-path",
		() => {
			if (!session || session.cloud || hostId) return;
			aoBridge.editorHandoff.copyWorkspacePath(sessionId).then(
				() => showGlobalToast(t("shortcut.sessionPathCopied")),
				(error: unknown) =>
					showGlobalToast(t("shortcut.sessionPathCopyFailed"), error instanceof Error ? error.message : undefined, "error"),
			);
		},
		hasInspector,
	);
	// In a split, the focused pane's composer: another session's pane has its own.
	useSessionShortcut("model-picker", () => {
		const split = shownPaneKeysRef.current.length > 0;
		const pane = split ? [...(splitScreenRef.current?.querySelectorAll<HTMLElement>("[data-split-pane]") ?? [])].find((candidate) => candidate.dataset.splitPane === focusedPaneKeyRef.current) : undefined;
		openComposerModelPicker(pane ?? document);
	}, hasInspector);
	useSessionShortcut("dictate", toggleComposerDictation, hasInspector);

	// Leaving a session drops its in-flight width transition;
	// the rail's host calls this when it restores another session's layout.
	const resetInspectorWorkspaceResize = useCallback(() => {
		if (workspaceResizeTimerRef.current !== null) window.clearTimeout(workspaceResizeTimerRef.current);
		workspaceResizeTimerRef.current = null;
		sessionSplitRef.current?.removeAttribute("data-workspace-resizing");
	}, []);
	const chatSession = useStableSessionForChat(session);
	const handleOpenReviewerChat = useLatestCallback((target: { reviewId: string }) => selectReviewerChat(target.reviewId));
	const chatInterfaceSwitch = useMemo(
		() => ({ control: interfaceUi.switchControl, errorNotice: interfaceUi.switchErrorNotice }),
		[interfaceUi.switchControl, interfaceUi.switchErrorNotice],
	);
	const handleOpenFileAnnotation = useLatestCallback(
		(
			reference: Parameters<NonNullable<Parameters<typeof SessionChatSurface>[0]["onOpenFileAnnotation"]>>[0],
			resolution: Parameters<NonNullable<Parameters<typeof SessionChatSurface>[0]["onOpenFileAnnotation"]>>[1],
		) => {
			if (reference.sessionId !== sessionId || resolution.state === "unavailable") return;
			const path = resolution.path ?? reference.path;
			const source: NonNullable<FileOpenOptions["source"]> = reference.source.kind === "pull_request"
				? { kind: "pull_request", number: reference.source.number!, url: reference.source.url ?? "", label: `PR #${reference.source.number}`, snapshot: reference.source.snapshot }
				: reference.source.kind === "artifact"
				? { kind: "artifact", rawUrl: `${hostId ? baseUrlForHost(hostId) : getApiBaseUrl()}/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-files/${path.split("/").map(encodeURIComponent).join("/")}?raw=true` }
				: { kind: "workspace" };
			openCenterFile(path, {
				source,
				previousPath: reference.previousPath,
				commitSha: reference.commitSha,
				scope: reference.scope as FileOpenOptions["scope"],
				mode: isFileViewCapture(reference) ? "file" : "diff",
				annotationRange: fileAnnotationRange(reference, resolution),
			});
		},
	);
	if (!session && hostId && refusingHost) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background" data-testid="session-missing">
				<PageTopbar />
				<HostReconnectingEmpty hostId={hostId} description={t("remote.chatOpensOnReconnect")} />
			</div>
		);
	}
	// A Cloud tab may arrive before the paginated workspace cache contains its
	// row. Keep the session surface (and its switch control) mounted while the
	// direct control-plane lookup is in flight; only show "not found" after
	// both sources have settled.
	// A session that just moved here is missing from the list read before it arrived; wait for the first read after that.
	const remoteListSettled = !remoteSessionQuery.isFetching || remoteSessionQuery.isFetchedAfterMount;
	if (!session && (hostId ? !remoteSessionQuery.isLoading && remoteListSettled : !workspaceQuery.isLoading && !workspaceSessionQuery.isLoading && !cloudSessionResolving)) {
		const remoteError = hostId ? t(remoteCode === "BAD_PASSWORD" ? "remote.hostUnauthorized"
			: remoteCode === "HOST_API_INCOMPATIBLE" ? "remote.hostIncompatible"
			: hostUnreachable
				? "remote.hostOffline" : remoteSessionQuery.isError ? "remote.loadSessionFailed" : "session.notFound")
			: savedRow === "unreachable" ? t("cloudError.unreachable") : savedRow === "unread" ? t("shell.couldNotLoadProjects") : undefined;
		// A shared session's route names no organization, and once its sharing
		// ends it is gone from the shared list too: it reads as shared because
		// the list showed it earlier in this run.
		const routeError = cloudRouteSession.error;
		const noLongerShared = !hostId && (
			sessionWasSharedWithYou(cloudCpBaseUrl, cloudCpUserId, sessionId) ||
			(Boolean(routeCloudOrgId) && (
				(ownCloudOrg !== undefined && routeCloudOrgId !== ownCloudOrg.id) ||
				(routeError instanceof CloudCpError && routeError.status === 403)
			))
		);
		if (savedRow === "gone") return <SavedRowGone sessionId={sessionId} message={t(noLongerShared ? "session.noLongerShared" : "session.notFound")} />;
		return (
			<div className="flex h-full min-h-0 flex-col bg-background" data-testid="session-missing">
				<PageTopbar />
				<div className="grid min-h-0 flex-1 place-items-center p-6 text-center font-mono text-xs text-passive" role={remoteError ? "alert" : undefined}>
					{remoteError ?? t(noLongerShared ? "session.noLongerShared" : "session.notFound")}
				</div>
			</div>
		);
	}

	const view = (
		<div className="relative flex h-full min-h-0 flex-col bg-background text-foreground" data-testid="session-detail">
			{/* Opening a cloud session reads the mentions it raised for this person, while its conversation is in front (no file or other tab over it). */}
			{session?.cloud && !hostId ? (
				<CloudSessionNotificationReader
					// Read only with the conversation in front: a file, PR or group tab, a
					// reviewer chat, a split without the session's pane, or maximized Files covers it.
					conversationShown={!(mainActiveFilePath || activeWorkspaceTabKey || mainReviewerChatId || sessionPaneHidden || activePRUrl || filesPoppedOut)}
					orgId={session.cloud.orgId}
					sessionId={session.id}
				/>
			) : session && !session.cloud && notificationsRevamp ? (
				<SessionNotificationReader
					// The same rule, and the agent's own terminal must be the one shown.
					conversationShown={routedTerminalTarget.kind === "worker" && !(mainActiveFilePath || activeWorkspaceTabKey || mainReviewerChatId || sessionPaneHidden || activePRUrl || filesPoppedOut)}
					hostId={hostId}
					sessionId={session.id}
				/>
			) : null}
			<DeviceRevealWatcher enabled={deviceAvailable} onReveal={revealDevice} sessionId={sessionId} terminated={terminated} uiSessionId={uiSessionId} />
			{session?.cloud && cloudDesktopAvailable ? (
				<CloudDesktopRevealWatcher
					baseUrl={cloudCpBaseUrl}
					enabled={cloudDesktopAvailable}
					onReveal={revealCloudDesktop}
					orgId={session.cloud.orgId}
					sessionId={session.id}
					terminated={terminated}
					uiSessionId={uiSessionId}
				/>
			) : null}

			{!session?.cloud && session?.mode !== "chat" && sessionAgentExited(session) && autoResume.variables === sessionId && autoResume.isError &&
				!(pendingResume && transferState.data?.pending) ? (
				<p className="px-4 py-2 text-xs text-error" role="alert">
					{apiErrorMessage(autoResume.error)}
					{pendingResume ? <Button size="sm" variant="ghost" style={noDragStyle} onClick={() => void transferState.refetch()}>{t("moveSession.retry")}</Button> : null}
				</p>
			) : null}
			<div
				className="session-split relative flex min-h-0 flex-1 overflow-hidden"
				data-testid="panel-group"
				data-workspace-mode={sizing.mode}
				id={SESSION_WORKSPACE_ID}
				ref={sessionSplitRef}
				style={
					{
						"--session-inspector-max-width": inspectorMaxWidthCss(
							sizing.maxPercent,
							sizing.chatMinWidth,
						),
						"--session-inspector-motion-duration": "var(--duration-shell)",
						"--session-inspector-motion-easing": "var(--ease-drawer)",
					} as CSSProperties
				}
			>
				<div
					className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
					data-panel=""
					id="terminal"
				>
					<div className="relative flex h-full min-h-0 flex-col" data-tab-dock-body="center" ref={centerColumnRef}>
						<SessionTopbarHost
							className="relative z-chrome flex h-toolbar w-full shrink-0 overflow-hidden"
							data-testid="session-topbar-host"
						/>
						<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden" data-slot="session-panel-body" style={{ "--quick-details-reserve": `${QUICK_DETAILS_RESERVE_PX}px` } as CSSProperties}>
						{session ? <MoveBanner session={session} /> : null}
						{session?.cloudOrigin && sessionIsActive(session) ? (
							<BannerRow icon={<CloudMark />} title={t("session.cloudOrigin.startedBy", { name: session.cloudOrigin.name, project: session.cloudOrigin.projectName })}>
								<Button size="sm" variant="secondary" onClick={() => terminateSession.mutate(session)}>{t("remote.stopSession")}</Button>
							</BannerRow>
						) : null}
						{/* Offers Orchestrator Cloud to a long local task on a low battery, and, in the
						    terminal, to an orchestrator's worker plan (Chat draws that card in the chat). */}
						{session && !session.cloud && !hostId ? <CloudSuggestionSessionBanner sessionId={session.id} terminal={session.mode !== "chat"} /> : null}
						{session && freeCloudReason ? <FreeCloudUsedDock session={session} reason={freeCloudReason} /> : null}
						<div
							className="relative flex min-h-0 flex-1 overflow-hidden"
							data-slot="session-content"
							data-session-content=""
							// A docked Quick Details card makes room below the topbar only
							// (styles.css pads this while the rail is closed; the rail trades
							// it for its own column frame by frame across a handover).
							data-quick-details-docked={hasInspector && quickDetailsWanted && canDockQuickDetails ? "" : undefined}
							// Shown with the inspector closed, in the same commit as the rail, so a
							// session switch never paints the room beside an open sidebar.
							data-quick-details-shown={isQuickDetailsVisible ? "" : undefined}
						>
							<div
								className="relative min-h-0 min-w-0 flex-1"
								data-split-group={shownGroup?.id}
								data-testid="center-split-area"
								onPointerLeave={() => markHoveredPane(null)}
								onPointerOver={(event) => markHoveredPane(event.target instanceof Element ? event.target.closest<HTMLElement>("[data-split-pane]")?.dataset.splitPane ?? null : null)}
								ref={splitScreenRef}
								style={shownLayout?.vars as CSSProperties | undefined}
							>
							{freeCloudReason ? null : isCloudPausedStage(cloudStage) ? <CloudPausedStatus stage={cloudStage} /> : chatStartingInPlace && waitingOnProvider ? <CloudPausedStatus stage="waiting_on_provider" /> : chatWaking ? <CloudPausedStatus stage="paused" /> : null}
							{coveringFailure && session?.cloud ? (
								<CloudSessionStartupError coderWorkspaceUrl={session.cloud.coderWorkspaceUrl} compute={session.cloud.compute} startupError={session.cloud.startupError} ended={terminated} orgId={session.cloud.orgId} problem={coveringFailure} sessionId={session.id} />
							) : null}
							{/* The committed mode owns the agent surface. Auxiliary shell and
							    reviewer targets remain terminal surfaces in either mode. */}
							<SplitCloseFocusedContext.Provider value={shownGroup ? closeFocusedPane : undefined}>
							<SplitHiddenTabKeysContext.Provider value={groupedKeySet}>
							<TabSplitMenuContext.Provider value={splitTabMenu}>
							<SessionTabAgentMenuContext.Provider value={sessionTabAgentMenu}>
							<div
								className={cn("min-h-0 min-w-0 overflow-hidden", (mainActiveFilePath || mainReviewerChatId || sessionPaneHidden || activePRUrl) && "invisible pointer-events-none")}
								data-split-pane={SESSION_TAB_KEY}
								inert={mainActiveFilePath || mainReviewerChatId || sessionPaneHidden || activePRUrl ? true : undefined}
								style={paneStyle(SESSION_TAB_KEY)}
							>
							<EarlyTypingSessionContext.Provider value={mainActiveFilePath || mainReviewerChatId || sessionPaneHidden || activePRUrl ? null : uiSessionId}>
							{/* Every Cloud Chat target stays on the Cloud surface: the local one
							    asks this machine's daemon, which has never heard of a Cloud
							    session and answers "session not found". */}
							{showChatSurface && session?.cloud ? (
								<ChatPROwners.Provider value={chatPROwners}>
								<CloudSessionChatSurface
									reportsRead={session.kind === "orchestrator" && !(sessionPaneHidden || activePRUrl || interfaceUi.cloudLoader || showLifecycleLoader || showCompletedLoader || coveringFailure)}
									sideChatContainer={sideChatContainer}
									onSideChatsChange={onSideChatsChange}
									onSideChatTabsChange={onSideChatTabsChange}
									controllerTransitioning={interfaceUi.controllerTransitioning}
									headerActions={sessionHeaderActions}
									newWorkDisabled={interfaceUi.newWorkDisabled}
									accountMoving={Boolean(interfaceUi.accountMoveTarget)}
									accountMoveQueues={false /* Cloud acceptance during account moves is unverified. */}
									onConversationWorkChange={interfaceUi.onConversationWorkChange}
									onOpenFiles={browserOnly ? undefined : prepareFilesInspector}
									onOpenFile={openCenterFile}
									onOpenArtifact={hasInspector ? handleOpenArtifact : undefined}
									onOpenFileAnnotation={(reference, resolution) => {
										if (reference.sessionId !== sessionId) return;
										const target = cloudFileAnnotationOpen(reference, resolution);
										if (target) openCenterFile(target.path, target.options);
									}}
									session={session}
									sessionTabAction={sessionTabActions}
									reviewerTerminal={reviewerTerminal}
									onOpenReviewerTerminal={selectReviewerTerminal}
									reviewerTarget={routedTerminalTarget.kind === "reviewer" ? routedTerminalTarget : undefined}
									onSelectChat={selectSessionTerminal}
									shellTerminals={shellTerminals}
									shellTarget={routedTerminalTarget.kind === "shell" ? routedTerminalTarget : undefined}
									onSelectShellTerminal={selectShellTerminal}
									onCloseShellTerminal={closeShellTerminalByHandle}
									onRenameShellTerminal={renameShellTerminalByHandle}
									daemonReady={hostId ? Boolean(remoteBase) : daemonStatus.state === "ready"}
									theme={theme}
									tabStripAction={newShellTerminalAction}
									workspaceTabs={mainWorkspaceTabs}
									workspaceActiveTabKey={activeWorkspaceTabKey}
									workspaceFileActive={Boolean(mainActiveFilePath)}
									filesMaximized={filesPoppedOut}
									auxiliaryTabOrder={mainAuxiliaryTabOrder}
									onAuxiliaryTabOrderChange={setMainAuxiliaryTabOrder}
									reviewerChat={reviewerChat}
									reviewerChatSelected={Boolean(mainReviewerChatId)}
									onOpenReviewerChat={(target) => selectReviewerChat(target.reviewId)}
									onOpenLinkInBrowser={browserView.openLink}
									subagentContainer={subagentContainer}
									onRevealSubagents={revealSubagentsPanel}
								/>
								</ChatPROwners.Provider>
							) : null}
							{/* Recent chats stay mounted, hidden, so switching back shows them at once. Other
							    sessions' chats stay kept while a terminal session is shown; this session's own
							    chat is dropped when it leaves Chat. */}
							<KeepRecentAlive activeKey={uiSessionId} show={Boolean(showChatSurface && !session?.cloud)}>
							{showChatSurface && chatSession && !session?.cloud ? (
								<ChatPROwners.Provider value={chatPROwners}>
								<SessionTopbarScope>
								<OrchestratorBotEra session={chatSession}>
								<SessionChatSurface
									itemFilter={isOrchestrator ? orchestratorChatItems : undefined}
									sideChatContainer={sideChatContainer}
									onSideChatsChange={onSideChatsChange}
									onSideChatTabsChange={onSideChatTabsChange}
									connectorsContainer={isQuickDetailsVisible || quickDetailsCardVisible ? connectorsContainer : null}
									subagentContainer={subagentContainer}
									onRevealSubagents={revealSubagentsPanel}
									key={uiSessionId}
									assetBaseUrl={remoteBase}
									hostId={hostId}
									session={chatSession}
									reviewerTerminal={reviewerTerminal}
									reviewerChat={reviewerChat}
									reviewerChatSelected={Boolean(mainReviewerChatId)}
									onOpenReviewerTerminal={selectReviewerTerminal}
									onOpenReviewerChat={handleOpenReviewerChat}
									onSessionRenamed={refreshWorkspaces}
									reviewerTarget={
										routedTerminalTarget.kind === "reviewer" ? routedTerminalTarget : undefined
									}
									onSelectChat={selectSessionTerminal}
									shellTerminals={shellTerminals}
									shellTarget={
										routedTerminalTarget.kind === "shell" ? routedTerminalTarget : undefined
									}
									onSelectShellTerminal={selectShellTerminal}
									onCloseShellTerminal={closeShellTerminalByHandle}
									onRenameShellTerminal={renameShellTerminalByHandle}
									daemonReady={hostId ? !hostUnreachable : daemonStatus.state === "ready"}
									theme={theme}
									headerActions={sessionHeaderActions}
									sessionTabAction={sessionTabActions}
									tabStripAction={newShellTerminalAction}
									workspaceTabs={mainWorkspaceTabs}
									workspaceActiveTabKey={activeWorkspaceTabKey}
									workspaceFileActive={Boolean(mainActiveFilePath)}
									auxiliaryTabOrder={mainAuxiliaryTabOrder}
									onAuxiliaryTabOrderChange={setMainAuxiliaryTabOrder}
									controllerResumeError={autoResumeFailed ? apiErrorMessage(autoResume.error) : undefined}
									controllerResumeOpenElsewhere={autoResumeFailed && resumeOpenElsewhere(autoResume.error)}
									controllerTransitioning={interfaceUi.controllerTransitioning}
									accountMoving={Boolean(interfaceUi.accountMoveTarget)}
									accountMoveQueues={interfaceUi.accountMoveQueues}
									arriving={interfaceUi.optimisticTarget === "chat"}
									agentResuming={quietResume}
									newWorkDisabled={interfaceUi.newWorkDisabled}
									onConversationWorkChange={interfaceUi.onConversationWorkChange}
									interfaceSwitch={chatInterfaceSwitch}
									onOpenShell={addShellTerminal}
									openingShell={openShellTerminal.isPending}
									shellError={
										openShellTerminal.error ? apiErrorMessage(openShellTerminal.error) : undefined
									}
									onOpenFiles={browserOnly ? undefined : handleOpenFiles}
									onOpenFile={handleOpenFile}
									onOpenFileDefault={canOpenLocalDesktopFile ? handleOpenFileDefault : undefined}
									onOpenArtifact={hasInspector ? handleOpenArtifact : undefined}
									onOpenFileAnnotation={handleOpenFileAnnotation}
									onOpenLinkInBrowser={browserView.openLink}
									browserHandoff={browserHandoff}
								/>
								</OrchestratorBotEra>
								</SessionTopbarScope>
								</ChatPROwners.Provider>
							) : null}
							</KeepRecentAlive>
							{!showChatSurface ? (
								<CenterPane
									hostId={hostId}
									agentInputDisabled={interfaceUi.agentInputDisabled}
									terminalBooting={interfaceUi.optimisticTarget === "tui"}
									terminalSwitchingLabel={accountSwitchingLabel}
									daemonReady={hostId ? Boolean(remoteBase) : daemonStatus.state === "ready"}
									onCloseShellTerminal={closeShellTerminalByHandle}
									onRenameShellTerminal={renameShellTerminalByHandle}
									onSelectSessionTerminal={selectSessionTerminal}
									onSessionTerminalAttached={onSessionTerminalAttached}
									onSelectReviewerTerminal={selectReviewerTerminal}
									onSelectReviewerChat={(target) => selectReviewerChat(target.reviewId)}
									onSelectShellTerminal={selectShellTerminal}
									reviewerTerminal={reviewerTerminal}
									reviewerChat={reviewerChat}
									reviewerChatSelected={Boolean(mainReviewerChatId)}
									session={session}
									shellTerminals={shellTerminals}
									terminalTarget={routedTerminalTarget}
									theme={theme}
									topbarActions={sessionHeaderActions}
									sessionTabAction={sessionTabActions}
									tabStripAction={newShellTerminalAction}
									workspaceTabs={mainWorkspaceTabs}
									workspaceActiveTabKey={activeWorkspaceTabKey}
									auxiliaryTabOrder={mainAuxiliaryTabOrder}
									onAuxiliaryTabOrderChange={setMainAuxiliaryTabOrder}
								/>
							) : null}
							</EarlyTypingSessionContext.Provider>
							</div>
							</SessionTabAgentMenuContext.Provider>
							</TabSplitMenuContext.Provider>
							</SplitHiddenTabKeysContext.Provider>
							</SplitCloseFocusedContext.Provider>
							{shownGroup
								? leafKeys(shownGroup.root)
									.filter((key) => key !== SESSION_TAB_KEY && !key.startsWith("file:") && !key.startsWith("reviewer-chat:") && !sessionPaneId(key))
									.map((key) => {
										const target = paneTerminalTarget(key);
										return (
											<div
												className="min-h-0 min-w-0 overflow-hidden bg-background"
												data-split-pane={key}
												key={shellTabIdentity(key)}
												style={paneStyle(key)}
											>
												{target ? (
													hostId && !remoteBase ? null : (
														<SplitPaneTerminal
															createMux={hostId ? paneCreateMux : undefined}
															daemonReady={paneDaemonReady}
															focusRequested={selectedTabKey === key}
															session={session}
															target={target}
															theme={theme}
														/>
													)
												) : null}
											</div>
										);
									})
								: null}
							{/* Other sessions' panes stay mounted while they are in one of this
							    session's splits, so their chat keeps its scroll and draft when
							    another of its tabs is on screen. */}
							{[...groupedKeySet].map((key) => {
								const paneSession = paneSessionsById.get(sessionPaneId(key) ?? "");
								if (!paneSession) return null;
								const inPane = Boolean(shownLayout?.leaves.has(key));
								const visible = inPane;
								// The pane's box (below its title bar) as custom properties. Activity hides a hidden pane's content.
								const box = inPane ? shownLayout?.leaves.get(key) : undefined;
								return (
									<div
										className={cn("absolute top-(--pane-top) left-(--pane-left) h-(--pane-height) w-(--pane-width) min-h-0 min-w-0 overflow-hidden bg-background", !visible && "invisible pointer-events-none")}
										data-split-pane={inPane ? key : undefined}
										inert={!visible ? true : undefined}
										key={key}
										style={{
											"--pane-left": box ? box.left : "0px",
											"--pane-top": box ? `calc(${box.top} + ${PANE_HEADER_PX}px)` : "0px",
											"--pane-width": box ? box.width : "100%",
											"--pane-height": box ? `calc(${box.height} - ${PANE_HEADER_PX}px)` : "100%",
										} as CSSProperties}
									>
										<Activity mode={visible ? "visible" : "hidden"}>
											<SessionPane daemonReady={paneDaemonReady} focusRequested={focusedPaneKey === key && caretPaneKey === key} projectSessions={localWorkspaces?.find((workspace) => workspace.id === paneSession.workspaceId)?.sessions} session={paneSession} theme={theme} {...(tabChatsById.has(paneSession.id) ? tabChatPaneProps(paneSession) : {})} />
										</Activity>
									</div>
								);
							})}
							{retainedReviewerChatId && reviewerPaneKey ? (
								<div
									className={cn("min-h-0 min-w-0 overflow-hidden bg-background", !reviewerVisible && "invisible pointer-events-none [content-visibility:hidden]")}
									data-split-pane={reviewerInPane ? reviewerPaneKey : undefined}
									inert={!reviewerVisible ? true : undefined}
									key={`reviewer-chat:${retainedReviewerChatId}`}
									style={{ ...(reviewerInPane ? paneStyle(reviewerPaneKey) : FULL_PANE_STYLE), visibility: reviewerVisible ? undefined : "hidden" }}
								>
									<Activity mode={reviewerVisible ? "visible" : "hidden"}>
										<EarlyTypingSessionContext.Provider value={uiSessionId}>{renderReviewerChat(retainedReviewerChatId)}</EarlyTypingSessionContext.Provider>
									</Activity>
								</div>
							) : null}
							{fileTabs.openPaths.length > 0 ? (
								<div className="pointer-events-none absolute inset-0">
									{fileTabs.openPaths.map((fileKey) => {
										const request = centerFileRequestsBySession[uiSessionId]?.[fileKey];
										const token = request ? `${uiSessionId}:${fileKey}:${request.key}` : "";
										// A file view stays mounted here and is only placed over its pane,
										// for a Cloud session as for a local one: switching tabs keeps
										// each file's mode, scroll and unsaved edit.
										const paneKey = `file:${fileKey}`;
										const inPane = Boolean(shownLayout?.leaves.has(paneKey));
										const visible = inPane || mainActiveFilePath === fileKey;
										return (
											<div
												key={fileKey}
												className={cn(visible ? "pointer-events-auto overflow-hidden" : "invisible pointer-events-none [content-visibility:hidden]")}
												data-split-pane={inPane ? paneKey : undefined}
												inert={!visible ? true : undefined}
												style={inPane ? paneStyle(paneKey) : FULL_PANE_STYLE}
											>
												<SessionFileWorkspace
													active={visible && !filesPoppedOut}
													focusRequest={paneFocusRequests[paneKey] ?? 0}
													fileKey={fileKey}
													hostId={filesHostId}
													source={request?.source} annotationRange={request?.annotationRange}
													previousPath={request?.previousPath}
													annotation={fileAnnotation}
													commitSha={request?.commitSha}
													initialEditing={Boolean(request?.editing && !consumedCenterEditingRequestsRef.current.has(token))}
													initialLine={request?.line != null && !consumedCenterLineRequestsRef.current.has(token) ? request.line : undefined}
													initialMode={request?.mode ?? "file"}
													initialRequestKey={request?.key ?? 0}
													onDirtyChange={setCenterFileDirty}
													onSaveReady={registerFileSave}
													onInitialEditingConsumed={markCenterFileEditingConsumed}
													onInitialLineConsumed={markCenterFileLineConsumed}
													path={request?.path ?? fileKey}
													sessionId={sessionId}
													split={filesSplit}
													scope={request?.scope}
												/>
											</div>
										);
									})}
								</div>
							) : null}
							{/* Every pane of a split has a title bar: it names the pane as the
							    tab it is, is the handle to drag it. */}
							{shownGroup && shownLayout
								? [...shownLayout.leaves.entries()].map(([key, box]) => (
									<SplitPaneHeader
										closable={key !== SESSION_TAB_KEY && !key.startsWith("reviewer")}
										focused={key === focusedPaneKey}
										key={`header:${key}`}
										member={groupMember(key)}
										menu={{ kind: "group", onUngroup: () => changeLayout((current) => ungroupById(current, shownGroup.id)) }}
										onPress={() => {
											setPaneFocusRequests((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
											// A terminal or chat composer only autofocuses when it becomes
											// selected, so a press on a selected pane puts the caret in it.
											requestAnimationFrame(() => {
												for (const pane of document.querySelectorAll<HTMLElement>("[data-split-pane]")) {
													if (pane.dataset.splitPane === key) queryShown<HTMLElement>(".xterm-helper-textarea, [contenteditable='true'][role='combobox']", pane)?.focus({ preventScroll: true });
												}
											});
										}}
										// The top row reaches 2px above the screen so no sliver of the
										// panel shows over its title bar.
										style={box.top === "0%"
											? { left: box.left, top: -2, width: box.width, height: PANE_HEADER_PX + 2, paddingTop: 2 }
											: { left: box.left, top: box.top, width: box.width, height: PANE_HEADER_PX }}
									/>
								))
								: null}
							{shownGroup && shownLayout
								? shownLayout.dividers.map((divider) => (
									<SplitDivider
										divider={divider}
										key={`${shownGroup.id}:${divider.path}`}
										onResize={resizeSplit}
										screenRef={splitScreenRef}
									/>
								))
								: null}
							{/* Like a file tab, a PR's tab stays mounted behind the others: coming back finds the same section, scroll and half-written comment. */}
							{prTabs.open.map((url) => panelTabView(url) ? (
								// A sidebar panel docked here: the inspector draws it into this room.
								<div className={cn("absolute inset-0 z-10", url !== activePRUrl && "invisible pointer-events-none")} key={url}>
									<DockedPanelHost sessionKey={uiSessionId} view={panelTabView(url)!} />
								</div>
							) : session ? (
								<div className={cn("absolute inset-0 z-10", url !== activePRUrl && "invisible pointer-events-none [content-visibility:hidden]")} key={url}>
									<Activity mode={url === activePRUrl ? "visible" : "hidden"}>
										<PRTabPane
											// Not on screen while a maximized Browser or Files covers the workspace.
											active={url === activePRUrl && !browserPoppedOut && !filesPoppedOut}
											hostId={hostId}
											onViewInDiff={handleViewThreadInDiff}
											request={prTabs.request?.url === url ? prTabs.request : undefined}
											session={session}
											url={url}
										/>
									</Activity>
								</div>
							) : null)}
							{/* A chat opened in a tab stays mounted behind the others too, keeping its scroll and draft. */}
							{stripTabChats.map((chat) => (
								<div className={cn("absolute inset-0 z-10 bg-background", chat !== activeTabChat && "invisible pointer-events-none")} data-tab-chat={chat.id} inert={chat !== activeTabChat ? true : undefined} key={chat.id}>
									<Activity mode={chat === activeTabChat ? "visible" : "hidden"}>
										<EarlyTypingSessionContext.Provider value={uiSessionId}>
											<SessionPane daemonReady={paneDaemonReady} focusRequested={false} projectSessions={projectSessions} session={chat} takesFocus theme={theme} {...tabChatPaneProps(chat)} />
										</EarlyTypingSessionContext.Provider>
									</Activity>
								</div>
							))}
							{shownGroup && shownLayout
								? findJunctions(shownLayout.dividers).map(({ row, column }) => (
									<SplitJunction
										column={column}
										key={`${shownGroup.id}:${row.path}:${column.path}`}
										onResize={resizeSplit}
										row={row}
										screenRef={splitScreenRef}
									/>
								))
								: null}
							{interfaceUi.notice}
						</div>
						</div>
						</div>
					</div>
				</div>
				{hasInspector ? (
					<SessionInspectorRailHost
						uiSessionId={uiSessionId}
						deferMount={Boolean(session && (session.provisionState === "provisioning" || openingStartFor(queryClient, session.id, hostId)))}
						hasDockedPanels={prTabs.open.some((url) => Boolean(panelTabView(url)))}
						onPanelVisibleChange={handleInspectorPanelVisibleChange}
						onRestoreSessionLayout={resetInspectorWorkspaceResize}
						renderQuickDetails={
							session && quickDetailsOffered ? (inspectorOpen: boolean) => (
								<SessionQuickDetailsFloatingPanel
									embedded
									inspectorOpen={inspectorOpen}
									// Back the moment the sidebar starts closing, one layer under
									// it, so the sweep uncovers it in place.
									isOpen={isQuickDetailsVisible}
									maxHeight={`calc(100% - var(--size-toolbar) - ${QUICK_DETAILS_INSET_PX * 2}px)`}
									onDismiss={handleCloseQuickDetails}
									onVisibleChange={setQuickDetailsCardVisible}
									reserveSpace={canDockQuickDetails}
									sessionKey={uiSessionId}
									topOffset={`calc(var(--size-toolbar) + ${QUICK_DETAILS_INSET_PX}px)`}
								>
									<SessionQuickDetailsPanel
										connectorsRef={connectorsOn && showChatSurface && !session.cloud ? setConnectorsContainer : undefined}
										hostId={hostId}
										key={uiSessionId}
										onClose={handleCloseQuickDetails}
										onOpenArtifact={handleOpenArtifact}
										onOpenInspectorView={handleOpenQuickDetailsInspectorView}
										onRequestArchive={!browserOnly && canArchiveWorkerSession(session) ? () => setQuickDetailsArchiveOpen(true) : undefined}
										orchestrator={browserOnly}
										previewLive
										session={session}
										subagentsAvailable={subagentsAvailable}
									/>
								</SessionQuickDetailsFloatingPanel>
							) : undefined
						}
						floatingPreview={computerUsePreviewShown && computerUseSessionId ? (
							<ComputerUsePreview
								avoidQuickDetails={isQuickDetailsVisible}
								entries={computerUseTimeline.data ?? []}
								onDismiss={handleDismissComputerUsePreview}
								onOpen={handleOpenComputerUsePreview}
								sessionId={computerUseSessionId}
							/>
						) : undefined}
						sizing={sizing}
						splitRef={sessionSplitRef}
						stopTerminalLiveResize={stopTerminalLiveResize}
					>
						<SessionInspector
							cloudDesktopOffered={cloudDesktopAvailable || (session?.cloud && !sessionOffering.loaded ? null : false)}
							// Keyed per session: a kept, hidden chat still portals into the container it
							// last had, so each chat needs its own or its panel shows over the next chat's.
							sideChatTabs={sideChatTabs}
							sideChatView={showSideChatTab ? <div key={uiSessionId} ref={setSideChatContainer} className="h-full min-h-0 flex-1" /> : undefined}
							subagentsView={subagentsAvailable ? <div key={uiSessionId} ref={setSubagentContainer} className="h-full min-h-0 flex-1" /> : undefined}
							hostId={hostId}
							orchestrator={browserOnly}
							browserAnnotationQueue={isBrowserInspectorView(inspectorView) ? browserAnnotationQueue : undefined}
							browserPoppedOut={browserPoppedOut}
							filesMaximized={filesPoppedOut}
							filesView={
								inspectorView === "files" && session ? (
									<SessionFiles
										hostId={hostId}
										onOpenFile={openCenterFile}
										onSplitChange={setFilesSplit}
										onToggleMaximized={handleToggleFilesPopOut}
										projectKind={filesKind}
										session={session}
										split={filesSplit}
										threadRequest={shownThreadRequest}
										onThreadRequestHandled={handleThreadRequestHandled}
										onThreadRequestMissed={handleThreadRequestMissed}
									/>
								) : null
							}
							artifactRequest={artifactRequestsBySession[uiSessionId] ?? null}
							onArtifactRequestConsumed={handleArtifactRequestConsumed}
							onOpenArtifact={handleOpenArtifact}
							onOpenFiles={browserOnly ? undefined : handleOpenFiles}
							onOpenReviewFile={handleOpenReviewFile}
							onViewPRThreadInDiff={handleViewThreadInDiff}
							onOpenReviewerTerminal={selectReviewerTerminal}
							onOpenReviewerChat={selectReviewerChat}
							onWorkerMessageSent={showChatSurface || reviewerChatId ? selectSessionTerminal : undefined}
							onToggleBrowserPopOut={handleToggleBrowserPopOut}
							onViewChange={transitionInspectorView}
							view={chosenInspectorView}
							browserView={browserView}
							session={session}
							standaloneAgent={sessionWorkspace?.standaloneAgent === true}
						/>
					</SessionInspectorRailHost>
				) : null}
			</div>
			<PageTopbarTrailingAction>
				{quickDetailsOffered ? (
					<QuickDetailsTriggerSlot
						uiSessionId={uiSessionId}
						isOpen={isQuickDetailsVisible}
						onToggle={() => {
							captureTopbarAction("quick_details", isOrchestrator ? "orchestrator" : "worker");
							handleToggleQuickDetails();
						}}
					/>
				) : null}
				{hasInspector ? (
					<InspectorToggleButton
						uiSessionId={uiSessionId}
						showBrowserUnseen={browserOnly && browserUnseen}
						onToggle={() => {
							captureTopbarAction("inspector", isOrchestrator ? "orchestrator" : "worker");
							handleToggleInspector();
						}}
					/>
				) : null}
			</PageTopbarTrailingAction>
			{interfaceUi.cloudLoader
				? <CloudInterfaceSwitchLoader target={interfaceUi.target} agent={interfaceUi.agentSwitchTo} />
				: showLifecycleLoader || showCompletedLoader
					? <CloudSessionLifecycleLoader
						key={`${sessionId}:${cloudReconnecting && !workspaceRestarting ? "terminal" : "startup"}`}
						sessionId={sessionId}
						orgId={session?.cloud?.orgId ?? cloudOrgId ?? ""}
						createdAt={session?.cloud?.observedState === "requested" ? session.createdAt : undefined}
						observedState={session?.cloud?.observedState}
						workerConnected={Boolean(session?.runtimeConnected)}
						terminalOnly={cloudReconnecting && !workspaceRestarting}
						completed={showCompletedLoader}
						startupNote={waitingOnProvider ? t("cloud.startupError.providerWaiting") : startupProblem?.phase === "retrying" ? startupProblem.message : undefined}
						coderWorkspaceUrl={session?.cloud?.coderWorkspaceUrl}
						resolving={!session}
						eventsFromChat={!session || Boolean(showChatSurface && session.cloud)}
						queuedMessage={startupQueuedMessage}
						onArchive={session && !browserOnly && canArchiveWorkerSession(session) ? () => setQuickDetailsArchiveOpen(true) : undefined}
					/>
					: null}
			<ConfirmDialog
				open={paneDraftClose !== null}
				title={t("chat.draftDiscard.title")}
				description={<p className="whitespace-pre-line">{chatDraftDiscardWarning(paneDraftClose?.boundaries ?? [])}</p>}
				confirmLabel={t("chat.draftDiscard.leave")}
				destructive
				onConfirm={() => {
					const request = paneDraftClose;
					setPaneDraftClose(null);
					if (!request) return;
					// The layout may have changed while the dialog was open (an agent
					// moving a pane): a change that now takes another unsafe pane asks again.
					const departing = departingUnsafePanes(request.next(groups));
					if (departing.some((key) => !request.keys.includes(key))) {
						askBeforeDropping(request.next, request.proceed);
						return;
					}
					// The warning promises unfinished files are dropped, so their writes stop here.
					for (const key of new Set([...departing, ...request.keys])) {
						const id = sessionPaneId(key);
						if (id) discardCapturedPendingFileAttachments(capturePendingFileAttachmentsForSession(id));
					}
					request.proceed();
				}}
				onOpenChange={(open) => { if (!open) setPaneDraftClose(null); }}
			/>
			{fullscreenArtifact}
			{pendingFileClose?.sessionId === uiSessionId ? <DirtyFileCloseDialog
				key={pendingFileClose.kind === "close" ? `${uiSessionId}:${pendingFileClose.path}` : `${uiSessionId}:${pendingFileClose.kind}`}
				intent={pendingFileClose.kind}
				paths={(pendingFileClose.kind === "close" ? [pendingFileClose.path] : pendingFileClose.paths).map((key) => centerFileRequestsBySession[uiSessionId]?.[key]?.path ?? key)}
				onCancel={() => {
					const request = pendingFileCloseRef.current;
					if (request && request.kind !== "close") request.resolve(false);
					pendingFileCloseRef.current = null;
					setPendingFileClose(null);
				}}
				onDiscard={() => {
					const request = pendingFileClose;
					pendingFileCloseRef.current = null;
					setPendingFileClose(null);
					if (request.kind === "close") {
						setCenterFileDirty(request.path, false);
						finishCloseCenterFile(request.path);
						return;
					}
					for (const path of request.paths) setCenterFileDirty(path, false);
					// The main process must not ask again about files the person chose to drop.
					cloudDirtyPathsRef.current = [];
					setWindowChatDraftRisk("unsaved-files", false);
					if (request.kind === "quit") {
						const remaining = getWindowChatDraftRisks();
						aoBridge.app.setChatDraftRisk?.(remaining, chatDraftDialogCopy(remaining));
					}
					request.resolve(true);
				}}
				onSave={async () => {
					const request = pendingFileClose;
					const paths = request.kind === "close" ? [request.path] : request.paths;
					for (const path of paths) {
						// A retry after a partial failure skips the files that already saved.
						if (request.kind !== "close" && !cloudDirtyPathsRef.current.includes(path)) continue;
						const saved = await fileSavesRef.current.get(`${uiSessionId}:${path}`)?.();
						if (saved !== true) return saved ?? { summary: t("files.saveUnavailable"), retryable: false };
						setCenterFileDirty(path, false);
					}
					if (pendingFileCloseRef.current !== request) return { summary: t("files.closeDirtySaveFailed"), retryable: false };
					pendingFileCloseRef.current = null;
					setPendingFileClose(null);
					if (request.kind === "close") {
						finishCloseCenterFile(request.path);
					} else {
						cloudDirtyPathsRef.current = [];
						setWindowChatDraftRisk("unsaved-files", false);
						if (request.kind === "quit") {
							const remaining = getWindowChatDraftRisks();
							aoBridge.app.setChatDraftRisk?.(remaining, chatDraftDialogCopy(remaining));
						}
						request.resolve(true);
					}
					return true;
				}}
			/> : null}
			{interfaceUi.dialogs}
			{session && !browserOnly && canArchiveWorkerSession(session) ? (
				<SessionArchiveDialog
					onConfirm={handleQuickDetailsArchiveConfirm}
					onOpenChange={setQuickDetailsArchiveOpen}
					open={quickDetailsArchiveOpen}
					session={session}
				/>
			) : null}
			{/* Maximized files wear the maximized browser's chrome: a backdrop, the
          filter pinned in the titlebar band where the browser's address bar
          sits, and an inset frame for the explorer. The explorer mounts once
          the band exists so the filter never renders inline first. */}
			{filesPoppedOut && session
				? createPortal(
						<SessionFilesPopOut onClose={() => handleToggleFilesPopOut(false)}>{(topbarHost) =>
							<FilesTopbarHostContext.Provider value={topbarHost}>
								<SessionFiles
									hostId={hostId}
									isMaximized
									onOpenFile={openCenterFile}
									onSplitChange={setFilesSplit}
									onToggleMaximized={handleToggleFilesPopOut}
									projectKind={filesKind}
									session={session}
									split={filesSplit}
									threadRequest={shownThreadRequest}
									onThreadRequestHandled={handleThreadRequestHandled}
									onThreadRequestMissed={handleThreadRequestMissed}
								/>
							</FilesTopbarHostContext.Provider>
						}</SessionFilesPopOut>,
						document.body,
					)
				: null}
			{/* Maximized browser: a fixed overlay across the app workspace,
          portaled to <body> so it escapes the shell layout (covering the
          sidebar + topbar, not just the session area) and sits outside any
          `[data-panel]` column, so the native WebContentsView is not clamped
          and fills the window below any native titlebar overlay. */}
			{browserPopOutMounted && session
				? createPortal(
						<SessionBrowserPopOut onClose={() => handleToggleBrowserPopOut(false)} onTopbarHost={setBrowserPopoutTopbarHost} phase={browserPopOutPhase === "open" ? "open" : "mounting"}>
								{browserPoppedOut && browserPopoutTopbarHost ? <BrowserPanelView
									active
									annotationQueue={browserAnnotationQueue}
									browserView={browserView}
									onTogglePopOut={handleToggleBrowserPopOut}
									poppedOut
									session={session}
									topbarHost={browserPopoutTopbarHost}
								/> : null}
						</SessionBrowserPopOut>,
						document.body,
					)
				: null}
		</div>
	);
	const browserLink = !session?.cloud ? shellBrowserLink : session.kind === "worker" && !terminated ? cloudBrowserLink : undefined;
	// The maximized Browser covers the whole app without hiding it, so videos
	// under it learn to pause from the main-view flag. File panes keep their
	// own `active`, which also moves focus, so closing the Browser leaves focus
	// where it was.
	return (
		<MainViewVisibleContext.Provider value={mainViewVisible && !browserPopOutMounted && !fullscreenArtifact}>
			<WorkerLabelContext.Provider value={workerLabels}>
				<AppBrowserLinkContext.Provider value={browserLink}>{view}</AppBrowserLinkContext.Provider>
			</WorkerLabelContext.Provider>
		</MainViewVisibleContext.Provider>
	);
}

/** The key a terminal target's tab has in the strips and the split layout. */
function terminalTabKey(target: TerminalTarget): string {
	if (target.kind === "shell") return target.handleId;
	if (target.kind === "reviewer") return `reviewer:${target.handleId}`;
	return SESSION_TAB_KEY;
}

const EMPTY_TAB_GROUPS: TabGroup[] = [];
const PENDING_SHELL_KEY_PREFIX = "pending-shell:";
const FULL_PANE_STYLE: CSSProperties = { position: "absolute", left: 0, top: 0, width: "100%", height: "100%" };

/** Opens a panel as a sidebar tab in front of the tab `before` (last when null), and the sidebar on it. */
function showPanelInSidebar(sessionKey: string, view: InspectorView, before: string | null): void {
	const ui = useUiStore.getState();
	ui.openInspectorTab(sessionKey, view);
	if (before !== view) {
		// An entry the sidebar still holds for the panel moves too: in front of
		// `before`, or last for a drop on the sidebar's body.
		const open = useUiStore.getState().inspectorSessions[sessionKey]?.openTabs ?? [];
		const group = view === "sideChat" ? open.filter(tab => tab.startsWith("sideChat:")) : [];
		const tabs = open.filter(tab => tab !== view && !group.includes(tab));
		const at = before === null ? tabs.length : tabs.indexOf(before as InspectorView);
		if (at !== -1) {
			tabs.splice(at, 0, ...group, view);
			ui.reorderInspectorTabs(sessionKey, tabs);
		}
	}
	ui.setInspectorOpen(sessionKey, true);
}

type TabDockState = {
	order: string[];
	setOrder: (order: string[]) => void;
	closeCenterPR: (url: string) => void;
};

type SplitDropState = {
	groups: TabGroup[];
	shownGroup: TabGroup | undefined;
	selectedTabKey: string;
	splittableKeys: ReadonlySet<string>;
	selectTab: (key: string) => void;
	updateGroups: (update: (current: TabGroup[]) => TabGroup[]) => void;
	/**
	 * Another session from outside this view's split (its sidebar row): whether
	 * it can join, and placing it as a pane beside `anchor`.
	 */
	incomingSession: {
		takes: (key: string) => boolean;
		place: (anchor: string, key: string, side: SplitSide) => void;
	};
};

/**
 * Where a dragged tab would land. Over the screen: beside the pane under the
 * pointer, on the edge it points at (an ungrouped screen counts as one pane).
 * Over the strip: onto another tab to show both together, or off its group
 * to make it a tab of its own again.
 */
function resolveSplitDrop(
	state: SplitDropState,
	screen: HTMLElement | null,
	column: HTMLElement | null,
	key: string,
	x: number,
	y: number,
): PaneDropResolution | null {
	if (!screen) return null;
	const bounds = screen.getBoundingClientRect();
	const rect: ClientRect = { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height };
	const incoming = state.incomingSession.takes(key);
	if (y < rect.top) return incoming ? null : resolveStripDrop(state, column, key, x, y);
	if (!containsPoint(rect, x, y)) return null;
	const place = (anchor: string, edge: SplitSide) => () => {
		if (incoming) {
			state.incomingSession.place(anchor, key, edge);
			return;
		}
		state.updateGroups((current) => splitBeside(current, anchor, key, edge));
		state.selectTab(key);
	};
	const shown = state.shownGroup;
	if (!shown) {
		const target = state.selectedTabKey;
		if (target === key || !state.splittableKeys.has(target)) return null;
		const edge = edgeAt(rect, x, y);
		if (!edge) return null;
		return { area: { ...halfOf(rect, edge), within: screen }, commit: place(target, edge) };
	}
	for (const [paneKey, box] of layoutBoxes(shown.root).leaves) {
		const paneRect = toClientRect(rect, box);
		if (!containsPoint(paneRect, x, y)) continue;
		if (paneKey === key) return null;
		const edge = edgeAt(paneRect, x, y);
		if (!edge) return null;
		return { area: { ...halfOf(paneRect, edge), within: screen }, commit: place(paneKey, edge) };
	}
	return null;
}

function resolveStripDrop(
	state: SplitDropState,
	column: HTMLElement | null,
	key: string,
	x: number,
	y: number,
): PaneDropResolution | null {
	if (!column || !containsPoint(column.getBoundingClientRect(), x, y)) return null;
	let over: { key: string; element: HTMLElement } | undefined;
	let last: HTMLElement | undefined;
	column.querySelectorAll<HTMLElement>("[data-terminal-tab-key]").forEach((element) => {
		const box = element.getBoundingClientRect();
		if (box.width > 0) last = element;
		if (!over && element.dataset.terminalTabKey && containsPoint({ left: box.left, top: box.top, width: box.width, height: box.height }, x, y)) {
			over = { key: element.dataset.terminalTabKey, element };
		}
	});
	const sourceGroup = groupContaining(state.groups, key);
	const targetGroup = over?.key.startsWith(GROUP_KEY_PREFIX)
		? state.groups.find((group) => groupTabKey(group) === over?.key)
		: undefined;
	if (sourceGroup && targetGroup === sourceGroup) return null;
	if (sourceGroup && !over) {
		// Another session's pane is never a tab of its own: its ✕ closes it instead.
		if (sessionPaneId(key)) return null;
		// Off its group: the tab stands alone again and the rest stays on screen.
		const remaining = leafKeys(sourceGroup.root).find((candidate) => candidate !== key);
		if (!last) return null;
		return {
			line: tabDropLine(last, "after"),
			commit: () => {
				state.updateGroups((current) => withoutTab(current, key));
				if (remaining && state.selectedTabKey === key) state.selectTab(remaining);
			},
		};
	}
	if (!over || over.key === key) return null;
	if (targetGroup) {
		// Joining a group adds the tab as a new column beside its layout.
		return {
			line: { target: over.element, edge: "after", axis: "x" },
			commit: () => {
				state.updateGroups((current) =>
					placeInGroup(current, targetGroup, key, (root) => {
						const count = leafKeys(root).length;
						return { type: "split", dir: "row", ratio: count / (count + 1), a: root, b: { type: "leaf", key } };
					}),
				);
				state.selectTab(key);
			},
		};
	}
	const target = over.key;
	if (!state.splittableKeys.has(target)) return null;
	return {
		line: { target: over.element, edge: "after", axis: "x" },
		commit: () => {
			state.updateGroups((current) => [
				...withoutTab(current, key),
				{ id: newGroupId(), root: { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", key: target }, b: { type: "leaf", key } } },
			]);
			state.selectTab(key);
		},
	};
}
