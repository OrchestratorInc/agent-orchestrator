import type { WrappedStats } from "./shared/wrapped";
import type { GitHubIssueArtifact, GitHubIssueArtifactResult, GitHubIssueChoice } from "./shared/github-issue-artifact";
import type { TriageResult } from "./main/triage-launch";
import type { BrowserAgentTurn } from "./main/browser-host/types";
import type { VaultListResult } from "./main/browser-vault-ipc";
import type { VaultAuditEntry, VaultItemInput, VaultItemSummary } from "./main/browser-vault-store";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { installRendererErrorHandlers } from "./shared/renderer-error-handlers";
import { APP_MENU_ACTION_CHANNEL, SET_APP_MENU_AVAILABILITY_CHANNEL, type AppMenuActionId, type AppMenuAvailability, APP_SHORTCUT_CHANNEL, APP_SHORTCUT_PRESSED_CHANNEL, type AppShortcutId, CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL, KEYBOARD_SHORTCUTS_HELP_CHANNEL, NEXT_SESSION_SHORTCUT_CHANNEL, NEXT_TAB_SHORTCUT_CHANNEL, NEW_SESSION_SHORTCUT_CHANNEL, NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL, OPEN_SETTINGS_SHORTCUT_CHANNEL, PREVIOUS_SESSION_SHORTCUT_CHANNEL, PREVIOUS_TAB_SHORTCUT_CHANNEL, QUIT_CONFIRM_REQUEST_CHANNEL, QUIT_CONFIRM_RESULT_CHANNEL, SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL, SET_TERMINAL_FOCUSED_CHANNEL, TERMINAL_FONT_SIZE_SHORTCUT_CHANNEL, SET_ARTIFACT_ZOOM_ENGAGED_CHANNEL, ARTIFACT_ZOOM_SHORTCUT_CHANNEL, SET_ARTIFACT_ESCAPE_ARMED_CHANNEL, ARTIFACT_ESCAPE_CHANNEL, type ArtifactZoomAction, type AppShortcutEvent, type KeybindingOverrides, type QuitConfirmRequest } from "./shared/shortcuts";
import { SCROLL_PHASE_CHANNEL, type ScrollPhase } from "./shared/scroll-phase";
import { SIDE_CLOSE_PROTOCOL_VERSION, type SideCloseRequest, type SideCloseState } from "./shared/side-close";
import {
	CHAT_DRAFT_FLUSH_REQUEST_CHANNEL,
	CHAT_DRAFT_FLUSH_RESULT_CHANNEL,
	SET_CHAT_DRAFT_RISK_CHANNEL,
	type ChatDraftBoundaryKind,
	type ChatDraftDialogCopy,
} from "./shared/chat-draft-risk";
import type {
	BrowserAgentActivityState,
	BrowserDevToolsInput,
	BrowserDevToolsState,
	BrowserFindInput,
	BrowserFindState,
	BrowserFindStopInput,
	BrowserNavState,
	BrowserRect,
	BrowserRuntimeState,
	BrowserTabsState,
} from "./main/browser-view-host";
import type { UserBrowser } from "./main/user-browser";
import {
	TRAY_OPEN_ORCHESTRATOR_CHANNEL,
	TRAY_RENDERER_READY_CHANNEL,
	TRAY_SET_ATTENTION_STATE_CHANNEL,
	type TrayAttentionState,
	type TrayOpenOrchestratorTarget,
} from "./shared/tray";
import type { DaemonStatus } from "./shared/daemon-status";
import type { AgentLoginRequest, AgentLoginResponse } from "./main/agent-login-ipc";
import type { DictationAuthorization } from "./shared/dictation";
import type { SlidePdfRequest } from "./shared/slide-pdf";
import { dictationIpc } from "./shared/dictation-ipc";
import { OPEN_SESSION_DEEP_LINK_CHANNEL, type SlackReturn } from "./shared/deep-links";
import type { RemoteHostView } from "./main/remotes-ipc";
import type { ConnectedHostView } from "./main/remote-registry";
import type { HostUpdateView, RemoteHealth, SavedElsewhere } from "./main/remote-request";
import type {
	EditorHandoffState,
	EditorHandoffStateOptions,
	EditorId,
	EditorPreferenceState,
	OpenArtifactInBrowserInput,
	OpenSessionArtifactsInput,
	ChatPathActionInput,
	OpenSessionTargetInput,
	OpenSessionTargetResult,
} from "./shared/editor-handoff";
import type {
	LocalFileInspectInput,
	LocalFileInspectResult,
	OpenDefaultAppInput,
	OpenDefaultAppResult,
} from "./shared/local-file";
import type { TelemetryBootstrap } from "./shared/telemetry";
import type { CloudPlan } from "./shared/cloud-plan";
import type { LaunchSteps, LaunchTimingStart, ResourceSummary } from "./shared/performance-telemetry";
import {
	TELEMETRY_CLEAR_RENDERER_QUEUES_CHANNEL,
	TELEMETRY_POLICY_CHANGED_CHANNEL,
	TELEMETRY_RENDERER_QUEUES_CLEARED_CHANNEL,
	type RendererTelemetryCaptureInput,
	type RendererTelemetryQueuePurgeRequest,
	type TelemetryPolicyView,
} from "./shared/telemetry-policy";
import type { MigrationState } from "./main/app-state";
import type { PrivacyGuideRequest, PrivacyGuideTarget, PrivacyPane } from "./main/privacy-guide";
import type { NotificationShowResult } from "./shared/notification-holdout";
import { EXIT_FEEDBACK_EVENT_CHANNEL, EXIT_FEEDBACK_REQUEST_CHANNEL, EXIT_FEEDBACK_SECOND_CLOSE_CHANNEL, EXIT_FEEDBACK_STATE_CHANNEL, isExitFeedbackVersion, type ExitFeedbackRequest, type ExitFeedbackState } from "./shared/exit-feedback";
import type { UpdateSettings, UpdateStatus, UpdateInstallResult } from "./main/update-settings";
import type { CloudAccount, CloudPendingSignIn } from "./shared/cloud-account";
import type { CloudSignInLinkResult, CloudSignInState } from "./shared/cloud-sign-in";
import {
	CLOUD_SHARE_PROGRESS_CHANNEL,
	type CloudShareAccess,
	type CloudShareFile,
	type CloudShareGrants,
	type CloudShareInvite,
	type CloudShareInspection,
	type CloudShareInspectOptions,
	type CloudShareLink,
	type CloudShareLinks,
	type CloudShareProgress,
	type CloudSharePublishResult,
	type HostShareLink,
} from "./shared/cloud-share";
import type { MoveArtifactsDownload, MoveArtifactsDownloaded, MoveArtifactsProgress, MoveArtifactsUpload, MoveArtifactsUploaded } from "./shared/cloud-move-artifacts";
import type { LocalLoginInput, LocalRegisterInput } from "./main/cloud-auth-local";
import type { PushFolderInput, PushFolderPreview, PushFolderResult } from "./main/cloud-folder-push";
import type { CloudSigninsPrepared, CloudSigninsSaved } from "./main/cloud-browser-signins";
export type { PushFolderInput, PushFolderPreview, PushFolderResult };
import type {
	CloudCpProxyRequestInit,
	CloudCpProxyResponse,
	CloudCpProxyBinaryRequestInit,
	CloudCpProxyBinaryResponse,
	CloudCpStreamEvent,
} from "./main/cloud-cp-proxy";
import type { UpdateOutcome } from "./shared/update-telemetry";
import type { UiSettings } from "./main/ui-settings";
import type { UpdateCheckOptions } from "./main/auto-updater";
import type { FeatureBuild } from "./main/feature-builds";
import type {
	BrowserAnnotationActionInput,
	BrowserAnnotationCancelPayload,
	BrowserAnnotationCompleteInput,
	BrowserAnnotationDiscardInput,
	BrowserAnnotationModeInput,
	BrowserAnnotationStatePayload,
	BrowserAnnotationSubmitPayload,
} from "./shared/browser-annotations";
import type {
	BrowserProfile,
	BrowserProfileListState,
	BrowserProfileUsageResult,
	BrowserProfileDeleteResult,
	BrowserProfileMenuInput,
	BrowserProfileSelectInput,
	BrowserProfileSwitchConfirmRequest,
	BrowserProfileSwitchFailure,
	BrowserProfileViewState,
} from "./shared/browser-profiles";
import type {
	BrowserHistorySuggestion,
	BrowserImportDiscovery,
	BrowserImportDiscoveryRequest,
	BrowserImportProgress,
	BrowserImportRequest,
	BrowserImportResult,
} from "./shared/browser-profile-import";
import type {
	BrowserDownloadActionInput,
	BrowserDownloadsState,
} from "./shared/browser-downloads";

if (typeof document !== "undefined") {
	const markNativeBrowserComposition = () => {
		const root = document.documentElement;
		if (root) {
			root.dataset.nativeBrowserComposition = "true";
			root.dataset.aoPlatform = process.platform;
		}
	};
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", markNativeBrowserComposition, { once: true });
	} else {
		markNativeBrowserComposition();
	}
}

export type BrowserBoundsInput = {
	viewId: string;
	revision: number;
	rect: BrowserRect;
	visible: boolean;
};

export type BrowserBoundsApplied = BrowserBoundsInput;

export type BrowserNavigateInput = {
	viewId: string;
	url: string;
	preview?: boolean;
};

export type ImportFolderMode = "project" | "workspace";

export type ImportRepoScan = {
	name: string;
	path: string;
	relativePath: string;
	branch: string;
	remote: string;
	hasRemote: boolean;
	isRepo: boolean;
	hasCommit: boolean;
	status?: "ok" | "error";
	reason?: string;
	needsGitInit?: boolean;
};

export type ImportFolderScan = {
	path: string;
	repos: ImportRepoScan[];
	setupWarning?: string;
};

// A folder-drop path can arrive (cold start, or an early second-instance)
// before ShellLayout's own effect has registered app.onOpenFolderPath's
// listener below — React mounts TrayRuntime's child effect (which pings
// main.ts's readiness flush) before ShellLayout's parent effect that installs
// this listener. One dispatcher registered here, at preload module load
// (guaranteed to run before any renderer/React code), either forwards
// directly to the active listener or buffers a path that arrives too early —
// never both, so a normally delivered path can never be left in the buffer
// to be replayed by a later resubscription.
let bufferedOpenFolderPath: string | null = null;
let activeOpenFolderPathListener: ((path: string) => void) | null = null;
ipcRenderer.on("app:openFolderPath", (_event, path: string) => {
	if (activeOpenFolderPathListener) {
		activeOpenFolderPathListener(path);
	} else {
		bufferedOpenFolderPath = path;
	}
});

// A session deep link (ao-app://sessions/…) flushed by main on renderer ready
// races the same way as the folder path above: the readiness ping comes from a
// child effect, before ShellLayout subscribes. Same dispatcher-and-buffer.
// The payload is the raw URL; the shell re-reads it as its in-app ao:// form.
let bufferedSessionDeepLink: string | null = null;
let activeSessionDeepLinkListener: ((rawUrl: string) => void) | null = null;
function isSessionDeepLinkUrl(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("ao-app://");
}
ipcRenderer.on(OPEN_SESSION_DEEP_LINK_CHANNEL, (_event, target: unknown) => {
	if (!isSessionDeepLinkUrl(target)) return;
	if (activeSessionDeepLinkListener) {
		activeSessionDeepLinkListener(target);
	} else {
		bufferedSessionDeepLink = target;
	}
});

// A billing return (ao-app://billing) flushed on the shell's readiness ping
// races ShellLayout's settings subscription exactly like the channels above —
// the ping comes from a child effect, before the parent effect subscribes.
// Same dispatcher-and-buffer. A keyboard/menu open-settings event can only
// exist once a shell exists to carry it, so replaying the one buffered event
// on subscription honors the user's intent rather than dropping it.
let bufferedOpenSettings: string | undefined = undefined;
let hasBufferedOpenSettings = false;
let activeOpenSettingsListener: ((section?: string) => void) | null = null;
ipcRenderer.on(OPEN_SETTINGS_SHORTCUT_CHANNEL, (_event, section?: unknown) => {
	const payload = typeof section === "string" ? section : undefined;
	if (activeOpenSettingsListener) {
		activeOpenSettingsListener(payload);
	} else {
		bufferedOpenSettings = payload;
		hasBufferedOpenSettings = true;
	}
});

let activeChatDraftFlushListener: ((requestId: number) => void) | null = null;
ipcRenderer.on(CHAT_DRAFT_FLUSH_REQUEST_CHANNEL, (_event, requestId: unknown) => {
	if (typeof requestId !== "number") return;
	if (activeChatDraftFlushListener) {
		try {
			activeChatDraftFlushListener(requestId);
		} catch {
			ipcRenderer.send(CHAT_DRAFT_FLUSH_RESULT_CHANNEL, requestId, []);
		}
	} else {
		ipcRenderer.send(CHAT_DRAFT_FLUSH_RESULT_CHANNEL, requestId, []);
	}
});

let currentTelemetryPolicy: TelemetryPolicyView | null = null;
const telemetryPolicyListeners = new Set<(view: TelemetryPolicyView) => void>();
const rendererQueuePurgeListeners = new Set<() => void | Promise<void>>();
// Errors raised before the first policy arrives (module load, first render)
// used to be dropped. Hold a few and forward them once the policy is known;
// main still applies consent, so an opted-out policy discards them there.
const PENDING_CAPTURE_LIMIT = 20;
let pendingTelemetryCaptures: RendererTelemetryCaptureInput[] = [];
function flushPendingTelemetryCaptures(view: TelemetryPolicyView): void {
	const held = pendingTelemetryCaptures;
	pendingTelemetryCaptures = [];
	for (const input of held) void ipcRenderer.invoke("telemetry:capture", { ...input, consentGeneration: view.consentGeneration }).catch(() => false);
}
function applyTelemetryPolicy(view: TelemetryPolicyView): void {
	currentTelemetryPolicy = view;
	flushPendingTelemetryCaptures(view);
	for (const listener of telemetryPolicyListeners) listener(view);
}
ipcRenderer.on(TELEMETRY_POLICY_CHANGED_CHANNEL, (_event, view: TelemetryPolicyView) => {
	applyTelemetryPolicy(view);
});
ipcRenderer.on(TELEMETRY_CLEAR_RENDERER_QUEUES_CHANNEL, (_event, request: unknown) => {
	if (!isRendererQueuePurgeRequest(request)) return;
	pendingTelemetryCaptures = [];
	void Promise.allSettled([...rendererQueuePurgeListeners].map((listener) => Promise.resolve().then(listener)))
		.then((results) => {
			ipcRenderer.send(TELEMETRY_RENDERER_QUEUES_CLEARED_CHANNEL, {
				requestId: request.requestId,
				ok: results.length > 0 && results.every((result) => result.status === "fulfilled"),
			});
		});
});

function isRendererQueuePurgeRequest(value: unknown): value is RendererTelemetryQueuePurgeRequest {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const request = value as Record<string, unknown>;
	return Object.keys(request).length === 1 && typeof request.requestId === "string" && request.requestId.length <= 64;
}

// Control-plane requests this page has running, by requestId.
const requestsInFlight = new Map<string, Promise<CloudCpProxyResponse>>();

// Binary control-plane requests this page has running, by requestId.
const binaryRequestsInFlight = new Map<string, Promise<CloudCpProxyBinaryResponse>>();

function trackCloudRequest<T>(requests: Map<string, Promise<T>>, requestId: string | undefined, pending: Promise<NoInfer<T>>): Promise<T> {
	if (!requestId) return pending;
	requests.set(requestId, pending);
	return pending.finally(() => {
		if (requests.get(requestId) === pending) requests.delete(requestId);
	});
}

/** Artifact copies running for this page; a reload cancels them, and a retry picks up what arrived. */
const artifactMovesInFlight = new Set<string>();

function moveArtifacts<T>(channel: string, input: { requestId: string }): Promise<T> {
	artifactMovesInFlight.add(input.requestId);
	return (ipcRenderer.invoke(channel, input) as Promise<T>).finally(() => artifactMovesInFlight.delete(input.requestId));
}

// Synchronous so the renderer's first frame can be the onboarding rather than
// the startup screen; main answers from a value it read at its own launch.
const firstRunLaunch = (() => {
	try {
		return ipcRenderer.sendSync("appState:firstRunLaunch") === true;
	} catch {
		return false;
	}
})();

const sideBySide = (() => {
	try {
		return ipcRenderer.sendSync("appState:sideBySide") === true;
	} catch {
		return false;
	}
})();

const localOnly = (() => {
	try {
		return ipcRenderer.sendSync("appState:localOnly") === true;
	} catch {
		return false;
	}
})();

const api = {
	wrapped: {
		stats: () => ipcRenderer.invoke("wrapped:stats") as Promise<WrappedStats | null>,
		prefetch: () => ipcRenderer.send("wrapped:prefetch"),
	},
	triage: {
		launch: () => ipcRenderer.invoke("triage.launch") as Promise<TriageResult>,
	},
	dictation: {
		...dictationIpc(ipcRenderer),
		authorize: () => ipcRenderer.invoke("dictation:authorize") as Promise<DictationAuthorization>,
	},
	app: {
		getVersion: () => ipcRenderer.invoke("app:getVersion") as Promise<string>,
		/** Writes localStorage to disk now; Chromium does so only seconds later. */
		flushStorage: () => ipcRenderer.send("app:flushStorage"),
		chooseDirectory: (input?: string | { title?: string; defaultPath?: string }) => ipcRenderer.invoke("app:chooseDirectory", input) as Promise<string | null>,
		chooseDirectories: (title: string) => ipcRenderer.invoke("app:chooseDirectories", title) as Promise<string[]>,
		chooseZipFile: (title: string) => ipcRenderer.invoke("app:chooseZipFile", title) as Promise<string | null>,
		checkGitRepository: (remoteUrl: string) => ipcRenderer.invoke("app:checkGitRepository", remoteUrl) as Promise<boolean>,
		openExternal: (url: string) => ipcRenderer.invoke("app:openExternal", url) as Promise<void>,
		showPrivacyGuide: (request: PrivacyGuideRequest) => ipcRenderer.invoke("app:showPrivacyGuide", request) as Promise<void>,
		updatePrivacyGuide: (target: PrivacyGuideTarget, granted: Record<PrivacyPane, boolean>) => ipcRenderer.invoke("app:updatePrivacyGuide", target, granted) as Promise<boolean>,
		closePrivacyGuide: () => ipcRenderer.invoke("app:closePrivacyGuide") as Promise<void>,
		getAppPrivacy: () => ipcRenderer.invoke("app:getAppPrivacy") as Promise<Record<PrivacyPane, boolean> | undefined>,
		requestAppPrivacy: () => ipcRenderer.invoke("app:requestAppPrivacy") as Promise<Record<PrivacyPane, boolean> | undefined>,
		openChromeExtensions: () => ipcRenderer.invoke("app:openChromeExtensions") as Promise<void>,
		scanImportFolder: (input: { path: string; mode: ImportFolderMode }) =>
			ipcRenderer.invoke("app:scanImportFolder", input) as Promise<ImportFolderScan>,
		checkAncestorRepo: (path: string) =>
			ipcRenderer.invoke("app:checkAncestorRepo", path) as Promise<string | undefined>,
		getRepositoryBranch: (path: string) =>
			ipcRenderer.invoke("app:getRepositoryBranch", path) as Promise<string | undefined>,
		getGitHubLogin: (repoPath?: string) => ipcRenderer.invoke("app:getGitHubLogin", repoPath) as Promise<string>,
		findArtifactIssues: (repo: string, query: string) => ipcRenderer.invoke("app:findArtifactIssues", repo, query) as Promise<GitHubIssueChoice[]>,
		publishIssueArtifact: (input: GitHubIssueArtifact) => ipcRenderer.invoke("app:publishIssueArtifact", input) as Promise<GitHubIssueArtifactResult>,
		listGitHubRepos: (query: string) =>
			ipcRenderer.invoke("app:listGitHubRepos", query) as Promise<Array<{ fullName: string; description: string; isPrivate: boolean; url: string; avatarUrl: string }>>,
		getCachedGitHubOwners: () => ipcRenderer.invoke("app:getCachedGitHubOwners") as Promise<Array<{ login: string; avatarUrl: string }>>,
		refreshGitHubOwners: () => ipcRenderer.invoke("app:refreshGitHubOwners") as Promise<Array<{ login: string; avatarUrl: string }>>,
		checkGitHubRepositoryAvailability: (input: { owner: string; name: string }) =>
			ipcRenderer.invoke("app:checkGitHubRepositoryAvailability", input) as Promise<{ available: boolean; message?: string }>,
		// Resolves a dropped File's real filesystem path. Synchronous passthrough
		// (not ipcRenderer.invoke — a File can't cross that boundary) so it must be
		// called directly on the File from a drop event, in the same tick, per
		// Electron's documented webUtils usage.
		getPathForFile: (file: File) => webUtils.getPathForFile(file),
		// Fired by the main process when a folder is dropped onto the app's
		// taskbar icon/shortcut (cold start or an already-running instance).
		onOpenFolderPath: (listener: (path: string) => void) => {
			activeOpenFolderPathListener = listener;
			if (bufferedOpenFolderPath) {
				const path = bufferedOpenFolderPath;
				bufferedOpenFolderPath = null;
				listener(path);
			}
			return () => {
				if (activeOpenFolderPathListener === listener) activeOpenFolderPathListener = null;
			};
		},
		// Fired by the main process for ao-app://sessions/… deep links from
		// external tools; the payload is the raw URL and the shell resolves it
		// with the same session-links path as in-app ao:// links.
		onOpenSessionDeepLink: (listener: (rawUrl: string) => void) => {
			activeSessionDeepLinkListener = listener;
			if (bufferedSessionDeepLink) {
				const target = bufferedSessionDeepLink;
				bufferedSessionDeepLink = null;
				listener(target);
			}
			return () => {
				if (activeSessionDeepLinkListener === listener) activeSessionDeepLinkListener = null;
			};
		},
		// Fired by the main process when the app-level new-session shortcut
		// (⌘N / Ctrl+Shift+N) is pressed in any web contents.
		onNewSessionShortcut: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(NEW_SESSION_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(NEW_SESSION_SHORTCUT_CHANNEL, wrapped);
			};
		},
		onKeyboardShortcutsHelp: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(KEYBOARD_SHORTCUTS_HELP_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(KEYBOARD_SHORTCUTS_HELP_CHANNEL, wrapped);
			};
		},
		// ⌘Q on macOS: show the quit confirm, then answer with resolveQuitConfirm.
		onQuitConfirmRequest: (listener: (request: QuitConfirmRequest) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, request?: Partial<QuitConfirmRequest>) =>
				listener({ keepsRunning: request?.keepsRunning === true });
			ipcRenderer.on(QUIT_CONFIRM_REQUEST_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(QUIT_CONFIRM_REQUEST_CHANNEL, wrapped);
			};
		},
		resolveQuitConfirm: (confirmed: boolean) => ipcRenderer.send(QUIT_CONFIRM_RESULT_CHANNEL, confirmed),
		// First-day exit feedback: main holds the quit until reportExitFeedback("done").
		onExitFeedbackRequest: (listener: (request: ExitFeedbackRequest) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, request?: Partial<ExitFeedbackRequest>) => {
				if (isExitFeedbackVersion(request?.version)) listener({ version: request.version });
			};
			ipcRenderer.on(EXIT_FEEDBACK_REQUEST_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(EXIT_FEEDBACK_REQUEST_CHANNEL, wrapped);
			};
		},
		onExitFeedbackSecondClose: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(EXIT_FEEDBACK_SECOND_CLOSE_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(EXIT_FEEDBACK_SECOND_CLOSE_CHANNEL, wrapped);
			};
		},
		reportExitFeedback: (state: ExitFeedbackState) => ipcRenderer.send(EXIT_FEEDBACK_STATE_CHANNEL, state),
		// Fired by the main process when ⌘T / Ctrl+T is pressed in any web contents,
		// including while focus is inside a terminal pane.
		onNewShellTerminalShortcut: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL, wrapped);
			};
		},
		onCloseShellTerminalShortcut: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL, wrapped);
			};
		},
		setCloseShellTerminalShortcutEnabled: (enabled: boolean) => {
			ipcRenderer.send(SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL, enabled);
		},
		setChatDraftRisk: (risks: readonly ChatDraftBoundaryKind[], copy?: ChatDraftDialogCopy) => {
			ipcRenderer.send(SET_CHAT_DRAFT_RISK_CHANNEL, risks, copy);
		},
		onChatDraftFlushRequest: (listener: (requestId: number) => void) => {
			activeChatDraftFlushListener = listener;
			return () => {
				if (activeChatDraftFlushListener === listener) activeChatDraftFlushListener = null;
			};
		},
		resolveChatDraftFlush: (requestId: number, risks: readonly ChatDraftBoundaryKind[], copy?: ChatDraftDialogCopy) => {
			ipcRenderer.send(CHAT_DRAFT_FLUSH_RESULT_CHANNEL, requestId, risks, copy);
		},
		onOpenSettingsShortcut: (listener: (section?: string) => void) => {
			activeOpenSettingsListener = listener;
			if (hasBufferedOpenSettings) {
				hasBufferedOpenSettings = false;
				listener(bufferedOpenSettings);
			}
			return () => {
				if (activeOpenSettingsListener === listener) activeOpenSettingsListener = null;
			};
		},
		onPreviousSessionShortcut: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(PREVIOUS_SESSION_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(PREVIOUS_SESSION_SHORTCUT_CHANNEL, wrapped);
			};
		},
		onNextSessionShortcut: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(NEXT_SESSION_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(NEXT_SESSION_SHORTCUT_CHANNEL, wrapped);
			};
		},
		onPreviousTabShortcut: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(PREVIOUS_TAB_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(PREVIOUS_TAB_SHORTCUT_CHANNEL, wrapped);
			};
		},
		onNextTabShortcut: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(NEXT_TAB_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(NEXT_TAB_SHORTCUT_CHANNEL, wrapped);
			};
		},
		onShortcut: (listener: (event: AppShortcutEvent) => void) => {
			const wrapped = (_event: unknown, shortcut: AppShortcutEvent) => listener(shortcut);
			ipcRenderer.on(APP_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(APP_SHORTCUT_CHANNEL, wrapped);
			};
		},
		// Each app shortcut chord main claimed, by id, for the usage counts.
		onShortcutPressed: (listener: (id: AppShortcutId) => void) => {
			const wrapped = (_event: unknown, id: AppShortcutId) => listener(id);
			ipcRenderer.on(APP_SHORTCUT_PRESSED_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(APP_SHORTCUT_PRESSED_CHANNEL, wrapped);
			};
		},
		// Tells main the first frame that shows the workspace is on screen.
		reportSessionsShown: () => ipcRenderer.send("app:sessionsShown"),
		setMenuAvailability: (availability: AppMenuAvailability) => {
			ipcRenderer.send(SET_APP_MENU_AVAILABILITY_CHANNEL, availability);
		},
		onMenuAction: (listener: (action: AppMenuActionId) => void) => {
			const wrapped = (_event: unknown, action: AppMenuActionId) => listener(action);
			ipcRenderer.on(APP_MENU_ACTION_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(APP_MENU_ACTION_CHANNEL, wrapped);
			};
		},
		onScrollPhase: (listener: (phase: ScrollPhase) => void) => {
			const wrapped = (_event: unknown, phase: ScrollPhase) => listener(phase);
			ipcRenderer.on(SCROLL_PHASE_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(SCROLL_PHASE_CHANNEL, wrapped);
			};
		},
	},
	terminal: {
		saveDroppedFile: (input: { name: string; bytes: Uint8Array }) =>
			ipcRenderer.invoke("terminal:saveDroppedFile", input) as Promise<string>,
		setFocused: (focused: boolean, handlesFontSize = false) =>
			ipcRenderer.send(SET_TERMINAL_FOCUSED_CHANNEL, focused, handlesFontSize),
		onFontSizeShortcut: (listener: (delta: -1 | 1) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, delta: -1 | 1) => listener(delta);
			ipcRenderer.on(TERMINAL_FONT_SIZE_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(TERMINAL_FONT_SIZE_SHORTCUT_CHANNEL, wrapped);
			};
		},
	},
	artifactZoom: {
		/** Whether an artifact viewer that can zoom is under the pointer or holds focus; main then claims the zoom chords. */
		setEngaged: (engaged: boolean) => ipcRenderer.send(SET_ARTIFACT_ZOOM_ENGAGED_CHANNEL, engaged),
		onShortcut: (listener: (action: ArtifactZoomAction) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, action: ArtifactZoomAction) => listener(action);
			ipcRenderer.on(ARTIFACT_ZOOM_SHORTCUT_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(ARTIFACT_ZOOM_SHORTCUT_CHANNEL, wrapped);
			};
		},
	},
	artifactEscape: {
		/** Whether a full-screen artifact viewer or artifact preview is open; main then reports Escape, also from inside a framed page. */
		setArmed: (armed: boolean) => ipcRenderer.send(SET_ARTIFACT_ESCAPE_ARMED_CHANNEL, armed),
		onEscape: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on(ARTIFACT_ESCAPE_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(ARTIFACT_ESCAPE_CHANNEL, wrapped);
			};
		},
	},
	window: {
		getZoomFactor: () => ipcRenderer.invoke("window:getZoomFactor") as Promise<number>,
		onZoomFactor: (listener: (zoomFactor: number) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, zoomFactor: number) => listener(zoomFactor);
			ipcRenderer.on("window:zoom", wrapped);
			return () => { ipcRenderer.off("window:zoom", wrapped); };
		},
		isMaximized: () => ipcRenderer.invoke("window:isMaximized") as Promise<boolean>,
		onMaximized: (listener: (maximized: boolean) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, maximized: boolean) => listener(maximized);
			ipcRenderer.on("window:maximized", wrapped);
			return () => {
				ipcRenderer.off("window:maximized", wrapped);
			};
		},
		isFullScreen: () => ipcRenderer.invoke("window:isFullScreen") as Promise<boolean>,
		onFullScreen: (listener: (fullScreen: boolean) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, fullScreen: boolean) => listener(fullScreen);
			ipcRenderer.on("window:fullscreen", wrapped);
			return () => {
				ipcRenderer.off("window:fullscreen", wrapped);
			};
		},
		isFocused: () => ipcRenderer.invoke("window:isFocused") as Promise<boolean>,
		onFocused: (listener: (focused: boolean) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, focused: boolean) => listener(focused);
			ipcRenderer.on("window:focused", wrapped);
			return () => {
				ipcRenderer.off("window:focused", wrapped);
			};
		},
		dragStart: () => ipcRenderer.send("window:dragStart"),
		dragMove: () => ipcRenderer.send("window:dragMove"),
		dragEnd: () => ipcRenderer.send("window:dragEnd"),
	},
	theme: {
		// Propagate the app's theme preference to Electron's nativeTheme so embedded
		// WebContentsView previews (which follow prefers-color-scheme) stay in sync
		// with the shell. "system" lets both follow the OS.
		set: (preference: "light" | "dark" | "system") => ipcRenderer.invoke("theme:set", preference) as Promise<void>,
		// The OS light/dark appearance, even while the app forces Light or Dark.
		systemAppearance: () => ipcRenderer.invoke("theme:system-appearance") as Promise<"light" | "dark">,
		persistTerminal: (scheme: "light" | "dark") =>
			ipcRenderer.invoke("theme:persist-terminal", scheme) as Promise<void>,
		// The shell goes transparent over a live native browser page, so whatever
		// shows through its unpainted gutters is the native window background.
		setWindowBackground: (color: string, captionSymbolColor?: string) => ipcRenderer.invoke("theme:set-window-background", color, captionSymbolColor) as Promise<void>,
		// macOS only: swap the painted window background for native vibrancy so
		// the translucent shell blurs the desktop behind it.
		setWindowTranslucent: (enabled: boolean) =>
			ipcRenderer.invoke("theme:set-window-translucent", enabled) as Promise<{ applied: boolean; requiresRestart: boolean } | void>,
	},
	menu: {
		action: (action: string) => ipcRenderer.invoke("menu:action", action) as Promise<void>,
		notifyShellFocus: () => ipcRenderer.send("shell:focus"),
	},
	clipboard: {
		writeText: (text: string) => ipcRenderer.invoke("clipboard:writeText", text) as Promise<void>,
		readText: () => ipcRenderer.invoke("clipboard:readText") as Promise<string>,
		writeImage: (bytes: Uint8Array) => ipcRenderer.invoke("clipboard:writeImage", bytes) as Promise<void>,
	},
	chatImage: {
		fetch: (url: string) => ipcRenderer.invoke("chatImage:fetch", url) as Promise<{ bytes: Uint8Array; mimeType: string }>,
		save: (input: { name: string; bytes: Uint8Array }) => ipcRenderer.invoke("chatImage:save", input) as Promise<boolean>,
	},
	artifactMedia: {
		/** Streams an artifact's file to where the person picks: false when they cancel, null for a URL it does not read. An empty name is chosen from the file's type. */
		save: (input: { url: string; name: string }) => ipcRenderer.invoke("artifactMedia:save", input) as Promise<boolean | null>,
	},
	slides: {
		/** Prints a deck's slides to a PDF where the person picks: false when they cancel. */
		exportPdf: (request: SlidePdfRequest) => ipcRenderer.invoke("slides:exportPdf", request) as Promise<boolean>,
	},
	// Cached artifact preview images, rendered once in a hidden window (main/artifact-snapshots.ts).
	artifactSnapshot: {
		paint: (job: unknown, userId: string) => ipcRenderer.invoke("artifactSnapshot:paint", job, userId) as Promise<Uint8Array | null>,
		/** Renders a missing preview; true once it is cached. */
		request: (job: unknown) => ipcRenderer.invoke("artifactSnapshot:request", job) as Promise<boolean>,
	},
	// Session and project share links this device made (main/session-share-urls.ts).
	sessionShareUrls: {
		remember: (baseUrl: string, linkId: string, url: string) =>
			ipcRenderer.invoke("sessionShareUrls:remember", { baseUrl, linkId, url }) as Promise<void>,
		recall: (baseUrl: string, linkIds: readonly string[]) =>
			ipcRenderer.invoke("sessionShareUrls:recall", { baseUrl, linkIds }) as Promise<Record<string, string>>,
		forget: (baseUrl: string, linkIds: readonly string[]) =>
			ipcRenderer.invoke("sessionShareUrls:forget", { baseUrl, linkIds }) as Promise<void>,
	},
	// Share links, published from the share popover's Publish button.
	// The main process reads and uploads the file; the renderer never sees
	// the file or the token. See shared/cloud-share.ts.
	cloudShare: {
		inspect: (file: CloudShareFile, options?: CloudShareInspectOptions) =>
			ipcRenderer.invoke("cloudShare:inspect", file, options) as Promise<CloudShareInspection>,
		available: (baseUrl: string) => ipcRenderer.invoke("cloudShare:available", { baseUrl }) as Promise<boolean | null>,
		list: (baseUrl: string) => ipcRenderer.invoke("cloudShare:list", { baseUrl }) as Promise<CloudShareLinks>,
		/** The links this computer published remote hosts' files to; their daemons list none. */
		hostLinks: (baseUrl: string) => ipcRenderer.invoke("cloudShare:hostLinks", { baseUrl }) as Promise<HostShareLink[]>,
		publish: (file: CloudShareFile) => ipcRenderer.invoke("cloudShare:publish", file) as Promise<CloudSharePublishResult>,
		cancel: () => ipcRenderer.invoke("cloudShare:cancel") as Promise<void>,
		unpublish: (baseUrl: string, shareId: string) => ipcRenderer.invoke("cloudShare:unpublish", { baseUrl, shareId }) as Promise<void>,
		setAccess: (baseUrl: string, shareId: string, access: CloudShareAccess) =>
			ipcRenderer.invoke("cloudShare:setAccess", { baseUrl, shareId, access }) as Promise<CloudShareLink>,
		grants: (baseUrl: string, shareId: string) => ipcRenderer.invoke("cloudShare:grants", { baseUrl, shareId }) as Promise<CloudShareGrants>,
		invite: (baseUrl: string, shareId: string, invite: CloudShareInvite) =>
			ipcRenderer.invoke("cloudShare:invite", { baseUrl, shareId, ...invite }) as Promise<CloudShareGrants>,
		removeGrant: (baseUrl: string, shareId: string, grantId: string) =>
			ipcRenderer.invoke("cloudShare:removeGrant", { baseUrl, shareId, grantId }) as Promise<void>,
		onProgress: (listener: (progress: CloudShareProgress) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, progress: CloudShareProgress) => listener(progress);
			ipcRenderer.on(CLOUD_SHARE_PROGRESS_CHANNEL, wrapped);
			return () => {
				ipcRenderer.off(CLOUD_SHARE_PROGRESS_CHANNEL, wrapped);
			};
		},
	},
	/** Copies a moving session's artifact files to and from Orchestrator Cloud, in the main process. */
	cloudMove: {
		uploadArtifacts: (input: MoveArtifactsUpload) => moveArtifacts<MoveArtifactsUploaded>("cloudMove:uploadArtifacts", input),
		downloadArtifacts: (input: MoveArtifactsDownload) => moveArtifacts<MoveArtifactsDownloaded>("cloudMove:downloadArtifacts", input),
		cancelArtifacts: (requestId: string) => ipcRenderer.send("cloudMove:cancelArtifacts", requestId),
		onArtifactsProgress: (listener: (progress: MoveArtifactsProgress) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, progress: MoveArtifactsProgress) => listener(progress);
			ipcRenderer.on("cloudMove:artifactsProgress", wrapped);
			return () => {
				ipcRenderer.off("cloudMove:artifactsProgress", wrapped);
			};
		},
	},
	cloudArtifact: {
		/** Refuses a file over `maxBytes` (and over the 100 MiB the control plane allows) without reading the rest. */
		fetch: (url: string, maxBytes?: number) => ipcRenderer.invoke("cloudArtifact:fetch", url, maxBytes) as Promise<Uint8Array>,
		/** The file of a link shared with the signed-in person, read by the main process from the link's own view. */
		fetchShared: (linkId: string) => ipcRenderer.invoke("cloudArtifact:fetchShared", linkId) as Promise<{ bytes: Uint8Array; name: string; contentType: string }>,
		/**
		 * Copies the given artifacts of a cloud session to its folder under ~/.ao, replacing an earlier copy, and opens it,
		 * or shows `reveal` in it; with `open: "browser"`, opens the copied `reveal` file in the default browser instead.
		 */
		openFolder: (input: { sessionId: string; files: Array<{ path: string; url: string }>; reveal?: string; open?: "browser" }) =>
			ipcRenderer.invoke("cloudArtifact:openFolder", input) as Promise<void>,
		onFrameNavigated: (listener: (navigation: { url: string; status: number; frameName?: string }) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, navigation: { url: string; status: number; frameName?: string }) => listener(navigation);
			ipcRenderer.on("cloudArtifact:frameNavigated", wrapped);
			return () => {
				ipcRenderer.off("cloudArtifact:frameNavigated", wrapped);
			};
		},
	},
	daemon: {
		getStatus: () => ipcRenderer.invoke("daemon:getStatus") as Promise<DaemonStatus>,
		start: () => ipcRenderer.invoke("daemon:start") as Promise<DaemonStatus>,
		stop: () => ipcRenderer.invoke("daemon:stop") as Promise<DaemonStatus>,
		restart: () => ipcRenderer.invoke("daemon:restart") as Promise<DaemonStatus>,
		onStatus: (listener: (status: DaemonStatus) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, status: DaemonStatus) => listener(status);
			ipcRenderer.on("daemon:status", wrapped);
			return () => {
				ipcRenderer.off("daemon:status", wrapped);
			};
		},
	},
	agentLogin: {
		// Null means no main process can reach the daemon; callers fall back to HTTP.
		request: (input: AgentLoginRequest) => ipcRenderer.invoke("agentLogin:request", input) as Promise<AgentLoginResponse | null>,
	},
	sideChats: {
		protocolVersion: SIDE_CLOSE_PROTOCOL_VERSION,
		mode: "desktop" as "desktop" | "web",
		capture: () => ipcRenderer.invoke("sideChats:capture") as Promise<void>,
		requestClose: (input: SideCloseRequest) => ipcRenderer.invoke("sideChats:requestClose", input) as Promise<SideCloseState>,
		getCloseState: (sessionId: string) => ipcRenderer.invoke("sideChats:closeState", sessionId) as Promise<SideCloseState>,
		onCloseStateChanged: (listener: (state: SideCloseState) => void) => {
			const wrapped = (_event: unknown, state: SideCloseState) => listener(state);
			ipcRenderer.on("sideChats:closeStateChanged", wrapped);
			return () => { ipcRenderer.removeListener("sideChats:closeStateChanged", wrapped); };
		},
	},
	editorHandoff: {
		pathAction: (input: ChatPathActionInput) => ipcRenderer.invoke("editorHandoff:pathAction", input) as Promise<void>,
		getState: (sessionId: string, options?: EditorHandoffStateOptions) =>
			ipcRenderer.invoke("editorHandoff:getState", sessionId, options) as Promise<EditorHandoffState>,
		getEditors: () => ipcRenderer.invoke("editorHandoff:getEditors") as Promise<EditorPreferenceState>,
		setPreferredEditor: (editorId: EditorId) =>
			ipcRenderer.invoke("editorHandoff:setPreferredEditor", editorId) as Promise<EditorId>,
		open: (input: OpenSessionTargetInput) =>
			ipcRenderer.invoke("editorHandoff:open", input) as Promise<OpenSessionTargetResult>,
		openArtifacts: (input: OpenSessionArtifactsInput) =>
			ipcRenderer.invoke("editorHandoff:openArtifacts", input) as Promise<OpenSessionTargetResult>,
		openArtifactInBrowser: (input: OpenArtifactInBrowserInput) =>
			ipcRenderer.invoke("editorHandoff:openArtifactInBrowser", input) as Promise<void>,
		copyWorkspacePath: (sessionId: string) =>
			ipcRenderer.invoke("editorHandoff:copyWorkspacePath", sessionId) as Promise<void>,
	},
	localFile: {
		inspect: (input: LocalFileInspectInput) =>
			ipcRenderer.invoke("localFile:inspect", input) as Promise<LocalFileInspectResult>,
		openInDefaultApp: (input: OpenDefaultAppInput) =>
			ipcRenderer.invoke("localFile:openInDefaultApp", input) as Promise<OpenDefaultAppResult>,
	},
	telemetry: {
		getBootstrap: async () => {
			const bootstrap = await ipcRenderer.invoke("telemetry:getBootstrap") as TelemetryBootstrap | null;
			if (bootstrap && currentTelemetryPolicy) currentTelemetryPolicy = { ...currentTelemetryPolicy, eventsEnabled: bootstrap.eventsEnabled, consentGeneration: bootstrap.consentGeneration };
			return bootstrap;
		},
		getAnalyticsOptOut: () => ipcRenderer.invoke("telemetry:getAnalyticsOptOut") as Promise<boolean>,
		setAnalyticsOptOut: (optedOut: boolean) => ipcRenderer.invoke("telemetry:setAnalyticsOptOut", optedOut) as Promise<boolean>,
		onAnalyticsOptOut: (listener: (optedOut: boolean) => void) => {
			const wrapped = (_event: unknown, optedOut: boolean) => listener(optedOut);
			ipcRenderer.on("telemetry:analyticsOptOutChanged", wrapped);
			return () => {
				ipcRenderer.off("telemetry:analyticsOptOutChanged", wrapped);
			};
		},
		setCloudUser: (userId: string | null) => ipcRenderer.invoke("telemetry:setCloudUser", userId) as Promise<boolean | "unsupported">,
		setPlan: (plan: CloudPlan) => ipcRenderer.invoke("telemetry:setPlan", plan) as Promise<boolean>,
		getGithubLogin: () => ipcRenderer.invoke("telemetry:getGithubLogin") as Promise<string | null>,
		getLifetimeSessions: () => ipcRenderer.invoke("telemetry:getLifetimeSessions") as Promise<number | null>,
		getDaemonVersion: () => ipcRenderer.invoke("telemetry:getDaemonVersion") as Promise<string | null>,
		getSessionStates: () => ipcRenderer.invoke("telemetry:getSessionStates") as Promise<Record<string, unknown> | null>,
		takeLaunchStart: () => ipcRenderer.invoke("telemetry:takeLaunchStart") as Promise<LaunchTimingStart | null>,
		takeResourceSummary: () => ipcRenderer.invoke("telemetry:takeResourceSummary") as Promise<ResourceSummary | null>,
		launchSteps: () => ipcRenderer.invoke("telemetry:launchSteps") as Promise<LaunchSteps | null>,
		claimFirstOpen: () => ipcRenderer.invoke("telemetry:claimFirstOpen") as Promise<"claimed" | "ineligible" | "unknown">,
		claimWebDownload: () => ipcRenderer.invoke("telemetry:claimWebDownload") as Promise<{ websiteDistinctId: string; minutesSinceDownload: number } | null>,
		// A finished exit feedback event, posted by main so it survives the quit.
		sendExitFeedbackEvent: (event: Record<string, unknown>) => ipcRenderer.send(EXIT_FEEDBACK_EVENT_CHANNEL, event),
		getPolicy: async () => {
			const view = await ipcRenderer.invoke("telemetry:getPolicy") as TelemetryPolicyView;
			applyTelemetryPolicy(view);
			return view;
		},
		setEventsEnabled: (eventsEnabled: boolean) => ipcRenderer.invoke("telemetry:setEventsEnabled", { eventsEnabled, expectedGeneration: currentTelemetryPolicy?.consentGeneration ?? "" }) as Promise<TelemetryPolicyView>,
		onPolicy: (listener: (view: TelemetryPolicyView) => void) => { telemetryPolicyListeners.add(listener); if (currentTelemetryPolicy) listener(currentTelemetryPolicy); return () => telemetryPolicyListeners.delete(listener); },
		onClearQueues: (listener: () => void | Promise<void>) => { rendererQueuePurgeListeners.add(listener); return () => rendererQueuePurgeListeners.delete(listener); },
		capture: (input: RendererTelemetryCaptureInput) => {
			if (!currentTelemetryPolicy) {
				if (pendingTelemetryCaptures.length < PENDING_CAPTURE_LIMIT) pendingTelemetryCaptures.push(input);
				return Promise.resolve(false);
			}
			return ipcRenderer.invoke("telemetry:capture", { ...input, consentGeneration: currentTelemetryPolicy.consentGeneration }) as Promise<boolean>;
		},
	},
	browser: {
		reconnectRuntime: () => ipcRenderer.invoke("browser:runtime:reconnect") as Promise<void>,
		giveBack: (input: { viewId: string; holdId?: string }) => ipcRenderer.invoke("browser:giveBack", input) as Promise<void>,
		setAgentTurns: (turns: BrowserAgentTurn[]) =>
			ipcRenderer.invoke("browser:agentTurns", turns) as Promise<void>,
		getRuntimeState: () => ipcRenderer.invoke("browser:runtime:state") as Promise<BrowserRuntimeState>,
		nativeCompositionEnabled: true,
		ensure: (sessionId: string, createInitialTab = true) => ipcRenderer.invoke("browser:ensure", sessionId, createInitialTab) as Promise<BrowserNavState>,
		setBounds: (input: BrowserBoundsInput) => ipcRenderer.send("browser:setBounds", input),
		onBoundsApplied: (listener: (result: BrowserBoundsApplied) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, result: BrowserBoundsApplied) => listener(result);
			ipcRenderer.on("browser:boundsApplied", wrapped);
			return () => {
				ipcRenderer.off("browser:boundsApplied", wrapped);
			};
		},
		setOverlayOpen: (open: boolean) => ipcRenderer.send("browser:overlay", open),
		navigate: (input: BrowserNavigateInput) =>
			ipcRenderer.invoke("browser:navigate", input) as Promise<BrowserNavState>,
		historySuggestions: (input: { viewId: string; query: string }) =>
			ipcRenderer.invoke("browser:history:suggest", input) as Promise<BrowserHistorySuggestion[]>,
		historyFavicon: (input: { viewId: string; url: string }) =>
			ipcRenderer.invoke("browser:history:favicon", input) as Promise<string | undefined>,
		clear: (viewId: string) => ipcRenderer.invoke("browser:clear", viewId) as Promise<BrowserNavState>,
		goBack: (viewId: string) => ipcRenderer.invoke("browser:goBack", viewId) as Promise<BrowserNavState>,
		goForward: (viewId: string) => ipcRenderer.invoke("browser:goForward", viewId) as Promise<BrowserNavState>,
		reload: (viewId: string) => ipcRenderer.invoke("browser:reload", viewId) as Promise<BrowserNavState>,
		stop: (viewId: string) => ipcRenderer.invoke("browser:stop", viewId) as Promise<BrowserNavState>,
		/** The person's own browser (Chrome when installed), or null when unavailable. */
		userBrowser: () => ipcRenderer.invoke("browser:userBrowser") as Promise<UserBrowser | null>,
		/** Open the view's current page in the person's own browser. */
		openInUserBrowser: (viewId: string) => ipcRenderer.invoke("browser:openInUserBrowser", viewId) as Promise<UserBrowser>,
		getFindState: (viewId: string) =>
			ipcRenderer.invoke("browser:find:get", viewId) as Promise<BrowserFindState>,
		findInPage: (input: BrowserFindInput) =>
			ipcRenderer.invoke("browser:find", input) as Promise<BrowserFindState>,
		stopFindInPage: (input: BrowserFindStopInput) =>
			ipcRenderer.invoke("browser:find:stop", input) as Promise<BrowserFindState>,
		captureScreenshot: (viewId: string) => ipcRenderer.invoke("browser:captureScreenshot", viewId) as Promise<void>,
		downloads: {
			list: () => ipcRenderer.invoke("browser:downloads:list") as Promise<BrowserDownloadsState>,
			action: (input: BrowserDownloadActionInput) =>
				ipcRenderer.invoke("browser:downloads:action", input) as Promise<BrowserDownloadsState>,
			clear: () => ipcRenderer.invoke("browser:downloads:clear") as Promise<BrowserDownloadsState>,
			onChanged: (listener: (state: BrowserDownloadsState) => void) => {
				const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserDownloadsState) => listener(state);
				ipcRenderer.on("browser:downloadsChanged", wrapped);
				return () => {
					ipcRenderer.off("browser:downloadsChanged", wrapped);
				};
			},
		},
		getTabs: (viewId: string) => ipcRenderer.invoke("browser:getTabs", viewId) as Promise<BrowserTabsState>,
		selectTab: (input: { viewId: string; tabId: string }) =>
			ipcRenderer.invoke("browser:selectTab", input) as Promise<BrowserTabsState>,
		closeTab: (input: { viewId: string; tabId: string }) =>
			ipcRenderer.invoke("browser:closeTab", input) as Promise<BrowserTabsState>,
		detachAgentTabs: (viewId: string) =>
			ipcRenderer.invoke("browser:detachAgentTabs", viewId) as Promise<BrowserTabsState>,
		muteTab: (input: { viewId: string; tabId: string; muted: boolean }) =>
			ipcRenderer.invoke("browser:muteTab", input) as Promise<BrowserTabsState>,
		openTab: (input: { viewId: string; url?: string; preview?: boolean; show?: boolean; address?: string }) =>
			ipcRenderer.invoke("browser:openTab", input) as Promise<BrowserTabsState>,
		getProfile: (viewId: string) =>
			ipcRenderer.invoke("browser:profile:get", viewId) as Promise<BrowserProfileViewState>,
		showProfileMenu: (input: BrowserProfileMenuInput) =>
			ipcRenderer.invoke("browser:profile:menu", input) as Promise<void>,
		selectProfile: (input: BrowserProfileSelectInput) =>
			ipcRenderer.invoke("browser:profile:select", input) as Promise<void>,
		notifyPanelUsed: (viewId: string) => ipcRenderer.send("browser:panelUsed", viewId),
		notifyPanelBlur: (viewId: string) => ipcRenderer.send("browser:panelBlur", viewId),
		// Navigations inside Browser panel tabs, for the usage counts: a closed
		// kind only, never an address.
		onUsage: (listener: (kind: "link_navigation" | "agent_navigation" | "devtools_open") => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, kind: "link_navigation" | "agent_navigation" | "devtools_open") => listener(kind);
			ipcRenderer.on("browser:usage", wrapped);
			return () => {
				ipcRenderer.off("browser:usage", wrapped);
			};
		},
		onFocusLocation: (listener: (viewId: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, viewId: string) => listener(viewId);
			ipcRenderer.on("browser:focusLocation", wrapped);
			return () => {
				ipcRenderer.off("browser:focusLocation", wrapped);
			};
		},
		onFindOpen: (listener: (state: BrowserFindState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserFindState) => listener(state);
			ipcRenderer.on("browser:findOpen", wrapped);
			return () => {
				ipcRenderer.off("browser:findOpen", wrapped);
			};
		},
		setNewTabsInCloud: (viewId: string, enabled: boolean) =>
			ipcRenderer.send("browser:newTabsInCloud", { viewId, enabled }),
		onNewTab: (listener: (viewId: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, viewId: string) => listener(viewId);
			ipcRenderer.on("browser:newTab", wrapped);
			return () => {
				ipcRenderer.off("browser:newTab", wrapped);
			};
		},
		onReopenClosedTab: (listener: (viewId: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, viewId: string) => listener(viewId);
			ipcRenderer.on("browser:reopenClosedTab", wrapped);
			return () => {
				ipcRenderer.off("browser:reopenClosedTab", wrapped);
			};
		},
		onClosePanel: (listener: (viewId: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, viewId: string) => listener(viewId);
			ipcRenderer.on("browser:closePanel", wrapped);
			return () => {
				ipcRenderer.off("browser:closePanel", wrapped);
			};
		},
		devtools: (input: BrowserDevToolsInput) =>
			ipcRenderer.invoke("browser:devtools", input) as Promise<BrowserDevToolsState>,
		destroy: (viewId: string) => ipcRenderer.send("browser:destroy", viewId),
		setAnnotationMode: (input: BrowserAnnotationModeInput) =>
			ipcRenderer.invoke("browser:annotation:setMode", input) as Promise<void>,
		completeAnnotation: (input: BrowserAnnotationCompleteInput) =>
			ipcRenderer.invoke("browser:annotation:complete", input) as Promise<void>,
		discardAnnotations: (input: BrowserAnnotationDiscardInput) =>
			ipcRenderer.invoke("browser:annotation:discard", input) as Promise<void>,
		annotationAction: (input: BrowserAnnotationActionInput) =>
			ipcRenderer.invoke("browser:annotation:action", input) as Promise<void>,
		onNavState: (listener: (state: BrowserNavState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserNavState) => listener(state);
			ipcRenderer.on("browser:navState", wrapped);
			return () => {
				ipcRenderer.off("browser:navState", wrapped);
			};
		},
		onFindState: (listener: (state: BrowserFindState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserFindState) => listener(state);
			ipcRenderer.on("browser:findState", wrapped);
			return () => {
				ipcRenderer.off("browser:findState", wrapped);
			};
		},
		onPageFocus: (listener: (viewId: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, viewId: string) => listener(viewId);
			ipcRenderer.on("browser:pageFocus", wrapped);
			return () => {
				ipcRenderer.off("browser:pageFocus", wrapped);
			};
		},
		onTabsState: (listener: (state: BrowserTabsState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserTabsState) => listener(state);
			ipcRenderer.on("browser:tabsState", wrapped);
			return () => {
				ipcRenderer.off("browser:tabsState", wrapped);
			};
		},
		onAgentActivity: (listener: (state: BrowserAgentActivityState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserAgentActivityState) => listener(state);
			ipcRenderer.on("browser:agentActivity", wrapped);
			return () => {
				ipcRenderer.off("browser:agentActivity", wrapped);
			};
		},
		onRuntimeState: (listener: (state: BrowserRuntimeState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserRuntimeState) => listener(state);
			ipcRenderer.on("browser:runtimeState", wrapped);
			return () => {
				ipcRenderer.off("browser:runtimeState", wrapped);
			};
		},
		onDevToolsState: (listener: (state: BrowserDevToolsState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserDevToolsState) => listener(state);
			ipcRenderer.on("browser:devtoolsState", wrapped);
			return () => {
				ipcRenderer.off("browser:devtoolsState", wrapped);
			};
		},
		onProfileState: (listener: (state: BrowserProfileViewState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserProfileViewState) => listener(state);
			ipcRenderer.on("browser:profileState", wrapped);
			return () => {
				ipcRenderer.off("browser:profileState", wrapped);
			};
		},
		onProfileManage: (listener: (viewId: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, payload: { viewId?: unknown }) => {
				if (typeof payload?.viewId === "string") listener(payload.viewId);
			};
			ipcRenderer.on("browser:profileManage", wrapped);
			return () => {
				ipcRenderer.off("browser:profileManage", wrapped);
			};
		},
		/** The main process needs the user to accept a profile switch that reloads loaded pages. */
		onProfileSwitchConfirm: (listener: (request: BrowserProfileSwitchConfirmRequest) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, payload: { viewId?: unknown; profileId?: unknown }) => {
				if (typeof payload?.viewId !== "string") return;
				if (payload.profileId !== null && typeof payload.profileId !== "string") return;
				listener({ viewId: payload.viewId, profileId: payload.profileId });
			};
			ipcRenderer.on("browser:profileSwitchConfirm", wrapped);
			return () => {
				ipcRenderer.off("browser:profileSwitchConfirm", wrapped);
			};
		},
		onProfileSwitchFailed: (listener: (failure: BrowserProfileSwitchFailure) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, payload: { viewId?: unknown; message?: unknown; reason?: unknown }) => {
				if (typeof payload?.viewId !== "string" || typeof payload.message !== "string") return;
				listener({
					viewId: payload.viewId,
					message: payload.message,
					...(payload.reason === "agent-active" ? { reason: "agent-active" as const } : {}),
				});
			};
			ipcRenderer.on("browser:profileSwitchFailed", wrapped);
			return () => {
				ipcRenderer.off("browser:profileSwitchFailed", wrapped);
			};
		},
		onAnnotationSubmit: (listener: (payload: BrowserAnnotationSubmitPayload) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, payload: BrowserAnnotationSubmitPayload) => listener(payload);
			ipcRenderer.on("browser:annotation:submitted", wrapped);
			return () => {
				ipcRenderer.off("browser:annotation:submitted", wrapped);
			};
		},
		onAnnotationCancel: (listener: (payload: BrowserAnnotationCancelPayload) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, payload: BrowserAnnotationCancelPayload) => listener(payload);
			ipcRenderer.on("browser:annotation:canceled", wrapped);
			return () => {
				ipcRenderer.off("browser:annotation:canceled", wrapped);
			};
		},
		onAnnotationState: (listener: (payload: BrowserAnnotationStatePayload) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, payload: BrowserAnnotationStatePayload) => listener(payload);
			ipcRenderer.on("browser:annotation:state", wrapped);
			return () => {
				ipcRenderer.off("browser:annotation:state", wrapped);
			};
		},
	},
	// Saved site passwords. Write-only for secrets: nothing here returns one.
	vault: {
		list: () => ipcRenderer.invoke("vault:list") as Promise<VaultListResult>,
		save: (input: VaultItemInput) => ipcRenderer.invoke("vault:save", input) as Promise<VaultItemSummary>,
		delete: (id: string) => ipcRenderer.invoke("vault:delete", { id }) as Promise<void>,
		audit: () => ipcRenderer.invoke("vault:audit") as Promise<VaultAuditEntry[]>,
		reset: () => ipcRenderer.invoke("vault:reset") as Promise<void>,
	},
	browserProfiles: {
		list: () => ipcRenderer.invoke("browserProfiles:list") as Promise<BrowserProfileListState>,
		create: (name: string) => ipcRenderer.invoke("browserProfiles:create", { name }) as Promise<BrowserProfile>,
		rename: (input: { id: string; name: string }) =>
			ipcRenderer.invoke("browserProfiles:rename", input) as Promise<BrowserProfile>,
		clear: (id: string) => ipcRenderer.invoke("browserProfiles:clear", { id }) as Promise<void>,
		usage: (id: string) => ipcRenderer.invoke("browserProfiles:usage", { id }) as Promise<BrowserProfileUsageResult>,
		delete: (id: string, confirmedViewIds: string[]) => ipcRenderer.invoke("browserProfiles:delete", { id, confirmedViewIds }) as Promise<BrowserProfileDeleteResult>,
		setDefault: (id: string | null) => ipcRenderer.invoke("browserProfiles:setDefault", { id }) as Promise<void>,
		hasSiteData: (id: string) => ipcRenderer.invoke("browserProfiles:hasSiteData", { id }) as Promise<boolean>,
		discoverImportSources: (input?: BrowserImportDiscoveryRequest) =>
			(input === undefined
				? ipcRenderer.invoke("browserProfiles:import:discover")
				: ipcRenderer.invoke("browserProfiles:import:discover", input)) as Promise<BrowserImportDiscovery>,
		import: (input: BrowserImportRequest) =>
			ipcRenderer.invoke("browserProfiles:import:start", input) as Promise<BrowserImportResult>,
		onImportProgress: (listener: (progress: BrowserImportProgress) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, progress: BrowserImportProgress) => listener(progress);
			ipcRenderer.on("browserProfiles:import:progress", wrapped);
			return () => {
				ipcRenderer.off("browserProfiles:import:progress", wrapped);
			};
		},
	},
	attention: {
		/** Whether the person is using the app now: focused window, recent input, screen unlocked. */
		get: () => ipcRenderer.invoke("attention:get") as Promise<boolean>,
		onChange: (listener: (attended: boolean) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, attended: boolean) => listener(attended);
			ipcRenderer.on("attention:changed", wrapped);
			return () => {
				ipcRenderer.off("attention:changed", wrapped);
			};
		},
	},
	notifications: {
		show: (notification: { id: string; title: string; body?: string; type?: string; watched?: boolean; tag?: string; alertWhenFocused?: boolean }) =>
			ipcRenderer.invoke("notifications:show", notification) as Promise<NotificationShowResult | undefined>,
		setBadge: (count: number) => ipcRenderer.invoke("notifications:setBadge", count) as Promise<void>,
		// While on, the window's timers keep their pace when it is hidden, so an
		// alert that matters most then is not throttled to once a minute.
		keepAlertingInBackground: (enabled: boolean) =>
			ipcRenderer.invoke("notifications:keepAlertingInBackground", enabled) as Promise<void>,
		devBounce: () => ipcRenderer.invoke("notifications:devBounce") as Promise<void>,
		onClick: (listener: (id: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, id: string) => listener(id);
			ipcRenderer.on("notifications:click", wrapped);
			return () => {
				ipcRenderer.off("notifications:click", wrapped);
			};
		},
		onPlaySound: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on("notifications:playSound", wrapped);
			return () => {
				ipcRenderer.off("notifications:playSound", wrapped);
			};
		},
		reportSoundFailure: () => ipcRenderer.send("notifications:soundFailed"),
	},
	tray: {
		setAttentionState: (state: TrayAttentionState) => ipcRenderer.send(TRAY_SET_ATTENTION_STATE_CHANNEL, state),
			onOpenOrchestrator: (listener: (target: TrayOpenOrchestratorTarget) => void) => {
				const wrapped = (_event: Electron.IpcRendererEvent, target: TrayOpenOrchestratorTarget) => listener(target);
				ipcRenderer.on(TRAY_OPEN_ORCHESTRATOR_CHANNEL, wrapped);
				ipcRenderer.send(TRAY_RENDERER_READY_CHANNEL);
			return () => {
				ipcRenderer.off(TRAY_OPEN_ORCHESTRATOR_CHANNEL, wrapped);
			};
		},
	},
	appState: {
		/** Whether this launch opens straight onto first-run onboarding (read once, at load). */
		firstRunLaunch: () => firstRunLaunch,
		/** Whether this is a dev build or runs on its own AO_DATA_DIR or AO_RUN_FILE, beside the user's real install. */
		sideBySide: () => sideBySide,
		localOnly: () => localOnly,
		getMigration: () => ipcRenderer.invoke("appState:getMigration") as Promise<MigrationState>,
		setMigration: (migration: MigrationState) =>
			ipcRenderer.invoke("appState:setMigration", migration) as Promise<void>,
		getExperimentCohort: () => ipcRenderer.invoke("appState:getExperimentCohort") as Promise<number | null>,
		claimFirstRunExperimentExposure: () => ipcRenderer.invoke("appState:claimFirstRunExperimentExposure") as Promise<boolean>,
		getFirstRunProjectPrompt: () => ipcRenderer.invoke("appState:getFirstRunProjectPrompt") as Promise<"pending" | "seen">,
		markFirstRunProjectPromptSeen: () => ipcRenderer.invoke("appState:markFirstRunProjectPromptSeen") as Promise<void>,
	},
	cliLink: {
		inspect: () => ipcRenderer.invoke("cliLink:inspect") as Promise<import("./shared/cli-link").CliLinkView>,
		link: (confirmReplacement: boolean, expectedTarget?: string | null) =>
			ipcRenderer.invoke("cliLink:link", confirmReplacement, expectedTarget) as Promise<import("./shared/cli-link").CliLinkResult>,
		unlink: (confirmReplacement: boolean, expectedTarget?: string | null) =>
			ipcRenderer.invoke("cliLink:unlink", confirmReplacement, expectedTarget) as Promise<import("./shared/cli-link").CliLinkResult>,
		addToPath: () => ipcRenderer.invoke("cliLink:addToPath") as Promise<import("./shared/cli-link").CliLinkView>,
	},
	cliShadow: {
		inspect: (identity?: string) => ipcRenderer.invoke("cliShadow:inspect", identity) as Promise<import("./shared/cli-shadow").CliShadowStatus>,
		replace: (path: string, target: string, identity: string) => ipcRenderer.invoke("cliShadow:replace", path, target, identity) as Promise<import("./shared/cli-shadow").CliShadowReplaceResult>,
		reveal: () => ipcRenderer.invoke("cliShadow:reveal") as Promise<void>,
	},
	updateSettings: {
		get: () => ipcRenderer.invoke("updateSettings:get") as Promise<UpdateSettings>,
		set: (settings: UpdateSettings) => ipcRenderer.invoke("updateSettings:set", settings) as Promise<void>,
		setMacDifferentialUpdates: (enabled: boolean) =>
			ipcRenderer.invoke("updateSettings:setMacDifferentialUpdates", enabled) as Promise<void>,
	},
	systemLoad: {
		// Memory, power and heat for cloud suggestions; read on demand, never logged.
		read: () => ipcRenderer.invoke("systemLoad:read") as Promise<import("./shared/system-load").SystemLoadReading>,
	},
	uiSettings: {
		get: () => ipcRenderer.invoke("uiSettings:get") as Promise<UiSettings>,
		set: (settings: Partial<UiSettings>) => ipcRenderer.invoke("uiSettings:set", settings) as Promise<UiSettings>,
	},
	keybindings: {
		get: () => ipcRenderer.invoke("keybindings:get") as Promise<KeybindingOverrides>,
		set: (overrides: KeybindingOverrides) =>
			ipcRenderer.invoke("keybindings:set", overrides) as Promise<KeybindingOverrides>,
		setRecording: (active: boolean) => ipcRenderer.invoke("keybindings:setRecording", active) as Promise<void>,
	},
	awake: {
		// Main pushes Stay Awake changes on this bridge; stubs set false and keep polling.
		pushes: true,
		// Main reads the daemon's Stay Awake state every 5 s for the menu bar and
		// forwards each change here, so the sidebar need not poll the same endpoint.
		onState: (listener: (state: unknown) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
			ipcRenderer.on("awake:state", wrapped);
			return () => {
				ipcRenderer.off("awake:state", wrapped);
			};
		},
	},
	updates: {
		getStatus: () => ipcRenderer.invoke("updates:getStatus") as Promise<UpdateStatus>,
		check: (options?: UpdateCheckOptions) => ipcRenderer.invoke("updates:check", options) as Promise<void>,
		returnHome: (requestId?: string) => ipcRenderer.invoke("updates:returnHome", requestId) as Promise<void>,
		download: (requestId?: string) => ipcRenderer.invoke("updates:download", requestId) as Promise<void>,
		install: (confirmedVersion?: string) => ipcRenderer.invoke("updates:install", confirmedVersion) as Promise<UpdateInstallResult>,
		// True only when this boot is a genuine post-update relaunch; lets the
		// startup loader swap "Connecting" copy for "Updating / Restarting".
		isPostUpdateRelaunch: () => ipcRenderer.invoke("updates:isPostUpdateRelaunch") as Promise<boolean>,
		relaunch: () => ipcRenderer.invoke("updates:relaunch") as Promise<void>,
		shellShown: () => ipcRenderer.send("updates:shellShown"),
		onStatus: (listener: (status: UpdateStatus) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => listener(status);
			ipcRenderer.on("updates:status", wrapped);
			return () => {
				ipcRenderer.off("updates:status", wrapped);
			};
		},
		// Separate from onStatus: the main process suppresses the *status* for
		// automatic failures but still reports the outcome here.
		onTelemetry: (listener: (outcome: UpdateOutcome) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, outcome: UpdateOutcome) => listener(outcome);
			ipcRenderer.on("updates:telemetry", wrapped);
			return () => {
				ipcRenderer.off("updates:telemetry", wrapped);
			};
		},
	},
	featureBuilds: {
		list: () => ipcRenderer.invoke("featureBuilds:list") as Promise<FeatureBuild[]>,
		getActive: () => ipcRenderer.invoke("featureBuilds:getActive") as Promise<{ pr: number } | null>,
	},
	// Saved AO daemons in ~/.ao/remotes.json. Everything the renderer receives
	// back is password-free (see main/remotes-ipc.ts); a password only travels
	// renderer -> main on add or credential edit. Account host tokens stay in main.
	remotes: {
		list: () => ipcRenderer.invoke("remotes:list", true) as Promise<RemoteHostView[] | { code: string; message: string; expected?: true }>,
		// Saves the account's machines from AO Cloud and forgets the ones it no longer lists.
		syncAccountHosts: (accountId: string) => ipcRenderer.invoke("remotes:syncAccountHosts", accountId) as Promise<void>,
		// Lists a paired host under the signed-in account.
		/** Renames a machine on the account without contacting it; false when the account does not list it. */
		rename: (url: string, name: string) => ipcRenderer.invoke("remotes:rename", url, name) as Promise<boolean>,
		linkAccountHost: (url: string) => ipcRenderer.invoke("remotes:linkAccountHost", url) as Promise<void>,
		add: (input: { label: string; url: string; password: string }, replaceUrl?: string) =>
			ipcRenderer.invoke("remotes:add", input, replaceUrl) as Promise<RemoteHealth | SavedElsewhere>,
		// An edit carries only what changed: an omitted password keeps the saved
		// one, so a rotated credential is fixed without the renderer ever holding
		// the old one.
		update: (url: string, changes: { label?: string; url?: string; password?: string }) =>
			ipcRenderer.invoke("remotes:update", url, changes) as Promise<RemoteHealth>,
		remove: (url: string) => ipcRenderer.invoke("remotes:remove", url) as Promise<void>,
		takePendingAddLink: () => ipcRenderer.invoke("remotes:takePendingAddLink") as Promise<{ label: string; url: string; code: string } | null>,
		onAddLink: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on("remotes:addLink", wrapped);
			return () => {
				ipcRenderer.off("remotes:addLink", wrapped);
			};
		},
		connect: (url: string, hostId?: string) => ipcRenderer.invoke("remotes:connect", url, hostId, true) as Promise<ConnectedHostView | { failure: string }>,
		disconnect: (url: string) => ipcRenderer.invoke("remotes:disconnect", url) as Promise<void>,
		hostUpdate: (url: string) => ipcRenderer.invoke("remotes:hostUpdate", url) as Promise<HostUpdateView | null>,
		checkHostUpdate: (url: string) => ipcRenderer.invoke("remotes:checkHostUpdate", url) as Promise<string>,
		startHostUpdate: (url: string, version?: string) => ipcRenderer.invoke("remotes:startHostUpdate", url, version) as Promise<HostUpdateView | null>,
		logHarnessSync: (line: string) => ipcRenderer.invoke("remotes:logHarnessSync", line) as Promise<void>,
		// The name this machine is listed under on the account's other devices.
		computerName: () => ipcRenderer.invoke("remotes:computerName") as Promise<string>,
		setLend: (hostId: string, kind: "browser" | "screen", on: boolean) => ipcRenderer.invoke("remotes:setLend", hostId, kind, on) as Promise<void>,
		startMove: (hostId: string, sessionId: string, input: { projectId: string; transferId?: string; stopTurn?: boolean; afterTurn?: boolean }) =>
			ipcRenderer.invoke("remotes:startMove", hostId, sessionId, input) as Promise<{ ok: boolean; status: number; body: unknown }>,
		onLendChanged: (listener: () => void) => {
			const handler = () => listener();
			ipcRenderer.on("remotes:lendChanged", handler);
			return () => {
				ipcRenderer.removeListener("remotes:lendChanged", handler);
			};
		},
		previewUrl: (hostId: string, sessionId: string, sourceUrl: string) =>
			ipcRenderer.invoke("remotes:previewUrl", hostId, sessionId, sourceUrl) as Promise<string>,
		// previewUrl for many addresses at once, answered in the same order.
		previewUrls: (hostId: string, requests: Array<{ sessionId: string; sourceUrl: string }>) =>
			ipcRenderer.invoke("remotes:previewUrls", hostId, requests) as Promise<string[]>,
		resolvePreviewUrl: (hostId: string, sessionId: string, viewedUrl: string) =>
			ipcRenderer.invoke("remotes:resolvePreviewUrl", hostId, sessionId, viewedUrl) as Promise<string>,
		// The host's agent browser for the session's agent tab ("" when none).
		agentBrowserUrl: (hostId: string, sessionId: string) =>
			ipcRenderer.invoke("remotes:agentBrowserUrl", hostId, sessionId) as Promise<string>,
		// A preview's address for a browser outside AO; any other URL unchanged.
		externalUrl: (hostId: string, url: string) =>
			ipcRenderer.invoke("remotes:externalUrl", hostId, url) as Promise<string>,
		loopbackReach: (hostId: string) => ipcRenderer.invoke("remotes:loopbackReach", hostId) as Promise<boolean>,
	},
	cloud: {
		getSession: () => ipcRenderer.invoke("cloud:getSession") as Promise<CloudAccount | null>,
		claimPaneSplit: (sessionId: string, requestId: string) =>
			ipcRenderer.invoke("cloud:claimPaneSplit", sessionId, requestId) as Promise<boolean>,
		finishPaneSplit: (sessionId: string, requestId: string, opened: boolean) =>
			ipcRenderer.invoke("cloud:finishPaneSplit", sessionId, requestId, opened) as Promise<void>,
		signIn: () => ipcRenderer.invoke("cloud:signIn") as Promise<void>,
		signOut: () => ipcRenderer.invoke("cloud:signOut") as Promise<void>,
		providerAuthAvailable: (provider: string) => ipcRenderer.invoke("cloud:providerAuthAvailable", provider) as Promise<boolean>,
		cancelProviderAuth: () => ipcRenderer.invoke("cloud:cancelProviderAuth") as Promise<void>,
		connectProviderAuth: (input: { baseUrl: string; provider: string; persistLocalClaudeToken?: boolean; account?: "new" | string }) =>
			ipcRenderer.invoke("cloud:connectProviderAuth", input) as Promise<
				| { accountId: string }
				| string
				| { secret: string; refreshToken?: string; expiresIn?: number; refreshTokenExpiresIn?: number }
				| void
			>,
		// Dev-only local (email/password) sign-in against a loopback Docker CP.
		// Whether the surface is offered is decided in main (unpackaged/dev +
		// loopback); the renderer only mirrors it for UI visibility.
		localAuthAvailable: (cpUrl: string) =>
			ipcRenderer.invoke("cloud:localAuthAvailable", cpUrl) as Promise<boolean>,
		localRegister: (input: LocalRegisterInput) =>
			ipcRenderer.invoke("cloud:localRegister", input) as Promise<CloudAccount>,
		localLogin: (input: LocalLoginInput) =>
			ipcRenderer.invoke("cloud:localLogin", input) as Promise<CloudAccount>,
		onSessionChanged: (listener: (account: CloudAccount | null) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, account: CloudAccount | null) => listener(account);
			ipcRenderer.on("cloud:sessionChanged", wrapped);
			return () => {
				ipcRenderer.off("cloud:sessionChanged", wrapped);
			};
		},
		onSignInState: (listener: (state: CloudSignInState) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: CloudSignInState) => listener(state);
			ipcRenderer.on("cloud:signInState", wrapped);
			return () => {
				ipcRenderer.off("cloud:signInState", wrapped);
			};
		},
		completeSignInLink: (text: string) =>
			ipcRenderer.invoke("cloud:completeSignInLink", text) as Promise<CloudSignInLinkResult>,
		setSignInLinkPromptOpen: (open: boolean) => ipcRenderer.send("cloud:signInLinkPromptOpen", open === true),
		// A shared session's link opened while the app runs (ao-app://share/...).
		onOpenShareLink: (listener: (url: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, url: string) => listener(url);
			ipcRenderer.on("cloud:openShareLink", wrapped);
			return () => {
				ipcRenderer.off("cloud:openShareLink", wrapped);
			};
		},
		// One that arrived before the window was ready, taken once.
		takePendingShareLink: () => ipcRenderer.invoke("cloud:takePendingShareLink") as Promise<string | null>,
		// A published artifact's viewer URL, from "Open on orchestrator" on its web page
		// (ao-app://shared-artifact): the Artifacts page opens it.
		onOpenSharedArtifact: (listener: (viewerUrl: string) => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, viewerUrl: string) => listener(viewerUrl);
			ipcRenderer.on("cloud:openSharedArtifact", wrapped);
			return () => {
				ipcRenderer.off("cloud:openSharedArtifact", wrapped);
			};
		},
		// One that arrived before the window was ready, taken once.
		takePendingSharedArtifact: () => ipcRenderer.invoke("cloud:takePendingSharedArtifact") as Promise<string | null>,
		// Slack answered (ao-app://slack): take it with takePendingSlackReturn.
		onSlackReturn: (listener: () => void) => {
			const wrapped = () => listener();
			ipcRenderer.on("cloud:slackReturn", wrapped);
			return () => {
				ipcRenderer.off("cloud:slackReturn", wrapped);
			};
		},
		takePendingSlackReturn: () => ipcRenderer.invoke("cloud:takePendingSlackReturn") as Promise<SlackReturn | null>,
		// Shows it in its own isolated window when the Artifacts page cannot: signed
		// out of Cloud, or it does not open for this account.
		openSharedArtifactWindow: (viewerUrl: string) => ipcRenderer.invoke("cloud:openSharedArtifactWindow", viewerUrl) as Promise<void>,
		// Uploads a local folder into the empty repository AO Cloud made for it
		// (main/cloud-folder-push.ts); the token stays in main.
		pushFolderToRepository: (input: PushFolderInput) =>
			ipcRenderer.invoke("cloud:pushFolderToRepository", input) as Promise<PushFolderResult>,
		// What uploading a picked folder would do, before anything is uploaded:
		// the secret-looking files it leaves out, or why it cannot go.
		previewFolderUpload: (input: { folder: string }) =>
			ipcRenderer.invoke("cloud:previewFolderUpload", input) as Promise<PushFolderPreview>,
		prepareBrowserSignins: (input: { sourceId: string; profileIds: string[] }) =>
			ipcRenderer.invoke("cloudSignins:prepare", input) as Promise<CloudSigninsPrepared>,
		sendBrowserSignins: (input: { token: string; sites: string[]; orgId: string; projectId: string }) =>
			ipcRenderer.invoke("cloudSignins:send", input) as Promise<CloudSigninsSaved>,
		discardBrowserSignins: () => ipcRenderer.invoke("cloudSignins:discard") as Promise<void>,
		clearBrowserSignins: (input: { orgId: string; projectId: string }) =>
			ipcRenderer.invoke("cloudSignins:clear", input) as Promise<CloudSigninsSaved>,
		// The context a sign-in that just completed added (CloudSignInContext),
		// with its account, taken once; null when there is none.
		takePendingSignIn: () => ipcRenderer.invoke("cloud:takePendingSignIn") as Promise<CloudPendingSignIn | null>,
	},
	// Cloud control-plane transport. The CP has no CORS and the WorkOS bearer
	// token lives only in the main process, so every CP call is proxied through
	// main (main/cloud-cp-proxy.ts), which attaches the token; the token itself
	// never crosses this bridge.
	cloudCp: {
		request: (init: CloudCpProxyRequestInit) => {
			return trackCloudRequest(requestsInFlight, init.requestId, ipcRenderer.invoke("cloudCp:request", init));
		},
		cancelRequest: (requestId: string) => {
			requestsInFlight.delete(requestId);
			ipcRenderer.send("cloudCp:cancelRequest", requestId);
		},
		/**
		 * A request with a bytes body or response (session attachments). Name it
		 * with requestId to cancel it; main ends it after timeoutMs, and on a
		 * reload (pagehide) every one still running is cancelled.
		 */
		requestBinary: (init: CloudCpProxyBinaryRequestInit) => {
			return trackCloudRequest(binaryRequestsInFlight, init.requestId, ipcRenderer.invoke("cloudCp:requestBinary", init));
		},
		/** Abort a binary request by its requestId. */
		cancelBinary: (requestId: string) => {
			binaryRequestsInFlight.delete(requestId);
			ipcRenderer.send("cloudCp:cancelBinary", requestId);
		},
		openStream: (init: CloudCpProxyRequestInit) =>
			ipcRenderer.invoke("cloudCp:openStream", init) as Promise<{ streamId: string }>,
		closeStream: (streamId: string) => {
			ipcRenderer.send("cloudCp:closeStream", streamId);
		},
		/** A cloud session's agent browser for its agent tab; "" when its sandbox has none. */
		agentBrowserUrl: (baseUrl: string, orgId: string, sessionId: string, startBrowser?: boolean) =>
			ipcRenderer.invoke("cloudCp:agentBrowserUrl", baseUrl, orgId, sessionId, startBrowser === true) as Promise<string>,
		/** Loopback HTTP/WS endpoints for a cloud session's isolated virtual desktop. */
		desktopEndpoint: (baseUrl: string, orgId: string, sessionId: string) =>
			ipcRenderer.invoke("cloudCp:desktopEndpoint", baseUrl, orgId, sessionId) as Promise<{ httpUrl: string; wsUrl: string } | null>,
		onStreamEvent: (streamId: string, listener: (event: CloudCpStreamEvent) => void) => {
			const channel = `cloudCp:stream:${streamId}`;
			const wrapped = (_event: Electron.IpcRendererEvent, event: CloudCpStreamEvent) => listener(event);
			ipcRenderer.on(channel, wrapped);
			return () => {
				ipcRenderer.off(channel, wrapped);
			};
		},
	},
};

// A reload or navigation abandons the page that asked: its uploads and
// downloads are cancelled rather than left running in main for no one.
window.addEventListener("pagehide", () => {
	for (const requestId of requestsInFlight.keys()) ipcRenderer.send("cloudCp:cancelRequest", requestId);
	requestsInFlight.clear();
	for (const requestId of binaryRequestsInFlight.keys()) ipcRenderer.send("cloudCp:cancelBinary", requestId);
	binaryRequestsInFlight.clear();
	for (const requestId of artifactMovesInFlight) ipcRenderer.send("cloudMove:cancelArtifacts", requestId);
	artifactMovesInFlight.clear();
});

contextBridge.exposeInMainWorld("ao", api);
contextBridge.executeInMainWorld({ func: installRendererErrorHandlers });
// Entry-module failures cannot ask for policy themselves. Read it from preload
// so held errors still cross the main-owned consent gate if startup aborts.
void ipcRenderer.invoke("telemetry:getPolicy").then((view: TelemetryPolicyView | undefined) => {
	if (view && !currentTelemetryPolicy) applyTelemetryPolicy(view);
}).catch(() => undefined);

export type AoBridge = typeof api;
