import { uiUsage } from "../lib/ui-usage-telemetry";
import * as telemetry from "../lib/telemetry";
import { toastMessageKey } from "../lib/toast-message-key";
import type { ToastArt } from "../components/ui/toast-art";
import { create } from "zustand";
import { aoBridge } from "../lib/bridge";
import { developerModeStorageKey, readStoredWindowTranslucency, windowTranslucencyStorageKey } from "../lib/window-translucency";
import { applyPointerCursor, pointerCursorStorageKey, readStoredPointerCursor } from "../lib/pointer-cursor";
import { sessionUiKey } from "../lib/hosts";
import { markCloudTried } from "../lib/cloud-tried";
import { skipIntroScreens } from "../lib/skip-intro-screens";
import type { ProjectSettingsSection as ProjectFormSection } from "../components/ProjectSettingsForm";
import type { TerminalTarget } from "../types/terminal";
import type { TerminalClickMode } from "../lib/terminal-mouse";
import type { WorkspaceSession } from "../types/workspace";
import type { NewTaskLink } from "../../shared/deep-links";
import type { LeaveShareTarget } from "../lib/leave-share";
import type { FilesSelection } from "../hooks/useSessionWorkspaceFiles";
import type { BackgroundTask } from "../hooks/useBackgroundTasks";
import {
	applyDocumentTheme,
	applyDocumentThemeStyle,
	isDocumentThemeStyle,
	readStoredThemePreference,
	readStoredThemeStyle,
	resolveTheme,
	runThemeTransition,
	systemTheme,
	themeStorageKey,
	themeStyleStorageKey,
	type Theme,
	type ThemePreference,
	type ThemeStyle,
} from "../lib/theme";

export type { Theme, ThemePreference, ThemeStyle } from "../lib/theme";
export { readStoredThemePreference, readStoredThemeStyle, resolveTheme } from "../lib/theme";

export type ChatSendKeyMode = "enter" | "mod-enter";
export type ChatFollowUpMode = "queue" | "steer";
/**
 * How a bot's chat is drawn: its replies in bubbles, or the full chat with every step.
 * A view of the same conversation; switching it never changes the session.
 */
export type BotChatStyle = "bubbles" | "full";

/** A bot's chat style: Bubbles unless the full chat was chosen for that bot. */
export function useBotChatStyle(botId: string): BotChatStyle {
	// Only this bot's value: a page redraws when its own style changes, not on other UI settings.
	return useUiStore((state) => state.botChatStyles[botId] ?? "bubbles");
}

export type GlobalSettingsSection =
	| "general"
	| "harness"
	| "connectors"
	| "teams"
	| "notifications"
	| "apiKeys"
	| "secrets"
	| "slack"
	| "billing"
	| "remoteHosts"
	| "coder"
	| "compute"
	| "mobile"
	| "shortcuts"
	| "browserProfiles"
	| "computerUse"
	| "dictation"
	| "diagnostics"
	| "storage"
	| "updates"
	| "help";

/** Project settings pages. */
export type ProjectSettingsSection = ProjectFormSection | "environment" | "secrets" | "slack" | "scripts" | "repositories" | "instructions" | "sharing";

/** Which failure a "Show diagnostics" shortcut is about: the job it produced,
 * if any, and the error the user saw. */
export type HarnessDiagnosticsRequest = { jobStartedAt?: string; error?: string };

export type SettingsModal =
	| {
			scope: "global";
			section?: GlobalSettingsSection;
			focusAgentId?: string;
			hostId?: string;
			/** Which Harness page view (local or cloud logins) to open. */
			harnessView?: "local" | "cloud";
			/** Start focusAgentId's login flow as soon as the Harness page can. */
			startLogin?: boolean;
			/** Turn Connect Mobile on as the page opens: the user asked to pair a phone. */
			startPairing?: boolean;
			/** Open the diagnostics of focusAgentId's failed install or update, ready to copy. */
			showDiagnostics?: HarnessDiagnosticsRequest;
			/** Visible label of one setting on the page to scroll to and highlight, e.g. a palette hit. */
			focusSetting?: string;
			/** Open Dictation on its Advanced models page. */
			showDictationModels?: boolean;
			/** Preserve the project form while global recovery settings is above it. */
			returnTo?: Extract<SettingsModal, { scope: "project" }>;
	}
	| {
			scope: "project";
			projectId: string;
			hostId?: string;
			/** Page to open on, so callers can deep-link a project setting. */
			section?: ProjectSettingsSection;
			cloudOrgId?: string;
	};

/** Worker detail view toggles — Changes (Git rail) is the default. */
export type WorkbenchTab = "changes" | "files" | "terminal";
/** A tab's id: a panel, one pull request's own tab (`pr:<url>`) one worker session's chat (`session:<id>`) or one subagent's (`subagent:<id>`), so several can be open at once. */
export type InspectorView = "summary" | "reviews" | "browser" | "desktop" | "device" | "sideChat" | "subagents" | "files" | "artifacts" | "canvas" | "task" | "pr" | "pullRequests" | "computerUse" | `pr:${string}` | `browser:${string}` | `sideChat:${string}` | `session:${string}` | `subagent:${string}`;

export function isBrowserInspectorView(view: InspectorView | undefined | null): boolean {
	return view === "browser" || Boolean(view?.startsWith("browser:"));
}

/**
 * A background task listed in the side panel's Background tasks tab. `task` is
 * the latest reading of it, kept after the task leaves the reading so the panel
 * still shows how it ended. `ended` marks a live task that left without a
 * reported outcome.
 */
export type BackgroundTaskTab = { task: BackgroundTask; ended?: boolean };

/** One run of a task: a rerun that fails again is a new failure. */
export const failedTaskKey = (task: BackgroundTask) => `${task.id}\n${task.runId ?? ""}`;

/**
 * How many finished tasks the Background tasks tab keeps. The daemon remembers
 * about this many tasks' commands and output, so an older row would open to
 * nothing; running tasks and the open one always stay.
 */
export const FINISHED_TASK_TABS_KEPT = 32;

/**
 * Drops the oldest finished rows past the cap, and the failures seen on them.
 * Oldest means ended longest ago (a row with no end time counts as oldest),
 * then first seen. A row the latest reading still lists stays: dropping it
 * would only bring it back as new on the next poll, raising its failure again.
 */
function pruneTaskTabs(tabs: BackgroundTaskTab[], active: string | undefined, seenFailedTasks: string[] | undefined, listed: ReadonlySet<string>) {
	const finished = tabs.filter((tab) => tab.ended || (tab.task.state !== "running" && tab.task.state !== "paused"));
	if (finished.length <= FINISHED_TASK_TABS_KEPT) return { taskTabs: tabs, seenFailedTasks };
	const endedAt = (tab: BackgroundTaskTab) => {
		const at = tab.task.endedAt ? Date.parse(tab.task.endedAt) : Number.NaN;
		return Number.isNaN(at) ? -Infinity : at;
	};
	// Array.prototype.sort is stable, so equal end times keep first-seen order.
	const oldestFirst = finished.filter((tab) => tab.task.id !== active && !listed.has(tab.task.id))
		.sort((left, right) => endedAt(left) - endedAt(right) || 0);
	const dropped = new Set(oldestFirst.slice(0, finished.length - FINISHED_TASK_TABS_KEPT).map((tab) => tab.task.id));
	if (dropped.size === 0) return { taskTabs: tabs, seenFailedTasks };
	const taskTabs = tabs.filter((tab) => !dropped.has(tab.task.id));
	return {
		taskTabs,
		seenFailedTasks: seenFailedTasks?.filter((key) => !dropped.has(key.slice(0, key.indexOf("\n")))),
	};
}

export type InspectorSessionState = {
	isOpen: boolean;
	view: InspectorView;
	/** The tab shown while `view` is gone. Never saved, and dropped as soon as a tab is chosen. */
	fallbackView?: InspectorView;
	/** Open modular inspector tabs for this session, in order; Summary can be closed like the rest. */
	openTabs?: InspectorView[];
	/** The current non-empty browser content lifecycle has already been revealed. */
	browserContentRevealed?: boolean;
	/** Real browser activity occurred while Browser was not visible. */
	browserUnseen?: boolean;
	/** Whether the session's chat has subagents, so the inspector offers its Subagents tab; undefined until the chat knows. */
	subagentsAvailable?: boolean;
	/** An artifact was registered while the user was busy in the inspector. */
	artifactsUnseen?: boolean;
	/** The agent drew on the design canvas while Canvas was not visible. */
	canvasUnseen?: boolean;
	/** A computer-use step arrived while the Computer Use tab was not visible. */
	computerUseUnseen?: boolean;
	/** Files tab: review changed files directly. Defaults to true; false shows the full tree. */
	filesChangedOnly?: boolean;
	/** Files tab: the branch and changes under review, shared by the docked and maximized explorers. Unset follows the default. */
	filesSelection?: FilesSelection;
	/** Files: display mode picked per path in a centre tab, restored for the same open request after a remount. */
	fileDisplayModes?: Record<string, RememberedFileDisplayMode>;
	/** Artifacts: the view as it was left, put back when the tab or the session is shown again. In memory only, like the tab itself. */
	artifactsView?: RememberedArtifactsView;
	/** The session-entry defaulting (Summary tab, baseline browser reveal) has already run once for this session's lifetime. */
	initialized?: boolean;
	/** The background tasks the side panel lists, in the order first seen. In memory only: they go with the app. */
	taskTabs?: BackgroundTaskTab[];
	/** The task the Background tasks tab has open; unset shows the list. */
	activeTaskTab?: string;
	/** Failed task runs whose tab has been shown (`failedTaskKey`); the composer strip leaves them out. */
	seenFailedTasks?: string[];
};

export type FileDisplayMode = "diff" | "file" | "rendered";

export type RememberedFileDisplayMode = { mode: FileDisplayMode; requestKey: number };

/** Where a scrolled view was, in CSS pixels. */
export type ScrollPosition = { x: number; y: number };

/** The inspector's Artifacts view as it was left: the open file and how it was being viewed, or the list. */
export type RememberedArtifactsView = {
	/** The open file; null shows the list. */
	path: string | null;
	/** The file was asked for before the session listed it, so it still waits for the list. */
	awaited?: boolean;
	/** An HTML artifact showed its source rather than its page. */
	htmlSource?: boolean;
	/** The saved version being looked at in place of the live file. */
	previewVersion?: number;
	/** The viewer's zoom, 1 at fit. */
	zoom?: number;
	/** Where the open file, or the list, was scrolled. */
	scroll?: ScrollPosition;
	/** The last open request the view acted on, so coming back does not act on it again. */
	requestKey?: number;
};

export type GlobalToast = {
	title: string;
	body?: string;
	tone?: "info" | "error" | "success";
	placement?: "bottom-right" | "top-center" | "bottom-center";
	dismissible?: boolean;
	/** Zero keeps the toast visible until explicitly dismissed. */
	durationMs?: number;
	dedupeKey?: string;
	/** One button on the toast, such as Undo or Open; pressing it dismisses the toast unless `keepOpen`, for work the toast then reports on. */
	action?: { label: string; run: () => void; keepOpen?: boolean; busy?: boolean };
	/** Pressing the card itself runs this, then dismisses the toast. */
	onOpen?: () => void;
	/** Closing the card with × or a swipe runs this, such as reading the notification it announced. A timeout does not. */
	onDismiss?: () => void;
	/** The tile at the toast's start; defaults to the tone's mark. */
	art?: ToastArt;
	/** One line until hovered or focused: the body opens on hover or keyboard focus, and the action is the ✕. */
	compact?: boolean;
	nonce: number;
};

export type GlobalToastOptions = Pick<GlobalToast, "tone" | "placement" | "dismissible" | "durationMs" | "dedupeKey" | "action" | "onOpen" | "onDismiss" | "art" | "compact">;

export type WorkspaceFileOpenRequest = {
	sessionId: string;
	hostId?: string;
	path: string;
	/** "artifact" resolves `path` against the session's artifact files instead of its workspace. */
	source?: "artifact";
	/** 1-based line to reveal, e.g. a palette content hit. */
	line?: number;
	nonce: number;
};

/** Asks a local session's chat to scroll to one message, e.g. a palette chat hit. */
export type ChatMessageFocusRequest = {
	sessionId: string;
	messageId: string;
	/** The matched text, used to mark the passage inside the message. */
	text: string;
	/** Set when the message is in the session's reviewer chat for this review. */
	reviewId?: string;
	nonce: number;
};

/**
 * A chat whose agent refused its login, waiting while the user logs in from the
 * Agents page. A login that takes there closes the page; the chat then sends
 * its refused message again when that is safe, or says the user is in.
 */
export type LoginReturn = {
	cloud?: boolean;
	sessionId: string;
	agentId: string;
	/** The remote host whose login is being fixed; omitted for this computer. */
	hostId?: string;
	/**
	 * The account the session runs on, by id (the computer's own login is one
	 * too). A login to another account does not fix the session, so it does not
	 * count. Unknown for a remote host, whose accounts this app cannot read.
	 */
	accountId?: string;
	/**
	 * The account is still being read. A login that takes meanwhile is held until
	 * it is known, since only that account's login fixes the session.
	 */
	accountPending?: boolean;
	/** A login that took while the account was read, by the account it signed in. */
	heldLogin?: { accountId?: string };
	/** When the login took. */
	loggedInAt?: number;
	/** The chat has seen the login and sent nothing again: it says the user is in. */
	settled?: boolean;
	/**
	 * The refused message the chat saw the login for. A refusal of another one
	 * (the message sent again, refused once more) means the login did not fix it.
	 */
	turnId?: string;
};

/** What the archive modal shows. */
export type ArchiveModalRequest = {
	scope?: "workers" | "all";
	/** The project it starts scoped to; unset shows every project on the host. */
	projectId?: string;
	cloudProject?: boolean;
	hostId?: string;
	/** Prefills the search. */
	query?: string;
	/**
	 * Where focus goes once the modal closes: the board's button, the sidebar
	 * menu's trigger or row, or wherever Cmd+K was opened from. The dialog has
	 * no trigger of its own to return to.
	 */
	returnFocus?: HTMLElement | null;
	/** New for every request, so a request made while open retargets it. */
	nonce: number;
};

// Monotonic across closes, so a request is never mistaken for the last one.
let archiveModalNonce = 0;
let newTaskRequestNonce = 0;

const newTaskLinkStorageKey = "ao.newTask.link.v1";

function readStoredNewTaskLinks(): Record<string, NewTaskLink> {
	try {
		const links = JSON.parse(window.localStorage.getItem(newTaskLinkStorageKey) ?? "{}") as Record<string, NewTaskLink | null>;
		return Object.fromEntries(Object.entries(links).filter((entry): entry is [string, NewTaskLink] => typeof entry[1]?.prompt === "string"));
	} catch {
		return {};
	}
}

// Selection (which project/session is open) now lives in the URL — the router
// is the single source of truth, read via route params. This store holds only
// ephemeral UI: theme, sidebar collapse, command palette, per-session inspector
// state, and the active workbench tab within a session.
export type UiState = {
	workbenchTab: WorkbenchTab;
	/** The user's durable sidebar preference. */
	isSidebarOpen: boolean;
	/** Global Quick Details panel preference (open by default; paused on sessions with the right sidebar open). */
	isQuickDetailsOpen: boolean;
	inspectorSessions: Record<string, InspectorSessionState>;
	isCommandPaletteOpen: boolean;
	/** The new chat page has sent its first message and is waiting to hand off to the session. */
	newChatSending: boolean;
	startingStandaloneTitle?: string;
	settingsModal: SettingsModal | null;
	accountLogin: string | null;
	themePreference: ThemePreference;
	/** Resolved light/dark for React consumers; may track OS while preference is system. */
	resolvedTheme: Theme;
	/** Named color style theme (e.g. "catppuccin", "nord") — independent of light/dark mode. */
	themeStyle: ThemeStyle;
	/** When true, developer-only release controls are available. Default off. */
	developerMode: boolean;
	/** Experimental: connect to AO daemons on other machines. Default off. */
	remoteHosts: boolean;
	autoUpdateRemoteHosts: boolean;
	remoteHostsPageOpen: boolean;
	/** Updating a harness from the update notice also updates it on connected hosts that have it. Default off. */
	syncHarnessUpdates: boolean;
	/** Sends this computer's skills to every connected remote host. Default off. */
	shareSkillsWithRemoteHosts: boolean;
	/** Memory and CPU monitoring (card chips, memory light, Diagnostics page). Only takes effect in Developer mode. Default off. */
	diagnostics: boolean;
	/** Voice dictation in the chat composer and Settings; off is the kill switch. Default on. */
	dictation: boolean;
	/** Drag center tabs side by side into split panes. Only takes effect in Developer mode. Default off. */
	splitPanes: boolean;
	pointerCursor: boolean;
	legacySidebar: boolean;
	/** Developer Mode preview of the reworked notifications. Off by default; see lib/notifications-revamp. */
	notificationsRevamp: boolean;
	/** Developer Mode, macOS only: blur the desktop behind a translucent window. */
	windowTranslucency: boolean;
	/** Copy the terminal selection to the clipboard on mouse-up, like native terminals. Default on. */
	terminalCopyOnSelect: boolean;
	/**
	 * Where plain terminal clicks go when the running program has asked for the
	 * mouse (DECSET 1000/1002/1003). "app" reports them to the program, like a
	 * native terminal; Option (macOS) or Shift (elsewhere) still selects text.
	 * "select" always selects text, the behavior before this setting existed.
	 */
	terminalClickMode: TerminalClickMode;
	/** The one-time "hold Option to select text" hint has been shown. */
	terminalSelectHintShown: boolean;
	/** Chat only: plain Enter sends by default; mod-enter reserves it for newlines. */
	chatSendKeyMode: ChatSendKeyMode;
	chatFollowUpMode: ChatFollowUpMode;
	/** Each bot's chat style by bot id; a bot not here opens in Bubbles. */
	botChatStyles: Record<string, BotChatStyle>;
	navigationGestures: boolean;
	/** Clicking a project in the sidebar opens its orchestrator instead of the board. Default on. */
	openOrchestratorOnProjectClick: boolean;
	/** The one-time notice introducing default archive-on-merge for worker sessions has been resolved. */
	archiveOnMergeNoticeSeen: boolean;
	/** The one-time offer of Orchestrator V2 was answered, or V2 was already on. It never opens by itself again. */
	orchestratorV2OfferSeen: boolean;
	prSettingsHintSeen: boolean;
	followUpLineHintSeen: boolean;
	/** Typeset `$…$`, `$$…$$`, `\(…\)` and `\[…\]` in markdown. Default off: a lone `$` is also currency. */
	renderMath: boolean;
	/** Show each project's repository owner avatar in the sidebar instead of a folder. Default on. */
	projectAvatars: boolean;
	restartingProjectIds: ReadonlySet<string>;
	// Projects whose initial orchestrator spawn (after import/clone) is still
	// running in the background. The board renders a progress banner and gates
	// session actions until the spawn settles, instead of blocking navigation.
	provisioningProjectIds: ReadonlySet<string>;
	// This launch opened straight onto first-run onboarding, over the startup
	// screen, until the onboarding closes.
	firstRunLaunch: boolean;
	endFirstRunLaunch: () => void;
	// Full-window first-run onboarding is showing; transient shell notices wait.
	firstRunOnboardingOpen: boolean;
	setFirstRunOnboardingOpen: (open: boolean) => void;
	// One-time archive-on-merge behavior change notice is showing; transient shell notices wait.
	archiveOnMergeNoticeOpen: boolean;
	setArchiveOnMergeNoticeOpen: (open: boolean) => void;
	/** First-run onboarding is finished, skipped or was never due, so one-time offers may show. */
	firstRunOnboardingSettled: boolean;
	settleFirstRunOnboarding: () => void;
	/** What opened the Try Orchestrator V2 pop-up: the one-time offer or the switch in Settings. Null while closed. */
	orchestratorV2Intro: "offer" | "settings" | null;
	openOrchestratorV2Intro: (from: "offer" | "settings") => void;
	closeOrchestratorV2Intro: () => void;
	/** Bumped by Developer mode's Replay onboarding; the flow reopens on each change. */
	onboardingReplayRequest: number;
	requestOnboardingReplay: () => void;
	projectCreationPending: boolean;
	// Freestyle cloud projects just created, whose board starts the orchestrator
	// on its own instead of waiting for the Orchestrator button.
	autoStartOrchestratorProjectIds: ReadonlySet<string>;
	orchestratorReplacementErrors: Record<string, OrchestratorReplacementFailure>;
	orchestratorStartupErrors: Record<string, string>;
	globalToasts: GlobalToast[];
	globalToast: GlobalToast | null;
	globalToastSequence: number;
	// Transient "start a new task for this project" signal. The nonce bumps on
	// every request so a repeat press (even for the same project) still re-fires;
	// the always-mounted NewTaskNavigator consumes it by opening the new chat
	// page. Selection still lives in the URL — this is a one-shot action.
	newTaskRequest: { projectId: string; hostId?: string; cloudProject?: boolean; report?: boolean; nonce: number } | null;
	// Bumped after writing the new chat draft from outside the page, so an open
	// composer reloads it.
	newChatDraftRevision: number;
	/** The ao-app://new-task link whose text each computer's New task draft holds, by host id or "local". */
	newTaskLinks: Record<string, NewTaskLink>;
	// Bumped per New Task request so an open new chat page resets even when its URL does not change.
	newChatResetNonce: number;
	// Bumped to give the new chat page a fresh mount once a starting send has let it go.
	newChatPageKey: number;
	// Sends left to start their sessions in the background, shown on the new chat page of their host.
	newChatBackgroundStarts: { id: string; hostKey: string; name: string }[];
	// The session last shown (its sessionUiKey); the new chat page suggests its folder.
	lastOpenSessionKey: string | null;
	// The archive modal, open over whatever page is showing (the shell hosts
	// it). Null while closed. Every entry point (the board's Archive button,
	// a sidebar project's menu, Cmd+K) opens it here; none navigates.
	archiveModal: ArchiveModalRequest | null;
	/** Transient one-shot request to reveal a path in a session's existing Files UI. */
	workspaceFileOpenRequest: WorkspaceFileOpenRequest | null;
	chatMessageFocusRequest: ChatMessageFocusRequest | null;
	// Bumps to ask the sidebar's create-project flow to open (the ⌘N fallback
	// when no project is in scope).
	createProjectNonce: number;
	/** The machine the latest create-project request is for; unset for this computer. */
	createProjectHostId?: string;
	/** Opens the sidebar's clone flow for another computer with the repository filled in. */
	cloneElsewhereRequest: { hostId: string; remoteUrl: string; nonce: number } | null;
	requestCloneElsewhere: (hostId: string, remoteUrl: string) => void;
	/** Bumped by requestCreateCloudProject; the sidebar's Add Project flow starts on Cloud. */
	createCloudProjectNonce: number;
	// Transient "a folder was dropped onto the app window — open the
	// create-project flow for this path" signal, mirroring newTaskRequest: the
	// nonce always bumps so dropping the same folder twice in a row still
	// re-fires. Consumed by the same CreateProjectFlow instance that owns
	// openSignal for ⌘N (Sidebar's CreateProjectButton).
	folderDropRequest: { path: string; nonce: number } | null;
	/** Nonce of the last drop a create-project flow took; that request is spent. */
	folderDropHandledNonce: number;
	// Bumps to ask for a new standalone shell terminal. Like newTaskRequest this
	// is a one-shot signal, not state: the tab-strip + button and Ctrl+Shift+` both
	// raise it so they cannot drift apart, and a repeat press re-fires because
	// the nonce always changes. The shell layout is its single consumer — it is
	// mounted on every route, so the request is honoured from anywhere in the app.
	newShellTerminalNonce: number;
	// The shell terminal the user most recently opened or selected. Both the
	// session view (tabs beside the session's pane) and the standalone terminals
	// view read it, so whichever one is on screen shows the same shell.
	activeShellTerminalHandleId: string | null;
	// Which terminal each mounted session is actually showing. The session pane
	// renders one terminal at a time, so opening a shell or the reviewer swaps
	// the agent's terminal off screen even though the route still points at that
	// session. Surfaces outside the session subtree (the notification runtime)
	// need that distinction, and SessionView's own target is local state.
	visibleTerminalKindBySession: Record<string, TerminalTarget["kind"]>;
	setWorkbenchTab: (tab: WorkbenchTab) => void;
	setThemePreference: (theme: ThemePreference) => void;
	/** Flip light/dark; landing on the OS appearance picks System instead. */
	toggleThemePreference: () => void;
	setThemeStyle: (style: ThemeStyle) => void;
	setDeveloperMode: (enabled: boolean) => void;
	setRemoteHosts: (enabled: boolean) => void;
	setAutoUpdateRemoteHosts: (enabled: boolean) => void;
	setRemoteHostsPageOpen: (open: boolean) => void;
	setSyncHarnessUpdates: (enabled: boolean) => void;
	setShareSkillsWithRemoteHosts: (enabled: boolean) => void;
	setDiagnostics: (enabled: boolean) => void;
	setDictation: (enabled: boolean) => void;
	setSplitPanes: (enabled: boolean) => void;
	setPointerCursor: (enabled: boolean) => void;
	setLegacySidebar: (enabled: boolean) => boolean;
	setNotificationsRevamp: (enabled: boolean) => void;
	setWindowTranslucency: (enabled: boolean) => void;
	setTerminalCopyOnSelect: (enabled: boolean) => void;
	setTerminalClickMode: (mode: TerminalClickMode) => void;
	markTerminalSelectHintShown: () => void;
	setChatSendKeyMode: (mode: ChatSendKeyMode) => void;
	setChatFollowUpMode: (mode: ChatFollowUpMode) => void;
	setBotChatStyle: (botId: string, style: BotChatStyle) => void;
	setNavigationGestures: (enabled: boolean) => void;
	setOpenOrchestratorOnProjectClick: (enabled: boolean) => void;
	markArchiveOnMergeNoticeSeen: () => void;
	markOrchestratorV2OfferSeen: () => void;
	markPrSettingsHintSeen: () => void;
	markFollowUpLineHintSeen: () => void;
	setRenderMath: (enabled: boolean) => void;
	setProjectAvatars: (enabled: boolean) => void;
	/** True while the restart-to-update confirmation is open. */
	updateInstallPromptOpen: boolean;
	/** The session the Move dialog is open for; null when it is closed. */
	moveSessionTarget: WorkspaceSession | null;
	openMoveSession: (session: WorkspaceSession) => void;
	closeMoveSession: () => void;
	/** Whether the New orchestrator pop-up is open. */
	newOrchestratorOpen: boolean;
	/** The machine the New orchestrator pop-up opens on; unset for this computer. */
	newOrchestratorHostId?: string;
	openNewOrchestrator: () => void;
	openNewOrchestratorOn: (hostId?: string) => void;
	closeNewOrchestrator: () => void;
	/** What the Leave project / Leave session confirmation is open for; null when it is closed. */
	leaveShareTarget: LeaveShareTarget | null;
	openLeaveShare: (target: LeaveShareTarget) => void;
	closeLeaveShare: () => void;
	openUpdateInstallPrompt: () => void;
	closeUpdateInstallPrompt: () => void;
	openGlobalSettings: (section?: GlobalSettingsSection, options?: { focusAgentId?: string; hostId?: string; harnessView?: "local" | "cloud"; startLogin?: boolean; loginAccountId?: string; startPairing?: boolean; showDiagnostics?: HarnessDiagnosticsRequest; preserveProject?: boolean; focusSetting?: string; showDictationModels?: boolean }) => void;
	/** `options` as a string is the owning daemon's host ID (remote projects). */
	openProjectSettings: (projectId: string, options?: string | { section?: ProjectSettingsSection; cloudOrgId?: string; hostId?: string }) => void;
	closeSettings: () => void;
	/** Closes Settings entirely, including project settings it was opened over. */
	leaveSettings: () => void;
	loginReturn: LoginReturn | null;
	/** Remember a chat whose agent refused its login while that login is fixed. */
	startLoginReturn: (intent: Omit<LoginReturn, "loggedInAt" | "settled" | "turnId">) => void;
	/** A login took: return to the waiting chat, if it is that chat's agent, host and account. */
	completeLoginReturn: (agentId: string, hostId?: string, accountId?: string) => void;
	/**
	 * The account the waiting chat's session runs on, once read; only its login
	 * counts. None (no account of its own, or the read failed) lets any login count.
	 */
	setLoginReturnAccount: (sessionId: string, accountId: string | undefined) => void;
	/** The waiting chat saw the login for this refused message and sent nothing again. */
	settleLoginReturn: (sessionId: string, turnId?: string) => void;
	/** Drop the waiting chat, or only when it is this session's. */
	clearLoginReturn: (sessionId?: string) => void;
	/** While Theme is System, shows `next` (default: the media query) without writing light/dark to storage. */
	syncSystemTheme: (next?: Theme) => void;
	/** While Theme is System, re-reads the appearance main applies and shows it. */
	recheckSystemTheme: () => void;
	toggleSidebar: () => void;
	setInspectorOpen: (sessionId: string, isOpen: boolean) => void;
	toggleInspector: (sessionId: string) => void;
	setQuickDetailsOpen: (isOpen: boolean, options?: { closeInspectorSessionId?: string }) => void;
	toggleQuickDetails: (sessionId: string, options?: { closeInspector?: boolean }) => void;
	setInspectorView: (sessionId: string, view: InspectorView) => void;
	/** Opens a background task in the side panel's Background tasks tab. */
	openTaskTab: (sessionId: string, task: BackgroundTask) => void;
	/** Opens a task the Background tasks list already holds, keeping how it ended. */
	selectTaskTab: (sessionId: string, taskId: string) => void;
	/** Leaves the open task for the Background tasks list. */
	showTaskList: (sessionId: string) => void;
	/** Lists the tasks in a background-task reading, and ends live ones that left it. */
	syncTaskTabs: (sessionId: string, tasks: BackgroundTask[]) => void;
	/** Records that a failed task run was shown in its tab, so the composer strip stops raising it. */
	acknowledgeFailedTask: (sessionId: string, task: BackgroundTask) => void;
	openInspectorTab: (sessionId: string, view: InspectorView) => void;
	closeInspectorTab: (sessionId: string, view: InspectorView) => void;
	/** Shows a neighbour while the chosen tab is gone; the choice itself is left alone. */
	setInspectorFallbackView: (sessionId: string, view: InspectorView | undefined) => void;
	reorderInspectorTabs: (sessionId: string, orderedTabs: InspectorView[]) => void;
	/**
	 * Runs the "entering this session" defaults — Summary tab, baseline browser
	 * reveal — exactly once per session's lifetime. Backed by persisted store
	 * state (not a component-local ref) so it stays a no-op across unmount and
	 * remount of the session view, not just across re-renders of one mounted
	 * instance.
	 */
	initializeInspectorSession: (sessionId: string, hasBrowserContent: boolean, hasInspector: boolean) => void;
	setBrowserContentRevealed: (sessionId: string, revealed: boolean) => void;
	setBrowserUnseen: (sessionId: string, unseen: boolean) => void;
	setSubagentsAvailable: (sessionId: string, available: boolean | undefined) => void;
	setArtifactsUnseen: (sessionId: string, unseen: boolean) => void;
	setCanvasUnseen: (sessionId: string, unseen: boolean) => void;
	setComputerUseUnseen: (sessionId: string, unseen: boolean) => void;
	setFilesChangedOnly: (sessionId: string, changedOnly: boolean) => void;
	setFilesSelection: (sessionId: string, selection: FilesSelection) => void;
	/** Back to the checked-out branch and the default changes. */
	resetFilesSelection: (sessionId: string) => void;
	setFileDisplayMode: (sessionId: string, path: string, mode: FileDisplayMode, requestKey: number) => void;
	/** Remembers how the session's Artifacts view was left. */
	setArtifactsView: (sessionId: string, view: RememberedArtifactsView) => void;
	setCommandPaletteOpen: (open: boolean) => void;
	setNewChatSending: (sending: boolean, startingStandaloneTitle?: string) => void;
	setProjectRestarting: (projectId: string, restarting: boolean, hostId?: string) => void;
	setProjectProvisioning: (projectId: string, provisioning: boolean, hostId?: string) => void;
	setAutoStartOrchestrator: (projectId: string, autoStart: boolean) => void;
	setProjectCreationPending: (pending: boolean) => void;
	setOrchestratorReplacementError: (projectId: string, failure: OrchestratorReplacementFailure | null) => void;
	setOrchestratorStartupError: (projectId: string, message: string | null, hostId?: string) => void;
	showGlobalToast: (title: string, body?: string, style?: GlobalToast["tone"] | GlobalToast["placement"] | GlobalToastOptions) => void;
	dismissGlobalToast: (nonce: number) => void;
	clearGlobalToast: () => void;
	requestNewTask: (projectId: string, hostId?: string, options?: { cloudProject?: boolean; report?: boolean }) => void;
	clearNewTaskRequest: () => void;
	/** Kept across restarts, as the draft is. False when it could not be saved: then do not save the link's text either. */
	setNewTaskLink: (link: NewTaskLink | null, hostId?: string) => boolean;
	openArchive: (request: Omit<ArchiveModalRequest, "nonce">) => void;
	closeArchive: () => void;
	requestWorkspaceFileOpen: (sessionId: string, path: string, hostId?: string, source?: "artifact", line?: number) => void;
	clearWorkspaceFileOpenRequest: (nonce: number) => void;
	requestChatMessageFocus: (sessionId: string, messageId: string, text: string, reviewId?: string) => void;
	clearChatMessageFocusRequest: (nonce: number) => void;
	requestCreateProject: () => void;
	/** Opens the create-project flow on another machine (unset for this computer). */
	requestCreateProjectOn: (hostId?: string) => void;
	/** Opens Add Project on its Cloud step (Try Cloud): sign-in and the first Cloud project are part of that flow. */
	requestCreateCloudProject: () => void;
	requestCreateProjectFromPath: (path: string) => void;
	/** The create-project flow took this drop, so a later mount does not replay it. */
	consumeFolderDropRequest: (nonce: number) => void;
	requestNewShellTerminal: () => void;
	setActiveShellTerminal: (handleId: string | null) => void;
	setVisibleTerminalKind: (sessionId: string, kind: TerminalTarget["kind"]) => void;
	clearVisibleTerminalKind: (sessionId: string) => void;
};

export type OrchestratorReplacementFailure = {
	message: string;
	code?: string;
	requestId?: string;
	details?: Record<string, unknown>;
};

const sidebarStorageKey = "ao.sidebar.open";
const quickDetailsStorageKey = "ao.quickDetails.open";
const remoteHostsStorageKey = "ao.remoteHosts";
const autoUpdateRemoteHostsStorageKey = "ao.autoUpdateRemoteHosts";
const syncHarnessUpdatesStorageKey = "ao.syncHarnessUpdates";
const shareSkillsWithRemoteHostsStorageKey = "ao.shareSkillsWithRemoteHosts";
const diagnosticsStorageKey = "ao.diagnostics";
const dictationStorageKey = "ao.dictation";
const splitPanesStorageKey = "ao.splitPanes";
const legacySidebarStorageKey = "ao.legacySidebar";
export const notificationsRevampStorageKey = "ao.notificationsRevamp";
const terminalCopyOnSelectStorageKey = "ao.terminalCopyOnSelect";
const terminalClickModeStorageKey = "ao.terminalClickMode";
const terminalSelectHintShownStorageKey = "ao.terminalSelectHintShown";
const chatSendKeyModeStorageKey = "ao.chatSendKeyMode";
const chatFollowUpModeStorageKey = "ao.chatFollowUpMode";
const botChatStylesStorageKey = "ao.botChatStyles";
const navigationGesturesStorageKey = "ao.navigationGestures";
export const openOrchestratorOnProjectClickStorageKey = "ao.openOrchestratorOnProjectClick";
export const archiveOnMergeNoticeSeenStorageKey = "ao.archiveOnMergeNoticeSeen";
export const orchestratorV2OfferSeenStorageKey = "ao.orchestratorV2OfferSeen";
export const prSettingsHintSeenStorageKey = "ao.prSettingsHintSeen";
export const followUpLineHintSeenStorageKey = "ao.followUpLineHintSeen";
const renderMathStorageKey = "ao.renderMath";
const projectAvatarsStorageKey = "ao.projectAvatars";
// The retired Developer Mode opt-out from the old left sidebar. Ignored, and
// cleared at startup so a stored "false" leaves nothing behind.
const retiredNewSidebarDesignStorageKey = "ao.newSidebarDesign";
// The retired Side chats switch. Side chats are always on; a stored "false" is
// ignored and cleared at startup.
const retiredSideChatsStorageKey = "ao.sideChats";
function getLocalStorage() {
	if (typeof window === "undefined" || !window.localStorage) return null;
	return window.localStorage;
}

function initialSidebarOpen() {
	return getLocalStorage()?.getItem(sidebarStorageKey) !== "false";
}

function initialQuickDetailsOpen() {
	return getLocalStorage()?.getItem(quickDetailsStorageKey) !== "false";
}

function initialDeveloperMode() {
	return getLocalStorage()?.getItem(developerModeStorageKey) === "true";
}

function initialRemoteHosts() {
	// On by default: signed-in devices discover account hosts without an extra
	// per-device setup switch.
	return getLocalStorage()?.getItem(remoteHostsStorageKey) !== "false";
}

function initialDiagnostics() {
	return getLocalStorage()?.getItem(diagnosticsStorageKey) === "true";
}

function initialTerminalClickMode(): TerminalClickMode {
	return getLocalStorage()?.getItem(terminalClickModeStorageKey) === "select" ? "select" : "app";
}

function initialTerminalCopyOnSelect() {
	return getLocalStorage()?.getItem(terminalCopyOnSelectStorageKey) !== "false";
}

function initialProjectAvatars() {
	return getLocalStorage()?.getItem(projectAvatarsStorageKey) !== "false";
}

function initialChatSendKeyMode(): ChatSendKeyMode {
	return getLocalStorage()?.getItem(chatSendKeyModeStorageKey) === "mod-enter" ? "mod-enter" : "enter";
}

function initialChatFollowUpMode(): ChatFollowUpMode {
	return getLocalStorage()?.getItem(chatFollowUpModeStorageKey) === "steer" ? "steer" : "queue";
}

/** The bots set to the full chat; anything unreadable or unknown reads as Bubbles. */
function initialBotChatStyles(): Record<string, BotChatStyle> {
	try {
		const saved: unknown = JSON.parse(getLocalStorage()?.getItem(botChatStylesStorageKey) ?? "{}");
		if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
		return Object.fromEntries(Object.entries(saved).filter(([, style]) => style === "full")) as Record<string, BotChatStyle>;
	} catch {
		return {};
	}
}

function syncDeveloperModeToUpdater(enabled: boolean): void {
	const request = aoBridge.updateSettings?.setMacDifferentialUpdates?.(enabled);
	void request?.catch(() => undefined);
}

/** The waiting chat's login took: mark when, and close global settings back to the chat. */
function loginTaken(state: UiState, waiting: LoginReturn): Partial<UiState> {
	const modal = state.settingsModal;
	// A login only finishes while the Agents page shows it, so closing global
	// settings here returns the user to the chat they came from.
	return {
		loginReturn: { ...waiting, loggedInAt: Date.now() },
		...(modal?.scope === "global" ? { settingsModal: modal.returnTo ?? null } : {}),
	};
}

function sameArtifactsView(a: RememberedArtifactsView | undefined, b: RememberedArtifactsView): boolean {
	return a !== undefined && a.path === b.path && a.awaited === b.awaited && a.htmlSource === b.htmlSource
		&& a.previewVersion === b.previewVersion && a.zoom === b.zoom && a.requestKey === b.requestKey
		&& a.scroll?.x === b.scroll?.x && a.scroll?.y === b.scroll?.y;
}

/** The tab the session's sidebar shows, which is a neighbour while the chosen one is gone. */
export function shownInspectorView(sessions: Record<string, InspectorSessionState>, sessionId: string): InspectorView {
	const current = sessions[sessionId];
	return current?.fallbackView ?? current?.view ?? "summary";
}

type SavedInspectorTabs = Pick<InspectorSessionState, "isOpen" | "view" | "openTabs">;
const inspectorTabsStorageKey = "ao.inspector.tabs";
const MAX_SAVED_INSPECTORS = 200;

// Browser tab ids start over with the app, so a saved one means the session's browser.
const savedTab = (tab: InspectorView): InspectorView => (tab.startsWith("browser:") ? "browser" : tab);

function readInspectorTabs(): Record<string, SavedInspectorTabs> {
	try {
		const saved: unknown = JSON.parse(getLocalStorage()?.getItem(inspectorTabsStorageKey) ?? "{}");
		if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
		return Object.fromEntries(Object.entries(saved as Record<string, SavedInspectorTabs>).filter(([, tabs]) =>
			typeof tabs?.isOpen === "boolean" && typeof tabs.view === "string"
			&& (tabs.openTabs === undefined || (Array.isArray(tabs.openTabs) && tabs.openTabs.every((tab) => typeof tab === "string")))));
	} catch {
		return {};
	}
}

function writeInspectorTabs(sessions: Record<string, InspectorSessionState>, previous: Record<string, InspectorSessionState>): void {
	const changed = Object.entries(sessions).filter(([id, now]) => {
		const was = previous[id];
		return was !== now && (was?.isOpen !== now.isOpen || was.view !== now.view || was.openTabs !== now.openTabs);
	});
	if (changed.length === 0) return;
	const saved = readInspectorTabs();
	for (const [id, { isOpen, view, openTabs }] of changed) {
		delete saved[id];
		saved[id] = { isOpen, view: savedTab(view), openTabs: openTabs && [...new Set(openTabs.map(savedTab))] };
	}
	try {
		getLocalStorage()?.setItem(inspectorTabsStorageKey, JSON.stringify(Object.fromEntries(Object.entries(saved).slice(-MAX_SAVED_INSPECTORS))));
	} catch {
		// Tabs that do not fit are not saved: the next start opens without them.
	}
}

function inspectorState(sessions: Record<string, InspectorSessionState>, sessionId: string): InspectorSessionState {
	return sessions[sessionId] ?? { isOpen: false, view: "summary" };
}

/**
 * The modular inspector's open tabs, deduplicated in their order, with the shown
 * view added. Summary can be closed like any tab; a list left empty falls back
 * to it, so the sidebar always opens on something.
 */
export function normalizeInspectorOpenTabs(openTabs?: InspectorView[], includeView?: InspectorView): InspectorView[] {
	const result: InspectorView[] = [];
	// A session with no saved tabs yet starts on Summary.
	const hasSpecificBrowserTab = Boolean(includeView?.startsWith("browser:") && includeView !== "browser:__pending__")
		|| Boolean(openTabs?.some((tab) => tab.startsWith("browser:") && tab !== "browser:__pending__"));
	const replacingPendingBrowserTab = Boolean(includeView?.startsWith("browser:") && includeView !== "browser:__pending__");
	for (const tab of openTabs ?? ["summary"]) {
		if (tab === "browser" && hasSpecificBrowserTab) {
			if (includeView?.startsWith("browser:") && !result.includes(includeView)) {
				result.push(includeView);
			}
			continue;
		}
		if (tab === "browser:__pending__" && replacingPendingBrowserTab) {
			if (includeView && !result.includes(includeView)) {
				result.push(includeView);
			}
			continue;
		}
		if (!result.includes(tab)) result.push(tab);
	}
	if (includeView && !(includeView === "browser" && hasSpecificBrowserTab) && !result.includes(includeView)) {
		result.push(includeView);
	}
	if (result.length === 0) result.push("summary");
	return result;
}

/**
 * Applies a reorder of the visible tabs to the slots they already occupy, so a
 * tab hidden from the strip (e.g. Reviews with no reviewable PR) keeps its place.
 */
export function mergeVisibleInspectorTabOrder(openTabs: InspectorView[], orderedVisible: InspectorView[]): InspectorView[] {
	const prevTabs = normalizeInspectorOpenTabs(openTabs);
	for (const tab of orderedVisible) {
		if (tab.startsWith("sideChat:") && !prevTabs.includes(tab)) prevTabs.push(tab);
	}
	const visible = orderedVisible.filter((tab, index) => prevTabs.includes(tab) && orderedVisible.indexOf(tab) === index);
	const queue = [...visible];
	const merged = prevTabs.map((tab) => (visible.includes(tab) ? (queue.shift() ?? tab) : tab));
	for (const tab of orderedVisible) {
		if (!merged.includes(tab)) merged.push(tab);
	}
	return normalizeInspectorOpenTabs(merged);
}

/** Opening a session keeps the inspector closed until the user (or a browser
 *  reveal) opens it; read every open check through here so that default can't drift. */
export function inspectorIsOpen(sessions: Record<string, InspectorSessionState>, sessionId: string): boolean {
	return sessions[sessionId]?.isOpen ?? false;
}

/**
 * The display mode the user picked for this file in this open request, if any.
 * A newer open request (a different key) chooses its own mode instead.
 */
export function rememberedFileDisplayMode(
	state: Pick<UiState, "inspectorSessions">,
	sessionId: string,
	path: string | null,
	requestKey: number,
): FileDisplayMode | undefined {
	if (!path) return undefined;
	const remembered = state.inspectorSessions[sessionId]?.fileDisplayModes?.[path];
	return remembered?.requestKey === requestKey ? remembered.mode : undefined;
}

export function sidebarIsVisible(state: Pick<UiState, "isSidebarOpen">): boolean {
	return state.isSidebarOpen;
}

/** The expanded sidebar occupies shell layout; a user close does not. */
export function sidebarOccupiesLayout(state: Pick<UiState, "isSidebarOpen">): boolean {
	return state.isSidebarOpen;
}

/**
 * The OS light/dark appearance. prefers-color-scheme follows Electron's
 * nativeTheme, so while Light or Dark is forced it reports that mode rather
 * than the OS; main reads the real one.
 */
export async function readSystemTheme(): Promise<Theme> {
	try {
		const theme = await aoBridge.theme?.systemAppearance?.();
		if (theme === "light" || theme === "dark") return theme;
	} catch {
		// Fall back to the media query below.
	}
	return systemTheme();
}

// The latest theme choice; an older System lookup or transition that finishes
// after a newer choice is dropped.
let themePreferenceRequest = 0;

function sendThemePreference(themePreference: ThemePreference): Promise<void> {
	return aoBridge.theme?.set(themePreference)?.catch(() => undefined) ?? Promise.resolve();
}

const initialThemePreference = readStoredThemePreference();
// The latest theme choice made, committed or not. An opaque window sends a
// choice to main before the store commits it, so the store alone can still say
// System while Light or Dark is on its way.
let requestedThemePreference: ThemePreference = initialThemePreference;
// Bumped by each System appearance change or re-check, so an older re-check
// that resolves late cannot overwrite a newer appearance.
let systemThemeChange = 0;
const initialThemeStyle = readStoredThemeStyle();
const initialDeveloperModeValue = initialDeveloperMode();

export const useUiStore = create<UiState>((set, get) => ({
	workbenchTab: "changes",
	isSidebarOpen: initialSidebarOpen(),
	isQuickDetailsOpen: initialQuickDetailsOpen(),
	inspectorSessions: readInspectorTabs(),
	isCommandPaletteOpen: false,
	newChatSending: false,
	settingsModal: null,
	accountLogin: null,
	themePreference: initialThemePreference,
	resolvedTheme: resolveTheme(initialThemePreference),
	themeStyle: initialThemeStyle,
	developerMode: initialDeveloperModeValue,
	remoteHosts: initialRemoteHosts(),
	autoUpdateRemoteHosts: getLocalStorage()?.getItem(autoUpdateRemoteHostsStorageKey) === "true",
	remoteHostsPageOpen: false,
	syncHarnessUpdates: getLocalStorage()?.getItem(syncHarnessUpdatesStorageKey) === "true",
	shareSkillsWithRemoteHosts: getLocalStorage()?.getItem(shareSkillsWithRemoteHostsStorageKey) === "true",
	diagnostics: initialDiagnostics(),
	dictation: getLocalStorage()?.getItem(dictationStorageKey) !== "false",
	splitPanes: getLocalStorage()?.getItem(splitPanesStorageKey) === "true",
	pointerCursor: readStoredPointerCursor(),
	legacySidebar: getLocalStorage()?.getItem(legacySidebarStorageKey) === "true",
	notificationsRevamp: getLocalStorage()?.getItem(notificationsRevampStorageKey) === "true",
	windowTranslucency: readStoredWindowTranslucency(),
	terminalCopyOnSelect: initialTerminalCopyOnSelect(),
	terminalClickMode: initialTerminalClickMode(),
	terminalSelectHintShown: getLocalStorage()?.getItem(terminalSelectHintShownStorageKey) === "true",
	chatSendKeyMode: initialChatSendKeyMode(),
	chatFollowUpMode: initialChatFollowUpMode(),
	botChatStyles: initialBotChatStyles(),
	navigationGestures: getLocalStorage()?.getItem(navigationGesturesStorageKey) !== "false",
	openOrchestratorOnProjectClick: getLocalStorage()?.getItem(openOrchestratorOnProjectClickStorageKey) !== "false",
	archiveOnMergeNoticeSeen: getLocalStorage()?.getItem(archiveOnMergeNoticeSeenStorageKey) === "true",
	orchestratorV2OfferSeen: getLocalStorage()?.getItem(orchestratorV2OfferSeenStorageKey) === "true",
	prSettingsHintSeen: getLocalStorage()?.getItem(prSettingsHintSeenStorageKey) === "true",
	followUpLineHintSeen: getLocalStorage()?.getItem(followUpLineHintSeenStorageKey) === "true",
	renderMath: getLocalStorage()?.getItem(renderMathStorageKey) === "true",
	projectAvatars: initialProjectAvatars(),
	restartingProjectIds: new Set<string>(),
	provisioningProjectIds: new Set<string>(),
	firstRunLaunch: !skipIntroScreens && aoBridge.appState?.firstRunLaunch?.() === true,
	endFirstRunLaunch: () => set({ firstRunLaunch: false }),
	firstRunOnboardingOpen: false,
	setFirstRunOnboardingOpen: (open) => set({ firstRunOnboardingOpen: open }),
	archiveOnMergeNoticeOpen: false,
	setArchiveOnMergeNoticeOpen: (open) => set({ archiveOnMergeNoticeOpen: open }),
	firstRunOnboardingSettled: false,
	settleFirstRunOnboarding: () => set({ firstRunOnboardingSettled: true }),
	orchestratorV2Intro: null,
	openOrchestratorV2Intro: (from) => set({ orchestratorV2Intro: from }),
	closeOrchestratorV2Intro: () => set({ orchestratorV2Intro: null }),
	onboardingReplayRequest: 0,
	requestOnboardingReplay: () => set((state) => ({ onboardingReplayRequest: state.onboardingReplayRequest + 1 })),
	projectCreationPending: false,
	autoStartOrchestratorProjectIds: new Set<string>(),
	orchestratorReplacementErrors: {},
	orchestratorStartupErrors: {},
	globalToasts: [],
	globalToast: null,
	globalToastSequence: 0,
	newTaskRequest: null,
	archiveModal: null,
	newChatDraftRevision: 0,
	newTaskLinks: readStoredNewTaskLinks(),
	newChatResetNonce: 0,
	newChatPageKey: 0,
	newChatBackgroundStarts: [],
	lastOpenSessionKey: null,
	workspaceFileOpenRequest: null,
	chatMessageFocusRequest: null,
	createProjectNonce: 0,
	cloneElsewhereRequest: null,
	requestCloneElsewhere: (hostId, remoteUrl) =>
		set((state) => ({ cloneElsewhereRequest: { hostId, remoteUrl, nonce: Math.max(state.cloneElsewhereRequest?.nonce ?? 0, state.createCloudProjectNonce) + 1 } })),
	createCloudProjectNonce: 0,
	folderDropRequest: null,
	folderDropHandledNonce: 0,
	newShellTerminalNonce: 0,
	activeShellTerminalHandleId: null,
	visibleTerminalKindBySession: {},
	setWorkbenchTab: (workbenchTab) => set({ workbenchTab }),
	setThemePreference: (themePreference) => {
		const request = ++themePreferenceRequest;
		requestedThemePreference = themePreference;
		if (get().themePreference === themePreference) {
			// An overtaken System choice may already have reached main (the lookup
			// on Windows and Linux, an opaque window's early reveal). Send the
			// current mode again; main skips it when nothing changed.
			void sendThemePreference(themePreference);
			// This choice cancels any System update still queued, so read the
			// appearance again to replace it.
			if (themePreference === "system") get().recheckSystemTheme();
			return;
		}
		// The transition's callbacks run later too, so each one checks that no
		// newer choice has come in since.
		const current = () => request === themePreferenceRequest;
		const apply = (resolvedTheme: Theme) => {
			if (!current()) return;
			// An opaque window reveals before the update runs, so main can answer
			// before System is in the store; the correction below waits for both.
			let markCommitted: () => void = () => undefined;
			const committed = new Promise<void>((resolve) => {
				markCommitted = resolve;
			});
			runThemeTransition(
				() => {
					if (!current()) return;
					getLocalStorage()?.setItem(themeStorageKey, themePreference);
					applyDocumentTheme(resolvedTheme);
					set({ themePreference, resolvedTheme });
					markCommitted();
				},
				// The window's vibrancy material follows nativeTheme; flip it as the
				// new frame is revealed so the tint and the material change together.
				() => {
					if (!current()) return;
					const sent = sendThemePreference(themePreference);
					// The OS can change between the lookup and here. Once main stops
					// forcing a mode, read it again: the media query may not move, so
					// its listener would never correct a stale value.
					if (themePreference !== "system") return;
					// Skip the lookup once a newer choice exists: on Windows and Linux it
					// sets themeSource to "system" again, over that choice.
					void Promise.all([sent, committed])
						.then(() => (current() ? readSystemTheme() : null))
						.then((os) => {
							if (!os || !current() || get().resolvedTheme === os) return;
							runThemeTransition(() => {
								if (!current()) return;
								applyDocumentTheme(os);
								set({ resolvedTheme: os });
							});
						});
				},
			);
		};
		// System comes from main: the media query still reports the forced mode
		// until theme:set("system") lands, which happens only on reveal.
		if (themePreference === "system") void readSystemTheme().then(apply);
		else apply(themePreference);
	},
	toggleThemePreference: () => {
		// Counts as a choice right away, so a newer one cancels it while the OS
		// appearance is read.
		const request = ++themePreferenceRequest;
		const next: Theme = get().resolvedTheme === "dark" ? "light" : "dark";
		void readSystemTheme().then((os) => {
			if (request !== themePreferenceRequest) return;
			get().setThemePreference(next === os ? "system" : next);
		});
	},
	setThemeStyle: (themeStyle) => {
		if (get().themeStyle === themeStyle) return;
		// Choosing the theme being previewed keeps the preview as-is. A View
		// Transition here would apply it a frame late, after the menu's close
		// has restored the old theme, and flash between the two.
		if (isDocumentThemeStyle(themeStyle)) {
			getLocalStorage()?.setItem(themeStyleStorageKey, themeStyle);
			set({ themeStyle });
			return;
		}
		runThemeTransition(() => {
			getLocalStorage()?.setItem(themeStyleStorageKey, themeStyle);
			applyDocumentThemeStyle(themeStyle);
			set({ themeStyle });
		});
	},
	setDeveloperMode: (developerMode) => {
		getLocalStorage()?.setItem(developerModeStorageKey, String(developerMode));
		set({ developerMode });
		syncDeveloperModeToUpdater(developerMode);
	},
	setRemoteHosts: (remoteHosts) => {
		getLocalStorage()?.setItem(remoteHostsStorageKey, String(remoteHosts));
		set({ remoteHosts });
	},
	setRemoteHostsPageOpen: (remoteHostsPageOpen) => set({ remoteHostsPageOpen }),
	setAutoUpdateRemoteHosts: (autoUpdateRemoteHosts) => {
		getLocalStorage()?.setItem(autoUpdateRemoteHostsStorageKey, String(autoUpdateRemoteHosts));
		set({ autoUpdateRemoteHosts });
	},
	setSyncHarnessUpdates: (syncHarnessUpdates) => {
		try {
			getLocalStorage()?.setItem(syncHarnessUpdatesStorageKey, String(syncHarnessUpdates));
		} catch {
			// Best effort: the choice still applies for this run.
		}
		set({ syncHarnessUpdates });
	},
	setShareSkillsWithRemoteHosts: (shareSkillsWithRemoteHosts) => {
		try {
			getLocalStorage()?.setItem(shareSkillsWithRemoteHostsStorageKey, String(shareSkillsWithRemoteHosts));
		} catch {
			// Best effort: the choice still applies for this run.
		}
		set({ shareSkillsWithRemoteHosts });
	},
	setDiagnostics: (diagnostics) => {
		getLocalStorage()?.setItem(diagnosticsStorageKey, String(diagnostics));
		set({ diagnostics });
	},
	setDictation: (dictation) => {
		getLocalStorage()?.setItem(dictationStorageKey, String(dictation));
		set({ dictation });
	},
	setSplitPanes: (splitPanes) => {
		getLocalStorage()?.setItem(splitPanesStorageKey, String(splitPanes));
		set({ splitPanes });
	},
	setPointerCursor: (pointerCursor) => {
		try {
			getLocalStorage()?.setItem(pointerCursorStorageKey, String(pointerCursor));
		} catch {
			// Best effort: the choice still applies for this run.
		}
		applyPointerCursor(pointerCursor);
		set({ pointerCursor });
	},
	setLegacySidebar: (legacySidebar) => {
		set({ legacySidebar });
		try {
			const storage = getLocalStorage();
			if (!storage) return false;
			storage.setItem(legacySidebarStorageKey, String(legacySidebar));
			return true;
		} catch {
			return false;
		}
	},
	setNotificationsRevamp: (notificationsRevamp) => {
		try {
			getLocalStorage()?.setItem(notificationsRevampStorageKey, String(notificationsRevamp));
		} catch {
			// The choice still applies for this run.
		}
		set({ notificationsRevamp });
	},
	setWindowTranslucency: (windowTranslucency) => {
		getLocalStorage()?.setItem(windowTranslucencyStorageKey, String(windowTranslucency));
		set({ windowTranslucency });
	},
	setNavigationGestures: (navigationGestures) => {
		getLocalStorage()?.setItem(navigationGesturesStorageKey, String(navigationGestures));
		set({ navigationGestures });
	},
	setOpenOrchestratorOnProjectClick: (openOrchestratorOnProjectClick) => {
		try {
			getLocalStorage()?.setItem(openOrchestratorOnProjectClickStorageKey, String(openOrchestratorOnProjectClick));
		} catch {
			// Persistence is best-effort; always apply the choice in memory so the modal can dismiss.
		}
		telemetry.setProjectClickOpensOrchestratorSnapshot?.(openOrchestratorOnProjectClick);
		set({ openOrchestratorOnProjectClick });
	},
	markArchiveOnMergeNoticeSeen: () => {
		try {
			getLocalStorage()?.setItem(archiveOnMergeNoticeSeenStorageKey, "true");
		} catch {
			// Persistence is best-effort; always mark seen in memory so the modal can dismiss.
		}
		set({ archiveOnMergeNoticeSeen: true });
	},
	markOrchestratorV2OfferSeen: () => {
		try {
			getLocalStorage()?.setItem(orchestratorV2OfferSeenStorageKey, "true");
		} catch {
			// Persistence is best-effort; in memory it still never opens again this run.
		}
		set({ orchestratorV2OfferSeen: true });
	},
	markPrSettingsHintSeen: () => {
		try {
			getLocalStorage()?.setItem(prSettingsHintSeenStorageKey, "true");
		} catch {
			// Storage full or blocked: still dismiss in memory so settings can open.
		}
		set({ prSettingsHintSeen: true });
	},
	markFollowUpLineHintSeen: () => {
		try {
			getLocalStorage()?.setItem(followUpLineHintSeenStorageKey, "true");
		} catch {
			// Storage full or blocked: still dismiss in memory.
		}
		set({ followUpLineHintSeen: true });
	},
	setRenderMath: (renderMath) => {
		getLocalStorage()?.setItem(renderMathStorageKey, String(renderMath));
		set({ renderMath });
	},
	setTerminalCopyOnSelect: (terminalCopyOnSelect) => {
		getLocalStorage()?.setItem(terminalCopyOnSelectStorageKey, String(terminalCopyOnSelect));
		set({ terminalCopyOnSelect });
	},
	setTerminalClickMode: (terminalClickMode) => {
		getLocalStorage()?.setItem(terminalClickModeStorageKey, terminalClickMode);
		set({ terminalClickMode });
	},
	markTerminalSelectHintShown: () => {
		getLocalStorage()?.setItem(terminalSelectHintShownStorageKey, "true");
		set({ terminalSelectHintShown: true });
	},
	setProjectAvatars: (projectAvatars) => {
		getLocalStorage()?.setItem(projectAvatarsStorageKey, String(projectAvatars));
		set({ projectAvatars });
	},
	setChatSendKeyMode: (chatSendKeyMode) => {
		getLocalStorage()?.setItem(chatSendKeyModeStorageKey, chatSendKeyMode);
		set({ chatSendKeyMode });
	},
	setChatFollowUpMode: (chatFollowUpMode) => {
		getLocalStorage()?.setItem(chatFollowUpModeStorageKey, chatFollowUpMode);
		set({ chatFollowUpMode });
	},
	setBotChatStyle: (botId, style) => {
		// Only the full chat is kept: Bubbles is what a bot not in the list opens in.
		const botChatStyles = { ...get().botChatStyles };
		if (style === "full") botChatStyles[botId] = style;
		else delete botChatStyles[botId];
		try {
			getLocalStorage()?.setItem(botChatStylesStorageKey, JSON.stringify(botChatStyles));
		} catch {
			// Storage is full or blocked: the style still applies, until the app restarts.
		}
		set({ botChatStyles });
	},
	updateInstallPromptOpen: false,
	moveSessionTarget: null,
	openMoveSession: (session) => {
		// Any move, from any surface, counts as trying Cloud on this project.
		markCloudTried(session.workspaceId);
		set({ moveSessionTarget: session });
	},
	closeMoveSession: () => set({ moveSessionTarget: null }),
	newOrchestratorOpen: false,
	openNewOrchestrator: () => set({ newOrchestratorOpen: true, newOrchestratorHostId: undefined }),
	openNewOrchestratorOn: (hostId) => set({ newOrchestratorOpen: true, newOrchestratorHostId: hostId }),
	closeNewOrchestrator: () => set({ newOrchestratorOpen: false }),
	leaveShareTarget: null,
	openLeaveShare: (target) => set({ leaveShareTarget: target }),
	closeLeaveShare: () => set({ leaveShareTarget: null }),
	openUpdateInstallPrompt: () => set({ updateInstallPromptOpen: true }),
	closeUpdateInstallPrompt: () => set({ updateInstallPromptOpen: false }),
	openGlobalSettings: (section, options) => set((state) => ({
		accountLogin: options?.loginAccountId ?? null,
		settingsModal: {
			scope: "global",
			section,
			...(options?.focusAgentId ? { focusAgentId: options.focusAgentId } : {}),
			...(options?.hostId && options.hostId !== "local" ? { hostId: options.hostId } : {}),
			...(options?.harnessView ? { harnessView: options.harnessView } : {}),
			...(options?.startLogin && options.focusAgentId ? { startLogin: true } : {}),
			...(options?.startPairing && section === "mobile" ? { startPairing: true } : {}),
			...(options?.showDiagnostics && options.focusAgentId ? { showDiagnostics: options.showDiagnostics } : {}),
			...(options?.focusSetting ? { focusSetting: options.focusSetting } : {}),
			...(options?.showDictationModels && section === "dictation" ? { showDictationModels: true } : {}),
			...(options?.preserveProject && state.settingsModal?.scope === "project"
				? { returnTo: state.settingsModal }
				: options?.preserveProject && state.settingsModal?.scope === "global" && state.settingsModal.returnTo
					? { returnTo: state.settingsModal.returnTo }
					: {}),
		},
	})),
	openProjectSettings: (projectId, options) => {
		const hostId = typeof options === "string" ? options : options?.hostId;
		if (!skipIntroScreens && !get().prSettingsHintSeen) get().markPrSettingsHintSeen();
		set({
			accountLogin: null,
			settingsModal: {
				scope: "project",
				projectId,
				...(hostId && hostId !== "local" ? { hostId } : {}),
				...(typeof options === "object" && options.section ? { section: options.section } : {}),
				...(typeof options === "object" && options.cloudOrgId !== undefined ? { cloudOrgId: options.cloudOrgId } : {}),
			},
		});
	},
	closeSettings: () => set((state) => ({
		accountLogin: null,
		settingsModal: state.settingsModal?.scope === "global" ? state.settingsModal.returnTo ?? null : null,
	})),
	leaveSettings: () => set({ accountLogin: null, settingsModal: null }),
	loginReturn: null,
	startLoginReturn: (intent) => set({ loginReturn: intent }),
	completeLoginReturn: (agentId, hostId, accountId) => set((state) => {
		const waiting = state.loginReturn;
		if (!waiting || waiting.cloud || waiting.loggedInAt !== undefined || waiting.agentId !== agentId) return {};
		if ((waiting.hostId ?? "local") !== (hostId ?? "local")) return {};
		// Settings reports a login once: kept until the account is known, then matched.
		if (waiting.accountPending) return { loginReturn: { ...waiting, heldLogin: accountId ? { accountId } : {} } };
		if (waiting.accountId !== undefined && waiting.accountId !== accountId) return {};
		return loginTaken(state, waiting);
	}),
	setLoginReturnAccount: (sessionId, accountId) => set((state) => {
		if (state.loginReturn?.sessionId !== sessionId || !state.loginReturn.accountPending) return {};
		const { heldLogin, ...waiting } = state.loginReturn;
		const known: LoginReturn = { ...waiting, accountPending: false, ...(accountId ? { accountId } : {}) };
		// A login held while the account was read counts now, by the same rule as any.
		const counts = heldLogin && (known.accountId === undefined || known.accountId === heldLogin.accountId);
		if (counts) return loginTaken(state, known);
		const modal = state.settingsModal;
		if (modal?.scope !== "global" || modal.section !== "harness" || modal.harnessView !== "local" ||
			modal.focusAgentId !== known.agentId || modal.hostId !== known.hostId) return { loginReturn: known };
		return accountId
			? { loginReturn: known, accountLogin: accountId }
			: { loginReturn: known, settingsModal: { ...modal, startLogin: true } };
	}),
	settleLoginReturn: (sessionId, turnId) => set((state) =>
		state.loginReturn?.sessionId === sessionId && state.loginReturn.loggedInAt !== undefined && !state.loginReturn.settled
			? { loginReturn: { ...state.loginReturn, settled: true, ...(turnId ? { turnId } : {}) } }
			: {}),
	clearLoginReturn: (sessionId) => set((state) =>
		!state.loginReturn || (sessionId !== undefined && state.loginReturn.sessionId !== sessionId) ? {} : { loginReturn: null }),
	syncSystemTheme: (next) => {
		if (next === undefined) {
			// A media-query change: anything a re-check reads now is older.
			systemThemeChange += 1;
			next = systemTheme();
		}
		const { themePreference, resolvedTheme } = get();
		if (themePreference !== "system") return;
		if (next === resolvedTheme) return;
		// The transition writes later; a newer appearance change or theme choice
		// made meanwhile wins, even one that matched what the store still shows.
		const request = themePreferenceRequest;
		const change = systemThemeChange;
		runThemeTransition(() => {
			if (request !== themePreferenceRequest || change !== systemThemeChange || get().themePreference !== "system") return;
			applyDocumentTheme(next);
			set({ resolvedTheme: next });
		});
	},
	recheckSystemTheme: () => {
		// Skip while a Light or Dark choice is on its way: on Windows and Linux
		// the lookup sets themeSource back to "system", over that choice.
		if (get().themePreference !== "system" || requestedThemePreference !== "system") return;
		const request = themePreferenceRequest;
		const change = ++systemThemeChange;
		void readSystemTheme().then((os) => {
			if (request !== themePreferenceRequest || change !== systemThemeChange) return;
			get().syncSystemTheme(os);
		});
	},
	toggleSidebar: () =>
		set((state) => {
			const isSidebarOpen = !state.isSidebarOpen;
			getLocalStorage()?.setItem(sidebarStorageKey, String(isSidebarOpen));
			return { isSidebarOpen };
		}),
	setInspectorOpen: (sessionId, isOpen) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, isOpen },
				},
			};
		}),
	toggleInspector: (sessionId) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, isOpen: !current.isOpen },
				},
			};
		}),
	setQuickDetailsOpen: (isQuickDetailsOpen, options) =>
		set((state) => {
			const closeSessionId = isQuickDetailsOpen ? options?.closeInspectorSessionId : undefined;
			const closeCurrent = closeSessionId ? inspectorState(state.inspectorSessions, closeSessionId) : undefined;
			if (state.isQuickDetailsOpen === isQuickDetailsOpen && (!closeCurrent || !closeCurrent.isOpen)) {
				return state;
			}
			getLocalStorage()?.setItem(quickDetailsStorageKey, String(isQuickDetailsOpen));
			if (closeSessionId && closeCurrent?.isOpen) {
				return {
					isQuickDetailsOpen,
					inspectorSessions: {
						...state.inspectorSessions,
						[closeSessionId]: { ...closeCurrent, isOpen: false },
					},
				};
			}
			return { isQuickDetailsOpen };
		}),
	toggleQuickDetails: (sessionId, options) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			// Quick Details is global and stays on while paused behind an open right
			// sidebar; toggling while paused reveals it (closing that session's right
			// sidebar) rather than turning the global preference off.
			const currentlyVisible = state.isQuickDetailsOpen && !current.isOpen;
			if (currentlyVisible) {
				getLocalStorage()?.setItem(quickDetailsStorageKey, "false");
				return { isQuickDetailsOpen: false };
			}
			getLocalStorage()?.setItem(quickDetailsStorageKey, "true");
			const closeInspector = options?.closeInspector ?? true;
			if (closeInspector && current.isOpen) {
				return {
					isQuickDetailsOpen: true,
					inspectorSessions: {
						...state.inspectorSessions,
						[sessionId]: { ...current, isOpen: false },
					},
				};
			}
			return { isQuickDetailsOpen: true };
		}),
	setInspectorView: (sessionId, view) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			const browserUnseen = isBrowserInspectorView(view) ? false : current.browserUnseen;
			const artifactsUnseen = view === "artifacts" ? false : current.artifactsUnseen;
			const canvasUnseen = view === "canvas" ? false : current.canvasUnseen;
			const computerUseUnseen = view === "computerUse" ? false : current.computerUseUnseen;
			const openTabs = normalizeInspectorOpenTabs(current.openTabs, view);
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, view, fallbackView: undefined, openTabs, browserUnseen, artifactsUnseen, canvasUnseen, computerUseUnseen },
				},
			};
		}),
	openInspectorTab: (sessionId, view) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			const openTabs = normalizeInspectorOpenTabs(current.openTabs, view);
			const browserUnseen = isBrowserInspectorView(view) ? false : current.browserUnseen;
			const artifactsUnseen = view === "artifacts" ? false : current.artifactsUnseen;
			const canvasUnseen = view === "canvas" ? false : current.canvasUnseen;
			const computerUseUnseen = view === "computerUse" ? false : current.computerUseUnseen;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, view, fallbackView: undefined, openTabs, browserUnseen, artifactsUnseen, canvasUnseen, computerUseUnseen },
				},
			};
		}),
	closeInspectorTab: (sessionId, view) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			const prevTabs = normalizeInspectorOpenTabs(current.openTabs);
			const index = prevTabs.indexOf(view);
			if (index === -1) return state;
			const nextTabs = prevTabs.filter((tab) => tab !== view);
			const nextView = current.view === view
				? (nextTabs[Math.min(Math.max(index - 1, 0), nextTabs.length - 1)] ?? "summary")
				: current.view;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, openTabs: nextTabs, view: nextView, fallbackView: undefined },
				},
			};
		}),
	setInspectorFallbackView: (sessionId, fallbackView) =>
		set((state) => {
			const current = state.inspectorSessions[sessionId];
			if (!current || current.fallbackView === fallbackView) return state;
			return { inspectorSessions: { ...state.inspectorSessions, [sessionId]: { ...current, fallbackView } } };
		}),
	reorderInspectorTabs: (sessionId, orderedTabs) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			const prevTabs = normalizeInspectorOpenTabs(current.openTabs, current.view);
			const nextTabs = mergeVisibleInspectorTabOrder(prevTabs, orderedTabs);
			if (nextTabs.length === prevTabs.length && nextTabs.every((tab, index) => tab === prevTabs[index])) {
				return state;
			}
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, openTabs: nextTabs },
				},
			};
		}),
	openTaskTab: (sessionId, task) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			const tabs = current.taskTabs ?? [];
			const taskTabs = tabs.some((tab) => tab.task.id === task.id)
				? tabs.map((tab) => (tab.task.id === task.id ? { task } : tab))
				: [...tabs, { task }];
			const openTabs = normalizeInspectorOpenTabs(current.openTabs, "task");
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, isOpen: true, view: "task", fallbackView: undefined, openTabs, taskTabs, activeTaskTab: task.id },
				},
			};
		}),
	selectTaskTab: (sessionId, taskId) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (!current.taskTabs?.some((tab) => tab.task.id === taskId)) return state;
			return { inspectorSessions: { ...state.inspectorSessions, [sessionId]: { ...current, activeTaskTab: taskId } } };
		}),
	showTaskList: (sessionId) =>
		set((state) => {
			const current = state.inspectorSessions[sessionId];
			if (!current?.activeTaskTab) return state;
			return { inspectorSessions: { ...state.inspectorSessions, [sessionId]: { ...current, activeTaskTab: undefined } } };
		}),
	syncTaskTabs: (sessionId, tasks) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			// Agents belong to Subagents; every other task the reading lists joins the list.
			const listed = tasks.filter((task) => task.kind !== "agent");
			const known = current.taskTabs ?? [];
			const added = listed.filter((task) => !known.some((tab) => tab.task.id === task.id)).map((task) => ({ task }));
			let changed = added.length > 0;
			const taskTabs = known.map((tab) => {
				const latest = tasks.find((task) => task.id === tab.task.id);
				if (latest) {
					if (!tab.ended && JSON.stringify(latest) === JSON.stringify(tab.task)) return tab;
					changed = true;
					return { task: latest };
				}
				// A live task that left the reading ended without saying how.
				if (tab.ended || (tab.task.state !== "running" && tab.task.state !== "paused")) return tab;
				changed = true;
				return { ...tab, ended: true };
			});
			// Prune even when no task changed: finished tabs a reading stops listing become eligible then.
			const pruned = pruneTaskTabs(changed ? [...taskTabs, ...added] : known, current.activeTaskTab, current.seenFailedTasks, new Set(listed.map((task) => task.id)));
			if (!changed && pruned.taskTabs === known) return state;
			return { inspectorSessions: { ...state.inspectorSessions, [sessionId]: { ...current, ...pruned } } };
		}),
	acknowledgeFailedTask: (sessionId, task) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			const key = failedTaskKey(task);
			if (current.seenFailedTasks?.includes(key)) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, seenFailedTasks: [...(current.seenFailedTasks ?? []), key] },
				},
			};
		}),
	initializeInspectorSession: (sessionId, hasBrowserContent, hasInspector) =>
		set((state) => {
			// Sessions without an inspector (e.g. orchestrator sessions) must not
			// gain a store entry at all — leave inspectorSessions[sessionId]
			// undefined so callers that key off its presence stay correct.
			if (!hasInspector) return state;
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (current.initialized) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: {
						...current,
						initialized: true,
						openTabs: normalizeInspectorOpenTabs(current.openTabs),
						browserContentRevealed: current.browserContentRevealed ?? hasBrowserContent,
					},
				},
			};
		}),
	setBrowserContentRevealed: (sessionId, browserContentRevealed) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (Boolean(current.browserContentRevealed) === browserContentRevealed) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: {
						...current,
						browserContentRevealed,
						browserUnseen: browserContentRevealed ? current.browserUnseen : false,
					},
				},
			};
		}),
	setBrowserUnseen: (sessionId, browserUnseen) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (Boolean(current.browserUnseen) === browserUnseen) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, browserUnseen },
				},
			};
		}),
	setSubagentsAvailable: (sessionId, subagentsAvailable) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (current.subagentsAvailable === subagentsAvailable || (!subagentsAvailable && !state.inspectorSessions[sessionId])) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, subagentsAvailable },
				},
			};
		}),
	setArtifactsUnseen: (sessionId, artifactsUnseen) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (Boolean(current.artifactsUnseen) === artifactsUnseen) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, artifactsUnseen },
				},
			};
		}),
	setCanvasUnseen: (sessionId, canvasUnseen) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (Boolean(current.canvasUnseen) === canvasUnseen) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, canvasUnseen },
				},
			};
		}),
	setComputerUseUnseen: (sessionId, computerUseUnseen) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (Boolean(current.computerUseUnseen) === computerUseUnseen) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, computerUseUnseen },
				},
			};
		}),
	setFilesChangedOnly: (sessionId, filesChangedOnly) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if ((current.filesChangedOnly ?? true) === filesChangedOnly) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, filesChangedOnly },
				},
			};
		}),
	setFilesSelection: (sessionId, filesSelection) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (current.filesSelection === filesSelection) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, filesSelection },
				},
			};
		}),
	resetFilesSelection: (sessionId) =>
		set((state) => {
			const current = state.inspectorSessions[sessionId];
			if (!current || !current.filesSelection) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, filesSelection: undefined },
				},
			};
		}),
	setFileDisplayMode: (sessionId, path, mode, requestKey) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			const previous = current.fileDisplayModes?.[path];
			if (previous?.mode === mode && previous.requestKey === requestKey) return state;
			return {
				inspectorSessions: {
					...state.inspectorSessions,
					[sessionId]: { ...current, fileDisplayModes: { ...current.fileDisplayModes, [path]: { mode, requestKey } } },
				},
			};
		}),
	setArtifactsView: (sessionId, view) =>
		set((state) => {
			const current = inspectorState(state.inspectorSessions, sessionId);
			if (sameArtifactsView(current.artifactsView, view)) return state;
			return { inspectorSessions: { ...state.inspectorSessions, [sessionId]: { ...current, artifactsView: view } } };
		}),
	setCommandPaletteOpen: (isCommandPaletteOpen) => set({ isCommandPaletteOpen }),
	setNewChatSending: (newChatSending, startingStandaloneTitle) => set({ newChatSending, startingStandaloneTitle }),
	setProjectRestarting: (projectId, restarting, hostId) =>
		set((state) => {
			const restartingProjectIds = new Set(state.restartingProjectIds);
			const key = sessionUiKey(projectId, hostId);
			if (restarting) {
				restartingProjectIds.add(key);
			} else {
				restartingProjectIds.delete(key);
			}
			return { restartingProjectIds };
		}),
	setProjectCreationPending: (pending) => set({ projectCreationPending: pending }),
	setAutoStartOrchestrator: (projectId, autoStart) =>
		set((state) => {
			if (state.autoStartOrchestratorProjectIds.has(projectId) === autoStart) return state;
			const autoStartOrchestratorProjectIds = new Set(state.autoStartOrchestratorProjectIds);
			if (autoStart) autoStartOrchestratorProjectIds.add(projectId);
			else autoStartOrchestratorProjectIds.delete(projectId);
			return { autoStartOrchestratorProjectIds };
		}),
	setProjectProvisioning: (projectId, provisioning, hostId) =>
		set((state) => {
			const provisioningProjectIds = new Set(state.provisioningProjectIds);
			const key = sessionUiKey(projectId, hostId);
			if (provisioning) {
				provisioningProjectIds.add(key);
			} else {
				provisioningProjectIds.delete(key);
			}
			return { provisioningProjectIds };
		}),
	setOrchestratorReplacementError: (projectId, failure) =>
		set((state) => {
			const orchestratorReplacementErrors = { ...state.orchestratorReplacementErrors };
			if (failure) {
				orchestratorReplacementErrors[projectId] = failure;
			} else {
				delete orchestratorReplacementErrors[projectId];
			}
			return { orchestratorReplacementErrors };
		}),
	setOrchestratorStartupError: (projectId, message, hostId) =>
		set((state) => {
			const orchestratorStartupErrors = { ...state.orchestratorStartupErrors };
			const key = sessionUiKey(projectId, hostId);
			if (message) {
				orchestratorStartupErrors[key] = message;
			} else {
				delete orchestratorStartupErrors[key];
			}
			return { orchestratorStartupErrors };
		}),
	showGlobalToast: (title, body, style) => {
		set((state) => {
			const nonce = state.globalToastSequence + 1;
			const options = typeof style === "object" ? style : undefined;
			const tone = options?.tone ?? (style === "error" || style === "info" || style === "success" ? style : "info");
			const placement = options?.placement ?? (style === "top-center" || style === "bottom-right" || style === "bottom-center" ? style : "bottom-right");
			const toast = { title, body, tone, placement, nonce, ...options };
			// With the Notifications revamp, a toast with the key of one still showing
			// replaces it where it is, so work it reports on updates in place instead
			// of jumping to the front.
			const index = toast.dedupeKey && state.developerMode && state.notificationsRevamp
				? state.globalToasts.findIndex((existing) => existing.dedupeKey === toast.dedupeKey)
				: -1;
			const globalToasts = index !== -1
				? state.globalToasts.map((existing, i) => (i === index ? toast : existing))
				: toast.dedupeKey
					? [...state.globalToasts.filter((existing) => existing.dedupeKey !== toast.dedupeKey), toast]
					: [...state.globalToasts, toast];
			return { globalToast: toast, globalToasts, globalToastSequence: nonce };
		});
		// Every error toast in the app passes through here, so this one line counts them all.
		// It is named by the catalog key of its title, never by what it says.
		if (get().globalToast?.tone === "error") uiUsage.errorShown("toast", "toast", undefined, undefined, toastMessageKey(title));
	},
	dismissGlobalToast: (nonce) =>
		set((state) => ({
			globalToasts: state.globalToasts.filter((toast) => toast.nonce !== nonce),
			globalToast: state.globalToast?.nonce === nonce ? null : state.globalToast,
		})),
	clearGlobalToast: () => set({ globalToast: null, globalToasts: [], globalToastSequence: 0 }),
	requestNewTask: (projectId, hostId, options) => {
		// Central gate: every New Task entry point (buttons, sidebar menus,
		// shortcuts) funnels through here, so a project whose orchestrator is
		// still provisioning cannot start tasks before it exists.
		if (get().provisioningProjectIds.has(sessionUiKey(projectId, hostId))) {
			get().showGlobalToast(
				"Project is still being set up",
				"The orchestrator is starting. Try again in a moment.",
				"info",
			);
			return;
		}
		set((state) => {
			newTaskRequestNonce = Math.max(newTaskRequestNonce, state.newTaskRequest?.nonce ?? 0) + 1;
			return { newTaskRequest: { projectId, hostId, cloudProject: options?.cloudProject, report: options?.report, nonce: newTaskRequestNonce } };
		});
	},
	clearNewTaskRequest: () => set((state) => (state.newTaskRequest ? { newTaskRequest: null } : state)),
	setNewTaskLink: (link, hostId = "local") => {
		const { [hostId]: current, ...others } = get().newTaskLinks;
		if ((current ?? null) === link) return true;
		const newTaskLinks = link ? { ...others, [hostId]: link } : others;
		try {
			window.localStorage.setItem(newTaskLinkStorageKey, JSON.stringify(newTaskLinks));
		} catch {
			if (link) return false;
		}
		set({ newTaskLinks });
		return true;
	},
	openArchive: (request) =>
		set(() => {
			archiveModalNonce += 1;
			return { archiveModal: { ...request, nonce: archiveModalNonce } };
		}),
	closeArchive: () => set((state) => (state.archiveModal ? { archiveModal: null } : state)),
	requestWorkspaceFileOpen: (sessionId, path, hostId, source, line) =>
		set((state) => ({
			workspaceFileOpenRequest: {
				sessionId,
				path,
				...(hostId ? { hostId } : {}),
				...(source ? { source } : {}),
				...(line ? { line } : {}),
				nonce: (state.workspaceFileOpenRequest?.nonce ?? 0) + 1,
			},
		})),
	clearWorkspaceFileOpenRequest: (nonce) =>
		set((state) => state.workspaceFileOpenRequest?.nonce === nonce
			? { workspaceFileOpenRequest: null }
			: state),
	requestChatMessageFocus: (sessionId, messageId, text, reviewId) =>
		set((state) => ({
			chatMessageFocusRequest: {
				sessionId,
				messageId,
				text,
				...(reviewId ? { reviewId } : {}),
				nonce: (state.chatMessageFocusRequest?.nonce ?? 0) + 1,
			},
		})),
	clearChatMessageFocusRequest: (nonce) =>
		set((state) => state.chatMessageFocusRequest?.nonce === nonce
			? { chatMessageFocusRequest: null }
			: state),
	requestCreateProject: () => set((state) => ({ createProjectNonce: state.createProjectNonce + 1, createProjectHostId: undefined })),
	requestCreateProjectOn: (hostId) => set((state) => ({ createProjectNonce: state.createProjectNonce + 1, createProjectHostId: hostId })),
	requestCreateCloudProject: () => set((state) => ({ createCloudProjectNonce: Math.max(state.createCloudProjectNonce, state.cloneElsewhereRequest?.nonce ?? 0) + 1 })),
	requestCreateProjectFromPath: (path) =>
		set((state) => ({
			folderDropRequest: { path, nonce: (state.folderDropRequest?.nonce ?? 0) + 1 },
			// Nonces restart with the request, so the handled mark does too.
			folderDropHandledNonce: state.folderDropRequest ? state.folderDropHandledNonce : 0,
		})),
	consumeFolderDropRequest: (nonce) =>
		set((state) => (state.folderDropHandledNonce === nonce ? state : { folderDropHandledNonce: nonce })),
	requestNewShellTerminal: () => set((state) => ({ newShellTerminalNonce: state.newShellTerminalNonce + 1 })),
	setActiveShellTerminal: (activeShellTerminalHandleId) => set({ activeShellTerminalHandleId }),
	setVisibleTerminalKind: (sessionId, kind) =>
		set((state) =>
			state.visibleTerminalKindBySession[sessionId] === kind
				? state
				: { visibleTerminalKindBySession: { ...state.visibleTerminalKindBySession, [sessionId]: kind } },
		),
	clearVisibleTerminalKind: (sessionId) =>
		set((state) => {
			if (!(sessionId in state.visibleTerminalKindBySession)) return state;
			const visibleTerminalKindBySession = { ...state.visibleTerminalKindBySession };
			delete visibleTerminalKindBySession[sessionId];
			return { visibleTerminalKindBySession };
		}),
}));

useUiStore.subscribe((state, previous) => {
	if (state.inspectorSessions !== previous.inspectorSessions) writeInspectorTabs(state.inspectorSessions, previous.inspectorSessions);
});

try {
	getLocalStorage()?.removeItem(retiredNewSidebarDesignStorageKey);
	getLocalStorage()?.removeItem(retiredSideChatsStorageKey);
} catch {
	// Storage can be unavailable (private mode, quota); nothing to clean then.
}

// Hydration synchronizes legacy renderer-only Developer Mode state into the
// main-process updater mirror. Until this completes, the updater is fail-closed.
syncDeveloperModeToUpdater(initialDeveloperModeValue);

export function useResolvedTheme(): Theme {
	return useUiStore((state) => state.resolvedTheme);
}
