import type { CloudErrorCopy } from "../lib/cloud-error-copy";
import { StrictMode, useContext, useEffect, useState, type ReactNode } from "react";
import type { ChatFileReference, FileAnnotationResolution } from "../../shared/chat-file-reference";
import { noPRDetails } from "../lib/pr-display";
import { queryShown } from "../lib/dom-selectors";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { LOCAL_HOST, sessionUiKey } from "../lib/hosts";
import { createPortal } from "react-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as rtlRender, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EarlyTypingSessionContext } from "./chat/ChatComposer";
import { activatePRTab, deactivatePRTab, openPRTab, resetPRTabs, tabChatTab } from "../lib/pr-tabs";
import { panelTabId } from "../lib/dock-panels";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionView } from "./SessionView";
import { aoBridge } from "../lib/bridge";
import { appShortcutBus } from "../test/app-shortcut-bus";
import { useFilesTopbarHost } from "./files-topbar-host";
import { SessionTopbarProvider } from "./SessionTopbarPortal";
import { PageTopbarSurface } from "./PageTopbar";
import { TooltipProvider } from "./ui/tooltip";
import type { SessionInterfaceTransitionStatus } from "../hooks/useSessionInterfaceTransition";
import { conversationQueryKey } from "../hooks/useConversation";
import type { BrowserTabsState } from "../../main/browser-view-host";
import type { ObservedBrowserAgentActivity } from "../hooks/useBrowserView";
import { inspectorIsOpen, rememberedFileDisplayMode, useUiStore, type InspectorView } from "../stores/ui-store";
import { publishSavedRows, type SidebarSnapshot } from "../lib/sidebar-snapshot";
import { useTerminalResetStore } from "../stores/terminal-reset-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { setChatDraftBoundary } from "../lib/chat-draft-boundary";
import { chatDraftScopeKey } from "../lib/chat-drafts";
import { seedCloudOpening } from "../lib/cloud-opening";
import { noteCloudWorkerStarting, resetCloudWorkerStartingForTests } from "../lib/cloud-worker-starting";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { subscribeCloudSessionEvents } from "../lib/cloud-cp/session-events-hub";
import { useFileAttachments, type FileAttachment } from "../hooks/useFileAttachments";
import { forgetSharedSessions, rememberSharedSessions } from "../lib/shared-session-memory";
import { useMainViewVisible } from "../lib/main-view-visibility";
import { unsavedFileQuitGuard } from "../lib/unsaved-file-guard";

const navigateMock = vi.hoisted(() => vi.fn());
const annotationOpen = vi.hoisted(() => ({ current: undefined as import("../../shared/chat-file-reference").OpenFileAnnotation | undefined }));
const openShellTerminalMock = vi.hoisted(() => vi.fn());
const cloudChatComesForward = vi.hoisted(() => ({ current: false }));
const adoptedShellHandles = vi.hoisted(() => new Map<string, string>());
const closeShellTerminalMock = vi.hoisted(() => vi.fn());
const cloudReviewGetMock = vi.hoisted(() => vi.fn());
const cloudCpClientMock = vi.hoisted(() => ({
	resumeSession: vi.fn(async () => ({ session: {} })),
	requestWorkspaceCheckout: vi.fn(async () => undefined),
	listChatEvents: vi.fn(),
	getSession: vi.fn(),
	getSessionReviewState: cloudReviewGetMock,
	retrySessionStartup: vi.fn(),
	// The presence heartbeat beats once the test document has focus.
	touchSessionPresence: vi.fn(async () => undefined),
}));
const cloudResumeMock = cloudCpClientMock.resumeSession;
const cloudRetryStartupMock = cloudCpClientMock.retrySessionStartup;
const cloudGetSessionMock = cloudCpClientMock.getSession;
const getCloudSessionMock = cloudCpClientMock.getSession;
const listSessionEventsMock = cloudCpClientMock.listChatEvents;
const autoAttachSessionTerminal = vi.hoisted(() => ({ current: true }));
const refreshCloudSessionLifecycleMock = vi.hoisted(() => vi.fn(async () => undefined));
const subscribeSessionEventsMock = vi.hoisted(() => vi.fn(async (_options: {
	onEvent: (event: { type: string; createdAt: string; sessionId: string; sequence: number; payload: unknown }) => void;
}) => undefined));
const nativeFullScreenMock = vi.hoisted(() => vi.fn(() => false));
const interfaceTransitionMock = vi.hoisted(() => ({
	start: vi.fn(),
	refreshStatus: vi.fn(),
	resetStartError: vi.fn(),
	cancel: vi.fn(),
	acknowledgeNotice: vi.fn(),
}));
const interfaceTransitionState = vi.hoisted(() => ({
	starting: false,
	startingPolicy: undefined as "drain" | "interrupt" | undefined,
	startingTarget: undefined as "chat" | "tui" | undefined,
	settling: false,
	startError: undefined as string | undefined,
	status: undefined as SessionInterfaceTransitionStatus | undefined,
}));
// Unset by default so the suite follows the per-session status; tests that
// exercise the daemon's Chat harness list set it explicitly.
const settingsState = vi.hoisted(() => ({
	chatHarnesses: undefined as string[] | undefined,
	computerUse: undefined as boolean | undefined,
}));
const tabChatsState = vi.hoisted(() => ({ chats: [] as WorkspaceSession[], open: vi.fn(), close: vi.fn(async () => undefined) }));
const reviewGetMock = vi.hoisted(() => vi.fn());
const chatViewPostMock = vi.hoisted(() => vi.fn());
const inspectorVisibilityRenders = vi.hoisted(() => [] as boolean[]);
const chatSurfaceRenders = vi.hoisted(() => [] as string[]);
const artifactFeedbackConsumes = vi.hoisted(() => [] as number[]);
const chatSurfaceTransitionRenders = vi.hoisted(() => [] as boolean[]);
const cloudChip = vi.hoisted(() => ({
	reference: undefined as unknown as ChatFileReference,
	resolution: { state: "unchanged" } as FileAnnotationResolution,
}));
const chatSurfaceWorkState = vi.hoisted(() => ({
	controllerBusy: false,
	hasRunningTurn: false,
	queuedTurnCount: 0,
}));
const linkedTerminal = vi.hoisted(() => ({ current: null as import("../lib/shell-context").LinkedTerminal | null }));
const cloudSessionQueryState = vi.hoisted(() => ({
	data: undefined as WorkspaceSession | undefined,
	isLoading: false,
	isError: false,
	error: null as unknown,
}));
// The person's own Cloud workspace.
const ownCloudOrgState = vi.hoisted(() => ({ org: { id: "cloud-org", slug: "mine", displayName: "Mine", role: "owner" } as { id: string; slug: string; displayName: string; role: string } | undefined }));
const cloudSessionLookup = vi.hoisted(() => vi.fn());
const cloudSessionPoll = vi.hoisted(() => vi.fn());
const cloudGateState = vi.hoisted(() => ({ cloudEnabled: true }));
const workspaceSessionLookup = vi.hoisted(() => vi.fn());
const resumeAgentPostMock = vi.hoisted(() => vi.fn());

async function chooseSessionAction(name: string) {
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name }));
}
type BlockerLocations = { current: { pathname: string }; next: { pathname: string } };
const routeBlockerState = vi.hoisted(() => ({
	/** The unsafe chat draft blocker. */
	options: undefined as
		| {
				disabled: boolean;
				enableBeforeUnload: boolean;
				shouldBlockFn: () => boolean | Promise<boolean>;
			}
		| undefined,
	/** The edited Cloud files blocker, told apart by its unload check being read late. */
	files: undefined as
		| {
				disabled: boolean;
				enableBeforeUnload: () => boolean;
				shouldBlockFn: (locations: BlockerLocations) => boolean | Promise<boolean>;
			}
		| undefined,
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigateMock,
	useBlocker: (options: { disabled: boolean; enableBeforeUnload: boolean | (() => boolean); shouldBlockFn: (locations: BlockerLocations) => boolean | Promise<boolean> }) => {
		if (typeof options.enableBeforeUnload === "function") routeBlockerState.files = options as NonNullable<typeof routeBlockerState.files>;
		else routeBlockerState.options = options as NonNullable<typeof routeBlockerState.options>;
	},
	// No router here: the view reads as not routed, so it takes no session panes.
	useRouterState: ({ select }: { select: (state: { matches: { params: object }[] }) => unknown }) => select({ matches: [] }),
}));

vi.mock("../lib/platform", () => ({
	// Exercise the macOS shell layout without changing the existing Ctrl-based
	// shortcut assertions in this suite.
	hidesShellTopbar: () => true,
	isMacPlatform: () => false,
	isLinuxPlatform: () => false,
	isWindowsPlatform: () => false,
}));
// Each test sets the session's computer-use steps; undefined is a timeline not yet read.
const computerUseTimelineState = vi.hoisted(() => ({
	steps: undefined as { id: string; at: string; tool: string; ok: boolean }[] | undefined,
	sessionId: undefined as string | undefined,
	live: undefined as boolean | undefined,
}));
// A step made before the test's session came on screen, and one made after.
const stepBefore = (id: string) => ({ id, at: "2020-01-01T00:00:00Z", tool: "click", ok: true });
const stepNow = (id: string, afterMs = 1_000) => ({ id, at: new Date(Date.now() + afterMs).toISOString(), tool: "click", ok: true });
const computerUseElsewhereState = vi.hoisted(() => ({ runsElsewhere: false }));
vi.mock("../hooks/useComputerUseRunsElsewhere", () => ({
	useComputerUseRunsElsewhere: (enabled: boolean) => enabled && computerUseElsewhereState.runsElsewhere,
}));
vi.mock("../hooks/useComputerUseTimeline", async (importOriginal) => ({
	localComputerUseSessionId: (await importOriginal<typeof import("../hooks/useComputerUseTimeline")>()).localComputerUseSessionId,
	pollsComputerUseTimeline: (await importOriginal<typeof import("../hooks/useComputerUseTimeline")>()).pollsComputerUseTimeline,
	useComputerUseTimeline: (sessionId: string | undefined, options: { live: boolean }) => {
		computerUseTimelineState.sessionId = sessionId;
		computerUseTimelineState.live = options.live;
		return {
		data: computerUseTimelineState.steps,
		isSuccess: computerUseTimelineState.steps !== undefined,
		isFetchedAfterMount: computerUseTimelineState.steps !== undefined,
		isPending: computerUseTimelineState.steps === undefined,
		};
	},
	computerUseScreenshotUrl: (sessionId: string, name: string) => `http://127.0.0.1:3001/${sessionId}/${name}`,
}));
vi.mock("../hooks/useWindowFullScreen", () => ({
	useWindowFullScreen: () => nativeFullScreenMock(),
}));
vi.mock("../hooks/useCloudGate", () => ({
	useCloudGate: () => ({ cloudEnabled: cloudGateState.cloudEnabled, localEnabled: true, client: "" }),
}));
// A test that names the session organization's features gets them; the rest
// read the offering as the real hook does.
const sessionOfferingFeatures = vi.hoisted(() => ({ current: undefined as string[] | undefined }));
vi.mock("../hooks/useCloudOffering", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useCloudOffering")>();
	return {
		...actual,
		useCloudOffering: (...args: Parameters<typeof actual.useCloudOffering>) => {
			const offering = actual.useCloudOffering(...args);
			return sessionOfferingFeatures.current ? { ...offering, features: sessionOfferingFeatures.current } : offering;
		},
	};
});
vi.mock("../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({ org: ownCloudOrgState.org, isLoading: false, error: null, refetch: vi.fn(), ready: true }),
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		baseUrl: "https://cloud.example.test",
		userId: "guest-user",
		client: cloudCpClientMock,
		ready: true,
	}),
}));
vi.mock("../lib/cloud-cp/stream-bridge", () => ({
	subscribeSessionEventsBridged: subscribeSessionEventsMock,
	subscribeSessionLiveBridged: vi.fn(async () => undefined),
}));
vi.mock("../hooks/useSessionInterfaceTransition", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useSessionInterfaceTransition")>(),
	interfaceTransitionIsActive: (transition?: { phase?: string }) =>
		Boolean(
			transition &&
				[
					"requested",
					"preflighting",
					"draining",
					"source_stopping",
					"source_stopped",
					"target_starting",
					"activating",
				].includes(transition.phase ?? ""),
		),
	interfaceTransitionIsCancellable: (transition?: { phase?: string }) =>
		Boolean(
			transition && ["requested", "preflighting", "draining"].includes(transition.phase ?? ""),
		),
	interfaceTransitionHasUnacknowledgedNotice: (transition?: {
		phase?: string;
		noticeAcknowledgedAt?: string;
	}) =>
		Boolean(
			transition &&
				!transition.noticeAcknowledgedAt &&
				(transition.phase === "failed" || transition.phase === "recovery_required"),
		),
	useSessionInterfaceTransitionStatus: () => ({
		transition: interfaceTransitionState.status?.transition,
		isLoading: false,
		statusError: undefined,
	}),
	useSessionInterfaceTransition: () => ({
		status: interfaceTransitionState.status,
		transition: interfaceTransitionState.status?.transition,
		isLoading: false,
		statusError: undefined,
		start: interfaceTransitionMock.start,
		refreshStatus: interfaceTransitionMock.refreshStatus,
		starting: interfaceTransitionState.starting,
		startingPolicy: interfaceTransitionState.startingPolicy,
		startingTarget: interfaceTransitionState.startingTarget,
		settling: interfaceTransitionState.settling,
		startError: interfaceTransitionState.startError,
		resetStartError: interfaceTransitionMock.resetStartError,
		cancel: interfaceTransitionMock.cancel,
		cancelling: false,
		cancelError: undefined,
		acknowledgeNotice: interfaceTransitionMock.acknowledgeNotice,
		acknowledgingNotice: false,
		acknowledgeNoticeError: undefined,
	}),
}));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		// The move banner reads the agent's ask to move; the queued answers are for the reviews.
		GET: vi.fn((path: string, ...args: unknown[]) =>
			path.endsWith("/move-request") ? Promise.resolve({ error: { code: "NO_MOVE_REQUEST" } })
				: path.endsWith("/move") ? Promise.resolve({ error: { code: "NO_MOVE" } })
				: path === "/api/v1/terminal-shells" ? Promise.resolve({ data: { shells: [] }, error: undefined })
				: path === "/api/v1/agents/readiness" ? Promise.resolve({ data: { agents: [] }, error: undefined })
				: reviewGetMock(path, ...args)),
		POST: vi.fn((path: string, ...args: unknown[]) =>
			path.endsWith("/resume-agent")
				? resumeAgentPostMock(path, ...args)
				: path === "/api/v1/agents/readiness/ensure" ? Promise.resolve({ data: { agents: [] }, error: undefined })
				: chatViewPostMock(path, ...args)),
	},
	apiErrorCode: (error: { code?: string }) => error.code,
	apiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

const { workspaces, workspaceQueryState, shellTerminalsState } = vi.hoisted(() => {
	const worker = {
		id: "sess-1",
		workspaceId: "proj-1",
		workspaceName: "my-app",
		title: "do the thing",
		provider: "claude-code",
		kind: "worker",
		branch: "ao/sess-1",
		status: "working",
		updatedAt: "2026-06-10T00:00:00Z",
		prs: [],
	} satisfies WorkspaceSession;
	const secondWorker = {
		...worker,
		id: "sess-2",
		title: "do the other thing",
		branch: "ao/sess-2",
	} satisfies WorkspaceSession;
	const orchestrator = {
		...worker,
		id: "sess-orch",
		kind: "orchestrator",
		title: "orchestrate",
	} satisfies WorkspaceSession;
	const crossProjectWorker = {
		...worker,
		id: "sess-cross-project",
		workspaceId: "proj-2",
		workspaceName: "other-app",
		title: "cross-project task",
		branch: "ao/cross-project",
	} satisfies WorkspaceSession;
	const workspaces: WorkspaceSummary[] = [
		{ id: "proj-1", name: "my-app", path: "/p", type: "main", sessions: [worker, secondWorker, orchestrator] },
		{ id: "proj-2", name: "other-app", path: "/q", type: "main", sessions: [crossProjectWorker] },
	];
	const workspaceQueryState: { data: WorkspaceSummary[] | undefined; isLoading: boolean; directLoading?: boolean; fallback?: WorkspaceSession; isStale?: boolean } = {
		data: workspaces,
		isLoading: false,
	};
	const shellTerminalsState: {
		loaded: boolean;
		data: Array<{
			handleId: string;
			projectId?: string;
			sessionId?: string;
			title: string;
			workingDir: string;
			createdAt: string;
		}>;
	} = {
		loaded: true,
		data: [],
	};
	return { workspaces, workspaceQueryState, shellTerminalsState };
});

// The terminal and inspector body pull in xterm/SSE machinery irrelevant to
// the split under test.
// The shared project control stands in as a marker: these tests check where it
// renders, and SharedProjectPanel.test covers what it shows.
vi.mock("./SharedProjectPanel", () => ({
	SharedProjectPanel: ({ orchestrator }: { orchestrator: { id: string } }) => (
		<button type="button" data-testid="shared-project-control">{orchestrator.id}</button>
	),
}));
vi.mock("./SessionTopbarActions", () => ({
	SessionTopbarActions: ({
		sessionAction,
		compactActions,
	}: {
		sessionAction?: ReactNode;
		compactActions?: boolean;
	}) => (
		<div data-compact-actions={compactActions ? "true" : "false"} data-testid="mock-session-topbar">
			{sessionAction}
		</div>
	),
}));
vi.mock("./NotificationCenter", () => ({
	NotificationCenter: () => <button type="button">Notifications</button>,
}));
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({
		settings:
			settingsState.chatHarnesses || settingsState.computerUse !== undefined
				? { chatHarnesses: settingsState.chatHarnesses, computerUse: settingsState.computerUse }
				: undefined,
		isLoading: false,
		error: undefined,
	}),
}));
vi.mock("../hooks/useTabChats", () => ({ useTabChats: () => tabChatsState }));
vi.mock("./chat/SessionChatSurface", async () => {
	const { memo } = await vi.importActual<typeof import("react")>("react");
	return { SessionChatSurface: memo(({
		session,
		onOpenShell,
		onOpenFile,
		onOpenFileAnnotation,
		headerActions,
		sessionTabAction,
		interfaceSwitch,
		tabStripAction,
		reviewerTerminal,
		onOpenReviewerTerminal,
		reviewerTarget,
		onSelectChat,
		controllerTransitioning,
		agentResuming,
		shellTerminals = [],
		shellTarget,
		onSelectShellTerminal,
		onCloseShellTerminal,
		workspaceTabs,
		workspaceTabActions,
		newWorkDisabled,
		onConversationWorkChange,
		auxiliaryTabOrder,
		onAuxiliaryTabOrderChange,
		onRevealSubagents,
	}: {
		session: WorkspaceSession;
		onOpenShell?: () => void;
		onOpenFile?: (path: string, line?: number) => void;
		onOpenFileAnnotation?: import("../../shared/chat-file-reference").OpenFileAnnotation;
		headerActions?: ReactNode;
		sessionTabAction?: ReactNode;
		interfaceSwitch?: { control: ReactNode; errorNotice?: ReactNode };
		tabStripAction?: ReactNode;
		reviewerTerminal?: { handleId: string; harness: string };
		onOpenReviewerTerminal?: (target: { handleId: string; harness: string }) => void;
		reviewerTarget?: { kind: "reviewer"; handleId: string; harness: string; sessionId: string };
		onSelectChat?: () => void;
		agentResuming?: boolean;
		controllerTransitioning?: boolean;
		shellTerminals?: Array<{ handleId: string; title: string }>;
		shellTarget?: { kind: "shell"; handleId: string };
		onSelectShellTerminal?: (handleId: string) => void;
		onCloseShellTerminal?: (handleId: string) => void;
		workspaceTabs?: Array<{ key: string; content: ReactNode; onSelect: () => void; onClose?: () => void }>;
		workspaceTabActions?: ReactNode;
		newWorkDisabled?: boolean;
		onConversationWorkChange?: (state: typeof chatSurfaceWorkState) => void;
		auxiliaryTabOrder?: string[];
		onAuxiliaryTabOrderChange?: (keys: string[]) => void;
		onRevealSubagents?: () => void;
	}) => {
		chatSurfaceRenders.push(session.id);
		const earlyTyping = useContext(EarlyTypingSessionContext);
		annotationOpen.current=onOpenFileAnnotation;
		chatSurfaceTransitionRenders.push(Boolean(controllerTransitioning || agentResuming));
		return (
		<div
			data-testid="chat-surface"
			data-early-typing={`${session.id}:${earlyTyping}`}
			data-transitioning={controllerTransitioning || agentResuming ? "true" : "false"}
			data-new-work-disabled={newWorkDisabled ? "true" : "false"}
		>
			chat surface
			<div data-testid={`auxiliary-tab-order-${session.id}`}>
				{auxiliaryTabOrder?.join("|") ?? ""}
			</div>
			<button
				type="button"
				onClick={() => onAuxiliaryTabOrderChange?.(["sh-a", "file:src/panel.tsx"])}
			>
				reorder auxiliary tabs
			</button>
			<button
				type="button"
				onClick={() =>
					onAuxiliaryTabOrderChange?.(["sh-a", "reviewer:review-sess-1", "file:src/panel.tsx"])
				}
			>
				reorder reviewer tab
			</button>
			<button
				type="button"
				onClick={() => onAuxiliaryTabOrderChange?.(["file:src/panel.tsx", "sh-a"])}
			>
				reorder visible tabs
			</button>
			{headerActions}
			{sessionTabAction}
			{interfaceSwitch?.errorNotice}
			<div role="tablist">
				{workspaceTabs?.map((tab) => (
					<div key={tab.key}>
						{tab.content}
						{tab.onClose ? <button onClick={tab.onClose} type="button">{`close ${tab.key}`}</button> : null}
					</div>
				))}
				{workspaceTabActions}
				{tabStripAction}
			</div>
			{onOpenFile ? (
				<>
					<button type="button" onClick={() => onOpenFile("notes.txt", 120)}>
						open chat basename
					</button>
					<button type="button" onClick={() => onOpenFile("/Users/me/worktrees/s/src/App.tsx", 7)}>
						open chat absolute path
					</button>
				</>
			) : null}
			{reviewerTerminal ? (
				<button type="button" onClick={() => onOpenReviewerTerminal?.(reviewerTerminal)}>
					Reviewer
				</button>
			) : null}
			{reviewerTarget ? (
				<div data-testid="terminal-target">reviewer</div>
			) : null}
			{reviewerTarget ? (
				<button type="button" onClick={onSelectChat}>
					select chat tab
				</button>
			) : null}
			<div data-testid="shell-tabs">
				{shellTerminals.map((shell) => (
					<div key={shell.handleId}>
						<button onClick={() => onSelectShellTerminal?.(shell.handleId)} type="button">
							{shell.title}
						</button>
						<button onClick={() => onCloseShellTerminal?.(shell.handleId)} type="button">
							close {shell.title}
						</button>
					</div>
				))}
			</div>
			{shellTarget ? <div data-testid="terminal-target">shell</div> : null}
			{shellTarget ? (
				<button type="button" onClick={onSelectChat}>
					select chat tab
				</button>
			) : null}
			<button type="button" onClick={onOpenShell}>
				open shell from chat
			</button>
			<button type="button" onClick={() => onConversationWorkChange?.({ ...chatSurfaceWorkState })}>
				report chat work
			</button>
			<button type="button" onClick={onRevealSubagents}>
				open a subagent
			</button>
		</div>
		);
	}),
	};
});

function RunOnMount({ run }: { run?: () => void }) {
	useEffect(() => run?.(), [run]);
	return null;
}

vi.mock("./chat/CloudSessionChatSurface", async (importOriginal) => ({
	...await importOriginal<typeof import("./chat/CloudSessionChatSurface")>(),
	CloudSessionChatSurface: ({ reportsRead, headerActions, sessionTabAction, controllerTransitioning, newWorkDisabled, accountMoving, accountMoveQueues, onConversationWorkChange, onOpenFileAnnotation, reviewerTerminal, reviewerTarget, onOpenReviewerTerminal, onSelectChat, shellTarget }: { reportsRead?: boolean; onOpenFileAnnotation?: (reference: ChatFileReference, resolution: FileAnnotationResolution) => void; sessionTabAction?: ReactNode; controllerTransitioning?: boolean; newWorkDisabled?: boolean; accountMoving?: boolean; accountMoveQueues?: boolean; onConversationWorkChange?: (state: typeof chatSurfaceWorkState) => void; reviewerTerminal?: { handleId: string; harness: string }; reviewerTarget?: { handleId: string; harness: string }; onOpenReviewerTerminal?: (target: { handleId: string; harness: string }) => void; onSelectChat?: () => void; shellTarget?: { handleId: string }; headerActions?: ReactNode }) => (
		<div data-testid="cloud-chat-surface" data-reports-read={reportsRead ? "true" : "false"} data-transitioning={controllerTransitioning ? "true" : "false"} data-new-work-disabled={newWorkDisabled ? "true" : "false"} data-account-moving={accountMoving ? "true" : "false"} data-account-move-queues={accountMoveQueues ? "true" : "false"}>
			<div data-testid="cloud-chat-header-actions">{headerActions}</div>
			{sessionTabAction}
			<button type="button" onClick={() => onConversationWorkChange?.({ ...chatSurfaceWorkState })}>report cloud chat work</button>
			<button type="button" onClick={() => onSelectChat?.()}>cloud chat tab</button>
			{cloudChatComesForward.current ? <RunOnMount run={onSelectChat} /> : null}
			<button type="button" onClick={() => onOpenFileAnnotation?.(cloudChip.reference, cloudChip.resolution)}>open cloud chip</button>
			{reviewerTerminal ? <button type="button" onClick={() => onOpenReviewerTerminal?.(reviewerTerminal)}>cloud reviewer tab</button> : null}
			<span data-testid="cloud-chat-target">{reviewerTarget ? `reviewer:${reviewerTarget.handleId}:${reviewerTarget.harness}` : shellTarget ? `shell:${shellTarget.handleId}` : "chat"}</span>
		</div>
	),
}));
vi.mock("./TerminalAgentControls", () => ({ TerminalAgentPickerRow: () => null }));
// The session tab's ⋮ menu is stood in for by its interface switch row, as a button.
vi.mock("./TabContextMenu", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./TabContextMenu")>();
	const { useContext } = await import("react");
	return {
		...actual,
		SessionTabMenuButton: () => {
			const menu = useContext(actual.SessionTabAgentMenuContext);
			const action = menu?.switchAction;
			if (!action) return null;
			return (
				<button disabled={action.disabled} onClick={action.run} title={action.reason} type="button">
					{menu.switchTarget === "chat" ? "Switch to chat UI" : "Switch to terminal UI"}
				</button>
			);
		},
	};
});
vi.mock("./chat/ReviewerChatSurface", () => ({
	ReviewerChatSurface: ({ reviewId }: { reviewId: string }) => (
		<div data-testid="reviewer-chat-surface">{reviewId}</div>
	),
}));
vi.mock("./chat/CloudReviewerChatSurface", () => ({
	CloudReviewerChatSurface: ({ reviewId }: { reviewId: string }) => (
		<div data-testid="reviewer-chat-surface">{reviewId}</div>
	),
}));
vi.mock("./CenterPane", () => ({
	CenterPane: ({
		agentInputDisabled,
		terminalSwitchingLabel,
		session,
		terminalGeneration,
		shellTerminals = [],
		onCloseShellTerminal,
		onSelectShellTerminal,
		onSelectSessionTerminal,
		onSessionTerminalAttached,
		onSelectReviewerTerminal,
		topbarActions,
		sessionTabAction,
		tabStripAction,
		workspaceTabs,
		workspaceTabActions,
		reviewerTerminal,
		reviewerChatContent,
		terminalTarget,
		auxiliaryTabOrder,
	}: {
		agentInputDisabled?: boolean;
		terminalSwitchingLabel?: string;
		session?: WorkspaceSession;
		terminalGeneration?: string;
		shellTerminals?: Array<{ handleId: string; title: string }>;
		onCloseShellTerminal?: (handleId: string) => void;
		onSelectShellTerminal?: (handleId: string) => void;
		onSelectSessionTerminal?: () => void;
		onSessionTerminalAttached?: (attached: boolean) => void;
		onSelectReviewerTerminal?: (target: { handleId: string; harness: string }) => void;
		topbarActions?: ReactNode;
		sessionTabAction?: ReactNode;
		tabStripAction?: ReactNode;
		workspaceTabs?: Array<{ key: string; content: ReactNode; onSelect: () => void }>;
		workspaceTabActions?: ReactNode;
		reviewerTerminal?: { handleId: string; harness: string };
		reviewerChatContent?: ReactNode;
		terminalTarget?: { kind: string; handleId?: string };
		auxiliaryTabOrder?: string[];
	}) => {
		useEffect(() => {
			if (autoAttachSessionTerminal.current && session?.cloud && session.runtimeConnected && (session.cloud.observedState === "running" || session.terminalGeneration)) {
				onSessionTerminalAttached?.(true);
			}
		}, [onSessionTerminalAttached, session?.cloud, session?.runtimeConnected, session?.terminalGeneration]);
		return (
		<div data-testid="terminal-center" data-terminal-switching-label={terminalSwitchingLabel} data-agent-input-disabled={agentInputDisabled ? "true" : "false"} data-terminal-generation={terminalGeneration ?? ""}>

			terminal center
			<div data-testid={`auxiliary-tab-order-tui-${session?.id ?? "none"}`}>
				{auxiliaryTabOrder?.join("|") ?? ""}
			</div>
			{topbarActions}
			{sessionTabAction}
			<div role="tablist">
				{workspaceTabs?.map((tab) => <div key={tab.key}>{tab.content}</div>)}
				{workspaceTabActions}
				{tabStripAction}
			</div>
			<div data-testid="terminal-target">
				{terminalTarget?.kind === "shell" ? terminalTarget.handleId : (terminalTarget?.kind ?? "worker")}
			</div>
			<div data-testid="session-tab">{session?.title ?? ""}</div>
			<div data-testid="reviewer-harness">{reviewerTerminal?.harness ?? ""}</div>
			{reviewerChatContent}
			{reviewerTerminal ? (
				<button type="button" onClick={() => onSelectReviewerTerminal?.(reviewerTerminal)}>
					select reviewer tab
				</button>
			) : null}
			<div data-testid="shell-tabs">{shellTerminals.map((s) => s.title).join(",")}</div>
			{shellTerminals.map((s) => (
				<button key={s.handleId} type="button" onClick={() => onSelectShellTerminal?.(s.handleId)}>
					select {s.title}
				</button>
			))}
			{shellTerminals.map((s) => (
				<button key={`close-${s.handleId}`} type="button" onClick={() => onCloseShellTerminal?.(s.handleId)}>
					close {s.title}
				</button>
			))}
			<button type="button" onClick={() => onSelectSessionTerminal?.()}>
				select agent tab
			</button>
		</div>
		);
	},
}));
vi.mock("./BrowserPanel", () => ({
	BrowserPanelView: ({
		poppedOut,
		onTogglePopOut,
	}: {
		poppedOut: boolean;
		onTogglePopOut: (next: boolean) => void;
	}) => (
		<button type="button" onClick={() => onTogglePopOut(!poppedOut)}>
			{poppedOut ? "browser center" : "browser rail"}
		</button>
	),
	useBrowserAnnotationQueue: () => ({
		status: "idle",
		error: "",
		queuedCount: 0,
		beginPicking: vi.fn(),
		cancelPicking: vi.fn(),
		enqueue: vi.fn(),
		failPicking: vi.fn(),
		retryQueued: vi.fn(),
	}),
}));
vi.mock("./SessionFileExplorer", () => ({
	SessionFileExplorer: ({
		hostId,
		isMaximized,
		onOpenFile,
		onSplitChange,
		onToggleMaximized,
		split,
	}: {
		hostId?: string;
		isMaximized?: boolean;
		onOpenFile?: (path: string, options?: import("./FileContentPane").FileOpenOptions) => void;
		onSplitChange?: (split: boolean) => void;
		onToggleMaximized?: (next: boolean) => void;
		split?: boolean;
	}) => {
		const topbarHost = useFilesTopbarHost();
		if (hostId?.startsWith("cloud:")) return <CloudFilesMock isMaximized={isMaximized} onOpenFile={onOpenFile} onToggleMaximized={onToggleMaximized} />;
		return <div>
			{topbarHost ? createPortal(<input aria-label="files filter" />, topbarHost) : null}
			<button type="button" onClick={() => onToggleMaximized?.(!isMaximized)}>
				{isMaximized ? "files center" : "files rail"}
			</button>
			<button type="button" onClick={() => onSplitChange?.(!split)}>
				{split ? "use unified diff" : "use split diff"}
			</button>
			{!isMaximized && onOpenFile ? (
				<>
					<span>file tree</span>
 <button type="button" onClick={()=>onOpenFile("src/App.tsx",{mode:"file",source:{kind:"snapshot",view:{branch:"feature",expectedTipSha:"a".repeat(40)},label:"feature · aaaaaaa"}})}>open historical src/App.tsx</button>
					<button type="button" onClick={() => onOpenFile("src/App.tsx", { mode: "file" })}>
						select src/App.tsx
					</button>
					<button type="button" onClick={() => onOpenFile("src/App.tsx", { mode: "diff" })}>
						open diff src/App.tsx in center
					</button>
					<button type="button" onClick={() => onOpenFile("src/App.tsx", { editing: true, mode: "file" })}>
						edit src/App.tsx in center
					</button>
				</>
			) : null}
		</div>
	},
}));
vi.mock("./SessionFileWorkspace", () => ({
	SessionFileWorkspace: ({ active, annotation, annotationRange, commitSha, fileKey, hostId, onDirtyChange, onSaveReady, initialEditing, initialLine, initialMode, initialRequestKey, onInitialLineConsumed, path, previousPath, scope, source, split }: {
		annotation: {
			begin: (target: { path: string; scope: string; side: string; surface: string }) => void;
			draftFor: (target: { path: string }) => string;
			setDraft: (target: { path: string }, draft: string) => void;
			targets: Array<{ path: string }>;
		};
		active: boolean;
		hostId?: string;
		initialEditing?: boolean;
		initialLine?: number;
		initialMode?: string;
		initialRequestKey?: number;
		onInitialLineConsumed?: (path: string, requestKey: number) => void;
		path: string;
		previousPath?: string;
		scope?: string;
		source?: { kind: string };
		split: boolean;
	} & Omit<Parameters<typeof CloudFileMock>[0], "initialMode" | "path" | "scope" | "source">) => {
		const mainViewVisible = useMainViewVisible();
		if (hostId?.startsWith("cloud:")) return <CloudFileMock annotationRange={annotationRange} commitSha={commitSha} fileKey={fileKey} initialMode={initialMode} onDirtyChange={onDirtyChange} onSaveReady={onSaveReady} path={path} scope={scope} source={source} />;
		return (
			<div data-active={String(active)} data-main-view-visible={String(mainViewVisible)} data-previous-path={previousPath} data-editing={String(Boolean(initialEditing))} data-line={initialLine} data-mode={initialMode} data-request-key={initialRequestKey} data-source={source?.kind ?? ""} data-split={String(split)} data-testid="session-file-workspace">
				{path}
				{initialLine != null ? <button onClick={() => onInitialLineConsumed?.(path, initialRequestKey ?? 0)} type="button">consume initial line</button> : null}
				<button onClick={() => annotation.begin({ path, scope: scope ?? "combined", side: "file", surface: "focused" })} type="button">header feedback</button>
				{annotation.targets.map((target) => <input aria-label="feedback draft" key={target.path} onChange={(event) => annotation.setDraft(target, event.target.value)} value={annotation.draftFor(target)} />)}
			</div>
		);
	},
}));
const cloudFileSave = vi.hoisted(() => vi.fn(async (_path?: string): Promise<true | CloudErrorCopy> => true));
const snapshotFileSave = vi.hoisted(() => vi.fn(async (): Promise<true | CloudErrorCopy> => ({ summary: "Read-only snapshot", retryable: false })));
function CloudFileMock({ annotationRange, commitSha, fileKey, initialMode, path, scope, source, onDirtyChange, onSaveReady }: { fileKey?: string; annotationRange?: { line: number; endLine: number; lines: Array<{ newNo: number | null }> }; commitSha?: string; initialMode?: string; path: string; scope?: string; source?: { kind: string; view?: { prNumber?: number }; commitShas?: string[] }; onDirtyChange?: (path: string, dirty: boolean) => void; onSaveReady?: (path: string, save: (() => Promise<true | CloudErrorCopy>) | null) => void }) {
		const tabKey = fileKey ?? path;
		const [dirty, setDirty] = useState(false);
		const save = source?.kind === "snapshot" ? snapshotFileSave : cloudFileSave;
		useEffect(() => {
			// Like the real pane: a successful save leaves the file clean.
			const saveFile = async () => {
				const saved = await save(tabKey);
				if (saved === true) setDirty(false);
				return saved;
			};
			onSaveReady?.(tabKey, saveFile);
			return () => onSaveReady?.(tabKey, null);
		}, [onSaveReady, tabKey, save]);
		useEffect(() => { onDirtyChange?.(tabKey, dirty); }, [onDirtyChange, tabKey, dirty]);
		useEffect(() => () => onDirtyChange?.(tabKey, false), [onDirtyChange, tabKey]);
		return <><div data-commit={commitSha ?? ""} data-mode={initialMode} data-range={annotationRange ? `${annotationRange.line}-${annotationRange.endLine}:${annotationRange.lines.map((row) => row.newNo).join(",")}` : ""} data-scope={scope ?? ""} data-source={source ? `${source.kind}:${source.view?.prNumber ?? ""}:${source.commitShas?.join(",") ?? ""}` : ""} data-testid="cloud-file-workspace">{path}</div><button onClick={() => setDirty(true)} type="button">edit cloud file</button></>;
}
function CloudFilesMock({ isMaximized, onOpenFile, onToggleMaximized }: { isMaximized?: boolean; onOpenFile?: (path: string, options?: import("./FileContentPane").FileOpenOptions) => void; onToggleMaximized?: (next: boolean) => void }) {
	return (
		<>
			<button onClick={() => onOpenFile?.("src/cloud.ts")} type="button">open cloud file</button>
			<button onClick={() => onOpenFile?.("src/other.ts")} type="button">open other cloud file</button>
			<button onClick={() => onOpenFile?.("src/cloud.ts", { mode: "file", source: { kind: "snapshot", view: { branch: "feature", expectedTipSha: "a".repeat(40) }, label: "feature" } })} type="button">open cloud snapshot</button>
			{onToggleMaximized ? <button onClick={() => onToggleMaximized(!isMaximized)} type="button">{isMaximized ? "cloud files center" : "cloud files rail"}</button> : null}
		</>
	);
}
// What the session view tells the cloud notification reader.
vi.mock("./CloudSessionNotificationReader", () => ({
	CloudSessionNotificationReader: ({ conversationShown = true }: { conversationShown?: boolean }) => (
		<span data-conversation-shown={conversationShown ? "true" : "false"} data-testid="cloud-notification-reader" />
	),
}));
const { browserDestroy, browserOpenLink, browserViewOptions, browserViewState } = vi.hoisted(() => ({
	browserDestroy: vi.fn(),
	browserOpenLink: vi.fn(async (_url: string) => undefined),
	browserViewOptions: { current: undefined as { active: boolean; sessionId: string; previewUnavailable: boolean; sessionEnded: boolean } | undefined },
	browserViewState: { url: "", tabCount: 1, agentBrowserActive: false, agentBrowserActivity: null as ObservedBrowserAgentActivity | null },
}));
vi.mock("../hooks/useBrowserView", () => ({
	useBrowserView: (options: { active: boolean; sessionId: string; previewUnavailable: boolean; sessionEnded: boolean }) => {
		browserViewOptions.current = options;
		return {
			viewId: "browser:sess-1",
			navState: {
				viewId: "browser:sess-1",
				url: browserViewState.url,
				title: browserViewState.url ? "Calculator" : "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			},
			slotRef: vi.fn(),
			navigate: vi.fn(),
			goBack: vi.fn(),
			goForward: vi.fn(),
			reload: vi.fn(),
			stop: vi.fn(),
			tabs: browserViewState.tabCount ? [{ id: "t1", url: "http://127.0.0.1:4173/", title: "Calculator", active: true }] : [],
			activeTabId: browserViewState.tabCount ? "t1" : "",
			tabNotice: "",
			agentBrowserActive: browserViewState.agentBrowserActive,
			agentBrowserActivity: browserViewState.agentBrowserActivity,
			selectTab: vi.fn(),
			closeTab: vi.fn(),
			annotationMode: false,
			setAnnotationMode: vi.fn(),
			destroy: browserDestroy,
			openLink: browserOpenLink,
		};
	},
}));
function ArtifactsViewMock({
	onRequestConsumed,
	request,
}: {
	onRequestConsumed?: (key: number) => void;
	request?: { feedback?: boolean; path: string; key: number } | null;
}) {
	useEffect(() => {
		if (!request?.feedback) return;
		artifactFeedbackConsumes.push(request.key);
		onRequestConsumed?.(request.key);
	}, [onRequestConsumed, request]);
	return <div>
		<span>artifacts view</span>
		{request ? <span>{`selected ${request.path}`}</span> : null}
		{request?.feedback ? <span>{`feedback request ${request.key}`}</span> : null}
	</div>;
}
const deviceRevealWatcherProps = vi.hoisted(() => ({
	current: undefined as undefined | { enabled: boolean; onReveal: () => void; sessionId: string; terminated: boolean },
}));
vi.mock("./DeviceRevealWatcher", () => ({
	DeviceRevealWatcher: (props: { enabled: boolean; onReveal: () => void; sessionId: string; terminated: boolean }) => {
		deviceRevealWatcherProps.current = props;
		return null;
	},
}));
vi.mock("./ArtifactFileView", () => ({ ArtifactFileView: () => null }));
vi.mock("../hooks/useArtifactFileChanges", () => ({ useArtifactFileChanges: () => undefined }));
vi.mock("./SessionInspector", async () => {
	const { createContext, useContext } = await import("react");
	const { AppLink } = await import("./AppLink");
	const InspectorPanelVisibleContext = createContext(true);
	return {
	InspectorPanelVisibleContext,
	inspectorPanelDef: (id: string) => ({ icon: null, labelKey: id === "reviews" ? "inspector.reviewTab" : "inspector.summary" }),
	SessionInspector: ({
		artifactRequest,
		filesView,
		isInspectorVisible: isInspectorVisibleProp,
		onArtifactRequestConsumed,
		onOpenArtifact,
		onOpenFiles,
		onOpenReviewFile,
		onOpenReviewerChat,
		onToggleBrowserPopOut,
		onViewChange,
		onViewPRThreadInDiff,
		onWorkerMessageSent,
		view,
	}: {
		artifactRequest?: { feedback?: boolean; path: string; key: number } | null;
		filesView?: ReactNode;
		isInspectorVisible?: boolean;
		onArtifactRequestConsumed?: (key: number) => void;
		onOpenArtifact?: (target: { feedback?: boolean; fullscreen?: boolean; path: string }) => void;
		onOpenFiles?: () => void;
		onOpenReviewFile?: (target: { line?: number; path: string }) => void;
		onOpenReviewerChat?: (reviewId: string) => void;
		onToggleBrowserPopOut?: (next: boolean) => void;
		onViewChange?: (view: InspectorView) => void;
		onViewPRThreadInDiff?: (target: { line?: number; path: string; threadId?: string; source?: import("../hooks/useSessionWorkspaceFiles").FilesSource }) => void;
		onWorkerMessageSent?: () => void;
		view?: string;
	}) => {
		const panelVisible = useContext(InspectorPanelVisibleContext);
		const isInspectorVisible = isInspectorVisibleProp ?? panelVisible;
		inspectorVisibilityRenders.push(isInspectorVisible);
		return (
			<div>
				<button role="tab" type="button" onClick={() => onViewChange?.("summary")}>
					Summary
				</button>
				<button role="tab" type="button" onClick={() => onViewChange?.("reviews")}>
					Reviews
				</button>
				<button role="tab" type="button" onClick={() => onViewChange?.("browser")}>
					Browser
				</button>
				<div data-browser-dock-target="">
					<button
						type="button"
						data-view={view}
						onClick={() => onToggleBrowserPopOut?.(true)}
					>
						pop browser
					</button>
				</div>
				<button type="button" onClick={onOpenFiles}>
					open files
				</button>
				<button type="button" onClick={() => onOpenArtifact?.({ feedback: true, path: "report.html" })}>
					open artifact feedback
				</button>
				<button type="button" onClick={() => onOpenArtifact?.({ fullscreen: true, path: "report.md" })}>
					open artifact full screen
				</button>
				<button type="button" onClick={() => onViewPRThreadInDiff?.({ path: "src/menu.tsx", line: 12, threadId: "t-1", source: { kind: "snapshot", view: { prNumber: 7, sourceUrl: "https://github.com/acme/app/pull/7" }, label: "PR #7" } })}>
					view pr thread in diff
				</button>
				<button type="button" onClick={() => onOpenReviewFile?.({ path: "src/panel.tsx", line: 42 })}>
					view review file
				</button>
				<button type="button" onClick={() => onOpenReviewFile?.({ path: "notes.txt" })}>
					view review basename
				</button>
				<button type="button" onClick={() => onOpenReviewerChat?.("review-1")}>
					open reviewer chat
				</button>
				<button type="button" onClick={onWorkerMessageSent}>
					send review feedback
				</button>
				<AppLink href="https://github.com/acme/app/pull/7">open pr on github</AppLink>
				{view === "files" ? filesView : null}
				{view === "artifacts" ? (
					<ArtifactsViewMock onRequestConsumed={onArtifactRequestConsumed} request={artifactRequest} />
				) : null}
			</div>
		);
	},
	};
});
vi.mock("../lib/shell-context", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/shell-context")>(),
	useShell: () => ({ daemonStatus: { state: "ready" }, linkedTerminal }),
}));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	workspaceQueryKeyForHost: (hostId?: string) => hostId ? ["remote-workspaces", hostId] : ["workspaces"],
	toCloudWorkspaceSession: (session: WorkspaceSession) => session,
	refetchCloudProjectsForUnknownSessions: vi.fn(),
	refreshCloudSessionLifecycle: refreshCloudSessionLifecycleMock,
	useCloudSessionQuery: (orgId: string | undefined, sessionId: string, enabled: boolean, poll?: boolean) => {
		cloudSessionLookup(orgId, sessionId, enabled);
		cloudSessionPoll(poll);
		return cloudSessionQueryState;
	},
	cloudSessionsQueryKey: ["cloud-sessions"],
	useRemoteSessionProject: () => undefined,
	useRemoteHostWorkspacesQuery: () => ({ data: undefined }),
	useRemoteWorkspaces: () => ({ data: [], failedHostIds: [] }),
	workspaceQueryKey: ["workspaces"],
	workspaceQueryOptions: { queryKey: ["workspaces"], queryFn: async () => workspaceQueryState.data ?? [] },
	useWorkspaceQuery: () => ({
		data: workspaceQueryState.data,
		isLoading: workspaceQueryState.isLoading,
	}),
	useWorkspaceSession: (sessionId: string, hostId?: string, localLookupEnabled?: boolean) => {
		workspaceSessionLookup(sessionId, hostId, localLookupEnabled);
		return ({
		data: workspaceQueryState.data
			?.flatMap((workspace) => workspace.sessions)
			.find((session) => session.id === sessionId) ?? workspaceQueryState.fallback,
		isLoading: workspaceQueryState.directLoading ?? workspaceQueryState.isLoading,
		isStale: workspaceQueryState.isStale ?? false,
		});
	},
}));
// Standalone shell terminals are orthogonal to the split under test, and their
// real hooks would need a QueryClientProvider this suite deliberately omits.
vi.mock("../hooks/useShellTerminals", () => ({
	adoptedShellHandle: (handleId: string) => adoptedShellHandles.get(handleId),
	isPendingShellHandle: (handleId: string) => handleId.startsWith("pending-shell:"),
	shellTabIdentity: (handleId: string) => [...adoptedShellHandles].find(([, adopted]) => adopted === handleId)?.[0] ?? handleId,
	useShellTerminals: () => ({ data: shellTerminalsState.loaded ? shellTerminalsState.data : undefined, isLoading: !shellTerminalsState.loaded }),
	useOpenShellTerminal: () => ({ open: openShellTerminalMock, isPending: false }),
	useCloseShellTerminal: () => ({
		mutate: closeShellTerminalMock,
		// Settles on the mock's callbacks, like the real mutation does.
		mutateAsync: (handleId: string) =>
			new Promise<void>((resolve, reject) => {
				closeShellTerminalMock(handleId, {
					onSuccess: () => resolve(),
					onError: (error: unknown) => reject(error),
				});
			}),
	}),
	useRenameShellTerminal: () => ({ mutate: vi.fn() }),
}));

type TestShell = (typeof shellTerminalsState.data)[number];

// Mirrors useOpenShellTerminal().open(): each call shows a pending tab at once;
// finish() resolves its create, replacing the tab's row with its shell and
// recording what it became, as the real hook does.
function mockShellCreation() {
	const opens: TestShell[] = [];
	openShellTerminalMock.mockImplementation(
		(input: { projectId?: string; sessionId?: string }) => {
			const pending = {
				handleId: `pending-shell:${opens.length + 1}`,
				projectId: input.projectId,
				sessionId: input.sessionId,
				workingDir: "",
				title: `Terminal ${opens.length + 1}`,
				createdAt: "2026-08-31T00:00:00Z",
				optimistic: true as const,
			};
			opens.push(pending);
			shellTerminalsState.data = [...shellTerminalsState.data, pending];
			return pending;
		},
	);
	return (index: number, shell: TestShell, view: { rerender: (ui: ReactNode) => void }, sessionId = "sess-1") => {
		const pending = opens[index]!;
		shellTerminalsState.data = shellTerminalsState.data.map((candidate) =>
			candidate.handleId === pending.handleId ? shell : candidate,
		);
		adoptedShellHandles.set(pending.handleId, shell.handleId);
		view.rerender(<SessionView sessionId={sessionId} />);
	};
}

function workerSession(sessionId: string): WorkspaceSession {
	const session = workspaces[0].sessions.find((item) => item.id === sessionId);
	if (!session) throw new Error(`missing test session ${sessionId}`);
	return session;
}

function testInterfaceTransition(
	id: string,
	phase: NonNullable<NonNullable<typeof interfaceTransitionState.status>["transition"]>["phase"],
) {
	return {
		id,
		sessionId: "sess-1",
		sourceMode: "chat" as const,
		targetMode: "tui" as const,
		policy: "interrupt" as const,
		historyPolicy: "strict" as const,
		phase,
		createdAt: "2026-08-26T09:00:00.000Z",
		updatedAt: "2026-08-26T09:00:01.000Z",
	};
}

function inspectorOpen(sessionId: string): boolean {
	return inspectorIsOpen(useUiStore.getState().inspectorSessions, sessionId);
}

function browserUnseen(sessionId: string): boolean {
	return Boolean(useUiStore.getState().inspectorSessions[sessionId]?.browserUnseen);
}

function inspectorButton(): HTMLElement {
	const button = screen.getByText("pop browser").closest("button");
	if (!button) throw new Error("missing inspector button");
	return button;
}

async function unsafeChatLeaveDialog(): Promise<HTMLElement> {
	return screen.findByRole("dialog", { name: "Discard unsafe Chat draft state?" });
}

async function confirmUnsafeChatLeave(): Promise<HTMLElement> {
	const dialog = await unsafeChatLeaveDialog();
	fireEvent.click(within(dialog).getByRole("button", { name: "Leave chat" }));
	return dialog;
}

function render(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return {
		...rtlRender(ui, {
			wrapper: ({ children }) => (
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<SessionTopbarProvider><PageTopbarSurface notifications>{children}</PageTopbarSurface></SessionTopbarProvider>
					</TooltipProvider>
				</QueryClientProvider>
			),
		}),
		client,
	};
}

/** A PR the session's summary reports, as the inspector reads it. */
function prSummaryFixture(number: number, url: string): SessionPRSummary {
	return {
		...noPRDetails(),
		url,
		htmlUrl: url,
		number,
		title: `PR ${number}`,
		state: "open",
		provider: "github",
		repo: "acme/app",
		author: "ada",
		sourceBranch: `feat/${number}`,
		targetBranch: "main",
		headSha: `sha-${number}`,
		additions: 1,
		deletions: 0,
		changedFiles: 1,
		ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [] },
		review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		mergeability: { state: "mergeable", reasons: [], prUrl: url, conflictFiles: [] },
		updatedAt: "2026-06-15T12:00:00Z",
	};
}


/** The tab strip's `+` opens a menu; its first row opens a terminal. */
function openNewTerminal() {
	fireEvent.pointerDown(screen.getByRole("button", { name: "New tab" }), { button: 0, ctrlKey: false });
	fireEvent.click(screen.getByRole("menuitem", { name: "New terminal" }));
}
describe("SessionView", () => {
	function inspectorWidthVariable() {
		return screen
			.getByTestId("panel-group")
			.querySelector<HTMLElement>('[data-slot="inspector-gap"]')
			?.style.getPropertyValue("--ao-inspector-w");
	}

	function inspectorPanelWidthVariable() {
		return screen.getByTestId("panel-inspector").style.getPropertyValue("--ao-inspector-w");
	}

	beforeEach(() => {
		cloudGateState.cloudEnabled = true;
		for (const sessionId of ["sess-1", "sess-2", "sess-orch", "sess-cross-project"]) {
			setChatDraftBoundary(sessionId, "composer", undefined);
			setChatDraftBoundary(sessionId, "inline-edit", undefined);
		}
		routeBlockerState.options = undefined;
		routeBlockerState.files = undefined;
		inspectorVisibilityRenders.length = 0;
		chatSurfaceRenders.length = 0;
		artifactFeedbackConsumes.length = 0;
		chatSurfaceTransitionRenders.length = 0;
		nativeFullScreenMock.mockReturnValue(false);
		window.localStorage.clear();
		for (const session of workspaces.flatMap((workspace) => workspace.sessions)) {
			delete session.activity;
			delete session.lastUserMessageAt;
			delete session.cloud;
			delete session.previewUrl;
			delete session.previewRevision;
			delete session.isTerminated;
			delete session.runtimeConnected;
			delete session.needsResume;
			delete session.cloud;
			session.status = "working";
			session.provider = "claude-code";
			delete session.mode;
			delete session.cloud;
			session.prs = [];
		}
		workspaceQueryState.data = workspaces;
		workspaceQueryState.isLoading = false;
		workspaceQueryState.directLoading = undefined;
		workspaceQueryState.fallback = undefined;
		workspaceQueryState.isStale = undefined;
		useUiStore.setState({
			activeShellTerminalHandleId: null,
			developerMode: false,
			workspaceFileOpenRequest: null,
			// Opening a session leaves the inspector closed (covered by the
			// "keeps the inspector closed" test); most tests here exercise the
			// open rail, so start the workers the way a user left them: open.
			inspectorSessions: {
				"sess-1": { isOpen: true, view: "summary" },
				"sess-2": { isOpen: true, view: "summary" },
				"sess-cross-project": { isOpen: true, view: "summary" },
			},
			isSidebarOpen: true,
			isQuickDetailsOpen: true,
			visibleTerminalKindBySession: {},
		});
		useTerminalResetStore.setState({ baselineEpoch: {}, nonces: {}, reconnecting: {} });
		browserDestroy.mockReset();
		browserViewOptions.current = undefined;
		browserViewState.url = "";
		browserViewState.tabCount = 1;
		browserViewState.agentBrowserActive = false;
		browserViewState.agentBrowserActivity = null;
		shellTerminalsState.data = [];
		shellTerminalsState.loaded = true;
		navigateMock.mockReset();
		openShellTerminalMock.mockReset();
		adoptedShellHandles.clear();
		openShellTerminalMock.mockImplementation((input: { projectId?: string; sessionId?: string }) => ({
			handleId: "pending-shell:test",
			projectId: input.projectId,
			sessionId: input.sessionId,
			workingDir: "",
			title: "Terminal 1",
			createdAt: "2026-08-31T00:00:00Z",
			optimistic: true,
		}));
		closeShellTerminalMock.mockReset();
		cloudResumeMock.mockReset();
		cloudResumeMock.mockResolvedValue({ session: {} });
		cloudRetryStartupMock.mockReset();
		cloudRetryStartupMock.mockResolvedValue({ session: {} });
		cloudReviewGetMock.mockReset();
		cloudReviewGetMock.mockResolvedValue({ sessionId: "sess-2", reviews: [], runs: [] });
		cloudGetSessionMock.mockReset();
		subscribeSessionEventsMock.mockClear();
		refreshCloudSessionLifecycleMock.mockClear();
		listSessionEventsMock.mockReset();
		listSessionEventsMock.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		getCloudSessionMock.mockReset();
		autoAttachSessionTerminal.current = true;
		cloudGetSessionMock.mockResolvedValue({ session: { activityState: "idle", status: "idle" } });
		interfaceTransitionMock.start.mockReset();
		interfaceTransitionMock.refreshStatus.mockReset();
		interfaceTransitionMock.refreshStatus.mockImplementation(
			async () => interfaceTransitionState.status,
		);
		interfaceTransitionMock.resetStartError.mockReset();
		interfaceTransitionMock.cancel.mockReset();
		interfaceTransitionMock.acknowledgeNotice.mockReset();
		interfaceTransitionState.starting = false;
		interfaceTransitionState.startingPolicy = undefined;
		interfaceTransitionState.startingTarget = undefined;
		interfaceTransitionState.settling = false;
		interfaceTransitionState.startError = undefined;
		interfaceTransitionState.status = undefined;
		cloudSessionQueryState.data = undefined;
		cloudSessionQueryState.isLoading = false;
		cloudSessionQueryState.isError = false;
		cloudSessionQueryState.error = null;
		forgetSharedSessions();
		settingsState.chatHarnesses = undefined;
		chatSurfaceWorkState.controllerBusy = false;
		chatSurfaceWorkState.hasRunningTurn = false;
		chatSurfaceWorkState.queuedTurnCount = 0;
		reviewGetMock.mockReset();
		resumeAgentPostMock.mockReset();
		resumeAgentPostMock.mockResolvedValue({ data: {}, error: undefined });
		chatViewPostMock.mockReset().mockResolvedValue({ error: undefined });
		reviewGetMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return { data: { agents: [] }, error: undefined };
			if (path === "/api/v1/sessions/{sessionId}/workspace/manifest") {
				return {
					data: {
						sessionId: "sess-1",
						files: [],
						truncated: false,
						sections: { staged: [], unstaged: [], untracked: [], committed: [] },
						commits: [],
						summary: { files: 0, additions: 0, deletions: 0 },
					},
					error: undefined,
				};
			}
			return { data: { reviewerHandleId: "", reviews: [], runs: [] }, error: undefined };
		});
	});

	it("keeps a PR tab open beside the chat when already docked there", () => {
		const url = "https://github.com/acme/app/pull/7";
		const worker = workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === "sess-1")!;
		worker.prs = [{ number: 7, state: "open", url, title: "Seven" } as unknown as WorkspaceSession["prs"][number]];
		try {
			openPRTab("sess-1", url);
			render(<SessionView sessionId="sess-1" />);
			expect(screen.getByTestId("pr-tab-pane")).toBeInTheDocument();
		} finally {
			resetPRTabs();
			worker.prs = [];
		}
	});

	it("gives early typing to the chat opened in a tab while it covers the session's own", () => {
		const worker = workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === "sess-1")!;
		const { mode } = worker;
		worker.mode = "chat";
		tabChatsState.chats = [{ ...worker, id: "tab-1", kind: undefined, title: "Codex", provider: "codex" }];
		const takers = () => screen.getAllByTestId("chat-surface").map((surface) => surface.dataset.earlyTyping);
		try {
			render(<SessionView sessionId="sess-1" />);
			expect(takers()).toContain("sess-1:sess-1");
			act(() => activatePRTab("sess-1", tabChatTab("tab-1")));
			expect(takers()).toEqual(["sess-1:null", "tab-1:sess-1"]);
		} finally {
			worker.mode = mode;
			tabChatsState.chats = [];
			resetPRTabs();
		}
	});

	it("shows a chat opened in a tab over the session's own, says when one failed, and ends only that chat once an unsaved draft is confirmed", () => {
		const worker = workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === "sess-1")!;
		tabChatsState.chats = [
			{ ...worker, id: "tab-1", kind: undefined, mode: "chat", title: "Codex", provider: "codex" },
			{ ...worker, id: "tab-2", kind: undefined, mode: "chat", title: "Claude Code", provider: "claude-code", provisionState: "failed" },
		];
		try {
			render(<SessionView sessionId="sess-1" />);
			const pane = document.querySelector('[data-tab-chat="tab-1"]')!;
			expect(pane).toHaveClass("invisible");
			act(() => activatePRTab("sess-1", tabChatTab("tab-2")));
			expect(document.querySelector('[data-tab-chat="tab-2"]')).toHaveTextContent("Session failed to start");
			act(() => activatePRTab("sess-1", tabChatTab("tab-1")));
			expect(pane).not.toHaveClass("invisible");
			act(() => setChatDraftBoundary("tab-1", "composer", "persistence-failed"));
			fireEvent.click(screen.getByRole("button", { name: "Close Codex", hidden: true }));
			expect(tabChatsState.close).not.toHaveBeenCalled();
			fireEvent.click(screen.getByRole("button", { name: "Leave chat" }));
			expect(tabChatsState.close.mock.calls).toEqual([["tab-1"]]);
			expect(pane).toHaveClass("invisible");
		} finally {
			tabChatsState.chats = [];
			setChatDraftBoundary("tab-1", "composer", undefined);
			resetPRTabs();
		}
	});

	it("draws a docked sidebar panel's tab beside the chat", () => {
		try {
			openPRTab("sess-1", panelTabId("reviews"));
			render(<SessionView sessionId="sess-1" />);
			expect(document.querySelector('[data-docked-panel="reviews"]')).not.toBeNull();
		} finally {
			resetPRTabs();
		}
	});

	it("keeps the tab of a PR the summary found before the session's facts did", async () => {
		const url = "https://github.com/acme/app/pull/9";
		const defaultGet = reviewGetMock.getMockImplementation()!;
		reviewGetMock.mockImplementation(async (path: string, ...args: unknown[]) => path === "/api/v1/sessions/{sessionId}/pr"
			? { data: { prs: [prSummaryFixture(9, url)], linkedPrs: [] }, error: undefined }
			: defaultGet(path, ...args));
		try {
			openPRTab("sess-1", url);
			render(<SessionView sessionId="sess-1" />);
			await waitFor(() => expect(reviewGetMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/pr", expect.anything()));
			// The workspace facts don't list PR #9 yet; its tab stays open.
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
			expect(screen.getByTestId("pr-tab-pane")).toBeInTheDocument();
		} finally {
			resetPRTabs();
		}
	});

	it("keeps a PR's tab mounted behind the others, so coming back finds it as it was", () => {
		const url = "https://github.com/acme/app/pull/7";
		const worker = workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === "sess-1")!;
		worker.prs = [{ number: 7, state: "open", url, title: "Seven" } as unknown as WorkspaceSession["prs"][number]];
		try {
			openPRTab("sess-1", url);
			render(<SessionView sessionId="sess-1" />);
			const pane = screen.getByTestId("pr-tab-pane");
			expect(pane.parentElement).not.toHaveClass("invisible");

			act(() => deactivatePRTab("sess-1"));
			expect(screen.getByTestId("pr-tab-pane")).toBe(pane);
			expect(pane.parentElement).toHaveClass("invisible");

			act(() => activatePRTab("sess-1", url));
			expect(screen.getByTestId("pr-tab-pane")).toBe(pane);
			expect(pane.parentElement).not.toHaveClass("invisible");
		} finally {
			resetPRTabs();
			worker.prs = [];
		}
	});

	it("lets go of a selected shell when a PR's tab opens, so the shell changing doesn't take the view back", () => {
		const url = "https://github.com/acme/app/pull/7";
		const worker = workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === "sess-1")!;
		worker.prs = [{ number: 7, state: "open", url, title: "Seven" } as unknown as WorkspaceSession["prs"][number]];
		const shell = { handleId: "sh-a", sessionId: "sess-1", title: "build", workingDir: "/p", createdAt: "2026-07-24T00:00:00Z" };
		shellTerminalsState.data = [shell];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			act(() => useUiStore.getState().setActiveShellTerminal("sh-a"));
			act(() => openPRTab("sess-1", url));
			const pane = screen.getByTestId("pr-tab-pane");
			expect(pane.parentElement).not.toHaveClass("invisible");
			expect(useUiStore.getState().activeShellTerminalHandleId).toBeNull();

			// The shell's title changes, as a running command renames it.
			shellTerminalsState.data = [{ ...shell, title: "build (watching)" }];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(screen.getByTestId("pr-tab-pane").parentElement).not.toHaveClass("invisible");
		} finally {
			resetPRTabs();
			worker.prs = [];
			shellTerminalsState.data = [];
		}
	});

	it("opens the Artifacts view for an artifact and consumes its feedback request once", async () => {
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open artifact feedback" }));

		// Request keys count across the app's life, so only how many were consumed matters.
		await waitFor(() => expect(artifactFeedbackConsumes).toHaveLength(1));
		await waitFor(() => expect(screen.queryByText(/^feedback request /)).not.toBeInTheDocument());
		expect(screen.getByText("artifacts view")).toBeInTheDocument();
		expect(screen.getByText("selected report.html")).toBeInTheDocument();
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
		expect(inspectorOpen("sess-1")).toBe(true);

		fireEvent.click(screen.getByRole("tab", { name: "Summary" }));
		expect(screen.queryByText("artifacts view")).not.toBeInTheDocument();
		expect(artifactFeedbackConsumes).toHaveLength(1);
	});

	it("opens the workspace changes from Files after an artifact was opened", async () => {
		useUiStore.getState().setFilesSelection("sess-1", { branch: { kind: "branch", name: "main" }, changes: { kind: "commits", shas: [] } });
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open artifact feedback" }));
		await waitFor(() => expect(screen.getByText("artifacts view")).toBeInTheDocument());

		fireEvent.click(screen.getByRole("button", { name: "open files" }));

		// Files opens on the checked-out branch's default review.
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.filesSelection).toBeUndefined();
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("files");
		expect(screen.queryByText("artifacts view")).not.toBeInTheDocument();
	});

	it.each(["idle", "exited"] as const)("automatically resumes imported history once on opening when activity is %s", async (state) => {
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.needsResume = true;
		session.status = "working";
		session.activity = { state, lastActivityAt: "" };
		const view = render(<StrictMode><SessionView sessionId="sess-1" /></StrictMode>);
		expect(chatSurfaceTransitionRenders[0]).toBe(true);
		await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(1));
		expect(resumeAgentPostMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
			params: { path: { sessionId: "sess-1" } },
		});
		await waitFor(() => expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "false"));
		view.rerender(<StrictMode><SessionView sessionId="sess-1" /></StrictMode>);
		await act(async () => {});
		expect(resumeAgentPostMock).toHaveBeenCalledTimes(1);
		session.needsResume = undefined;
	});

	it("connects each imported chat on navigation without flashing a stopped surface", async () => {
		for (const id of ["sess-1", "sess-2"]) {
			const session = workerSession(id);
			session.mode = "chat";
			session.needsResume = true;
			session.activity = { state: "idle", lastActivityAt: "" };
		}
		const view = render(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(view.client.isMutating()).toBe(0));
		chatSurfaceTransitionRenders.length = 0;
		view.rerender(<SessionView sessionId="sess-2" />);
		expect(chatSurfaceTransitionRenders[0]).toBe(true);
		await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(2));
		expect(resumeAgentPostMock).toHaveBeenLastCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
			params: { path: { sessionId: "sess-2" } },
		});
	});

	it("resumes only the opened stopped session once, including in StrictMode", async () => {
		for (const session of workspaces[0].sessions) {
			session.status = "exited";
			session.activity = { state: "exited", lastActivityAt: "" };
		}
		const view = render(<StrictMode><SessionView sessionId="sess-1" /></StrictMode>);
		await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(1));
		expect(resumeAgentPostMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
			params: { path: { sessionId: "sess-1" } },
		});
		view.rerender(<StrictMode><SessionView sessionId="sess-1" /></StrictMode>);
		await act(async () => {});
		expect(resumeAgentPostMock).toHaveBeenCalledTimes(1);
	});

	it("retains the previous path when opening an old-side renamed PR annotation", async () => {
		workerSession("sess-1").mode="chat";
		render(<SessionView sessionId="sess-1"/>);
		const reference:import("../../shared/chat-file-reference").ChatFileReference={id:"pr-rename",sessionId:"sess-1",order:1,path:"new.ts",previousPath:"old.ts",source:{kind:"pull_request",number:42,url:"https://example.test/repo/pull/42",snapshot:"head"},scope:"committed",side:"old",endSide:"old",line:2,endLine:2,lines:[{kind:"del",side:"old",oldNo:2,newNo:null,text:"old code"}],truncated:false};
		await act(async()=>{annotationOpen.current!(reference,{state:"unchanged",path:"new.ts",line:2,endLine:2})});
		expect(await screen.findByTestId("session-file-workspace")).toHaveAttribute("data-previous-path","old.ts");
		expect(screen.getByTestId("session-file-workspace")).toHaveTextContent("new.ts");
	});

	it("hides the stopped Chat banner from the first render until automatic resume settles", async () => {
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "exited";
		session.activity = { state: "exited", lastActivityAt: "" };
		let finishResume!: (value: { data: object; error: undefined }) => void;
		resumeAgentPostMock.mockImplementation(() => new Promise((resolve) => { finishResume = resolve; }));
		render(<SessionView sessionId="sess-1" />);
		expect(chatSurfaceTransitionRenders[0]).toBe(true);
		await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(1));
		expect(chatSurfaceTransitionRenders.every(Boolean)).toBe(true);
		await act(async () => {
			session.activity = { state: "idle", lastActivityAt: "" };
			session.status = "working";
			finishResume({ data: {}, error: undefined });
		});
		await waitFor(() => expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "false"));
	});

	it("does not restart an agent that exits while its session is already open", async () => {
		const session = workerSession("sess-1");
		session.activity = { state: "idle", lastActivityAt: "" };
		const view = render(<SessionView sessionId="sess-1" />);
		session.status = "exited";
		session.activity = { state: "exited", lastActivityAt: "" };
		view.rerender(<SessionView sessionId="sess-1" />);
		await act(async () => {});
		expect(resumeAgentPostMock).not.toHaveBeenCalled();
	});

	it("keeps terminated sessions stopped when opened", async () => {
		const session = workerSession("sess-1");
		session.isTerminated = true;
		session.status = "terminated";
		session.activity = { state: "exited", lastActivityAt: "" };
		render(<SessionView sessionId="sess-1" />);
		await act(async () => {});
		expect(resumeAgentPostMock).not.toHaveBeenCalled();
	});

	it.each([false, true])("retries a failed automatic resume once, then leaves it stopped for manual retry (imported=%s)", async (imported) => {
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "exited";
		session.activity = { state: "exited", lastActivityAt: "" };
		session.needsResume = imported;
		resumeAgentPostMock.mockRejectedValue(new Error("provider unavailable"));
		const priorToast = useUiStore.getState().globalToast;
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const view = render(<SessionView sessionId="sess-1" />);
		try {
			await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(1));
			await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
		} finally {
			vi.useRealTimers();
		}
		await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(view.client.isMutating()).toBe(0));
		expect(useUiStore.getState().globalToast).toBe(priorToast);
		expect(chatSurfaceTransitionRenders[0]).toBe(true);
		expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "false");
		view.rerender(<SessionView sessionId="sess-1" />);
		await act(async () => {});
		expect(resumeAgentPostMock).toHaveBeenCalledTimes(2);
	});

	it("drops the automatic retry when the user moves to another session during the wait", async () => {
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "exited";
		session.activity = { state: "exited", lastActivityAt: "" };
		resumeAgentPostMock.mockRejectedValue(new Error("provider unavailable"));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const view = render(<SessionView sessionId="sess-1" />);
		try {
			await waitFor(() => expect(resumeAgentPostMock).toHaveBeenCalledTimes(1));
			view.rerender(<SessionView sessionId="sess-2" />);
			await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
		} finally {
			vi.useRealTimers();
		}
		await waitFor(() => expect(view.client.isMutating()).toBe(0));
		expect(resumeAgentPostMock).toHaveBeenCalledTimes(1);
	});

	it("keeps a newly selected Cloud session mounted while its row resolves", () => {
		workspaceQueryState.data = [];
		cloudSessionQueryState.isLoading = true;
		workspaceSessionLookup.mockClear();

		render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="cloud-session" />);

		expect(screen.queryByText("session not found")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Switch to chat UI" })).not.toBeInTheDocument();
		expect(workspaceSessionLookup).toHaveBeenCalledWith("cloud-session", undefined, false);
		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
	});

	it("tells the cloud notification reader the conversation is covered while maximized Files or a reviewer chat is in front", () => {
		const cloudSession: WorkspaceSession = { ...workerSession("sess-1"), workspaceId: "cloud-project", mode: "chat", cloud: { orgId: "cloud-org" } };
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudSession] },
		];
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		const view = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		const shown = () => screen.getByTestId("cloud-notification-reader").getAttribute("data-conversation-shown");
		expect(shown()).toBe("true");
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		expect(shown()).toBe("true");
		fireEvent.click(screen.getByRole("button", { name: "cloud files rail" }));
		expect(shown()).toBe("false");
		fireEvent.click(screen.getByRole("button", { name: "cloud files center" }));
		expect(shown()).toBe("true");
		act(() => view.client.setQueryData(["session-reviews", "sess-1"], {
			reviewerHandleId: "review-chat:review-1",
			reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" },
			reviews: [], runs: [],
		}));
		fireEvent.click(screen.getByRole("button", { name: "open reviewer chat" }));
		expect(screen.getByTestId("reviewer-chat-surface")).toBeInTheDocument();
		expect(shown()).toBe("false");
	});

	// A Cloud thread opens on the PR's diff in the centre: Cloud's Files view takes no thread request.
	it("opens a Cloud PR thread's View in diff on the PR's snapshot", () => {
		const cloudSession: WorkspaceSession = { ...workerSession("sess-1"), workspaceId: "cloud-project", mode: "chat", cloud: { orgId: "cloud-org" } };
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudSession] },
		];
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "view pr thread in diff" }));
		const file = screen.getByTestId("cloud-file-workspace");
		expect(file).toHaveTextContent("src/menu.tsx");
		expect(file).toHaveAttribute("data-mode", "diff");
		expect(file).toHaveAttribute("data-source", "snapshot:7:");
	});

	it.each([
		["opens a running Cloud worker's links in its own Browser tab", undefined, true],
		["leaves an ended Cloud worker's links to the system browser, as a local one's", true, false],
	] as const)("%s", (_name, isTerminated, inApp) => {
		browserOpenLink.mockClear();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		const cloudWorker: WorkspaceSession = { ...workerSession("sess-1"), workspaceId: "cloud-project", isTerminated, cloud: { orgId: "cloud-org" } };
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudWorker] },
		];
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("link", { name: "open pr on github" }));
		const url = "https://github.com/acme/app/pull/7";
		expect(browserOpenLink.mock.calls).toEqual(inApp ? [[url]] : []);
		expect(openExternal.mock.calls).toEqual(inApp ? [] : [[url]]);
		openExternal.mockRestore();
	});

	it("polls the direct Cloud lookup only while the session list does not have it", () => {
		// Opened before the list has it (created through the API, or in a project
		// the list has not fetched yet), the view shows the direct lookup, which
		// must keep refreshing or its lifecycle stays where it was at open.
		workspaceQueryState.data = [];
		cloudSessionPoll.mockClear();
		const view = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		expect(cloudSessionPoll).toHaveBeenLastCalledWith(true);

		workspaceQueryState.data = [
			...workspaces,
			{
				id: "cloud-project", name: "Cloud project", kind: "cloud", path: "",
				sessions: [{ ...workerSession("sess-1"), workspaceId: "cloud-project", cloud: { orgId: "cloud-org" } }],
			},
		];
		view.rerender(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		expect(cloudSessionPoll).toHaveBeenLastCalledWith(false);
	});

	it.each(["chat", "terminal"] as const)(
		"puts a Cloud orchestrator's shared project control in the header, not over the %s",
		(mode) => {
			const cloudOrchestrator: WorkspaceSession = {
				...workerSession("sess-orch"),
				workspaceId: "cloud-project",
				workspaceName: "Cloud project",
				mode: mode === "chat" ? "chat" : undefined,
				cloud: { orgId: "cloud-org" },
			};
			workspaceQueryState.data = [
				...workspaces,
				{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudOrchestrator] },
			];
			render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-orch" />);
			const controls = screen.getAllByTestId("shared-project-control");
			expect(controls).toHaveLength(1);
			expect(controls[0].closest(".session-topbar-session-chrome")).not.toBeNull();
		},
	);

	it.each([
		["shows an ended Cloud terminal session's saved conversation", true],
		["keeps a running Cloud terminal session on its terminal", undefined],
	] as const)("%s", (_name, isTerminated) => {
		const cloudWorker: WorkspaceSession = { ...workerSession("sess-1"), workspaceId: "cloud-project", isTerminated, cloud: { orgId: "cloud-org" } };
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudWorker] },
		];
		render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		expect(screen.queryByTestId("cloud-chat-surface") !== null).toBe(isTerminated === true);
	});

	it("shows no shared project control on a Cloud worker or a local orchestrator", () => {
		const cloudWorker: WorkspaceSession = { ...workerSession("sess-1"), workspaceId: "cloud-project", cloud: { orgId: "cloud-org" } };
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudWorker] },
		];
		const view = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		expect(screen.queryByTestId("shared-project-control")).toBeNull();
		view.unmount();
		workspaceQueryState.data = workspaces;
		render(<SessionView projectId="proj-1" sessionId="sess-orch" />);
		expect(screen.queryByTestId("shared-project-control")).toBeNull();
	});

	it("opens a sent Cloud chat chip's file at its resolved lines, reading a PR's chip from that PR", () => {
		const cloudSession: WorkspaceSession = { ...workerSession("sess-1"), workspaceId: "cloud-project", workspaceName: "Cloud project", mode: "chat", cloud: { orgId: "cloud-org" } };
		workspaceQueryState.data = [...workspaces, { id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudSession] }];
		const sha = "c".repeat(40);
		const base = { referenceFormat: "numbered-v1" as const, id: "r1", order: 1, sessionId: "sess-1", path: "src/a.ts", side: "new" as const, line: 2, endLine: 3, truncated: false, lines: [{ kind: "add" as const, side: "new" as const, oldNo: null, newNo: 2, text: "a" }, { kind: "add" as const, side: "new" as const, oldNo: null, newNo: 3, text: "b" }] };
		cloudChip.reference = { ...base, scope: "staged", source: { kind: "workspace" } } as ChatFileReference;
		cloudChip.resolution = { state: "moved", path: "src/b.ts", line: 4, endLine: 5, newLineOffset: 2 };
		render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open cloud chip" }));
		const moved = screen.getByTestId("cloud-file-workspace");
		expect(moved).toHaveTextContent("src/b.ts");
		expect(moved).toHaveAttribute("data-mode", "diff");
		expect(moved).toHaveAttribute("data-scope", "staged");
		expect(moved).toHaveAttribute("data-range", "4-5:4,5");
		expect(moved).toHaveAttribute("data-source", "");

		cloudChip.reference = { ...base, id: "r2", path: "src/pr.ts", scope: "committed", commitSha: sha, source: { kind: "pull_request", number: 42, url: "https://github.com/acme/app/pull/42", snapshot: "t" } } as ChatFileReference;
		cloudChip.resolution = { state: "unchanged" };
		fireEvent.click(screen.getByRole("button", { name: "open cloud chip" }));
		const pr = screen.getAllByTestId("cloud-file-workspace").find((view) => view.textContent === "src/pr.ts");
		expect(pr).toHaveAttribute("data-source", `snapshot:42:${sha}`);
		expect(pr).toHaveAttribute("data-commit", "");
		expect(pr).toHaveAttribute("data-range", "2-3:2,3");

		// An unavailable reference has nothing to open.
		cloudChip.reference = { ...base, id: "r3", path: "src/gone.ts", source: { kind: "workspace" } } as ChatFileReference;
		cloudChip.resolution = { state: "unavailable" };
		fireEvent.click(screen.getByRole("button", { name: "open cloud chip" }));
		expect(screen.getAllByTestId("cloud-file-workspace").some((view) => view.textContent === "src/gone.ts")).toBe(false);
	});

	it.each(["verified", "wrong project", "wrong organization", "wrong session", "failed"])("only offers the linked worker's terminal after a matching Cloud read (%s)", (status) => {
		workspaceQueryState.data = [];
		cloudSessionQueryState.isError = status === "failed";
		cloudSessionQueryState.data = {
			...workerSession("sess-1"), workspaceId: "cloud-project", mode: "chat", cloud: { orgId: "cloud-org" },
			id: status === "wrong session" ? "other" : "sess-1",
			projectId: status === "wrong project" ? "other" : "cloud-project",
			orgId: status === "wrong organization" ? "other" : "cloud-org",
		} as WorkspaceSession;
		const view = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" linkScope="cloud" />);
		if (status === "verified") {
			expect(linkedTerminal.current).toMatchObject({ projectId: "cloud-project", sessionId: "sess-1" });
			act(() => { linkedTerminal.current?.open(); });
			expect(openShellTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
				projectId: "cloud-project", sessionId: "sess-1", cloud: { orgId: "cloud-org" },
			}));
			view.rerender(<SessionView sessionId="sess-2" />);
		}
		expect(linkedTerminal.current).toBeNull();
	});

	it("does not substitute a local worker that appeared while a verified Cloud link awaited confirmation", () => {
		render(<SessionView cloudOrgId="cloud-org" projectId="proj-1" sessionId="sess-1" linkScope="cloud" />);
		expect(screen.getByTestId("session-missing")).toBeInTheDocument();
		expect(workspaceSessionLookup).toHaveBeenLastCalledWith("sess-1", undefined, false);
	});

	it("does not switch a local link to Cloud if only its Cloud twin remains", () => {
		const session = { ...workerSession("sess-1"), cloud: { orgId: "cloud-org" } };
		workspaceQueryState.data = [{ id: "proj-1", name: "Cloud project", kind: "cloud", path: "", sessions: [session] }];
		render(<SessionView cloudOrgId="cloud-org" projectId="proj-1" sessionId="sess-1" linkScope="local" />);
		expect(screen.getByTestId("session-missing")).toBeInTheDocument();
		expect(cloudSessionLookup).toHaveBeenLastCalledWith("cloud-org", "sess-1", false);
	});

	it.each(["local", "cloud"])("only accepts a local fallback for an unlisted local link (%s result)", (kind) => {
		const worker = workerSession("sess-1");
		workspaceQueryState.data = [];
		workspaceQueryState.fallback = kind === "local" ? worker : { ...worker, cloud: { orgId: "cloud-org" } };
		render(<SessionView cloudOrgId="cloud-org" projectId="proj-1" sessionId="sess-1" linkScope="local" />);
		expect(workspaceSessionLookup).toHaveBeenLastCalledWith("sess-1", undefined, true);
		expect(cloudSessionLookup).toHaveBeenLastCalledWith("cloud-org", "sess-1", false);
		expect(screen.getByTestId(kind === "local" ? "terminal-center" : "session-missing")).toBeInTheDocument();
	});

	it("uses the project route to distinguish local and Cloud sessions with the same ID", () => {
		const cloudSession: WorkspaceSession = {
			...workerSession("sess-1"),
			workspaceId: "cloud-project",
			workspaceName: "Cloud project",
			title: "Cloud twin",
			mode: "chat",
			cloud: { orgId: "cloud-org" },
		};
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudSession] },
		];
		cloudSessionLookup.mockClear();

		const cloudView = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
		expect(screen.queryByTestId("terminal-center")).not.toBeInTheDocument();
		expect(workspaceSessionLookup).toHaveBeenCalledWith("sess-1", undefined, false);
		// Its Browser panel shows the sandbox's agent browser, from the control plane.
		expect(browserViewOptions.current).toMatchObject({ cloudAgentBrowser: { baseUrl: "https://cloud.example.test", orgId: "cloud-org", sessionId: "sess-1" } });
		cloudView.unmount();

		const localView = render(<SessionView cloudOrgId="cloud-org" projectId="proj-1" sessionId="sess-1" />);
		expect(screen.getByTestId("terminal-center")).toBeInTheDocument();
		expect(screen.queryByTestId("cloud-chat-surface")).not.toBeInTheDocument();
		expect(browserViewOptions.current).toMatchObject({ cloudAgentBrowser: undefined });
		expect(cloudSessionLookup).toHaveBeenLastCalledWith("cloud-org", "sess-1", false);
		localView.unmount();

		render(<SessionView cloudOrgId="cloud-org" sessionId="sess-1" />);
		expect(screen.getByTestId("terminal-center")).toBeInTheDocument();
		expect(screen.queryByTestId("cloud-chat-surface")).not.toBeInTheDocument();
		expect(cloudSessionLookup).toHaveBeenLastCalledWith("cloud-org", "sess-1", false);
	});

	it("offers Share only where the session's organization may share", async () => {
		const cloudSession: WorkspaceSession = {
			...workerSession("sess-1"),
			workspaceId: "cloud-project",
			workspaceName: "Cloud project",
			mode: "chat",
			cloud: { orgId: "cloud-org" },
		};
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudSession] },
		];
		try {
			sessionOfferingFeatures.current = ["share"];
			const shared = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
			expect(within(await screen.findByTestId("cloud-chat-header-actions")).getByRole("button", { name: "Share" })).toBeInTheDocument();
			shared.unmount();

			// WorkOS has not enabled sharing for the organization.
			sessionOfferingFeatures.current = ["attachments"];
			const notShared = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
			expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
			notShared.unmount();

			// A deleted session is not shared, whatever the organization may do.
			sessionOfferingFeatures.current = ["share"];
			workspaceQueryState.data = [
				...workspaces,
				{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [{ ...cloudSession, isTerminated: true }] },
			];
			render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
			expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
		} finally {
			sessionOfferingFeatures.current = undefined;
		}
	});

	it("keeps a Cloud Chat session's shell on the Cloud surface", () => {
		const cloudSession: WorkspaceSession = {
			...workerSession("sess-1"),
			workspaceId: "cloud-project",
			workspaceName: "Cloud project",
			mode: "chat",
			cloud: { orgId: "cloud-org" },
		};
		workspaceQueryState.data = [
			...workspaces,
			{ id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [cloudSession] },
		];
		shellTerminalsState.data = [{
			handleId: "cloud-shell-1",
			sessionId: "sess-1",
			title: "sandbox shell",
			workingDir: "",
			createdAt: "2026-10-25T00:00:00Z",
		}];

		render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("chat");

		// The local Chat surface would ask this machine's daemon for the
		// conversation, which answers "session not found" for a Cloud session.
		act(() => useUiStore.getState().setActiveShellTerminal("cloud-shell-1"));
		expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("shell:cloud-shell-1");

		fireEvent.click(screen.getByRole("button", { name: "cloud chat tab" }));
		expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("chat");
	});

	it("keeps an unscoped local session available when Cloud is offline", () => {
		cloudSessionQueryState.isError = true;
		render(<SessionView cloudOrgId="cloud-org" sessionId="sess-1" />);
		expect(screen.getByTestId("terminal-center")).toBeInTheDocument();
		expect(cloudSessionLookup).toHaveBeenLastCalledWith("cloud-org", "sess-1", false);
	});

	it("waits for the direct session lookup after the workspace list has loaded", () => {
		workspaceQueryState.data = [];
		workspaceQueryState.directLoading = true;
		const view = render(<SessionView projectId="proj-1" sessionId="starting-orchestrator" />);
		expect(screen.queryByText(/Session not found/)).not.toBeInTheDocument();
		workspaceQueryState.directLoading = false;
		view.rerender(<SessionView projectId="proj-1" sessionId="starting-orchestrator" />);
		expect(screen.getByText(/Session not found/)).toBeInTheDocument();
	});

	it("says a session from another workspace is no longer shared, not that it was cleaned up", async () => {
		const { CloudCpError } = await vi.importActual<typeof import("../lib/cloud-cp")>("../lib/cloud-cp");
		workspaceQueryState.data = [];
		cloudSessionQueryState.isError = true;
		cloudSessionQueryState.error = new CloudCpError("You do not have access to this session.", { status: 403, code: "forbidden" });
		render(<SessionView cloudOrgId="owners-org" projectId="shared-project" sessionId="unshared" />);
		expect(screen.getByText("This session is no longer shared with you. Pick another from the sidebar.")).toBeInTheDocument();
		expect(screen.queryByText(/cleaned up/)).not.toBeInTheDocument();
	});

	it("says a session shared earlier is no longer shared once it drops off the list, though its route names no workspace", () => {
		// The shared list showed it earlier in this run; now the owner removed access.
		rememberSharedSessions("https://cloud.example.test", "guest-user", ["was-shared"]);
		workspaceQueryState.data = [];
		render(<SessionView projectId="shared-project" sessionId="was-shared" />);
		expect(screen.getByText("This session is no longer shared with you. Pick another from the sidebar.")).toBeInTheDocument();
	});

	it("waits for the source of a saved sidebar row, then leaves for Home with a toast once the row is gone", () => {
		workspaceQueryState.data = [];
		const saved = { workspaces: [{ id: "proj-1", name: "Growth", path: "", kind: "cloud", sessions: [{ id: "deleted" }] }], remoteWorkspaces: [], hosts: [] } as unknown as SidebarSnapshot;
		const none = { workspaces: [], remoteWorkspaces: [] };
		publishSavedRows("account", saved, none, () => "pending");
		render(<SessionView projectId="proj-1" sessionId="deleted" />);
		expect(screen.queryByTestId("session-missing")).not.toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
		act(() => publishSavedRows("account", saved, none, () => "ready"));
		expect(screen.queryByTestId("session-missing")).not.toBeInTheDocument();
		expect(navigateMock).toHaveBeenCalledWith({ to: "/", replace: true });
		expect(useUiStore.getState().globalToast?.title).toMatch(/Session not found/);
		publishSavedRows(undefined, undefined, none, () => "ready");
	});

	it("still says not found for a missing session that was never shared, or shared with another account", () => {
		rememberSharedSessions("https://cloud.example.test", "another-account", ["was-shared"]);
		workspaceQueryState.data = [];
		render(<SessionView projectId="my-project" sessionId="was-shared" />);
		expect(screen.getByText(/Session not found/)).toBeInTheDocument();
	});

	it("still says not found for a missing session in the person's own workspace", async () => {
		const { CloudCpError } = await vi.importActual<typeof import("../lib/cloud-cp")>("../lib/cloud-cp");
		workspaceQueryState.data = [];
		cloudSessionQueryState.isError = true;
		cloudSessionQueryState.error = new CloudCpError("Not found.", { status: 404, code: "not_found" });
		render(<SessionView cloudOrgId="cloud-org" projectId="my-project" sessionId="deleted" />);
		expect(screen.getByText(/Session not found/)).toBeInTheDocument();
	});

	it("does not use another project's cached session as a local route fallback", () => {
		render(<SessionView projectId="proj-1" sessionId="sess-cross-project" />);
		expect(screen.getByText(/Session not found/)).toBeInTheDocument();
		expect(screen.queryByTestId("terminal-center")).not.toBeInTheDocument();
	});
	// Regression: shell terminals are an app-wide list, so without a per-session
	// filter a shell opened in another session would show up as a tab in this
	// session's strip. Only this session's shells (not another session's, and no
	// session-less ones) should reach the terminal pane.
	it("shows only the current session's shell terminals as tabs", () => {
		shellTerminalsState.data = [
			{
				handleId: "sh-a",
				sessionId: "sess-1",
				title: "sess-1-shell",
				workingDir: "/p",
				createdAt: "2026-07-24T00:00:00Z",
			},
			{
				handleId: "sh-b",
				sessionId: "sess-2",
				title: "sess-2-shell",
				workingDir: "/q",
				createdAt: "2026-07-24T00:00:00Z",
			},
			{ handleId: "sh-c", title: "loose-shell", workingDir: "/r", createdAt: "2026-07-24T00:00:00Z" },
		];
		render(<SessionView sessionId="sess-1" />);
		const tabs = screen.getByTestId("shell-tabs");
		expect(tabs).toHaveTextContent("sess-1-shell");
		expect(tabs).not.toHaveTextContent("sess-2-shell");
		expect(tabs).not.toHaveTextContent("loose-shell");
	});

	it("toggles between the session pane and its latest shell terminal from the terminal shortcut", () => {
		shellTerminalsState.data = [
			{ handleId: "sh-a", sessionId: "sess-1", title: "sess-1-shell", workingDir: "/p", createdAt: "2026-07-24T00:00:00Z" },
		];
		render(<SessionView sessionId="sess-1" />);
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("worker");

		act(() => appShortcutBus.emit({ id: "toggle-terminal" }));
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("shell");
		expect(openShellTerminalMock).not.toHaveBeenCalled();

		act(() => appShortcutBus.emit({ id: "toggle-terminal" }));
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("worker");
	});

	it("reopens the most recently closed file tab, newest first, and does nothing once the stack is empty", () => {
		workerSession("sess-1").mode = "chat";
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "select src/App.tsx" }));
		expect(screen.getByRole("button", { name: "close file:src/App.tsx" })).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "close file:src/App.tsx" }));
		expect(screen.queryByRole("button", { name: "close file:src/App.tsx" })).not.toBeInTheDocument();

		act(() => appShortcutBus.emit({ id: "reopen-closed-tab" }));
		expect(screen.getByRole("button", { name: "close file:src/App.tsx" })).toBeInTheDocument();

		// Nothing left to reopen: the tab stays as it is.
		act(() => appShortcutBus.emit({ id: "reopen-closed-tab" }));
		expect(screen.getAllByRole("button", { name: "close file:src/App.tsx" })).toHaveLength(1);
	});

	it("does not publish the agent as visible while a file tab covers it", () => {
		workerSession("sess-1").mode = "chat";
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("worker");

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "select src/App.tsx" }));
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBeUndefined();

		fireEvent.click(screen.getByRole("button", { name: "close file:src/App.tsx" }));
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("worker");
	});

	it("opens a shell from the terminal shortcut when the session has none", () => {
		shellTerminalsState.data = [];
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "toggle-terminal" }));

		expect(openShellTerminalMock).toHaveBeenCalledWith({ projectId: "proj-1", sessionId: "sess-1" });
	});

	it("opens the model picker from its shortcut, and leaves a disabled picker alone", () => {
		render(<SessionView sessionId="sess-1" />);
		const picker = document.createElement("button");
		picker.dataset.shortcutTarget = "model-picker";
		const onClick = vi.fn();
		picker.addEventListener("keydown", onClick);
		document.body.append(picker);

		act(() => appShortcutBus.emit({ id: "model-picker" }));
		expect(onClick).toHaveBeenCalledTimes(1);

		picker.disabled = true;
		act(() => appShortcutBus.emit({ id: "model-picker" }));
		expect(onClick).toHaveBeenCalledTimes(1);
		picker.remove();
	});

	it("ignores session shortcuts while the global Settings page covers the session", async () => {
		const copy = vi.spyOn(window.ao!.editorHandoff, "copyWorkspacePath").mockResolvedValue(undefined);
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(<SessionView sessionId="sess-1" />);
		act(() => useUiStore.setState({ settingsModal: { scope: "global", section: "general" } as never }));

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		act(() => appShortcutBus.emit({ id: "copy-session-path" }));

		expect(inspectorOpen("sess-1")).toBe(false);
		expect(copy).not.toHaveBeenCalled();
		act(() => useUiStore.setState({ settingsModal: null }));
	});

	it("copies the session path from its shortcut and says so", async () => {
		const copy = vi.spyOn(window.ao!.editorHandoff, "copyWorkspacePath").mockResolvedValue(undefined);
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "copy-session-path" }));

		expect(copy).toHaveBeenCalledWith("sess-1");
		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toBe("Session path copied"));
		copy.mockRestore();
	});

	it("reports a failed path copy instead of failing silently", async () => {
		const copy = vi.spyOn(window.ao!.editorHandoff, "copyWorkspacePath").mockRejectedValue(new Error("Workspace removed"));
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "copy-session-path" }));

		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toBe("Could not copy session path"));
		expect(useUiStore.getState().globalToast?.body).toBe("Workspace removed");
		copy.mockRestore();
	});

	// The pane shows one terminal at a time, so selecting a shell takes the
	// agent's terminal off screen while the route still points at this session.
	// The notification runtime lives outside this subtree and reads the published
	// kind to decide whether the user can actually see a needs_input prompt.
	it("publishes which terminal the session pane is showing", () => {
		shellTerminalsState.data = [
			{
				handleId: "sh-a",
				sessionId: "sess-1",
				title: "sess-1-shell",
				workingDir: "/p",
				createdAt: "2026-07-24T00:00:00Z",
			},
		];
		const view = render(<SessionView sessionId="sess-1" />);
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("worker");

		fireEvent.click(screen.getByRole("button", { name: "select sess-1-shell" }));
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("shell");

		fireEvent.click(screen.getByRole("button", { name: "select agent tab" }));
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBe("worker");

		// Leaving the session drops the entry rather than leaving a stale "worker"
		// behind for a pane that is no longer mounted.
		view.unmount();
		expect(useUiStore.getState().visibleTerminalKindBySession["sess-1"]).toBeUndefined();
	});

	it("keeps a session-scoped shell reachable from a Chat session", () => {
		workspaces[0].sessions[0].mode = "chat";
		shellTerminalsState.data = [
			{
				handleId: "chat-shell",
				sessionId: "sess-1",
				title: "chat worktree shell",
				workingDir: "/p",
				createdAt: "2026-08-04T00:00:00Z",
			},
		];

		render(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();

		// Selecting the shell keeps the chat surface mounted — the shell renders
		// as a tab inside it instead of swapping in the terminal CenterPane.
		act(() => useUiStore.getState().setActiveShellTerminal("chat-shell"));
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("shell");

		fireEvent.click(screen.getByRole("button", { name: "select chat tab" }));
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
		expect(screen.queryByTestId("terminal-target")).not.toBeInTheDocument();
	});

	it("keeps only the selected primary Chat tab awake", async () => {
		workerSession("sess-1").mode = "chat";
		shellTerminalsState.data = [{
			handleId: "chat-shell",
			sessionId: "sess-1",
			title: "chat shell",
			workingDir: "/p",
			createdAt: "2026-08-04T00:00:00Z",
		}];
		const view = render(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(chatViewPostMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/chat-view",
			expect.objectContaining({
				params: { path: { sessionId: "sess-1" } },
				body: { viewId: expect.any(String), active: true },
			}),
		));
		const viewId = chatViewPostMock.mock.calls[0][1].body.viewId;

		act(() => useUiStore.getState().setActiveShellTerminal("chat-shell"));
		await waitFor(() => expect(chatViewPostMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/chat-view",
			{ params: { path: { sessionId: "sess-1" } }, body: { viewId, active: false } },
		));
		fireEvent.click(screen.getByRole("button", { name: "select chat tab" }));
		await waitFor(() => expect(chatViewPostMock.mock.calls.filter(([, input]) => input.body.active)).toHaveLength(2));
		view.unmount();
		await waitFor(() => expect(chatViewPostMock.mock.calls.filter(([, input]) => !input.body.active)).toHaveLength(2));
	});

	it("reloads Chat history on open only while the cached chat is not ready", async () => {
		workerSession("sess-1").mode = "chat";
		for (const [state, reloads] of [["ready", 0], ["hibernated", 1]] as const) {
			let finishView!: (result: { error: undefined }) => void;
			chatViewPostMock.mockImplementationOnce(() => new Promise((resolve) => { finishView = resolve; }));
			const view = render(<SessionView sessionId="sess-1" />);
			view.client.setQueryData(conversationQueryKey("sess-1"), { pages: [{ controller: { state } }], pageParams: [undefined] });
			const invalidate = vi.spyOn(view.client, "invalidateQueries");
			await waitFor(() => expect(chatViewPostMock).toHaveBeenCalledTimes(1));
			await act(async () => { finishView({ error: undefined }); });
			const conversationReloads = () => invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["conversation","sess-1"]');
			await waitFor(() => expect(conversationReloads(), state).toHaveLength(reloads));
			expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["workspaces"] });
			view.unmount();
			chatViewPostMock.mockClear();
		}
	});

	it("releases Chat without waiting for a pending wake and cleans up its late response", async () => {
		workerSession("sess-1").mode = "chat";
		let finishWake!: (result: { error: undefined }) => void;
		chatViewPostMock.mockImplementationOnce(() => new Promise((resolve) => { finishWake = resolve; }));
		const view = render(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(chatViewPostMock).toHaveBeenCalledTimes(1));
		const viewId = chatViewPostMock.mock.calls[0][1].body.viewId;
		view.unmount();
		await waitFor(() => expect(chatViewPostMock).toHaveBeenLastCalledWith(
			"/api/v1/sessions/{sessionId}/chat-view",
			{ params: { path: { sessionId: "sess-1" } }, body: { viewId, active: false } },
		));
		await act(async () => { finishWake({ error: undefined }); });
		expect(chatViewPostMock.mock.calls.filter(([, input]) => !input.body.active)).toHaveLength(2);
	});

	it("retries a failed automatic wake only after reopening Chat", async () => {
		workerSession("sess-1").mode = "chat";
		chatViewPostMock.mockReset()
			.mockResolvedValueOnce({ error: { code: "CHAT_RESUME_FAILED" } })
			.mockResolvedValue({ error: undefined });
		const view = render(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(chatViewPostMock.mock.calls.filter(([, input]) => input.body.active)).toHaveLength(1));

		view.rerender(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(chatViewPostMock.mock.calls.some(([, input]) => input.body.active === false)).toBe(true));
		view.rerender(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(chatViewPostMock.mock.calls.filter(([, input]) => input.body.active)).toHaveLength(2));
	});

	it("pauses Chat lease renewal while hidden and renews it on return", async () => {
		workerSession("sess-1").mode = "chat";
		vi.useFakeTimers({ shouldAdvanceTime: true });
		let hidden = false;
		Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
		const renewals = () => chatViewPostMock.mock.calls.filter(([, input]) => input.body.active).length;
		try {
			render(<SessionView sessionId="sess-1" />);
			await waitFor(() => expect(renewals()).toBe(1));
			await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
			expect(renewals()).toBe(2);
			hidden = true;
			act(() => { document.dispatchEvent(new Event("visibilitychange")); });
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			expect(renewals()).toBe(2);
			hidden = false;
			act(() => { document.dispatchEvent(new Event("visibilitychange")); });
			await waitFor(() => expect(renewals()).toBe(3));
		} finally {
			Reflect.deleteProperty(document, "hidden");
			vi.useRealTimers();
		}
	});

	it("does not wake Chat while restoring its selected shell tab", async () => {
		workerSession("sess-1").mode = "chat";
		shellTerminalsState.data = [{
			handleId: "chat-shell",
			sessionId: "sess-1",
			title: "chat shell",
			workingDir: "/p",
			createdAt: "2026-08-04T00:00:00Z",
		}];
		useUiStore.setState({ activeShellTerminalHandleId: "chat-shell" });
		shellTerminalsState.loaded = false;

		const view = render(<SessionView sessionId="sess-1" />);
		expect(chatViewPostMock).not.toHaveBeenCalled();
		shellTerminalsState.loaded = true;
		view.rerender(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(screen.getByTestId("terminal-target")).toHaveTextContent("shell"));
		expect(chatViewPostMock).not.toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/chat-view",
			expect.objectContaining({ body: expect.objectContaining({ active: true }) }),
		);

		fireEvent.click(screen.getByRole("button", { name: "select chat tab" }));
		await waitFor(() => expect(chatViewPostMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/chat-view",
			expect.objectContaining({ body: expect.objectContaining({ active: true }) }),
		));
	});

	it("keeps Chat awake when the selected shell belongs to another session", async () => {
		workerSession("sess-1").mode = "chat";
		shellTerminalsState.data = [{
			handleId: "other-shell",
			sessionId: "sess-2",
			title: "other shell",
			workingDir: "/p",
			createdAt: "2026-08-04T00:00:00Z",
		}];
		useUiStore.setState({ activeShellTerminalHandleId: "other-shell" });

		render(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(chatViewPostMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/chat-view",
			expect.objectContaining({ body: expect.objectContaining({ active: true }) }),
		));
	});

	it("gives each Chat session its own surface and keeps the last one hidden for switching back", () => {
		workerSession("sess-1").mode = "chat";
		workerSession("sess-2").mode = "chat";
		const view = render(<SessionView sessionId="sess-1" />);
		const firstSurface = screen.getByTestId("chat-surface");

		view.rerender(<SessionView sessionId="sess-2" />);
		const secondSurface = queryShown('[data-testid="chat-surface"]');
		expect(secondSurface).not.toBeNull();
		expect(secondSurface).not.toBe(firstSurface);
		expect(firstSurface).toBeInTheDocument();
		expect(firstSurface).toHaveStyle({ display: "none" });

		view.rerender(<SessionView sessionId="sess-1" />);
		expect(queryShown('[data-testid="chat-surface"]')).toBe(firstSurface);
	});

	// The strip only ever shows the session on screen — pinning another session's
	// terminal as a tab (and the cross-project picker that did it) is gone (#3208).
	it("shows only the session on screen in the tab strip", () => {
		render(<SessionView sessionId="sess-1" />);

		expect(screen.getByTestId("session-tab")).toHaveTextContent("do the thing");
		expect(screen.getByTestId("session-tab")).not.toHaveTextContent("do the other thing");
		expect(screen.queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
	});

	// The daemon roots a shell in the session's worktree when it is given that
	// session's id, so a new terminal must name the session actually on screen.
	it("opens new terminals in the on-screen session's worktree", () => {
		render(<SessionView sessionId="sess-2" />);

		openNewTerminal();
		expect(openShellTerminalMock).toHaveBeenCalledWith({ projectId: "proj-1", sessionId: "sess-2" });
		expect(useUiStore.getState().activeShellTerminalHandleId).toBe("pending-shell:test");
	});

	it("routes a cloud session's new terminal through its control-plane identity", () => {
		const session = workerSession("sess-2");
		session.cloud = { orgId: "cloud-org" };

		render(<SessionView sessionId="sess-2" />);
		openNewTerminal();

		expect(openShellTerminalMock).toHaveBeenCalledWith(
			{ projectId: "proj-1", sessionId: "sess-2", cloud: { orgId: "cloud-org" } },
		);
	});

	it("keeps a Cloud chat that comes forward as it opens in front of the active shell", async () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.cloud = { orgId: "cloud-org" };
		shellTerminalsState.data = [{ handleId: "sh-1", sessionId: "sess-2", title: "shell", workingDir: "/p", createdAt: "2026-08-04T00:00:00Z" }];
		useUiStore.setState({ activeShellTerminalHandleId: "sh-1" });
		cloudChatComesForward.current = true;
		try {
			render(<SessionView sessionId="sess-2" />);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
			expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("chat");
			expect(useUiStore.getState().activeShellTerminalHandleId).toBeNull();
		} finally {
			cloudChatComesForward.current = false;
		}
	});

	it("opens a newly running Cloud reviewer terminal in the session view", async () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.cloud = { orgId: "cloud-org" };
		cloudReviewGetMock.mockResolvedValue({
			sessionId: "sess-2",
			reviewerHandleId: "cloud-reviewer-7",
			reviewerHarness: "codex",
			reviews: [{ status: "running" }],
			runs: [],
		});

		render(<SessionView sessionId="sess-2" />);

		// The reviewer opens as a tab inside the Cloud chat, not the local chat surface.
		await waitFor(() => expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("reviewer:cloud-reviewer-7:codex"));
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		// Chat stays reachable while the review runs, and the Reviewer tab reopens it.
		fireEvent.click(screen.getByRole("button", { name: "cloud chat tab" }));
		await waitFor(() => expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("chat"));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
		expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("chat");
		fireEvent.click(screen.getByRole("button", { name: "cloud reviewer tab" }));
		await waitFor(() => expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("reviewer:cloud-reviewer-7:codex"));
	});

	it("adds an automatic Cloud review as a tab without taking over the chat", async () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.cloud = { orgId: "cloud-org" };
		cloudReviewGetMock.mockResolvedValue({
			sessionId: "sess-2",
			reviewerHandleId: "cloud-reviewer-8",
			reviewerHarness: "codex",
			reviews: [{ status: "running" }],
			runs: [{ id: "run-8", reviewerTerminalId: "cloud-reviewer-8", status: "running", triggerSource: "auto" }],
		});

		render(<SessionView sessionId="sess-2" />);

		expect(await screen.findByRole("button", { name: "cloud reviewer tab" })).toBeInTheDocument();
		expect(screen.getByTestId("cloud-chat-target")).toHaveTextContent("chat");
	});

	it("keeps a delivered Cloud reviewer terminal selected long enough to show its completion", async () => {
		const session = workerSession("sess-2");
		session.cloud = { orgId: "cloud-org" };
		cloudReviewGetMock.mockResolvedValue({
			sessionId: "sess-2",
			reviewerHandleId: "cloud-reviewer-7",
			reviewerHarness: "codex",
			reviews: [{ status: "running" }],
			runs: [{ id: "run-7", reviewerTerminalId: "cloud-reviewer-7", status: "running" }],
		});

		const view = render(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer"));

		act(() => {
			view.client.setQueryData(["cloud-session-reviews", "https://cloud.example.test", "cloud-org", "sess-2"], {
				sessionId: "sess-2",
				reviewerHandleId: "",
				reviewerHarness: "codex",
				reviews: [{ status: "up_to_date" }],
				runs: [{ id: "run-7", reviewerTerminalId: "cloud-reviewer-7", status: "delivered" }],
			});
		});

		await waitFor(() => expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer"));
		expect(screen.getByTestId("reviewer-harness")).toHaveTextContent("codex");
	});

	it("resumes a cloud session only after its detail view is opened", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "paused",
			observedState: "stopped",
		};

		render(<SessionView sessionId="sess-2" />);

		expect(screen.getByRole("status")).toHaveTextContent("Paused by Coder");
		await waitFor(() => expect(cloudResumeMock).toHaveBeenCalledWith("cloud-org", "sess-2"));
		expect(cloudResumeMock).toHaveBeenCalledTimes(1);
	});

	it("wakes a session opened again after a plan-held one was shown in between", async () => {
		const opened = workerSession("sess-2");
		opened.runtimeConnected = false;
		opened.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" };
		const held = workerSession("sess-1");
		const heldCloud = held.cloud;
		held.cloud = {
			orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped",
			pausedReason: "window_limit", pausedResetsAt: new Date(Date.now() + 3_600_000).toISOString(), pausedAutoResume: true,
		};
		try {
			const view = render(<SessionView sessionId="sess-2" />);
			await waitFor(() => expect(cloudResumeMock).toHaveBeenCalledWith("cloud-org", "sess-2"));
			view.rerender(<SessionView sessionId="sess-1" />);
			view.rerender(<SessionView sessionId="sess-2" />);
			await waitFor(() => expect(cloudResumeMock).toHaveBeenCalledTimes(2));
			// The plan-held session itself is never woken: the control plane resumes it.
			expect(cloudResumeMock.mock.calls).toEqual([["cloud-org", "sess-2"], ["cloud-org", "sess-2"]]);
		} finally {
			held.cloud = heldCloud;
		}
	});

	it("does not ask a waking session's absent worker to prepare its workspace", async () => {
		const checkout = cloudCpClientMock.requestWorkspaceCheckout;
		checkout.mockClear();
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" };
		render(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(cloudResumeMock).toHaveBeenCalledWith("cloud-org", "sess-2"));
		// The checkout would follow the resume; let that chain settle first.
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
		expect(checkout).not.toHaveBeenCalled();
	});

	it("retries a failed startup on open even while the session's reads wait out a starting answer", async () => {
		const checkout = cloudCpClientMock.requestWorkspaceCheckout;
		const id = "sess-2";
		const starting = new CloudCpError("The session is still starting. Try again shortly.", { status: 409, code: "WORKER_STARTING", retryAfterMs: 60_000 });
		for (const [code, prepares] of [
			// A failed restore or checkout waits for this request, so it is sent.
			["conversation_restore_failed", true],
			["repository_checkout_failed", true],
			// A workspace still being prepared is already doing what it asks.
			[undefined, false],
		] as const) {
			resetCloudWorkerStartingForTests();
			noteCloudWorkerStarting("cloud-org", id, starting);
			checkout.mockClear();
			cloudResumeMock.mockClear();
			const session = workerSession(id);
			session.runtimeConnected = true;
			session.cloud = {
				orgId: "cloud-org",
				sandboxProvider: "freestyle",
				desiredState: "running",
				observedState: "running",
				startupError: code ? { code, message: "The conversation could not be restored.", at: "2026-11-23T20:30:00Z" } : undefined,
			};
			const view = render(<SessionView sessionId={id} />);
			await waitFor(() => expect(cloudResumeMock).toHaveBeenCalledWith("cloud-org", id));
			if (prepares) {
				await waitFor(() => expect(checkout).toHaveBeenCalledWith("cloud-org", id));
			} else {
				// The checkout would follow the resume; let that chain settle first.
				await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
				expect(checkout).not.toHaveBeenCalled();
			}
			view.unmount();
		}
		resetCloudWorkerStartingForTests();
	});

	it("asks the worker to prepare the workspace on open, but never re-runs a failed Setup just for viewing it", async () => {
		const checkout = cloudCpClientMock.requestWorkspaceCheckout;
		const id = "sess-2";
		for (const [code, prepares] of [
			["repository_checkout_failed", true],
			["project_setup_failed", false],
		] as const) {
			checkout.mockClear();
			cloudResumeMock.mockClear();
			const session = workerSession(id);
			session.cloud = {
				orgId: "cloud-org",
				sandboxProvider: "freestyle",
				desiredState: "running",
				observedState: "running",
				startupError: { code, message: "Setup step 1 failed: exit status 3.", at: "2026-10-19T13:21:45Z" },
			};
			const view = render(<SessionView sessionId={id} />);
			await waitFor(() => expect(cloudResumeMock).toHaveBeenCalledWith("cloud-org", id));
			if (prepares) {
				await waitFor(() => expect(checkout).toHaveBeenCalledWith("cloud-org", id));
			} else {
				// The checkout would follow the resume; let that chain settle first.
				await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
				expect(checkout).not.toHaveBeenCalled();
			}
			view.unmount();
		}
	});

	it("shows only the multi-step loader while a cloud workspace is connecting", () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			// The workspace exists and AO is starting its worker inside it.
			observedState: "bootstrapping",
		};

		render(<SessionView sessionId="sess-2" />);

		const loaderScreen = screen.getByTestId("cloud-session-loader-screen");
		const loader = within(loaderScreen).getByRole("status", { name: "Session setup activity" });
		expect(loaderScreen).toHaveClass("absolute", "inset-0", "grid", "place-items-center", "bg-background");
		// The loader covers the session pane but MUST stay within the app z-scale,
		// below the overlay layer (dialogs/dropdowns at z-overlay). A raw high z
		// (previously z-[200]) painted over any shell modal opened while a cloud
		// session loads (New Task, the project three-dots menu), hiding it while
		// its Radix modal still locked body pointer-events and froze the whole UI.
		expect(loaderScreen).toHaveClass("z-chrome");
		expect(loaderScreen.className).not.toMatch(/z-\[\d+\]/);
		expect(loaderScreen.children).toHaveLength(1);
		expect(loader).toHaveTextContent("Connecting to the worker");
		expect(loader).toHaveTextContent("Creating the workspace");
		expect(loader).toHaveTextContent("Preparing your repository and agent");
		expect(loader).toHaveTextContent("Connecting your terminal");
		expect(within(loader).getByTestId("multi-step-loader-step").querySelector(".multi-step-loader__shimmer")).toBeInTheDocument();
		expect(within(loader).queryByRole("progressbar")).not.toBeInTheDocument();
		expect(loader).not.toHaveTextContent("Coder");
		expect(loader).not.toHaveClass("right-4", "top-4");
		expect(document.querySelector("[data-cloud-lifecycle-stage]")).not.toBeInTheDocument();
	});

	it("replays confirmed startup progress and opens a live event stream", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "provisioning",
		};
		const recent = new Date(Date.now() - 5_000).toISOString();
		listSessionEventsMock.mockResolvedValueOnce({
			events: [
				{ type: "agent.ready", createdAt: new Date(Date.now() - 12 * 60 * 60 * 1_000).toISOString(), sequence: 1 },
				{ type: "sandbox.provisioning", createdAt: recent, sequence: 2 },
				{ type: "worker.ready", createdAt: recent, sequence: 3 },
			],
			hasMore: false,
			nextAfter: 3,
		});
		render(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent"));
		expect(listSessionEventsMock).toHaveBeenCalledWith("cloud-org", "sess-2", { after: 0, limit: 500 }, expect.any(Object));
		expect(subscribeSessionEventsMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: "cloud-org", sessionId: "sess-2", after: 0 }));
	});

	it("refreshes the sessions list once the loader's own poll sees the worker connect", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: "bootstrapping" };
		cloudGetSessionMock.mockResolvedValue({ session: { observedState: "bootstrapping", runtimeConnected: false } });
		render(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(cloudGetSessionMock).toHaveBeenCalled());
		expect(refreshCloudSessionLifecycleMock).not.toHaveBeenCalled();
		cloudGetSessionMock.mockResolvedValue({ session: { observedState: "running", runtimeConnected: true } });
		await waitFor(() => expect(refreshCloudSessionLifecycleMock).toHaveBeenCalled(), { timeout: 3_000 });
	});

	it("refreshes the sessions list when the loader's stream reports this worker connecting", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: "bootstrapping" };
		cloudGetSessionMock.mockResolvedValue({ session: { observedState: "bootstrapping", runtimeConnected: false } });
		render(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(subscribeSessionEventsMock).toHaveBeenCalled());
		const { onEvent } = subscribeSessionEventsMock.mock.lastCall![0];
		// An earlier worker's connect, replayed from before this loader, is not this one.
		act(() => onEvent({ type: "worker.connected", createdAt: new Date(Date.now() - 10 * 60_000).toISOString(), sessionId: "sess-2", sequence: 1, payload: {} }));
		expect(refreshCloudSessionLifecycleMock).not.toHaveBeenCalled();
		act(() => onEvent({ type: "worker.connected", createdAt: new Date().toISOString(), sessionId: "sess-2", sequence: 2, payload: {} }));
		expect(refreshCloudSessionLifecycleMock).toHaveBeenCalledTimes(1);
	});

	it("advances the active phrase when a later startup event arrives", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "requested",
		};
		listSessionEventsMock
			.mockResolvedValueOnce({ events: [], hasMore: false, nextAfter: 0 })
			.mockResolvedValueOnce({
				events: [{ type: "worker.connected", createdAt: new Date().toISOString(), sequence: 1 }],
				hasMore: false,
				nextAfter: 1,
			});
		render(<SessionView sessionId="sess-2" />);
		expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Creating the workspace");
		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent"), { timeout: 3_000 });
		expect(listSessionEventsMock).toHaveBeenLastCalledWith("cloud-org", "sess-2", { after: 0, limit: 500 }, expect.any(Object));
	});

	it("moves past worker connection when the worker checks in before worker.ready", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "bootstrapping",
		};
		listSessionEventsMock.mockResolvedValueOnce({
			events: [
				{ type: "sandbox.provisioning", createdAt: new Date().toISOString(), sequence: 1 },
				{ type: "worker.connected", createdAt: new Date().toISOString(), sequence: 2 },
			],
			hasMore: false,
			nextAfter: 2,
		});

		render(<SessionView sessionId="sess-2" />);

		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent"));
	});

	it("advances from session facts when event replay has no startup events", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "provisioning",
		};
		const view = render(<SessionView sessionId="sess-2" />);
		// Provisioning is still creating the workspace.
		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Creating the workspace"));

		// Bootstrapping: the workspace exists and its worker is starting.
		session.cloud.observedState = "bootstrapping";
		view.rerender(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Connecting to the worker"));

		session.runtimeConnected = true;
		view.rerender(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent"));
	});

	it("polls worker connection without treating sandbox running as agent readiness", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "provisioning",
		};
		getCloudSessionMock
			.mockResolvedValueOnce({ session: { observedState: "bootstrapping", runtimeConnected: true } })
			.mockResolvedValue({ session: { observedState: "running", runtimeConnected: true } });

		render(<SessionView sessionId="sess-2" />);

		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent"));
		await waitFor(() => expect(getCloudSessionMock).toHaveBeenCalledTimes(2), { timeout: 3_000 });
		expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent");
		expect(getCloudSessionMock).toHaveBeenCalledWith("cloud-org", "sess-2", expect.any(Object));
	});

	it("shows the latest confirmed startup phrase when replay returns several milestones together", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "requested",
		};
		const now = new Date().toISOString();
		listSessionEventsMock.mockResolvedValueOnce({
			events: [
				{ type: "sandbox.provisioning", createdAt: now, sequence: 1 },
				{ type: "worker.connected", createdAt: now, sequence: 2 },
				{ type: "agent.ready", createdAt: now, sequence: 3 },
			],
			hasMore: false,
			nextAfter: 3,
		});

		render(<SessionView sessionId="sess-2" />);
		expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Creating the workspace");
		await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Connecting your terminal"));
	});

	it("advances on live startup events without waiting for another HTTP poll", async () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "requested" };
		render(<SessionView sessionId="sess-2" />);
		await waitFor(() => expect(subscribeSessionEventsMock).toHaveBeenCalled());
		const onEvent = subscribeSessionEventsMock.mock.calls[0][0].onEvent;
		for (const [type, sequence, phrase] of [
			// The start of workspace creation does not complete the workspace step.
			["sandbox.provisioning", 1, "Creating the workspace"],
			["worker.connected", 2, "Preparing your repository and agent"],
			["agent.ready", 3, "Connecting your terminal"],
		] as const) {
			act(() => onEvent({ type, sequence, sessionId: "sess-2", createdAt: new Date().toISOString(), payload: {} }));
			expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent(phrase);
		}
		expect(listSessionEventsMock).toHaveBeenCalledTimes(1);
	});

	it("removes the cloud lifecycle badge once the session is connected", () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = true;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "running",
		};

		render(<SessionView sessionId="sess-2" />);

		expect(document.querySelector("[data-cloud-lifecycle-stage]")).not.toBeInTheDocument();
		expect(screen.queryByText("Connected")).not.toBeInTheDocument();
	});

	it("keeps the multi-step loader visible while a restored cloud session reconnects", () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = true;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "running",
		};
		useTerminalResetStore.setState({ reconnecting: { "sess-2": true } });

		render(<SessionView sessionId="sess-2" />);

		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
		expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Connecting your terminal");
	});

	it.each([
		["stopped", false],
		["provisioning", false],
		["bootstrapping", false],
		["running", true],
	] as const)("keeps the account-move terminal cover over Cloud lifecycle state %s (reconnect=%s)", (observedState, reconnecting) => {
		const session = workerSession("sess-2");
		session.mode = "tui";
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState };
		useTerminalResetStore.setState({ reconnecting: { "sess-2": reconnecting } });
		interfaceTransitionState.status = {
			supported: true, targetMode: "tui",
			transition: {
				id: "terminal-account-move", sessionId: session.id, sourceMode: "tui", targetMode: "tui",
				policy: "interrupt", historyPolicy: "strict", phase: "target_starting",
				sourceAccountId: "account-a", targetAccountId: "account-b",
				createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:01Z",
			},
		};
		const view = render(<SessionView sessionId="sess-2" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
		expect(screen.queryByTestId("cloud-interface-switch-loader-screen")).not.toBeInTheDocument();
		expect(screen.getByTestId("terminal-center").getAttribute("data-terminal-switching-label")).toBeTruthy();
		// Once the account move ends, an unresolved workspace restart still gets its loader.
		interfaceTransitionState.status.transition!.phase = "failed";
		view.rerender(<SessionView sessionId="sess-2" />);
		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
	});

	it("never covers a restored Chat-mode cloud session with the terminal reconnect loader", () => {
		// Restore marks the session reconnecting; only its terminal pane clears
		// that, and a Chat-mode session never mounts one.
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = true;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "freestyle",
			desiredState: "running",
			observedState: "running",
		};
		useTerminalResetStore.getState().bump("sess-2", 1);

		render(<SessionView sessionId="sess-2" />);

		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
		expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
		// The flag is kept: a later switch to the terminal still waits for the
		// fresh worker's terminal.
		expect(useTerminalResetStore.getState().reconnecting["sess-2"]).toBe(true);
	});

	it("opens a new Chat-mode cloud session on its conversation while the worker starts", () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: "provisioning" };

		const view = render(<SessionView sessionId="sess-2" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
		expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();

		// The sandbox reports running a moment before its worker connects; the
		// startup screen must not flash in over the conversation then.
		session.cloud = { ...session.cloud, observedState: "running" };
		view.rerender(<SessionView sessionId="sess-2" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
	});

	it.each([false, true])("follows only startup events for a Chat session's startup screen until its chat has loaded (loaded: %s)", async (loaded) => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "provisioning" };

		const view = render(<SessionView sessionId="sess-2" />);
		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
		if (loaded) act(() => view.client.setQueryData(["cloud-chat-events", "cloud-org", "sess-2"], []));
		await waitFor(() => expect(cloudGetSessionMock).toHaveBeenCalled());
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		const fromStart = (subscribeSessionEventsMock.mock.calls as unknown as [{ after?: number; types?: string[] }][]).filter(([options]) => options.after === 0);
		if (loaded) expect(fromStart).toEqual([]);
		else expect(fromStart[0][0].types).toContain("workspace.script.step");
		for (const [options] of fromStart) expect(options.types ?? ["chat.assistant_delta"]).not.toContain("chat.assistant_delta");
	});

	it.each([
		["failed", "this start's", 5, true],
		["failed", "an earlier start's", 3 * 60, false],
		["running", "this start's, quiet for over an hour", 70, true],
		["running", "an earlier start's", 3 * 60, false],
	])("reads a %s Setup run from before the chat's window for the startup screen: %s", async (status, _, minutesAgo, shown) => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "provisioning" };
		const setupStep = {
			type: "workspace.script.step", sequence: 4, sessionId: "sess-2", createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
			payload: { phase: "setup", runId: "setup-1", step: 1, total: 1, status, ...(status === "failed" ? { exitCode: 3 } : {}), command: "make deps", repository: "" },
		};
		listSessionEventsMock.mockImplementation(async (_org: string, _session: string, query: { types?: readonly string[] }) =>
			({ events: query.types?.includes("workspace.script.step") ? [setupStep] : [], hasMore: false, nextAfter: 4 }));
		const view = render(<SessionView sessionId="sess-2" />);
		act(() => {
			view.client.setQueryData(["cloud-chat-history", "cloud-org", "sess-2"], { hasOlder: true, nextBefore: 900, recentPending: false, loadingOlder: false, generation: 1 });
			view.client.setQueryData(["cloud-chat-events", "cloud-org", "sess-2"], [{ type: "scm.updated", sequence: 900, sessionId: "sess-2", createdAt: new Date().toISOString(), payload: {} }]);
		});
		await waitFor(() => expect(view.client.getQueryData(["cloud-script-steps", "cloud-org", "sess-2"])).toEqual([setupStep]));
		const loader = within(screen.getByTestId("cloud-session-loader-screen"));
		if (shown) expect(await loader.findByTestId("script-run-panel")).toHaveTextContent("make deps");
		else expect(loader.queryByTestId("script-run-panel")).not.toBeInTheDocument();
	});

	it.each([["in", true], ["below", false]])("opens a pane split the shared stream passed over as the chat's history landed, %s its newest page", async (_, inPage) => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.cloud = { orgId: "cloud-org", createdByUserId: "guest-user", sandboxProvider: "docker", desiredState: "running", observedState: "running" };
		const claim = vi.spyOn(aoBridge.cloud, "claimPaneSplit").mockResolvedValue(false);
		const hang = vi.fn(async (options: unknown) => {
			await new Promise((resolve) => (options as { signal: AbortSignal }).signal.addEventListener("abort", resolve, { once: true }));
			return undefined;
		});
		subscribeSessionEventsMock.mockImplementation(hang);
		const requestId = inPage ? "5b0b2f0e-6a53-4c1c-9d3b-1f1f0a4f7c11" : "5b0b2f0e-6a53-4c1c-9d3b-1f1f0a4f7c12";
		useUiStore.setState({ developerMode: true, splitPanes: true });
		const view = render(<SessionView sessionId="sess-2" />);
		act(() => view.client.setQueryData(["cloud-me", "https://cloud.example.test", "guest-user"], { user: { id: "guest-user" } }));
		await waitFor(() => expect((hang.mock.lastCall?.[0] as { types?: string[] })?.types).toContain("pane.split"));
		const split = { type: "pane.split", sequence: 899, sessionId: "sess-2", createdAt: new Date().toISOString(), payload: { requestId, side: "right" } };
		listSessionEventsMock.mockImplementation(async (_org: string, _session: string, query: { types?: readonly string[] }) =>
			({ events: query.types?.includes("pane.split") ? [split] : [], hasMore: false, nextAfter: 899 }));
		act(() => view.client.setQueryData(["cloud-chat-events", "cloud-org", "sess-2"], [
			...(inPage ? [split] : []),
			{ type: "chat.assistant_message", sequence: 900, sessionId: "sess-2", createdAt: new Date().toISOString(), payload: {} },
		]));
		const unsubscribe = subscribeCloudSessionEvents({ baseUrl: "https://cloud.example.test", orgId: "cloud-org", sessionId: "sess-2" }, { onEvent: () => undefined, resumeAfter: () => 900 });
		try {
			await waitFor(() => expect(hang.mock.lastCall?.[0]).toMatchObject({ after: 900 }));
			await waitFor(() => expect(claim.mock.calls).toEqual([["sess-2", requestId]]));
		} finally {
			unsubscribe();
			claim.mockRestore();
			useUiStore.setState({ developerMode: false, splitPanes: false });
			subscribeSessionEventsMock.mockImplementation(async () => undefined);
		}
	});

	describe("the first message of a session starting behind the startup screen", () => {
		const queued = "Your message, sent when the workspace is ready";
		const opening = (interfaceMode?: "chat" | "tui") => ({ clientMessageId: "req-1", text: "Fix the flaky login test", createdAt: new Date().toISOString(), ...(interfaceMode ? { interfaceMode } : {}) });

		it("shows on a new Coder Chat session's startup screen", async () => {
			const session = workerSession("sess-2");
			session.mode = "chat";
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "provisioning" };
			const view = render(<SessionView sessionId="sess-2" />);
			act(() => seedCloudOpening(view.client, "cloud-org", "sess-2", opening("chat")));
			const loader = screen.getByTestId("cloud-session-loader-screen");
			expect(await within(loader).findByRole("figure", { name: queued })).toHaveTextContent("Fix the flaky login test");
			// The checklist stays.
			expect(within(loader).getByTestId("multi-step-loader-step")).toHaveTextContent("Creating the workspace");
		});

		it("shows from the first frame, before a just-created Chat session resolves", async () => {
			workspaceQueryState.data = [];
			cloudSessionQueryState.isLoading = true;
			try {
				const view = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
				act(() => seedCloudOpening(view.client, "cloud-org", "sess-1", opening("chat")));
				expect(await within(screen.getByTestId("cloud-session-loader-screen")).findByRole("figure", { name: queued })).toBeInTheDocument();
				// One started in the terminal does not show it: the agent gets it as its prompt.
				act(() => seedCloudOpening(view.client, "cloud-org", "sess-1", opening("tui")));
				await waitFor(() => expect(screen.queryByRole("figure", { name: queued })).not.toBeInTheDocument());
			} finally {
				cloudSessionQueryState.isLoading = false;
			}
		});

		it("does not show on a terminal session's startup screen", async () => {
			const session = workerSession("sess-2");
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "provisioning" };
			const view = render(<SessionView sessionId="sess-2" />);
			act(() => seedCloudOpening(view.client, "cloud-org", "sess-2", opening()));
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.queryByRole("figure", { name: queued })).not.toBeInTheDocument();
		});

		it("leaves a Freestyle Chat session starting in place on its conversation", async () => {
			const session = workerSession("sess-2");
			session.mode = "chat";
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: "provisioning" };
			const view = render(<SessionView sessionId="sess-2" />);
			act(() => seedCloudOpening(view.client, "cloud-org", "sess-2", opening("chat")));
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
			expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
			expect(screen.queryByRole("figure", { name: queued })).not.toBeInTheDocument();
			expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
		});

		it.each(["running", "failed"])("keeps a Freestyle Chat session first opened with a disconnected worker (%s) on its conversation", (observed) => {
			const session = workerSession("sess-2");
			session.mode = "chat";
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: observed };
			render(<SessionView sessionId="sess-2" />);
			expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
			expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
		});

		it("still raises the startup screen for a Coder Chat session with a disconnected worker", () => {
			const session = workerSession("sess-2");
			session.mode = "chat";
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "running" };
			render(<SessionView sessionId="sess-2" />);
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
		});

		it("shows no startup screen for a paused Freestyle Chat session", () => {
			const session = workerSession("sess-2");
			session.mode = "chat";
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" };
			render(<SessionView sessionId="sess-2" />);
			expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
		});
	});

	it("leaves a booting Coder Chat session's events to its chat, from before the session resolves", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			// Just created: the list does not have it yet.
			workspaceQueryState.data = [];
			cloudSessionQueryState.isLoading = true;
			const view = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(listSessionEventsMock).not.toHaveBeenCalled();
			// It resolves as a Chat session whose Coder workspace boots for minutes.
			workspaceQueryState.data = [...workspaces, {
				id: "cloud-project", name: "Cloud project", kind: "cloud", path: "",
				sessions: [{
					...workerSession("sess-1"), workspaceId: "cloud-project", mode: "chat", runtimeConnected: false,
					cloud: { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "provisioning" },
				}],
			}];
			cloudSessionQueryState.isLoading = false;
			view.rerender(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			// The chat under the screen reads them (mocked here); the screen reads none itself.
			expect(listSessionEventsMock).not.toHaveBeenCalled();
			// Its steps follow the chat's list.
			act(() => view.client.setQueryData(["cloud-chat-events", "cloud-org", "sess-1"], [
				{ type: "worker.connected", createdAt: new Date().toISOString(), sequence: 1, sessionId: "sess-1", payload: {} },
			]));
			await waitFor(() => expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent"));
		} finally {
			vi.useRealTimers();
			cloudSessionQueryState.isLoading = false;
		}
	});

	it("reads a booting terminal session's events once, then only as a safety net while its stream is open", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		subscribeSessionEventsMock.mockImplementation(async (options) => {
			const { onOpen, signal } = options as unknown as { onOpen?: () => void; signal: AbortSignal };
			onOpen?.();
			await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
		});
		try {
			const session = workerSession("sess-2");
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "provisioning" };
			render(<SessionView sessionId="sess-2" />);
			await waitFor(() => expect(listSessionEventsMock).toHaveBeenCalledTimes(1));
			await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
			expect(listSessionEventsMock).toHaveBeenCalledTimes(1);
			await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
			expect(listSessionEventsMock).toHaveBeenCalledTimes(2);
		} finally {
			subscribeSessionEventsMock.mockImplementation(async () => undefined);
			vi.useRealTimers();
		}
	});

	it("keeps the startup screen for a new terminal-mode cloud session", () => {
		const session = workerSession("sess-2");
		session.mode = "tui";
		session.runtimeConnected = false;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: "provisioning" };

		render(<SessionView sessionId="sess-2" />);
		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
	});

	it("keeps a waking Freestyle Chat session on its conversation, with its paused badge until the worker is back", () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "freestyle",
			desiredState: "paused",
			observedState: "stopped",
		};

		const view = render(<SessionView sessionId="sess-2" />);
		expect(screen.getByRole("status")).toHaveAttribute("data-cloud-lifecycle-stage", "paused");

		// Opening it wakes it: still no startup screen, and the badge stays.
		for (const observedState of ["restoring", "bootstrapping", "running"]) {
			session.cloud = { ...session.cloud, desiredState: "running", observedState };
			view.rerender(<SessionView sessionId="sess-2" />);
			expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
			expect(document.querySelector("[data-cloud-lifecycle-stage=paused]")).toBeInTheDocument();
		}

		session.runtimeConnected = true;
		view.rerender(<SessionView sessionId="sess-2" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
		expect(document.querySelector("[data-cloud-lifecycle-stage=paused]")).not.toBeInTheDocument();
	});

	it("badges a waking Freestyle Chat session that is waiting on its sandbox provider", () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "freestyle",
			desiredState: "running",
			observedState: "stopped",
			runtimeState: "stopped",
			startupError: { code: "provider_unavailable", message: "Waiting on the sandbox provider.", at: "2026-11-28T13:00:00Z" },
		};

		const view = render(<SessionView sessionId="sess-2" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveAttribute("data-cloud-lifecycle-stage", "waiting_on_provider");
		expect(screen.getByRole("status")).toHaveTextContent("Waiting on the sandbox provider");

		// The provider answers and the session moves on: the badge goes.
		session.cloud = { ...session.cloud, observedState: "bootstrapping", runtimeState: "bootstrapping", startupError: undefined };
		view.rerender(<SessionView sessionId="sess-2" />);
		expect(document.querySelector("[data-cloud-lifecycle-stage=waiting_on_provider]")).not.toBeInTheDocument();
	});

	it("keeps a restored Coder Chat session's loader while its workspace comes back", () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "restoring",
		};
		useTerminalResetStore.getState().bump("sess-2", 1);

		render(<SessionView sessionId="sess-2" />);

		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
		expect(screen.getByTestId("multi-step-loader-step")).not.toHaveTextContent("Connecting your terminal");
	});

	it.each([
		["worker", "requested"],
		["worker", "provisioning"],
		["orchestrator", "provisioning"],
		["orchestrator", "bootstrapping"],
	] as const)("shows the startup loader over Coder Chat %s while its workspace is %s", (kind, observedState) => {
		const session = workerSession(kind === "orchestrator" ? "sess-orch" : "sess-2");
		session.mode = "chat";
		session.runtimeConnected = false;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState,
			coderWorkspaceUrl: "https://coder.example.com/@me/ws",
		};

		render(<SessionView sessionId={session.id} />);

		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
	});

	it("drops the Coder Chat startup loader once the workspace is connected", () => {
		const session = workerSession("sess-2");
		session.mode = "chat";
		session.runtimeConnected = true;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "running" };

		render(<SessionView sessionId="sess-2" />);

		expect(screen.getByTestId("cloud-chat-surface")).toBeInTheDocument();
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
	});

	it("does not skip agent preparation just because the worker reports running", async () => {
		autoAttachSessionTerminal.current = false;
		const session = workerSession("sess-2");
		session.mode = "tui";
		session.runtimeConnected = true;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "running",
		};

		render(<SessionView sessionId="sess-2" />);

		expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Preparing your repository and agent");
		await waitFor(() => expect(subscribeSessionEventsMock).toHaveBeenCalled());
		act(() => subscribeSessionEventsMock.mock.calls[0][0].onEvent({
			type: "agent.ready", sessionId: "sess-2", sequence: 1, createdAt: new Date().toISOString(), payload: {},
		}));
		expect(screen.getByTestId("multi-step-loader-step")).toHaveTextContent("Connecting your terminal");
	});

	it("waits for a Cloud orchestrator's terminal content after the worker connects", () => {
		autoAttachSessionTerminal.current = false;
		const session = workerSession("sess-orch");
		session.mode = "tui";
		session.runtimeConnected = true;
		session.cloud = { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: "running" };
		const view = render(<SessionView sessionId="sess-orch" />);
		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
		autoAttachSessionTerminal.current = true;
		session.terminalGeneration = "ready";
		view.rerender(<SessionView sessionId="sess-orch" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
	});

	it("checks the final step when terminal content is ready, then reveals it", () => {
		vi.useFakeTimers();
		try {
			autoAttachSessionTerminal.current = false;
			const session = workerSession("sess-2");
			session.mode = "tui";
			session.runtimeConnected = true;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "running" };
			const view = render(<SessionView sessionId="sess-2" />);
			act(() => vi.advanceTimersByTime(200));
			autoAttachSessionTerminal.current = true;
			session.terminalGeneration = "ready";
			view.rerender(<SessionView sessionId="sess-2" />);
			expect(screen.getAllByTestId("multi-step-loader-check")).toHaveLength(4);
			expect(screen.getByTestId("cloud-session-loader-screen")).toHaveClass("cloud-session-loader--complete");
			act(() => vi.advanceTimersByTime(360));
			expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
			view.unmount();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not re-raise the full-screen loader when a connected cloud session's runtime relay drops mid-turn", () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = true;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "running",
		};
		const view = render(<SessionView sessionId="sess-2" />);
		// Connected: no lifecycle loader over the terminal.
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();

		// The worker relay row lapses mid-turn: runtimeConnected flips false while the
		// sandbox stays running (stage -> "restoring_agent"). The connect latch must
		// keep the terminal visible instead of re-raising the full-screen loader.
		session.runtimeConnected = false;
		view.rerender(<SessionView sessionId="sess-2" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
	});

	it("shows the live agent terminal (not the loader) while the sandbox is still bootstrapping", () => {
		// Fresh spawn: the agent runs its first turn while observed is still
		// "bootstrapping" (flips to "running" only afterwards). Once the agent
		// terminal is minted (terminalGeneration set) and the relay is connected,
		// the terminal is streaming and must be visible, not covered by the loader.
		const session = workerSession("sess-2");
		session.runtimeConnected = true;
		session.terminalGeneration = "6234";
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "bootstrapping",
		};
		render(<SessionView sessionId="sess-2" />);
		expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
	});

	it("keeps the loader while bootstrapping before the agent terminal is minted", () => {
		const session = workerSession("sess-2");
		session.runtimeConnected = true;
		session.terminalGeneration = undefined;
		session.cloud = {
			orgId: "cloud-org",
			sandboxProvider: "coder",
			desiredState: "running",
			observedState: "bootstrapping",
		};
		render(<SessionView sessionId="sess-2" />);
		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
	});

	describe("cloud startup errors", () => {
		const startupError = {
			code: "workspace_not_ready",
			message: "Your Coder workspace wasn't ready after 20 minutes.",
			at: "2026-10-08T00:00:00Z",
		};
		function failedCloudSession(cloud: Partial<NonNullable<WorkspaceSession["cloud"]>>) {
			const session = workerSession("sess-2");
			session.runtimeConnected = false;
			session.cloud = { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "terminated", ...cloud };
			return session;
		}

		it("replaces the pane with the server's reason and retries startup once AO gives up", async () => {
			failedCloudSession({ runtimeState: "terminated", startupError });
			const view = render(<SessionView sessionId="sess-2" />);
			const invalidate = vi.spyOn(view.client, "invalidateQueries");

			const errorState = screen.getByTestId("cloud-session-startup-error");
			expect(within(errorState).getByRole("heading", { name: "This session couldn't start" })).toBeInTheDocument();
			expect(errorState).toHaveTextContent(startupError.message);
			expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument();
			// The topbar stays usable above the error state.
			expect(screen.getByTestId("session-topbar-host").contains(errorState)).toBe(false);

			// Retry waits while the resume that opening the session sent is in flight.
			await waitFor(() => expect(within(errorState).getByRole("button", { name: "Retry" })).toBeEnabled());
			fireEvent.click(within(errorState).getByRole("button", { name: "Retry" }));
			await waitFor(() => expect(cloudRetryStartupMock).toHaveBeenCalledWith("cloud-org", "sess-2"));
			await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-sessions"] }));
		});

		it("keeps a transiently failed runtime on the loader with its startup reason", () => {
			// "failed" is retried by the reconciler with backoff, so it is not final.
			failedCloudSession({ runtimeState: "failed", observedState: "failed", startupError });
			render(<SessionView sessionId="sess-2" />);
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.getByTestId("cloud-session-startup-note")).toHaveTextContent(startupError.message);
			expect(screen.queryByTestId("cloud-session-startup-error")).not.toBeInTheDocument();
		});

		it("keeps the loader with a still-retrying note while AO keeps trying", () => {
			failedCloudSession({ runtimeState: "bootstrapping", observedState: "bootstrapping", startupError });
			render(<SessionView sessionId="sess-2" />);
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.getByTestId("cloud-session-startup-note")).toHaveTextContent(
				`${startupError.message} Orchestrator is still retrying.`,
			);
			expect(screen.queryByTestId("cloud-session-startup-error")).not.toBeInTheDocument();
		});

		// The control plane says it is waiting on the sandbox provider (an
		// outage) and still retrying: the session says so in the app's words,
		// with nothing that looks failed and no Retry to click again.
		it("shows a provider outage as waiting on the sandbox provider, not as failed", () => {
			const providerWait = { code: "provider_unavailable", message: "Waiting on the sandbox provider, which isn't responding right now.", at: "2026-11-28T13:00:00Z" };
			failedCloudSession({ runtimeState: "restoring", observedState: "restoring", startupError: providerWait });
			render(<SessionView sessionId="sess-2" />);
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.getByTestId("cloud-session-startup-note")).toHaveTextContent(
				"Waiting on the sandbox provider. Orchestrator is still retrying.",
			);
			expect(screen.queryByTestId("cloud-session-startup-error")).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		});

		it("names the provider when AO stopped waiting on it", () => {
			const parked = { code: "provider_unavailable", message: "The sandbox provider didn't respond for 10 minutes.", at: "2026-11-28T13:10:00Z" };
			failedCloudSession({ runtimeState: "terminated", startupError: parked });
			render(<SessionView sessionId="sess-2" />);
			const errorState = screen.getByTestId("cloud-session-startup-error");
			expect(within(errorState).getByRole("heading", { name: "The sandbox provider didn't respond" })).toBeInTheDocument();
			expect(within(errorState).getByRole("button", { name: "Retry" })).toBeInTheDocument();
		});

		it("never leaves an ended cloud session blank without a startup reason", () => {
			failedCloudSession({ runtimeState: "terminated", runtimeError: "sandbox was deleted" });
			render(<SessionView sessionId="sess-2" />);
			const errorState = screen.getByTestId("cloud-session-startup-error");
			expect(within(errorState).getByRole("heading", { name: "This session isn't running" })).toBeInTheDocument();
			expect(errorState).toHaveTextContent("sandbox was deleted");
			expect(within(errorState).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		});

		it("falls back to a generic message when the runtime reports no error", () => {
			failedCloudSession({ runtimeState: "terminated" });
			render(<SessionView sessionId="sess-2" />);
			expect(screen.getByTestId("cloud-session-startup-error")).toHaveTextContent("Its cloud workspace is no longer running.");
		});

		it("shows startup progress instead of a blank pane while a failed runtime is retried", () => {
			failedCloudSession({ runtimeState: "failed", observedState: "failed" });
			render(<SessionView sessionId="sess-2" />);
			expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
			expect(screen.queryByTestId("cloud-session-startup-error")).not.toBeInTheDocument();
		});
	});

	it("shows a pending Terminal import archive and switches to Terminal after adoption", () => {
		const session = workerSession("sess-1");
		session.mode = "tui";
		session.provider = "gemini";
		session.needsResume = true;
		session.status = "idle";
		const view = render(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
		session.needsResume = undefined;
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		expect(screen.getByTestId("terminal-target")).toBeInTheDocument();
	});

	it("activates a new terminal opened while a file tab is selected", async () => {
		const shell = {
			handleId: "sh-after-file",
			projectId: "proj-1",
			sessionId: "sess-1",
			title: "Terminal 1",
			workingDir: "/p",
			createdAt: "2026-08-31T00:00:00Z",
		};
		const finishCreate = mockShellCreation();
		const view = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		expect(await screen.findByTestId("session-file-workspace")).toHaveTextContent("src/panel.tsx");

		openNewTerminal();
		expect(screen.getByTestId("session-file-workspace").closest("[inert]")).not.toBeNull();
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("pending-shell:1");
		finishCreate(0, shell, view);
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("sh-after-file");
	});

	it("keeps the selection and tab order when shells opened in quick succession are created", () => {
		const finishCreate = mockShellCreation();
		const shell = (n: number) => ({
			handleId: `sh-${n}`,
			projectId: "proj-1",
			sessionId: "sess-1",
			title: `Terminal ${n}`,
			workingDir: "/p",
			createdAt: `2026-08-31T00:00:0${n}Z`,
		});
		const view = render(<SessionView sessionId="sess-1" />);

		openNewTerminal();
		openNewTerminal();
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("pending-shell:2");

		// The first shell arrives while the second tab is selected.
		finishCreate(0, shell(1), view);
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("pending-shell:2");
		expect(screen.getByTestId("auxiliary-tab-order-tui-sess-1")).toHaveTextContent("sh-1|pending-shell:2");

		finishCreate(1, shell(2), view);
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("sh-2");
		expect(screen.getByTestId("auxiliary-tab-order-tui-sess-1")).toHaveTextContent("sh-1|sh-2");
	});

	it("selects the neighbouring shell when the pending tab is closed", () => {
		const finishCreate = mockShellCreation();
		const shell = (n: number) => ({
			handleId: `sh-${n}`,
			projectId: "proj-1",
			sessionId: "sess-1",
			title: `Terminal ${n}`,
			workingDir: "/p",
			createdAt: `2026-08-31T00:00:0${n}Z`,
		});
		const view = render(<SessionView sessionId="sess-1" />);
		for (let i = 0; i < 4; i++) openNewTerminal();
		for (let i = 0; i < 3; i++) finishCreate(i, shell(i + 1), view);
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("pending-shell:4");

		fireEvent.click(screen.getByRole("button", { name: "close Terminal 4" }));
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("sh-3");
	});

	// The close runs against a render that has not seen Terminal 3's shell
	// arrive, so it selects Terminal 3's pending tab; the selection must follow
	// that tab to its shell rather than fall back to the agent.
	it("selects the neighbouring shell when a pending tab is closed before the view sees its neighbour arrive", () => {
		const shell = (n: number) => ({
			handleId: `sh-${n}`,
			projectId: "proj-1",
			sessionId: "sess-1",
			title: `Terminal ${n}`,
			workingDir: "/p",
			createdAt: `2026-08-31T00:00:0${n}Z`,
		});
		const pending = (n: number) => ({ ...shell(n), handleId: `pending-shell:${n}`, workingDir: "", optimistic: true as const });
		const view = render(<SessionView sessionId="sess-1" />);
		// The shell layout opens the tab and makes it active; the view follows.
		for (let n = 1; n <= 4; n++) {
			shellTerminalsState.data = [...shellTerminalsState.data, pending(n)];
			act(() => useUiStore.getState().setActiveShellTerminal(`pending-shell:${n}`));
			view.rerender(<SessionView sessionId="sess-1" />);
		}
		for (let n = 1; n <= 3; n++) {
			shellTerminalsState.data = shellTerminalsState.data.map((row) => (row.handleId === `pending-shell:${n}` ? shell(n) : row));
			adoptedShellHandles.set(`pending-shell:${n}`, `sh-${n}`);
			if (n < 3) view.rerender(<SessionView sessionId="sess-1" />);
		}
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("pending-shell:4");

		fireEvent.click(screen.getByRole("button", { name: "close Terminal 4" }));
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("sh-3");
	});

	it("reveals a command cue terminal over an open file", async () => {
		shellTerminalsState.data = [{ handleId: "cue-shell", projectId: "proj-1", sessionId: "sess-1", title: "Terminal 4", workingDir: "/p", createdAt: "2026-09-26T00:00:00Z" }];
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		expect(await screen.findByTestId("session-file-workspace")).toBeInTheDocument();
		act(() => useUiStore.getState().setActiveShellTerminal("cue-shell"));
		await waitFor(() => expect(screen.getByTestId("session-file-workspace").closest("[inert]")).not.toBeNull());
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("cue-shell");
	});

	it("reveals a command cue terminal over reviewer chat", async () => {
		shellTerminalsState.data = [{ handleId: "cue-shell", projectId: "proj-1", sessionId: "sess-1", title: "Terminal 4", workingDir: "/p", createdAt: "2026-09-26T00:00:00Z" }];
		const view = render(<SessionView sessionId="sess-1" />);
		act(() => view.client.setQueryData(["session-reviews", "sess-1"], {
			reviewerHandleId: "review-chat:review-1",
			reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" },
			reviews: [], runs: [],
		}));
		fireEvent.click(screen.getByRole("button", { name: "open reviewer chat" }));
		expect(screen.getByTestId("reviewer-chat-surface")).toBeVisible();
		act(() => useUiStore.getState().setActiveShellTerminal("cue-shell"));
		// Outside a split, a reviewer chat that is not selected is not kept mounted.
		await waitFor(() => expect(screen.queryByTestId("reviewer-chat-surface")).not.toBeInTheDocument());
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("cue-shell");
		fireEvent.click(screen.getByRole("button", { name: "open reviewer chat" }));
		expect(screen.getByTestId("reviewer-chat-surface")).toBeVisible();
	});

	it("reveals the primary chat for each palette hit over a file tab", async () => {
		workerSession("sess-1").mode = "chat";
		render(<SessionView sessionId="sess-1" />);
		for (const messageId of ["m1", "m2"]) {
			fireEvent.click(screen.getByRole("button", { name: "view review file" }));
			const filePane = await screen.findByTestId("session-file-workspace");
			expect(filePane.closest("[inert]")).toBeNull();
			act(() => useUiStore.getState().requestChatMessageFocus("sess-1", messageId, "flaky login"));
			await waitFor(() => expect(filePane.closest("[inert]")).not.toBeNull());
			expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
		}
		act(() => useUiStore.setState({ chatMessageFocusRequest: null }));
	});

	it("does not switch a TUI session's pane for a primary chat hit", async () => {
		workerSession("sess-1").mode = "tui";
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		const filePane = await screen.findByTestId("session-file-workspace");
		act(() => useUiStore.getState().requestChatMessageFocus("sess-1", "m1", "flaky login"));
		expect(filePane.closest("[inert]")).toBeNull();
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		act(() => useUiStore.setState({ chatMessageFocusRequest: null }));
	});

	it("opens the reviewer chat a palette hit names", async () => {
		const view = render(<SessionView sessionId="sess-1" />);
		act(() => view.client.setQueryData(["session-reviews", "sess-1"], {
			reviewerHandleId: "review-chat:review-1",
			reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" },
			reviews: [], runs: [],
		}));
		expect(screen.queryByTestId("reviewer-chat-surface")).not.toBeInTheDocument();
		act(() => useUiStore.getState().requestChatMessageFocus("sess-1", "m1", "flaky login", "review-1"));
		expect(await screen.findByTestId("reviewer-chat-surface")).toHaveTextContent("review-1");
		act(() => useUiStore.setState({ chatMessageFocusRequest: null }));
	});

	it("does not offer a new terminal for orchestrator sessions", () => {
		render(<SessionView sessionId="sess-orch" />);

		expect(screen.queryByRole("button", { name: "New tab" })).not.toBeInTheDocument();
	});

	// Regression (#3874 then re-added by #4252): the prime top bar carries session
	// identity, status, and controls — never the worktree branch. A branch badge
	// beside the actions duplicates a fact the inspector, board card, and command
	// palette already own, and its long name crowds the controls it sits next to.
	it.each([
		["a terminal worker", "sess-1", "tui", true],
		["a chat worker", "sess-1", "chat", true],
		["an orchestrator", "sess-orch", "tui", false],
	] as const)("keeps the git branch out of %s session's top bar", (_label, sessionId, mode, offersNewTerminal) => {
		workerSession(sessionId).mode = mode;

		render(<SessionView sessionId={sessionId} />);

		expect(screen.queryByText("ao/sess-1")).not.toBeInTheDocument();
		expect(screen.queryByTitle("ao/sess-1")).not.toBeInTheDocument();
		expect(document.querySelector(".icon-git-branch")).toBeNull();
		// The session's own actions still ride in the same top-bar slot.
		expect(screen.getByTestId("mock-session-topbar")).toBeInTheDocument();
		expect(Boolean(screen.queryByRole("button", { name: "New tab" }))).toBe(offersNewTerminal);
	});

	it("shows a shell opened from chat and returns to the chat agent tab", () => {
		const session = workspaces[0]!.sessions.find((candidate) => candidate.id === "sess-1")!;
		session.mode = "chat";
		const shell = {
			handleId: "sh-chat",
			projectId: "proj-1",
			sessionId: "sess-1",
			title: "chat shell",
			workingDir: "/p",
			createdAt: "2026-08-04T00:00:00Z",
		};
		const finishCreate = mockShellCreation();

		const view = render(<SessionView sessionId="sess-1" />);
		expect(screen.getByText("chat surface")).toBeInTheDocument();

		// Opening a shell from chat keeps the chat surface mounted: the shell is
		// a tab in its header and renders as the surface's active pane.
		fireEvent.click(screen.getByRole("button", { name: "open shell from chat" }));
		finishCreate(0, shell, view);
		expect(screen.getByText("chat surface")).toBeInTheDocument();
		expect(screen.getByTestId("shell-tabs")).toHaveTextContent("chat shell");
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("shell");

		fireEvent.click(screen.getByRole("button", { name: "select chat tab" }));
		expect(screen.getByText("chat surface")).toBeInTheDocument();
		expect(screen.queryByTestId("terminal-target")).not.toBeInTheDocument();
	});

	it("keeps a tree-opened file tab's request across session navigation", async () => {
		workerSession("sess-1").mode = "chat";
		workerSession("sess-2").mode = "chat";
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		const view = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "select src/App.tsx" }));
		const requestKey = (await screen.findByTestId("session-file-workspace")).getAttribute("data-request-key");
		expect(requestKey).toBeTruthy();

		view.rerender(<SessionView sessionId="sess-2" />);
		view.rerender(<SessionView sessionId="sess-1" />);

		expect(await screen.findByTestId("session-file-workspace")).toHaveAttribute("data-request-key", requestKey);
	});

	it("does not replay a consumed chat line request after session navigation", async () => {
		workerSession("sess-1").mode = "chat";
		workerSession("sess-2").mode = "chat";
		const view = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open chat basename" }));
		expect(await screen.findByTestId("session-file-workspace")).toHaveAttribute("data-line", "120");
		fireEvent.click(screen.getByRole("button", { name: "consume initial line" }));

		view.rerender(<SessionView sessionId="sess-2" />);
		view.rerender(<SessionView sessionId="sess-1" />);

		expect(await screen.findByTestId("session-file-workspace")).not.toHaveAttribute("data-line");
	});

	// #5997 review: SessionView remounts on a route round-trip (session -> board ->
	// session), so a new open request must never reuse a key the store
	// remembered a display mode for; otherwise an explicit "open diff" (or Edit)
	// is hijacked into the remembered Rich preview.
	it("never lets a remembered display mode capture a new request after a remount", async () => {
		workerSession("sess-1").mode = "chat";
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		const first = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "select src/App.tsx" }));
		const firstKey = Number((await screen.findByTestId("session-file-workspace")).getAttribute("data-request-key"));
		// The pane records the Rich preview picked for that request.
		act(() => useUiStore.getState().setFileDisplayMode("sess-1", "src/App.tsx", "rendered", firstKey));
		first.unmount();

		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open diff src/App.tsx in center" }));
		const pane = await screen.findByTestId("session-file-workspace");
		expect(pane).toHaveAttribute("data-mode", "diff");
		const secondKey = Number(pane.getAttribute("data-request-key"));
		expect(rememberedFileDisplayMode(useUiStore.getState(), "sess-1", "src/App.tsx", secondKey)).toBeUndefined();
	});

	it("opens Edit as an editor, not a remembered Rich preview, after a remount", async () => {
		workerSession("sess-1").mode = "chat";
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		const first = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "select src/App.tsx" }));
		const firstKey = Number((await screen.findByTestId("session-file-workspace")).getAttribute("data-request-key"));
		act(() => useUiStore.getState().setFileDisplayMode("sess-1", "src/App.tsx", "rendered", firstKey));
		first.unmount();

		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "edit src/App.tsx in center" }));
		const pane = await screen.findByTestId("session-file-workspace");
		expect(pane).toHaveAttribute("data-mode", "file");
		expect(pane).toHaveAttribute("data-editing", "true");
		expect(rememberedFileDisplayMode(useUiStore.getState(), "sess-1", "src/App.tsx", Number(pane.getAttribute("data-request-key")))).toBeUndefined();
	});

	// #5984 follow-up from the issue author: a file revealed from a link must
	// not reopen, or take focus back from the agent, on every return.
	it("does not reopen a revealed file the user closed after switching sessions", async () => {
		workerSession("sess-1").mode = "chat";
		workerSession("sess-2").mode = "chat";
		const view = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		await screen.findByTestId("session-file-workspace");
		fireEvent.click(screen.getByRole("button", { name: "Close panel.tsx" }));
		await waitFor(() => expect(screen.queryByTestId("session-file-workspace")).not.toBeInTheDocument());

		view.rerender(<SessionView sessionId="sess-2" />);
		view.rerender(<SessionView sessionId="sess-1" />);

		await act(async () => {});
		expect(screen.queryByTestId("session-file-workspace")).not.toBeInTheDocument();
	});

	it("keeps the agent tab selected after switching sessions when a revealed file is open", async () => {
		workerSession("sess-1").mode = "tui";
		workerSession("sess-2").mode = "tui";
		const view = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		await screen.findByTestId("session-file-workspace");
		fireEvent.click(screen.getByRole("button", { name: "select agent tab" }));
		await waitFor(() => expect(screen.getByTestId("session-file-workspace").closest("[inert]")).not.toBeNull());

		view.rerender(<SessionView sessionId="sess-2" />);
		view.rerender(<SessionView sessionId="sess-1" />);

		await act(async () => {});
		expect(screen.getByTestId("session-file-workspace").closest("[inert]")).not.toBeNull();
		expect(screen.getByRole("button", { name: "Close panel.tsx" })).toBeInTheDocument();
	});

	it("preserves mixed tab order across session navigation and interface changes", async () => {
		workerSession("sess-1").mode = "chat";
		workerSession("sess-2").mode = "chat";
		shellTerminalsState.data = [
			{
				handleId: "sh-a",
				projectId: "proj-1",
				sessionId: "sess-1",
				title: "session one shell",
				workingDir: "/p",
				createdAt: "2026-08-31T00:00:00Z",
			},
		];
		const view = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		await screen.findByTestId("session-file-workspace");
		fireEvent.click(screen.getByRole("button", { name: "reorder auxiliary tabs" }));
		expect(screen.getByTestId("auxiliary-tab-order-sess-1")).toHaveTextContent(
			"sh-a|file:src/panel.tsx",
		);

		view.rerender(<SessionView sessionId="sess-2" />);
		view.rerender(<SessionView sessionId="sess-1" />);

		expect(screen.getByTestId("auxiliary-tab-order-sess-1")).toHaveTextContent(
			"sh-a|file:src/panel.tsx",
		);

		workerSession("sess-1").mode = "tui";
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("auxiliary-tab-order-tui-sess-1")).toHaveTextContent(
			"sh-a|file:src/panel.tsx",
		);
	});

	it("selects the adjacent shell when closing a reordered file tab", async () => {
		workerSession("sess-1").mode = "chat";
		shellTerminalsState.data = [
			{
				handleId: "sh-a",
				projectId: "proj-1",
				sessionId: "sess-1",
				title: "session one shell",
				workingDir: "/p",
				createdAt: "2026-08-31T00:00:00Z",
			},
		];
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		await screen.findByTestId("session-file-workspace");
		fireEvent.click(screen.getByRole("button", { name: "reorder auxiliary tabs" }));
		fireEvent.click(screen.getByRole("button", { name: "Close panel.tsx" }));

		expect(screen.queryByTestId("session-file-workspace")).not.toBeInTheDocument();
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("shell");
	});

	it("preserves a reordered reviewer position while the session is inactive", async () => {
		const worker = workerSession("sess-1");
		worker.mode = "chat";
		worker.prs = [
			{
				url: "https://github.com/acme/repo/pull/7",
				number: 7,
				state: "open",
				ci: "passing",
				review: "none",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: "2026-06-15T00:00:00Z",
			},
		];
		shellTerminalsState.data = [
			{
				handleId: "sh-a",
				projectId: "proj-1",
				sessionId: "sess-1",
				title: "session one shell",
				workingDir: "/p",
				createdAt: "2026-08-31T00:00:00Z",
			},
		];
		reviewGetMock.mockResolvedValueOnce({
			data: { reviewerHandleId: "review-sess-1", reviewerHarness: "codex", reviews: [] },
			error: undefined,
		});
		const view = render(<SessionView sessionId="sess-1" />);

		await screen.findByRole("button", { name: "Reviewer" });
		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		await screen.findByTestId("session-file-workspace");
		fireEvent.click(screen.getByRole("button", { name: "reorder reviewer tab" }));
		expect(screen.getByTestId("auxiliary-tab-order-sess-1")).toHaveTextContent(
			"sh-a|reviewer:review-sess-1|file:src/panel.tsx",
		);

		worker.status = "terminated";
		worker.isTerminated = true;
		view.rerender(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "reorder visible tabs" }));
		worker.status = "working";
		worker.isTerminated = false;
		view.rerender(<SessionView sessionId="sess-1" />);

		await screen.findByRole("button", { name: "Reviewer" });
		expect(screen.getByTestId("auxiliary-tab-order-sess-1")).toHaveTextContent(
			"file:src/panel.tsx|reviewer:review-sess-1|sh-a",
		);
	});

	it("keeps a shell's reordered position when closing it fails", async () => {
		workerSession("sess-1").mode = "chat";
		shellTerminalsState.data = [
			{
				handleId: "sh-a",
				projectId: "proj-1",
				sessionId: "sess-1",
				title: "session one shell",
				workingDir: "/p",
				createdAt: "2026-08-31T00:00:00Z",
			},
		];
		closeShellTerminalMock.mockImplementation((_handleId, options) => {
			options?.onError?.({ code: "SHELL_TERMINAL_CLOSE_FAILED" });
		});
		const view = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		await screen.findByTestId("session-file-workspace");
		fireEvent.click(screen.getByRole("button", { name: "reorder auxiliary tabs" }));
		fireEvent.click(screen.getByRole("button", { name: "session one shell" }));
		fireEvent.click(screen.getByRole("button", { name: "close session one shell" }));
		view.rerender(<SessionView sessionId="sess-1" />);

		expect(screen.getByTestId("auxiliary-tab-order-sess-1")).toHaveTextContent(
			"sh-a|file:src/panel.tsx",
		);
	});

	it.each([
		["Terminal UI worker", "sess-1", "tui", "chat", "Switch to chat UI"],
		["Terminal UI orchestrator", "sess-orch", "tui", "chat", "Switch to chat UI"],
	] as const)("switches an idle %s directly with drain", async (_label, sessionId, mode, targetMode, buttonName) => {
		interfaceTransitionState.status = { supported: true, targetMode };
		const session = workerSession(sessionId);
		session.mode = mode;
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId={sessionId} />);

		await chooseSessionAction(buttonName);

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({ targetMode, policy: "drain", historyPolicy: "strict" });
	});

	it.each([
		["tui", "chat", "Switch to chat UI"],
		["chat", "tui", "Switch to terminal UI"],
	] as const)("shows one Cloud %s to %s switch control", async (mode, targetMode, action) => {
		interfaceTransitionState.status = { supported: true, targetMode };
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1" };
		session.mode = mode;
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId="sess-1" />);

		expect(screen.getAllByRole("button", { name: action })).toHaveLength(1);
	});

	it.each(["codex", "claude-code"] as const)("passes a pending Cloud %s model and effort into Chat-to-terminal handoff", async (provider) => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1" };
		session.provider = provider;
		session.mode = "chat";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:${session.provider}`, JSON.stringify({ model: "selected-in-chat", reasoningEffort: "xhigh" }));
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "report cloud chat work" }));
		await chooseSessionAction("Switch to terminal UI");
		await waitFor(() => expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "tui", policy: "drain", historyPolicy: "strict",
			model: "selected-in-chat", reasoningEffort: "xhigh",
		}));
	});

	it("keeps the Cloud terminal's worker epoch after Chat to Terminal completes", () => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1" };
		session.mode = "tui";
		session.terminalGeneration = "23";
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: {
				id: "completed-chat-to-terminal",
				sessionId: session.id,
				sourceMode: "chat",
				targetMode: "tui",
				phase: "completed",
			} as NonNullable<SessionInterfaceTransitionStatus["transition"]>,
		};

		render(<SessionView sessionId="sess-1" />);

		expect(screen.getByTestId("terminal-center")).toHaveAttribute("data-terminal-generation", "");
	});

	it.each(["working"] as const)(
		"asks how to switch a Cloud Terminal that appears %s",
		async (status) => {
			interfaceTransitionState.status = { supported: true, targetMode: "chat" };
			const session = workerSession("sess-1");
			session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
			session.mode = "tui";
			session.status = status;
			session.activity = {
				state: "active",
				lastActivityAt: "2026-08-06T00:00:00Z",
			};

			render(<SessionView sessionId="sess-1" />);
			await chooseSessionAction("Switch to chat UI");

			const dialog = screen.getByRole("dialog", { name: "Switch to Chat UI?" });
			expect(within(dialog).getByRole("button", { name: /^Finish work, then switch/ })).toBeInTheDocument();
			expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
			fireEvent.click(within(dialog).getByRole("button", { name: /^Stop now and switch/ }));
			expect(interfaceTransitionMock.start).toHaveBeenCalledWith({ targetMode: "chat", policy: "interrupt", historyPolicy: "strict" });
		},
	);

	it("switches an idle Cloud Terminal with interrupt without a termination prompt", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId="sess-1" />);
		await chooseSessionAction("Switch to chat UI");

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "chat", policy: "interrupt", historyPolicy: "strict",
		});
	});

	it("asks for a switch policy when fresh Cloud activity is busy despite an idle session list", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		cloudGetSessionMock.mockResolvedValueOnce({ session: { activityState: "active", status: "working" } });

		render(<SessionView sessionId="sess-1" />);
		await chooseSessionAction("Switch to chat UI");

		expect(cloudGetSessionMock).toHaveBeenCalledWith("org-1", "sess-1");
		const dialog = screen.getByRole("dialog", { name: "Switch to Chat UI?" });
		expect(within(dialog).getByRole("button", { name: /^Finish work, then switch/ })).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: /^Stop now and switch/ })).toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
	});

	it("ignores a Cloud activity check after navigating to another session", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		let finishCheck!: (value: { session: { activityState: string; status: string } }) => void;
		cloudGetSessionMock.mockImplementationOnce(() => new Promise((resolve) => { finishCheck = resolve; }));

		const view = render(<SessionView sessionId="sess-1" />);
		await chooseSessionAction("Switch to chat UI");
		view.rerender(<SessionView sessionId="sess-2" />);
		await act(async () => finishCheck({ session: { activityState: "idle", status: "idle" } }));

		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog", { name: "Switch to Chat UI?" })).not.toBeInTheDocument();
	});


	it.each([
		["tui", "chat", "Switching to Chat UI"],
		["chat", "tui", "Switching to Terminal UI"],
	] as const)("shows the full-page loader during a Cloud %s to %s switch", (mode, targetMode, label) => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = mode;
		interfaceTransitionState.status = {
			supported: true,
			targetMode,
			transition: {
				id: "switching-cloud-interface",
				sessionId: session.id,
				sourceMode: mode,
				targetMode,
				policy: "interrupt",
				historyPolicy: "strict",
				phase: "source_stopping",
				createdAt: "2026-09-28T00:00:00Z",
				updatedAt: "2026-09-28T00:00:01Z",
			},
		};

		render(<SessionView sessionId="sess-1" />);
		const loader = screen.getByTestId("cloud-interface-switch-loader-screen");
		expect(loader).toBeInTheDocument();
		expect(within(loader).getByRole("status", { name: label })).toBeInTheDocument();
		expect(loader).not.toHaveTextContent("Stopping controller");
		expect(loader.querySelector(".icon-loader-circle.animate-spin")).not.toBeNull();
		expect(loader.querySelector("[data-testid='multi-step-loader']")).toBeNull();
		expect(loader.querySelector(".text-success")).toBeNull();
	});

	it.each([
		["tui", "chat", "Waiting to switch… Switching to Chat UI."],
		["chat", "tui", "Waiting to switch… Switching to Terminal UI."],
	] as const)("keeps the Cloud %s surface usable while work finishes before switching to %s", (mode, targetMode, label) => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = mode;
		interfaceTransitionState.status = {
			supported: true,
			targetMode,
			transition: {
				id: "waiting-cloud-interface", sessionId: session.id, sourceMode: mode, targetMode,
				policy: "drain", historyPolicy: "strict", phase: "draining",
				createdAt: "2026-09-28T00:00:00Z", updatedAt: "2026-09-28T00:00:01Z",
			},
		};

		const view = render(<SessionView sessionId="sess-1" />);
		expect(screen.queryByTestId("cloud-interface-switch-loader-screen")).not.toBeInTheDocument();
		expect(screen.getByRole("status", { name: label })).toBeInTheDocument();
		if (mode === "tui") {
			expect(screen.getByTestId("terminal-center")).toHaveAttribute("data-agent-input-disabled", "false");
		} else {
			expect(screen.getByTestId("cloud-chat-surface")).toHaveAttribute("data-transitioning", "false");
		}

		interfaceTransitionState.status.transition!.phase = "source_stopping";
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("cloud-interface-switch-loader-screen")).toBeInTheDocument();
	});

	it.each(["source_stopped", "target_starting", "activating"] as const)("keeps Cloud sends locked during an account move in %s", (phase) => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "chat";
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: {
				id: "cloud-account-move", sessionId: session.id, sourceMode: "chat", targetMode: "chat",
				policy: "interrupt", historyPolicy: "strict", phase,
				sourceAccountId: "account-a", targetAccountId: "account-b",
				createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:01Z",
			},
		};
		render(<SessionView sessionId="sess-1" />);
		expect(screen.queryByTestId("cloud-interface-switch-loader-screen")).not.toBeInTheDocument();
		const chat = screen.getByTestId("cloud-chat-surface");
		expect(chat).toHaveAttribute("data-account-moving", "true");
		expect(chat).toHaveAttribute("data-transitioning", "true");
		expect(chat).toHaveAttribute("data-account-move-queues", "false");
	});

	it("shows the compact wait spinner while a Cloud drain request is pending", () => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "tui";
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		interfaceTransitionState.starting = true;
		interfaceTransitionState.startingPolicy = "drain";
		render(<SessionView sessionId="sess-1" />);
		expect(screen.queryByTestId("cloud-interface-switch-loader-screen")).not.toBeInTheDocument();
		expect(screen.getByTestId("terminal-center")).toHaveAttribute("data-agent-input-disabled", "false");
		expect(screen.getByRole("button", { name: "Switch to chat UI" }).querySelector(".session-spinner")).not.toBeNull();
	});

	it("shows the full-page Cloud switch loader while the request is starting", () => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "tui";
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		interfaceTransitionState.starting = true;
		render(<SessionView sessionId="sess-1" />);
		const loader = screen.getByTestId("cloud-interface-switch-loader-screen");
		expect(within(loader).getByRole("status", { name: "Switching to Chat UI" })).toBeInTheDocument();
		expect(loader.querySelector(".icon-loader-circle.animate-spin")).not.toBeNull();
	});

	it("keeps the Cloud switch loader over the stopped terminal until the session mode catches up", () => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "tui";
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: {
				id: "completed-cloud-switch", sessionId: session.id, sourceMode: "tui", targetMode: "chat",
				policy: "interrupt", historyPolicy: "strict", phase: "completed", createdAt: "2026-09-28T00:00:00Z", updatedAt: "2026-09-28T00:00:01Z",
			},
		};
		const view = render(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("cloud-interface-switch-loader-screen")).toBeInTheDocument();
		session.mode = "chat";
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.queryByTestId("cloud-interface-switch-loader-screen")).not.toBeInTheDocument();
	});

	it("hides interface switching when the Cloud offering is disabled", () => {
		cloudGateState.cloudEnabled = false;
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1" };
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId="sess-1" />);

		expect(screen.queryByRole("button", { name: "Switch to chat UI" })).not.toBeInTheDocument();
	});

	it.each([
		["worker", "sess-1"],
		["orchestrator", "sess-orch"],
	] as const)("switches an idle Chat %s directly to Terminal UI with drain", async (_label, sessionId) => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession(sessionId);
		session.mode = "chat";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId={sessionId} />);
		fireEvent.click(screen.getByRole("button", { name: "report chat work" }));

		await chooseSessionAction("Switch to terminal UI");

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await waitFor(() =>
			expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
				targetMode: "tui",
				policy: "drain",
				historyPolicy: "strict",
			}),
		);
	});

	it("keeps the policy dialog closed when an idle direct switch fails", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		const session = workerSession("sess-1");
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		interfaceTransitionMock.start.mockRejectedValueOnce(new Error("switch failed"));

		render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to chat UI");

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("shows and dismisses a refused idle switch outside the policy dialog", () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		interfaceTransitionState.startError = "The agent has not exposed a native conversation (NATIVE_SESSION_MISSING)";
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "idle";
		render(<SessionView sessionId="sess-1" />);
		expect(screen.getByRole("alert")).toHaveTextContent("NATIVE_SESSION_MISSING");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss interface switch error" }));
		expect(interfaceTransitionMock.resetStartError).toHaveBeenCalled();
	});

	it("prioritizes a new refusal over an older transition notice until dismissed", () => {
		workerSession("sess-1");
		interfaceTransitionState.status = { supported: true, targetMode: "chat", transition: {
			id: "old-transition", sessionId: "sess-1", sourceMode: "tui", targetMode: "chat", policy: "drain", historyPolicy: "strict", phase: "failed",
			errorDetail: "Previous switch failed", createdAt: "2026-09-05T00:00:00Z", updatedAt: "2026-09-05T00:00:00Z",
		} };
		interfaceTransitionState.startError = "Current request refused";
		const view = render(<SessionView sessionId="sess-1" />);
		expect(screen.getByRole("alert")).toHaveTextContent("Current request refused");
		expect(screen.queryByText("Previous switch failed")).not.toBeInTheDocument();
		interfaceTransitionState.startError = undefined;
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.getByText("Previous switch failed")).toBeInTheDocument();
	});

	it("hides an old Cloud drain failure and retries with interrupt directly", async () => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "docker" };
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: {
				id: "docker-drain-failed",
				sessionId: "sess-1",
				sourceMode: "tui",
				targetMode: "chat",
				policy: "drain",
				historyPolicy: "strict",
				phase: "failed",
				errorCode: "SOURCE_DRAIN_FAILED",
				errorDetail: "source controller activity cannot be verified; use stop now to interrupt it",
				createdAt: "2026-09-25T08:37:00Z",
				updatedAt: "2026-09-25T08:37:04Z",
			},
		};

		render(<SessionView sessionId="sess-1" />);
		expect(screen.queryByText("Interface switch failed")).not.toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
		await chooseSessionAction("Switch to chat UI");
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "chat",
			policy: "interrupt",
			historyPolicy: "strict",
		});
	});

	it("explains a Cloud drain this view watched end without proof the agent finished", async () => {
		const session = workerSession("sess-1");
		session.cloud = { orgId: "org-1", sandboxProvider: "freestyle" };
		session.mode = "tui";
		session.status = "working";
		session.activity = { state: "active", lastActivityAt: "2026-10-18T18:24:00Z" };
		const transition = {
			id: "drain-unverified",
			sessionId: "sess-1",
			sourceMode: "tui" as const,
			targetMode: "chat" as const,
			policy: "drain" as const,
			historyPolicy: "strict" as const,
			phase: "draining" as const,
			createdAt: "2026-10-18T18:24:54Z",
			updatedAt: "2026-10-18T18:24:54Z",
		};
		interfaceTransitionState.status = { supported: true, targetMode: "chat", transition };
		const view = render(<SessionView sessionId="sess-1" />);
		expect(screen.queryByText("Switch to Chat cancelled")).not.toBeInTheDocument();

		interfaceTransitionState.status = { supported: true, targetMode: "chat", transition: {
			...transition,
			phase: "failed",
			errorCode: "SOURCE_DRAIN_FAILED",
			errorDetail: "source controller activity cannot be verified; the agent reported no running turn for 30s",
			updatedAt: "2026-10-18T18:25:30Z",
		} };
		view.rerender(<SessionView sessionId="sess-1" />);
		const notice = screen.getByRole("alert");
		expect(notice).toHaveTextContent("Switch to Chat cancelled");
		expect(notice).toHaveTextContent(
			"Couldn't confirm the agent finished, so the switch was cancelled. Switch again to stop the current turn and switch now.",
		);
		interfaceTransitionMock.acknowledgeNotice.mockResolvedValue(undefined);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss interface switch error" }));
		expect(interfaceTransitionMock.acknowledgeNotice).toHaveBeenCalledWith("drain-unverified");
	});

	it("keeps the policy dialog open when an explicit busy Chat choice fails", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "working";
		session.activity = { state: "active", lastActivityAt: "2026-08-06T00:00:00Z" };
		interfaceTransitionMock.start.mockRejectedValueOnce(new Error("switch failed"));

		render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to terminal UI");
		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		});

		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({ targetMode: "tui", policy: "interrupt", historyPolicy: "strict" });
	});

	it.each([
		["working status", "sess-1", "tui", "chat", "Switch to chat UI", "working", "idle"],
		["needs-input status", "sess-orch", "tui", "chat", "Switch to chat UI", "needs_input", "idle"],
		["blocked activity", "sess-1", "tui", "chat", "Switch to chat UI", "idle", "blocked"],
	] as const)("opens the switch policy dialog for %s", async (_label, sessionId, mode, targetMode, buttonName, status, activityState) => {
		interfaceTransitionState.status = { supported: true, targetMode };
		const session = workerSession(sessionId);
		session.mode = mode;
		session.status = status;
		session.activity = { state: activityState, lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId={sessionId} />);

		await chooseSessionAction(buttonName);

		expect(screen.getByRole("dialog")).toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
	});

	it("requires an explicit policy while current Chat work is not yet known", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId="sess-1" />);
		await chooseSessionAction("Switch to terminal UI");

		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
	});

	it.each([
		["working status", "sess-1", "working", "idle"],
		["needs-input status", "sess-orch", "needs_input", "idle"],
		["active activity", "sess-1", "idle", "active"],
		["waiting-input activity", "sess-orch", "idle", "waiting_input"],
		["blocked activity", "sess-1", "idle", "blocked"],
	] as const)("asks for policy before a busy Chat session switches for %s", async (_label, sessionId, status, activityState) => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession(sessionId);
		session.mode = "chat";
		session.status = status;
		session.activity = { state: activityState, lastActivityAt: "2026-08-06T00:00:00Z" };

			render(<SessionView sessionId={sessionId} />);

			await chooseSessionAction("Switch to terminal UI");

			expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();
			expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
		},
	);

	it("blocks route unload while a Chat draft is unsafe and uses explicit discard copy", async () => {
		let finishStaging!: (attachments: FileAttachment[]) => void;
		const staging = renderHook(() =>
			useFileAttachments({
				initialKey: chatDraftScopeKey({
					sessionId: "sess-1",
					incarnation: "2026-08-26T08:00:00.000Z",
				}),
				prepareAttachments: () =>
					new Promise<FileAttachment[]>((resolve) => {
						finishStaging = resolve;
					}),
			}),
		);
		let pending!: Promise<unknown>;
		act(() => {
			pending = staging.result.current.addFiles([
				new File([new Uint8Array(8).fill(1)], "route-late.txt", { type: "text/plain" }),
			]);
		});
		await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
		setChatDraftBoundary("sess-1", "composer", "persistence-failed");
		render(<SessionView sessionId="sess-1" />);

		expect(routeBlockerState.options).toMatchObject({
			disabled: false,
			enableBeforeUnload: true,
		});
		let blocked!: Promise<boolean>;
		act(() => {
			blocked = Promise.resolve(routeBlockerState.options!.shouldBlockFn());
		});
		const cancelled = await unsafeChatLeaveDialog();
		expect(cancelled).toHaveTextContent("discard the unsaved changes");
		fireEvent.click(within(cancelled).getByRole("button", { name: "Cancel" }));
		expect(await blocked).toBe(true);

		let allowed!: Promise<boolean>;
		act(() => {
			allowed = Promise.resolve(routeBlockerState.options!.shouldBlockFn());
		});
		await confirmUnsafeChatLeave();
		expect(await allowed).toBe(false);
		await waitFor(() => expect(staging.result.current.preparing).toBe(false));
		await act(async () => {
			finishStaging([
				{
					id: "route-discarded-late",
					mimeType: "text/plain",
					bytes: 8,
					name: "route-late.txt",
					stagedPath: ".ao/attachments/route-late.txt",
				},
			]);
			await pending;
		});
		expect(staging.result.current.attachments).toEqual([]);
		act(() => setChatDraftBoundary("sess-1", "composer", undefined));
		expect(routeBlockerState.options).toMatchObject({
			disabled: true,
			enableBeforeUnload: false,
		});
	});

	it("publishes the full stable native risk set and clears it only on unmount", async () => {
		const publishRisk = vi.spyOn(window.ao!.app, "setChatDraftRisk");
		const view = render(<SessionView sessionId="sess-1" />);
		await waitFor(() => expect(publishRisk).toHaveBeenLastCalledWith([], expect.objectContaining({ stay: "Stay" })));

		act(() => setChatDraftBoundary("sess-1", "composer", "persistence-failed"));
		await waitFor(() =>
			expect(publishRisk).toHaveBeenLastCalledWith(["persistence-failed"], expect.objectContaining({ detail: expect.stringContaining("could not be saved locally") })),
		);
		publishRisk.mockClear();

		act(() =>
			setChatDraftBoundary("sess-1", "composer", [
				"persistence-failed",
				"pending-attachments",
			]),
		);
		await waitFor(() =>
			expect(publishRisk).toHaveBeenCalledWith([
				"persistence-failed",
				"pending-attachments",
			], expect.objectContaining({ detail: expect.stringContaining("Attachments are still being saved") })),
		);
		expect(publishRisk).not.toHaveBeenCalledWith([]);

		view.unmount();
		expect(publishRisk).toHaveBeenLastCalledWith([]);
		publishRisk.mockRestore();
	});

	it("uses an app-rendered confirmation before leaving unsafe Chat for Terminal", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		setChatDraftBoundary("sess-1", "composer", "pending-attachments");
		const nativeConfirm = vi.spyOn(window, "confirm");
		render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
		const cancelled = await screen.findByRole("dialog", { name: "Discard unsafe Chat draft state?" });
		expect(cancelled).toHaveTextContent("Attachments are still being saved");
		fireEvent.click(within(cancelled).getByRole("button", { name: "Cancel" }));
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		const confirmed = await screen.findByRole("dialog", { name: "Discard unsafe Chat draft state?" });
		fireEvent.click(within(confirmed).getByRole("button", { name: "Leave chat" }));
		await waitFor(() =>
			expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
				targetMode: "tui",
				policy: "interrupt",
				historyPolicy: "strict",
			}),
		);
		expect(nativeConfirm).not.toHaveBeenCalled();
		setChatDraftBoundary("sess-1", "composer", undefined);
		nativeConfirm.mockRestore();
	});

	it("cancels pending attachments only after the exact interface transition completes", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const transition = testInterfaceTransition("discard-after-complete", "requested");
		interfaceTransitionMock.start.mockResolvedValueOnce({ transition });
		const session = workerSession("sess-1");
		session.mode = "chat";
		let finishStaging!: (attachments: FileAttachment[]) => void;
		const staging = renderHook(() =>
			useFileAttachments({
				initialKey: chatDraftScopeKey({
					sessionId: session.id,
					incarnation: "2026-08-26T09:00:00.000Z",
				}),
				prepareAttachments: () =>
					new Promise<FileAttachment[]>((resolve) => {
						finishStaging = resolve;
					}),
			}),
		);
		let pending!: Promise<unknown>;
		act(() => {
			pending = staging.result.current.addFiles([
				new File([new Uint8Array(8).fill(1)], "discard-late.txt", {
					type: "text/plain",
				}),
			]);
		});
		await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
		act(() => setChatDraftBoundary(session.id, "composer", "pending-attachments"));
		const view = render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await confirmUnsafeChatLeave();
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "tui",
			policy: "interrupt",
			historyPolicy: "strict",
		});
		await waitFor(() => expect(interfaceTransitionMock.start).toHaveBeenCalledTimes(1));
		expect(staging.result.current.preparing).toBe(true);
		await act(async () => undefined);

		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: testInterfaceTransition("older-completed-transition", "completed"),
		};
		view.rerender(<SessionView sessionId={session.id} />);
		expect(staging.result.current.preparing).toBe(true);

		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: { ...transition, phase: "completed" },
		};
		view.rerender(<SessionView sessionId={session.id} />);
		await waitFor(() => expect(staging.result.current.preparing).toBe(false));

		await act(async () => {
			finishStaging([
				{
					id: "discarded-late",
					mimeType: "text/plain",
					bytes: 8,
					name: "discard-late.txt",
					stagedPath: ".ao/attachments/discard-late.txt",
				},
			]);
			await pending;
		});
		expect(staging.result.current.attachments).toEqual([]);
		act(() => setChatDraftBoundary(session.id, "composer", undefined));
	});

	it("preserves attachment work started after the switch confirmation", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const transition = testInterfaceTransition("preserve-after-confirmation", "requested");
		let admitSwitch!: (response: { transition: typeof transition }) => void;
		interfaceTransitionMock.start.mockReturnValueOnce(
			new Promise((resolve) => {
				admitSwitch = resolve;
			}),
		);
		const session = workerSession("sess-1");
		session.mode = "chat";
		act(() => setChatDraftBoundary(session.id, "composer", "persistence-failed"));
		const view = render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await confirmUnsafeChatLeave();
		await waitFor(() => expect(interfaceTransitionMock.start).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(screen.getByTestId("terminal-center")).toBeInTheDocument());
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();

		let finishStaging!: (attachments: FileAttachment[]) => void;
		const staging = renderHook(() =>
			useFileAttachments({
				initialKey: chatDraftScopeKey({
					sessionId: session.id,
					incarnation: "2026-08-26T09:30:00.000Z",
				}),
				prepareAttachments: () =>
					new Promise<FileAttachment[]>((resolve) => {
						finishStaging = resolve;
					}),
			}),
		);
		let pending!: Promise<unknown>;
		act(() => {
			pending = staging.result.current.addFiles([
				new File([new Uint8Array(8).fill(1)], "after-confirmation.txt", {
					type: "text/plain",
				}),
			]);
		});
		await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
		await act(async () => admitSwitch({ transition }));

		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: { ...transition, phase: "completed" },
		};
		view.rerender(<SessionView sessionId={session.id} />);
		expect(staging.result.current.preparing).toBe(true);

		await act(async () => {
			finishStaging([
				{
					id: "after-confirmation",
					mimeType: "text/plain",
					bytes: 8,
					name: "after-confirmation.txt",
					stagedPath: ".ao/attachments/after-confirmation.txt",
				},
			]);
			await pending;
		});
		expect(staging.result.current.attachments.map((attachment) => attachment.name)).toEqual([
			"after-confirmation.txt",
		]);
		act(() => setChatDraftBoundary(session.id, "composer", undefined));
	});

	it("unlocks Chat when a pending Chat-to-Terminal request is rejected", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		let rejectSwitch!: (error: Error) => void;
		interfaceTransitionMock.start.mockReturnValueOnce(
			new Promise((_resolve, reject) => {
				rejectSwitch = reject;
			}),
		);
		render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await waitFor(() => expect(screen.getByTestId("terminal-center")).toBeInTheDocument());
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		await act(async () => rejectSwitch(new Error("switch rejected")));
		expect(interfaceTransitionMock.refreshStatus).toHaveBeenCalledTimes(1);
		await waitFor(() =>
			expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "false"),
		);
	});

	it("keeps Chat locked when a rejected start reconciles to a durable transition", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const transition = testInterfaceTransition("admitted-before-response-loss", "requested");
		interfaceTransitionMock.start.mockRejectedValueOnce(new TypeError("connection closed"));
		interfaceTransitionMock.refreshStatus.mockResolvedValueOnce({
			supported: true,
			targetMode: "tui",
			transition,
		});
		const session = workerSession("sess-1");
		session.mode = "chat";
		const view = render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await waitFor(() => expect(interfaceTransitionMock.refreshStatus).toHaveBeenCalledTimes(1));
		expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "true");

		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: { ...transition, phase: "failed" },
		};
		view.rerender(<SessionView sessionId={session.id} />);
		await waitFor(() =>
			expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "false"),
		);
	});

	it("does not let a stale reconciliation response clear a transition already observed by CDC", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const transition = testInterfaceTransition("cdc-wins-reconciliation-race", "requested");
		interfaceTransitionMock.start.mockRejectedValueOnce(new TypeError("connection closed"));
		let finishRefresh!: (status: { supported: boolean; targetMode: "tui" }) => void;
		interfaceTransitionMock.refreshStatus.mockReturnValueOnce(
			new Promise((resolve) => {
				finishRefresh = resolve;
			}),
		);
		const session = workerSession("sess-1");
		session.mode = "chat";
		const view = render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await waitFor(() => expect(interfaceTransitionMock.refreshStatus).toHaveBeenCalledTimes(1));
		interfaceTransitionState.status = { supported: true, targetMode: "tui", transition };
		await act(async () => {
			view.rerender(<SessionView sessionId={session.id} />);
			await Promise.resolve();
		});

		await act(async () => finishRefresh({ supported: true, targetMode: "tui" }));
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		expect(screen.getByTestId("terminal-center")).toBeInTheDocument();

		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: { ...transition, phase: "failed" },
		};
		view.rerender(<SessionView sessionId={session.id} />);
		await waitFor(() =>
			expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "false"),
		);
	});

	it("retains confirmed attachment capture until CDC resolves an unreadable start outcome", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const transition = testInterfaceTransition("admitted-before-status-outage", "requested");
		interfaceTransitionMock.start.mockRejectedValueOnce(new TypeError("connection closed"));
		interfaceTransitionMock.refreshStatus.mockRejectedValueOnce(new TypeError("daemon unavailable"));
		const session = workerSession("sess-1");
		session.mode = "chat";
		let finishStaging!: (attachments: FileAttachment[]) => void;
		const staging = renderHook(() =>
			useFileAttachments({
				initialKey: chatDraftScopeKey({
					sessionId: session.id,
					incarnation: "2026-08-26T10:30:00.000Z",
				}),
				prepareAttachments: () =>
					new Promise<FileAttachment[]>((resolve) => {
						finishStaging = resolve;
					}),
			}),
		);
		let pending!: Promise<unknown>;
		act(() => {
			pending = staging.result.current.addFiles([
				new File([new Uint8Array(8).fill(1)], "captured-through-outage.txt", {
					type: "text/plain",
				}),
			]);
		});
		await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
		act(() => setChatDraftBoundary(session.id, "composer", "pending-attachments"));
		const view = render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await confirmUnsafeChatLeave();
		await waitFor(() => expect(interfaceTransitionMock.refreshStatus).toHaveBeenCalledTimes(1));
		expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "true");
		expect(staging.result.current.preparing).toBe(true);

		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition,
		};
		view.rerender(<SessionView sessionId={session.id} />);
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		expect(screen.getByTestId("terminal-center")).toBeInTheDocument();

		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: { ...transition, phase: "completed" },
		};
		view.rerender(<SessionView sessionId={session.id} />);
		await waitFor(() => expect(staging.result.current.preparing).toBe(false));

		await act(async () => {
			finishStaging([
				{
					id: "discarded-after-outage",
					mimeType: "text/plain",
					bytes: 8,
					name: "captured-through-outage.txt",
					stagedPath: ".ao/attachments/captured-through-outage.txt",
				},
			]);
			await pending;
		});
		expect(staging.result.current.attachments).toEqual([]);
		act(() => setChatDraftBoundary(session.id, "composer", undefined));
	});

	it("preserves pending attachments when starting the confirmed interface switch rejects", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		interfaceTransitionMock.start.mockRejectedValueOnce(new Error("switch failed"));
		const session = workerSession("sess-1");
		session.mode = "chat";
		let finishStaging!: (attachments: FileAttachment[]) => void;
		const staging = renderHook(() =>
			useFileAttachments({
				initialKey: chatDraftScopeKey({
					sessionId: session.id,
					incarnation: "2026-08-26T10:00:00.000Z",
				}),
				prepareAttachments: () =>
					new Promise<FileAttachment[]>((resolve) => {
						finishStaging = resolve;
					}),
			}),
		);
		let pending!: Promise<unknown>;
		act(() => {
			pending = staging.result.current.addFiles([
				new File([new Uint8Array(8).fill(1)], "preserved-after-rejection.txt", {
					type: "text/plain",
				}),
			]);
		});
		await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
		act(() => setChatDraftBoundary(session.id, "composer", "pending-attachments"));
		render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await confirmUnsafeChatLeave();
		await waitFor(() => expect(interfaceTransitionMock.start).toHaveBeenCalledTimes(1));
		expect(staging.result.current.preparing).toBe(true);

		await act(async () => {
			finishStaging([
				{
					id: "preserved-after-rejection",
					mimeType: "text/plain",
					bytes: 8,
					name: "preserved-after-rejection.txt",
					stagedPath: ".ao/attachments/preserved-after-rejection.txt",
				},
			]);
			await pending;
		});
		expect(staging.result.current.attachments).toHaveLength(1);
		act(() => setChatDraftBoundary(session.id, "composer", undefined));
	});

	it("preserves pending attachments when an admitted switch later fails", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const transition = testInterfaceTransition("preserve-after-late-failure", "requested");
		interfaceTransitionMock.start.mockResolvedValueOnce({ transition });
		const session = workerSession("sess-1");
		session.mode = "chat";
		let finishStaging!: (attachments: FileAttachment[]) => void;
		const staging = renderHook(() =>
			useFileAttachments({
				initialKey: chatDraftScopeKey({
					sessionId: session.id,
					incarnation: "2026-08-26T11:00:00.000Z",
				}),
				prepareAttachments: () =>
					new Promise<FileAttachment[]>((resolve) => {
						finishStaging = resolve;
					}),
			}),
		);
		let pending!: Promise<unknown>;
		act(() => {
			pending = staging.result.current.addFiles([
				new File([new Uint8Array(8).fill(1)], "preserved-after-failure.txt", {
					type: "text/plain",
				}),
			]);
		});
		await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
		act(() => setChatDraftBoundary(session.id, "composer", "pending-attachments"));
		const view = render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		await confirmUnsafeChatLeave();
		await waitFor(() => expect(interfaceTransitionMock.start).toHaveBeenCalledTimes(1));
		session.mode = "tui";
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: { ...transition, phase: "failed" },
		};
		view.rerender(<SessionView sessionId={session.id} />);
		expect(staging.result.current.preparing).toBe(true);

		await act(async () => {
			finishStaging([
				{
					id: "preserved-after-failure",
					mimeType: "text/plain",
					bytes: 8,
					name: "preserved-after-failure.txt",
					stagedPath: ".ao/attachments/preserved-after-failure.txt",
				},
			]);
			await pending;
		});
		expect(staging.result.current.attachments).toHaveLength(1);
		act(() => setChatDraftBoundary(session.id, "composer", undefined));
	});

	it("cancels hidden attachment work after a confirmed mixed-risk leave without resurrection", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const transition = testInterfaceTransition("mixed-risk-complete", "requested");
		interfaceTransitionMock.start.mockResolvedValueOnce({ transition });
		const session = workerSession("sess-1");
		session.mode = "chat";
		const draftKey = chatDraftScopeKey({
			sessionId: session.id,
			incarnation: "2026-08-27T09:00:00.000Z",
		});
		let finishStaging!: (attachments: FileAttachment[]) => void;
		const staging = renderHook(() =>
			useFileAttachments({
				initialKey: draftKey,
				prepareAttachments: () =>
					new Promise<FileAttachment[]>((resolve) => {
						finishStaging = resolve;
					}),
			}),
		);
		let pending!: Promise<unknown>;
		act(() => {
			pending = staging.result.current.addFiles([
				new File([new Uint8Array(8).fill(1)], "mixed-late.txt", {
					type: "text/plain",
				}),
			]);
		});
		await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
		act(() => {
			// Inline edit registers first, so the legacy single-kind snapshot hides
			// the composer's pending attachment work behind a failed draft save.
			setChatDraftBoundary(session.id, "inline-edit", "persistence-failed");
			setChatDraftBoundary(session.id, "composer", "pending-attachments");
		});
		const view = render(<SessionView sessionId={session.id} />);

		await chooseSessionAction("Switch to terminal UI");
		await userEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		const dialog = await unsafeChatLeaveDialog();
		const warning = dialog.textContent ?? "";
		expect(warning).toContain("could not be saved locally");
		expect(warning).toContain("Attachments are still being saved");
		fireEvent.click(within(dialog).getByRole("button", { name: "Leave chat" }));
		await waitFor(() => expect(interfaceTransitionMock.start).toHaveBeenCalledTimes(1));
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "tui",
			policy: "interrupt",
			historyPolicy: "strict",
		});
		expect(staging.result.current.preparing).toBe(true);
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: { ...transition, phase: "completed" },
		};
		view.rerender(<SessionView sessionId={session.id} />);
		await waitFor(() => expect(staging.result.current.preparing).toBe(false));

		view.unmount();
		staging.unmount();
		await act(async () => {
			finishStaging([
				{
					id: "mixed-discarded-late",
					mimeType: "text/plain",
					bytes: 8,
					name: "mixed-late.txt",
					stagedPath: ".ao/attachments/mixed-late.txt",
				},
			]);
			await pending;
		});
		const replacement = renderHook(() => useFileAttachments({ initialKey: draftKey }));
		expect(replacement.result.current.attachments).toEqual([]);
		expect(replacement.result.current.preparing).toBe(false);

		replacement.unmount();
		act(() => {
			setChatDraftBoundary(session.id, "inline-edit", undefined);
			setChatDraftBoundary(session.id, "composer", undefined);
		});
	});

	it.each([
		["a busy controller", { controllerBusy: true, hasRunningTurn: false, queuedTurnCount: 0 }],
		["a running turn", { controllerBusy: false, hasRunningTurn: true, queuedTurnCount: 0 }],
		["accepted queued work", { controllerBusy: false, hasRunningTurn: false, queuedTurnCount: 1 }],
	] as const)("asks for policy when Chat reports %s but the session projection is idle", async (_label, work) => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		Object.assign(chatSurfaceWorkState, work);

		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "report chat work" }));
		await chooseSessionAction("Switch to terminal UI");

		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
	});

	it("does not apply one Chat session's reported work to another selected session", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		for (const sessionId of ["sess-1", "sess-2"]) {
			const session = workerSession(sessionId);
			session.mode = "chat";
			session.status = "idle";
			session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		}
		chatSurfaceWorkState.queuedTurnCount = 1;

		const view = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "report chat work" }));
		view.rerender(<SessionView sessionId="sess-2" />);
		chatSurfaceWorkState.queuedTurnCount = 0;
		fireEvent.click(screen.getByRole("button", { name: "report chat work" }));
		await chooseSessionAction("Switch to terminal UI");

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({ targetMode: "tui", policy: "drain", historyPolicy: "strict" });
	});

	it.each([
		["Finish work, then switch", "drain"],
		["Stop now and switch", "interrupt"],
	] as const)("maps explicit busy Chat consent through the %s action", async (buttonName, policy) => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "working";
		session.activity = { state: "active", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to terminal UI");
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${buttonName}`) }));

		expect(interfaceTransitionMock.start).toHaveBeenCalledOnce();
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({ targetMode: "tui", policy, historyPolicy: "strict" });
	});

	it("disables Chat input while an accepted Chat-to-Terminal drain starts, runs, or settles", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "working";
		session.activity = { state: "active", lastActivityAt: "2026-08-06T00:00:00Z" };

		const view = render(<SessionView sessionId="sess-1" />);
		const chatSurface = () => screen.getByTestId("chat-surface");
		expect(chatSurface()).toHaveAttribute("data-new-work-disabled", "false");

		await chooseSessionAction("Switch to terminal UI");
		fireEvent.click(screen.getByRole("button", { name: /^Finish work, then switch/ }));
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({ targetMode: "tui", policy: "drain", historyPolicy: "strict" });

		interfaceTransitionState.starting = true;
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(chatSurface()).toHaveAttribute("data-new-work-disabled", "true");

		interfaceTransitionState.starting = false;
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "tui",
			transition: {
				id: "switch-chat-to-tui",
				sessionId: "sess-1",
				sourceMode: "chat",
				targetMode: "tui",
				policy: "drain",
				historyPolicy: "strict",
				phase: "draining",
				createdAt: "2026-08-06T00:00:00Z",
				updatedAt: "2026-08-06T00:00:01Z",
			},
		};
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(chatSurface()).toHaveAttribute("data-new-work-disabled", "true");

		interfaceTransitionState.status.transition!.phase = "completed";
		interfaceTransitionState.settling = true;
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		expect(screen.getByTestId("terminal-center")).toBeInTheDocument();

		interfaceTransitionState.settling = false;
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(chatSurface()).toHaveAttribute("data-new-work-disabled", "false");
	});

	it("shows the chat surface on the click itself for an idle terminal session, before the daemon answers", async () => {
		const session = workerSession("sess-1");
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		interfaceTransitionMock.start.mockReturnValueOnce(new Promise(() => {}));
		render(<SessionView sessionId="sess-1" />);
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();

		await chooseSessionAction("Switch to chat UI");

		expect(interfaceTransitionMock.start).toHaveBeenCalledWith(expect.objectContaining({ targetMode: "chat", policy: "drain" }));
		expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "true");
		expect(screen.queryByTestId("terminal-center")).not.toBeInTheDocument();
	});

	it("shows the chat surface the moment a terminal-to-chat switch is requested", () => {
		const session = workerSession("sess-1");
		session.mode = "tui";
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		interfaceTransitionState.starting = true;
		interfaceTransitionState.startingPolicy = "interrupt";
		interfaceTransitionState.startingTarget = "chat";
		render(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("chat-surface")).toHaveAttribute("data-transitioning", "true");
		expect(screen.queryByTestId("terminal-center")).not.toBeInTheDocument();
	});

	it("shows the terminal the moment a chat-to-terminal switch is requested", () => {
		const session = workerSession("sess-1");
		session.mode = "chat";
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		interfaceTransitionState.starting = true;
		interfaceTransitionState.startingPolicy = "interrupt";
		interfaceTransitionState.startingTarget = "tui";
		render(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("terminal-center")).toBeInTheDocument();
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
	});

	it("keeps the current surface while a switch waits for the running turn to finish", () => {
		const session = workerSession("sess-1");
		session.mode = "chat";
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		interfaceTransitionState.starting = true;
		interfaceTransitionState.startingPolicy = "drain";
		interfaceTransitionState.startingTarget = "tui";
		render(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
		expect(screen.queryByTestId("terminal-center")).not.toBeInTheDocument();
	});

	it("discards one session's switch consent dialog when navigating to another session", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		for (const sessionId of ["sess-1", "sess-2"]) {
			const session = workerSession(sessionId);
			session.mode = "chat";
			session.status = "working";
			session.activity = { state: "active", lastActivityAt: "2026-08-06T00:00:00Z" };
		}
		const view = render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to terminal UI");
		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();

		view.rerender(<SessionView sessionId="sess-2" />);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();

		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("does not let a completed switch close another session's newer consent dialog", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		for (const sessionId of ["sess-1", "sess-2"]) {
			const session = workerSession(sessionId);
			session.mode = "chat";
			session.status = "working";
			session.activity = { state: "active", lastActivityAt: "2026-08-06T00:00:00Z" };
		}
		let finishFirstSwitch!: () => void;
		interfaceTransitionMock.start.mockImplementationOnce(
			() => new Promise<void>((resolve) => {
				finishFirstSwitch = resolve;
			}),
		);
		const view = render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to terminal UI");
		fireEvent.click(screen.getByRole("button", { name: /^Stop now and switch/ }));
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "tui",
			policy: "interrupt",
			historyPolicy: "strict",
		});

		view.rerender(<SessionView sessionId="sess-2" />);
		await chooseSessionAction("Switch to terminal UI");
		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();

		await act(async () => finishFirstSwitch());

		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();
	});

	it("discards switch consent when the requested target changes", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		const session = workerSession("sess-1");
		session.mode = "chat";
		session.status = "working";
		session.activity = { state: "active", lastActivityAt: "2026-08-06T00:00:00Z" };
		const view = render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to terminal UI");
		expect(screen.getByRole("dialog", { name: "Switch to Terminal UI?" })).toBeInTheDocument();

		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();

		interfaceTransitionState.status = { supported: true, targetMode: "tui" };
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("checks only the selected session when deciding whether to show the policy dialog", async () => {
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		const selected = workerSession("sess-1");
		selected.status = "idle";
		selected.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };
		const other = workerSession("sess-2");
		other.status = "working";
		other.activity = { state: "active", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId="sess-1" />);

		await chooseSessionAction("Switch to chat UI");

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({ targetMode: "chat", policy: "drain", historyPolicy: "strict" });
	});

	it("does not resurrect an acknowledged recovery notice after the session view remounts", async () => {
		const transition = {
			id: "transition-recovered",
			sessionId: "sess-1",
			sourceMode: "chat" as const,
			targetMode: "tui" as const,
			policy: "drain" as const,
			historyPolicy: "strict" as const,
			phase: "recovery_required" as const,
			errorCode: "DAEMON_RESTARTED",
			errorDetail: "Orchestrator recovered the session in its last committed mode.",
			createdAt: "2026-08-12T10:00:00Z",
			updatedAt: "2026-08-12T10:01:00Z",
			completedAt: "2026-08-12T10:01:00Z",
		};
		interfaceTransitionState.status = { supported: true, targetMode: "chat", transition };
		interfaceTransitionMock.acknowledgeNotice.mockImplementation(async () => {
			Object.assign(transition, { noticeAcknowledgedAt: "2026-08-13T08:00:00Z" });
		});

		const view = render(<SessionView sessionId="sess-1" />);
		expect(screen.getByText(transition.errorDetail)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss interface switch message" }));
		await waitFor(() =>
			expect(interfaceTransitionMock.acknowledgeNotice).toHaveBeenCalledWith("transition-recovered"),
		);

		view.unmount();
		render(<SessionView sessionId="sess-1" />);
		expect(screen.queryByText(transition.errorDetail)).not.toBeInTheDocument();
	});

	it.each([
		["Retry switch to Chat UI", "TARGET_HISTORY_UNSETTLED", "strict"],
		["Use provider history and switch", "TARGET_HISTORY_UNTRUSTED_TEXT_MISMATCH", "provider_history"],
	] as const)("requires fresh busy-work consent for %s", (action, errorCode, historyPolicy) => {
		const transition = {
			id: "transition-history-unsettled",
			sessionId: "sess-1",
			sourceMode: "tui" as const,
			targetMode: "chat" as const,
			policy: "interrupt" as const,
			historyPolicy: "strict" as const,
			phase: "failed" as const,
			errorCode,
			errorDetail: "Interface switch failed (AO-2L): target history is not settled.",
			createdAt: "2026-08-25T09:00:00Z",
			updatedAt: "2026-08-25T09:00:01Z",
			completedAt: "2026-08-25T09:00:01Z",
		};
		interfaceTransitionState.status = { supported: true, targetMode: "chat", transition };

		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: action }));
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
		const dialog = screen.getByRole("dialog", { name: "Switch to Chat UI?" });
		fireEvent.click(within(dialog).getByRole("button", { name: /^Finish work, then switch/ }));

		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "chat",
			policy: "drain",
			historyPolicy,
		});
	});

	it("does not carry provider-history consent to another session after navigation", async () => {
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: {
				id: "legacy-session-one",
				sessionId: "sess-1",
				sourceMode: "tui",
				targetMode: "chat",
				policy: "interrupt",
				historyPolicy: "strict",
				phase: "failed",
				errorCode: "TARGET_HISTORY_UNTRUSTED_TEXT_MISMATCH",
				createdAt: "2026-09-12T00:00:00Z",
				updatedAt: "2026-09-12T00:00:00Z",
			},
		};
		const view = render(<SessionView sessionId="sess-1" />);
		await userEvent.click(screen.getByRole("button", { name: "Use provider history and switch" }));
		expect(screen.getByRole("dialog", { name: "Switch to Chat UI?" })).toBeInTheDocument();
		expect(interfaceTransitionMock.start).not.toHaveBeenCalled();

		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		view.rerender(<SessionView sessionId="sess-2" />);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await chooseSessionAction("Switch to chat UI");
		await userEvent.click(screen.getByRole("button", { name: /^Finish work, then switch/ }));
		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "chat",
			policy: "drain",
			historyPolicy: "strict",
		});
	});

	it("uses explicit provider-history recovery with the safe drain default", () => {
		const session = workerSession("sess-1");
		session.status = "idle";
		delete session.activity;
		const transition = {
			id: "transition-legacy-history",
			sessionId: "sess-1",
			sourceMode: "tui" as const,
			targetMode: "chat" as const,
			policy: "interrupt" as const,
			historyPolicy: "strict" as const,
			phase: "failed" as const,
			errorCode: "TARGET_HISTORY_UNTRUSTED_TEXT_MISMATCH",
			errorDetail: "Interface switch failed (AO-2L): legacy text mismatch.",
			createdAt: "2026-08-25T09:00:00Z",
			updatedAt: "2026-08-25T09:00:01Z",
			completedAt: "2026-08-25T09:00:01Z",
		};
		interfaceTransitionState.status = { supported: true, targetMode: "chat", transition };

		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "Use provider history and switch" }));

		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "chat",
			policy: "drain",
			historyPolicy: "provider_history",
		});
	});

	it("retries persisted provider-history consent after daemon recovery", () => {
		const session = workerSession("sess-1");
		session.status = "idle";
		delete session.activity;
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: {
				id: "transition-provider-restart",
				sessionId: "sess-1",
				sourceMode: "tui",
				targetMode: "chat",
				policy: "drain",
				historyPolicy: "provider_history",
				phase: "recovery_required",
				errorCode: "DAEMON_RESTARTED",
				errorDetail: "Orchestrator restored Terminal after the daemon restarted.",
				createdAt: "2026-08-25T09:00:00Z",
				updatedAt: "2026-08-25T09:00:01Z",
				completedAt: "2026-08-25T09:00:01Z",
			},
		};

		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "Use provider history and switch" }));

		expect(interfaceTransitionMock.start).toHaveBeenCalledWith({
			targetMode: "chat",
			policy: "drain",
			historyPolicy: "provider_history",
		});
	});

	it("announces a rejected recovery attempt in the persistent AO-2L notice", () => {
		interfaceTransitionState.startError = "Provider history recovery is no longer available.";
		interfaceTransitionState.status = {
			supported: true,
			targetMode: "chat",
			transition: {
				id: "transition-legacy-history",
				sessionId: "sess-1",
				sourceMode: "tui",
				targetMode: "chat",
				policy: "drain",
				historyPolicy: "strict",
				phase: "failed",
				errorCode: "TARGET_HISTORY_UNTRUSTED_TEXT_MISMATCH",
				errorDetail: "Interface switch failed (AO-2L).",
				createdAt: "2026-08-25T09:00:00Z",
				updatedAt: "2026-08-25T09:00:01Z",
			},
		};

		render(<SessionView sessionId="sess-1" />);
		const [announcement] = screen.getAllByRole("alert");
		expect(screen.getAllByRole("alert")).toHaveLength(1);
		expect(announcement).toHaveTextContent("Interface switch failed (AO-2L).");
		expect(announcement).toHaveTextContent(
			"Recovery attempt failed: Provider history recovery is no longer available.",
		);
	});

	it.each([undefined, "A newer start request was refused."])(
		"shows unconfirmed target shutdown through SessionView while keeping Terminal input fenced (%s)",
		(startError) => {
			workerSession("sess-1").mode = "tui";
			interfaceTransitionState.startError = startError;
			const errorDetail =
				"Orchestrator could not confirm the target controller stopped. Restart Orchestrator to retry shutdown before restoring the original interface. target still running";
			interfaceTransitionState.status = {
				supported: true,
				targetMode: "chat",
				transition: {
					id: "transition-target-stop-unconfirmed",
					sessionId: "sess-1",
					sourceMode: "tui",
					targetMode: "chat",
					policy: "drain",
					historyPolicy: "strict",
					phase: "target_starting",
					errorCode: "TARGET_STOP_UNCONFIRMED",
					errorDetail,
					createdAt: "2026-08-23T17:00:00Z",
					updatedAt: "2026-08-23T17:01:00Z",
				},
			};

			render(<SessionView sessionId="sess-1" />);

			const alert = screen.getByRole("status", { name: /^Interface switch needs attention/ });
			expect(alert).toHaveAttribute("aria-label", expect.stringContaining("Interface switch needs attention"));
			expect(alert).toHaveAttribute("aria-label", expect.stringContaining(errorDetail));
			expect(alert).toHaveAttribute("aria-live", "polite");
			expect(within(alert).queryByRole("button")).not.toBeInTheDocument();
			expect(screen.getByTestId("terminal-center")).toHaveAttribute("data-agent-input-disabled", "true");
			expect(screen.getByRole("status", { name: /^Interface switch needs attention/ }).querySelector(".animate-spin")).toBeNull();
			expect(screen.queryByRole("button", { name: "Cancel switch to Chat UI" })).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Retry switch to Chat UI" })).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Stay in Terminal" })).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Use provider history and switch" })).not.toBeInTheDocument();
			expect(interfaceTransitionMock.start).not.toHaveBeenCalled();
			expect(interfaceTransitionMock.acknowledgeNotice).not.toHaveBeenCalled();
		},
	);

	it("returns to the source terminal while a failed Chat switch mode refetch settles", () => {
		const session = workerSession("sess-1");
		// The workspace cache observed the transition's intermediate mode commit,
		// but the durable transition already says the target failed and rolled back.
		session.mode = "chat";
		const transition = {
			id: "transition-failed",
			sessionId: "sess-1",
			sourceMode: "tui" as const,
			targetMode: "chat" as const,
			policy: "drain" as const,
			historyPolicy: "strict" as const,
			phase: "failed" as const,
			errorCode: "TARGET_HISTORY_UNSETTLED",
			errorDetail: "The native conversation history did not settle.",
			createdAt: "2026-08-23T17:00:00Z",
			updatedAt: "2026-08-23T17:01:00Z",
			completedAt: "2026-08-23T17:01:00Z",
		};
		interfaceTransitionState.status = { supported: true, targetMode: "chat", transition };

		render(<SessionView sessionId="sess-1" />);

		expect(screen.getByText("terminal center")).toBeInTheDocument();
		expect(screen.queryByTestId("chat-surface")).not.toBeInTheDocument();
		expect(screen.getByText(transition.errorDetail)).toBeInTheDocument();
	});

	it.each([
		["worker", "sess-1"],
		["orchestrator", "sess-orch"],
	] as const)("offers no interface switch for %s sessions when Chat UI is unsupported", (_label, sessionId) => {
		interfaceTransitionState.status = { supported: false, targetMode: "chat", reasonCode: "CHAT_UNSUPPORTED" };
		const session = workerSession(sessionId);
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId={sessionId} />);

		expect(screen.queryByRole("button", { name: "Switch to chat UI" })).not.toBeInTheDocument();
	});

	it.each([
		["before its status loads", undefined, false],
		["once terminated", { supported: false, targetMode: "chat", reasonCode: "SESSION_TERMINATED" }, true],
	] as const)("offers no interface switch for a harness outside the Chat list %s", (_label, status, terminated) => {
		settingsState.chatHarnesses = ["claude-code", "codex"];
		interfaceTransitionState.status = status;
		const session = workerSession("sess-1");
		session.provider = "gemini";
		session.mode = "tui";
		if (terminated) session.isTerminated = true;

		render(<SessionView sessionId="sess-1" />);

		expect(screen.queryByRole("button", { name: "Switch to chat UI" })).not.toBeInTheDocument();
	});

	it("offers the interface switch for a harness in the Chat list", async () => {
		settingsState.chatHarnesses = ["claude-code", "codex", "opencode"];
		interfaceTransitionState.status = { supported: true, targetMode: "chat" };
		const session = workerSession("sess-1");
		session.provider = "opencode";
		session.mode = "tui";

		render(<SessionView sessionId="sess-1" />);

		expect(screen.getByRole("button", { name: "Switch to chat UI" })).toBeInTheDocument();
	});

	it("shows the switch button when the adapter only reports a generic unsupported reason", async () => {
		interfaceTransitionState.status = { supported: false, targetMode: "chat", reasonCode: "INTERFACE_HANDOFF_UNSUPPORTED" };
		const session = workerSession("sess-1");
		session.mode = "tui";
		session.status = "idle";
		session.activity = { state: "idle", lastActivityAt: "2026-08-06T00:00:00Z" };

		render(<SessionView sessionId="sess-1" />);

		// An unsupported switch stays visible but disabled, with the reason as its tooltip.
		expect(screen.getByRole("button", { name: "Switch to chat UI" })).toBeDisabled();
	});

	it("walks backward through auxiliary terminals before returning to the permanent terminal", () => {
		shellTerminalsState.data = [
			{
				handleId: "sh-a",
				sessionId: "sess-1",
				title: "first shell",
				workingDir: "/p",
				createdAt: "2026-07-24T00:00:00Z",
			},
			{
				handleId: "sh-b",
				sessionId: "sess-1",
				title: "second shell",
				workingDir: "/p",
				createdAt: "2026-07-24T00:01:00Z",
			},
		];
		const view = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "select second shell" }));
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("sh-b");

		fireEvent.click(screen.getByRole("button", { name: "close second shell" }));
		expect(closeShellTerminalMock).toHaveBeenCalledWith("sh-b", expect.any(Object));
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("sh-a");
		expect(useUiStore.getState().activeShellTerminalHandleId).toBe("sh-a");

		shellTerminalsState.data = shellTerminalsState.data.filter((shell) => shell.handleId !== "sh-b");
		view.rerender(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "close first shell" }));
		expect(closeShellTerminalMock).toHaveBeenCalledWith("sh-a", expect.any(Object));
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("worker");
		expect(useUiStore.getState().activeShellTerminalHandleId).toBeNull();
	});

	it("uses the stored reviewer harness for the reviewer tab icon when no latest run is current", async () => {
		const worker = workerSession("sess-1");
		worker.prs = [
			{
				url: "https://github.com/acme/repo/pull/7",
				number: 7,
				state: "open",
				ci: "passing",
				review: "none",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: "2026-06-15T00:00:00Z",
			},
		];
		reviewGetMock.mockResolvedValueOnce({
			data: { reviewerHandleId: "review-sess-1", reviewerHarness: "codex", reviews: [], runs: [] },
			error: undefined,
		});

		render(<SessionView sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByTestId("reviewer-harness")).toHaveTextContent("codex"));
	});

	it("keeps the reviewer terminal reachable from a Chat session", async () => {
		const worker = workerSession("sess-1");
		worker.mode = "chat";
		worker.prs = [{
			url: "https://github.com/acme/repo/pull/7",
			number: 7,
			state: "open",
			ci: "passing",
			review: "none",
			mergeability: "mergeable",
			reviewComments: false,
			updatedAt: "2026-06-15T00:00:00Z",
		}];
		reviewGetMock.mockResolvedValueOnce({
			data: { reviewerHandleId: "review-sess-1", reviewerHarness: "codex", reviews: [], runs: [] },
			error: undefined,
		});

		render(<SessionView sessionId="sess-1" />);
		await screen.findByRole("button", { name: "Reviewer" });
		fireEvent.click(screen.getByRole("button", { name: "Reviewer" }));
		// The chat surface stays mounted; the reviewer pane renders inside it.
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer");
		// Selecting the chat tab returns to the chat timeline.
		fireEvent.click(screen.getByRole("button", { name: "select chat tab" }));
		expect(screen.queryByTestId("terminal-target")).not.toBeInTheDocument();
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
	});

	it("returns to worker Chat after review feedback is sent", () => {
		const worker = workerSession("sess-1");
		worker.mode = "chat";
		worker.prs = [{
			url: "https://github.com/acme/repo/pull/7",
			number: 7,
			state: "open",
			ci: "passing",
			review: "none",
			mergeability: "mergeable",
			reviewComments: false,
			updatedAt: "2026-06-15T00:00:00Z",
		}];

		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open reviewer chat" }));
		expect(screen.getByTestId("reviewer-chat-surface")).toHaveTextContent("review-1");

		fireEvent.click(screen.getByRole("button", { name: "send review feedback" }));
		expect(screen.queryByTestId("reviewer-chat-surface")).not.toBeInTheDocument();
		expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
	});

	it("keeps reviewer Chat selected when its controller is replaced", async () => {
		const worker = workerSession("sess-1");
		worker.mode = "chat";
		const view = render(<SessionView sessionId="sess-1" />);
		act(() => {
			view.client.setQueryData(["session-reviews", "sess-1"], {
				reviewerHandleId: "review-chat:review-1",
				reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" },
				reviews: [],
				runs: [],
			});
		});

		fireEvent.click(screen.getByRole("button", { name: "open reviewer chat" }));
		expect(screen.getByTestId("reviewer-chat-surface")).toHaveTextContent("review-1");

		act(() => {
			view.client.setQueryData(["session-reviews", "sess-1"], {
				reviewerHandleId: "review-chat:review-2",
				reviewerSurface: { mode: "chat", reviewId: "review-2", harness: "claude-code" },
				reviews: [],
				runs: [],
			});
		});

		await waitFor(() => expect(screen.getByTestId("reviewer-chat-surface")).toHaveTextContent("review-2"));
	});

	it.each([['chat', 'terminal'], ['terminal', 'chat'], ['terminal', 'terminal']] as const)(
		"keeps reviewer focus through a %s to %s replacement", async (before, after) => {
			workerSession("sess-1").mode = "tui";
			const view = render(<SessionView sessionId="sess-1" />);
			act(() => view.client.setQueryData(["session-reviews", "sess-1"], {
				reviewerHandleId: before === "chat" ? "review-chat:review-1" : "old-reviewer",
				...(before === "chat" ? { reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" } } : {}),
				reviewerHarness: "codex", reviews: [], runs: [],
			}));
			fireEvent.click(await screen.findByRole("button", { name: before === "chat" ? "open reviewer chat" : "select reviewer tab" }));
			act(() => view.client.setQueryData(["session-reviews", "sess-1"], {
				reviewerHandleId: after === "chat" ? "review-chat:review-2" : "new-reviewer",
				...(after === "chat" ? { reviewerSurface: { mode: "chat", reviewId: "review-2", harness: "claude-code" } } : {}),
				reviewerHarness: "claude-code", reviews: [], runs: [],
			}));
			await waitFor(() => {
				if (after === "chat") expect(screen.getByTestId("reviewer-chat-surface")).toHaveTextContent("review-2");
				else expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer");
			});
		},
	);

	it("keeps the selected reviewer through an empty switch teardown response", async () => {
		const view = render(<SessionView sessionId="sess-1" />);
		act(() => view.client.setQueryData(["session-reviews", "sess-1"], {
			reviewerHandleId: "review-chat:review-1",
			reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" }, reviews: [], runs: [],
		}));
		fireEvent.click(screen.getByRole("button", { name: "open reviewer chat" }));
		let finish!: () => void;
		const mutation = view.client.getMutationCache().build(view.client, {
			mutationKey: ["session-reviews", "sess-1", "switch-reviewer"],
			mutationFn: () => new Promise<void>((resolve) => { finish = resolve; }),
		});
		let pending!: Promise<unknown>;
		await act(async () => { pending = mutation.execute(undefined); await Promise.resolve(); });
		act(() => view.client.setQueryData(["session-reviews", "sess-1"], { reviewerHandleId: "", reviews: [], runs: [] }));
		expect(screen.getByTestId("reviewer-chat-surface")).toHaveTextContent("review-1");
		await act(async () => {
			view.client.setQueryData(["session-reviews", "sess-1"], {
				reviewerHandleId: "review-chat:review-2",
				reviewerSurface: { mode: "chat", reviewId: "review-2", harness: "claude-code" }, reviews: [], runs: [],
			});
			finish(); await pending;
		});
		await waitFor(() => expect(screen.getByTestId("reviewer-chat-surface")).toHaveTextContent("review-2"));
	});

	it("returns to the worker terminal when the selected reviewer Chat disappears", async () => {
		const view = render(<SessionView sessionId="sess-1" />);
		act(() => {
			view.client.setQueryData(["session-reviews", "sess-1"], {
				reviewerHandleId: "review-chat:review-1",
				reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" },
				reviews: [],
				runs: [],
			});
		});

		fireEvent.click(screen.getByRole("button", { name: "open reviewer chat" }));
		expect(screen.getByTestId("reviewer-chat-surface")).toHaveTextContent("review-1");

		act(() => {
			view.client.setQueryData(["session-reviews", "sess-1"], {
				reviewerHandleId: "",
				reviews: [],
				runs: [],
			});
		});

		await waitFor(() => expect(screen.queryByTestId("reviewer-chat-surface")).not.toBeInTheDocument());
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("worker");
	});

	it("returns to the session terminal when the reviewer handle is cleared", async () => {
		const worker = workerSession("sess-1");
		worker.prs = [
			{
				url: "https://github.com/acme/repo/pull/7",
				number: 7,
				state: "open",
				ci: "passing",
				review: "none",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: "2026-06-15T00:00:00Z",
			},
		];
		reviewGetMock.mockResolvedValueOnce({
			data: { reviewerHandleId: "review-sess-1", reviewerHarness: "codex", reviews: [] },
			error: undefined,
		});

		const view = render(<SessionView sessionId="sess-1" />);
		await screen.findByRole("button", { name: "select reviewer tab" });
		fireEvent.click(screen.getByRole("button", { name: "select reviewer tab" }));
		expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer");

		act(() => {
			view.client.setQueryData(["session-reviews", "sess-1"], { reviewerHandleId: "", reviews: [] });
		});

		await waitFor(() => expect(screen.getByTestId("terminal-target")).toHaveTextContent("worker"));
		expect(screen.queryByRole("button", { name: "select reviewer tab" })).not.toBeInTheDocument();
	});

	it.each(["tui", "chat"] as const)(
		"restores the selected reviewer terminal when a %s session becomes active again",
		async (mode) => {
			const worker = workerSession("sess-1");
			worker.mode = mode;
			worker.prs = [
				{
					url: "https://github.com/acme/repo/pull/7",
					number: 7,
					state: "open",
					ci: "passing",
					review: "none",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T00:00:00Z",
				},
			];
			reviewGetMock.mockResolvedValueOnce({
				data: { reviewerHandleId: "review-sess-1", reviewerHarness: "codex", reviews: [] },
				error: undefined,
			});

			const view = render(<SessionView sessionId="sess-1" />);
			const reviewerButtonName = mode === "chat" ? "Reviewer" : "select reviewer tab";
			await screen.findByRole("button", { name: reviewerButtonName });
			fireEvent.click(screen.getByRole("button", { name: reviewerButtonName }));
			expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer");

			worker.status = "terminated";
			worker.isTerminated = true;
			view.rerender(<SessionView sessionId="sess-1" />);
			if (mode === "chat") expect(screen.getByTestId("chat-surface")).toBeInTheDocument();
			expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer");
			expect(screen.queryByRole("button", { name: reviewerButtonName })).not.toBeInTheDocument();

			worker.status = "working";
			worker.isTerminated = false;
			view.rerender(<SessionView sessionId="sess-1" />);

			await screen.findByRole("button", { name: reviewerButtonName });
			expect(screen.getByTestId("terminal-target")).toHaveTextContent("reviewer");
		},
	);

	it("opens the inspector on the left sidebar's drawer slide", () => {
		render(<SessionView sessionId="sess-1" />);

		expect(screen.getByTestId("panel-group")).toHaveStyle({
			"--session-inspector-motion-duration": "var(--duration-shell)",
			"--session-inspector-motion-easing": "var(--ease-drawer)",
		});
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
		expect(screen.getByTestId("inspector-resize-handle")).toBeInTheDocument();
		// Last in the rail, so its no-drag punches through the inspector header's
		// macOS drag region (Electron applies regions in document order).
		expect(screen.getByTestId("panel-inspector").lastElementChild).toBe(screen.getByTestId("inspector-resize-handle"));
	});

	it("keeps the inspector closed when a session opens, then opens it on Summary", () => {
		useUiStore.setState({ inspectorSessions: {} });
		render(<SessionView sessionId="sess-1" />);

		expect(screen.getByText("terminal center")).toBeInTheDocument();
		expect(inspectorOpen("sess-1")).toBe(false);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("inert");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(inspectorOpen("sess-1")).toBe(true);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
	});

	it("shows Quick Details outside Developer mode and hides its trigger while the inspector is open", () => {
		useUiStore.setState({ developerMode: false, inspectorSessions: {} });
		const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1300);
		render(<SessionView sessionId="sess-1" />);
		width.mockRestore();

		const quickDetailsButton = screen.getByTestId("quick-details-trigger");
		expect(quickDetailsButton).toBeInTheDocument();
		// Global quick details starts open by default for every session whose right sidebar is closed.
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-state", "expanded");

		// Toggling closes and reopens quick details globally with the standalone slide transition.
		fireEvent.click(quickDetailsButton);
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(false);
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-state", "collapsed");
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-transition", "slide");

		fireEvent.click(quickDetailsButton);
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-state", "expanded");
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-transition", "slide");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(inspectorOpen("sess-1")).toBe(true);
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);
		expect(screen.queryByTestId("quick-details-trigger")).not.toBeInTheDocument();
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-state", "collapsed");
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-transition", "handover");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(inspectorOpen("sess-1")).toBe(false);
		expect(useUiStore.getState().isQuickDetailsOpen).toBe(true);
		expect(screen.getByTestId("quick-details-trigger")).toBeInTheDocument();
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-state", "expanded");
		expect(screen.getByTestId("panel-quick-details")).toHaveAttribute("data-transition", "handover");
	});

	it("suppresses stale Browser previews for a merged terminated session while keeping the session marked ended", () => {
		const worker = workerSession("sess-1");
		worker.status = "merged";
		worker.isTerminated = true;

		render(<SessionView sessionId="sess-1" />);

		expect(browserViewOptions.current).toMatchObject({ sessionId: "sess-1", previewUnavailable: true, sessionEnded: true });
	});

	it("keeps artifact Browser previews live for a terminated session", () => {
		const worker = workerSession("sess-1");
		worker.status = "merged";
		worker.isTerminated = true;
		worker.previewUrl = "http://ao-preview-artifact.abc.localhost:3001/report.html";

		render(<SessionView sessionId="sess-1" />);

		expect(browserViewOptions.current).toMatchObject({ sessionId: "sess-1", previewUnavailable: false, sessionEnded: true });
	});

	it("suppresses workspace previews for a terminated session", () => {
		const worker = workerSession("sess-1");
		worker.status = "merged";
		worker.isTerminated = true;
		worker.previewUrl = "http://ao-preview.abc.localhost:3001/index.html";

		render(<SessionView sessionId="sess-1" />);

		expect(browserViewOptions.current).toMatchObject({ sessionId: "sess-1", previewUnavailable: true, sessionEnded: true });
	});

	it("mounts the inspector open when the store says open", () => {
		render(<SessionView sessionId="sess-1" />);

		const pane = screen.getByTestId("panel-inspector");
		expect(pane).not.toHaveAttribute("inert");
		expect(pane).toHaveAttribute("aria-hidden", "false");
		expect(pane).toHaveAttribute("data-state", "expanded");
	});

	it("mounts collapsed and inert when the store says closed", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(<SessionView sessionId="sess-1" />);

		const pane = screen.getByTestId("panel-inspector");
		expect(pane).toHaveAttribute("inert");
		expect(pane).toHaveAttribute("aria-hidden", "true");
		expect(pane).toHaveAttribute("data-state", "collapsed");
		expect(pane).toHaveAttribute("hidden");
		expect(screen.getByTestId("inspector-resize-handle")).toHaveClass("hidden");
	});

	it("keeps inspector chrome visible from the first render of the opening transition", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(<SessionView sessionId="sess-1" />);
		const renderCountBeforeOpening = inspectorVisibilityRenders.length;

		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));

		const openingRenders = inspectorVisibilityRenders.slice(renderCountBeforeOpening);
		expect(openingRenders.length).toBeGreaterThan(0);
		expect(openingRenders).not.toContain(false);
	});

	it("closes the inspector immediately without re-rendering the memoized chat surface", () => {
		render(<SessionView sessionId="sess-1" />);
		const chatRendersBeforeToggle = chatSurfaceRenders.length;

		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));

		expect(chatSurfaceRenders).toHaveLength(chatRendersBeforeToggle);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("aria-hidden", "true");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("hidden");
		expect(screen.getByRole("button", { name: "Open inspector panel" })).toHaveAttribute("aria-pressed", "false");
	});

	it("does not rerender the memoized chat surface when the inspector toggles", () => {
		render(<SessionView sessionId="sess-1" />);
		const rendersBeforeToggle = chatSurfaceRenders.length;

		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));

		expect(chatSurfaceRenders).toHaveLength(rendersBeforeToggle);
	});

	it("opens the Device tab when the device watcher reveals a device", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(<SessionView sessionId="sess-1" />);
		expect(deviceRevealWatcherProps.current).toMatchObject({ enabled: true, sessionId: "sess-1", terminated: false });
		expect(inspectorOpen("sess-1")).toBe(false);

		act(() => deviceRevealWatcherProps.current!.onReveal());

		expect(inspectorOpen("sess-1")).toBe(true);
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("device");
	});

	it("dismisses maximized Files when an agent's device reveals the Device tab", () => {
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(within(screen.getByTestId("panel-inspector")).getByRole("button", { name: "files rail" }));
		expect(document.querySelector(".files-popout-overlay")).toBeInTheDocument();

		act(() => deviceRevealWatcherProps.current!.onReveal());

		expect(document.querySelector(".files-popout-overlay")).not.toBeInTheDocument();
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("device");
	});

	it("keeps the device watcher off for cloud sessions", () => {
		const worker = workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === "sess-1")!;
		(worker as { cloud?: unknown }).cloud = { orgId: "cloud-org" };
		render(<SessionView sessionId="sess-1" />);
		expect(deviceRevealWatcherProps.current).toMatchObject({ enabled: false });
	});

	it("collapses the resize handle and hides the inspector panel immediately on close", () => {
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(screen.getByTestId("inspector-resize-handle")).toHaveClass("hidden");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("aria-hidden", "true");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("hidden");
	});

	it("deactivates the live browser immediately when the inspector closes", () => {
		render(<SessionView sessionId="sess-1" />);
		act(() => useUiStore.getState().setInspectorView("sess-1", "browser"));
		expect(browserViewOptions.current).toMatchObject({ active: true });

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("aria-hidden", "true");
		expect(browserViewOptions.current).toMatchObject({ active: false });
	});

	it("keeps StrictMode mount from collapsing, then collapses on the first user toggle", () => {
		render(
			<StrictMode>
				<SessionView sessionId="sess-1" />
			</StrictMode>,
		);

		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(inspectorOpen("sess-1")).toBe(false);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");
	});

	it("toggles the inspector instantly without arming live-resize animation timers", () => {
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		const split = screen.getByTestId("panel-group");
		expect(split).not.toHaveAttribute("data-terminal-live-resize");
		expect(split).not.toHaveAttribute("data-inspector-animating");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "instant");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		expect(split).not.toHaveAttribute("data-terminal-live-resize");
		expect(split).not.toHaveAttribute("data-inspector-animating");
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "instant");
	});

	it("keeps StrictMode mount from expanding, then expands on the first user toggle", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(
			<StrictMode>
				<SessionView sessionId="sess-1" />
			</StrictMode>,
		);

		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(inspectorOpen("sess-1")).toBe(true);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
	});

	it("toggles the inspector from the main-process shortcut", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		expect(inspectorOpen("sess-1")).toBe(false);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");

		// The sidebar toggle is a different command — the inspector must not react.
		act(() => appShortcutBus.emit({ id: "toggle-sidebar" }));
		expect(inspectorOpen("sess-1")).toBe(true);
	});

	it("opens the changed-files diff with the diff shortcut and closes it on the second press", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "toggle-diff" }));
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("files");
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.filesChangedOnly ?? true).toBe(true);

		act(() => appShortcutBus.emit({ id: "toggle-diff" }));
		expect(inspectorOpen("sess-1")).toBe(false);
	});

	it("shows the changed-files diff, not the full tree, when the diff shortcut finds the Files view in full-tree mode", () => {
		act(() => {
			useUiStore.getState().setInspectorOpen("sess-1", true);
			useUiStore.getState().setInspectorView("sess-1", "files");
			useUiStore.getState().setFilesChangedOnly("sess-1", false);
		});
		render(<SessionView sessionId="sess-1" />);

		act(() => appShortcutBus.emit({ id: "toggle-diff" }));

		expect(inspectorOpen("sess-1")).toBe(true);
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.filesChangedOnly).toBe(true);
	});

	it("reopens the inspector on the tab it last showed", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		// Mounting applies the "entering a session" defaults, so pick the tab afterwards.
		act(() => useUiStore.getState().setInspectorView("sess-1", "browser"));

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		expect(inspectorOpen("sess-1")).toBe(false);

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("browser");
	});

	it("keeps the inspector toggle and trailing notification pinned while the panel changes state", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		const actions = screen.getByTestId("panel-topbar-controls");
		const toggle = within(actions).getByRole("button", { name: "Close inspector panel" });
		const notification = within(actions).getByRole("button", { name: "Notifications" });
		const buttons = within(actions).getAllByRole("button");
		expect(buttons.indexOf(notification)).toBeGreaterThan(buttons.indexOf(toggle));
		expect(toggle).toHaveAttribute("aria-pressed", "true");

		fireEvent.click(toggle);

		expect(inspectorOpen("sess-1")).toBe(false);
		expect(screen.getByTestId("panel-topbar-controls")).toBe(actions);
		expect(screen.getByRole("button", { name: "Notifications" })).toBe(notification);
		expect(screen.getByRole("button", { name: "Open inspector panel" })).toBe(toggle);
		expect(toggle).toHaveAttribute("aria-pressed", "false");
	});

	it("keeps session chrome expanded when Browser is active", () => {
		useUiStore.setState({
			isSidebarOpen: true,
			isQuickDetailsOpen: true,
			inspectorSessions: { "sess-1": { initialized: true, isOpen: true, view: "browser" } },
		});

		render(<SessionView sessionId="sess-1" />);

		const topbar = screen.getByTestId("mock-session-topbar");
		expect(topbar).toHaveAttribute("data-compact-actions", "false");
		expect(topbar.closest("[data-compact-session-chrome]")).toHaveAttribute(
			"data-compact-session-chrome",
			"false",
		);
	});

	it("never shrinks the inspector when entering Browser", async () => {
		window.localStorage.setItem("ao.inspector.widthPx", "720");
		window.localStorage.setItem("ao.workspace.browser.canvasWidthPx", "460");
		render(<SessionView sessionId="sess-1" />);
		expect(inspectorWidthVariable()).toBe("720px");

		fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
		await waitFor(() => {
			expect(inspectorWidthVariable()).toBe("720px");
		});
	});

	it("restores and clamps the persisted inspector width in pixels", () => {
		window.localStorage.setItem("ao.inspector.widthPx", "240");
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		expect(inspectorWidthVariable()).toBe("340px");
	});

	it("resizes the inspector panel and terminal gap together once per frame while dragging", () => {
		render(<SessionView sessionId="sess-1" />);
		const handle = screen.getByTestId("inspector-resize-handle");
		expect(document.documentElement.style.getPropertyValue("--ao-inspector-w")).toBe("");
		const frames: FrameRequestCallback[] = [];
		const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			frames.push(callback); return frames.length;
		});
		try {
			const initialWidth = inspectorWidthVariable();
			fireEvent.pointerDown(handle, { clientX: 100 });
			fireEvent.pointerMove(window, { clientX: 180 });
			fireEvent.pointerMove(window, { clientX: 200 });
			expect(inspectorWidthVariable()).toBe(initialWidth);
			expect(inspectorPanelWidthVariable()).toBe(initialWidth);
			expect(frames).toHaveLength(1);
			act(() => frames.shift()!(performance.now()));
			expect(inspectorWidthVariable()).toBe("400px");
			expect(inspectorPanelWidthVariable()).toBe("400px");
			fireEvent.pointerUp(window);
			expect(inspectorWidthVariable()).toBe("400px");
			expect(inspectorPanelWidthVariable()).toBe("400px");
		} finally { raf.mockRestore(); }
	});

	it("shares the inspector width across Browser, Files and Summary", async () => {
		render(<SessionView sessionId="sess-1" />);
		expect(screen.getByTestId("panel-group")).toHaveAttribute("data-workspace-mode", "utility");
		expect(inspectorWidthVariable()).toBe("500px");

		act(() => useUiStore.getState().setInspectorView("sess-1", "browser"));
		await waitFor(() => {
			expect(screen.getByTestId("panel-group")).toHaveAttribute("data-workspace-mode", "utility");
			expect(inspectorWidthVariable()).toBe("500px");
			expect(
				screen.getByTestId("panel-group").style.getPropertyValue("--session-inspector-max-width"),
			).toBe("min(55%, max(300px, calc(100% - 560px)))");
		});

		act(() => useUiStore.getState().setInspectorView("sess-1", "files"));
		await waitFor(() => {
			expect(screen.getByTestId("panel-group")).toHaveAttribute("data-workspace-mode", "files");
			// Files sizes like Summary/Review: opening it doesn't widen the panel.
			expect(inspectorWidthVariable()).toBe("500px");
			expect(
				screen.getByTestId("panel-group").style.getPropertyValue("--session-inspector-max-width"),
			).toBe("min(55%, max(300px, calc(100% - 560px)))");
		});

		act(() => useUiStore.getState().setInspectorView("sess-1", "summary"));
		await waitFor(() => {
			expect(screen.getByTestId("panel-group")).toHaveAttribute("data-workspace-mode", "utility");
			expect(inspectorWidthVariable()).toBe("500px");
		});
	});

	it("ignores the old separate Browser width", () => {
		window.localStorage.setItem("ao.workspace.browser.canvasWidthPx", "820");
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
		expect(inspectorWidthVariable()).toBe("500px");
		expect(useUiStore.getState().isSidebarOpen).toBe(true);

		fireEvent.click(screen.getByRole("tab", { name: "Summary" }));
		expect(inspectorWidthVariable()).toBe("500px");
	});

	it("grows each tab's width back when the window widens after a narrow tab switch", async () => {
		// A 712px split caps every profile at 300px. A tab switch re-runs the restore
		// against that cap; widening the window must bring the preferred width back
		// instead of leaving the rail (and its top bar) pinned narrow.
		let splitWidth = 712;
		const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => splitWidth);
		try {
			render(<SessionView sessionId="sess-1" />);
			act(() => useUiStore.getState().setInspectorView("sess-1", "files"));
			fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
			await waitFor(() => expect(inspectorWidthVariable()).toBe("300px"));
			fireEvent.click(screen.getByRole("tab", { name: "Summary" }));
			fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
			await waitFor(() => expect(inspectorWidthVariable()).toBe("300px"));

			splitWidth = 2000;
			act(() => {
				window.dispatchEvent(new Event("resize"));
			});
			await waitFor(() => expect(inspectorWidthVariable()).toBe("500px"));

			act(() => useUiStore.getState().setInspectorView("sess-1", "files"));
			await waitFor(() => expect(inspectorWidthVariable()).toBe("500px"));
			// Nothing about the narrow window was saved as a preference.
			expect(window.localStorage.getItem("ao.inspector.widthPx")).toBeNull();
			expect(window.localStorage.getItem("ao.workspace.browser.canvasWidthPx")).toBeNull();
		} finally {
			clientWidth.mockRestore();
		}
	});

	it("brings Files back to its own floor when the window widens after a narrow switch", async () => {
		window.localStorage.setItem("ao.inspector.widthPx", "400");
		let splitWidth = 712;
		const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => splitWidth);
		try {
			render(<SessionView sessionId="sess-1" />);
			act(() => useUiStore.getState().setInspectorView("sess-1", "files"));
			await waitFor(() => expect(inspectorWidthVariable()).toBe("300px"));

			splitWidth = 2000;
			act(() => {
				window.dispatchEvent(new Event("resize"));
			});
			await waitFor(() => expect(inspectorWidthVariable()).toBe("460px"));
			act(() => useUiStore.getState().setInspectorView("sess-1", "summary"));
			await waitFor(() => expect(inspectorWidthVariable()).toBe("400px"));
		} finally {
			clientWidth.mockRestore();
		}
	});

	it("shares the utility width with Files but keeps Files at least 460px wide", async () => {
		window.localStorage.setItem("ao.inspector.widthPx", "400");
		render(<SessionView sessionId="sess-1" />);
		expect(inspectorWidthVariable()).toBe("400px");

		act(() => useUiStore.getState().setInspectorView("sess-1", "files"));
		await waitFor(() => expect(inspectorWidthVariable()).toBe("460px"));

		act(() => useUiStore.getState().setInspectorView("sess-1", "summary"));
		await waitFor(() => expect(inspectorWidthVariable()).toBe("400px"));
	});

	it("never changes the sidebar preference while browser surfaces open and close", async () => {
		render(<SessionView sessionId="sess-1" />);
		expect(useUiStore.getState().isSidebarOpen).toBe(true);

		fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
		expect(useUiStore.getState().isSidebarOpen).toBe(true);

		fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
		expect(useUiStore.getState().isSidebarOpen).toBe(true);

		fireEvent.click(screen.getByRole("tab", { name: "Summary" }));
		expect(useUiStore.getState().isSidebarOpen).toBe(true);

		fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		expect(useUiStore.getState().isSidebarOpen).toBe(true);

		fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
		fireEvent.click(screen.getByRole("button", { name: "Close inspector panel" }));
		await waitFor(() => expect(useUiStore.getState().isSidebarOpen).toBe(true));
	});

	it.each([[false, true], [true, false]])(
		"restores the inspector immediately when navigating from %s to %s",
		(from, to) => {
			act(() => {
				useUiStore.getState().setInspectorOpen("sess-1", from);
				useUiStore.getState().setInspectorOpen("sess-2", to);
			});
			const { rerender } = render(<SessionView sessionId="sess-1" />);
			rerender(<SessionView sessionId="sess-2" />);

			const pane = screen.getByTestId("panel-inspector");
			expect(pane).toHaveAttribute("data-state", to ? "expanded" : "collapsed");
			if (to) expect(pane).not.toHaveAttribute("hidden");
			else {
				expect(pane).toHaveAttribute("hidden");
				expect(pane).toHaveAttribute("inert");
			}
			expect(screen.getByTestId("panel-group")).not.toHaveAttribute("data-workspace-resizing");
			expect(inspectorOpen("sess-1")).toBe(from);
			expect(inspectorOpen("sess-2")).toBe(to);
		},
	);

	it("mounts the inspector in sync when navigating from an orchestrator session", () => {
		const { rerender } = render(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(false);

		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		rerender(<SessionView sessionId="sess-1" />);

		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
		expect(screen.getByTestId("panel-inspector")).not.toHaveAttribute("inert");
	});

	it("expands on the first toggle after a closed worker inspector remounts", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		const { rerender } = render(<SessionView sessionId="sess-1" />);

		act(() => useUiStore.getState().setInspectorOpen("sess-2", false));
		rerender(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(false);

		act(() => useUiStore.getState().setInspectorOpen("sess-2", false));
		rerender(<SessionView sessionId="sess-2" />);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");

		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));

		expect(inspectorOpen("sess-2")).toBe(true);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
	});

	it("starts the orchestrator inspector closed on Summary and opens it with the inspector shortcut", () => {
		render(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(false);
		expect(screen.getByRole("button", { name: "Open inspector panel" })).toHaveAttribute("aria-pressed", "false");
		act(() => appShortcutBus.emit({ id: "toggle-inspector" }));
		expect(inspectorOpen("sess-orch")).toBe(true);
		expect(screen.getByRole("button", { name: "Close inspector panel" })).toHaveAttribute("aria-pressed", "true");
		expect(useUiStore.getState().inspectorSessions["sess-orch"]?.view).toBe("summary");
	});

	it("keeps the orchestrator's inspector width switching from Browser to Subagents when a subagent opens", () => {
		vi.useFakeTimers();
		try {
			workerSession("sess-orch").mode = "chat";
			render(<SessionView sessionId="sess-orch" />);
			act(() => {
				useUiStore.getState().setSubagentsAvailable("sess-orch", true);
				useUiStore.getState().setInspectorView("sess-orch", "browser");
				useUiStore.getState().setInspectorOpen("sess-orch", true);
			});
			const split = screen.getByTestId("panel-group");
			expect(split).toHaveAttribute("data-workspace-mode", "utility");
			act(() => vi.advanceTimersByTime(300));

			fireEvent.click(screen.getByRole("button", { name: "open a subagent" }));

			expect(split).not.toHaveAttribute("data-workspace-resizing");
			expect(split).toHaveAttribute("data-workspace-mode", "utility");
			expect(useUiStore.getState().inspectorSessions["sess-orch"]?.view).toBe("subagents");
			expect(inspectorOpen("sess-orch")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("opens an absolute chat path at the workspace-relative path the daemon returns", async () => {
		const defaultGet = reviewGetMock.getMockImplementation()!;
		reviewGetMock.mockImplementation(async (path: string, ...args: unknown[]) =>
			path === "/api/v1/sessions/{sessionId}/workspace/resolve"
				? { data: { sessionId: "sess-orch", kind: "workspace", path: "src/App.tsx" }, error: undefined }
				: defaultGet(path, ...args));
		workerSession("sess-orch").mode = "chat";
		render(<SessionView sessionId="sess-orch" />);
		fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
		const file = await screen.findByTestId("session-file-workspace");
		expect(file).toHaveTextContent("src/App.tsx");
		expect(file).not.toHaveTextContent("/Users/me");
		expect(file).toHaveAttribute("data-line", "7");
		expect(reviewGetMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/resolve", {
			params: { path: { sessionId: "sess-orch" }, query: { path: "/Users/me/worktrees/s/src/App.tsx" } },
		});
	});

	function mockAbsolutePathLookup(resolve: unknown) {
		reviewGetMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/workspace/resolve") return resolve;
			if (path === "/api/v1/sessions/{sessionId}/workspace/manifest") {
				return {
					data: {
						sessionId: "sess-orch",
						files: [{ path: "src/App.tsx", status: "modified", additions: 1, deletions: 0, binary: false, size: 10 }],
						truncated: false,
						sections: { staged: [], unstaged: [], untracked: [], committed: [] },
						commits: [],
						summary: { files: 1, additions: 1, deletions: 0 },
					},
					error: undefined,
				};
			}
			return { data: { reviewerHandleId: "", reviews: [], runs: [] }, error: undefined };
		});
	}

	it("opens an outside-workspace viewable file in a local center tab instead of a same-named workspace file", async () => {
		const inspect = vi.spyOn(window.ao!.localFile, "inspect").mockResolvedValue({
			kind: "media",
			path: "/Users/me/worktrees/s/src/App.tsx",
			mediaKind: "image",
			mediaUrl: "ao-local-file://media/token1234567890123456/shot.png",
			size: 1024,
			mtimeMs: 12345,
		});
		mockAbsolutePathLookup({ data: { sessionId: "sess-orch", kind: "outside", path: "" }, error: undefined });
		workerSession("sess-orch").mode = "chat";
		try {
			render(<SessionView sessionId="sess-orch" />);
			fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
			const workspace = await screen.findByTestId("session-file-workspace");
			expect(workspace).toHaveTextContent("/Users/me/worktrees/s/src/App.tsx");
			expect(workspace).toHaveAttribute("data-source", "local");
			expect(inspect).toHaveBeenCalledWith({ sessionId: "sess-orch", path: "/Users/me/worktrees/s/src/App.tsx" });
		} finally {
			inspect.mockRestore();
		}
	});

	it("hands an unpreviewable outside-workspace binary file to its OS default app", async () => {
		const inspect = vi.spyOn(window.ao!.localFile, "inspect").mockResolvedValue({
			kind: "binary",
			path: "/Users/me/worktrees/s/src/App.tsx",
			size: 4096,
			mtimeMs: 12345,
		});
		const openDefault = vi.spyOn(window.ao!.localFile, "openInDefaultApp").mockResolvedValue({ outcome: "opened" });
		mockAbsolutePathLookup({ data: { sessionId: "sess-orch", kind: "outside", path: "" }, error: undefined });
		workerSession("sess-orch").mode = "chat";
		try {
			render(<SessionView sessionId="sess-orch" />);
			fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
			await waitFor(() => expect(openDefault).toHaveBeenCalledWith({ sessionId: "sess-orch", path: "/Users/me/worktrees/s/src/App.tsx" }));
			expect(screen.queryByTestId("session-file-workspace")).not.toBeInTheDocument();
		} finally {
			inspect.mockRestore();
			openDefault.mockRestore();
		}
	});

	it("reports an unreadable outside-workspace file without opening a same-named workspace file", async () => {
		mockAbsolutePathLookup({ data: { sessionId: "sess-orch", kind: "outside", path: "" }, error: undefined });
		workerSession("sess-orch").mode = "chat";
		render(<SessionView sessionId="sess-orch" />);
		fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toBe("That file no longer exists."));
		expect(screen.queryByTestId("session-file-workspace")).not.toBeInTheDocument();
	});

	it("opens an absolute chat path to a session memory file in the center file workspace", async () => {
		mockAbsolutePathLookup({ data: { sessionId: "sess-orch", kind: "memory", path: "no-artifacts-use-repo.md" }, error: undefined });
		workerSession("sess-orch").mode = "chat";
		render(<SessionView sessionId="sess-orch" />);
		fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
		const workspace = await screen.findByTestId("session-file-workspace");
		expect(workspace).toHaveTextContent("no-artifacts-use-repo.md");
		expect(workspace).toHaveAttribute("data-mode", "file");
		expect(workspace).toHaveAttribute("data-source", "memory");
	});

	it("does not guess from the file list when the daemon cannot resolve an absolute chat path", async () => {
		mockAbsolutePathLookup({ data: undefined, error: { code: "NOT_IMPLEMENTED" } });
		workerSession("sess-orch").mode = "chat";
		render(<SessionView sessionId="sess-orch" />);
		fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
		expect(await screen.findByTestId("session-file-workspace")).toHaveTextContent("/Users/me/worktrees/s/src/App.tsx");
	});

	it("opens an absolute chat path to a listed artifact in the Artifacts view", async () => {
		const worker = workerSession("sess-1");
		worker.mode = "chat";
		worker.artifactFiles = [{ kind: "markdown", name: "report.md", path: "out/report.md", size: 10, updatedAt: "2026-06-10T00:00:00Z" }];
		mockAbsolutePathLookup({ data: { sessionId: "sess-1", kind: "artifact", path: "out/report.md" }, error: undefined });
		try {
			render(<SessionView sessionId="sess-1" />);
			fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
			expect(await screen.findByText("selected out/report.md")).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
			expect(screen.queryByTestId("session-file-workspace")).not.toBeInTheDocument();
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("opens a newly registered artifact of any file type in the Artifacts view", async () => {
		const worker = workerSession("sess-1");
		worker.artifactFiles = [{ id: "a1", kind: "markdown", name: "old.md", path: "old.md", size: 10, updatedAt: "2026-06-10T00:00:00Z", registered: true }];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).not.toBe("artifacts");

			worker.artifactFiles = [
				...worker.artifactFiles,
				{ id: "a2", kind: "file", name: "data.parquet", path: "data.parquet", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true },
			];
			view.rerender(<SessionView sessionId="sess-1" />);

			expect(await screen.findByText("selected data.parquet")).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
			expect(inspectorOpen("sess-1")).toBe(true);
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("does not reveal a remote host's artifact that only its refetch after entry lists", () => {
		const worker = workerSession("sess-1");
		const uiKey = sessionUiKey("sess-1", "box-a");
		worker.artifactFiles = [];
		// The sidebar's kept list from an earlier visit is stale and predates the artifact.
		workspaceQueryState.isStale = true;
		try {
			const view = render(<SessionView hostId="box-a" sessionId="sess-1" />);
			worker.artifactFiles = [{ id: "a1", kind: "markdown", name: "old.md", path: "old.md", size: 10, updatedAt: "2026-06-10T00:00:00Z", registered: true }];
			workspaceQueryState.isStale = false;
			view.rerender(<SessionView hostId="box-a" sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions[uiKey]?.view).not.toBe("artifacts");

			worker.artifactFiles = [
				...worker.artifactFiles,
				{ id: "a2", kind: "file", name: "new.csv", path: "new.csv", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true },
			];
			view.rerender(<SessionView hostId="box-a" sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions[uiKey]?.view).toBe("artifacts");
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("reveals the next registration at once when a remote host's data is fresh on entry", () => {
		const worker = workerSession("sess-1");
		const uiKey = sessionUiKey("sess-1", "box-a");
		worker.artifactFiles = [];
		workspaceQueryState.isStale = false;
		try {
			const view = render(<SessionView hostId="box-a" sessionId="sess-1" />);
			worker.artifactFiles = [{ id: "a1", kind: "file", name: "new.csv", path: "new.csv", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true }];
			view.rerender(<SessionView hostId="box-a" sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions[uiKey]?.view).toBe("artifacts");
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("keeps Browser on a live page and only badges Artifacts when an artifact is registered", () => {
		const worker = workerSession("sess-1");
		worker.artifactFiles = [];
		worker.previewUrl = "http://localhost:5173/";
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			act(() => {
				useUiStore.getState().setInspectorOpen("sess-1", true);
				useUiStore.getState().setInspectorView("sess-1", "browser");
			});
			worker.artifactFiles = [{ id: "a1", kind: "markdown", name: "report.md", path: "report.md", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true }];
			view.rerender(<SessionView sessionId="sess-1" />);

			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("browser");
			expect(inspectorOpen("sess-1")).toBe(true);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.artifactsUnseen).toBe(true);
			expect(screen.queryByText("artifacts view")).not.toBeInTheDocument();
		} finally {
			delete worker.artifactFiles;
			delete worker.previewUrl;
		}
	});

	it("opens Artifacts for a registration while Browser has no page", () => {
		const worker = workerSession("sess-1");
		worker.artifactFiles = [];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			act(() => {
				useUiStore.getState().setInspectorOpen("sess-1", true);
				useUiStore.getState().setInspectorView("sess-1", "browser");
			});
			worker.artifactFiles = [{ id: "a1", kind: "markdown", name: "report.md", path: "report.md", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true }];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("shows a live preview instead of opening the sidebar on the session's first computer-use call", () => {
		useUiStore.getState().setInspectorOpen("sess-1", false);
		computerUseTimelineState.steps = [];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			expect(screen.queryByTestId("computer-use-preview")).not.toBeInTheDocument();

			computerUseTimelineState.steps = [stepNow("1")];
			view.rerender(<SessionView sessionId="sess-1" />);

			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();
			expect(inspectorOpen("sess-1")).toBe(false);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).not.toBe("computerUse");
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.computerUseUnseen).toBe(true);
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("opens the Computer use tab from the preview and hides the preview while the tab shows", () => {
		computerUseTimelineState.steps = [];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			computerUseTimelineState.steps = [stepNow("1")];
			view.rerender(<SessionView sessionId="sess-1" />);

			fireEvent.click(screen.getByRole("button", { name: "Open Computer use" }));

			expect(inspectorOpen("sess-1")).toBe(true);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("computerUse");
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.computerUseUnseen).toBe(false);
			expect(screen.queryByTestId("computer-use-preview")).not.toBeInTheDocument();

			// Closing the tab mid-run brings the preview back, and later steps badge the tab.
			act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
			computerUseTimelineState.steps = [stepNow("1"), stepNow("2")];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(inspectorOpen("sess-1")).toBe(false);
			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.computerUseUnseen).toBe(true);

			act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.computerUseUnseen).toBe(false);
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("keeps a dismissed preview closed for the rest of its run, and shows it for the next run", () => {
		useUiStore.getState().setInspectorOpen("sess-1", false);
		computerUseTimelineState.steps = undefined;
		const view = render(<SessionView sessionId="sess-1" />);
		try {
			computerUseTimelineState.steps = [stepNow("1")];
			view.rerender(<SessionView sessionId="sess-1" />);
			fireEvent.click(screen.getByTestId("computer-use-preview-dismiss"));
			expect(screen.queryByTestId("computer-use-preview")).not.toBeInTheDocument();

			// Later calls of the same run push step 1 out of the window: still the same run.
			computerUseTimelineState.steps = [stepNow("2")];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(screen.queryByTestId("computer-use-preview")).not.toBeInTheDocument();
			expect(inspectorOpen("sess-1")).toBe(false);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.computerUseUnseen).toBe(true);

			computerUseTimelineState.steps = [stepNow("2"), stepNow("3", 3 * 60_000)];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("hides the preview once the run has been quiet for the run gap", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		computerUseTimelineState.steps = [];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			computerUseTimelineState.steps = [stepNow("1")];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();

			await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60_000 + 2_000); });
			expect(screen.queryByTestId("computer-use-preview")).not.toBeInTheDocument();

			// A step of the same run whose read lands after the timer brings it back.
			computerUseTimelineState.steps = [stepNow("1", -2 * 60_000 - 1_000), stepNow("2", -2_000)];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();
		} finally {
			computerUseTimelineState.steps = undefined;
			vi.useRealTimers();
		}
	});

	it("shows the preview when a new run starts after a quiet gap, though the session had steps when entered", () => {
		useUiStore.getState().setInspectorOpen("sess-1", false);
		computerUseTimelineState.steps = [stepBefore("1")];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			expect(screen.queryByTestId("computer-use-preview")).not.toBeInTheDocument();
			computerUseTimelineState.steps = [stepBefore("1"), stepNow("2")];
			view.rerender(<SessionView sessionId="sess-1" />);

			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();
			expect(inspectorOpen("sess-1")).toBe(false);
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("only badges Computer use for later steps of a run the user moved away from", () => {
		computerUseTimelineState.steps = undefined;
		const view = render(<SessionView sessionId="sess-1" />);
		try {
			const first = stepNow("1");
			computerUseTimelineState.steps = [first];
			view.rerender(<SessionView sessionId="sess-1" />);
			fireEvent.click(screen.getByTestId("computer-use-preview-open"));
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("computerUse");

			act(() => useUiStore.getState().setInspectorView("sess-1", "summary"));
			computerUseTimelineState.steps = [first, stepNow("2")];
			view.rerender(<SessionView sessionId="sess-1" />);

			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("summary");
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.computerUseUnseen).toBe(true);
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("shows the preview for a first call made while the session's first read was pending", () => {
		computerUseTimelineState.steps = undefined;
		const view = render(<SessionView sessionId="sess-1" />);
		try {
			computerUseTimelineState.steps = [stepNow("1")];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("shows the preview for a local session opened under the local host's id", () => {
		computerUseTimelineState.steps = undefined;
		const uiKey = sessionUiKey("sess-1", LOCAL_HOST);
		useUiStore.getState().setInspectorOpen(uiKey, false);
		const view = render(<SessionView hostId={LOCAL_HOST} sessionId="sess-1" />);
		try {
			expect(computerUseTimelineState.sessionId).toBe("sess-1");
			computerUseTimelineState.steps = [stepNow("1")];
			view.rerender(<SessionView hostId={LOCAL_HOST} sessionId="sess-1" />);
			expect(screen.getByTestId("computer-use-preview")).toBeInTheDocument();
			expect(inspectorOpen(uiKey)).toBe(false);
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("polls the computer-use timeline while computer use runs on another computer, though it is off here", () => {
		const worker = workerSession("sess-1");
		settingsState.computerUse = false;
		computerUseElsewhereState.runsElsewhere = true;
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			expect(computerUseTimelineState.live).toBe(true);
			worker.isTerminated = true;
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(computerUseTimelineState.live).toBe(false);
		} finally {
			settingsState.computerUse = undefined;
			computerUseElsewhereState.runsElsewhere = false;
			delete worker.isTerminated;
		}
	});

	it("polls the computer-use timeline only while the session runs", () => {
		const worker = workerSession("sess-1");
		settingsState.computerUse = true;
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			expect(computerUseTimelineState.live).toBe(true);
			worker.isTerminated = true;
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(computerUseTimelineState.live).toBe(false);
		} finally {
			settingsState.computerUse = undefined;
			delete worker.isTerminated;
		}
	});

	it("treats steps made while the session was off screen as history", () => {
		computerUseTimelineState.steps = undefined;
		const view = render(<SessionView sessionId="sess-1" />);
		try {
			computerUseTimelineState.steps = [stepBefore("1")];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).not.toBe("computerUse");
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.computerUseUnseen).toBeFalsy();
		} finally {
			computerUseTimelineState.steps = undefined;
		}
	});

	it("dismisses a session's artifact toast when the user leaves that session", () => {
		const worker = workerSession("sess-1");
		worker.artifactFiles = [];
		const toastFor = (key: string) => useUiStore.getState().globalToasts.find((entry) => entry.dedupeKey === key);
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			act(() => {
				useUiStore.getState().setInspectorOpen("sess-1", true);
				useUiStore.getState().setInspectorView("sess-1", "files");
			});
			worker.artifactFiles = [{ id: "a1", kind: "file", name: "shot.png", path: "shot.png", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true }];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(toastFor("artifact-registered:sess-1")).toBeDefined();

			view.rerender(<SessionView sessionId="sess-2" />);
			expect(toastFor("artifact-registered:sess-1")).toBeUndefined();
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("takes the baseline from a cloud session's artifact list once it loads", () => {
		const worker = workerSession("sess-1");
		// The session arrives before its artifact list.
		worker.artifactFilesPending = true;
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			delete worker.artifactFilesPending;
			worker.artifactFiles = [{ id: "a1", kind: "markdown", name: "old.md", path: "old.md", size: 10, updatedAt: "2026-06-10T00:00:00Z", registered: true }];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).not.toBe("artifacts");

			worker.artifactFiles = [
				...worker.artifactFiles,
				{ id: "a2", kind: "file", name: "new.csv", path: "new.csv", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true },
			];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
		} finally {
			delete worker.artifactFilesPending;
			delete worker.artifactFiles;
		}
	});

	it("only badges Artifacts for a registration while the user is in Files", () => {
		const worker = workerSession("sess-1");
		worker.artifactFiles = [];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			act(() => {
				useUiStore.getState().setInspectorOpen("sess-1", true);
				useUiStore.getState().setInspectorView("sess-1", "files");
			});
			worker.artifactFiles = [{ id: "a1", kind: "file", name: "shot.png", path: "shot.png", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true }];
			view.rerender(<SessionView sessionId="sess-1" />);

			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("files");
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.artifactsUnseen).toBe(true);
			// The toast reaches a maximized Browser and screen readers; Open shows the file.
			const toast = useUiStore.getState().globalToasts.find((entry) => entry.dedupeKey === "artifact-registered:sess-1");
			expect(toast?.title).toContain("Shot");
			expect(toast?.action).toBeDefined();
			act(() => toast?.action?.run());
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
			expect(screen.getByText("selected shot.png")).toBeInTheDocument();
			act(() => useUiStore.getState().setInspectorView("sess-1", "files"));
			act(() => useUiStore.getState().setInspectorView("sess-1", "artifacts"));
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.artifactsUnseen).toBe(false);
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("leaves the panel as it was when an artifact is registered behind a full screen one", () => {
		const worker = workerSession("sess-1");
		worker.artifactFiles = [{ id: "a1", kind: "markdown", name: "report.md", path: "report.md", size: 10, updatedAt: "2026-06-10T00:00:00Z", registered: true }];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
			const before = useUiStore.getState().inspectorSessions["sess-1"]?.view;
			fireEvent.click(screen.getByRole("button", { name: "open artifact full screen", hidden: true }));
			expect(screen.getByRole("dialog", { name: "report.md" })).toBeInTheDocument();
			worker.artifactFiles = [
				...worker.artifactFiles,
				{ id: "a2", kind: "file", name: "new.csv", path: "new.csv", size: 10, updatedAt: "2026-06-11T00:00:00Z", registered: true },
			];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.artifactsUnseen).toBe(true);
			fireEvent.click(screen.getByRole("button", { name: "Close" }));
			expect(screen.queryByRole("dialog", { name: "report.md" })).not.toBeInTheDocument();
			expect(inspectorOpen("sess-1")).toBe(false);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe(before);
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("does not reveal artifacts already registered on entry, or unregistered files", () => {
		const worker = workerSession("sess-1");
		worker.artifactFiles = [{ id: "a1", kind: "markdown", name: "old.md", path: "old.md", size: 10, updatedAt: "2026-06-10T00:00:00Z", registered: true }];
		try {
			const view = render(<SessionView sessionId="sess-1" />);
			worker.artifactFiles = [
				...worker.artifactFiles,
				{ kind: "file", name: "scratch.txt", path: "scratch.txt", size: 1, updatedAt: "2026-06-11T00:00:00Z" },
			];
			view.rerender(<SessionView sessionId="sess-1" />);
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).not.toBe("artifacts");
			expect(screen.queryByText("artifacts view")).not.toBeInTheDocument();
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("opens an absolute orchestrator chat path to a listed artifact", async () => {
		const orchestrator = workerSession("sess-orch");
		orchestrator.mode = "chat";
		orchestrator.artifactFiles = [{ kind: "html", name: "chart.html", path: "renders/chart.html", size: 10, updatedAt: "2026-06-10T00:00:00Z" }];
		mockAbsolutePathLookup({ data: { sessionId: "sess-orch", kind: "artifact", path: "renders/chart.html" }, error: undefined });
		try {
			render(<SessionView sessionId="sess-orch" />);
			fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
			expect(await screen.findByText("selected renders/chart.html")).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions["sess-orch"]?.view).toBe("artifacts");
			expect(screen.queryByTestId("session-file-workspace")).not.toBeInTheDocument();
		} finally {
			delete orchestrator.artifactFiles;
			delete orchestrator.mode;
		}
	});

	it("explains an artifact the session still does not list after a refresh", async () => {
		workerSession("sess-1").mode = "chat";
		mockAbsolutePathLookup({ data: { sessionId: "sess-1", kind: "artifact", path: "out/new.md" }, error: undefined });
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open chat absolute path" }));
		expect(await screen.findByTestId("session-file-workspace")).toHaveTextContent("/Users/me/worktrees/s/src/App.tsx");
		expect(screen.queryByText("selected out/new.md")).not.toBeInTheDocument();
	});

	it("does not ask the daemon about relative chat paths", async () => {
		workerSession("sess-orch").mode = "chat";
		render(<SessionView sessionId="sess-orch" />);
		fireEvent.click(screen.getByRole("button", { name: "open chat basename" }));
		await screen.findByTestId("session-file-workspace");
		expect(reviewGetMock.mock.calls.some(([path]) => path === "/api/v1/sessions/{sessionId}/workspace/resolve")).toBe(false);
	});

	it("opens orchestrator chat files in the center without revealing Browser", async () => {
		workerSession("sess-orch").mode = "chat";
		render(<SessionView sessionId="sess-orch" />);
		fireEvent.click(screen.getByRole("button", { name: "open chat basename" }));
		await waitFor(() => expect(screen.getByTestId("session-file-workspace")).toBeInTheDocument());
		expect(inspectorOpen("sess-orch")).toBe(false);
		expect(useUiStore.getState().inspectorSessions["sess-orch"]?.view).toBe("summary");
	});

	it("reveals each explicit orchestrator preview and respects closing it during passive activity", () => {
		const orchestrator = workerSession("sess-orch");
		const { rerender } = render(<SessionView sessionId="sess-orch" />);
		orchestrator.previewUrl = "https://example.com";
		orchestrator.previewRevision = 1;
		rerender(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Close inspector panel" }));
		orchestrator.previewRevision = 2;
		rerender(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Close inspector panel" }));
		browserViewState.agentBrowserActive = true;
		rerender(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(false);
		const indicator = screen.getByTestId("orchestrator-browser-unseen-indicator");
		expect(indicator).not.toHaveClass("animate-ping");
		browserViewState.agentBrowserActive = false;
		rerender(<SessionView sessionId="sess-orch" />);
		expect(screen.getByTestId("orchestrator-browser-unseen-indicator")).toBe(indicator);
		rerender(<SessionView sessionId="sess-1" />);
		rerender(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(false);
		expect(screen.getByTestId("orchestrator-browser-unseen-indicator")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Open inspector panel" }));
		expect(screen.queryByTestId("orchestrator-browser-unseen-indicator")).not.toBeInTheDocument();
		expect(browserUnseen("sess-orch")).toBe(false);
	});

	it("only badges the orchestrator Browser when the agent first uses it", () => {
		const { rerender } = render(<SessionView sessionId="sess-orch" />);
		browserViewState.agentBrowserActive = true;
		rerender(<SessionView sessionId="sess-orch" />);
		expect(inspectorOpen("sess-orch")).toBe(false);
		expect(browserUnseen("sess-orch")).toBe(true);
	});

	it("switches the browser between its dock and the whole app window immediately", () => {
		const dockRect = {
			x: 780,
			y: 96,
			top: 96,
			left: 780,
			right: 1280,
			bottom: 796,
			width: 500,
			height: 700,
			toJSON: () => ({}),
		} as DOMRect;
		const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(dockRect);
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		try {
			render(<SessionView sessionId="sess-1" />);

			expect(screen.getByText("terminal center")).toBeInTheDocument();
			fireEvent.click(screen.getByRole("button", { name: "pop browser" }));

			// Native browser geometry switches atomically. Animating it would require
			// resizing the WebContentsView over IPC on every frame and leaves the
			// portaled URL bar visible until the animation finishes.
			const overlay = document.querySelector(".browser-popout-overlay");
			expect(overlay).toHaveAttribute("data-phase", "open");
			expect(overlay).toHaveClass("browser-popout-overlay--mac-windowed");
			expect(overlay?.querySelector(".browser-popout-titlebar")).toBeInTheDocument();
			expect(overlay?.querySelector(".browser-popout-frame")?.contains(overlay?.querySelector(".browser-popout-titlebar") ?? null)).toBe(false);
			expect(screen.getByRole("button", { name: "browser center" })).toBeInTheDocument();
			expect(screen.getByText("terminal center")).toBeInTheDocument();
			fireEvent.click(screen.getByRole("button", { name: "browser center" }));
			expect(document.querySelector(".browser-popout-overlay")).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "browser center" })).not.toBeInTheDocument();
			expect(screen.getByText("terminal center")).toBeInTheDocument();
			expect(browserDestroy).not.toHaveBeenCalled();
		} finally {
			rect.mockRestore();
		}
	});

	it("hides the center file from its video, but keeps the pane active, while the maximized Browser covers it", async () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "view review file" }));
		const workspace = await screen.findByTestId("session-file-workspace");
		expect(workspace).toHaveAttribute("data-main-view-visible", "true");

		fireEvent.click(screen.getByRole("button", { name: "pop browser" }));
		expect(document.querySelector(".browser-popout-overlay")).toBeInTheDocument();
		// A video in the pane pauses...
		expect(workspace).toHaveAttribute("data-main-view-visible", "false");
		// ...but the pane stays active, so closing the Browser does not refocus it.
		expect(workspace).toHaveAttribute("data-active", "true");

		fireEvent.click(screen.getByRole("button", { name: "browser center" }));
		expect(document.querySelector(".browser-popout-overlay")).not.toBeInTheDocument();
		expect(workspace).toHaveAttribute("data-main-view-visible", "true");
		expect(workspace).toHaveAttribute("data-active", "true");
	});

	it("does not reserve the traffic-light band during native macOS fullscreen", () => {
		nativeFullScreenMock.mockReturnValue(true);
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "pop browser" }));

		expect(document.querySelector(".browser-popout-overlay")).not.toHaveClass("browser-popout-overlay--mac-windowed");
	});

	it("does not carry popped-out browser visibility into the next session", () => {
		act(() => useUiStore.getState().setInspectorView("sess-1", "browser"));
		const { rerender } = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "pop browser" }));
		expect(browserViewOptions.current).toMatchObject({ sessionId: "sess-1", active: true });

		rerender(<SessionView sessionId="sess-2" />);

		expect(browserViewOptions.current).toMatchObject({ sessionId: "sess-2", active: false });
	});

	it("opens the files view in the inspector rail first", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));

		expect(
			within(screen.getByTestId("panel-inspector")).getByRole("button", { name: "files rail" }),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "files center" })).not.toBeInTheDocument();
		expect(screen.getByText("terminal center")).toBeInTheDocument();
	});

	it("opens a selected cloud diff file in the shared center file tab", () => {
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));

		expect(screen.getByRole("tab", { name: "cloud.ts" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByTestId("cloud-file-workspace")).toHaveTextContent("src/cloud.ts");
	});

	it.each(["Cancel", "Discard", "Save"])("offers %s before closing a dirty Cloud file", async (action) => {
		cloudFileSave.mockResolvedValue(true);
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "edit cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "Close cloud.ts" }));
		expect(screen.getByRole("dialog")).toHaveTextContent("src/cloud.ts has unsaved changes.");
		expect(screen.getByTestId("cloud-file-workspace")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: action }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		if (action === "Cancel") expect(screen.getByTestId("cloud-file-workspace")).toBeInTheDocument();
		else expect(screen.queryByTestId("cloud-file-workspace")).not.toBeInTheDocument();
	});

	it.each([false, true])("keeps the live file dirty and saveable beside its same-path snapshot (closeSnapshot=%s)", async (closeSnapshot) => {
		cloudFileSave.mockResolvedValue(true);
		cloudFileSave.mockClear();
		snapshotFileSave.mockClear();
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "edit cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud snapshot" }));
		expect(screen.getAllByTestId("cloud-file-workspace")).toHaveLength(2);
		const snapshotTab = screen.getByRole("tab", { name: /cloud.ts.*feature/ });
		if (closeSnapshot) fireEvent.click(within(snapshotTab.parentElement!).getByRole("button", { name: /Close/ }));
		const liveTab = screen.getByRole("tab", { name: "cloud.ts" });
		fireEvent.click(liveTab);
		fireEvent.click(within(liveTab.parentElement!).getByRole("button", { name: "Close cloud.ts" }));
		expect(screen.getByRole("dialog")).toHaveTextContent("src/cloud.ts has unsaved changes.");
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(cloudFileSave).toHaveBeenCalledTimes(1);
		expect(snapshotFileSave).not.toHaveBeenCalled();
		expect(screen.queryByRole("tab", { name: "cloud.ts" })).not.toBeInTheDocument();
	});

	it("ignores a save completion after leaving and returning to the same file", async () => {
		let resolve!: (saved: true | CloudErrorCopy) => void;
		cloudFileSave.mockImplementationOnce(() => new Promise<true | CloudErrorCopy>((done) => { resolve = done; }));
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		const view = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "edit cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "Close cloud.ts" }));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		view.rerender(<SessionView sessionId="sess-2" />);
		view.rerender(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "edit cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "Close cloud.ts" }));
		await act(async () => resolve(true));
		expect(screen.getByTestId("cloud-file-workspace")).toBeInTheDocument();
		expect(screen.getByRole("dialog")).toHaveTextContent("src/cloud.ts has unsaved changes.");
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	});

	it("does not close a dirty Cloud file when saving fails", async () => {
		cloudFileSave.mockResolvedValueOnce({ summary: "Could not save. The file changed.", detail: "WORKSPACE_FILE_STALE", retryable: false });
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "edit cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "Close cloud.ts" }));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save.");
		expect(screen.getByTestId("cloud-file-workspace")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	});

	const editCloudFile = () => {
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		const view = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "edit cloud file" }));
		return view;
	};
	const leaving = { current: { pathname: "/sessions/sess-1" }, next: { pathname: "/sessions/sess-2" } };

	it.each([["Cancel", true], ["Discard", false], ["Save", false]] as const)("asks before leaving a session with an edited Cloud file: %s blocks=%s", async (action, blocks) => {
		cloudFileSave.mockClear();
		cloudFileSave.mockResolvedValue(true);
		editCloudFile();
		expect(routeBlockerState.files).toMatchObject({ disabled: false });
		expect(routeBlockerState.files!.enableBeforeUnload()).toBe(true);
		let blocked!: Promise<boolean>;
		act(() => { blocked = Promise.resolve(routeBlockerState.files!.shouldBlockFn(leaving)); });
		expect(await screen.findByRole("dialog", { name: "Save changes before leaving?" })).toHaveTextContent("src/cloud.ts has unsaved changes.");
		fireEvent.click(screen.getByRole("button", { name: action }));
		await expect(blocked).resolves.toBe(blocks);
		expect(cloudFileSave).toHaveBeenCalledTimes(action === "Save" ? 1 : 0);
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	});

	it("keeps the session when saving before leaving fails", async () => {
		cloudFileSave.mockResolvedValueOnce({ summary: "Could not save. The file changed.", retryable: false });
		editCloudFile();
		let blocked!: Promise<boolean>;
		act(() => { blocked = Promise.resolve(routeBlockerState.files!.shouldBlockFn(leaving)); });
		fireEvent.click(await screen.findByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save.");
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await expect(blocked).resolves.toBe(true);
		expect(screen.getByTestId("cloud-file-workspace")).toBeInTheDocument();
	});

	it("retries Save all after a partial failure without saving the already-saved file again", async () => {
		cloudFileSave.mockReset();
		cloudFileSave.mockImplementation(async (path?: string) => (path?.includes("other") && cloudFileSave.mock.calls.filter(([called]) => called === path).length === 1
			? { summary: "Could not save. The file changed.", retryable: false }
			: true));
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		fireEvent.click(screen.getAllByRole("button", { name: "edit cloud file" })[0]);
		fireEvent.click(screen.getByRole("button", { name: "open other cloud file" }));
		fireEvent.click(screen.getAllByRole("button", { name: "edit cloud file" })[1]);
		let blocked!: Promise<boolean>;
		act(() => { blocked = Promise.resolve(routeBlockerState.files!.shouldBlockFn(leaving)); });
		expect(await screen.findByRole("dialog", { name: "Save changes before leaving?" })).toHaveTextContent("2 files have unsaved changes.");
		fireEvent.click(screen.getByRole("button", { name: "Save all" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save.");
		const savedPaths = () => cloudFileSave.mock.calls.map(([path]) => path);
		expect(savedPaths()).toHaveLength(2);
		const [first, second] = savedPaths();
		fireEvent.click(screen.getByRole("button", { name: "Save all" }));
		await expect(blocked).resolves.toBe(false);
		// The first file saved once; only the one that failed was tried again.
		expect(savedPaths()).toEqual([first, second, second]);
		cloudFileSave.mockReset();
		cloudFileSave.mockResolvedValue(true);
	});

	it("does not ask for navigation that stays on the session, or with no edits", async () => {
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);
		expect(routeBlockerState.files).toMatchObject({ disabled: true });
		expect(routeBlockerState.files!.enableBeforeUnload()).toBe(false);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		fireEvent.click(screen.getByRole("button", { name: "edit cloud file" }));
		await expect(Promise.resolve(routeBlockerState.files!.shouldBlockFn({ current: leaving.current, next: leaving.current }))).resolves.toBe(false);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("tells the main process about edited Cloud files, so quitting or closing the window asks", async () => {
		const publishRisk = vi.spyOn(window.ao!.app, "setChatDraftRisk");
		editCloudFile();
		await waitFor(() => expect(publishRisk).toHaveBeenLastCalledWith(["unsaved-files"], expect.objectContaining({
			title: "Unsaved file changes",
			detail: expect.stringContaining("Stay to save them first"),
		})));
		publishRisk.mockRestore();
	});

	it.each([["Discard", true], ["Cancel", false]] as const)("offers Save, Discard or Cancel on ⌘Q with an edited Cloud file: %s quits=%s", async (action, quits) => {
		const publishRisk = vi.spyOn(window.ao!.app, "setChatDraftRisk");
		editCloudFile();
		const guard = unsavedFileQuitGuard();
		expect(guard).not.toBeNull();
		let quit!: Promise<boolean>;
		act(() => { quit = guard!(); });
		expect(await screen.findByRole("dialog", { name: "Save changes before quitting?" })).toBeInTheDocument();
		publishRisk.mockClear();
		fireEvent.click(screen.getByRole("button", { name: action }));
		await expect(quit).resolves.toBe(quits);
		// A discarded file must not make the main process ask a second time.
		if (quits) {
			expect(publishRisk).toHaveBeenCalledWith([], expect.anything());
			expect(routeBlockerState.files!.enableBeforeUnload()).toBe(false);
		} else {
			expect(screen.getByTestId("cloud-file-workspace")).toBeInTheDocument();
		}
		publishRisk.mockRestore();
	});

	it.each(["quit", "leave"] as const)("keeps the %s question when ⌘W tries to close the edited file under it", async (intent) => {
		editCloudFile();
		let answer!: Promise<boolean>;
		act(() => {
			answer = intent === "quit" ? unsavedFileQuitGuard()!() : Promise.resolve(routeBlockerState.files!.shouldBlockFn(leaving));
		});
		const title = intent === "quit" ? "Save changes before quitting?" : "Save changes before leaving?";
		expect(await screen.findByRole("dialog", { name: title })).toBeInTheDocument();
		// ⌘W reaches the active file tab's close even with the dialog open.
		fireEvent.click(screen.getByRole("button", { name: "Close cloud.ts", hidden: true }));
		expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		// The question still answers: quitting is refused, leaving stays blocked.
		await expect(answer).resolves.toBe(intent === "leave");
		expect(screen.getByTestId("cloud-file-workspace")).toBeInTheDocument();
	});

	it("drops the ⌘Q guard once the edits are gone", async () => {
		const view = editCloudFile();
		expect(unsavedFileQuitGuard()).not.toBeNull();
		view.unmount();
		expect(unsavedFileQuitGuard()).toBeNull();
	});

	it("keeps each open Cloud file's view mounted behind the others, as local file tabs do", () => {
		workerSession("sess-1").cloud = { orgId: "cloud-org", sandboxProvider: "docker" };
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		const first = screen.getByTestId("cloud-file-workspace");
		fireEvent.click(screen.getByRole("button", { name: "open other cloud file" }));

		expect(screen.getByRole("tab", { name: "other.ts" })).toHaveAttribute("aria-selected", "true");
		const views = screen.getAllByTestId("cloud-file-workspace");
		expect(views.map((view) => view.textContent)).toEqual(["src/cloud.ts", "src/other.ts"]);
		// The first file is hidden, not unmounted, so it keeps its mode, scroll and edit.
		expect(views[0]).toBe(first);
		expect(first.closest("[inert]")).not.toBeNull();
		expect(views[1].closest("[inert]")).toBeNull();

		fireEvent.click(screen.getByRole("tab", { name: "cloud.ts" }));
		expect(screen.getAllByTestId("cloud-file-workspace")[0]).toBe(first);
		expect(first.closest("[inert]")).toBeNull();
	});

	it("opens a selected tree file in a center tab while retaining the right-side tree", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "select src/App.tsx" }));

		expect(screen.getByRole("tab", { name: "App.tsx" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByTestId("session-file-workspace")).toHaveTextContent("src/App.tsx");
		expect(screen.getByTestId("session-file-workspace")).toHaveAttribute("data-mode", "file");
		expect(within(screen.getByTestId("panel-inspector")).getByText("file tree")).toBeInTheDocument();
		expect(screen.getByText("terminal center")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "select agent tab" }));
		expect(screen.getByTestId("session-file-workspace").closest("[inert]")).not.toBeNull();
		expect(screen.getByRole("tab", { name: "App.tsx" })).toHaveAttribute("aria-selected", "false");
	});

 it("keeps a workspace file mounted when opening the same path from a historical source",()=>{
  act(()=>useUiStore.getState().setInspectorOpen("sess-1",true));
  render(<SessionView sessionId="sess-1"/>);
  fireEvent.click(screen.getByRole("button",{name:"open files"}));
  fireEvent.click(screen.getByRole("button",{name:"select src/App.tsx"}));
  const livePane=screen.getByTestId("session-file-workspace");
  fireEvent.click(screen.getByRole("button",{name:"open historical src/App.tsx"}));
  expect(screen.getByRole("tab",{name:"App.tsx · feature · aaaaaaa"})).toHaveAttribute("aria-selected","true");
  expect(screen.getByRole("tab",{name:"App.tsx"})).toHaveAttribute("aria-selected","false");
  expect(livePane).toBeInTheDocument();expect(livePane.closest("[inert]")).not.toBeNull();
  fireEvent.click(screen.getByRole("tab",{name:"App.tsx"}));
  expect(livePane.closest("[inert]")).toBeNull();
  expect(screen.getAllByTestId("session-file-workspace")).toHaveLength(2);
 });

	it("toggles the header whole-file feedback composer on repeat", async () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "select src/App.tsx" }));
		fireEvent.click(screen.getByRole("button", { name: "header feedback" }));
		await userEvent.type(screen.getByRole("textbox", { name: "feedback draft" }), "keep this draft");

		fireEvent.click(screen.getByRole("button", { name: "header feedback" }));

		expect(screen.queryByRole("textbox", { name: "feedback draft" })).not.toBeInTheDocument();
	});

	it("applies the Files split preference to a diff opened in the center", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(screen.getByRole("button", { name: "open diff src/App.tsx in center" }));
		expect(screen.getByTestId("session-file-workspace")).toHaveAttribute("data-mode", "diff");
		expect(screen.getByTestId("session-file-workspace")).toHaveAttribute("data-split", "false");

		fireEvent.click(screen.getByRole("button", { name: "use split diff" }));
		expect(screen.getByTestId("session-file-workspace")).toHaveAttribute("data-split", "true");
	});

	it("opens a review file target directly in center without opening Files", async () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByText("view review file"));

		await screen.findByTestId("session-file-workspace");
		expect(screen.getByRole("tab", { name: "panel.tsx" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByTestId("session-file-workspace")).toHaveTextContent("src/panel.tsx");
		expect(screen.getByTestId("session-file-workspace")).toHaveAttribute("data-mode", "diff");
		expect(screen.getByText("terminal center")).toBeInTheDocument();
		expect(inspectorOpen("sess-1")).toBe(false);
		expect(screen.queryByRole("button", { name: "files center" })).not.toBeInTheDocument();
	});

	it("opens an initial Command-K file request directly in the center", async () => {
		reviewGetMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/workspace/manifest") {
				return {
					data: {
						sessionId: "sess-1",
						files: [{ path: "src/from-command.ts", status: "added", additions: 1, deletions: 0, binary: false, size: 10 }],
						truncated: false,
						sections: { staged: [], unstaged: [], untracked: [], committed: [] },
						commits: [],
						summary: { files: 1, additions: 1, deletions: 0 },
					},
					error: undefined,
				};
			}
			return { data: { reviewerHandleId: "", reviews: [], runs: [] }, error: undefined };
		});
		act(() => useUiStore.getState().requestWorkspaceFileOpen("sess-1", "src/from-command.ts"));

		render(<SessionView sessionId="sess-1" />);

		const workspace = await screen.findByTestId("session-file-workspace");
		expect(workspace).toHaveTextContent("src/from-command.ts");
		expect(screen.getByRole("tab", { name: "from-command.ts" })).toHaveAttribute("aria-selected", "true");
		expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("summary");
	});

	it("opens a requested markdown artifact in the Artifacts view", () => {
		const worker = workspaces[0].sessions[0];
		worker.artifactFiles = [{ kind: "markdown", name: "report.md", path: "out/report.md", size: 10, updatedAt: "2026-06-10T00:00:00Z" }];
		try {
			act(() => useUiStore.getState().requestWorkspaceFileOpen("sess-1", "out/report.md", undefined, "artifact"));

			render(<SessionView sessionId="sess-1" />);

			expect(screen.getByText("selected out/report.md")).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
			expect(inspectorOpen("sess-1")).toBe(true);
			expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("opens a requested HTML artifact in the Artifacts tab", async () => {
		const worker = workspaces[0].sessions[0];
		const previewUrl = "http://ao-preview-artifact.abc.localhost:3001/report.html";
		worker.artifactFiles = [{ kind: "html", name: "report.html", path: "report.html", previewUrl, size: 10, updatedAt: "2026-06-10T00:00:00Z" }];
		try {
			act(() => useUiStore.getState().requestWorkspaceFileOpen("sess-1", "report.html", undefined, "artifact"));

			render(<SessionView sessionId="sess-1" />);

			expect(screen.getByText("selected report.html")).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.view).toBe("artifacts");
			expect(chatViewPostMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", expect.anything());
			expect(inspectorOpen("sess-1")).toBe(true);
			expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
		} finally {
			delete worker.artifactFiles;
		}
	});

	it("opens a remote host's requested artifact only when the request names that host", () => {
		// A chat's artifact row on a remote host asks with the host, as the view's key needs.
		const worker = workerSession("sess-1");
		const uiKey = sessionUiKey("sess-1", "box-a");
		worker.artifactFiles = [{ kind: "html", name: "report.html", path: "report.html", size: 10, updatedAt: "2026-06-10T00:00:00Z" }];
		workspaceQueryState.isStale = false;
		try {
			render(<SessionView hostId="box-a" sessionId="sess-1" />);
			// Without the host, the request names a local session of the same id, not this view.
			act(() => useUiStore.getState().requestWorkspaceFileOpen("sess-1", "report.html", undefined, "artifact"));
			expect(useUiStore.getState().inspectorSessions[uiKey]?.view).not.toBe("artifacts");
			expect(useUiStore.getState().workspaceFileOpenRequest).not.toBeNull();

			act(() => useUiStore.getState().requestWorkspaceFileOpen("sess-1", "report.html", "box-a", "artifact"));
			expect(screen.getByText("selected report.html")).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions[uiKey]?.view).toBe("artifacts");
			expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
		} finally {
			delete worker.artifactFiles;
		}
	});

	it.each([
		["direct HTML file", "direct.html"],
		["render saved as an artifact", "renders/chart.html"],
	])("opens an orchestrator %s from its artifact link", (_source, path) => {
		const orchestrator = workerSession("sess-orch");
		orchestrator.artifactFiles = [{ kind: "html", name: path.split("/").at(-1)!, path, size: 10, updatedAt: "2026-06-10T00:00:00Z" }];
		try {
			act(() => useUiStore.getState().requestWorkspaceFileOpen("sess-orch", path, undefined, "artifact"));

			render(<SessionView sessionId="sess-orch" />);

			expect(screen.getByText(`selected ${path}`)).toBeInTheDocument();
			expect(useUiStore.getState().inspectorSessions["sess-orch"]?.view).toBe("artifacts");
			expect(inspectorOpen("sess-orch")).toBe(true);
			expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
		} finally {
			delete orchestrator.artifactFiles;
		}
	});

	it("resolves a basename against workspace files before opening on a cold cache", async () => {
		reviewGetMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/workspace/manifest") {
				return {
					data: {
						sessionId: "sess-1",
						files: [
							{
								path: "docs/notes.txt",
								status: "added",
								additions: 1,
								deletions: 0,
								binary: false,
								size: 10,
							},
						],
						truncated: false,
						sections: { staged: [], unstaged: [], untracked: [], committed: [] },
						commits: [],
						summary: { files: 1, additions: 1, deletions: 0 },
					},
					error: undefined,
				};
			}
			return { data: { reviewerHandleId: "", reviews: [], runs: [] }, error: undefined };
		});

		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "view review basename" }));

		await screen.findByTestId("session-file-workspace");
		expect(screen.getByTestId("session-file-workspace")).toHaveTextContent("docs/notes.txt");
		expect(screen.getByTestId("session-file-workspace")).toHaveAttribute("data-mode", "diff");
	});

	it("resolves a chat basename against workspace files before opening on a cold cache", async () => {
		workspaces[0].sessions[0].mode = "chat";
		reviewGetMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/workspace/manifest") {
				return {
					data: {
						sessionId: "sess-1",
						files: [
							{
								path: "docs/notes.txt",
								status: "added",
								additions: 1,
								deletions: 0,
								binary: false,
								size: 10,
							},
						],
						truncated: false,
						sections: { staged: [], unstaged: [], untracked: [], committed: [] },
						commits: [],
						summary: { files: 1, additions: 1, deletions: 0 },
					},
					error: undefined,
				};
			}
			return { data: { reviewerHandleId: "", reviews: [], runs: [] }, error: undefined };
		});

		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open chat basename" }));

		await screen.findByTestId("session-file-workspace");
		expect(screen.getByTestId("session-file-workspace")).toHaveTextContent("docs/notes.txt");
		expect(screen.getByTestId("session-file-workspace")).toHaveAttribute("data-line", "120");
		expect(inspectorOpen("sess-1")).toBe(false);
	});

	it("reports a Cloud orchestrator's chat read only while no startup or error screen covers it", async () => {
		const session: WorkspaceSession = { ...workerSession("sess-1"), workspaceId: "cloud-project", kind: "orchestrator", mode: "chat", runtimeConnected: false,
			cloud: { orgId: "cloud-org", sandboxProvider: "coder", desiredState: "running", observedState: "running" } };
		workspaceQueryState.data = [...workspaces, { id: "cloud-project", name: "Cloud project", kind: "cloud", path: "", sessions: [session] }];
		const view = render(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		const reports = () => screen.getByTestId("cloud-chat-surface").getAttribute("data-reports-read");
		expect(screen.getByTestId("cloud-session-loader-screen")).toBeInTheDocument();
		expect(reports()).toBe("false");

		session.runtimeConnected = true;
		view.rerender(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		await waitFor(() => expect(screen.queryByTestId("cloud-session-loader-screen")).not.toBeInTheDocument());
		expect(reports()).toBe("true");

		session.runtimeConnected = false;
		session.cloud = { ...session.cloud!, runtimeState: "terminated", observedState: "terminated" };
		view.rerender(<SessionView cloudOrgId="cloud-org" projectId="cloud-project" sessionId="sess-1" />);
		expect(screen.getByTestId("cloud-session-startup-error")).toBeInTheDocument();
		expect(reports()).toBe("false");
	});

	it("does not carry a maximized Files view into the next session", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		act(() => useUiStore.getState().setInspectorOpen("sess-2", true));
		const view = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(within(screen.getByTestId("panel-inspector")).getByRole("button", { name: "files rail" }));
		expect(document.querySelector(".files-popout-overlay")).not.toBeNull();

		view.rerender(<SessionView sessionId="sess-2" />);

		expect(document.querySelector(".files-popout-overlay")).toBeNull();
	});

	it("maximizes files over the whole app window and returns to the rail", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(within(screen.getByTestId("panel-inspector")).getByRole("button", { name: "files rail" }));

		expect(screen.getByRole("button", { name: "files center" })).toBeInTheDocument();
		const overlay = document.querySelector(".files-popout-overlay");
		expect(overlay).toHaveClass("files-popout-overlay--mac-windowed");
		expect(overlay?.parentElement).toBe(document.body);
		// Same chrome as the maximized browser: the filter sits in the titlebar
		// band, outside the inset frame that holds the explorer.
		const titlebar = screen.getByTestId("files-popout-topbar");
		const frame = overlay?.querySelector(".files-popout-frame");
		expect(titlebar).toHaveClass("files-popout-titlebar--mac-windowed");
		expect(within(titlebar).getByRole("textbox", { name: "files filter" })).toBeInTheDocument();
		expect(frame).toContainElement(screen.getByRole("button", { name: "files center" }));
		expect(frame).not.toContainElement(titlebar);
		expect(screen.getByText("terminal center")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "files center" }));
		expect(screen.queryByRole("button", { name: "files center" })).not.toBeInTheDocument();
		expect(
			within(screen.getByTestId("panel-inspector")).getByRole("button", { name: "files rail" }),
		).toBeInTheDocument();
		expect(screen.getByText("terminal center")).toBeInTheDocument();
	});

	it("does not reserve the traffic-light band for maximized files during native macOS fullscreen", () => {
		nativeFullScreenMock.mockReturnValue(true);
		act(() => useUiStore.getState().setInspectorOpen("sess-1", true));
		render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(within(screen.getByTestId("panel-inspector")).getByRole("button", { name: "files rail" }));

		expect(document.querySelector(".files-popout-overlay")).not.toHaveClass("files-popout-overlay--mac-windowed");
		expect(screen.getByTestId("files-popout-topbar")).not.toHaveClass("files-popout-titlebar--mac-windowed");
	});

	it("reveals Browser for a new live preview target in the viewed session", () => {
		const worker = workerSession("sess-1");
		const { rerender } = render(<SessionView sessionId="sess-1" />);

		worker.previewUrl = "http://localhost:5173/";
		worker.previewRevision = 1;
		rerender(<SessionView sessionId="sess-1" />);

		expect(screen.getByText("terminal center")).toBeInTheDocument();
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		expect(browserUnseen("sess-1")).toBe(false);
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("opens a collapsed inspector on Browser when a new live preview arrives", () => {
		const worker = workerSession("sess-1");
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		const { rerender } = render(<SessionView sessionId="sess-1" />);

		worker.previewUrl = "http://localhost:5173/";
		worker.previewRevision = 1;
		rerender(<SessionView sessionId="sess-1" />);

		expect(inspectorOpen("sess-1")).toBe(true);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		expect(browserUnseen("sess-1")).toBe(false);
	});

	it("keeps Summary on session entry and reveals Browser only for later preview work", () => {
		const secondWorker = workerSession("sess-2");
		secondWorker.previewUrl = "http://localhost:5173/";
		secondWorker.previewRevision = 1;

		const { rerender } = render(<SessionView sessionId="sess-1" />);

		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
		expect(screen.getByTestId("panel-inspector")).not.toHaveAttribute("inert");
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");

		rerender(<SessionView sessionId="sess-2" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-2")).toBe(false);

		secondWorker.previewRevision = 2;
		rerender(<SessionView sessionId="sess-2" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		expect(browserUnseen("sess-2")).toBe(false);
	});

	it.each([false, true])("keeps the empty Browser selected after its final tab closes (popped out: %s)", (poppedOut) => {
		let tabsListener: ((state: BrowserTabsState) => void) | undefined;
		vi.spyOn(window.ao!.browser, "onTabsState").mockImplementation((listener) => {
			tabsListener = listener;
			return () => undefined;
		});
		browserViewState.url = "https://example.test/";
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		act(() => useUiStore.getState().setInspectorView("sess-1", "browser"));
		if (poppedOut) fireEvent.click(screen.getByRole("button", { name: "pop browser" }));
		act(() => {
			browserViewState.url = "";
			browserViewState.tabCount = 0;
			tabsListener?.({ viewId: "browser:sess-1", activeTabId: "", tabs: [], change: { kind: "closed", tabId: "t1" } });
		});
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		if (poppedOut) expect(screen.getByRole("button", { name: "browser center" })).toBeInTheDocument();
		vi.mocked(window.ao!.browser.onTabsState).mockRestore();
	});

	it.each(["open", "tab-new"])("reveals Browser once for explicit %s commands", (action) => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		browserViewState.agentBrowserActive = true;
		browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action, phase: "started", commandId: "command-1", startObserved: true };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		expect(browserUnseen("sess-1")).toBe(false);

		// The same start event remains in the hook when the user closes Browser.
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		expect(inspectorOpen("sess-1")).toBe(false);
		browserViewState.agentBrowserActivity = { ...browserViewState.agentBrowserActivity, active: false, phase: "finished" };
		// Another command can keep the aggregate active flag true at completion.
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorOpen("sess-1")).toBe(false);

		browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action, phase: "started", commandId: "command-2", startObserved: true };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it.each(["snapshot", "click", "fill", "act", "errors", "tab-select"])("only badges Browser for passive %s commands", (action) => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		browserViewState.agentBrowserActive = true;
		browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action, phase: "started", commandId: "passive-1", startObserved: true };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-1")).toBe(true);
	});

	it("reveals Browser when tab-select carries reveal", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		browserViewState.agentBrowserActive = true;
		browserViewState.agentBrowserActivity = {
			viewId: "browser:sess-1",
			active: true,
			action: "tab-select",
			phase: "started",
			commandId: "show-tab-1",
			reveal: true,
			startObserved: true,
		};
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		expect(browserUnseen("sess-1")).toBe(false);
	});

	it("reveals a fast open command even when React only renders its finished event", () => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: false, action: "open", phase: "finished", commandId: "fast-1", startObserved: true };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		act(() => useUiStore.getState().setInspectorView("sess-1", "summary"));
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
	});

	it("reveals Browser once per user message for browser_run", () => {
		const worker = workerSession("sess-1");
		worker.lastUserMessageAt = "2026-06-10T00:00:00Z";
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		const run = (commandId: string) => {
			browserViewState.agentBrowserActive = true;
			browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action: "run", phase: "started", commandId, startObserved: true };
			rerender(<SessionView sessionId="sess-1" />);
		};
		run("run-1");
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");

		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		run("run-2");
		expect(inspectorOpen("sess-1")).toBe(false);
		expect(browserUnseen("sess-1")).toBe(true);

		worker.lastUserMessageAt = "2026-06-10T00:01:00Z";
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorOpen("sess-1")).toBe(false);
		run("run-3");
		expect(inspectorOpen("sess-1")).toBe(true);
	});

	it("keeps Browser closed for the same message's browser_run after visiting another session or page", () => {
		workerSession("sess-1").lastUserMessageAt = "2026-06-10T00:02:00Z";
		let view = render(<SessionView sessionId="sess-1" />);
		const run = (commandId: string) => {
			browserViewState.agentBrowserActive = true;
			browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action: "run", phase: "started", commandId, startObserved: true };
			view.rerender(<SessionView sessionId="sess-1" />);
		};
		run("run-1");
		expect(inspectorOpen("sess-1")).toBe(true);
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));

		view.rerender(<SessionView sessionId="sess-2" />);
		run("run-2");
		expect(inspectorOpen("sess-1")).toBe(false);

		view.unmount();
		view = render(<SessionView sessionId="sess-1" />);
		run("run-3");
		expect(inspectorOpen("sess-1")).toBe(false);
	});

	it("opens Browser on entering a session whose agent is mid-task in it, once per user message", () => {
		const worker = workerSession("sess-1");
		worker.lastUserMessageAt = "2026-06-10T00:03:00Z";
		const enter = () => {
			browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: false, action: "entered", turnTabId: "t1", startObserved: false };
			return render(<SessionView sessionId="sess-1" />);
		};
		let view = enter();
		expect(inspectorOpen("sess-1")).toBe(true);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");

		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		view.unmount();
		view = enter();
		expect(inspectorOpen("sess-1")).toBe(false);

		// A new message alone opens nothing; the agent has not used the browser for it.
		worker.lastUserMessageAt = "2026-06-10T00:04:00Z";
		view.rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorOpen("sess-1")).toBe(false);

		view.unmount();
		enter();
		expect(inspectorOpen("sess-1")).toBe(true);
	});

	it("only badges Browser for a browser_run that started before the user switched in", () => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		browserViewState.agentBrowserActive = true;
		browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action: "run", phase: "started", commandId: "run-1", startObserved: false };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-1")).toBe(true);
	});

	it("does not reveal an open command that started before the user switched in", () => {
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		browserViewState.agentBrowserActive = true;
		browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action: "open", phase: "finished", commandId: "before-switch-1", startObserved: false };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorOpen("sess-1")).toBe(false);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-1")).toBe(true);
	});

	it("does not reveal for an explicit browser command from another view", () => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		browserViewState.agentBrowserActive = true;
		browserViewState.agentBrowserActivity = { viewId: "browser:sess-2", active: true, action: "open", phase: "started", commandId: "background-1", startObserved: true };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("keeps the foreground view when a background session previews, and baselines that target on entry", () => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		workerSession("sess-2").previewUrl = "http://localhost:5173/";
		workerSession("sess-2").previewRevision = 1;
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		rerender(<SessionView sessionId="sess-2" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("dismisses maximized Files when an explicit preview reveals Browser", () => {
		const worker = workerSession("sess-1");
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		fireEvent.click(within(screen.getByTestId("panel-inspector")).getByRole("button", { name: "files rail" }));
		expect(document.querySelector(".files-popout-overlay")).toBeInTheDocument();
		worker.previewUrl = "http://localhost:5173/";
		worker.previewRevision = 1;
		rerender(<SessionView sessionId="sess-1" />);
		expect(document.querySelector(".files-popout-overlay")).not.toBeInTheDocument();
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
	});

	// Regression: the session-entry effect that defaults a brand-new session to
	// Summary tracked only the single most-recently-initialized session ID, so
	// re-entering ANY session that was not the immediately preceding one looked
	// identical to a first-ever visit and forced it back to Summary — silently
	// discarding whatever tab (Files, Browser) the user had left it on.
	it("remembers the tab a session was left on when returning to it after visiting another session", () => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		expect(inspectorButton()).toHaveAttribute("data-view", "files");

		rerender(<SessionView sessionId="sess-2" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");

		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "files");
	});

	// Regression: the "initialized" marker used to live in a component-local
	// ref, which is recreated whenever SessionView unmounts. Remounting an
	// already-visited session (e.g. across a route transition) then looked
	// identical to a first-ever visit and forced the tab back to Summary. The
	// marker now lives in the ui-store's persisted inspectorSessions state, so
	// it survives unmount/remount, not just re-renders of one mounted instance.
	it("remembers the tab a session was left on after unmounting and remounting the view", () => {
		const view = render(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");

		fireEvent.click(screen.getByRole("button", { name: "open files" }));
		expect(inspectorButton()).toHaveAttribute("data-view", "files");

		view.unmount();

		render(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "files");
	});

	it("keeps Summary selected when preview content arrives with the async workspace response", () => {
		const secondWorker = workerSession("sess-2");
		secondWorker.previewUrl = "http://localhost:5173/";
		secondWorker.previewRevision = 1;
		workspaceQueryState.data = undefined;
		workspaceQueryState.isLoading = true;

		const { rerender } = render(<SessionView sessionId="sess-2" />);

		workspaceQueryState.data = workspaces;
		workspaceQueryState.isLoading = false;
		rerender(<SessionView sessionId="sess-2" />);

		expect(inspectorOpen("sess-2")).toBe(true);
		expect(screen.getByTestId("panel-inspector")).not.toHaveAttribute("inert");
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-2")).toBe(false);
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
	});

	it("glows for agent browser activity after the user leaves Browser", () => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);

		browserViewState.url = "http://localhost:4173/";
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");

		act(() => useUiStore.getState().setInspectorView("sess-1", "browser"));

		browserViewState.agentBrowserActive = true;
		rerender(<SessionView sessionId="sess-1" />);
		expect(browserUnseen("sess-1")).toBe(false);

		// Switching away during an already-running command must still mark the
		// Browser as unseen; it should not wait for another command transition.
		act(() => useUiStore.getState().setInspectorView("sess-1", "summary"));

		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-1")).toBe(true);
	});

	it("does not glow for preview or agent activity while Browser is visible as a popout", () => {
		const worker = workerSession("sess-1");
		worker.previewUrl = "http://localhost:4173/";
		worker.previewRevision = 1;
		const { rerender } = render(<SessionView sessionId="sess-1" />);

		fireEvent.click(screen.getByRole("button", { name: "pop browser" }));
		expect(screen.getByRole("button", { name: "browser center" })).toBeInTheDocument();
		act(() => useUiStore.getState().setInspectorOpen("sess-1", false));

		worker.previewRevision = 2;
		browserViewState.agentBrowserActive = true;
		rerender(<SessionView sessionId="sess-1" />);

		expect(browserUnseen("sess-1")).toBe(false);
	});

	it("does not let a previous session's popout consume the destination session's preview glow", () => {
		const secondWorker = workerSession("sess-2");
		secondWorker.previewUrl = "http://localhost:4173/";
		secondWorker.previewRevision = 2;
		act(() => {
			useUiStore.setState({
				inspectorSessions: {
					"sess-1": { isOpen: true, view: "summary" },
					"sess-2": {
						isOpen: true,
						view: "summary",
						browserContentRevealed: true,
					},
				},
			});
		});
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		fireEvent.click(screen.getByRole("button", { name: "pop browser" }));
		expect(screen.getByRole("button", { name: "browser center" })).toBeInTheDocument();

		rerender(<SessionView sessionId="sess-2" />);

		expect(browserUnseen("sess-2")).toBe(false);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
	});

	it("does not open Browser when `ao preview clear` removes the target", () => {
		const worker = workerSession("sess-1");
		const { rerender } = render(<SessionView sessionId="sess-1" />);

		worker.previewUrl = "http://localhost:5173/";
		worker.previewRevision = 1;
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		expect(browserUnseen("sess-1")).toBe(false);

		act(() => {
			useUiStore.getState().setInspectorView("sess-1", "summary");
			useUiStore.getState().setInspectorOpen("sess-1", false);
		});

		worker.previewUrl = undefined;
		worker.previewRevision = 2;
		rerender(<SessionView sessionId="sess-1" />);

		expect(inspectorOpen("sess-1")).toBe(false);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-1")).toBe(false);

		worker.previewUrl = "http://localhost:3000/";
		worker.previewRevision = 3;
		rerender(<SessionView sessionId="sess-1" />);

		expect(inspectorOpen("sess-1")).toBe(true);
		expect(inspectorButton()).toHaveAttribute("data-view", "browser");
		expect(browserUnseen("sess-1")).toBe(false);
	});

	// Regression: a terminated session's `previewUrl` is a stale DB fact —
	// useBrowserView suppresses and destroys the live preview for terminated
	// sessions, so it must not count as active Browser content.
	it("keeps Summary selected for a terminated session with a stale previewUrl", () => {
		const worker = workerSession("sess-1");
		worker.status = "merged";
		worker.isTerminated = true;
		worker.previewUrl = "http://localhost:5173/";
		worker.previewRevision = 1;

		render(<SessionView sessionId="sess-1" />);

		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.browserContentRevealed).toBeFalsy();
	});

	it("does not reveal or badge new previews and open commands on a terminated session", () => {
		const worker = workerSession("sess-1");
		worker.isTerminated = true;
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		worker.previewUrl = "http://localhost:5173/";
		worker.previewRevision = 1;
		browserViewState.agentBrowserActive = true;
		browserViewState.agentBrowserActivity = { viewId: "browser:sess-1", active: true, action: "open", phase: "started", commandId: "terminated-1", startObserved: true };
		rerender(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");
		expect(browserUnseen("sess-1")).toBe(false);
	});

	// Regression: agent-browser commands (fill, click, snapshot, …) are real
	// activity even on an empty target that has not navigated anywhere yet.
	// Gating the glow on hasBrowserContent/browserContentRevealed meant a
	// command run before any page loaded never surfaced as unseen.
	it("glows for agent browser activity even before any browser content has loaded", () => {
		const { rerender } = render(<SessionView sessionId="sess-1" />);
		expect(inspectorButton()).toHaveAttribute("data-view", "summary");

		browserViewState.agentBrowserActive = true;
		rerender(<SessionView sessionId="sess-1" />);

		expect(browserUnseen("sess-1")).toBe(true);

		// An explicit clear still resets unseen activity when the target was
		// already empty, so only previewRevision changes.
		browserViewState.agentBrowserActive = false;
		workerSession("sess-1").previewRevision = 1;
		rerender(<SessionView sessionId="sess-1" />);
		expect(browserUnseen("sess-1")).toBe(false);
	});

	it("defers SessionInspector mount past frame 1 for a freshly provisioning session while keeping the rail container intact", async () => {
		const worker = workerSession("sess-1");
		worker.provisionState = "provisioning";
		const frames: FrameRequestCallback[] = [];
		const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			render(<SessionView sessionId="sess-1" />);

			expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
			expect(screen.queryByText("pop browser")).not.toBeInTheDocument();

			act(() => {
				for (const cb of frames.splice(0)) cb(16);
			});
			expect(screen.getByText("pop browser")).toBeInTheDocument();
		} finally {
			raf.mockRestore();
			caf.mockRestore();
		}
	});

	it("keeps SessionInspector mounted when closing the last docked panel while deferMount is still active", () => {
		const worker = workerSession("sess-1");
		worker.provisionState = "provisioning";
		const frames: FrameRequestCallback[] = [];
		const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			openPRTab("sess-1", panelTabId("reviews"));
			render(<SessionView sessionId="sess-1" />);
			expect(screen.getByText("pop browser")).toBeInTheDocument();

			act(() => resetPRTabs());
			expect(screen.getByText("pop browser")).toBeInTheDocument();
			expect(frames).toHaveLength(0);
		} finally {
			resetPRTabs();
			raf.mockRestore();
			caf.mockRestore();
		}
	});
});
