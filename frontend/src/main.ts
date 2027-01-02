import { desktopPostHogEnabled } from "./main/posthog-policy";
import { createWrappedStatsCache, wrappedDatabasePath } from "./main/wrapped-cache";
import { AoError, safeSentryCode } from "../../packages/shared/telemetry/ao-error";
import { parseSharedArtifactLink } from "../../packages/shared/artifacts/shared-artifact-link";
import { classifyRemoteHostLink, type RemoteHostAddLink } from "./main/remote-host-link";
import { openSharedArtifact, SHARED_ARTIFACT_VIEWER_ORIGINS } from "./main/shared-artifact-window";
import { installDevRendererFraming } from "./main/dev-frame-ancestors";
import { installShellDownloadGuard } from "./main/shell-downloads";
import type { SideCloseRequest, SideCloseState } from "./shared/side-close";
import { SideCloseRecovery, type SideSnapshotCoverage } from "./main/side-close";
import { SideCloseController } from "./main/side-close-controller";
import { SideLaunchRecovery } from "./main/side-launch-recovery";
import { launchTriageInTerminal } from "./main/triage-launch";
import { initializeDesktopLog } from "./main/desktop-log";
import { localOnly, readLocalOnly, telemetryEnv } from "./main/local-only";
import { syncMacWindowButtons } from "./main/window-chrome";
import { MAC_INTERFACE_V2_EDGE_EXTRA, MAC_TRAFFIC_LIGHT_ROW_HEIGHT, MAC_WINDOW_BUTTON_X, MAC_WINDOW_BUTTON_RADIUS } from "./shared/window-chrome";
import { finishUpdateQuit } from "./main/update-quit";
import { acknowledgeMacUpdateRestart } from "./main/mac-update-progress";
import { consumeUpdateRelaunchFlag } from "./main/update-relaunch-flag";
import {
	app,
	BaseWindow,
	BrowserWindow,
	clipboard,
	ClipboardItem,
	desktopCapturer,
	dialog,
	ipcMain,
	Menu,
	nativeTheme,
	net,
	nativeImage,
	Notification as ElectronNotification,
	powerMonitor,
	protocol,
	safeStorage,
	screen,
	shell,
	session,
	systemPreferences,
	WebContentsView,
	webContents,
	webFrameMain,
	type WebContents,
	type OpenDialogOptions,
} from "electron";
import {
	setRendererSink,
	startAutoUpdates,
	ensureUpdatePrefs,
	checkForUpdatesNow,
	downloadUpdateNow,
	quitAndInstallUpdate,
	isUpdateRestartRequested,
	clearUpdateRestartRequest,
	setUpdateRestartFailureHandler,
	getUpdateStatus,
	recordUpdateDiagnostic,
	setUpdateSettings,
	setMacDifferentialUpdates,
	returnToHome,
	getMacInstallBlocker,
	type UpdateCheckOptions,
} from "./main/auto-updater";
import { REMOTE_APP_UPDATE_ACTION, runRemoteAppUpdate } from "./main/remote-app-update";
import { listFeatureBuilds, getActiveFeatureBuild } from "./main/feature-builds";
import { clearMainSentryCache, initMainSentry, sanitizeRendererCapture, setMainSentryPlan } from "./main/sentry-main";
import { cloudPlan } from "./shared/cloud-plan";
import { TelemetryPolicyAuthority, resolveDesktopDataDir } from "./main/telemetry-policy-file";
import { DesktopTelemetryController } from "./main/desktop-telemetry-controller";
import { TelemetryIdentityController } from "./main/telemetry-identity";
import { readUpdateSettings, type UpdateSettings, type UpdateStatus } from "./main/update-settings";
import { readKeybindingOverrides, writeKeybindingOverrides } from "./main/keybinding-settings";
import { readEditorSettings, writeEditorPreference } from "./main/editor-settings";
import { createEditorHandoff } from "./main/editor-handoff";
import { discoverMacTerminalApps } from "./main/mac-terminal-apps";
import { registerCliLinkIpc } from "./main/cli-link-ipc";
import { registerCliShadowIpc } from "./main/cli-shadow-ipc";
import { registerSystemLoadIpc } from "./main/system-load";
import { createCliShadowShellPath } from "./main/cli-shadow-shell-path";
import { createLoginShellRunner } from "./main/login-shell-runner";
import { cliShadowEnabled } from "./shared/cli-shadow";
import { registerDictationIpc } from "./main/dictation";
import { launchCommand } from "./main/launch-command";
import { createLaunchTiming } from "./main/launch-timing";
import { createResourceSampler } from "./main/resource-sampler";
import type { LaunchSteps, LaunchTimingStart, ResourceSummary } from "./shared/performance-telemetry";
import { readNativeAppIcon } from "./main/native-app-icon";
import { blocksRenderFrameNavigation, cloudArtifactPrefix, createCloudArtifactFrameRegistry } from "./main/render-frame-guard";
import { agentPageRequestAllowed, nearestAgentPage } from "./main/render-frame-network";
import { isAgentPageUrl } from "./shared/agent-page-url";
import {
	decideRelocation,
	inspectInstalledBundle,
	installedBundlePath,
} from "./main/relocation";
import {
	coerceUiSettings,
	DEFAULT_UI_SETTINGS,
	readUiSettings,
	writeUiSettings,
	type UiSettings,
} from "./main/ui-settings";
import { findArtifactIssues, publishIssueArtifact } from "./main/github-issue-artifact";
import type { GitHubIssueArtifact } from "./shared/github-issue-artifact";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { pbkdf2, randomBytes, randomUUID } from "node:crypto";
import { setDefaultResultOrder } from "node:dns";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { type DaemonLaunchSpec, bundledDaemonIdentityError, bundledDaemonMissingMessage, resolveDaemonLaunch } from "./shared/daemon-launch";
import { daemonExitReason } from "./shared/daemon-exit-reason";
import { waitForFile } from "./main/wait-for-file";
import { childStdioDrained } from "./main/child-stdio-drained";
import { createListenPortScanner, defaultRunFilePath, parseRunFile } from "./shared/daemon-discovery";
import type { DaemonStatus } from "./shared/daemon-status";
import { canonicalPathInside, sameCanonicalPath } from "./shared/path-identity";
import {
	dataDirHeld,
	refreshSlowDaemonStartupDetails,
	slowDaemonStartupStatus,
} from "./shared/daemon-startup-status";
import { reloadAppView, toggleAppDevTools } from "./main/app-devtools";
import { acceptLanguages, applyBrowserIdentity, applyUserAgentFallback } from "./main/browser-identity";
import { purgeRootCachesOnce, sweepTemporaryBrowserPartitions } from "./main/browser-storage-cleanup";
import { createUserBrowser } from "./main/user-browser";
import { openChromeExtensionsPage } from "./main/chrome-extensions-page";
import { appShortcutDelivery, attachAppShortcuts, attachShellReloadGuard } from "./main/app-shortcuts";
import { relayScrollPhases } from "./main/scroll-phase";
import { showSpellingSuggestions } from "./main/spelling-menu";
import {
	KEYBOARD_SHORTCUTS_HELP_CHANNEL,
	OPEN_SETTINGS_SHORTCUT_CHANNEL,
	APP_SHORTCUT_PRESSED_CHANNEL,
	QUIT_CONFIRM_REQUEST_CHANNEL,
	QUIT_CONFIRM_RESULT_CHANNEL,
	type QuitConfirmRequest,
	SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL,
	SET_TERMINAL_FOCUSED_CHANNEL,
	SET_ARTIFACT_ZOOM_ENGAGED_CHANNEL,
	SET_ARTIFACT_ESCAPE_ARMED_CHANNEL,
	APP_MENU_ACTION_CHANNEL,
	APP_MENU_COMMAND_IDS,
	SET_APP_MENU_AVAILABILITY_CHANNEL,
	effectiveShortcutBindings,
	isAppMenuActionId,
	shortcutBindingAccelerator,
	type AppMenuAvailability,
	type AppShortcutId,
	type KeybindingOverrides,
} from "./shared/shortcuts";
import { OPEN_SESSION_DEEP_LINK_CHANNEL, isSlackDeepLink, normalizeProjectDeepLink, normalizeSessionDeepLink, parseSlackReturnLink, type SlackReturn } from "./shared/deep-links";
import { createTrayController, type TrayController } from "./main/tray";
import { createTrayLifecycle, isTrayEnabled } from "./main/tray-lifecycle";
import { createDesktopQuitController, hideWindowsForQuit } from "./main/desktop-quit";
import { APP_DISPLAY_NAME, appDisplayName, appIconPath } from "./main/app-identity";
import { readQuitRisk, requestDesktopShutdown, type QuitCheck } from "./main/desktop-shutdown";
import { createDesktopAttention, type DesktopAttention } from "./main/desktop-attention";
import { createQuitConfirmController } from "./main/quit-confirm";
import { trayCatalogs } from "./main/tray-catalog.generated";
import { notificationHeldOut, type NotificationShowResult } from "./shared/notification-holdout";
import { buildQuitEvent, createQuitTelemetry, DAEMON_FLUSH_WAIT_MS, QUIT_EVENT_HOLD_MS, type QuitMethod, type QuitProperties } from "./main/quit-telemetry";
import {
	TRAY_RENDERER_READY_CHANNEL,
	TRAY_SET_ATTENTION_STATE_CHANNEL,
} from "./shared/tray";
import {
	CHAT_DRAFT_FLUSH_REQUEST_CHANNEL,
	CHAT_DRAFT_FLUSH_RESULT_CHANNEL,
	parseChatDraftBoundaryKinds,
	parseChatDraftDialogCopy,
	type ChatDraftDialogCopy,
	SET_CHAT_DRAFT_RISK_CHANNEL,
	type ChatDraftBoundaryKind,
} from "./shared/chat-draft-risk";
import {
	chatDraftUnloadDialog,
	confirmUnsafeChatDraftLeave,
	createChatDraftFlushGate,
	isChatDraftQuitTeardownActive,
	shouldBypassChatDraftWindowCloseGate,
	shouldPreventUnsafeChatDraftClose,
} from "./main/chat-draft-unload";
import {
	type DaemonProbe,
	type DaemonProber,
	expectedDaemonPort,
	parseDaemonProbe,
	resolveDaemonFromPort,
	resolveDaemonFromRunFile,
} from "./shared/daemon-attach";
import {
	browserDaemonOwnershipDecision,
	browserRuntimeRecoveryDecision,
	keepAliveForReplacement,
	portHolderPidToReplace,
	shouldReplaceDaemonForStartup,
} from "./shared/daemon-takeover";
import {
	buildDaemonEnv,
	devDaemonAllowedOrigins,
	resolveShellEnv,
	resolveShellEnvWithSpec,
	resolveWindowsShellProbe,
	type ShellRunner,
} from "./shared/shell-env";
import { DEFAULT_TERMINAL_SHELL, type TerminalShellPreference } from "./shared/ui-locale";
import {
	completeCloudSignInFromPaste,
	handleCloudDeepLink,
	getCloudAccessToken,
	getCloudCredential,
	getCloudSession,
	getCloudSessionCached,
	installCloudIPC,
	registerCloudProtocol,
	resolveCloudAuthDir,
	showCloudSignInFailure,
	protectedStorageAvailable,
	selectLinuxKeyring,
	isSavedSignInHidden,
	readAuthStore,
	recheckSavedSignIn,
	setCloudSignInStateListener,
} from "./main/cloud-auth";
import { createPendingCloudSignIn } from "./main/pending-cloud-sign-in";
import { ensureLinuxUrlHandler, nodeLinuxUrlHandlerDeps, runningAppImagePath } from "./main/linux-url-handler";
import type { CloudSignInLinkResult } from "./shared/cloud-sign-in";
import { installCloudLocalAuthIPC } from "./main/cloud-auth-local";
import {
	classifySessionDeepLink,
	findSessionDeepLinkArg,
	registerSessionProtocol,
} from "./main/session-deep-link";
import { clearShareSnapshots } from "./main/cloud-share";
import { registerCloudMoveArtifactsIpc } from "./main/cloud-move-artifacts";
import { registerCloudShareIpc } from "./main/cloud-share-ipc";
import { DaemonShareLinkRecords } from "./main/cloud-share-links";
import { registerSessionShareUrlsIpc, SessionShareUrls } from "./main/session-share-urls";
import { createCloudAgentProxy } from "./main/cloud-agent-proxy";
import { createCloudDesktopProxy, rendererOriginOf } from "./main/cloud-desktop-proxy";
import { installCloudCpProxy } from "./main/cloud-cp-proxy";
import { clearFolderImports, isChosenFolder, registerCloudFolderPushIpc, rememberChosenFolder } from "./main/cloud-folder-push";
import { registerCloudSigninsIpc } from "./main/cloud-browser-signins";
import { createControlPlaneUrlResolver } from "./main/cloud-control-plane-url";
import { DEFAULT_POSTHOG_HOST, DEFAULT_POSTHOG_PROJECT_KEY } from "./shared/posthog-config";
import { EXIT_FEEDBACK_EVENT_CHANNEL, EXIT_FEEDBACK_REQUEST_CHANNEL, EXIT_FEEDBACK_SECOND_CLOSE_CHANNEL, EXIT_FEEDBACK_STATE_CHANNEL, type ExitFeedbackRequest } from "./shared/exit-feedback";
import { EXIT_FEEDBACK_MARKER, createExitFeedbackFacts, createExitFeedbackGate, createExitFeedbackSender, decideExitFeedback, parseExitFeedbackOverride } from "./main/exit-feedback";
import { daemonSentryDsn, isPublishedSentryBuild } from "./shared/sentry-config";
import { claimWebDownload, webDownloadBuild, type WebDownloadMatch } from "./shared/web-download-match";
import { attachMachineIdHash, boundCloudUserId, buildTelemetryBootstrap, claimFirstOpen, loadOrAssignExperimentCohort, readTelemetryInstallContext, rendererTelemetryEnabled, type TelemetryBootstrap } from "./shared/telemetry";
import { detectCiEnvironment, detectInstallSource } from "./shared/install-environment";
import { readMachineIdHash } from "./main/machine-id";
import {
	TELEMETRY_CLEAR_RENDERER_QUEUES_CHANNEL,
	TELEMETRY_POLICY_CHANGED_CHANNEL,
	TELEMETRY_RENDERER_QUEUES_CLEARED_CHANNEL,
	telemetryPolicyRetryable,
	type RendererTelemetryCapture,
	type TelemetryPolicyView,
} from "./shared/telemetry-policy";
import {
	createBrowserViewHost,
	shouldHandleAppShortcutInBrowserContext,
	type BrowserViewHost,
	type BrowserRuntimeState,
} from "./main/browser-view-host";
import { createBrowserCloseDiagnostics } from "./main/browser-close-diagnostics";
import { repairBrowserProfileCookies } from "./main/browser-cookie-repair";
import { browserProfilePartition } from "./shared/browser-profiles";
import { createBrowserProfileStore } from "./main/browser-profile-store";
import { createProjectBrowserTemporaryLookup } from "./main/browser-project-policy";
import { defaultBrowserProfileName } from "./main/browser-default-profile-name";
import { BrowserHistoryStore } from "./main/browser-history-store";
import { createAwakeTrayMonitor } from "./main/awake-tray";
import { createBrowserDownloadManager } from "./main/browser-download-manager";
import { registerAgentLoginIpc } from "./main/agent-login-ipc";
import { registerChatImageIpc } from "./main/chat-image-ipc";
import { registerArtifactMediaIpc } from "./main/artifact-media-ipc";
import { createArtifactSnapshotStore, registerArtifactSnapshotIpc, registerArtifactSnapshotProtocol } from "./main/artifact-snapshots";
import { ARTIFACT_SNAPSHOT_SCHEME } from "./shared/artifact-snapshot";
import { createLocalFileService, registerLocalFileProtocol } from "./main/local-file";
import { LOCAL_FILE_SCHEME } from "./shared/local-file";
import { createArtifactSnapshotRenderer } from "./main/artifact-snapshot-window";
import { registerSlidePdfIpc } from "./main/slide-pdf-ipc";
import { guardPresenterWindows, presenterWindowResponse } from "./main/presenter-window";
import { pruneCloudArtifactFolders, registerCloudArtifactIpc } from "./main/cloud-artifact-ipc";
import { BrowserProfileImportService } from "./main/browser-profile-import";
import {
	registerBrowserProfileIpc,
	type BrowserProfileIpc,
	type BrowserProfileMenuItem,
} from "./main/browser-profile-ipc";
import { createCredentialFiller } from "./main/browser-vault-fill";
import { registerBrowserVaultIpc } from "./main/browser-vault-ipc";
import { VaultStore } from "./main/browser-vault-store";
import { vaultPlatformSupported } from "./main/browser-vault";
import { createWindowComposition, type WindowComposition } from "./main/window-composition";
import {
	captureWindowState,
	readWindowState,
	readWindowTranslucencyPreference,
	resolveRestoredWindowState,
	writeWindowState,
	writeWindowTranslucencyPreference,
} from "./main/window-state";
import { AgentBrowserRuntime } from "./main/agent-browser-runtime";
import { LendingPanelBrowserRuntime } from "./main/browser-host/lending-runtime";
import type { BrowserAutomationRuntime } from "./main/browser-host/engine-contract";
import { isBrowserEngineAvailable } from "./main/browser-host/repl-sessions";
import { annotatePanelPng } from "./main/browser-panel-annotate";
import { sameBrowserRuntimeIdentity, type BrowserRuntimeIdentity } from "./main/browser-runtime-identity";
import { connectSupervisor, type SupervisorLinkHandle } from "./main/supervisor-link";
import {
	BROWSER_RUNTIME_DISCONNECTED,
	connectBrowserRuntime,
	type BrowserRuntimeLinkHandle,
} from "./main/browser-runtime-link";
import { resolveBrowserRuntimeToken } from "./main/browser-runtime-token";
import { checkRender, measureRender } from "./main/render-check";
import {
	connectBrowserStream,
	type BrowserStreamControl,
	type BrowserStreamLinkHandle,
} from "./main/browser-stream-link";
import type {
	BrowserRemoteInput,
	BrowserRemoteNavigation,
	BrowserRemoteTabAction,
} from "./main/browser-live-types";
import { keepDaemonAlive, shouldLinkOnAttach } from "./main/daemon-owner";
import { planDaemonScope, raiseOomScoreAdj, type DaemonScopePlan } from "./main/linux-daemon-scope";
import { createLifecycleLog, linuxProcessContext, markRunStarted, observeUnhandledRejections, type LifecycleRecord } from "./main/lifecycle-log";
import { planDaemonAutoRestart, daemonExitWasUngraceful } from "./main/daemon-auto-restart";
import { readProcessStartMs } from "./main/process-start";
import { claimFirstRunExperimentExposure, cliLinkFirstLaunchPending, markFirstRunProjectPromptSeen, readFirstRunLaunchSync, readFirstRunProjectPrompt, readMigrationState, spendCliLinkFirstLaunch, updateMigration, writeAppStateMarker, type MigrationState } from "./main/app-state";
import { isAllowedAppExternalURL, openAllowedAppExternalURL } from "./main/external-open";
import { coercePrivacyGuideRequest, CUA_DRIVER_APP_PATH, isPrivacyGuideTarget, PRIVACY_GUIDE_HEIGHT, PrivacyGuide, type PrivacyGuideApp, type PrivacyPane } from "./main/privacy-guide";
import { appBundlePath, readAppPrivacy, requestAppPrivacy, type AppPrivacyGrants } from "./main/app-privacy";
import { watchSettingsWindow } from "./main/settings-window-watch";
import {
	alreadyLooking,
	allowedWhileNotificationsOff,
	createTaggedToasts,
	dockBounceType,
	shouldReplaceBounce,
	shouldSignalAttention,
	shouldToast,
	showsWhileLooking,
	toastSilent,
} from "./main/notification-signals";
import { buildLinuxAppMenuTemplate, buildMacAppMenuTemplate, buildWindowsAppMenuTemplate, coerceAppMenuAvailability, type AppMenuCommands } from "./main/menu";
import { ancestorRepositorySetupWarning, resolveCheckedOutBranch, scanImportFolder } from "./main/import-folder-scan";
import { parseOpenFolderPathArg } from "./main/open-folder-arg";
import { computerName, registerRemotesIpc, remotesFilePath } from "./main/remotes-main";
import { startLentLinks } from "./main/lent-links";
import { startLiveCopy } from "./main/browser-live-copy";
import { sealSavedPasswords, setPasswordCipher, type RemoteEntry } from "./main/remotes-store";
import { createLocalHostIdentity, restrictRemotesToOwnNetwork } from "./main/remote-request";
import { RemoteRegistry } from "./main/remote-registry";
import { startRemoteProxy } from "./main/remote-proxy";
import { createLoopbackTunnels } from "./main/loopback-tunnel";
import { captureMainError, reportDaemonFailure, ExpectedIpcError, installIpcErrorCapture, setMainErrorSink } from "./main/main-error-capture";

// Every ipcMain.handle registered from here on reports unexpected throws.
installIpcErrorCapture(ipcMain);

setDefaultResultOrder("ipv4first");

// Globals injected at compile time by @electron-forge/plugin-vite.
declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;

const execFileAsync = promisify(execFile);

// Windows GUI launches (e.g. from a Start-menu/desktop shortcut) have no attached
// console, so process.stdout and process.stderr are dead pipes. The daemon-output
// console.log/console.error calls
// below then fail with EPIPE, and with no "error" listener that surfaces as an
// uncaught exception that crashes the main process. Swallow broken-pipe write
// errors on the std streams: a dropped log line is harmless, the crash is not.
const ignoreStdStreamError = (err: NodeJS.ErrnoException): void => {
	if (err.code === "EPIPE") return;
};
process.stdout.on("error", ignoreStdStreamError);
process.stderr.on("error", ignoreStdStreamError);

// Must run before app ready so the About panel and default-menu role labels use it.
// Unpackaged runs get a distinct name so the dev window, dock menu, and About
// panel never impersonate the installed app (#3642).
const APP_NAME = appDisplayName(app.isPackaged, process.env);
app.setName(APP_NAME);

// An unsigned dev Electron is a new app to macOS whenever its binary changes, so Chromium's
// keychain-held cookie key prompted on start. Dev runs use the stand-in key; packaged keep the keychain.
if (!app.isPackaged && process.platform === "darwin") {
	app.commandLine.appendSwitch("use-mock-keychain");
}

selectLinuxKeyring(process.env);

// Windows shows native toasts only when the app declares an AppUserModelID that
// matches its installer shortcut (the NSIS maker's appId). Without it,
// Notification.isSupported() still returns true but show() silently drops the
// toast, so notifications never appear. No-op on macOS/Linux.
if (process.platform === "win32") {
	app.setAppUserModelId("dev.agent-orchestrator.desktop");
}

// Escape hatch for hosts whose GPU driver stack crashes Chromium on startup
// (Linux/Wayland in practice, #3961). Chromium still runs a GPU process; what
// this drops is the vendor driver, falling the process back to Electron's
// bundled SwiftShader. There is no window yet when the crashes happen, so an
// in-app setting is unreachable and an env var is the only knob that works.
// Truthy allowlist mirrors keepDaemonAlive() so "off"/"no" cannot accidentally
// turn the GPU off. Must run before app ready — the call throws after that.
const disableGpu = process.env.AO_DISABLE_GPU?.trim().toLowerCase();
if (disableGpu === "1" || disableGpu === "true" || disableGpu === "yes" || disableGpu === "on") {
	app.disableHardwareAcceleration();
}

// Pin ALL Electron-owned state (Chromium cache, cookies, local/session storage,
// crash dumps) under the canonical AO home at ~/.ao instead of Electron's macOS
// default ~/Library/Application Support/<name>. Keeps the app's entire footprint
// inside ~/.ao alongside the daemon's data dir and running.json. sessionData and
// crashDumps derive from userData, so this one override reparents them all.
// Must run before app ready.
// Dev runs get their own profile under the same ~/.ao root: the packaged app
// keeps this directory open, and two Chromium instances sharing one profile
// corrupt its LevelDB stores. Mirrors how dev already isolates running.json and
// the daemon data dir into ~/.ao/dev.
// AO_DEV_ELECTRON_DIR overrides the dev profile location. The default dev path
// is shared by every checkout, and Chromium puts a singleton lock in a profile,
// so a second worktree's `npm run dev` loses requestSingleInstanceLock() and
// exits immediately. That is a real constraint for a tool built around parallel
// worktree sessions: two sessions could not both run the app. Packaged builds
// are deliberately NOT overridable — their profile is part of the install.
app.setPath(
	"userData",
	app.isPackaged
		? path.join(os.homedir(), ".ao", "electron")
		: (process.env.AO_DEV_ELECTRON_DIR ?? path.join(os.homedir(), ".ao", "dev", "electron")),
);

// Resolve once against the launch cwd, before the daemon can chdir. The exact
// absolute value is shared by policy bootstrap and every daemon spawn.
const desktopLaunchWorkingDirectory = process.cwd();
const processStartedAt = process.getCreationTime() ?? performance.timeOrigin;
const launchTiming = createLaunchTiming(processStartedAt);
const desktopDataDir = resolveDesktopDataDir(process.env, os.homedir(), desktopLaunchWorkingDirectory, app.isPackaged);
// Read before the daemon can create it: no database means this launch is the
// first run on this data directory, which ao.launches.timed reports apart.
const firstRunAtLaunch = !existsSync(path.join(desktopDataDir, "ao.db"));
// Only where the keychain keeps other local programs from the key (macOS).
const browserVaultAvailable = () => vaultPlatformSupported(process.platform) && protectedStorageAvailable();
// Saved site passwords: the data key is wrapped by the OS keychain, and fills
// happen in this process so the agent never sees a secret.
const browserVaultStore = new VaultStore({
	dir: path.join(desktopDataDir, "vault"),
	protector: {
		available: browserVaultAvailable,
		encrypt: (data) => safeStorage.encryptString(data.toString("base64")),
		decrypt: (data) => Buffer.from(safeStorage.decryptString(data), "base64"),
	},
});
// Fills are approved in the daemon's approval gate before they reach here.
const browserCredentialFiller = createCredentialFiller({ store: browserVaultStore });
initializeDesktopLog(desktopDataDir);
let telemetryPolicyController: DesktopTelemetryController | null = null;
let telemetryPolicyReady: Promise<void> = Promise.resolve();
// PostHog identity: the user-facing analytics opt-out (marker file shared with the
// daemon) and the loopback hand-off of the signed-in AO Cloud user ID.
const ANALYTICS_OPT_OUT_CHANGED_CHANNEL = "telemetry:analyticsOptOutChanged";
const telemetryIdentity = new TelemetryIdentityController(
	desktopDataDir,
	() => (daemonStatus.state === "ready" && daemonStatus.port ? `http://127.0.0.1:${daemonStatus.port}` : null),
	// Electron net.fetch adds browser metadata without Origin, which the daemon rejects.
	(url, init) => fetch(url, init),
	(optedOut) => {
		for (const shellContents of trustedShellWebContents.values()) if (!shellContents.isDestroyed()) shellContents.send(ANALYTICS_OPT_OUT_CHANGED_CHANNEL, optedOut);
	},
);
const trustedShellWebContents = new Map<number, WebContents>();
// Launch start per shell page for ao.launches.timed, handed out once so a reload
// does not report a launch. The first shell window is a cold launch; later
// ones (reopened from the Dock) start when the window was requested.
const shellLaunchStarts = new Map<number, LaunchTimingStart>();
let shellWindowsCreated = 0;
let windowRequestedAt = 0;
const resourceSampler = createResourceSampler(
	() => app.getAppMetrics(),
	() => {
		const contents = getShellWebContents();
		return contents && !contents.isDestroyed() ? contents.getOSProcessId() : undefined;
	},
);
const pendingRendererQueuePurges = new Map<string, {
	senderId: number;
	contents: WebContents;
	resolve: () => void;
	reject: (error: Error) => void;
	timeout: ReturnType<typeof setTimeout>;
	onDestroyed: () => void;
}>();

function finishRendererQueuePurge(requestId: string, error?: Error): void {
	const pending = pendingRendererQueuePurges.get(requestId);
	if (!pending) return;
	pendingRendererQueuePurges.delete(requestId);
	clearTimeout(pending.timeout);
	pending.contents.removeListener("destroyed", pending.onDestroyed);
	if (error) pending.reject(error);
	else pending.resolve();
}

function requestRendererQueuePurge(contents: WebContents): Promise<void> {
	return new Promise((resolve, reject) => {
		const requestId = randomUUID();
		const onDestroyed = () => finishRendererQueuePurge(requestId, new Error("renderer destroyed before telemetry queue purge"));
		const timeout = setTimeout(() => finishRendererQueuePurge(requestId, new Error("renderer telemetry queue purge timed out")), 5_000);
		pendingRendererQueuePurges.set(requestId, { senderId: contents.id, contents, resolve, reject, timeout, onDestroyed });
		contents.once("destroyed", onDestroyed);
		try { contents.send(TELEMETRY_CLEAR_RENDERER_QUEUES_CHANNEL, { requestId }); }
		catch (error) { finishRendererQueuePurge(requestId, error instanceof Error ? error : new Error("renderer telemetry queue purge failed")); }
	});
}

async function clearRendererTelemetryQueues(): Promise<void> {
	const liveShells = [...trustedShellWebContents.values()].filter((contents) => !contents.isDestroyed());
	await Promise.all(liveShells.map(requestRendererQueuePurge));
}

let mainWindow: BaseWindow | null = null;
let trayController: TrayController | null = null;
const trayLifecycle = createTrayLifecycle({
	getWindow: () => null,
	getContents: () => getShellWebContents(),
	getTrayController: () => trayController,
	focusWindow: () => focusMainWindow(),
});
// Icon/taskbar-shortcut folder drop, mirroring VS Code: relayed to the
// renderer's global drop handling so it opens the same create-project flow.
const OPEN_FOLDER_PATH_CHANNEL = "app:openFolderPath";
// Folder path from a cold-start launch (icon/shortcut drop while not running)
// whose renderer isn't mounted yet. Flushed once the shell signals readiness
// via TRAY_RENDERER_READY_CHANNEL — see the OPEN_FOLDER_PATH_CHANNEL handler.
let pendingFolderPath: string | null = null;
// Session deep link (ao-app://sessions/…) that arrived before the shell was
// mounted (cold-start argv or early open-url). Flushed on the same
// TRAY_RENDERER_READY_CHANNEL handshake as pendingFolderPath.
let pendingSessionDeepLink: string | null = null;
// Settings section a link opens (ao-app://billing, ao-app://remote-hosts) that
// arrived with no shell to take it — flushed on the TRAY_RENDERER_READY
// handshake like pendingSessionDeepLink.
let pendingSettingsSection: string | null = null;
let pendingRemoteHostAddLink: RemoteHostAddLink | null = null;
let daemonProcess: ChildProcess | null = null;
let daemonProcessKeepAlive = false;
// Set once this instance owns the single-instance lock; a no-op before that.
let lifecycleLog: LifecycleRecord = () => undefined;
let daemonStoppingProcess: ChildProcess | null = null;
let daemonRestartAfterExitProcess: ChildProcess | null = null;
type DaemonAutoRestartIntent = { generation: number; crashedPid: number; runFilePresent: boolean; keepAlive: boolean };
// Why a daemon start was requested; recorded in the lifecycle log before any spawn.
type DaemonStartTrigger = "startup" | "renderer_status" | "manual_start" | "manual_restart" | "browser_runtime_recovery" | "auto_restart" | "scope_fallback";
let daemonAutoRestartExits: number[] = [];
let daemonAutoRestartTimer: ReturnType<typeof setTimeout> | null = null;
let daemonAutoRestartGeneration = 0;
let daemonAutoRestartStandDown = false;
let daemonStartPromise: Promise<DaemonStatus> | null = null;
let daemonStartAutoRestartIntent: DaemonAutoRestartIntent | undefined;
let daemonStartEpoch = 0;
let daemonStatus: DaemonStatus = { state: "stopped" };

let daemonAttachmentGeneration = 0;
let daemonOutput = "";
let browserViewHost: BrowserViewHost | null = null;
let browserProfileIpc: BrowserProfileIpc | null = null;
let browserVaultIpc: { dispose: () => void } | null = null;
let browserProfileImporter: BrowserProfileImportService | null = null;
let windowComposition: WindowComposition | null = null;
const browserCleanupPromises = new Set<Promise<void>>();
let browserQuitCleanupPromise: Promise<void> | null = null;
let browserCleanupComplete = false;
let browserQuitRequested = false;
let browserLiveCopy: ReturnType<typeof startLiveCopy> | null = null;
let lentBrowserHostIds: string[] = [];
let preserveAgentsOnQuit = false;
let agentQuitCleanupComplete = false;
let agentQuitCleanupPromise: Promise<void> | null = null;
let desktopAgentShutdownAccepted = false;
let createWindowPromise: Promise<void> | null = null;
// Every guarded request type waits for this process, so until the first frame loads only frame loads are guarded.
let sessionLoadedFrame = false;
const desktopQuit = createDesktopQuitController({
	platform: process.platform,
	hasTray: () => trayController !== null && !browserQuitRequested,
	isUpdateRestartRequested,
	hasWindow: () => mainWindow !== null || createWindowPromise !== null,
	closeWindow: () => {
		if (mainWindow) mainWindow.close();
		else if (createWindowPromise) {
			void createWindowPromise
				.catch((error) => console.error("failed to close pending main window:", error))
				.then(() => {
					// No window came of it: nothing will emit "closed", so settle now.
					if (mainWindow) mainWindow.close();
					else desktopQuit.windowClosed();
				});
		}
	},
	hideDock: () => app.dock?.hide(),
	quit: () => app.quit(),
	hidden: () => void quitTelemetry.finish("hidden_to_tray"),
	hideCanceled: () => void quitTelemetry.finish("cancelled"),
});
let quitConfirmReady = false;
let queuedQuitConfirm: QuitConfirmRequest | undefined;
let claimedQuitWork: QuitConfirmRequest["work"];
let quitFallback: AbortController | undefined;
const quitConfirm = createQuitConfirmController({
	canConfirm: () => {
		if (exitFeedbackWouldShow()) return false;
		const hidesToTray = process.platform === "darwin" && trayController !== null;
		if (!hidesToTray && !chatDraftRisks.includes("unsaved-files")) return false;
		const shell = getShellWebContents();
		return Boolean(mainWindow?.isVisible() && !mainWindow.isMinimized() && shell && !shell.isDestroyed() && !shell.isCrashed());
	},
	hasUnsavedFiles: () => chatDraftRisks.includes("unsaved-files"),
	requestConfirm: (work) => {
		if (systemSessionEnding || shouldPreserveAgentsOnQuit() || browserQuitRequested) return;
		quitTelemetry.confirmShown();
		const request = { keepsRunning: !work && process.platform === "darwin" && trayController !== null, work };
		if (work) focusMainWindow();
		const shell = getShellWebContents();
		if (work || !quitConfirmReady) queuedQuitConfirm = request;
		if (work) {
			if (shell?.isCrashed()) shell.reload();
			setTimeout(() => {
				if (queuedQuitConfirm !== request) return;
				queuedQuitConfirm = undefined;
				void confirmWithoutShell(work);
			}, 10_000).unref();
		}
		if (!quitConfirmReady) return;
		shell?.focus();
		shell?.send(QUIT_CONFIRM_REQUEST_CHANNEL, request);
	},
	quit: (filesAccepted) => {
		if (!queuedQuitConfirm?.work) queuedQuitConfirm = undefined;
		if (filesAccepted && chatDraftRisks.length === 1 && chatDraftRisks[0] === "unsaved-files") chatDraftQuitConfirmed = true;
		app.quit();
	},
	cancelStop: () => {
		dismissQuitFallback();
		chatDraftFlushGate.reset();
		chatDraftQuitConfirmed = false;
		chatDraftWindowCloseConfirmed = false;
		desktopQuit.cancelQuit();
		exitFeedbackGate.reset();
		void quitTelemetry.finish("cancelled");
	},
});

function dismissQuitFallback() {
	claimedQuitWork = undefined;
	queuedQuitConfirm = undefined;
	quitFallback?.abort();
}

async function confirmWithoutShell(work: NonNullable<QuitConfirmRequest["work"]>) {
	if (systemSessionEnding || browserQuitRequested || agentQuitCleanupPromise || agentQuitCleanupComplete) return;
	if (!mainWindow || mainWindow.isDestroyed()) return quitConfirm.reset();
	const messages = trayCatalogs[cachedUiLocale] ?? trayCatalogs.en;
	const summary = messages[work.incomplete ? "quitConfirm.unknown" : "quitConfirm.stopsWork"];
	const names = work.sessions.map(({ title, tasks }) => tasks.length
		? `${title} — ${messages["backgroundTasks.title"]} · ${tasks.join(", ")}` : title);
	const options = chatDraftUnloadDialog({
		title: messages["quitConfirm.title"],
		message: messages["quitConfirm.title"],
		detail: [summary, ...names].join("\n"),
		stay: messages["confirm.cancel"],
		leave: messages["quitConfirm.quit"],
	});
	const controller = new AbortController();
	quitFallback = controller;
	try {
		showWindow(mainWindow);
		const result = await dialog.showMessageBox(mainWindow, { ...options, signal: controller.signal });
		if (!controller.signal.aborted) resolveQuitConfirm(result.response === 1, work.requestId);
	} catch {
		quitConfirm.resolve(false, work.requestId);
	} finally {
		if (quitFallback === controller) quitFallback = undefined;
	}
}

// First-day exit feedback (docs/telemetry.md, "Exit feedback prompt"). The
// facts are kept ready while the app runs; a quit only reads memory.
const exitFeedbackLaunchedAtMs = Date.now();
const exitFeedbackOverride = parseExitFeedbackOverride(process.env.AO_EXIT_FEEDBACK_FORCE);
// Set when the OS is shutting down or logging out; such a quit is never held.
let systemSessionEnding = false;
const exitFeedbackFacts = createExitFeedbackFacts({
	readInstallCreatedMs: async () => {
		const mtime = (await stat(path.join(desktopDataDir, "telemetry_install_id"))).mtimeMs;
		return mtime > 0 ? mtime : undefined;
	},
	markerExists: async () => existsSync(path.join(desktopDataDir, EXIT_FEEDBACK_MARKER)),
	readDaemon: readExitFeedbackDaemonFacts,
	now: () => Date.now(),
	override: exitFeedbackOverride,
	setInterval: (fn, ms) => setInterval(fn, ms),
	clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
});
const exitFeedbackSender = createExitFeedbackSender({
	host: import.meta.env.VITE_AO_POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST,
	projectKey: import.meta.env.VITE_AO_POSTHOG_KEY?.trim() || DEFAULT_POSTHOG_PROJECT_KEY,
	fetch: (url, init) => fetch(url, init),
	log: (message, error) => console.warn(`AO: ${message}`, error ?? ""),
});
// ao.app.quit_requested (docs/telemetry.md): main builds and posts it, since
// the window may already be gone, and asks the daemon for its quit snapshot.
const quitTelemetry = createQuitTelemetry({
	launchedAtMs: exitFeedbackLaunchedAtMs,
	now: () => Date.now(),
	send: sendQuitEvent,
	flushDaemon: flushDaemonSessionStates,
});
/** The app menu's Quit: ⌘Q (shortcut) or a mouse click. */
function menuQuitWithTelemetry(fromShortcut: boolean): void {
	// A second ⌘Q while "Quit AO?" is open quits.
	if (fromShortcut) quitTelemetry.confirmAnswer("second_cmd_q");
	quitTelemetry.begin(fromShortcut ? "cmd_q" : "app_menu_quit");
	quitConfirm.menuQuit(fromShortcut);
}
/** Usage analytics on for the renderer: the same conditions that hand out its PostHog bootstrap. */
function exitFeedbackAnalyticsOn(): boolean {
	return telemetryPolicyController !== null && !telemetryIdentity.isOptedOut() && desktopPostHogEnabled(telemetryEnv, app.isPackaged, import.meta.env.VITE_AO_POSTHOG_KEY?.trim() || DEFAULT_POSTHOG_PROJECT_KEY, existsSync);
}
function decideExitFeedbackNow() {
	if (systemSessionEnding || isUpdateRestartRequested() || browserQuitRequested) return null;
	// Cached facts count only while the daemon that reported them is still up.
	if (daemonStatus.state !== "ready") return null;
	// Never pop a window up just to ask.
	const shell = getShellWebContents();
	if (!mainWindow || !mainWindow.isVisible() || mainWindow.isMinimized() || !shell || shell.isDestroyed() || shell.isCrashed()) return null;
	return decideExitFeedback(exitFeedbackFacts.get(), { nowMs: Date.now(), launchedAtMs: exitFeedbackLaunchedAtMs, analyticsOn: exitFeedbackAnalyticsOn(), override: exitFeedbackOverride });
}
/** Whether a quit now belongs to the exit feedback gate: it is about to show, or already holds a quit. */
function exitFeedbackWouldShow(): boolean {
	try {
		const phase = exitFeedbackGate.phase();
		// A second ⌘Q while the dialog is up must reach the gate as second_close.
		if (phase === "pending" || phase === "open" || phase === "closing") return true;
		return phase === "idle" && decideExitFeedbackNow() !== null;
	} catch {
		return false;
	}
}
const exitFeedbackGate = createExitFeedbackGate({
	decide: decideExitFeedbackNow,
	request: (version) => {
		const shell = getShellWebContents();
		if (!shell || shell.isDestroyed()) return false;
		shell.send(EXIT_FEEDBACK_REQUEST_CHANNEL, { version } satisfies ExitFeedbackRequest);
		return true;
	},
	markShown: () => {
		exitFeedbackFacts.markShown();
		writeFileSync(path.join(desktopDataDir, EXIT_FEEDBACK_MARKER), "", { mode: 0o600 });
	},
	notifySecondClose: () => getShellWebContents()?.send(EXIT_FEEDBACK_SECOND_CLOSE_CHANNEL),
	flush: (capMs) => exitFeedbackSender.flush(capMs),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	log: (message, error) => console.warn(`AO: ${message}`, error ?? ""),
});
let browserRuntimeLink: BrowserRuntimeLinkHandle | null = null;
let browserRuntimeLinkIdentity: BrowserRuntimeIdentity | null = null;
// One adopted-daemon replacement per launch; see handleBrowserRuntimeRejection.
let browserRuntimeRecoveryAttempted = false;
// Set when a recovery asks for a replacement and cleared once we own the daemon,
// so an ordinary later startup is not forced to retire it. See startDaemon.
let forceReplaceAdoptedRequested = false;
let browserStreamLink: BrowserStreamLinkHandle | null = null;
let browserStreamLinkIdentity: BrowserRuntimeIdentity | null = null;
let keybindingOverrides: KeybindingOverrides = {};
let keybindingRecordingActive = false;
let appMenuAvailability: AppMenuAvailability = {};
let closeShellTerminalShortcutEnabled = false;
let terminalFocused = false;
let terminalFontSizeFocused = false;
// An artifact viewer that can zoom is under the pointer or holds focus.
let artifactZoomEngaged = false;
// A full-screen artifact viewer or artifact preview is open.
let artifactEscapeArmed = false;
let chatDraftRisks: ChatDraftBoundaryKind[] = [];
let chatDraftDialog: ChatDraftDialogCopy | undefined;
let chatDraftQuitConfirmed = false;
let chatDraftWindowCloseConfirmed = false;
const chatDraftFlushGate = createChatDraftFlushGate({
	onTimeout: () => {
		const work = claimedQuitWork;
		if (!work) return;
		claimedQuitWork = undefined;
		const shell = getShellWebContents();
		if (shell && !shell.isDestroyed()) shell.send(QUIT_CONFIRM_REQUEST_CHANNEL, { dismissedRequestId: work.requestId });
		void confirmWithoutShell(work);
	},
	requestFlush: (requestId) => {
		const shell = getShellWebContents();
		if (!shell || shell.isDestroyed()) return false;
		shell.send(CHAT_DRAFT_FLUSH_REQUEST_CHANNEL, requestId);
		return true;
	},
});

function applyChatDraftRisks(risks: unknown, dialogCopy: unknown): void {
	const parsed = parseChatDraftBoundaryKinds(risks);
	const parsedCopy = parseChatDraftDialogCopy(dialogCopy);
	if (!parsed || (parsed.length > 0 && !parsedCopy)) return;
	if (
		chatDraftRisks.length === parsed.length &&
		chatDraftRisks.every((risk, index) => risk === parsed[index]) &&
		JSON.stringify(chatDraftDialog) === JSON.stringify(parsedCopy)
	) return;
	chatDraftRisks = [...parsed];
	chatDraftDialog = parsedCopy;
	chatDraftQuitConfirmed = false;
	chatDraftWindowCloseConfirmed = false;
}
// Held for the app lifetime. Dropping it (on any exit) triggers daemon self-stop.
let supervisorLink: SupervisorLinkHandle | null = null;
// Guard: prevents stacking multiple flashFrame(true) calls when notifications arrive rapidly.
let isFlashing = false;
// macOS: the in-flight dock bounce, cancelled once the window regains focus
// so a "critical" bounce stops as soon as the user looks at the app. Held as
// one object so the id and its criticality can never drift apart; a pending
// critical bounce is not replaced by a later informational notification.
let pendingBounce: { id: number; critical: boolean } | null = null;
// Whether the person is using the app now. The renderer reports it to every
// connected daemon, which holds back phone pushes while it is true.
let desktopAttention: DesktopAttention | null = null;
// Live mirror of the persisted `soundNotificationsEnabled` UI setting, kept in sync by the
// uiSettings:set handler so a toggle flip takes effect without an app restart.
let soundNotificationsEnabled = DEFAULT_UI_SETTINGS.soundNotificationsEnabled;
// Live mirror of `notificationsEnabled`. The renderer already drops notifications
// while it is off; main checks too so no alert, sound or bounce slips through.
let notificationsEnabled = DEFAULT_UI_SETTINGS.notificationsEnabled;

// Plays the bundled notification sound through the renderer (main has no
// audio output). `shell.beep()` is only the fallback for when no shell is
// alive to play it: on Linux it is a silent no-op for desktop-launched apps
// (Electron writes `\a` to /dev/console or /dev/tty, neither of which such an
// app can open), which is why the renderer owns playback (#5514).
function playNotificationSound(): void {
	const shellContents = getShellWebContents();
	if (shellContents && !shellContents.isDestroyed()) {
		shellContents.send("notifications:playSound");
		return;
	}
	shell.beep();
}

const isDev = !app.isPackaged;

// Dev mode uses a separate port and state subdirectory so it never collides with
// a concurrently running installed-app daemon. The subdir also isolates supervise.sock
// on Unix (backend derives it as dir(RunFilePath)/supervise.sock) and the named pipe
// on Windows (supervisorPipeFromRunFile derives it from the same dir basename).
const DEV_DAEMON_PORT = 3002;
const DEV_STATE_SUBDIR = "dev"; // ~/.ao/dev/

const RENDERER_SCHEME = "app";
const RENDERER_HOST = "renderer";
const RENDERER_ORIGIN = `${RENDERER_SCHEME}://${RENDERER_HOST}`;
const NATIVE_WINDOW_BACKGROUND_DARK = "#0c0c0e";
const NATIVE_WINDOW_BACKGROUND_LIGHT = "#fbfbfb";

function getShellWebContents(): WebContents | null {
	return windowComposition?.shellWebContents ?? null;
}

// Renderer-resolved sidebar colour. The shell root is transparent while a live
// browser page shows, so the native window background must match it or the
// gutters around the panels render in the fallback colour.
let rendererWindowBackground: string | null = null;
let rendererCaptionSymbolColor: string | undefined;

// Electron sizes the overlay in DIPs; the custom Windows title bar is 36 CSS pixels.
function windowsCaptionOverlay(zoom: number) {
	return {
		height: Math.max(1, Math.round(36 * zoom)),
		color: rendererWindowBackground ?? (nativeTheme.shouldUseDarkColors ? NATIVE_WINDOW_BACKGROUND_DARK : NATIVE_WINDOW_BACKGROUND_LIGHT),
		symbolColor: rendererCaptionSymbolColor ?? (nativeTheme.shouldUseDarkColors ? "#c7ccd4" : "#45464d"),
	};
}
// macOS window transparency: the shell paints translucent surfaces and the
// native vibrancy material underneath blurs the desktop.
let windowTranslucent = false;
// Whether the active BaseWindow was constructed with `transparent: true`
// (constructor-only in Electron). When false, the OS window is genuinely opaque.
let mainWindowTransparent = false;
// The shell sits 2px further from the window edges, native buttons included
// (shared/window-chrome.ts).
const macWindowEdgeExtra = MAC_INTERFACE_V2_EDGE_EXTRA;
// What each window last received, so theme changes and resizes skip identical
// native calls. A new window (a Dock reopen) starts with no entry.
const appliedNativeBackground = new WeakMap<BaseWindow, {
	vibrancy: string | null;
	color: string;
	caption?: ReturnType<typeof windowsCaptionOverlay>;
}>();

/**
 * Keep vibrancy and the native background in sync after window/renderer
 * lifecycle changes, as well as theme updates. `force` re-applies both even
 * when unchanged: lifecycle events and each new shell document's translucency
 * request use it to recover native state that drifted.
 */
function syncNativeWindowBackground(force = false): void {
	if (!windowComposition || !mainWindow || mainWindow.isDestroyed()) return;
	const activeTranslucent = process.platform === "darwin" && mainWindowTransparent && windowTranslucent;
	const vibrancy = activeTranslucent ? "under-window" : null;
	const color = activeTranslucent
		? "#00000000"
		: rendererWindowBackground ??
			(nativeTheme.shouldUseDarkColors ? NATIVE_WINDOW_BACKGROUND_DARK : NATIVE_WINDOW_BACKGROUND_LIGHT);
	const applied = appliedNativeBackground.get(mainWindow);
	if (process.platform === "darwin" && mainWindowTransparent && (force || applied?.vibrancy !== vibrancy)) {
		mainWindow.setVibrancy(vibrancy);
	}
	if (force || applied?.color !== color) mainWindow.setBackgroundColor(color);
	const shell = windowComposition.shellWebContents;
	const caption = process.platform === "win32" && !shell.isDestroyed() ? windowsCaptionOverlay(shell.getZoomFactor()) : undefined;
	const previous = applied?.caption;
	if (caption && (force || previous?.color !== caption.color || previous.symbolColor !== caption.symbolColor || previous.height !== caption.height)) {
		mainWindow.setTitleBarOverlay(caption);
	}
	appliedNativeBackground.set(mainWindow, { vibrancy, color, caption });
}

function resolvedDaemonDataDir(): string {
	const override = process.env.AO_DATA_DIR?.trim();
	if (override) return override;
	if (isDev) return path.join(os.homedir(), ".ao", DEV_STATE_SUBDIR, "data");
	return path.join(os.homedir(), ".ao", "data");
}

// Cursor Agent reads TERM_THEME at process start. The daemon applies it from
// this file when spawning a PTY. The renderer writes the resolved light/dark
// scheme here so it matches the xterm palette (not Electron nativeTheme alone).
function persistTerminalThemeHint(scheme: "light" | "dark"): void {
	const dir = resolvedDaemonDataDir();
	try {
		mkdirSync(dir, { recursive: true, mode: 0o750 });
		const target = path.join(dir, "terminal-theme");
		const temporary = `${target}.${process.pid}.tmp`;
		writeFileSync(temporary, `${scheme}\n`, { mode: 0o600 });
		renameSync(temporary, target);
	} catch (error) {
		console.warn("AO: unable to persist terminal theme hint", error);
	}
}

nativeTheme.on("updated", () => syncNativeWindowBackground());

// The packaged renderer is served from a custom standard scheme, not file://.
// A file:// page has the opaque "null" origin, which the daemon must never
// trust (every sandboxed iframe on any website also presents "null"), so its
// fetch/EventSource calls to the loopback API would be CORS-blocked.
// app://renderer is an origin only this app can present, so the daemon's CORS
// allowlist can name it. A standard scheme also makes the build's absolute
// asset URLs (/assets/…) and history-API routing resolve, which file:// breaks.
// codeCache lets V8 keep compiled bytecode for app:// scripts across launches;
// Chromium only does that for http(s) by default, so without it every launch
// recompiles the whole renderer bundle. Must run before app ready.
protocol.registerSchemesAsPrivileged([
	{
		scheme: RENDERER_SCHEME,
		privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true },
	},
	// Cached artifact previews, loaded by the cards' <img>s (main/artifact-snapshots.ts). Secure, so
	// the app:// renderer may show them.
	{ scheme: ARTIFACT_SNAPSHOT_SCHEME, privileges: { standard: true, secure: true } },
	// User-opened local media files outside the session workspace (main/local-file.ts).
	// Token-gated per open; corsEnabled + supportFetchAPI + stream enable PDF.js fetches and <video>/<audio> Range seeks.
	{ scheme: LOCAL_FILE_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true, stream: true } },
]);

// Only the app's single instance claims (or, for a loopback dev build,
// releases) the ao-app:// deep-link protocol used by WorkOS auth callbacks and
// billing returns: a second launch that is about to exit must not change it.
// See registerCloudProtocol. Must run before app.whenReady().
if (!app.requestSingleInstanceLock()) {
	app.exit(0);
} else {
	registerCloudProtocol();
	registerSessionProtocol();
	installLifecycleLog();
	registerLinuxUrlHandler();
}

// Repairs the Linux link handler on every start (linux-url-handler.ts).
function registerLinuxUrlHandler(): void {
	if (process.platform !== "linux" || !app.isPackaged) return;
	void nodeLinuxUrlHandlerDeps()
		.then(ensureLinuxUrlHandler)
		.then((result) => {
			lifecycleLog("linux_url_handler", { status: result.status, reason: result.reason ?? null });
			if (result.status === "failed") console.warn("AO: could not make Orchestrator the handler for its links:", result.reason);
		})
		.catch((error) => console.warn("AO: could not register the Linux link handler", error));
}

// Persistent record of main-process and daemon lifecycle (start, exit codes,
// signals, crashed child processes, respawn decisions) under the AO data dir.
// Installed only by the instance that holds the single-instance lock, so a
// second launch that is about to exit never claims the run marker.
function installLifecycleLog(): void {
	// Beside updater.jsonl (normally ~/.ao/logs), where users already look.
	const runFile = runFilePath();
	const directory = path.join(runFile ? path.dirname(runFile) : desktopDataDir, "logs");
	const record = createLifecycleLog({ directory, version: app.getVersion(), homeDir: os.homedir() });
	lifecycleLog = record;
	const clearRunMarker = markRunStarted({ directory, record, version: app.getVersion(), processAlive });
	record("app_start", {
		ppid: process.ppid,
		platform: process.platform,
		arch: process.arch,
		packaged: app.isPackaged,
		electron: process.versions.electron,
		appImage: Boolean(process.env.APPIMAGE),
		sessionType: process.env.XDG_SESSION_TYPE,
		...(process.platform === "linux" ? linuxProcessContext() : {}),
	});
	process.on("uncaughtExceptionMonitor", (error, origin) => record("uncaught_exception", { origin }, error));
	observeUnhandledRejections(process as unknown as { emit: (event: string | symbol, ...args: unknown[]) => boolean }, (reason) => record("unhandled_rejection", {}, reason));
	app.on("render-process-gone", (_event, contents, details) => {
		record("render_process_gone", { reason: details.reason, exitCode: details.exitCode, contentsType: contents.getType() });
	});
	app.on("child-process-gone", (_event, details) => {
		record("child_process_gone", {
			type: details.type,
			reason: details.reason,
			exitCode: details.exitCode,
			serviceName: details.serviceName,
			name: details.name,
		});
	});
	app.on("window-all-closed", () => record("window_all_closed"));
	app.on("before-quit", () => record("before_quit"));
	app.on("will-quit", () => record("will_quit"));
	app.on("quit", (_event, exitCode) => record("quit", { exitCode }));
	process.on("exit", (code) => {
		record("process_exit", { code, daemonPid: daemonProcess?.pid ?? null });
		clearRunMarker();
	});
}

// Maps app://renderer/<path> to the built renderer in dist/. Paths without a
// file extension are client-side routes and fall back to index.html (SPA).
function registerRendererProtocol(): void {
	const distRoot = path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}`);
	protocol.handle(RENDERER_SCHEME, async (request) => {
		const url = new URL(request.url);
		if (url.host !== RENDERER_HOST) {
			return new Response("Not found", { status: 404 });
		}
		const resolved = path.resolve(path.join(distRoot, decodeURIComponent(url.pathname)));
		if (resolved !== distRoot && !resolved.startsWith(distRoot + path.sep)) {
			return new Response("Forbidden", { status: 403 });
		}
		const target = path.extname(resolved) === "" ? path.join(distRoot, "index.html") : resolved;
		try {
			return await net.fetch(pathToFileURL(target).toString());
		} catch {
			return new Response("Not found", { status: 404 });
		}
	});
}

function rendererUrl(): string {
	if (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== "undefined" && MAIN_WINDOW_VITE_DEV_SERVER_URL) {
		return MAIN_WINDOW_VITE_DEV_SERVER_URL;
	}

	return `${RENDERER_ORIGIN}/index.html`;
}

function preloadPath(): string {
	return path.join(__dirname, "preload.js");
}

function annotatePreloadPath(): string {
	return path.join(__dirname, "annotate-preload.js");
}

function privacyGuidePreloadPath(): string {
	return path.join(__dirname, "privacy-guide-preload.js");
}

// Runtime window/taskbar icon for Linux and Windows, and the unpackaged macOS
// dock icon. Packaged: shipped via extraResource to resources/icon.png. Unpackaged runs use
// the orange "DEV" variant so they are recognisable and never impersonate the
// installed app's taskbar/dock icon (#3642).
function windowIconPath(): string | undefined {
	return appIconPath({
		packaged: app.isPackaged,
		platform: process.platform,
		mainDir: __dirname,
		resourcesPath: process.resourcesPath,
		exists: existsSync,
	});
}

// Electron 44 removed clipboard.writeImage in favour of the W3C-style
// ClipboardItem API; the browser host and chat images share this adapter.
function writeClipboardImage(image: Electron.NativeImage): Promise<void> {
	return clipboard.write([
		new ClipboardItem({ "image/png": new Blob([new Uint8Array(image.toPNG())], { type: "image/png" }) }),
	]);
}

// Unpackaged runs only: the Dock shows the DEV icon. A packaged app keeps its
// bundle icon, which macOS 26+ renders as Liquid Glass from Assets.car and
// adapts to light, dark, tinted and clear; a runtime PNG would flatten it.
function applyRuntimeAppIcon(): void {
	if (process.platform !== "darwin" || app.isPackaged) return;
	const iconPath = windowIconPath();
	if (!iconPath) return;
	const icon = nativeImage.createFromPath(iconPath);
	if (!icon.isEmpty()) {
		app.dock?.setIcon(icon);
	}
}

// BaseWindow has no ready-to-show event, so show the hidden window when the
// shell's document has loaded (or failed to), with a fallback so a renderer that
// never finishes cannot leave the app invisible. Anything that needs the window
// sooner (focusMainWindow, deep links, the dock) can still show it directly.
const WINDOW_SHOW_FALLBACK_MS = 2_500;

/**
 * Windows created hidden whose showWhenRendererLoaded has not shown them yet,
 * mapped to their first show, so an early show still restores maximize/fullscreen.
 */
const windowsAwaitingFirstShow = new WeakMap<BaseWindow, () => void>();

function showWhenRendererLoaded(
	window: BaseWindow,
	contents: WebContents,
	restore?: { maximized?: boolean; fullscreen?: boolean },
): void {
	let shown = false;
	const show = () => {
		if (shown) return;
		shown = true;
		windowsAwaitingFirstShow.delete(window);
		clearTimeout(fallback);
		if (window.isDestroyed() || window.isVisible() || browserQuitRequested || agentQuitCleanupPromise || agentQuitCleanupComplete) return;
		window.show();
		contents.focus();
		// Apply maximize/fullscreen only on first show: calling maximize() on a
		// hidden BaseWindow shows it prematurely before the renderer has loaded.
		if (restore?.maximized) window.maximize();
		if (restore?.fullscreen) window.setFullScreen(true);
	};
	windowsAwaitingFirstShow.set(window, show);
	const fallback = setTimeout(show, WINDOW_SHOW_FALLBACK_MS);
	contents.once("did-finish-load", show);
	contents.once("did-fail-load", show);
	// -3 (ERR_ABORTED) is a navigation replaced by another, not a failure.
	contents.on("did-fail-load", (_event, errorCode, _description, _url, isMainFrame) => {
		if (isMainFrame && errorCode !== -3) captureMainError({ category: "window", reason: "did_fail_load", detail: `code:${errorCode}` });
	});
	contents.on("unresponsive", () => captureMainError({ category: "window", reason: "unresponsive" }));
}

/** Shows a window, through its pending first show when it has one, so the saved maximize/fullscreen still applies. */
function showWindow(window: BaseWindow): void {
	const firstShow = windowsAwaitingFirstShow.get(window);
	if (firstShow) firstShow();
	else window.show();
}

function focusMainWindow(): void {
	if (!mainWindow) {
		void createWindow();
		return;
	}
	if (mainWindow.isMinimized()) mainWindow.restore();
	showWindow(mainWindow);
	mainWindow.focus();
}

let sideLaunchState: { appRunId: string; sides: unknown[]; numbers?: Record<string, number> } | undefined;
const SIDE_STATE_PENDING_MS = 5_000;
const SIDE_STATE_BACKSTOP_MS = 60_000;
let sideStateTimer: ReturnType<typeof setTimeout> | undefined;
let sideStateTimerPending = false;
const sideCloseRecovery = new SideCloseRecovery();
const sideCloseController = new SideCloseController({
	ledger: sideCloseRecovery,
	attachment: () => sideLaunchRecovery.attachment,
	ensureClaimed: () => sideLaunchRecovery.ensureClaimed(),
	capture: () => sideLaunchRecovery.captureForClose(),
	onOwnershipChange: () => { sideLaunchState = sideCloseRecovery.state; },
	onChange: (state: SideCloseState) => {
		getShellWebContents()?.send("sideChats:closeStateChanged", state);
		if (sideCloseController.hasPending() && sideStateTimer && !sideStateTimerPending) {
			clearSideStateBackstop();
			armSideStateBackstop();
		}
	},
});
function rememberSideLaunchState(state: { appRunId: string; sides: unknown[]; numbers?: Record<string, number> }, coverage: SideSnapshotCoverage): void {
	sideCloseRecovery.remember(state, coverage);
	sideLaunchState = sideCloseRecovery.state;
	sideCloseController.reconcile(coverage);
}

function clearSideStateBackstop(): void {
	if (sideStateTimer) clearTimeout(sideStateTimer);
	sideStateTimer = undefined;
	sideStateTimerPending = false;
}

function armSideStateBackstop(): void {
	if (sideStateTimer) return;
	const pending = sideCloseController.hasPending();
	sideStateTimerPending = pending;
	sideStateTimer = setTimeout(() => {
		sideStateTimer = undefined;
		sideStateTimerPending = false;
		if (sideLaunchRecovery.status === "ready" || sideCloseController.hasPending()) {
			sideLaunchRecovery.captureCloseInBackground();
			armSideStateBackstop();
		}
	}, pending ? SIDE_STATE_PENDING_MS : SIDE_STATE_BACKSTOP_MS);
	sideStateTimer.unref?.();
}

const sideLaunchRecovery = new SideLaunchRecovery({
	snapshot: () => sideLaunchState,
	onRestore: (snapshot) => sideCloseRecovery.markRestoreAttempt(snapshot),
	onRestoreAccepted: (snapshot) => { sideCloseRecovery.markRestoreAccepted(snapshot); sideLaunchState = sideCloseRecovery.state; sideCloseController.reconcile(); },
	onSnapshot: rememberSideLaunchState,
	onError: error => console.warn("AO: side chat recovery or capture failed", error),
	onClaimed: () => { sideCloseController.setRecovery("restoring"); armSideStateBackstop(); },
	onReady: () => {
		sideCloseController.setRecovery("ready"); // gated until a post-ready capture is applied
		sideLaunchRecovery.captureCloseInBackground();
		armSideStateBackstop();
	},
});
app.once("will-quit", () => {
	sideLaunchRecovery.setAttachment(undefined);
	sideCloseController.setAttachment(undefined, "unavailable");
	clearSideStateBackstop();
});

// Runs each time the daemon becomes ready on a new process or port; set once
// the remote hosts' IPC exists.
let onDaemonReady: (() => void) | undefined;

function setDaemonStatus(nextStatus: DaemonStatus): void {
	reportDaemonFailure(daemonStatus, nextStatus);
	const becameReady = nextStatus.state === "ready"
		&& (daemonStatus.state !== "ready" || nextStatus.port !== daemonStatus.port || nextStatus.pid !== daemonStatus.pid);
	if (nextStatus.state !== "ready" || daemonStatus.state !== "ready" || nextStatus.port !== daemonStatus.port || nextStatus.pid !== daemonStatus.pid) daemonAttachmentGeneration++;
	if (nextStatus.state !== "ready") disposeBrowserRuntimeLink();
	if (nextStatus.state !== "ready") {
		clearSideStateBackstop();
		disposeBrowserStreamLink();
	}
	daemonStatus = nextStatus;
	if (nextStatus.state === "ready") launchTiming.mark("daemonReady");
	if (nextStatus.state === "ready") void telemetryIdentity.flush();
	else telemetryIdentity.invalidate();
	getShellWebContents()?.send("daemon:status", daemonStatus);
	if (becameReady && !localOnly && readLocalOnly({}, desktopDataDir)) relaunchApp();
	if (becameReady) onDaemonReady?.();
	if (nextStatus.state === "ready") {
		establishBrowserRuntimeLink();
		establishBrowserStreamLink();
	}
	const daemonIdentity = nextStatus.pid ?? daemonProcess?.pid;
	if (sideLaunchRecovery.setAttachment(nextStatus.state === "ready" && nextStatus.port && daemonIdentity
		? { generation: daemonAttachmentGeneration, pid: daemonIdentity, port: nextStatus.port, appRunId }
		: undefined)) {
		clearSideStateBackstop();
	}
	// The daemon status/URL event above precedes the new close epoch/projection.
	sideCloseController.setAttachment(sideLaunchRecovery.attachment, sideLaunchRecovery.status);
}

const MAX_DAEMON_OUTPUT_CHARS = 12_000;

function appendDaemonOutput(text: string): void {
	daemonOutput = (daemonOutput + text).slice(-MAX_DAEMON_OUTPUT_CHARS);
	const nextStatus = refreshSlowDaemonStartupDetails(daemonStatus, daemonOutput);
	if (nextStatus !== daemonStatus) setDaemonStatus(nextStatus);
}

// Native menu actions share the same release guards as keyboard and titlebar actions.
function appMenuOptions() {
	return {
		allowShellDebugging: isDev,
		onReload: (ignoreCache: boolean) => reloadAppView(browserViewHost, getShellWebContents, isDev, ignoreCache),
	};
}

// A chord normally never reaches the menu: before-input-event consumes it and
// sends the same message. It falls through while a binding is being recorded,
// and when the Browser owns the chord; running the item then would double-handle it.
function menuAcceleratorMayRun(id: AppShortcutId): boolean {
	if (keybindingRecordingActive) return false;
	if (!browserViewHost?.isLastUsedBrowser()) return true;
	const binding = effectiveShortcutBindings(id, true, keybindingOverrides)[0];
	return !binding || shouldHandleAppShortcutInBrowserContext(id, binding, true);
}

const appMenuCommands: AppMenuCommands = {
	accelerator: (id) => {
		if (isAppMenuActionId(id)) return undefined;
		const binding = effectiveShortcutBindings(id, true, keybindingOverrides)[0];
		return binding ? shortcutBindingAccelerator(binding) : undefined;
	},
	isEnabled: (id) => appMenuAvailability[id] === true,
	run: (id, triggeredByAccelerator) => {
		const shell = getShellWebContents();
		if (!shell || shell.isDestroyed() || appMenuAvailability[id] !== true) return;
		if (isAppMenuActionId(id)) {
			shell.send(APP_MENU_ACTION_CHANNEL, id);
			return;
		}
		if (triggeredByAccelerator && !menuAcceleratorMayRun(id)) return;
		const { channel, payload } = appShortcutDelivery(id);
		shell.send(channel, ...payload);
	},
};

function applyAppMenuAvailability(next: AppMenuAvailability): void {
	appMenuAvailability = next;
	const menu = Menu.getApplicationMenu();
	for (const id of APP_MENU_COMMAND_IDS) {
		const item = menu?.getMenuItemById(id);
		if (item) item.enabled = next[id] === true;
	}
}

function installMacAppMenu(): void {
	Menu.setApplicationMenu(
		Menu.buildFromTemplate(
			buildMacAppMenuTemplate(() => {
				void toggleAppDevTools(browserViewHost, getShellWebContents, isDev);
			}, { appName: app.name, onQuit: menuQuitWithTelemetry }, { ...appMenuOptions(), commands: appMenuCommands }),
		),
	);
}

function buildWindowsAppMenu(): Menu {
	return Menu.buildFromTemplate(
		buildWindowsAppMenuTemplate(() => {
			void toggleAppDevTools(browserViewHost, getShellWebContents, isDev);
		}, appMenuOptions()),
	);
}

function buildLinuxAppMenu(): Menu {
	return Menu.buildFromTemplate(
		buildLinuxAppMenuTemplate(() => {
			void toggleAppDevTools(browserViewHost, getShellWebContents, isDev);
		}, { ...appMenuOptions(), onQuit: menuQuitWithTelemetry }),
	);
}

async function disposeBrowserViewHost(): Promise<void> {
	const host = browserViewHost;
	browserViewHost = null;
	const profileIpc = browserProfileIpc;
	browserProfileIpc = null;
	profileIpc?.dispose();
	browserVaultIpc?.dispose();
	browserVaultIpc = null;
	const profileImporter = browserProfileImporter;
	browserProfileImporter = null;
	if (!host && !profileImporter) return;
	const cleanup = Promise.resolve()
		.then(async () => {
			await profileImporter?.dispose();
			await host?.dispose();
		})
		.catch((error) => {
			console.error("browser host cleanup failed:", error);
		});
	browserCleanupPromises.add(cleanup);
	void cleanup.then(
		() => browserCleanupPromises.delete(cleanup),
		() => browserCleanupPromises.delete(cleanup),
	);
	await cleanup;
}

function browserProfileStateDir(): string {
	const runFile = runFilePath();
	return path.dirname(runFile ?? path.join(os.homedir(), ".ao", "running.json"));
}

// The person's own browser, for pages that refuse AO's Browser panel.
const userBrowser = createUserBrowser({
	platform: process.platform,
	openExternal: (url) => shell.openExternal(url),
	defaultBrowserName: () => app.getApplicationNameForProtocol("https://"),
});

async function clearElectronBrowserProfileData(partition: string): Promise<void> {
	const hostPrefix = `${partition.replace(/^persist:/, "")}-host-`.toLowerCase();
	const hostPartitions = (await readdir(path.join(app.getPath("userData"), "Partitions")).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	}))
		.filter((name) => name.toLowerCase().startsWith(hostPrefix))
		.map((name) => `persist:${name}`);
	await Promise.all([partition, ...hostPartitions].map((name) => {
		const browserSession = session.fromPartition(name);
		// clearCache leaves V8's code cache, which is most of what a cleared partition still holds.
		return Promise.all([browserSession.clearStorageData(), browserSession.clearCache(), browserSession.clearCodeCaches({})]);
	}));
}

async function disposeAllBrowserViewHosts(): Promise<void> {
	for (;;) {
		if (browserViewHost) await disposeBrowserViewHost();
		const pending = [...browserCleanupPromises];
		if (pending.length === 0 && !browserViewHost) return;
		if (pending.length > 0) await Promise.all(pending);
	}
}

// Cached UI locale from startup so createWindowInternal avoids a duplicate disk read.
let cachedUiLocale = DEFAULT_UI_SETTINGS.locale;

async function createWindowInternal(): Promise<void> {
	await disposeAllBrowserViewHosts();
	const log = (message: string) => console.log(`AO: ${message}`);
	const nativeRuntime = new AgentBrowserRuntime({
		binaryPath: resolveAgentBrowserBinaryPath(),
		// Agent Browser creates Unix sockets below each run root. Keep this base
		// deliberately short so the namespace/session suffix stays below macOS's
		// 103-byte sockaddr_un limit; all AO state remains under ~/.ao.
		dataDir: path.join(os.homedir(), ".ao", ...(app.isPackaged ? ["br"] : ["dev", "br"])),
		log,
	});
	const agentBrowserRuntime: BrowserAutomationRuntime =
		!isBrowserEngineAvailable() || process.env.AO_BROWSER_ENGINE === "legacy"
			? nativeRuntime
			: new LendingPanelBrowserRuntime({ log, annotatePng: annotatePanelPng }, nativeRuntime);
	// Stale socket/dir scavenging runs in the background; run() awaits it if still in flight.
	void agentBrowserRuntime.prepare().catch((error: unknown) => {
		if (!browserQuitRequested) console.warn("AO: browser runtime cleanup failed:", error);
	});
	if (browserQuitRequested) {
		await agentBrowserRuntime.dispose();
		return;
	}
	const browserProfileStore = await createBrowserProfileStore({ stateDir: browserProfileStateDir() });
	// Agents start in a persistent profile, so a site the user signed in to once
	// stays signed in for the next session. Temporary stays a per-session choice.
	await browserProfileStore.ensureDefaultProfile(defaultBrowserProfileName(cachedUiLocale)).catch((error: unknown) => {
		console.warn(`AO: could not create the default browser profile: ${(error as Error).message}`);
	});
	// In the background: this must never hold up the window.
	void repairBrowserProfileCookies({
		stateDir: browserProfileStateDir(),
		profileIds: browserProfileStore.profiles.map((profile) => profile.id),
		fromProfile: (profileId) => session.fromPartition(browserProfilePartition(profileId)),
		cookieDatabase: (profileId) =>
			path.join(app.getPath("userData"), "Partitions", browserProfilePartition(profileId).replace(/^persist:/, ""), "Cookies"),
		log: (message) => console.info(message),
	});
	if (browserLiveCopy) browserLiveCopy.stop();
	else app.on("session-created", () => void browserLiveCopy?.setHosts(lentBrowserHostIds));
	browserLiveCopy = startLiveCopy({
		profileIds: () => browserProfileStore.profiles.map((profile) => profile.id),
		session: (partition) => session.fromPartition(partition),
	});
	void browserLiveCopy.setHosts(lentBrowserHostIds);
	const browserHistoryStore = new BrowserHistoryStore({ stateDir: browserProfileStateDir() });
	const profileImporter = new BrowserProfileImportService({
		stateDir: browserProfileStateDir(),
		profileStore: browserProfileStore,
		historyStore: browserHistoryStore,
		fromPartition: (partition) => session.fromPartition(partition),
	});
	// Stale staging-dir cleanup runs in the background so it never delays window creation.
	void profileImporter.initialize().catch((error: unknown) => {
		if (!browserQuitRequested) console.warn("AO: browser profile importer cleanup failed:", error);
	});
	const restoredWindowState = resolveRestoredWindowState(
		readWindowState(app.getPath("userData")),
		screen.getAllDisplays(),
		{ minWidth: 960, minHeight: 640 },
	);
	const wantTransparentWindow =
		process.platform === "darwin" && readWindowTranslucencyPreference(app.getPath("userData"));
	mainWindowTransparent = wantTransparentWindow;
	windowTranslucent = wantTransparentWindow;
	const windowOptions: Electron.BaseWindowConstructorOptions = {
		width: restoredWindowState?.bounds.width ?? 1320,
		height: restoredWindowState?.bounds.height ?? 860,
		...(restoredWindowState ? { x: restoredWindowState.bounds.x, y: restoredWindowState.bounds.y } : {}),
		minWidth: 960,
		minHeight: 640,
		title: APP_NAME,
		icon: windowIconPath(),
		backgroundColor: NATIVE_WINDOW_BACKGROUND_DARK,
		// Shown once the renderer has loaded (showWhenRendererLoaded below), so the
		// first thing on screen is the app instead of an empty native frame.
		show: false,
		// Keep the custom Windows title bar. Electron supplies the native caption hit tests for Snap Layouts.
		...(process.platform === "win32"
			? {
					titleBarStyle: "hidden" as const,
					titleBarOverlay: windowsCaptionOverlay(1),
					// Hide the native menu bar. A role-based menu is still installed (for
					// accelerators) below; the visible menu is painted by WindowTitlebar.
					autoHideMenuBar: true,
				}
			: process.platform === "linux"
				? {
						// Auto-hide the native menu bar strip. Accelerators stay active
						// via the application menu; pressing Alt reveals the menu bar.
						autoHideMenuBar: true,
					}
				: {
						titleBarStyle: "hiddenInset" as const,
						// Only construct a transparent/vibrant NSWindow when macOS window
						// transparency is enabled; when disabled, an opaque BaseWindow lets
						// Chromium composite without WindowServer alpha-blending overhead.
						// `followWindow` drops live blur to a static fill when unfocused.
						...(wantTransparentWindow
							? {
									transparent: true,
									visualEffectState: "followWindow" as const,
								}
							: {}),
						// Center on the shared header; zoom/resize synchronization follows below.
						trafficLightPosition: { x: MAC_WINDOW_BUTTON_X, y: MAC_TRAFFIC_LIGHT_ROW_HEIGHT / 2 - MAC_WINDOW_BUTTON_RADIUS },
					}),
	};
	mainWindow = new BaseWindow(windowOptions);
	const composition = createWindowComposition({
		mainWindow,
		WebContentsView,
		preload: preloadPath(),
		platform: process.platform,
		allowShellDebugging: isDev,
		hasLivePageBelow: () => browserViewHost?.hasVisiblePanel() ?? false,
	});
	windowComposition = composition;
	syncNativeWindowBackground(true);
	const shellWebContents = getShellWebContents();
	if (!shellWebContents) throw new Error("Orchestrator shell WebContents was not created");
	trustedShellWebContents.set(shellWebContents.id, shellWebContents);
	shellLaunchStarts.set(
		shellWebContents.id,
		shellWindowsCreated++ === 0
			? { kind: "cold", startedAtMs: processStartedAt, ...(firstRunAtLaunch ? { firstRun: true } : {}) }
			: { kind: "warm", startedAtMs: windowRequestedAt },
	);
	// The start belongs to the first document. A reload that lands before that
	// page read it must not report a launch, so later documents get none.
	let shellDocuments = 0;
	shellWebContents.on("did-navigate", () => {
		if (++shellDocuments > 1) shellLaunchStarts.delete(shellWebContents.id);
	});
	relayScrollPhases(shellWebContents);
	showSpellingSuggestions(shellWebContents);
	shellWebContents.once("destroyed", () => {
		trustedShellWebContents.delete(shellWebContents.id);
		shellLaunchStarts.delete(shellWebContents.id);
		applyAppMenuAvailability({});
	});
	// A reload drops any open quit dialog, so the next ⌘Q should ask again.
	shellWebContents.on("did-navigate", () => {
		if (quitConfirmReady) resetQuitConfirm();
	});
	// did-navigate is main-frame only, so an artifact iframe loading cannot clear this.
	// The reloaded renderer reports availability again.
	shellWebContents.on("did-navigate", () => applyAppMenuAvailability({}));

	// On Windows the app paints its own title bar (WindowTitlebar), so the native
	// menu bar is hidden (autoHideMenuBar above). The role-based menu is still
	// installed so its accelerators keep working and act on the focused pane;
	// setMenuBarVisibility(false) keeps the strip itself out of view. macOS gets
	// an explicit menu so DevTools avoids Electron's unsafe built-in role; Linux
	// installs the role-based menu so accelerators and guarded DevTools work,
	// while autoHideMenuBar and setMenuBarVisibility(false) hide the menu strip.
	if (process.platform === "win32") {
		Menu.setApplicationMenu(buildWindowsAppMenu());
		mainWindow.setMenuBarVisibility(false);
	} else if (process.platform === "darwin") {
		installMacAppMenu();
	} else if (process.platform === "linux") {
		Menu.setApplicationMenu(buildLinuxAppMenu());
		mainWindow.setMenuBarVisibility(false);
	}

	// Harden navigation: never let renderer/terminal content open in-app windows or
	// navigate the privileged window away from the app origin. External links go to
	// the OS browser. Keep this in place before exposing any daemon output to the renderer.
	guardPresenterWindows(shellWebContents);
	shellWebContents.setWindowOpenHandler(({ frameName, url }) => {
		const presenter = presenterWindowResponse({ frameName, url });
		if (presenter) return presenter;
		if (isAllowedAppExternalURL(url)) {
			void shell.openExternal(url);
		}
		return { action: "deny" };
	});

	shellWebContents.on("will-navigate", (event, url) => {
		if (url !== shellWebContents.getURL()) {
			event.preventDefault();
		}
	});

	const cloudArtifactFrames = createCloudArtifactFrameRegistry();
	shellWebContents.on("did-navigate", () => cloudArtifactFrames.clear());
	shellWebContents.once("destroyed", () => cloudArtifactFrames.clear());

	shellWebContents.on("will-frame-navigate", (event) => {
		if (event.isMainFrame || !event.frame) return;
		// The app moving its own frame (to the daemon's new port, or to an
		// artifact's inline origin) is not the page navigating away.
		const app = shellWebContents.mainFrame;
		if (event.initiator?.processId === app.processId && event.initiator.routingId === app.routingId) {
			cloudArtifactFrames.pin(event.frame.frameTreeNodeId, event.frame.name);
			return;
		}
		if (blocksRenderFrameNavigation(event.frame.url, event.url, (url) => remoteRegistry.isRenderUrl(url))) event.preventDefault();
	});

	// A cloud artifact frame's page can open another file of its session; the
	// renderer follows it (the file's name, a refused link) by its URL.
	shellWebContents.on("did-frame-navigate", (_event, url, httpResponseCode, _statusText, isMainFrame, frameProcessId, frameRoutingId) => {
		if (isMainFrame) return;
		try {
			if (cloudArtifactPrefix(new URL(url)) === undefined) return;
		} catch {
			return;
		}
		const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
		if (!frame || frame.parent !== shellWebContents.mainFrame) return;
		const frameName = cloudArtifactFrames.resolve(frame.frameTreeNodeId);
		if (!frameName) return;
		shellWebContents.send("cloudArtifact:frameNavigated", { url, status: httpResponseCode, frameName });
	});

	// Agent pages framed in the chat (renders, HTML artifacts) stay off this
	// computer and its network, as the render check's window does: they may
	// load public addresses and their own files. A request is judged by the
	// nearest agent page around its frame; the app's own pass untouched. Pages
	// cannot start workers (their CSP has worker-src 'none'), whose requests
	// carry no frame.
	const blockedPageHosts = new Set<string>();
	const guardAgentPageRequest = (details: Electron.OnBeforeRequestListenerDetails, callback: (response: Electron.CallbackResponse) => void): void => {
		// Loading an agent page into a frame is always allowed: the page's own
		// CSP sandboxes it, and it is judged by its own rule from then on. Not a
		// cloud render page: that route is matched on any origin, so a page
		// framing one is still judged by its own rule (the chat itself frames it
		// from the app, outside any agent page).
		if (details.resourceType === "subFrame" && (isAgentPageUrl(details.url) || remoteRegistry.isRenderUrl(details.url))) return callback({});
		let pageUrl: string | undefined;
		try {
			pageUrl = nearestAgentPage(details.frame, (url) => remoteRegistry.isRenderUrl(url));
		} catch {
			// The frame went away mid-request; nothing of its page is left to load.
		}
		if (!pageUrl) return callback({});
		void agentPageRequestAllowed(details.url, pageUrl).then(
			(allowed) => {
				if (!allowed) {
					const host = URL.canParse(details.url) ? new URL(details.url).host : details.url.slice(0, 80);
					if (blockedPageHosts.size < 100 && !blockedPageHosts.has(host)) {
						blockedPageHosts.add(host);
						console.warn(`AO: blocked an agent page request to ${host}`);
					}
				}
				callback({ cancel: !allowed });
			},
			() => callback({ cancel: true }),
		);
	};
	const { webRequest } = shellWebContents.session;
	if (sessionLoadedFrame) webRequest.onBeforeRequest(guardAgentPageRequest);
	else webRequest.onBeforeRequest({ urls: ["<all_urls>"], types: ["subFrame"] }, (details, callback) => {
		sessionLoadedFrame = true;
		webRequest.onBeforeRequest(guardAgentPageRequest);
		guardAgentPageRequest(details, callback);
	});

	shellWebContents.on("will-prevent-unload", (event) => {
		const quitTeardownActive = isChatDraftQuitTeardownActive({
			agentQuitCleanupComplete,
			agentQuitCleanupInProgress: agentQuitCleanupPromise !== null,
			browserQuitRequested,
		});
		if (
			systemSessionEnding || quitTeardownActive ||
			(chatDraftRisks.length > 0 &&
				((chatDraftQuitConfirmed && !quitConfirm.awaitingStop()) ||
					chatDraftWindowCloseConfirmed ||
					confirmUnsafeChatDraftLeave(chatDraftRisks, (options) => dialog.showMessageBoxSync(options), chatDraftDialog)))
		) {
			// Electron uses preventDefault here to ignore beforeunload and continue
			// leaving.
			event.preventDefault();
			return;
		}
		// Doing nothing honors the renderer's request to stay, so a quit's close
		// did not happen and AO keeps its Dock icon.
		desktopQuit.windowCloseCanceled();
		void quitTelemetry.finish("cancelled");
	});

	mainWindow.on("close", (event) => {
		const quitTeardownState = {
			agentQuitCleanupComplete,
			agentQuitCleanupInProgress: agentQuitCleanupPromise !== null,
			browserQuitRequested,
		};
		const quitTeardownActive = isChatDraftQuitTeardownActive(quitTeardownState);
		// A close only hides to the tray when the tray is up; without it, a close
		// leaves the app on Windows and Linux.
		if (!quitTeardownActive && (process.platform !== "darwin" || trayController)) quitTelemetry.begin("window_close");
		if (
			!quitTeardownActive && !systemSessionEnding && process.platform !== "darwin" && !trayController &&
			BaseWindow.getAllWindows().every((other) => other === mainWindow || !other.isVisible())
		) {
			event.preventDefault();
			app.quit();
			return;
		}
		if (
			!shouldBypassChatDraftWindowCloseGate({
				...quitTeardownState,
				systemSessionEnding,
				chatDraftQuitConfirmed: chatDraftQuitConfirmed && !quitConfirm.awaitingStop(),
				chatDraftWindowCloseConfirmed,
			}) &&
			chatDraftFlushGate.intercept(() => {
				if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
			})
		) {
			event.preventDefault();
			return;
		}
		const preventClose = shouldPreventUnsafeChatDraftClose(
			chatDraftRisks,
			systemSessionEnding || quitTeardownActive || (chatDraftQuitConfirmed && !quitConfirm.awaitingStop()) || chatDraftWindowCloseConfirmed,
			(options) => dialog.showMessageBoxSync(options),
			chatDraftDialog,
		);
		if (preventClose) {
			desktopQuit.windowCloseCanceled();
			void quitTelemetry.finish("cancelled");
			event.preventDefault();
			return;
		}
		if (chatDraftRisks.length > 0 && !quitTeardownActive) chatDraftWindowCloseConfirmed = true;
		if (mainWindow && !mainWindow.isDestroyed()) {
			writeWindowState(app.getPath("userData"), captureWindowState(mainWindow));
		}
	});
	// Windows shutdown or log off: never hold it.
	mainWindow.on("session-end", () => {
		systemSessionEnding = true;
		supervisorLink?.noteSystemShutdown();
		dismissQuitFallback();
		quitTelemetry.begin("os_shutdown");
		chatDraftFlushGate.abort();
		exitFeedbackGate.bypass();
	});

	// Application shortcuts are handled here so they fire no matter which web
	// contents holds focus — the shell renderer, xterm's helper textarea, or a
	// browser-preview view (wired per-view in the browser host).
	const isMac = process.platform === "darwin";
	if (!isDev) {
		attachShellReloadGuard(
			shellWebContents,
			isMac,
			() => Boolean(browserViewHost?.getLastFocusedPanelContents()),
			() => keybindingRecordingActive,
		);
	}
	attachAppShortcuts(
		shellWebContents,
		isMac,
		shellWebContents,
		false,
		() => keybindingOverrides,
		() => keybindingRecordingActive,
		(id, chord) =>
			!browserViewHost?.isLastUsedBrowser() ||
			shouldHandleAppShortcutInBrowserContext(id, chord, isMac),
		(id) => {
			if (id !== "toggle-browser-devtools") return;
			void toggleAppDevTools(browserViewHost, getShellWebContents, isDev);
		},
		() => terminalFocused,
		() => terminalFontSizeFocused,
		() => artifactZoomEngaged,
		(id) => shellWebContents.send(APP_SHORTCUT_PRESSED_CHANNEL, id),
		() => artifactEscapeArmed,
	);

	browserViewHost = createBrowserViewHost({
		onTabCloseFailure: createBrowserCloseDiagnostics(browserProfileStateDir(), app.getVersion()),
		// Agent tabs: only a connected host's or a cloud session's own
		// agent-browser viewer may report the remote page a Browser tab shows.
		isAgentBrowserUrl: (url) => remoteRegistry.isAgentBrowserUrl(url) || cloudAgentProxy.isAgentBrowserUrl(url),
		mainWindow,
		shellWebContents,
		emptyPageColor: () => (nativeTheme.shouldUseDarkColors ? NATIVE_WINDOW_BACKGROUND_DARK : NATIVE_WINDOW_BACKGROUND_LIGHT),
		ipcMain,
		shell,
		WebContentsView,
		annotatePreloadPath: annotatePreloadPath(),
		rendererOrigin: new URL(rendererUrl()).origin,
		isMac,
		getKeybindingOverrides: () => keybindingOverrides,
		isKeybindingRecording: () => keybindingRecordingActive,
		agentBrowserRuntime,
		credentialFiller: browserCredentialFiller,
		isCloseShellTerminalShortcutEnabled: () => closeShellTerminalShortcutEnabled,
		browserProfileStore,
		isProjectBrowserTemporary: createProjectBrowserTemporaryLookup({
			daemonPort: () => (daemonStatus.state === "ready" ? daemonStatus.port : undefined),
			hostApi: (hostId) => {
				const url = remoteRegistry.apiBase(hostId);
				if (url) return { url };
				const lent = lendStates.get(hostId) === "connected" ? lendHosts.find((entry) => entry.hostId === hostId) : undefined;
				return lent && lentConnection(lent);
			},
		}),
		browserHistoryStore,
		browserDownloadManager: createBrowserDownloadManager({
			downloadsDirectory: app.getPath("downloads"),
			historyPath: path.join(desktopDataDir, "browser-downloads.json"),
			shell,
			notify: (state) => shellWebContents.send("browser:downloadsChanged", state),
		}),
		clearBrowserProfileData: clearElectronBrowserProfileData,
		openInUserBrowser: (url) => userBrowser.open(url),
		describeUserBrowser: () => userBrowser.describe(),
		openSessionLink: (url) => void handleCloudDeepLinkAndFocus(url),
		artifactViewerOrigins: SHARED_ARTIFACT_VIEWER_ORIGINS,
		prepareBrowserPartition: (partition) =>
			applyBrowserIdentity(session.fromPartition(partition), {
				chromeVersion: process.versions.chrome,
				platform: process.platform,
				languages: acceptLanguages(app.getLocale(), app.getPreferredSystemLanguages()),
				daemonOrigins: () => [
					...[process.env.AO_ALLOWED_ORIGINS, cachedShellEnv?.AO_ALLOWED_ORIGINS].flatMap((origins) => origins?.split(",") ?? []),
					...(isDev ? [new URL(rendererUrl()).origin] : []),
				],
			}),
		routeBrowserPartition: (partition, hostId) => routeLoopback(session.fromPartition(partition), hostId),
		clipboard: { writeImage: writeClipboardImage },
		onNativeViewAdded: () => windowComposition?.restackShell(),
	});
	browserProfileImporter = profileImporter;
	browserVaultIpc = registerBrowserVaultIpc({
		ipcMain,
		shellWebContents,
		store: browserVaultStore,
		keychainAvailable: browserVaultAvailable,
	});
	browserProfileIpc = registerBrowserProfileIpc({
		ipcMain,
		shellWebContents,
		mainWindow,
		store: browserProfileStore,
		importer: profileImporter,
		profileHasSiteData: async (profileId) => {
			const cookies = await session.fromPartition(browserProfilePartition(profileId)).cookies.get({});
			return cookies.some((cookie) => !/^\.?(localhost|127\.0\.0\.1|\[::1\])$/.test(cookie.domain ?? ""));
		},
		host: browserViewHost,
		buildMenu: (items: BrowserProfileMenuItem[]) => {
			const menu = Menu.buildFromTemplate(items as Electron.MenuItemConstructorOptions[]);
			return { popup: (options) => menu.popup(options as Electron.PopupOptions) };
		},
	});
	if (daemonStatus.state === "ready") {
		establishBrowserRuntimeLink();
		establishBrowserStreamLink();
	}

	mainWindow.once("show", () => launchTiming.mark("windowShown"));
	showWhenRendererLoaded(mainWindow, shellWebContents, {
		maximized: restoredWindowState?.maximized,
		fullscreen: restoredWindowState?.fullscreen,
	});
	void shellWebContents.loadURL(rendererUrl());

	if (isDev && process.env.AO_OPEN_DEVTOOLS === "1") {
		shellWebContents.once("did-frame-finish-load", () => {
			shellWebContents.openDevTools({ mode: "detach" });
		});
	}

	// Resizes fire per frame, so debounce native chrome sync during a drag and
	// flush immediately once a resize settles, skipping unchanged zoom factors;
	// show, restore, reload and zoom re-apply the native background in full.
	let lastSentZoomFactor: number | null = null;
	let resizeChromeTimer: ReturnType<typeof setTimeout> | null = null;
	const syncWindowChrome = (force = true) => {
		if (resizeChromeTimer) {
			clearTimeout(resizeChromeTimer);
			resizeChromeTimer = null;
		}
		if (!mainWindow || shellWebContents.isDestroyed()) return;
		syncNativeWindowBackground(force);
		if (process.platform === "darwin") syncMacWindowButtons(mainWindow, shellWebContents, macWindowEdgeExtra);
		const zoom = shellWebContents.getZoomFactor();
		if (force || zoom !== lastSentZoomFactor) {
			lastSentZoomFactor = zoom;
			shellWebContents.send("window:zoom", zoom);
		}
	};
	const scheduleResizeChromeSync = () => {
		if (resizeChromeTimer) clearTimeout(resizeChromeTimer);
		resizeChromeTimer = setTimeout(() => {
			resizeChromeTimer = null;
			syncWindowChrome(false);
		}, 120);
	};
	// Resize settle, zoom, and fullscreen exit can reset AppKit's button placement.
	mainWindow.on("resize", scheduleResizeChromeSync);
	mainWindow.on("resized", () => syncWindowChrome(false));
	mainWindow.on("closed", () => {
		if (resizeChromeTimer) {
			clearTimeout(resizeChromeTimer);
			resizeChromeTimer = null;
		}
	});
	mainWindow.on("show", () => syncWindowChrome());
	mainWindow.on("restore", () => syncWindowChrome());
	shellWebContents.on("did-finish-load", () => syncWindowChrome());
	shellWebContents.on("zoom-changed", () => setTimeout(syncWindowChrome, 0));

	// Native fullscreen removes the traffic-light horizontal reserve, while
	// the renderer keeps the same header height and navigation centerline.
	const pushFullScreen = () => {
		if (!mainWindow) return;
		syncNativeWindowBackground(true);
		getShellWebContents()?.send("window:fullscreen", mainWindow.isFullScreen());
	};
	const pushMaximized = () => {
		if (!mainWindow) return;
		getShellWebContents()?.send("window:maximized", mainWindow.isMaximized());
	};
	mainWindow.on("enter-full-screen", pushFullScreen);
	mainWindow.on("leave-full-screen", () => {
		syncWindowChrome();
		pushFullScreen();
	});
	mainWindow.on("maximize", pushMaximized);
	mainWindow.on("unmaximize", pushMaximized);
	// Whether the person is using the app follows the window's focus and visibility.
	const refreshAttention = () => desktopAttention?.refresh();
	const pushFocused = () => {
		if (!mainWindow || mainWindow.isDestroyed()) return;
		getShellWebContents()?.send("window:focused", mainWindow.isFocused());
	};
	mainWindow.on("focus", () => {
		refreshAttention();
		pushFocused();
	});
	mainWindow.on("blur", () => {
		refreshAttention();
		pushFocused();
	});
	mainWindow.on("show", refreshAttention);
	mainWindow.on("hide", refreshAttention);
	mainWindow.on("minimize", refreshAttention);
	mainWindow.on("restore", refreshAttention);
	mainWindow.on("blur", () => {
		keybindingRecordingActive = false;
		// Leaving the app (switching apps, hiding, minimizing) finishes dictation.
		dictation.stop();
	});
	shellWebContents.on("render-process-gone", () => {
		keybindingRecordingActive = false;
		terminalFocused = false;
		terminalFontSizeFocused = false;
		artifactZoomEngaged = false;
		artifactEscapeArmed = false;
	});
	// Main frame only: did-start-loading also fires when an artifact's iframe
	// loads, which would empty the tray menu and disarm Escape and the shortcuts.
	shellWebContents.on("did-navigate", () => {
		terminalFocused = false;
		terminalFontSizeFocused = false;
		artifactZoomEngaged = false;
		// Not trayLifecycle.clear(): a tray click waiting for this page must survive.
		trayController?.clear();
		artifactEscapeArmed = false;
		chatDraftFlushGate.abort();
	});
	function resetQuitConfirm() {
		quitConfirmReady = false;
		dismissQuitFallback();
		quitConfirm.reset();
	}
	shellWebContents.on("render-process-gone", () => {
		resetQuitConfirm();
		trayLifecycle.clear();
		chatDraftFlushGate.abort();
		exitFeedbackGate.abort();
	});
	// A main-frame reload drops the dialog; did-navigate ignores artifact iframes.
	shellWebContents.on("did-navigate", () => exitFeedbackGate.abort());

	mainWindow.on("closed", () => {
		lifecycleLog("main_window_closed");
		resetQuitConfirm();
		// The snapshot window is a BaseWindow too: left open it would count as the app's last window,
		// and the requests still queued must not open another one.
		artifactSnapshotStore.cancel();
		artifactSnapshotRenderer.close();
		chatDraftRisks = [];
		chatDraftDialog = undefined;
		chatDraftQuitConfirmed = false;
		chatDraftWindowCloseConfirmed = false;
		chatDraftFlushGate.reset();
		keybindingRecordingActive = false;
		if (windowComposition === composition) windowComposition = null;
		void disposeBrowserViewHost()
			.finally(() => {
				composition.dispose();
			})
			.catch((error) => {
				console.error("AO: window teardown failed:", error);
			});
		mainWindow = null;
		desktopAttention?.refresh();
		// Drop any pending dock bounce with the window it was attached to: its
		// focus listener died with the window, so leaving the id set would make
		// the next bounce skip attaching one to the replacement window.
		cancelDockBounce();
		trayLifecycle.clearPendingTarget();
		desktopQuit.windowClosed();
		// With the tray, the close button left the app running in the tray.
		if (trayController && quitTelemetry.method() === "window_close") void quitTelemetry.finish("hidden_to_tray");
	});
}

function createWindow(): Promise<void> {
	if (createWindowPromise) return createWindowPromise;
	// A background quit hid the Dock icon; bring it back with the window.
	void app.dock?.show();
	windowRequestedAt = Date.now();
	const pending = createWindowInternal();
	createWindowPromise = pending;
	void pending.then(
		() => {
			if (createWindowPromise === pending) createWindowPromise = null;
		},
		() => {
			if (createWindowPromise === pending) createWindowPromise = null;
		},
	);
	return pending;
}

function resolveAgentBrowserBinaryPath(): string {
	const override = process.env.AO_AGENT_BROWSER_PATH?.trim();
	if (override) return path.resolve(override);
	const binary = process.platform === "win32" ? "agent-browser.exe" : "agent-browser";
	return app.isPackaged
		? path.join(process.resourcesPath, "agent-browser", binary)
		: path.join(app.getAppPath(), "agent-browser", binary);
}

// How long the supervisor waits for the daemon to confirm its bound port (via
// the listen log line or running.json). A daemon that cannot confirm startup in
// this window is reported with its captured output instead of being treated as
// ready on an assumed port.
const PORT_DISCOVERY_TIMEOUT_MS = 30_000;
// Longer than an ordinary daemon takes to stop, so a normal replacement shows nothing.
const DATA_DIR_HELD_NOTICE_MS = 5_000;
const DAEMON_RESTART_STOP_TIMEOUT_MS = 5_000;
const RUN_FILE_POLL_MS = 300;
// Accept run-files stamped slightly before our spawn timestamp: the daemon's
// clock reading and ours race within normal scheduling jitter.
const RUN_FILE_FRESHNESS_SKEW_MS = 2_000;
const DAEMON_PROBE_TIMEOUT_MS = 2_000;

function runFilePath(): string | null {
	if (process.env.AO_RUN_FILE) return process.env.AO_RUN_FILE;
	if (isDev) return path.join(os.homedir(), ".ao", DEV_STATE_SUBDIR, "running.json");
	return defaultRunFilePath(process.platform, process.env, os.homedir());
}

function editorStateDir(): string {
	const runFile = runFilePath();
	if (!runFile) throw new Error("Orchestrator state directory is not available.");
	return path.dirname(runFile);
}

// Tagged so the renderer reads these as "couldn't check" rather than "the worktree is gone".
const workspaceCheckUnavailable = (message: string) =>
	Object.assign(new Error(message), { code: "SERVICE_UNAVAILABLE" });

// Reads one absolute session path from the loopback-only desktop routes.
async function fetchDesktopSessionPath(
	sessionId: string,
	route: "workspace" | "artifacts",
	field: "workspacePath" | "artifactDir",
	unavailableMessage: string,
): Promise<string> {
	if (daemonStatus.state !== "ready" || !daemonStatus.port) {
		throw workspaceCheckUnavailable("Daemon is not ready.");
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DAEMON_PROBE_TIMEOUT_MS);
	try {
		// Electron net.fetch adds browser metadata without Origin, which the daemon rejects.
		const response = await fetch(
			`http://127.0.0.1:${daemonStatus.port}/api/v1/desktop/sessions/${encodeURIComponent(sessionId)}/${route}`,
			{ signal: controller.signal },
		).catch((error: unknown) => {
			if (error instanceof Error && error.name === "AbortError") throw error;
			throw workspaceCheckUnavailable("Daemon is not reachable.");
		});
		const body = await response.json().catch((error: unknown) => {
			if (response.status >= 500) throw workspaceCheckUnavailable("Daemon is not ready.");
			throw error;
		}) as Record<string, unknown>;
		if (!response.ok) {
			const message = typeof body.message === "string" ? body.message : unavailableMessage;
			throw Object.assign(new Error(message), typeof body.code === "string" ? { code: body.code } : {});
		}
		const sessionPath = body[field];
		if (typeof sessionPath !== "string" || !path.isAbsolute(sessionPath)) {
			throw new Error(unavailableMessage);
		}
		return sessionPath;
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") {
			throw workspaceCheckUnavailable("Timed out while resolving the session workspace.");
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function resolveSessionWorkspaceForDesktop(sessionId: string): Promise<string> {
	return fetchDesktopSessionPath(sessionId, "workspace", "workspacePath", "Session workspace is not available.");
}

// The daemon owns each session's artifact directory, which can live outside
// this app's data dir when the daemon runs with its own AO_DATA_DIR.
function resolveSessionArtifactDirForDesktop(sessionId: string): Promise<string> {
	return fetchDesktopSessionPath(sessionId, "artifacts", "artifactDir", "This session has no artifacts folder yet.");
}

// A file's own OS handler may not be a browser (a PNG opens in Preview), so on
// macOS and Windows the default https handler opens it; elsewhere, or when that
// handler is unknown or fails to launch (a moved app, a stale handler), the
// file's handler does.
async function openFileInDefaultBrowser(filePath: string): Promise<void> {
	if (process.platform === "darwin" || process.platform === "win32") {
		const browser = await app.getApplicationInfoForProtocol("https://").catch(() => undefined);
		if (browser?.path) {
			try {
				if (process.platform === "darwin") {
					await launchCommand("open", ["-a", browser.path, filePath], path.dirname(filePath));
				} else {
					await launchCommand(browser.path, [pathToFileURL(filePath).toString()], path.dirname(filePath));
				}
				return;
			} catch (error) {
				console.warn("AO: unable to launch the default browser; opening with the file's handler", error);
			}
		}
	}
	await shell.openExternal(pathToFileURL(filePath).toString());
}

const editorHandoff = createEditorHandoff({
	platform: process.platform,
	env: process.env,
	homeDir: os.homedir(),
	resolveWorkspace: resolveSessionWorkspaceForDesktop,
	resolveArtifactDir: resolveSessionArtifactDirForDesktop,
	readPreference: async () => (await readEditorSettings(editorStateDir())).preferredEditorId,
	writePreference: async (editorId) => {
		await writeEditorPreference(editorStateDir(), editorId);
	},
	launch: (command, args, cwd) => launchCommand(command, args, cwd),
	openDirectory: async (workspacePath) => {
		const error = await shell.openPath(workspacePath);
		if (error) throw new Error(error);
	},
	revealPath: async (filePath) => {
		if (!(await stat(filePath).catch(() => undefined))) throw new Error(`${filePath} does not exist`);
		shell.showItemInFolder(filePath);
	},
	openInBrowser: (filePath) => openFileInDefaultBrowser(filePath),
	realPath: (candidatePath) => realpath(candidatePath),
	copyText: (text) => clipboard.writeText(text),
	discoverTerminalApps: discoverMacTerminalApps,
	readIcon: (appPath) => readNativeAppIcon(appPath, {
		platform: process.platform,
		cacheDir: path.join(app.getPath("userData"), "native-app-icons"),
		fileIcon: async (filePath) => (await app.getFileIcon(filePath, { size: "normal" })).toDataURL(),
	}),
	logError: (message, error) => console.error(message, error),
});
// Terminal apps (cmux, Warp, ...) come from a Launch Services scan; run it
// once in the background so the first "Open in" already lists them.
void app.whenReady().then(() => editorHandoff.warmTerminals());

const localFileService = createLocalFileService({
	platform: process.platform,
	homeDir: os.homedir(),
	resolveWorkspace: resolveSessionWorkspaceForDesktop,
	resolveArtifactDir: resolveSessionArtifactDirForDesktop,
	openPath: async (filePath) => {
		const error = await shell.openPath(filePath);
		if (error) throw new AoError("LOCAL_FILE_OPEN_FAILED", error);
	},
	revealPath: async (filePath) => {
		if (!(await stat(filePath).catch(() => undefined))) throw new AoError("LOCAL_FILE_NOT_FOUND", `${filePath} does not exist`);
		shell.showItemInFolder(filePath);
	},
	realPath: (candidatePath) => realpath(candidatePath),
});

// How long to wait for the login shell to print its env before giving up. A
// misconfigured rc that blocks (or a slow nvm/pyenv chain) must not hang startup;
// the daemon then falls back to the static PATH floor.
const SHELL_ENV_TIMEOUT_MS = 3_000;

// The login-shell env resolved once at startup (see docs/daemon-environment.md),
// or null when the probe failed/timed out. Read synchronously by daemonEnv().
let cachedShellEnv: Record<string, string> | null = null;
// Memoize the in-flight resolution so concurrent/repeat awaits are cheap.
let shellEnvPromise: Promise<void> | null = null;
let terminalShellPreference: TerminalShellPreference = { ...DEFAULT_TERMINAL_SHELL };
const configuredLoginShell = process.platform === "darwin" ? (os.userInfo().shell ?? undefined) : undefined;

// Telemetry defaults stamped on the daemon env on every platform; explicit env
// always wins.
//
// Unpackaged builds keep local event recording but never export to PostHog: a
// dev loop or a CI job driving the real app would otherwise bill production
// events and inflate install/DAU counts. Set AO_TELEMETRY_REMOTE explicitly to
// exercise the export path from a dev build.
function telemetryOverrides(): Record<string, string> {
	const key = process.env.AO_TELEMETRY_POSTHOG_KEY ?? (import.meta.env.VITE_AO_POSTHOG_KEY?.trim() || DEFAULT_POSTHOG_PROJECT_KEY);
	const { isCi, isContainer } = detectCiEnvironment(process.env, existsSync);
	return {
		AO_TELEMETRY_CI: isCi ? "1" : "0",
		AO_TELEMETRY_EVENTS: process.env.AO_TELEMETRY_EVENTS ?? "on",
		AO_TELEMETRY_REMOTE: process.env.AO_TELEMETRY_REMOTE ?? (isDev || !key.trim() || isCi || isContainer ? "off" : "posthog"),
		AO_TELEMETRY_POSTHOG_KEY: key,
		AO_TELEMETRY_POSTHOG_HOST: process.env.AO_TELEMETRY_POSTHOG_HOST ?? DEFAULT_POSTHOG_HOST,
		// Daemon-side Sentry (5xx + panics with Go stacks). Stamped on the daemon
		// env so the spawned daemon inherits the DSN; off in dev and in any copy
		// that is not a published stable or nightly build, and an explicit env
		// always wins. A blank value leaves the daemon's Sentry a no-op.
		AO_SENTRY_DSN: daemonSentryDsn(process.env.AO_SENTRY_DSN, process.env.AO_TELEMETRY_APP_VERSION ?? app.getVersion(), isDev),
		// The daemon binary has no version of its own that release tooling sets,
		// so without this every daemon event lands unattributable to a release.
		AO_TELEMETRY_APP_VERSION: process.env.AO_TELEMETRY_APP_VERSION ?? app.getVersion(),
		// Kill switch: forwarded so a noisy stream can be silenced by env on an
		// install that already exists, without shipping a new build.
		...(process.env.AO_TELEMETRY_DISABLED_EVENTS
			? { AO_TELEMETRY_DISABLED_EVENTS: process.env.AO_TELEMETRY_DISABLED_EVENTS }
			: {}),
	};
}

// The login-shell env probe; see main/login-shell-runner.ts for why it runs
// in its own process group.
const loginShellRunner = (timeoutMs: number): ShellRunner => createLoginShellRunner(timeoutMs);

const runLoginShell = loginShellRunner(SHELL_ENV_TIMEOUT_MS);

function lookupWindowsExecutable(candidate: string): string | null {
	const trimmed = candidate.trim().replace(/^"|"$/g, "");
	if (!trimmed) return null;
	const hasDirectory = trimmed.includes("\\") || trimmed.includes("/") || path.isAbsolute(trimmed);
	const candidates = hasDirectory
		? [trimmed]
		: (process.env.PATH ?? process.env.Path ?? "")
				.split(path.delimiter)
				.filter(Boolean)
				.map((directory) => path.join(directory, trimmed));
	for (const resolved of candidates) {
		if (existsSync(resolved)) return resolved;
	}
	return null;
}

// Resolve the login-shell env once and cache it. On Windows the selected
// terminal shell is used for the probe too, so shell profiles and PATH exports
// stay consistent between standalone terminals and daemon startup.
function ensureShellEnv(): Promise<void> {
	if (!shellEnvPromise) {
		if (process.platform === "win32") {
			const probe =
				resolveWindowsShellProbe(terminalShellPreference, process.env, lookupWindowsExecutable) ??
				resolveWindowsShellProbe(DEFAULT_TERMINAL_SHELL, process.env, lookupWindowsExecutable);
			if (!probe) {
				shellEnvPromise = Promise.resolve();
				cachedShellEnv = null;
				return shellEnvPromise;
			}
			shellEnvPromise = resolveShellEnvWithSpec(probe, runLoginShell).then((resolved) => {
				cachedShellEnv = resolved;
				if (!resolved) {
					console.error("AO: could not read the login-shell environment; falling back to the process environment.");
				}
			});
			return shellEnvPromise;
		}
		shellEnvPromise = resolveShellEnv(process.env, runLoginShell, configuredLoginShell).then((resolved) => {
			cachedShellEnv = resolved;
			if (!resolved) {
				console.error("AO: could not read the login-shell environment; falling back to a static PATH floor.");
			}
		});
	}
	return shellEnvPromise;
}

// The early probe runs while Electron itself is starting, the busiest moment
// of launch. If it failed there, probe once more before settling for a bare
// PATH. Every caller resolves after that one retry, whichever of them starts it.
function retryFailedEarlyShellEnvProbe(): Promise<void> {
	if (!cachedShellEnv && earlyShellEnvProbe && shellEnvPromise === earlyShellEnvProbe) {
		earlyShellEnvProbe = null;
		shellEnvPromise = null;
	}
	return ensureShellEnv();
}

// The daemon spawn waits on this probe (0.2-2s), so start it with the process
// rather than after the window opens. Windows probes the shell chosen in UI
// settings, which are not loaded yet, so it still starts with the daemon.
let earlyShellEnvProbe: Promise<void> | null = null;
if (process.platform !== "win32") {
	earlyShellEnvProbe = ensureShellEnv();
	earlyShellEnvProbe.catch(() => undefined);
}

// One id per app launch, minted eagerly so every daemon spawn in this process
// (including supervisor restarts) reports the same run. An explicit
// AO_APP_RUN_ID in the environment wins, which lets a test or a wrapper pin it.
const appRunId = process.env.AO_APP_RUN_ID ?? `apprun-${randomUUID()}`;
// The browser runtime token identifies this app to the daemon's runtime broker.
// It is derived from an owner-only key in the data dir so it survives an app
// restart: a daemon kept alive by AO_KEEP_DAEMON (or adopted under a pinned
// AO_APP_RUN_ID) outlives the launch that spawned it, and a per-launch token left
// that daemon permanently unable to authenticate this app. Falls back to a
// per-launch token when the key cannot be persisted, which restores the old
// behavior — the daemon is replaced instead of adopted — rather than failing to
// start.
const browserRuntimeToken = (() => {
	try {
		return resolveBrowserRuntimeToken(desktopDataDir);
	} catch (error) {
		console.warn(`AO: browser runtime key unavailable (${String(error)}); using a per-launch token`);
		return randomBytes(32).toString("base64url");
	}
})();

// How long a launch waits for a bundled daemon executable that is not on disk
// yet before reporting it missing.
const BUNDLED_DAEMON_WAIT_MS = 10_000;
// How long an exit waits for the daemon's pipes to deliver its last lines,
// which name the fatal error, before it is classified.
const DAEMON_EXIT_DRAIN_MS = 250;

function daemonEnv(forceKeep = keepDaemonAlive(process.env)): NodeJS.ProcessEnv {
	// AO_OWNER is the daemon's durable spawn-mode record: the daemon writes it
	// into running.json and the attach path reads it to decide the supervisor
	// link from the daemon's own state (not this Electron process's env, which
	// differs across launches). A keep-alive daemon is "persistent" (never
	// re-linked, survives app quit); a normal app-owned daemon is "app";
	// headless `ao start` sets none (stays unlinked, persistent by default).
	//
	// AO_APP_RUN_ID scopes temporary command/auth terminals to this app launch.
	// User-opened shells remain attachable across launches while their PTYs live.
	const AO_OWNER = forceKeep ? "persistent" : "app";
	const ownerTag = {
		AO_OWNER,
		AO_DATA_DIR: desktopDataDir,
		AO_APP_RUN_ID: appRunId,
        ...(process.platform === "darwin" ? { AO_WAKE_HELPER: app.isPackaged
            ? path.join(process.resourcesPath, "wake-helper", "ao-wake")
            : path.join(app.getAppPath(), "wake-helper", "ao-wake") } : {}),
		// The browser runtime token is handed over through the child's private
		// stdin pipe below. Never put it in the daemon environment, where a
		// same-UID worker could inspect the parent process, and never in argv.
		// It is derived from an owner-only key in the data dir so an app restart
		// can still authenticate a kept-alive daemon it adopts.
		AO_BROWSER_RUNTIME_TOKEN: "",
		AO_BROWSER_RUNTIME_TOKEN_STDIN: "1",
		// Under AppImage, APPIMAGE is the stable outer .AppImage file path (the
		// FUSE mount in executablePath is random per launch). The daemon echoes
		// it as appImagePath in /healthz|/readyz so the identity check can
		// recognise its own daemon across a relaunch-to-update.
		...(process.env.APPIMAGE ? { AO_APPIMAGE: process.env.APPIMAGE } : {}),
		// Claude Code Chat uses AO's packaged ACP adapter + Node runtime. The
		// provider executable itself is resolved by the daemon from the user's PATH
		// and passed through CLAUDE_CODE_EXECUTABLE; it is not part of this resource.
		AO_ACP_RUNTIME_DIR:
			process.env.AO_ACP_RUNTIME_DIR ??
			(app.isPackaged
				? path.join(process.resourcesPath, "acp-runtime")
				: path.join(app.getAppPath(), "resources", "acp-runtime")),
		// The packaged macOS app ships cloudflared, so turning on remote access
		// never waits for an install. An explicit AO_CLOUDFLARED_PATH still wins.
		...(app.isPackaged && process.platform === "darwin"
			? { AO_CLOUDFLARED_PATH: process.env.AO_CLOUDFLARED_PATH ?? path.join(process.resourcesPath, "cloudflared", "cloudflared") }
			: {}),
	};
	// In dev mode, inject isolation defaults so the dev daemon never collides with
	// the installed app. User-set env vars take priority (checked first).
	const devExtras: Record<string, string> = {};
	if (isDev) {
		if (!process.env.AO_PORT) devExtras.AO_PORT = String(DEV_DAEMON_PORT);
		if (!process.env.AO_RUN_FILE) devExtras.AO_RUN_FILE = runFilePath() ?? "";
		if (!process.env.AO_DATA_DIR) devExtras.AO_DATA_DIR = path.join(os.homedir(), ".ao", DEV_STATE_SUBDIR, "data");
		devExtras.AO_ALLOWED_ORIGINS = devDaemonAllowedOrigins(
			process.env.AO_ALLOWED_ORIGINS,
			rendererUrl(),
		);
		// Dev keeps a line for every request; packaged daemons log routine reads at trace.
		// A level set in the app or login-shell environment wins.
		if (!process.env.AO_LOG_LEVEL && !cachedShellEnv?.AO_LOG_LEVEL) devExtras.AO_LOG_LEVEL = "trace";
	}
	// Windows keeps its native environment semantics while overlaying values
	// exported by the selected login-shell probe.
	if (process.platform === "win32") {
		return { ...process.env, ...(cachedShellEnv ?? {}), ...devExtras, ...telemetryOverrides(), ...ownerTag };
	}
	return buildDaemonEnv(
		process.env,
		cachedShellEnv,
		{ ...devExtras, ...telemetryOverrides(), ...ownerTag },
		configuredLoginShell,
	);
}

function processAlive(pid: number): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function readDaemonProbe(port: number, endpoint: "healthz" | "readyz", onTimeout?: () => void): Promise<DaemonProbe | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		onTimeout?.();
		controller.abort();
	}, DAEMON_PROBE_TIMEOUT_MS);
	try {
		// Electron net.fetch adds browser metadata without Origin, which the daemon rejects.
		const response = await fetch(`http://127.0.0.1:${port}/${endpoint}`, { signal: controller.signal });
		if (!response.ok) return null;
		return parseDaemonProbe(endpoint, await response.json());
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function daemonIdentityError(launch: DaemonLaunchSpec, probe: DaemonProbe): string | null {
	if (launch.source === "dev") {
		const cwdMatches = probe.workingDirectory ? sameCanonicalPath(probe.workingDirectory, launch.cwd) : false;
		const startupCwdMatches = probe.startupWorkingDirectory
			? sameCanonicalPath(probe.startupWorkingDirectory, launch.cwd)
			: false;
		const executableMatches = probe.executablePath ? canonicalPathInside(probe.executablePath, launch.cwd) : false;
		if (!probe.workingDirectory && !probe.startupWorkingDirectory && !probe.executablePath) {
			return "An older Orchestrator daemon is already running, but it does not report its checkout identity. Stop it and restart this app.";
		}
		if (!cwdMatches && !startupCwdMatches && !executableMatches) {
			const actual =
				probe.startupWorkingDirectory ?? probe.workingDirectory ?? probe.executablePath ?? "an unknown location";
			return `Another Orchestrator daemon is already running from ${actual}; expected this checkout at ${launch.cwd}. Stop the other daemon before using this checkout.`;
		}
		return null;
	}

	if (launch.source === "bundled") {
		return bundledDaemonIdentityError(probe, launch.command, process.env.APPIMAGE, sameCanonicalPath);
	}
	return null;
}

/**
 * Establish (or re-establish) the OS-native liveness link to the daemon's
 * supervisor socket. Holding this connection keeps the daemon alive: when
 * Electron exits completely (tray quit, crash, SIGKILL), the OS closes the fd
 * and the daemon detects EOF, then self-stops after its ~5s grace period.
 *
 * Called unconditionally on the spawn path (we always own that daemon).
 * Called on the attach path only when the daemon is app-owned (owner === "app");
 * headless `ao start` daemons stay unlinked so they remain persistent after
 * app quit.
 */
function supervisorPipeFromRunFile(rfp: string | null): string {
	if (!rfp) return "\\\\.\\pipe\\ao-supervise";
	const dir = path.basename(path.dirname(rfp));
	if (dir === ".ao" || dir === "." || dir === "") return "\\\\.\\pipe\\ao-supervise";
	return "\\\\.\\pipe\\ao-supervise-" + dir.replace(/[^a-zA-Z0-9-]/g, "-");
}

function dropBrowserRuntimeLink(): void {
	browserRuntimeLink?.dispose();
	browserRuntimeLink = null;
	browserRuntimeLinkIdentity = null;
}

function disposeBrowserRuntimeLink(): void {
	const hadLink = browserRuntimeLink !== null;
	dropBrowserRuntimeLink();
	if (hadLink) publishBrowserRuntimeState(BROWSER_RUNTIME_DISCONNECTED);
}

function publishBrowserRuntimeState(state: BrowserRuntimeState): void {
	getShellWebContents()?.send("browser:runtimeState", state);
}

// A replacement link reports "connecting" itself, so dropping the old one first
// does not flash a disconnect in the Browser panel.
function reconnectBrowserRuntimeLink(): void {
	dropBrowserRuntimeLink();
	establishBrowserRuntimeLink();
	if (!browserRuntimeLink) publishBrowserRuntimeState(BROWSER_RUNTIME_DISCONNECTED);
}

function establishBrowserRuntimeLink(): void {
	const rfp = runFilePath();
	if (!rfp) {
		console.warn("AO: browser runtime link skipped; run-file path unavailable");
		return;
	}
	let runInfo: ReturnType<typeof parseRunFile> = null;
	try {
		runInfo = parseRunFile(readFileSync(rfp, "utf8"));
	} catch {
		// Daemon readiness will retry this after running.json becomes readable.
	}
	const address = runInfo?.browserRuntimeAddress;
	if (!address) {
		console.warn("AO: browser runtime link skipped; daemon did not publish an address");
		return;
	}
	const token = browserRuntimeToken;
	const identity = {
		pid: runInfo?.pid ?? 0,
		startedAtMs: runInfo?.startedAtMs ?? 0,
		address,
		token,
	};
	if (browserRuntimeLink && browserRuntimeLinkIdentity && sameBrowserRuntimeIdentity(browserRuntimeLinkIdentity, identity)) {
		return;
	}
	if (browserRuntimeLink) dropBrowserRuntimeLink();
	browserRuntimeLink = connectBrowserRuntime(address, {
		token,
		run: isBrowserEngineAvailable() && process.env.AO_BROWSER_ENGINE !== "legacy",
		execute: (command, signal, context) => {
			if (command.action === REMOTE_APP_UPDATE_ACTION) {
				return runRemoteAppUpdate({
					packaged: app.isPackaged,
					hasUnsavedDrafts: () => chatDraftRisks.length > 0,
					installBlocker: getMacInstallBlocker,
					check: () => checkForUpdatesNow(path.dirname(rfp)),
					download: () => downloadUpdateNow(),
					status: getUpdateStatus,
					install: quitAndInstallUpdate,
				}, command.args ?? {});
			}
			const host = browserViewHost;
			if (!host) {
				throw Object.assign(new Error("Browser target owner is unavailable"), {
					code: "BROWSER_TARGET_UNAVAILABLE",
				});
			}
			// A render check or measure uses its own hidden offscreen window,
			// never the main window or the session's Browser panel.
			if (command.action === "__render-check") {
				return checkRender({ BrowserWindow }, command.args ?? {}, signal);
			}
			if (command.action === "__render-measure") {
				return measureRender({ BrowserWindow }, command.args ?? {}, signal);
			}
			return host.execute(command.sessionId, command.action, command.args, signal, context);
		},
		log: (message) => console.log(`AO: ${message}`),
		onStateChange: publishBrowserRuntimeState,
		onHandshakeRejected: handleBrowserRuntimeRejection,
	});
	browserRuntimeLinkIdentity = identity;
}

/**
 * A daemon we only adopted holds the runtime token of the launch that started it,
 * so an `invalid-token` refusal is permanent for this launch: retrying cannot
 * help, and the browser panel stays unusable. Retire that daemon and start our
 * own, which is handed the current token. Bounded to one attempt per launch by
 * browserRuntimeRecoveryDecision.
 */
function handleBrowserRuntimeRejection(reason: string): void {
	if (daemonAutoRestartStandDown) return;
	const decision = browserRuntimeRecoveryDecision({
		rejectedReason: reason,
		spawnedHere: daemonProcess !== null,
		attempted: browserRuntimeRecoveryAttempted,
	});
	if (decision.action === "wait") return;
	browserRuntimeRecoveryAttempted = true;
	console.warn(`AO: replacing an adopted daemon that refused this app's browser runtime (${decision.reason})`);
	disposeBrowserRuntimeLink();
	setDaemonStatus({
		state: "starting",
		message: "Restarting the Orchestrator daemon to restore the browser runtime.",
	});
	void startDaemon({ forceReplaceAdopted: true, trigger: "browser_runtime_recovery" });
}

function disposeBrowserStreamLink(): void {
	browserStreamLink?.dispose();
	browserStreamLink = null;
	browserStreamLinkIdentity = null;
}

async function handleBrowserStreamControl(control: BrowserStreamControl): Promise<void> {
	const host = browserViewHost;
	if (!host) throw Object.assign(new Error("Browser target owner is unavailable"), { code: "BROWSER_TARGET_UNAVAILABLE" });
	const sessionId = control.sessionId?.trim() ?? "";
	if (!sessionId) throw Object.assign(new Error("sessionId is required"), { code: "INVALID_ARGUMENT" });
	switch (control.type) {
		case "start": {
			const streamId = control.streamId ?? 0;
			await host.startLiveStream(sessionId, streamId, {
				frame: (frame) => browserStreamLink?.sendFrame({ streamId, ...frame }),
				state: (state) => { browserStreamLink?.sendControl({ type: "state", streamId, sessionId, payload: state }); },
				error: (code, message) => { browserStreamLink?.sendControl({ type: "error", streamId, sessionId, code, message }); },
			});
			return;
		}
		case "stop":
			await host.stopLiveStream(sessionId, control.streamId ?? 0);
			return;
		case "input":
			await host.handleRemoteInput(sessionId, control.payload as BrowserRemoteInput);
			return;
		case "navigate":
			await host.handleRemoteNavigation(sessionId, control.payload as BrowserRemoteNavigation);
			return;
		case "tab":
			await host.handleRemoteTab(sessionId, control.payload as BrowserRemoteTabAction);
			return;
		case "preview": {
			const url = (control.payload as { url?: unknown } | undefined)?.url;
			if (typeof url === "string") await host.openLivePreview(sessionId, url);
			return;
		}
		default:
			throw Object.assign(new Error(`Unsupported browser stream command: ${control.type}`), { code: "INVALID_ARGUMENT" });
	}
}

function establishBrowserStreamLink(): void {
	if (!browserViewHost) return;
	const rfp = runFilePath();
	if (!rfp) return;
	let runInfo: ReturnType<typeof parseRunFile> = null;
	try {
		runInfo = parseRunFile(readFileSync(rfp, "utf8"));
	} catch {
		return;
	}
	const address = runInfo?.browserStreamAddress;
	if (!address) return;
	const identity = { pid: runInfo?.pid ?? 0, startedAtMs: runInfo?.startedAtMs ?? 0, address, token: browserRuntimeToken };
	if (browserStreamLink && browserStreamLinkIdentity && sameBrowserRuntimeIdentity(browserStreamLinkIdentity, identity)) return;
	disposeBrowserStreamLink();
	browserStreamLink = connectBrowserStream(address, {
		token: browserRuntimeToken,
		onControl: handleBrowserStreamControl,
		onDisconnect: () => browserViewHost?.stopAllLiveStreams(),
		log: (message) => console.log(`AO: ${message}`),
	});
	browserStreamLinkIdentity = identity;
}

function establishSupervisorLink(): void {
	const canConnect = () => !agentQuitCleanupComplete && !browserQuitRequested;
	if (agentQuitCleanupPromise || !canConnect()) return;
	const rfp = runFilePath();
	const addr =
		process.platform === "win32"
			? supervisorPipeFromRunFile(rfp)
			: rfp
				? path.join(path.dirname(rfp), "supervise.sock")
				: null;
	if (addr) {
		supervisorLink?.dispose();
		supervisorLink = connectSupervisor(addr, {
			appRunId, ownerKey: browserRuntimeToken, canConnect,
			log: (msg) => console.log(`AO: ${msg}`),
		});
	} else {
		console.warn("AO: supervisor link skipped; run-file path unavailable");
	}
}

async function inspectExistingDaemon(
	launch: DaemonLaunchSpec,
	probe: DaemonProber = readDaemonProbe,
): Promise<{ status: DaemonStatus; owner: string | undefined; appRunId: string | undefined } | null> {
	const handshakePath = runFilePath();
	let runFileContents: string | null = null;
	if (handshakePath) {
		try {
			runFileContents = await readFile(handshakePath, "utf8");
		} catch {
			runFileContents = null;
		}
	}
	const status = await resolveDaemonFromRunFile({
		runFileContents,
		isProcessAlive: processAlive,
		probe,
		identityError: (probe) => daemonIdentityError(launch, probe),
	});
	if (!status) return null;
	const info = runFileContents ? parseRunFile(runFileContents) : null;
	return { status, owner: info?.owner, appRunId: info?.appRunId };
}

async function gracefullyReplaceDaemonForBrowser(status: DaemonStatus): Promise<void> {
	if (!status.port) throw new Error("the running daemon did not report a port");
	const response = await fetch(`http://127.0.0.1:${status.port}/shutdown`, { method: "POST" });
	if (!response.ok) throw new Error(`daemon shutdown returned HTTP ${response.status}`);

	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		if (!(await readDaemonProbe(status.port, "healthz"))) return;
		await new Promise<void>((resolve) => setTimeout(resolve, 200));
	}
	throw new Error("the previous daemon did not stop within 8 seconds");
}

async function refreshDaemonStatus(): Promise<DaemonStatus> {
	if (daemonProcess) {
		return daemonStatus;
	}
	const launch = resolveDaemonLaunch(
		process.env,
		app.isPackaged,
		process.resourcesPath,
		app.getAppPath(),
		os.homedir(),
		process.platform,
	);
	if (!launch) return daemonStatus;
	const existing = await inspectExistingDaemon(launch);
	if (existing) {
		if (!daemonAutoRestartStandDown && browserDaemonOwnershipDecision(appRunId, existing).action === "replace") {
			return startDaemon({ trigger: "renderer_status" });
		}
		setDaemonStatus(existing.status);
	} else if (
		daemonStatus.state === "ready" ||
		(daemonStatus.state === "error" && (daemonStatus.pid || daemonStatus.port))
	) {
		lifecycleLog("daemon_unreachable", { previousState: daemonStatus.state, previousPid: daemonStatus.pid ?? null, decision: "mark_stopped_no_respawn" });
		setDaemonStatus({
			state: "stopped",
			message: "Orchestrator daemon is no longer reachable.",
			code: "daemon_unreachable",
		});
	}
	return daemonStatus;
}

// keepAlive carries a failed launch's captured keep-alive choice into its retry.
async function startDaemon(options: { forceReplaceAdopted?: boolean; autoRestartIntent?: DaemonAutoRestartIntent; trigger?: DaemonStartTrigger; keepAlive?: boolean } = {}): Promise<DaemonStatus> {
	if (!options.autoRestartIntent && daemonStartAutoRestartIntent) {
		daemonStartEpoch += 1;
		daemonStartPromise = null;
	}
	// Sticky, not a parameter of the in-flight call: the renderer's first
	// daemon.getStatus() can attach while boot is still awaiting the shell
	// environment, so a forced replacement requested in that window must be
	// honored by the startup already running instead of being dropped by the
	// memoized promise. startDaemonInner reads it at each attach decision.
	if (options.forceReplaceAdopted) {
		forceReplaceAdoptedRequested = true;
	}
	if (daemonStartPromise) {
		return daemonStartPromise;
	}
	const startEpoch = daemonStartEpoch;
	daemonStartAutoRestartIntent = options.autoRestartIntent;
	const trigger = options.trigger ?? (options.autoRestartIntent ? "auto_restart" : "startup");
	const promise = startDaemonInner(startEpoch, options.autoRestartIntent, trigger, options.keepAlive).finally(() => {
		if (daemonStartPromise === promise) {
			daemonStartPromise = null;
			daemonStartAutoRestartIntent = undefined;
		}
	});
	daemonStartPromise = promise;
	return daemonStartPromise;
}

// The port this Electron instance expects the daemon to bind. In dev mode a
// separate port isolates the dev daemon from the installed-app daemon.
// AO_PORT always wins if set explicitly.
function resolvedDaemonPort(): number {
	return isDev && !process.env.AO_PORT ? DEV_DAEMON_PORT : expectedDaemonPort(process.env);
}

function daemonLaunchEnv(): NodeJS.ProcessEnv {
	if (!isDev || process.platform !== "win32") {
		return process.env;
	}
	try {
		const daemonDir = path.resolve(app.getAppPath(), "daemon");
		const manifestPath = path.join(daemonDir, "dev-daemon.json");
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { path?: unknown };
		if (typeof parsed.path === "string") {
			const daemonPath = path.resolve(parsed.path.trim());
			const relativePath = path.relative(daemonDir, daemonPath);
			if (relativePath && !relativePath.startsWith("..") && !path.isAbsolute(relativePath)) {
				return { ...process.env, AO_DEV_DAEMON_BINARY: daemonPath };
			}
		}
	} catch {
		// Fall back to the legacy fixed dev path; build-daemon writes the manifest.
	}
	return process.env;
}

// `npm run dev` builds resources/acp-runtime in predev, but a cache cleaner or a
// plain `electron .` launch can leave it missing and every chat resume then fails
// with "entrypoint ... no such file". Rebuild it here. The script is idempotent
// and a no-op when the runtime is intact. Dev only: a packaged runtime is signed.
async function repairDevAcpRuntime(): Promise<void> {
	if (app.isPackaged || process.env.AO_ACP_RUNTIME_DIR) return;
	const runtimeDir = path.join(app.getAppPath(), "resources", "acp-runtime");
	const adapter = path.join(
		runtimeDir,
		"node_modules",
		"@agentclientprotocol",
		"claude-agent-acp",
		"dist",
		"index.js",
	);
	if (existsSync(adapter)) return;
	const script = path.join(app.getAppPath(), "scripts", "build-acp-runtime.mjs");
	if (!existsSync(script)) return;
	console.warn(`[ao] ACP runtime missing at ${runtimeDir}; rebuilding`);
	await new Promise<void>((resolve) => {
		const child = spawn(process.execPath, [script], {
			cwd: app.getAppPath(),
			env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
			stdio: "inherit",
		});
		child.once("error", (err) => {
			console.error("[ao] ACP runtime rebuild failed to start:", err);
			captureMainError({ category: "acp_runtime", reason: "rebuild", error: err });
			resolve();
		});
		child.once("exit", (code) => {
			if (code !== 0) {
				console.error(`[ao] ACP runtime rebuild exited with ${code}`);
				captureMainError({ category: "acp_runtime", reason: "rebuild", ...(typeof code === "number" ? { detail: `code:${code}` } : {}) });
			}
			resolve();
		});
	});
}

async function startDaemonInner(startEpoch: number, autoRestartIntent: DaemonAutoRestartIntent | undefined, trigger: DaemonStartTrigger, keepAliveOverride?: boolean): Promise<DaemonStatus> {
	// Once quit is past its point of no return, no start of any kind may spawn.
	const startCancelled = () => startEpoch !== daemonStartEpoch || browserQuitRequested || agentQuitCleanupPromise !== null || agentQuitCleanupComplete ||
		(autoRestartIntent !== undefined && autoRestartIntent.generation !== daemonAutoRestartGeneration);
	if (daemonProcess) {
		return daemonStatus;
	}

	await repairDevAcpRuntime();
	if (startCancelled()) {
		return daemonStatus;
	}

	// Single chokepoint: make sure the login-shell env is resolved before the
	// daemon is spawned, so a Finder/Dock launch hands the daemon a real PATH and
	// shell-exported credentials rather than launchd's minimal env. The probe
	// spawns the user's login shell (0.2-2s with a heavy profile) and only feeds
	// the spawn env, so start it now but only wait for it when we actually spawn:
	// attaching to a running daemon (the common relaunch) no longer waits on it.
	const shellEnvReady = ensureShellEnv();
	// Attach paths return without awaiting it; keep a rejection observed there.
	shellEnvReady.catch(() => undefined);

	const launch = resolveDaemonLaunch(
		daemonLaunchEnv(),
		app.isPackaged,
		process.resourcesPath,
		app.getAppPath(),
		os.homedir(),
		process.platform,
	);
	if (!launch) {
		setDaemonStatus({
			state: "stopped",
			message: "AO_DAEMON_COMMAND is not configured; renderer uses loopback REST when available.",
			code: "not_configured",
		});
		return daemonStatus;
	}

	let replacementKeepAlive: boolean | undefined;
	// On Windows a listener that accepts but never answers must not cost three
	// serial 2s timeouts and then be mistaken for an absent daemon. Keep the
	// timeout fact separate from a refused connection or invalid response. Only
	// the port the new daemon would bind can block spawning; a stale run-file
	// port may time out while the configured port is free.
	let timedOutProbe: { port: number; endpoint: "healthz" | "readyz" } | null = null;
	const timedOutEndpoints = new Set<string>();
	const startupProbe: DaemonProber = process.platform === "win32"
		? (port, endpoint) => {
			const key = `${port}/${endpoint}`;
			if (timedOutEndpoints.has(key)) return Promise.resolve(null);
			return readDaemonProbe(port, endpoint, () => {
				if (port === resolvedDaemonPort()) timedOutProbe ??= { port, endpoint };
				timedOutEndpoints.add(key);
			});
		}
		: readDaemonProbe;
	const reportTimedOutProbe = (): boolean => {
		if (!timedOutProbe) return false;
		setDaemonStatus({
			state: "error",
			code: "not_ready",
			message: `A process on port ${timedOutProbe.port} did not answer /${timedOutProbe.endpoint} within ${DAEMON_PROBE_TIMEOUT_MS / 1_000} seconds. Orchestrator cannot safely start another daemon until that port responds or is freed.`,
		});
		return true;
	};
	const existing = await inspectExistingDaemon(launch, startupProbe);
	if (startCancelled()) {
		return daemonStatus;
	}
	if (existing) {
		if (autoRestartIntent) return daemonStatus;
		if (timedOutProbe && existing.status.state === "error") {
			setDaemonStatus(existing.status);
			return daemonStatus;
		}
		const ownership = browserDaemonOwnershipDecision(appRunId, existing);
		if (shouldReplaceDaemonForStartup({ ownership, forceRequested: forceReplaceAdoptedRequested })) {
			lifecycleLog("daemon_replace", {
				trigger,
				via: "run_file",
				pid: existing.status.pid ?? null,
				forced: forceReplaceAdoptedRequested,
				ownership: ownership.action,
				decision: "graceful_shutdown_then_spawn",
			});
			try {
				await gracefullyReplaceDaemonForBrowser(existing.status);
				replacementKeepAlive = keepAliveForReplacement({
					ownership,
					forceRequested: forceReplaceAdoptedRequested,
				});
			} catch (err) {
				setDaemonStatus({
					state: "error",
					message: `Could not take ownership of the browser runtime: ${(err as Error).message}`,
					code: "not_ready",
				});
				return daemonStatus;
			}
		} else {
			setDaemonStatus(existing.status);
			// Re-link the supervisor only when attaching to an app-owned daemon (one we
			// previously spawned). Headless `ao start` daemons (owner unset) stay unlinked
			// so they remain persistent after app quit.
			if (shouldLinkOnAttach(existing.owner)) {
				establishSupervisorLink();
			}
			return daemonStatus;
		}
	}

	// Defensive: inspectExistingDaemon only attaches when the run-file agrees with
	// a live daemon. Any divergence (missing/stale/unparseable run-file, dead PID,
	// health.pid mismatch) makes it return null — yet a daemon may still be serving
	// the port. Spawning then would just make the Go child refuse and exit 1. Probe
	// the expected port directly, independent of the run-file, and attach if a
	// daemon answers. The expected port (AO_PORT or the default) is exactly the
	// port the Go child would bind and collide on — probing a hardcoded 3001 would
	// miss an AO_PORT override.
	const directDaemon = await resolveDaemonFromPort({
		expectedPort: resolvedDaemonPort(),
		probe: startupProbe,
		identityError: (probe) => daemonIdentityError(launch, probe),
	});
	if (startCancelled()) {
		return daemonStatus;
	}
	if (directDaemon) {
		if (autoRestartIntent) return daemonStatus;
		if (timedOutProbe && directDaemon.state === "error") {
			setDaemonStatus(directDaemon);
			return daemonStatus;
		}
		let portAttachOwner: string | undefined;
		let portAttachAppRunId: string | undefined;
		// Re-link iff the daemon is app-owned. Read the run-file for the owner tag;
		// if unavailable (run-file absent or unreadable), treat as headless and skip.
		// ponytail: narrow TOCTOU here (the port was probed live, then the run-file
		// is read separately), so in theory a headless daemon could have replaced an
		// app-owned one in the gap. Acceptable: the window is tiny, the worst case is
		// linking a headless daemon, and establishSupervisorLink disposes any prior
		// link so nothing leaks.
		const rfp = runFilePath();
		if (rfp) {
			try {
				const info = parseRunFile(await readFile(rfp, "utf8"));
				portAttachOwner = info?.owner;
				portAttachAppRunId = info?.appRunId;
			} catch {
				// run-file absent or unreadable: treat as headless, skip link.
			}
		}
		const ownership = browserDaemonOwnershipDecision(appRunId, {
			owner: portAttachOwner,
			appRunId: portAttachAppRunId,
		});
		if (shouldReplaceDaemonForStartup({ ownership, forceRequested: forceReplaceAdoptedRequested })) {
			lifecycleLog("daemon_replace", {
				trigger,
				via: "port_probe",
				pid: directDaemon.pid ?? null,
				forced: forceReplaceAdoptedRequested,
				ownership: ownership.action,
				decision: "graceful_shutdown_then_spawn",
			});
			try {
				await gracefullyReplaceDaemonForBrowser(directDaemon);
				// The confirmed port holder has been retired. A timeout on a stale
				// run-file port must not abort this already-authorized replacement.
				timedOutProbe = null;
				timedOutEndpoints.clear();
				replacementKeepAlive = keepAliveForReplacement({
					ownership,
					forceRequested: forceReplaceAdoptedRequested,
				});
			} catch (err) {
				setDaemonStatus({
					state: "error",
					message: `Could not take ownership of the browser runtime: ${(err as Error).message}`,
					code: "not_ready",
				});
				return daemonStatus;
			}
		} else {
			setDaemonStatus(directDaemon);
			if (shouldLinkOnAttach(portAttachOwner)) establishSupervisorLink();
			return daemonStatus;
		}
	}
	if (reportTimedOutProbe()) return daemonStatus;

	// Every path from here spawns a daemon, which needs the login-shell env.
	await shellEnvReady;
	if (startCancelled()) {
		return daemonStatus;
	}
	await retryFailedEarlyShellEnvProbe();
	if (startCancelled()) {
		return daemonStatus;
	}

	// Wedged-orphan kill+replace: both attach paths returned null, but a process
	// may still be holding the port: a hung daemon that bound it and then stopped
	// answering /healthz (e.g. one that deadlocked), or one that started answering
	// since the checks above. A run-file PID that is merely alive is not enough to
	// signal: after a crash or reboot the OS hands that PID to an unrelated
	// process, so portHolderPidToReplace names only a daemon it can identify. Two
	// cases are intentionally NOT handled: an identity-mismatched but healthy AO
	// daemon is already surfaced as an error status upstream by
	// resolveDaemonFromPort (not killed here), and a foreign non-AO process holding
	// the port is not replaced (out of scope). When no holder is identified, skip
	// straight to spawn (the new daemon overwrites a stale run-file itself); a live
	// process that is left alone is logged below.
	const configuredPort = resolvedDaemonPort();
	const orphanProbe = await startupProbe(configuredPort, "healthz");
	if (startCancelled()) return daemonStatus;
	if (!orphanProbe && reportTimedOutProbe()) return daemonStatus;
	const runFilePath_ = runFilePath();
	let runFile: ReturnType<typeof parseRunFile> = null;
	if (runFilePath_) {
		try {
			runFile = parseRunFile(await readFile(runFilePath_, "utf8"));
		} catch {
			// run-file absent or unreadable; proceed without a PID.
		}
	}
	if (startCancelled() || (autoRestartIntent && orphanProbe)) return daemonStatus;
	const holder = autoRestartIntent
		? { pid: null, reason: "automatic recovery never signals a port holder" }
		: process.platform === "win32" && !orphanProbe && runFile && runFile.port !== configuredPort
			? { pid: null, reason: `running.json names port ${runFile.port}, not configured port ${configuredPort}` }
			: await portHolderPidToReplace({
				probe: orphanProbe,
				runFile,
				processStartMs: readProcessStartMs,
			});
	// Declining to signal is otherwise silent, so say why a live process named by
	// running.json is left alone (a hung daemon that is not replaced shows up here).
	if (holder.pid === null && runFile && processAlive(runFile.pid)) {
		console.warn(`AO: not stopping process ${runFile.pid} named by running.json: ${holder.reason}`);
		lifecycleLog("daemon_port_holder_left_alone", { trigger, pid: runFile.pid, healthz: orphanProbe ? "answering" : "silent", reason: holder.reason });
	}
	const holderPid = holder.pid;
	if (holderPid !== null) {
		lifecycleLog("daemon_kill_unresponsive", {
			trigger,
			pid: holderPid,
			healthz: orphanProbe ? "answering" : "silent",
			reason: "identified_ao_daemon_holding_port",
			decision: "sigterm_process_group_then_spawn",
		});
		try {
			process.kill(-holderPid, "SIGTERM");
		} catch {
			try {
				process.kill(holderPid, "SIGTERM");
			} catch {
				// process already gone; proceed
			}
		}
		// Poll until the port is free (probe returns null) or 8 s elapses.
		const TAKEOVER_TIMEOUT_MS = 8_000;
		const TAKEOVER_POLL_MS = 200;
		const deadline = Date.now() + TAKEOVER_TIMEOUT_MS;
		while (Date.now() < deadline) {
			const still = await readDaemonProbe(resolvedDaemonPort(), "healthz");
			if (!still) break;
			await new Promise<void>((r) => setTimeout(r, TAKEOVER_POLL_MS));
		}
		// Remove the stale run-file so the new daemon can write a fresh one.
		if (runFilePath_) {
			await rm(runFilePath_, { force: true });
		}
	}

	// An installer still copying files, or an antivirus scan holding the fresh
	// executable, can hide the bundled binary for a few seconds after launch.
	if (launch.source === "bundled" && !(await waitForFile(launch.command, { timeoutMs: BUNDLED_DAEMON_WAIT_MS }))) {
		// The wait is long enough for a stop or a newer start to land; never
		// overwrite their status.
		if (startCancelled()) return daemonStatus;
		setDaemonStatus({
			state: "error",
			message: bundledDaemonMissingMessage(launch.command, process.platform),
			code: "binary_missing",
		});
		return daemonStatus;
	}
	if (startCancelled()) return daemonStatus;

	daemonOutput = "";
	setDaemonStatus({ state: "starting" });
	if (launch.source === "bundled") {
		try {
			await mkdir(launch.cwd, { recursive: true, mode: 0o750 });
		} catch (err) {
			if (autoRestartIntent && startCancelled()) return daemonStatus;
			// A failure here (home unwritable, launch.cwd exists as a file) would
			// otherwise reject out of startDaemonInner; boot calls this via
			// `void startDaemon()`, so it would surface as an unhandled rejection
			// and leave the UI stuck on "starting". Report it as a failure instead.
			setDaemonStatus({
				state: "error",
				message: `Could not create the Orchestrator data directory at ${launch.cwd}: ${(err as Error).message}`,
				code: "datadir_unwritable",
			});
			return daemonStatus;
		}
	}
	// Plan before the restart-marker check and before any descriptor is opened
	// below: planning awaits, so the marker read and cancellation checks that
	// follow must be the last awaits before spawn, and a stop or newer start
	// during the wait must not leave anything to clean up.
	const isolation = await planDaemonSpawnIsolation(launch);
	if (startCancelled()) return daemonStatus;
	const spawnLaunch = isolation.kind === "scope" ? isolation.launch : launch;
	if (autoRestartIntent) {
		const runFile = await readRunFileState();
		if (!daemonAutoRestartMarkerMatches(autoRestartIntent, runFile)) return daemonStatus;
	}
	if (startCancelled()) return daemonStatus;

	// Capture the spawned handle locally so the async lifecycle listeners act only
	// on THIS process. Without this, a stale exit from an already-stopped daemon
	// could null out a newer daemonProcess started in the meantime, orphaning it.
	//
	// `detached` makes the child its own process-group leader. Because shell:true
	// runs the command through /bin/sh, a plain kill() would only signal the shell
	// wrapper and orphan the real daemon (which keeps holding the port). Killing
	// the whole group via killDaemon() reaches the daemon and any PTY children.
	//
	// AO_KEEP_DAEMON: the daemon must survive this app, so it cannot inherit
	// Electron-owned stdout/stderr pipes — when Electron exits, the pipe read
	// ends close and the daemon's next stderr log write (SIGPIPE/EPIPE) kills it,
	// defeating the keep-alive. Redirect stdio to ~/.ao/daemon.log and unref the
	// child so the parent does not wait on it. Port discovery then relies on the
	// running.json handshake (the log pipe scan is skipped).
	const keep = autoRestartIntent?.keepAlive ?? keepAliveOverride ?? replacementKeepAlive ?? keepDaemonAlive(process.env);
	// We are about to own the daemon and hand it this launch's runtime token, so
	// any forced replacement has been honored and must not leak into a later
	// startup in this process.
	forceReplaceAdoptedRequested = false;
	let keepDaemonLogFd: number | undefined;
	let stdio: "pipe" | "ignore" | ["pipe", number | "ignore", number | "ignore"] = "pipe";
	if (keep) {
		const logPath = path.join(os.homedir(), ".ao", "daemon.log");
		try {
			keepDaemonLogFd = openSync(logPath, "a");
			stdio = ["pipe", keepDaemonLogFd, keepDaemonLogFd];
		} catch {
			// Log redirect failed (e.g. ~/.ao not creatable, permission denied):
			// fall back to "ignore" so the daemon still runs, but warn — otherwise
			// a long-lived keep-alive daemon would run with zero log output.
			console.warn(`AO: keep-daemon log redirect failed; daemon will run with stdio disabled: ${logPath}`);
			keepDaemonLogFd = undefined;
			stdio = ["pipe", "ignore", "ignore"];
		}
	}
	lifecycleLog("daemon_spawn", {
		trigger,
		keepAlive: keep,
		source: launch.source,
		isolation: isolation.kind,
		...(isolation.kind === "scope" ? { scopeUnit: isolation.unit, slice: isolation.slice } : { isolationReason: isolation.reason }),
		...(autoRestartIntent ? { crashedPid: autoRestartIntent.crashedPid } : {}),
	});
	let child: ChildProcess;
	launchTiming.mark("daemonSpawned");
	try {
		child = spawn(spawnLaunch.command, spawnLaunch.args, {
			cwd: launch.cwd,
			env: daemonEnv(keep),
			shell: launch.shell,
			detached: true,
			// Hide the daemon's console on a Windows GUI launch (no flashing terminal).
			windowsHide: true,
			stdio,
		});
	} catch (err) {
		// spawn can throw synchronously for invalid args; don't leak the log fd.
		if (keepDaemonLogFd !== undefined) {
			try {
				closeSync(keepDaemonLogFd);
			} catch {
				// best-effort — the throw below is the real error
			}
		}
		lifecycleLog("daemon_spawn_failed", { trigger, stage: "spawn" }, err);
		throw err;
	}
	const oomScoreAdj = isolation.kind === "oom_score_adj" && child.pid !== undefined
		? applyDaemonOomScoreAdj(child.pid, isolation.adjustment)
		: undefined;
	lifecycleLog("daemon_spawned", { trigger, daemonPid: child.pid ?? null, keepAlive: keep, oomScoreAdj });
	// The child inherited its own copy of the log fd via stdio at spawn time;
	// close the parent's copy now so each keep-alive start/stop cycle does not
	// accumulate open descriptors until the process limit.
	if (keepDaemonLogFd !== undefined) {
		try {
			closeSync(keepDaemonLogFd);
		} catch {
			// best-effort — the child still holds its inherited copy
		}
		keepDaemonLogFd = undefined;
	}
	// daemonEnv deliberately contains only a marker. Deliver the actual token
	// over the inherited pipe, then close it; Go does not pass this descriptor to
	// worker processes when it spawns them.
	if (child.stdin) {
		child.stdin.on("error", () => undefined);
		child.stdin.end(`${browserRuntimeToken}\n`);
	} else {
		console.warn("AO: browser runtime token handoff pipe was unavailable");
	}
	if (keep) child.unref();
	daemonProcess = child;
	daemonProcessKeepAlive = keep;
	daemonAutoRestartStandDown = false;

	// Discover the port the daemon ACTUALLY bound rather than trusting AO_PORT:
	// the daemon may fall back to a different port than the one requested. Two
	// confirmed sources race — the "daemon listening" slog line (stderr, but both
	// streams are scanned) and the running.json handshake — first one wins.
	const spawnedAtMs = Date.now();
	let portConfirmed = false;
	// Set as soon as the child exits: its pipes can still deliver a listen line
	// while the exit waits for them to drain, and a dead child is never ready.
	let childExited = false;
	let runFileTimer: ReturnType<typeof setInterval> | undefined;
	let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
	let dataDirHeldTimer: ReturnType<typeof setTimeout> | undefined;

	const stopDiscovery = () => {
		clearTimeout(dataDirHeldTimer);
		if (runFileTimer) clearInterval(runFileTimer);
		runFileTimer = undefined;
		if (fallbackTimer) clearTimeout(fallbackTimer);
		fallbackTimer = undefined;
	};

	const reportBoundPort = (port: number) => {
		if (portConfirmed || childExited || daemonProcess !== child || daemonStoppingProcess === child) return;
		portConfirmed = true;
		stopDiscovery();
		lifecycleLog("daemon_ready", { daemonPid: child.pid ?? null, port, startupMs: Date.now() - spawnedAtMs });
		setDaemonStatus({ state: "ready", port, pid: child.pid });
		// The renderer opens event streams on a *.localhost name only while the
		// daemon also serves [::1] at this port; its probe says whether it does.
		void readDaemonProbe(port, "healthz").then((probe) => {
			if (probe?.ipv6Loopback !== true || probe.pid !== child.pid) return;
			if (daemonStatus.state !== "ready" || daemonStatus.port !== port || daemonStatus.pid !== child.pid) return;
			// The same attachment, so only the renderer's copy changes.
			daemonStatus = { ...daemonStatus, ipv6Loopback: true };
			getShellWebContents()?.send("daemon:status", daemonStatus);
		});

		// Establish the OS-native liveness link on the spawn path (we own this
		// daemon). Holding the connection keeps the daemon alive; when Electron
		// exits for any reason, the OS closes the fd and the daemon detects EOF,
		// then self-stops after its ~5s grace period. The attach paths link only
		// when the daemon is app-owned (see establishSupervisorLink +
		// shouldLinkOnAttach); headless `ao start` daemons stay unlinked so they
		// remain persistent across app quit.
		//
		// AO_KEEP_DAEMON opts out of the link entirely: the daemon is spawned but
		// survives the window closing, stopping only on an explicit `ao stop`.
		// Reuse the `keep` captured at spawn rather than re-reading process.env
		// here: the flag is a property of this spawn, not a value that should be
		// able to flip between spawn and port-confirmation.
		if (!keep) {
			establishSupervisorLink();
		}
	};

	// One scanner per stream: each keeps its own partial-line buffer.
	// Skipped under AO_KEEP_DAEMON: stdio is redirected to a log file (no pipes
	// to scan), so port discovery falls back to the running.json handshake below.
	if (!keep) {
		const scanStdout = createListenPortScanner(reportBoundPort);
		const scanStderr = createListenPortScanner(reportBoundPort);

		child.stdout?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			appendDaemonOutput(text);
			console.log(text.trimEnd());
			scanStdout(text);
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			appendDaemonOutput(text);
			console.error(text.trimEnd());
			scanStderr(text);
		});
	}

	const handshakePath = runFilePath();
	if (handshakePath) {
		runFileTimer = setInterval(() => {
			readFile(handshakePath, "utf8")
				.then((contents) => {
					const info = parseRunFile(contents);
					// Ignore a stale handshake left by a previous daemon: only trust a
					// file written at/after this spawn.
					if (info && info.startedAtMs >= spawnedAtMs - RUN_FILE_FRESHNESS_SKEW_MS) {
						reportBoundPort(info.port);
					}
				})
				.catch(() => undefined); // absent until the daemon binds; keep polling
		}, RUN_FILE_POLL_MS);
	}

	const reportSlowStartup = () => setDaemonStatus(slowDaemonStartupStatus({
		output: daemonOutput,
		executablePath: launch.command,
		workingDirectory: launch.cwd,
		handshakePath,
	}));

	dataDirHeldTimer = setTimeout(() => {
		if (portConfirmed || daemonProcess !== child || daemonStoppingProcess === child) return;
		if (!dataDirHeld(daemonOutput)) return;
		lifecycleLog("daemon_data_dir_held", { daemonPid: child.pid ?? null, waitedMs: Date.now() - spawnedAtMs });
		reportSlowStartup();
	}, DATA_DIR_HELD_NOTICE_MS);

	// Neither source confirmed startup yet. The child is still alive and both
	// discovery mechanisms remain active, so surface this as slow progress rather
	// than a failure. A later listen line or running.json handshake still moves
	// the same launch to ready.
	fallbackTimer = setTimeout(() => {
		if (portConfirmed || daemonProcess !== child || daemonStoppingProcess === child) return;
		// Keep running.json polling alive after surfacing slow startup. In
		// keep-daemon mode there are no stdout/stderr scanners, so the run file is
		// the only way a slow-but-successful boot can still recover to ready.
		fallbackTimer = undefined;
		lifecycleLog("daemon_port_unconfirmed", { daemonPid: child.pid ?? null, waitedMs: Date.now() - spawnedAtMs });
		reportSlowStartup();
	}, PORT_DISCOVERY_TIMEOUT_MS);

	child.once("error", (error) => {
		stopDiscovery();
		lifecycleLog("daemon_spawn_failed", { trigger, stage: "child_error", daemonPid: child.pid ?? null, current: daemonProcess === child }, error);
		if (daemonProcess !== child) return;
		daemonProcess = null;
		if (daemonStoppingProcess === child) daemonStoppingProcess = null;
		setDaemonStatus({
			state: "error",
			message: error.message,
			details: daemonOutput.trim() || undefined,
			code: "spawn_failed",
		});
	});

	child.once("exit", (code, signal) => {
		stopDiscovery();
		childExited = true;
		lifecycleLog("daemon_exit", {
			daemonPid: child.pid ?? null,
			code,
			signal,
			uptimeMs: Date.now() - spawnedAtMs,
			portConfirmed,
			current: daemonProcess === child,
			requestedStop: daemonStoppingProcess === child,
			restartAfterStop: daemonRestartAfterExitProcess === child,
			quitting: browserQuitRequested,
		});
		if (daemonProcess !== child) return;
		// The daemon's last stderr line names its fatal error, and Node can
		// report the exit before the pipes deliver it.
		const drained = childStdioDrained(child, DAEMON_EXIT_DRAIN_MS);
		if (drained) void drained.then(() => handleDaemonExit(code, signal));
		else handleDaemonExit(code, signal);
	});

	function handleDaemonExit(code: number | null, signal: NodeJS.Signals | null): void {
		if (daemonProcess !== child) return;
		daemonProcess = null;
		// An explicit stopDaemon() already set a clean `{ state: "stopped" }`.
		// daemon-telemetry reports any status carrying a `code` as
		// ao.renderer.daemon_failure, so don't stamp `code: "exited"` on a stop
		// the user or app asked for — that would count intentional stops as
		// failures. Preserve the clean stopped status instead.
		if (daemonStoppingProcess === child) {
			daemonStoppingProcess = null;
			if (daemonRestartAfterExitProcess === child) {
				daemonRestartAfterExitProcess = null;
				lifecycleLog("daemon_restart_decision", { daemonPid: child.pid ?? null, code, signal, decision: "restart", cause: "manual_restart_after_stop" });
				void startDaemonForRestart(undefined, "manual_restart");
				return;
			}
			setDaemonStatus({ state: "stopped" });
			return;
		}
		// A scoped launch that exits with a code before it is ready may be
		// systemd-run failing (user manager gone, slice or property refused):
		// stop using the scope for this run and retry once without it.
		if (isolation.kind === "scope" && !portConfirmed && signal === null && !browserQuitRequested && !daemonScopeLaunchFailed) {
			daemonScopeLaunchFailed = true;
			lifecycleLog("daemon_restart_decision", {
				daemonPid: child.pid ?? null,
				code,
				signal,
				decision: "restart",
				cause: "scope_launch_failed",
				fallback: "oom_score_adj",
			});
			// Keep the originating automatic-restart intent (its marker check and
			// safeguards) and this launch's keep-alive choice.
			void startDaemonForRestart(autoRestartIntent, "scope_fallback", keep);
			return;
		}
		supervisorLink?.dispose();
		supervisorLink = null;
		daemonAutoRestartStandDown = true;
		setDaemonStatus({
			state: "stopped",
			message: signal ? `Daemon exited with ${signal}` : `Daemon exited with code ${code ?? "unknown"}`,
			details: daemonOutput.trim() || undefined,
			code: "exited",
			exitCode: code,
			signal,
			exitReason: daemonExitReason(daemonOutput, code),
		});
		const exitedPid = child.pid ?? null;
		const generation = daemonAutoRestartGeneration;
		void readRunFileState().then((runFile) => {
			const observed = { daemonPid: exitedPid, code, signal, runFilePresent: runFile.present, runFilePid: runFile.pid };
			if (generation !== daemonAutoRestartGeneration || browserQuitRequested || daemonProcess) {
				lifecycleLog("daemon_restart_decision", {
					...observed,
					decision: "no_restart",
					cause: browserQuitRequested ? "app_quitting" : daemonProcess ? "newer_daemon_running" : "superseded_by_user_action",
				});
				return;
			}
			if (
				daemonExitWasUngraceful({
					runFilePresent: runFile.present,
					runFilePid: runFile.pid,
					childPid: exitedPid,
					code,
					signal,
				})
			) {
				scheduleDaemonAutoRestart(exitedPid, runFile.present, keep, observed);
			} else {
				lifecycleLog("daemon_restart_decision", {
					...observed,
					decision: "no_restart",
					cause: runFile.present
						? "run_file_names_other_daemon"
						: code !== null && code !== 0
							? "nonzero_exit_without_run_file"
							: "graceful_exit",
				});
			}
		});
	}

	return daemonStatus;
}

// Opt-in Linux isolation (AO_DAEMON_SCOPE=systemd): see linux-daemon-scope.ts.
// The systemd-run probe runs at most once per app run.
let daemonScopeProbe: Promise<boolean> | null = null;
// Set when a scoped daemon exits before it is ready; later starts in this run
// use the oom_score_adj fallback even though the cached probe succeeded.
let daemonScopeLaunchFailed = false;
function planDaemonSpawnIsolation(launch: DaemonLaunchSpec): Promise<DaemonScopePlan> {
	return planDaemonScope(launch, {
		platform: process.platform,
		env: process.env,
		scopeLaunchFailed: daemonScopeLaunchFailed,
		exists: existsSync,
		findExecutable: (name) => {
			for (const dir of (cachedShellEnv?.PATH ?? process.env.PATH ?? "").split(path.delimiter)) {
				if (dir && existsSync(path.join(dir, name))) return path.join(dir, name);
			}
			return null;
		},
		runProbe: (command, args) => {
			daemonScopeProbe ??= execFileAsync(command, args, { timeout: 5_000 }).then(() => true, () => false);
			return daemonScopeProbe;
		},
	}, { pid: process.pid, nowMs: Date.now() });
}

function applyDaemonOomScoreAdj(pid: number, adjustment: number): number | null {
	return raiseOomScoreAdj(pid, adjustment, {
		read: (file) => readFileSync(file, "utf8"),
		write: (file, value) => writeFileSync(file, value),
	});
}

// Signal the daemon's whole process group so the kill reaches the real daemon
// behind the /bin/sh wrapper (and any PTY children it forked), not just the
// shell. Falls back to a direct kill if the group signal can't be delivered
// (e.g. the process already exited).
function killDaemon(child: ChildProcess): void {
	if (child.pid === undefined) return;
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		child.kill("SIGTERM");
	}
}

async function readRunFileState(): Promise<{ present: boolean; pid: number | null }> {
	const rfp = runFilePath();
	if (rfp === null) return { present: true, pid: null };
	try {
		return { present: true, pid: parseRunFile(await readFile(rfp, "utf8"))?.pid ?? null };
	} catch (error) {
		return { present: (error as NodeJS.ErrnoException).code !== "ENOENT", pid: null };
	}
}

function daemonAutoRestartMarkerMatches(intent: DaemonAutoRestartIntent, runFile: { present: boolean; pid: number | null }): boolean {
	return intent.runFilePresent ? runFile.present && runFile.pid === intent.crashedPid : !runFile.present;
}

// Cancel a pending auto-restart and forget the recent-exit window. Called when
// the user (or the app) deliberately changes daemon state, so a stale respawn
// cannot race an explicit stop/restart or fire during shutdown.
function cancelDaemonAutoRestart(): void {
	daemonAutoRestartGeneration += 1;
	if (daemonAutoRestartTimer !== null) {
		clearTimeout(daemonAutoRestartTimer);
		daemonAutoRestartTimer = null;
	}
	daemonAutoRestartExits = [];
}

function scheduleDaemonAutoRestart(
	crashedPid: number | null,
	runFilePresent: boolean,
	keepAlive: boolean,
	observed: Record<string, string | number | boolean | null> = {},
): void {
	if (browserQuitRequested || crashedPid === null) {
		lifecycleLog("daemon_restart_decision", { ...observed, decision: "no_restart", cause: browserQuitRequested ? "app_quitting" : "pid_unknown" });
		return;
	}
	if (daemonAutoRestartTimer !== null) clearTimeout(daemonAutoRestartTimer);
	const { plan, recentExits } = planDaemonAutoRestart(daemonAutoRestartExits, Date.now());
	daemonAutoRestartExits = recentExits;
	daemonAutoRestartTimer = null;
	// Written before the timer is armed, so the reason exists even if the app
	// dies during the backoff or the respawn itself.
	lifecycleLog("daemon_restart_decision", {
		...observed,
		cause: "ungraceful_exit",
		decision: plan.action,
		recentExits: recentExits.length,
		...(plan.action === "restart" ? { attempt: plan.attempt, delayMs: plan.delayMs } : {}),
	});
	if (plan.action === "give_up") return;
	const intent = { generation: daemonAutoRestartGeneration, crashedPid, runFilePresent, keepAlive };
	const cancelCause = () => daemonProcess ? "newer_daemon_running" : browserQuitRequested ? "app_quitting" : "superseded_by_user_action";
	daemonAutoRestartTimer = setTimeout(() => {
		daemonAutoRestartTimer = null;
		if (intent.generation !== daemonAutoRestartGeneration || daemonProcess || browserQuitRequested) {
			lifecycleLog("daemon_restart_cancelled", { crashedPid, cause: cancelCause() });
			return;
		}
		void readRunFileState().then((runFile) => {
			if (!daemonAutoRestartMarkerMatches(intent, runFile)) {
				lifecycleLog("daemon_restart_cancelled", { crashedPid, cause: "run_file_changed", runFilePresent: runFile.present, runFilePid: runFile.pid });
				return;
			}
			if (intent.generation !== daemonAutoRestartGeneration || daemonProcess || browserQuitRequested) {
				lifecycleLog("daemon_restart_cancelled", { crashedPid, cause: cancelCause() });
				return;
			}
			void startDaemonForRestart(intent);
		});
	}, plan.delayMs);
}

function shouldPreserveAgentsOnQuit(): boolean {
	return preserveAgentsOnQuit || isUpdateRestartRequested();
}

function desktopDaemonForQuit() {
	return {
		ownerKey: browserRuntimeToken,
		keepAlive: keepDaemonAlive(process.env),
		appRunId,
		status: daemonStatus,
		readRunInfo: async () => {
			const handshakePath = runFilePath();
			if (!handshakePath) throw new Error("Daemon ownership record is unavailable");
			return parseRunFile(await readFile(handshakePath, "utf8"));
		},
	};
}

async function shutdownDaemonForDesktopQuit(checkedGeneration: number, approved?: QuitCheck): Promise<void> {
	const accepted = await requestDesktopShutdown({
		...desktopDaemonForQuit(),
		preserveAgents: () => shouldPreserveAgentsOnQuit() || (!systemSessionEnding && (!approved?.workIds || checkedGeneration !== daemonAttachmentGeneration)),
		requestShutdown: (port, body) => fetch(`http://127.0.0.1:${port}/shutdown`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...body, approvedWork: body.stopAgents && !systemSessionEnding ? approved?.workIds : undefined }),
			signal: AbortSignal.timeout(3000),
		}),
	});
	lifecycleLog("daemon_quit_shutdown", { accepted, daemonPid: daemonProcess?.pid ?? daemonStatus.pid ?? null, updateRestart: isUpdateRestartRequested() });
	if (!accepted) return;
	desktopAgentShutdownAccepted = true;
	if (daemonProcess) daemonStoppingProcess = daemonProcess;
}

function stopDaemon(): DaemonStatus {
	daemonStartEpoch += 1;
	daemonStartPromise = null;
	daemonStartAutoRestartIntent = undefined;
	// An explicit stop (or a newer restart request) cancels any deferred restart
	// left waiting for a previously slow child to exit.
	daemonRestartAfterExitProcess = null;
	cancelDaemonAutoRestart();
	if (!daemonProcess) {
		setDaemonStatus({ state: "stopped" });
		return daemonStatus;
	}

	daemonStoppingProcess = daemonProcess;
	lifecycleLog("daemon_stop_requested", { daemonPid: daemonProcess.pid ?? null });
	// Drop the liveness link: an explicit stop is not a frontend death, so stop
	// holding the socket open (and stop the reconnect loop retrying a dead daemon).
	// A later daemon:start re-establishes the link via reportBoundPort.
	supervisorLink?.dispose();
	supervisorLink = null;
	disposeBrowserRuntimeLink();
	killDaemon(daemonProcess);
	setDaemonStatus({ state: "stopped" });
	return daemonStatus;
}

function reportDaemonRestartFailure(error: unknown): DaemonStatus {
	setDaemonStatus({
		state: "error",
		message: `Could not restart the Orchestrator daemon: ${error instanceof Error ? error.message : String(error)}`,
		details: daemonOutput.trim() || undefined,
		code: "spawn_failed",
	});
	return daemonStatus;
}

async function startDaemonForRestart(autoRestartIntent?: DaemonAutoRestartIntent, trigger?: DaemonStartTrigger, keepAlive?: boolean): Promise<DaemonStatus> {
	try {
		return await startDaemon({ autoRestartIntent, trigger: trigger ?? (autoRestartIntent ? "auto_restart" : "manual_restart"), keepAlive });
	} catch (error) {
		if (autoRestartIntent && (autoRestartIntent.generation !== daemonAutoRestartGeneration || browserQuitRequested)) return daemonStatus;
		return reportDaemonRestartFailure(error);
	}
}

async function restartDaemon(): Promise<DaemonStatus> {
	daemonAutoRestartStandDown = false;
	// A manual restart supersedes any pending automatic respawn.
	cancelDaemonAutoRestart();
	const child = daemonProcess;
	lifecycleLog("daemon_restart_decision", { daemonPid: child?.pid ?? null, decision: "restart", cause: "user_requested" });
	if (!child) return startDaemonForRestart();
	await captureSideChatState().catch((error) => console.warn("AO: pre-restart side snapshot failed", error));

	const exited = new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (didExit: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("exit", onExit);
			resolve(didExit);
		};
		const onExit = () => finish(true);
		const timer = setTimeout(() => finish(false), DAEMON_RESTART_STOP_TIMEOUT_MS);
		child.once("exit", onExit);
	});

	stopDaemon();
	// Register the deferred intent immediately after signaling the child. The
	// exit can race the five-second UI timeout, so waiting until after the
	// timeout to set this would occasionally miss the only exit event.
	daemonRestartAfterExitProcess = child;
	if (!(await exited)) {
		// The process may still honor SIGTERM after the UI timeout. Keep the
		// restart intent attached to that exact child so its eventual exit starts
		// a replacement instead of collapsing back to a code-less stopped state.
		setDaemonStatus({
			state: "error",
			message: "Orchestrator daemon is still stopping. It will restart automatically when shutdown completes.",
			details: daemonOutput.trim() || undefined,
			code: "not_ready",
		});
		return daemonStatus;
	}
	return startDaemonForRestart();
}

const linkCliOnFirstLaunch = registerCliLinkIpc({
	isPackaged: () => app.isPackaged,
	resourcesPath: process.resourcesPath,
	appImage: process.env.APPIMAGE,
	dataDir: desktopDataDir,
	appVersion: app.getVersion(),
	shellEnv: () => ({ ...process.env, ...(cachedShellEnv ?? {}) }),
	firstLaunch: {
		pending: async () => {
			const runFile = runFilePath();
			return runFile ? cliLinkFirstLaunchPending(path.dirname(runFile)) : false;
		},
		spend: async () => {
			const runFile = runFilePath();
			if (runFile) await spendCliLinkFirstLaunch(path.dirname(runFile));
		},
	},
});

const CLI_SHADOW_SHELL_TIMEOUT_MS = 60_000;

registerSystemLoadIpc({ ipcMain, powerMonitor });

registerCliShadowIpc({
	enabled: () => cliShadowEnabled(process.env, app.isPackaged),
	shellPath: createCliShadowShellPath({
		settleStartupProbes: async () => {
			await ensureShellEnv();
			await retryFailedEarlyShellEnvProbe();
		},
		startupPath: () => cachedShellEnv?.PATH,
		probe: async () => {
			if (process.platform === "win32") return undefined;
			const resolved = await resolveShellEnv(process.env, loginShellRunner(CLI_SHADOW_SHELL_TIMEOUT_MS), configuredLoginShell);
			return resolved?.PATH;
		},
	}),
	bundledPath: () => {
		const launch = resolveDaemonLaunch(
			process.env,
			app.isPackaged,
			process.resourcesPath,
			app.getAppPath(),
			os.homedir(),
			process.platform,
		);
		return launch && launch.source !== "configured" ? launch.command : undefined;
	},
	isPackaged: () => app.isPackaged,
	appImage: process.env.APPIMAGE,
	reveal: (filePath) => shell.showItemInFolder(filePath),
});

ipcMain.handle("daemon:getStatus", () => refreshDaemonStatus());
ipcMain.handle("daemon:start", () => {
	daemonAutoRestartStandDown = false;
	cancelDaemonAutoRestart();
	return startDaemon({ trigger: "manual_start" });
});
ipcMain.handle("daemon:stop", () => stopDaemon());
ipcMain.handle("daemon:restart", async () => {
	try {
		return await restartDaemon();
	} catch (error) {
		return reportDaemonRestartFailure(error);
	}
});
async function captureSideChatState(): Promise<void> {
	const generation = daemonAttachmentGeneration;
	// A verified OPEN side can accept a draft/receipt while an unrelated
	// restore is rejected. Its capture must share the coverage-aware queue
	// with close operations rather than wait for full-launch readiness.
	const { attachment } = await sideLaunchRecovery.captureForClose();
	if (generation !== daemonAttachmentGeneration || !sideLaunchRecovery.matches(attachment)) throw new Error("Side chat daemon attachment changed. Retry after reconnecting.");
}

ipcMain.handle("sideChats:capture", async (event) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted side chat capture request.");
	return captureSideChatState();
});
ipcMain.handle("sideChats:requestClose", (event, input: SideCloseRequest) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted side chat close request.");
	return sideCloseController.requestClose(input);
});
ipcMain.handle("sideChats:closeState", (event, sessionId: string) => {
	if (event.sender !== getShellWebContents() || typeof sessionId !== "string" || !sessionId || sessionId.length > 255) throw new Error("Invalid side close query.");
	return sideCloseController.summary(sessionId);
});

ipcMain.handle("editorHandoff:pathAction", (event, input) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.pathAction(input && typeof input === "object" ? input : {});
});

ipcMain.handle("editorHandoff:getState", (event, sessionId: string, options) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.getState(typeof sessionId === "string" ? sessionId : "", { refreshTerminals: options?.refreshTerminals === true });
});
ipcMain.handle("editorHandoff:getEditors", (event) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.getEditors();
});
ipcMain.handle("editorHandoff:setPreferredEditor", (event, editorId: unknown) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.setPreferredEditor(editorId);
});
ipcMain.handle("editorHandoff:open", (event, input) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.open(input && typeof input === "object" ? input : { sessionId: "" });
});
ipcMain.handle("editorHandoff:openArtifacts", (event, input) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.openArtifacts(input && typeof input === "object" ? input : { sessionId: "", targetId: "file-manager" });
});
ipcMain.handle("editorHandoff:openArtifactInBrowser", (event, input) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.openArtifactInBrowser(input && typeof input === "object" ? input : { sessionId: "", path: "" });
});
ipcMain.handle("editorHandoff:copyWorkspacePath", (event, sessionId: string) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted editor handoff request.");
	return editorHandoff.copyWorkspacePath(typeof sessionId === "string" ? sessionId : "");
});
ipcMain.handle("localFile:inspect", (event, input) => {
	if (event.sender !== getShellWebContents()) throw new AoError("LOCAL_FILE_UNTRUSTED_IPC", "Untrusted local file request.");
	return localFileService.inspect(input && typeof input === "object" ? input : { sessionId: "", path: "" }).catch((error: unknown) => {
		if (error instanceof AoError && error.code === "LOCAL_FILE_NOT_FOUND") throw new ExpectedIpcError(error.message, { cause: error });
		throw error;
	});
});
ipcMain.handle("localFile:openInDefaultApp", (event, input) => {
	if (event.sender !== getShellWebContents()) throw new AoError("LOCAL_FILE_UNTRUSTED_IPC", "Untrusted local file request.");
	return localFileService.openInDefaultApp(input && typeof input === "object" ? input : { sessionId: "", path: "" });
});
ipcMain.handle("app:getVersion", () => app.getVersion());
const wrappedStats = createWrappedStatsCache({
	file: path.join(desktopDataDir, "wrapped-stats.json"),
	// A dev build's own database is usually empty, so it reads the installed app's.
	db: app.isPackaged ? path.join(desktopDataDir, "ao.db") : wrappedDatabasePath(),
	year: 2026,
	worker: path.join(__dirname, "wrapped-worker.js"),
});
ipcMain.handle("wrapped:stats", (event) => {
	if (event.sender !== getShellWebContents()) throw new AoError("WRAPPED_UNTRUSTED_IPC", "Untrusted wrapped stats request.");
	return wrappedStats.stats();
});
ipcMain.on("wrapped:prefetch", (event) => {
	if (event.sender === getShellWebContents() && launchTimingLogged) wrappedStats.warm();
});
async function triageEnv(): Promise<NodeJS.ProcessEnv> {
	await ensureShellEnv();
	const env = process.platform === "win32"
		? { ...process.env, ...(cachedShellEnv ?? {}) }
		: buildDaemonEnv(process.env, cachedShellEnv, {}, configuredLoginShell);
	return {
		...env,
		AO_DEV_DAEMON_BINARY: daemonLaunchEnv().AO_DEV_DAEMON_BINARY,
		AO_DATA_DIR: path.resolve(desktopDataDir),
		AO_RUN_FILE: path.resolve(runFilePath() ?? path.join(desktopDataDir, "running.json")),
	};
}
ipcMain.handle("triage.launch", async () => launchTriageInTerminal(await triageEnv()));

const dictation = registerDictationIpc(
	path.join(
		app.isPackaged ? process.resourcesPath : app.getAppPath(),
		"dictation-helper", "Orchestrator.app", "Contents", "MacOS", "Orchestrator",
	),
	// The chat composer, or a browser page's annotation composer while annotating.
	(sender) => sender === getShellWebContents() || Boolean(browserViewHost?.isAnnotationDictationSender(sender)),
);
ipcMain.handle("app:openExternal", async (_event, url: string) => {
	await openAllowedAppExternalURL(url, shell);
});
ipcMain.handle("app:openChromeExtensions", () =>
	openChromeExtensionsPage(process.platform, (file, args) => promisify(execFile)(file, args)),
);

// Docks under System Settings while Cua Driver's or Orchestrator's own
// permissions are missing. It is a non-activating, always-on-top panel so
// System Settings keeps focus; its only script is a preload that turns a drag
// of the app tile into a native file drag, and its links are intercepted here.
let privacyGuideContents: WebContents | undefined;
const privacyGuideIcons = new Map<string, Electron.NativeImage>();
// Orchestrator's own bundle; a dev build runs from Electron.app, which macOS
// then charges for its sessions instead.
function orchestratorApp(): PrivacyGuideApp | undefined {
	const bundle = appBundlePath(process.execPath);
	return bundle ? { name: app.getName(), path: bundle } : undefined;
}
const privacyGuide = new PrivacyGuide({
	createWindow: () => {
		const window = new BrowserWindow({
			width: 600,
			height: PRIVACY_GUIDE_HEIGHT,
			type: process.platform === "darwin" ? "panel" : undefined,
			show: false,
			frame: false,
			transparent: true,
			resizable: false,
			movable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			skipTaskbar: true,
			alwaysOnTop: true,
			hasShadow: true,
			webPreferences: { preload: privacyGuidePreloadPath(), sandbox: true, contextIsolation: true, nodeIntegration: false },
		});
		window.setAlwaysOnTop(true, "floating");
		window.setVisibleOnAllWorkspaces(true);
		// Kept from here: a closed window's webContents getter throws.
		const contents = window.webContents;
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		privacyGuideContents = contents;
		return {
			loadURL: (url) => window.loadURL(url),
			setBounds: (bounds) => window.setBounds(bounds),
			showInactive: () => window.showInactive(),
			hide: () => window.hide(),
			isVisible: () => window.isVisible(),
			isFocused: () => window.isFocused(),
			close: () => window.close(),
			isDestroyed: () => window.isDestroyed(),
			onNavigate: (handler) => contents.on("will-navigate", (event, url) => {
				event.preventDefault();
				handler(url);
			}),
			onClosed: (handler) => window.on("closed", () => {
				if (privacyGuideContents === contents) privacyGuideContents = undefined;
				handler();
			}),
		};
	},
	openExternal: (url) => openAllowedAppExternalURL(url, shell),
	appFor: (target) => (target === "orchestrator" ? orchestratorApp() : { name: "CuaDriver", path: CUA_DRIVER_APP_PATH }),
	// Quick Look renders the app's real icon at a crisp size; getFileIcon only
	// offers a 32px generic placeholder for it on macOS.
	readIcon: async (appPath) => {
		const icon = await nativeImage.createThumbnailFromPath(appPath, { width: 128, height: 128 }).catch(() => undefined);
		const image = icon && !icon.isEmpty() ? icon : await app.getFileIcon(appPath, { size: "normal" });
		privacyGuideIcons.set(appPath, image.resize({ width: 64, height: 64 }));
		return image.toDataURL();
	},
	watchSettings: watchSettingsWindow,
	workAreaFor: (bounds) => screen.getDisplayMatching(bounds).workArea,
	fallbackBounds: () => {
		const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
		const width = Math.min(600, workArea.width - 32);
		return { x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + workArea.height - PRIVACY_GUIDE_HEIGHT - 24, width, height: PRIVACY_GUIDE_HEIGHT };
	},
	ownPid: process.pid,
});
// Dropping the app on a System Settings privacy list adds it there.
ipcMain.on("privacyGuide:startDrag", (event) => {
	const target = privacyGuide.currentApp();
	const icon = target && privacyGuideIcons.get(target.path);
	if (!privacyGuideContents || event.sender !== privacyGuideContents || !target || !icon || icon.isEmpty()) return;
	event.sender.startDrag({ file: target.path, icon });
});
// Orchestrator's own Accessibility and Screen Recording grants, which Claude
// Code's built-in computer use in a terminal session needs. Undefined off
// macOS, or when they cannot be read.
const readOrchestratorPrivacy = () => readAppPrivacy(execFileAsync);
ipcMain.handle("app:getAppPrivacy", async (event): Promise<AppPrivacyGrants | undefined> => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted app privacy request.");
	if (process.platform !== "darwin") return undefined;
	return readOrchestratorPrivacy();
});
ipcMain.handle("app:requestAppPrivacy", async (event): Promise<AppPrivacyGrants | undefined> => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted app privacy request.");
	if (process.platform !== "darwin") return undefined;
	const granted = await readOrchestratorPrivacy();
	if (!granted) return undefined;
	await requestAppPrivacy(granted, {
		accessibility: () => { systemPreferences.isTrustedAccessibilityClient(true); },
		// Listing the screens is a screen capture: macOS prompts and lists Orchestrator.
		screenRecording: async () => { await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }).catch(() => undefined); },
	});
	return readOrchestratorPrivacy();
});
ipcMain.handle("app:showPrivacyGuide", async (event, input: unknown) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted privacy guide request.");
	if (process.platform !== "darwin") return;
	const request = coercePrivacyGuideRequest(input);
	if (!request) throw new Error("Invalid privacy guide request.");
	await privacyGuide.show(request);
});
ipcMain.handle("app:updatePrivacyGuide", async (event, target: unknown, granted: Partial<Record<PrivacyPane, unknown>>) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted privacy guide request.");
	if (!isPrivacyGuideTarget(target)) throw new Error("Invalid privacy guide request.");
	return privacyGuide.update(target, { accessibility: granted?.accessibility === true, screenRecording: granted?.screenRecording === true });
});
ipcMain.handle("app:closePrivacyGuide", (event) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted privacy guide request.");
	privacyGuide.close();
});

ipcMain.handle("window:getZoomFactor", () => {
	const shell = getShellWebContents();
	// Native menu zoom roles only resize the renderer, which calls this getter to resync caption geometry.
	if (process.platform === "darwin" && mainWindow && shell) syncMacWindowButtons(mainWindow, shell, macWindowEdgeExtra);
	if (process.platform === "win32") syncNativeWindowBackground();
	return shell?.getZoomFactor() ?? 1;
});
ipcMain.handle("window:isFullScreen", () => mainWindow?.isFullScreen() ?? false);
ipcMain.handle("window:isMaximized", () => mainWindow?.isMaximized() ?? false);
ipcMain.handle("window:isFocused", () => mainWindow?.isFocused() ?? true);

const windowDragOffsets = new Map<number, { dx: number; dy: number }>();
const resolveDragWindow = (sender: WebContents): BaseWindow | null => BrowserWindow.fromWebContents(sender) ?? mainWindow;
ipcMain.on("window:dragStart", (event) => {
	const win = resolveDragWindow(event.sender);
	if (!win || win.isDestroyed() || win.isFullScreen()) return;
	const cursor = screen.getCursorScreenPoint();
	const [x, y] = win.getPosition();
	windowDragOffsets.set(win.id, { dx: x - cursor.x, dy: y - cursor.y });
});
ipcMain.on("window:dragMove", (event) => {
	const win = resolveDragWindow(event.sender);
	if (!win || win.isDestroyed() || win.isFullScreen()) return;
	const offset = windowDragOffsets.get(win.id);
	if (!offset) return;
	const cursor = screen.getCursorScreenPoint();
	win.setPosition(Math.round(cursor.x + offset.dx), Math.round(cursor.y + offset.dy), false);
});
ipcMain.on("window:dragEnd", (event) => {
	const win = resolveDragWindow(event.sender);
	if (win) windowDragOffsets.delete(win.id);
});

// Drive Electron's nativeTheme from the app's theme preference so embedded
// preview WebContentsViews (which follow prefers-color-scheme) flip in step with
// the shell. The three preference values map 1:1 onto themeSource; "system" keeps
// both the preview and the shell's own matchMedia following the OS.
ipcMain.handle("theme:set", (_event, preference: "light" | "dark" | "system") => {
	if (preference === "light" || preference === "dark" || preference === "system") {
		nativeTheme.themeSource = preference;
		syncNativeWindowBackground();
	}
});

// The OS appearance, for resolving "System". The renderer's prefers-color-scheme
// follows themeSource, so while Light or Dark is forced it reports that mode,
// not the OS. macOS reads the appearance without touching themeSource, so the
// window material still flips with the new frame (theme:set on reveal).
// Elsewhere there is no reading independent of themeSource; dropping the
// forced mode first is safe there because no material sits under the page.
// While System is already in effect, nativeTheme is the answer: it is what the
// window material follows, so the page's colors can never disagree with it.
// The AppleInterfaceStyle default can lag the real appearance (Auto
// appearance, sleep/wake), which left a light page over dark material.
ipcMain.handle("theme:system-appearance", (): "light" | "dark" => {
	if (nativeTheme.themeSource === "system") return nativeTheme.shouldUseDarkColors ? "dark" : "light";
	if (process.platform === "darwin") {
		return systemPreferences.getUserDefault("AppleInterfaceStyle", "string") === "Dark" ? "dark" : "light";
	}
	nativeTheme.themeSource = "system";
	return nativeTheme.shouldUseDarkColors ? "dark" : "light";
});

ipcMain.handle("theme:set-window-background", (_event, color: unknown, symbolColor?: unknown) => {
	if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) {
		rendererWindowBackground = color;
		rendererCaptionSymbolColor = typeof symbolColor === "string" && /^#[0-9a-f]{6}$/i.test(symbolColor) ? symbolColor : undefined;
		syncNativeWindowBackground();
	}
});

ipcMain.handle("theme:set-window-translucent", (_event, enabled: unknown) => {
	// No early return when the value is unchanged: each new shell document asks
	// again, and re-applying is cheap and recovers any native state that drifted.
	if (process.platform !== "darwin" || typeof enabled !== "boolean") {
		return { applied: true, requiresRestart: false };
	}
	const persisted = writeWindowTranslucencyPreference(app.getPath("userData"), enabled);
	if (!mainWindow || mainWindow.isDestroyed()) {
		return { applied: !enabled, requiresRestart: enabled && persisted };
	}
	windowTranslucent = enabled;
	syncNativeWindowBackground(true);
	const needsTransparentWindow = enabled && !mainWindowTransparent;
	return { applied: !needsTransparentWindow, requiresRestart: needsTransparentWindow && persisted };
});

ipcMain.handle("theme:persist-terminal",(_event, scheme: unknown) => {
	if (scheme === "light" || scheme === "dark") {
		persistTerminalThemeHint(scheme);
	}
});

// Renderer calls this when focus lands on real shell UI (not the titlebar menu), so menu:action's panel fallback below doesn't go stale.
ipcMain.on("shell:focus", () => browserViewHost?.forgetLastFocusedPanel());

ipcMain.handle("browser:runtime:reconnect", (event) => {
		if (event.sender !== getShellWebContents()) throw new Error("Untrusted browser runtime request.");
		reconnectBrowserRuntimeLink();
});

ipcMain.handle("browser:runtime:state", (event): BrowserRuntimeState => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted browser runtime request.");
	return browserRuntimeLink?.state ?? BROWSER_RUNTIME_DISCONNECTED;
});

ipcMain.on("browser:overlay", (event, open: unknown) => {
	if (event.sender !== getShellWebContents() || typeof open !== "boolean") return;
	// Only the shell moves. Hiding the live page here, even for a tick, flashes it.
	windowComposition?.setOverlayOpen(open);
});

ipcMain.on(SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL, (_event, enabled: unknown) => {
	closeShellTerminalShortcutEnabled = enabled === true;
});

ipcMain.on(SET_APP_MENU_AVAILABILITY_CHANNEL, (event, availability: unknown) => {
	if (event.sender !== getShellWebContents()) return;
	applyAppMenuAvailability(coerceAppMenuAvailability(availability));
});

ipcMain.on(QUIT_CONFIRM_REQUEST_CHANNEL, (event) => {
	if (event.sender !== getShellWebContents()) return;
	quitConfirmReady = true;
	if (!queuedQuitConfirm) return;
	const request = queuedQuitConfirm;
	if (!request.work) queuedQuitConfirm = undefined;
	event.sender.send(QUIT_CONFIRM_REQUEST_CHANNEL, request);
});

ipcMain.handle(QUIT_CONFIRM_REQUEST_CHANNEL, (event, requestId: unknown) => {
	if (event.sender !== getShellWebContents() || typeof requestId !== "number" || requestId !== queuedQuitConfirm?.work?.requestId) return false;
	claimedQuitWork = queuedQuitConfirm.work;
	queuedQuitConfirm = undefined;
	return true;
});

ipcMain.on(QUIT_CONFIRM_RESULT_CHANNEL, (event, confirmed: unknown, requestId?: number) => {
	if (event.sender !== getShellWebContents() || typeof confirmed !== "boolean" || queuedQuitConfirm || quitFallback) return;
	if (requestId !== claimedQuitWork?.requestId) return;
	claimedQuitWork = undefined;
	resolveQuitConfirm(confirmed, requestId);
});

function resolveQuitConfirm(confirmed: boolean, requestId?: number) {
	quitTelemetry.confirmAnswer(confirmed ? "quit" : "cancel");
	if (!confirmed) void quitTelemetry.finish("cancelled");
	quitConfirm.resolve(confirmed, requestId);
}

ipcMain.on(SET_TERMINAL_FOCUSED_CHANNEL, (event, focused: unknown, handlesFontSize: unknown) => {
	if (event.sender !== getShellWebContents() || typeof focused !== "boolean") return;
	terminalFocused = focused;
	terminalFontSizeFocused = focused && handlesFontSize === true;
});

ipcMain.on(SET_ARTIFACT_ZOOM_ENGAGED_CHANNEL, (event, engaged: unknown) => {
	if (event.sender !== getShellWebContents() || typeof engaged !== "boolean") return;
	artifactZoomEngaged = engaged;
});

ipcMain.on(SET_ARTIFACT_ESCAPE_ARMED_CHANNEL, (event, armed: unknown) => {
	if (event.sender !== getShellWebContents() || typeof armed !== "boolean") return;
	artifactEscapeArmed = armed;
});

ipcMain.on(SET_CHAT_DRAFT_RISK_CHANNEL, (event, risks: unknown, dialogCopy: unknown) => {
	if (event.sender !== getShellWebContents()) return;
	applyChatDraftRisks(risks, dialogCopy);
});

ipcMain.on(CHAT_DRAFT_FLUSH_RESULT_CHANNEL, (event, requestId: unknown, risks: unknown, dialogCopy: unknown) => {
	if (event.sender !== getShellWebContents() || typeof requestId !== "number") return;
	if (!chatDraftFlushGate.matches(requestId)) return;
	applyChatDraftRisks(risks, dialogCopy);
	chatDraftFlushGate.resolve(requestId);
});

// Backs the custom title-bar menu (WindowTitlebar). Each item maps to the same
// action the native default menu would have performed.
ipcMain.handle("menu:action", (event, action: string) => {
	if (event.sender !== getShellWebContents()) return;
	const win = mainWindow;
	if (!win) return;
	// Clicking this shell-painted menu moves focus off the panel, so prefer the last-focused panel, else the focused contents, else the shell.
	const focused = webContents.getFocusedWebContents();
	const shell = getShellWebContents();
	const wc =
		(focused && focused !== shell ? focused : browserViewHost?.getLastFocusedPanelContents()) ?? shell;
	if (!wc) return;
	switch (action) {
		case "edit.undo":
			return wc.undo();
		case "edit.redo":
			return wc.redo();
		case "edit.cut":
			return wc.cut();
		case "edit.copy":
			return wc.copy();
		case "edit.paste":
			return wc.paste();
		case "edit.selectAll":
			return wc.selectAll();
		case "view.reload":
			return reloadAppView(browserViewHost, getShellWebContents, isDev);
		case "view.devtools":
			return toggleAppDevTools(browserViewHost, getShellWebContents, isDev);
		case "view.zoomIn":
			wc.setZoomLevel(wc.getZoomLevel() + 0.5);
			if (process.platform === "darwin" && wc === getShellWebContents()) syncMacWindowButtons(win, wc, macWindowEdgeExtra);
			wc.send("window:zoom", wc.getZoomFactor());
			return;
		case "view.zoomOut":
			wc.setZoomLevel(wc.getZoomLevel() - 0.5);
			if (process.platform === "darwin" && wc === getShellWebContents()) syncMacWindowButtons(win, wc, macWindowEdgeExtra);
			wc.send("window:zoom", wc.getZoomFactor());
			return;
		case "view.zoomReset":
			wc.setZoomLevel(0);
			if (process.platform === "darwin" && wc === getShellWebContents()) syncMacWindowButtons(win, wc, macWindowEdgeExtra);
			wc.send("window:zoom", wc.getZoomFactor());
			return;
		case "view.fullscreen":
			return win.setFullScreen(!win.isFullScreen());
		case "window.minimize":
			return win.minimize();
		case "window.maximize":
			return win.isMaximized() ? win.unmaximize() : win.maximize();
		case "window.close":
			return win.close();
		case "app.quit":
			return menuQuitWithTelemetry(false);
		case "help.shortcuts":
			shell?.focus();
			return shell?.send(KEYBOARD_SHORTCUTS_HELP_CHANNEL);
		case "help.about":
			void dialog.showMessageBox(win, {
				type: "info",
				title: `About ${APP_NAME}`,
				message: APP_NAME,
				detail: `Version ${app.getVersion()}`,
				buttons: ["OK"],
			});
			return;
	}
});
/** Work started and projects added, for the exit feedback prompt; empty while the daemon is unreachable. */
async function readExitFeedbackDaemonFacts(): Promise<{ workSessions?: number; projectCount?: number }> {
	if (daemonStatus.state !== "ready" || !daemonStatus.port) return {};
	const base = `http://127.0.0.1:${daemonStatus.port}/api/v1`;
	const readJson = async (route: string) => {
		const response = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(1500) });
		return response.ok ? (await response.json() as Record<string, unknown>) : {};
	};
	const [identity, projects] = await Promise.all([readJson("/telemetry/identity").catch(() => ({})), readJson("/projects").catch(() => ({}))]);
	const work = (identity as { lifetimeWorkSessions?: unknown }).lifetimeWorkSessions;
	const list = (projects as { projects?: unknown }).projects;
	return {
		...(typeof work === "number" && Number.isSafeInteger(work) && work >= 0 ? { workSessions: work } : {}),
		...(Array.isArray(list) ? { projectCount: list.length } : {}),
	};
}
ipcMain.on(EXIT_FEEDBACK_STATE_CHANNEL, (event, state: unknown) => {
	if (event.sender !== getShellWebContents()) return;
	exitFeedbackGate.rendererState(state);
});
ipcMain.on(EXIT_FEEDBACK_EVENT_CHANNEL, (event, payload: unknown) => {
	if (event.sender !== getShellWebContents() || !exitFeedbackGate.accepting() || !exitFeedbackAnalyticsOn()) return;
	exitFeedbackSender.send(payload);
});
/** The daemon's durable lifetime session count, or null while it is unreachable. */
async function daemonLifetimeSessions(): Promise<number | null> {
	if (daemonStatus.state !== "ready" || !daemonStatus.port) return null;
	try {
		const response = await fetch(`http://127.0.0.1:${daemonStatus.port}/api/v1/telemetry/identity`, { signal: AbortSignal.timeout(1500) });
		const identity = response.ok ? await response.json() as { lifetimeSessions?: unknown } : {};
		return typeof identity.lifetimeSessions === "number" && Number.isSafeInteger(identity.lifetimeSessions) && identity.lifetimeSessions >= 0 ? identity.lifetimeSessions : null;
	} catch {
		return null;
	}
}
ipcMain.handle("telemetry:getBootstrap", async () => {
	await telemetryPolicyReady;
	if (!telemetryPolicyController || !desktopPostHogEnabled(telemetryEnv, app.isPackaged, import.meta.env.VITE_AO_POSTHOG_KEY?.trim() || DEFAULT_POSTHOG_PROJECT_KEY, existsSync)) return null;
	// Opted out: no bootstrap, so the renderer never constructs a PostHog client.
	if (telemetryIdentity.isOptedOut()) return null;
	const runFile = runFilePath();
	const install = await readTelemetryInstallContext({
		stateDir: runFile ? path.dirname(runFile) : null,
		arch: process.arch,
		osVersion: process.getSystemVersion(),
		env: process.env,
		exists: existsSync,
	});
	const bootstrap = await buildTelemetryBootstrap({ ...process.env, AO_DATA_DIR: desktopDataDir }, app.getVersion(), process.platform, os.homedir(), app.isPackaged, telemetryPolicyController.snapshot(), install);
	if (!bootstrap) return bootstrap;
	// Only once telemetry is on, so builds that send nothing never run ioreg/reg.exe.
	await attachMachineIdHash(bootstrap, () => readMachineIdHash(process.platform));
	const lifetimeSessions = await daemonLifetimeSessions();
	if (lifetimeSessions !== null) bootstrap.lifetimeSessions = lifetimeSessions;
	// Start the renderer identified when this desktop is signed in to the same
	// AO Cloud account the daemon durably recorded, so launch events (active,
	// loaded, first open) are not sent under a throwaway anonymous ID. Only the
	// production WorkOS account is identified, as in TelemetryIdentityRuntime.
	const stored = await readAuthStore(cloudDataDir()).catch(() => null);
	const cloudUserId = stored?.session?.authProvider === "workos" ? stored.session.user.id : null;
	// No stored sign-in but a binding left behind: a sign-out the daemon never
	// heard (it was down, then the app quit). Retire it before anything exports.
	// A sign-in hidden by a secure storage outage is not a sign-out.
	if (stored && !stored.session && !isSavedSignInHidden(cloudDataDir())) await telemetryIdentity.retireSignedOutBinding();
	if (cloudUserId && cloudUserId === await boundCloudUserId(desktopDataDir)) bootstrap.cloudUserId = cloudUserId;
	lastTelemetryBootstrap = bootstrap;
	return bootstrap;
});
// The bootstrap last handed to the renderer: main's quit event carries the
// same identity and context. Null until the renderer started telemetry.
let lastTelemetryBootstrap: TelemetryBootstrap | null = null;
// The connected daemon's release, as last read for the renderer, keyed to
// the daemon (port and pid) that reported it.
let connectedDaemonVersion: { key: string; version: string | null } | null = null;
function connectedDaemonKey(): string | null {
	return daemonStatus.state === "ready" && daemonStatus.port ? `${daemonStatus.port}:${daemonStatus.pid ?? ""}` : null;
}
/** The version of the daemon connected now, or null after a restart, stop or change. */
function currentDaemonVersion(): string | null {
	const key = connectedDaemonKey();
	return key && connectedDaemonVersion?.key === key ? connectedDaemonVersion.version : null;
}
async function sendQuitEvent(properties: QuitProperties): Promise<void> {
	if (!lastTelemetryBootstrap || !exitFeedbackAnalyticsOn()) return;
	const projectKey = import.meta.env.VITE_AO_POSTHOG_KEY?.trim() || DEFAULT_POSTHOG_PROJECT_KEY;
	const host = import.meta.env.VITE_AO_POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST;
	const event = buildQuitEvent(lastTelemetryBootstrap, projectKey, properties, Date.now(), currentDaemonVersion());
	if (!event) return;
	try {
		const response = await fetch(`${host.replace(/\/+$/, "")}/e/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(event),
			signal: AbortSignal.timeout(QUIT_EVENT_HOLD_MS),
		});
		if (!response.ok) console.warn("AO: quit telemetry send failed", response.status);
	} catch (error) { console.warn("AO: quit telemetry send failed", error); }
}
/** Asks the daemon to send ao.sessions.state_snapshot and ao.sessions.state_rollup. */
async function flushDaemonSessionStates(method: QuitMethod, result: "quit" | "hidden_to_tray"): Promise<void> {
	// Opted out: the daemon would send nothing, so do not make the quit wait on it.
	if (!exitFeedbackAnalyticsOn() || daemonStatus.state !== "ready" || !daemonStatus.port) return;
	try {
		await fetch(`http://127.0.0.1:${daemonStatus.port}/internal/telemetry/session-states/quit`, {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ method, result }), signal: AbortSignal.timeout(DAEMON_FLUSH_WAIT_MS),
		});
	} catch { /* Best effort: never delay a quit for this. */ }
}
ipcMain.handle("telemetry:getAnalyticsOptOut", () => telemetryIdentity.isOptedOut());
async function flushDaemonUsage(): Promise<void> {
	if (daemonStatus.state !== "ready" || !daemonStatus.port) return;
	try {
		await fetch(`http://127.0.0.1:${daemonStatus.port}/internal/telemetry/usage-flush`, {
			method: "POST", signal: AbortSignal.timeout(3000),
		});
	} catch (error) { console.warn("AO: usage telemetry flush failed", error); }
}

async function retireSideChatsOnQuit(checked?: QuitCheck): Promise<void> {
	// Retirement stops side-chat hosts, so match the daemon's preserve policy.
	if (shouldPreserveAgentsOnQuit() || checked?.incomplete || checked?.workIds) return;
	if (daemonStatus.state !== "ready" || !daemonStatus.port) return;
	try {
		const response = await fetch(`http://127.0.0.1:${daemonStatus.port}/api/v1/side-chats/launch/retire`, {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ appRunId }), signal: AbortSignal.timeout(3000),
		});
		if (!response.ok) console.warn("AO: side chat cleanup on quit failed", response.status);
	} catch (error) { console.warn("AO: side chat cleanup on quit failed", error); }
	sideLaunchState = undefined;
}

ipcMain.handle("telemetry:setAnalyticsOptOut", async (event, optedOut: unknown) => {
	const trustedSender = trustedShellWebContents.get(event.sender.id);
	if (trustedSender !== event.sender || typeof optedOut !== "boolean") throw new Error("invalid analytics opt-out request");
	const result = await telemetryIdentity.setOptedOut(optedOut);
	if (optedOut) {
		void flushDaemonUsage();
		resourceSampler.clear();
	}
	return result;
});
ipcMain.handle("telemetry:setCloudUser", async (event, userId: unknown) => {
	const trustedSender = trustedShellWebContents.get(event.sender.id);
	if (trustedSender !== event.sender || (userId !== null && typeof userId !== "string")) throw new Error("invalid cloud user request");
	const result = await telemetryIdentity.setCloudUser(userId);
	// The quit event reads the saved bootstrap: keep its account in step.
	if (result === true && lastTelemetryBootstrap) lastTelemetryBootstrap.cloudUserId = userId ?? undefined;
	return result;
});
// The renderer's AO Cloud plan, from a fixed vocabulary: kept in memory for
// Sentry tags and sampling here and in the daemon. Nothing is sent from here.
ipcMain.handle("telemetry:setPlan", (event, plan: unknown) => {
	if (trustedShellWebContents.get(event.sender.id) !== event.sender) return false;
	const safe = cloudPlan(plan);
	setMainSentryPlan(safe);
	void telemetryIdentity.setPlan(safe);
	return true;
});
ipcMain.handle("telemetry:getGithubLogin", () => telemetryIdentity.githubLogin());
// The version of the daemon this desktop is connected to (it may reuse a
// running daemon of another release), stamped as daemon_version.
ipcMain.handle("telemetry:getDaemonVersion", async (): Promise<string | null> => {
	const key = connectedDaemonKey();
	if (!key || !daemonStatus.port) return null;
	try {
		const response = await fetch(`http://127.0.0.1:${daemonStatus.port}/api/v1/telemetry/identity`, { signal: AbortSignal.timeout(1500) });
		const identity = response.ok ? await response.json() as { daemonVersion?: unknown } : {};
		const version = typeof identity.daemonVersion === "string" ? identity.daemonVersion : null;
		// The quit event (built here in main) carries the same daemon_version,
		// only from the daemon that answered (a late reply from one the
		// desktop has since left is ignored).
		if (connectedDaemonKey() === key) connectedDaemonVersion = { key, version };
		return version;
	} catch {
		return null;
	}
});
// Live session counts and Orchestrator mode for the ao.app.active heartbeat.
ipcMain.handle("telemetry:getSessionStates", async (): Promise<Record<string, unknown> | null> => {
	// The heartbeat fires at launch, often before the daemon answers: wait a
	// little for it rather than send no counts.
	// ponytail: fixed 5 s poll; an event on daemon ready if the wait matters.
	for (let waited = 0; daemonStatus.state !== "ready" && waited < 5_000; waited += 250) await new Promise((resolve) => setTimeout(resolve, 250));
	if (daemonStatus.state !== "ready" || !daemonStatus.port) return null;
	try {
		const response = await fetch(`http://127.0.0.1:${daemonStatus.port}/internal/telemetry/session-states`, { signal: AbortSignal.timeout(1500) });
		return response.ok ? await response.json() as Record<string, unknown> : null;
	} catch {
		return null;
	}
});
ipcMain.handle("telemetry:getLifetimeSessions", () => {
	// Asked right after a session was created: work may have started.
	void exitFeedbackFacts.refresh(true);
	return daemonLifetimeSessions();
});
// Performance telemetry: the launch start (once per shell page) and the
// resource use since the previous read. Neither carries an identifier.
ipcMain.handle("telemetry:takeLaunchStart", (event): LaunchTimingStart | null => {
	if (trustedShellWebContents.get(event.sender.id) !== event.sender) return null;
	const start = shellLaunchStarts.get(event.sender.id) ?? null;
	shellLaunchStarts.delete(event.sender.id);
	return start;
});
// The cold launch's main-process steps, read when the renderer sends
// ao.launches.timed. Marks keep their first time, so a later daemon restart
// does not move them.
ipcMain.handle("telemetry:launchSteps", (event): LaunchSteps | null => {
	if (trustedShellWebContents.get(event.sender.id) !== event.sender) return null;
	const marks = launchTiming.marks();
	const spawned = marks.daemonSpawned;
	const ready = marks.daemonReady;
	return {
		appReadyMs: marks.appReady,
		windowShownMs: marks.windowShown,
		serverSpawnMs: spawned,
		serverReadyMs: ready,
		...(ready === undefined ? {} : { serverReused: spawned === undefined || spawned > ready }),
	};
});
ipcMain.handle("telemetry:takeResourceSummary", (event): ResourceSummary | null => {
	if (trustedShellWebContents.get(event.sender.id) !== event.sender) return null;
	return resourceSampler.take();
});
// The renderer claims ao.app.first_opened only when it is about to send it,
// so an opt-out or a kill-switch entry never spends the one-time marker.
ipcMain.handle("telemetry:claimFirstOpen", async () => {
	if (telemetryIdentity.isOptedOut()) return "ineligible";
	let daysSinceInstall: number | undefined;
	try {
		const installedAt = (await stat(path.join(desktopDataDir, "telemetry_install_id"))).mtimeMs;
		if (installedAt > 0 && installedAt <= Date.now()) daysSinceInstall = Math.floor((Date.now() - installedAt) / 86_400_000);
	} catch {
		return "ineligible";
	}
	const lifetimeSessions = await daemonLifetimeSessions();
	return claimFirstOpen(desktopDataDir, { daysSinceInstall, lifetimeSessions: lifetimeSessions ?? undefined });
});
// Once, right after ao.app.first_opened: asks orchestrator.inc whether this
// network just downloaded this build from the website (shared/web-download-match.ts).
// Published release builds with usage analytics on only; the claim marker makes
// it once per install, since the renderer asks only after a "claimed".
let webDownloadClaimed = false;
ipcMain.handle("telemetry:claimWebDownload", async (event): Promise<WebDownloadMatch | null> => {
	if (trustedShellWebContents.get(event.sender.id) !== event.sender) return null;
	if (webDownloadClaimed) return null;
	webDownloadClaimed = true;
	if (!exitFeedbackAnalyticsOn() || !isPublishedSentryBuild(app.getVersion(), !app.isPackaged)) return null;
	const build = webDownloadBuild(process.platform, process.arch);
	if (!build) return null;
	return claimWebDownload((url, init) => net.fetch(url, init), build);
});
ipcMain.handle("telemetry:getPolicy", async () => {
	await telemetryPolicyReady;
	return telemetryPolicyController?.snapshot() ?? failClosedTelemetryPolicyView();
});
ipcMain.handle("telemetry:setEventsEnabled", (_event, input: { eventsEnabled?: unknown; expectedGeneration?: unknown }) => {
	if (!telemetryPolicyController || typeof input?.eventsEnabled !== "boolean" || typeof input.expectedGeneration !== "string") throw new Error("invalid telemetry policy request");
	return telemetryPolicyController.setEventsEnabled(input.eventsEnabled, input.expectedGeneration);
});
ipcMain.on(TELEMETRY_RENDERER_QUEUES_CLEARED_CHANNEL, (event, input: unknown) => {
	const trustedSender = trustedShellWebContents.get(event.sender.id);
	if (!trustedSender || trustedSender !== event.sender || trustedSender.isDestroyed()) return;
	if (!input || typeof input !== "object" || Array.isArray(input)) return;
	const result = input as Record<string, unknown>;
	if (Object.keys(result).length !== 2 || typeof result.requestId !== "string" || typeof result.ok !== "boolean") return;
	const pending = pendingRendererQueuePurges.get(result.requestId);
	if (!pending || pending.senderId !== event.sender.id) return;
	finishRendererQueuePurge(result.requestId, result.ok ? undefined : new Error("renderer telemetry queue purge failed"));
});
ipcMain.handle("telemetry:capture", (_event, request: RendererTelemetryCapture) => {
	const sanitized = sanitizeRendererCapture(request);
	if (!telemetryPolicyController || !sanitized) return false;
	return telemetryPolicyController.capture(sanitized);
});
function failClosedTelemetryPolicyView(): TelemetryPolicyView {
	return { eventsEnabled: false, consentGeneration: "unavailable", updatedAt: new Date(0).toISOString(), acknowledged: false, state: "cleanup_failed", environmentVeto: true, durabilitySupported: false, reason: "invalid_authority" };
}
async function chooseDirectory(title: string, defaultPath?: string): Promise<string | null> {
	if (defaultPath) await mkdir(defaultPath, { recursive: true });
	const options: OpenDialogOptions = {
		defaultPath,
		properties: ["openDirectory", "createDirectory"],
		title,
	};
	// On Windows, parenting the common file dialog forces a repaint of the main
	// window while Explorer initializes, which produces a visible white flash.
	// The unparented native dialog remains foregrounded by Electron without that
	// compositor handoff.
	const result = await dialog.showOpenDialog(options);

	if (result.canceled) return null;
	const chosen = result.filePaths[0] ?? null;
	// A cloud workspace may upload only a folder picked here.
	if (chosen) rememberChosenFolder(chosen);
	return chosen;
}

async function chooseDirectories(title: string): Promise<string[]> {
	const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory", "multiSelections"], title });
	if (result.canceled) return [];
	for (const folder of result.filePaths) rememberChosenFolder(folder);
	return result.filePaths;
}

const remoteRegistry = new RemoteRegistry((entry, onHeard) => {
	// Node reports "null" for the custom app:// origin; only Vite's HTTP URL
	// needs parsing. Never reflect an arbitrary request Origin here.
	const devUrl = typeof MAIN_WINDOW_VITE_DEV_SERVER_URL === "undefined" ? undefined : MAIN_WINDOW_VITE_DEV_SERVER_URL;
	return startRemoteProxy(entry, devUrl ? new URL(devUrl).origin : RENDERER_ORIGIN, undefined, onHeard);
});
const routeLoopback = createLoopbackTunnels((hostId, port, host) => remoteRegistry.openLoopbackTunnel(hostId, port, host));
setPasswordCipher(() => protectedStorageAvailable() ? {
	encrypt: (text) => safeStorage.encryptString(text).toString("base64"),
	decrypt: (sealed) => safeStorage.decryptString(Buffer.from(sealed, "base64")),
} : null);
void app.whenReady().then(() => sealSavedPasswords(remotesFilePath())).catch((error: unknown) => {
	console.warn("[remotes] could not encrypt saved host passwords", error);
});
const remotesLocalIdentity = createLocalHostIdentity(() => daemonStatus.state === "ready" && daemonStatus.port
	? { port: daemonStatus.port, pid: daemonStatus.pid, generation: daemonAttachmentGeneration }
	: null);
restrictRemotesToOwnNetwork(localOnly);
const remotesIpc = registerRemotesIpc(ipcMain, {
	file: remotesFilePath(),
	registry: remoteRegistry,
	requireAccount: async () => {
		if (!await getCloudSession(cloudDataDir())) throw new ExpectedIpcError("Sign in to Orchestrator Cloud to use remote hosts.");
	},
	getAccountId: async () => {
		const id = (await getCloudSession(cloudDataDir()))?.user.id ?? "";
		if (!id && isSavedSignInHidden(cloudDataDir())) throw new ExpectedIpcError("Your saved sign-in can't be read right now.");
		return id;
	},
	cloudRequest: async (method, path, { body, signal, account } = {}) => {
		const baseUrl = await cloudControlPlaneUrl();
		if (!baseUrl) throw new ExpectedIpcError("No Orchestrator Cloud control plane is configured.");
		return cloudCpProxy.request({
			baseUrl, path, method, account,
			...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		}, { hostTokens: true, signal });
	},
	localIdentity: remotesLocalIdentity,
	onLendChange: () => void refreshLentLinks(),
	localDaemonBase: () => daemonStatus.state === "ready" && daemonStatus.port ? `http://127.0.0.1:${daemonStatus.port}` : null,
	lendState: (hostId) => lendStates.get(hostId),
});
const notifyLendChanged = () => getShellWebContents()?.send("remotes:lendChanged");
const lendStates = new Map<string, "connected" | "unreachable">();
let lentLinks: ReturnType<typeof startLentLinks> | undefined;
let lendHosts: RemoteEntry[] = [];
let lentRefreshGeneration = 0;
let lendIdentity = { hostId: "", name: "" };
const lentComputerUse = async (route: "tools" | "call", hostId: string, body: unknown, signal: AbortSignal): Promise<unknown> => {
	if (daemonStatus.state !== "ready" || !daemonStatus.port) {
		throw new AoError("COMPUTER_USE_UNAVAILABLE", "Orchestrator is not running on this Mac.");
	}
	const base = `http://127.0.0.1:${daemonStatus.port}/api/v1/computer-use/lent`;
	const response = route === "tools"
		? await fetch(`${base}/tools`, { redirect: "error", signal })
		: await fetch(`${base}/call?hostId=${encodeURIComponent(hostId)}`, {
			method: "POST", redirect: "error", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
		});
	const payload = await response.json().catch(() => ({})) as { code?: string; message?: string; tools?: unknown };
	if (!response.ok) {
		throw new AoError(payload.code || "COMPUTER_USE_FAILED", payload.message || `Computer use failed (${response.status}).`);
	}
	return route === "tools" ? payload.tools : payload;
};
const lentConnection = (entry: RemoteEntry) => ({
	url: entry.url,
	headers: { authorization: `Bearer ${entry.password}`, ...(entry.hostId ? { "x-ao-expected-host-id": entry.hostId } : {}) },
});
const refreshLentLinks = async (): Promise<void> => {
	const generation = ++lentRefreshGeneration;
	const hosts = await remotesIpc.lendHosts();
	if (generation !== lentRefreshGeneration) return;
	lendHosts = hosts;
	notifyLendChanged();
	lentBrowserHostIds = lendHosts.flatMap((entry) => (entry.lend?.browser && entry.hostId ? [entry.hostId] : []));
	void browserLiveCopy?.setHosts(lentBrowserHostIds);
	if (lentLinks) {
		lentLinks.update();
		return;
	}
	const hostId = await remotesLocalIdentity().catch(() => null);
	const name = await computerName();
	if (!hostId || generation !== lentRefreshGeneration || lentLinks) return;
	lendIdentity = { hostId, name };
	lentLinks = startLentLinks({
		hosts: () => lendHosts,
		connection: lentConnection,
		identity: () => lendIdentity,
		execute: async (sessionId, action, args, signal) => {
			await browserLiveCopy?.ready();
			if (!browserViewHost) {
				throw new AoError("BROWSER_TARGET_UNAVAILABLE", "Browser target owner is unavailable");
			}
			return browserViewHost.execute(sessionId, action, args, signal);
		},
		computerUse: lentComputerUse,
		moved: (movedHostId, to) => void remotesIpc.lendMoved(movedHostId, to).catch((error: unknown) => {
			console.warn("[lend] could not save the move", error);
		}),
		state: (stateHostId, state) => {
			lendStates.set(stateHostId, state);
			notifyLendChanged();
		},
		revoked: (revokedHostId) => void remotesIpc.lendRevoked(revokedHostId).catch((error: unknown) => {
			console.warn("[lend] could not save the delivered turn-off", error);
		}),
		turnedOn: (turnedOnHostId) => remotesIpc.lendTurnedOn(turnedOnHostId),
	});
};
onDaemonReady = () => {
	void refreshLentLinks();
	void remotesIpc.syncComputerUseTarget();
};
if (daemonStatus.state === "ready") onDaemonReady();

ipcMain.on("app:flushStorage", (event) => event.sender.session.flushStorageData());
ipcMain.handle("app:chooseDirectory", async (_event, input?: string | { title?: string; defaultPath?: string }) => {
	const title = typeof input === "string"
		? input
		: input?.title;
	const defaultPath = typeof input === "object" && input !== null && typeof input.defaultPath === "string"
		? input.defaultPath.trim()
		: "";
	return chooseDirectory(title?.trim() || "Choose a git repository", defaultPath === "~/ao/projects" ? path.join(os.homedir(), "ao", "projects") : undefined);
});
ipcMain.handle("app:chooseDirectories", async (_event, title?: string) =>
	chooseDirectories((typeof title === "string" && title.trim()) || "Choose git repositories"));
ipcMain.handle("app:chooseZipFile", async (_event, title?: string) => {
	const result = await dialog.showOpenDialog({
		title: typeof title === "string" && title.trim() ? title.trim() : "Choose a .zip file",
		properties: ["openFile"],
		filters: [{ name: "Zip", extensions: ["zip"] }],
	});
	return result.canceled ? null : result.filePaths[0] ?? null;
});
ipcMain.handle("app:checkGitRepository", async (_event, remoteUrl: string) => {
	await ensureShellEnv();
	try {
		await execFileAsync("git", ["ls-remote", "--quiet", remoteUrl, "HEAD"], {
			env: daemonEnv(),
			timeout: 8000,
		});
		return true;
	} catch {
		return false;
	}
});
ipcMain.handle("app:scanImportFolder", async (_event, input: { path: string; mode: "project" | "workspace" }) => {
	await ensureShellEnv();
	return scanImportFolder(input.path, input.mode, { env: daemonEnv(), homeDir: os.homedir() });
});
ipcMain.handle("app:checkAncestorRepo", async (_event, path: string) => {
	await ensureShellEnv();
	return ancestorRepositorySetupWarning(path, { env: daemonEnv(), homeDir: os.homedir() });
});
ipcMain.handle("app:getRepositoryBranch", async (_event, path: string) => {
	await ensureShellEnv();
	return resolveCheckedOutBranch(path, { env: daemonEnv(), homeDir: os.homedir() });
});
ipcMain.handle("app:getGitHubLogin", async (_event, repoPath?: string) => {
	await ensureShellEnv();
	const gitConfig = async (args: string[]) => {
		try {
			const { stdout } = await execFileAsync("git", args, { env: daemonEnv(), timeout: 3000 });
			return stdout.trim();
		} catch {
			return "";
		}
	};
	const candidates = [
		typeof repoPath === "string" && repoPath.trim() ? await gitConfig(["-C", repoPath.trim(), "config", "--get", "github.user"]) : "",
		await gitConfig(["config", "--global", "--get", "github.user"]),
		process.env.AO_GITHUB_LOGIN?.trim() ?? "",
	];
	try {
		const { stdout } = await execFileAsync("gh", ["api", "user", "--jq", ".login"], {
			env: daemonEnv(),
			timeout: 5000,
		});
		candidates.push(stdout.trim());
	} catch {
		// GitHub CLI may not be installed or authenticated yet; keep the editable fallback.
	}
	const gitNames = [
		typeof repoPath === "string" && repoPath.trim() ? await gitConfig(["-C", repoPath.trim(), "config", "--get", "user.name"]) : "",
		await gitConfig(["config", "--global", "--get", "user.name"]),
	].filter((candidate) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(candidate));
	candidates.push(...gitNames);
	return candidates.find((candidate) => candidate.length > 0) ?? "";
});
type GitHubOwner = { login: string; avatarUrl: string };
let cachedGitHubOwners: GitHubOwner[] = [];

async function refreshGitHubOwners(): Promise<GitHubOwner[]> {
	await ensureShellEnv();
	try {
		const { stdout } = await execFileAsync("gh", ["api", "user", "--jq", "[.login, .avatar_url] | @tsv"], {
			env: daemonEnv(),
			timeout: 5000,
		});
		let organizationOutput = "";
		try {
			({ stdout: organizationOutput } = await execFileAsync("gh", ["api", "user/memberships/orgs", "--paginate", "--jq", ".[] | [.organization.login, .organization.avatar_url] | @tsv"], {
				env: daemonEnv(),
				timeout: 8000,
			}));
		} catch {
			// The authenticated account may not have the read:org scope; the personal owner is still usable.
		}
		const owners = [stdout, ...organizationOutput.split("\n")].map((line) => {
			const [login, avatarUrl] = line.trim().split("\t");
			return login && avatarUrl ? { login, avatarUrl } : null;
		}).filter((owner): owner is GitHubOwner => owner !== null);
		cachedGitHubOwners = [...new Map(owners.map((owner) => [owner.login, owner])).values()];
		return cachedGitHubOwners;
	} catch {
		return cachedGitHubOwners;
	}
}

type GitHubRepoSummary = { fullName: string; description: string; isPrivate: boolean; url: string; avatarUrl: string };

type GitHubRepoRow = { fullName?: string; full_name?: string; description?: string | null; isPrivate?: boolean; private?: boolean; url?: string; html_url?: string; owner?: { login?: string } };

// Repositories the signed-in `gh` account can access. An empty query lists
// everything it can reach (its own, collaborations and organization repos) by
// recent push; a query searches every repository the account is allowed to see.
// `gh repo list` is not used for the empty query: it only lists the signed-in
// user's own repositories and leaves organization repositories out.
async function listGitHubRepos(query: string): Promise<GitHubRepoSummary[]> {
	await ensureShellEnv();
	const term = query.trim().slice(0, 100);
	const args = term
		// `--` keeps a query that starts with "-" (a GitHub exclusion qualifier) from being read as a gh flag.
		? ["search", "repos", "--limit", "30", "--json", "fullName,description,isPrivate,url,owner", "--", term]
		: ["api", "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member"];
	try {
		const { stdout } = await execFileAsync("gh", args, { env: daemonEnv(), timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
		const rows = JSON.parse(stdout) as GitHubRepoRow[];
		return rows.flatMap((row) => {
			const fullName = row.fullName ?? row.full_name;
			// `gh api user/repos` rows set `url` to the REST API URL, which git cannot clone.
			const url = row.html_url ?? row.url;
			if (!fullName || !url) return [];
			return [{
				fullName,
				description: row.description ?? "",
				isPrivate: (row.isPrivate ?? row.private) === true,
				url,
				avatarUrl: `https://github.com/${encodeURIComponent(row.owner?.login ?? fullName.split("/")[0] ?? "")}.png?size=40`,
			}];
		});
	} catch {
		return [];
	}
}

ipcMain.handle("app:findArtifactIssues", async (_event, repo: string, query: string) => {
	await ensureShellEnv();
	return findArtifactIssues(repo, query, daemonEnv());
});
ipcMain.handle("app:publishIssueArtifact", async (_event, input: GitHubIssueArtifact) => {
	await ensureShellEnv();
	return publishIssueArtifact(input, daemonEnv());
});
ipcMain.handle("app:listGitHubRepos", (_event, query: unknown) => listGitHubRepos(typeof query === "string" ? query : ""));
ipcMain.handle("app:getCachedGitHubOwners", () => cachedGitHubOwners);
ipcMain.handle("app:refreshGitHubOwners", () => refreshGitHubOwners());
ipcMain.handle("app:checkGitHubRepositoryAvailability", async (_event, input: { owner: string; name: string }) => {
	await ensureShellEnv();
	const owner = input.owner.trim();
	const name = input.name.trim();
	if (!owner || !name) {
		return { available: false, message: "Owner and repository name are required." };
	}
	try {
		await execFileAsync("gh", ["api", `repos/${owner}/${name}`], {
			env: daemonEnv(),
			timeout: 8000,
		});
		return { available: false, message: "Repository name is already in use for this owner." };
	} catch (error) {
		const output = error instanceof Error ? error.message : String(error);
		if (/404|not found/i.test(output)) {
			return { available: true };
		}
		return { available: false, message: "Could not check this repository name. Confirm GitHub CLI is signed in." };
	}
});
ipcMain.handle("clipboard:writeText", async (_event, text: string) => {
	// Electron 44: writeText is async and the Linux selection clipboard moved
	// to the clipboard.selection sub-namespace.
	await clipboard.writeText(text);
	if (process.platform === "linux") {
		await clipboard.selection.writeText(text);
	}
});
ipcMain.handle("clipboard:readText", () => clipboard.readText());
registerChatImageIpc({
	ipcMain,
	clipboard: { writeImage: writeClipboardImage },
	createImage: (bytes) => nativeImage.createFromBuffer(bytes),
	dialog,
	downloadsDirectory: () => app.getPath("downloads"),
	appName: app.getName(),
});
app.once("will-quit", registerArtifactMediaIpc({
	ipcMain,
	dialog,
	downloadsDirectory: () => app.getPath("downloads"),
	appName: app.getName(),
	isTrustedSender: (sender) => trustedShellWebContents.get(sender.id) === sender,
	apiBases: () => [
		...(daemonStatus.state === "ready" && daemonStatus.port ? [`http://127.0.0.1:${daemonStatus.port}`] : []),
		...remoteRegistry.apiBases(),
	],
	cloudControlPlaneUrl: () => cloudControlPlaneUrl(),
	rendererOrigin: () => rendererOriginOf(rendererUrl()),
}));
registerSlidePdfIpc({
	BrowserWindow,
	ipcMain,
	dialog,
	daemonPort: () => (daemonStatus.state === "ready" ? daemonStatus.port : undefined),
	downloadsDirectory: () => app.getPath("downloads"),
	isTrustedSender: (sender) => trustedShellWebContents.get(sender.id) === sender,
	prefersDark: () => nativeTheme.shouldUseDarkColors,
});
const artifactSnapshotRenderer = createArtifactSnapshotRenderer({
	BrowserWindow,
	preload: preloadPath(),
	pageUrl: () => new URL("artifact-snapshot.html", rendererUrl()).href,
	// Never open the hidden window without the shell: the app stays alive on macOS after the shell closes.
	shellOpen: () => {
		const contents = getShellWebContents();
		return contents !== null && !contents.isDestroyed();
	},
});
const artifactSnapshotStore = createArtifactSnapshotStore({
	directory: path.join(desktopDataDir, "artifact-previews"),
	render: artifactSnapshotRenderer.render,
});
registerArtifactSnapshotIpc({ ipcMain, store: artifactSnapshotStore, trusted: (id) => trustedShellWebContents.has(id) });
registerCloudArtifactIpc({
	ipcMain,
	viewSharedArtifact: async (linkId) => {
		const baseUrl = await cloudControlPlaneUrl();
		if (!baseUrl) throw new ExpectedIpcError("No Orchestrator Cloud control plane is configured.");
		const response = await cloudCpProxy.request({ baseUrl, path: `/api/cloud/v1/artifact-shares/${encodeURIComponent(linkId)}/view`, method: "POST" });
		if (response.status === 401) throw new ExpectedIpcError("Sign in to Orchestrator Cloud to add a shared artifact.");
		if (response.status === 403 || response.status === 404) throw new ExpectedIpcError("This artifact is no longer shared with you.");
		if (response.status < 200 || response.status >= 300) throw new ExpectedIpcError(`Couldn't open the shared artifact (${response.status}).`);
		const view = JSON.parse(response.body) as { contentUrl?: unknown; name?: unknown; contentType?: unknown };
		if (typeof view.contentUrl !== "string") throw new ExpectedIpcError("The shared artifact has no file.");
		return { contentUrl: view.contentUrl, name: typeof view.name === "string" ? view.name : "", contentType: typeof view.contentType === "string" ? view.contentType : "" };
	},
	openInBrowser: (target) => openFileInDefaultBrowser(target),
	openInFileManager: async (target, isFile) => {
		if (isFile) shell.showItemInFolder(target);
		else {
			const error = await shell.openPath(target);
			if (error) throw new Error(error);
		}
	},
});
// Copies made for "Show in" pile up under ~/.ao/cloud-artifacts; drop stale ones.
void pruneCloudArtifactFolders().catch((error) => console.warn("AO: unable to prune old cloud artifact copies", error));

async function requestDaemonJson(method: string, apiPath: string, body?: unknown): Promise<unknown> {
	if (daemonStatus.state !== "ready") throw new AoError("DAEMON_UNAVAILABLE", "The daemon is not ready.");
	const response = await fetch(`http://127.0.0.1:${daemonStatus.port}${apiPath}`, {
		method,
		headers: body === undefined ? undefined : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) {
		const refused = (await response.json().catch(() => undefined)) as { code?: string; message?: string; requestId?: string } | undefined;
		const answer = `The daemon answered ${response.status} to ${method} ${apiPath}`;
		throw new AoError(
			safeSentryCode(refused?.code) ?? "DAEMON_REQUEST_FAILED",
			refused?.message ? `${answer}: ${refused.message} (request ${refused.requestId ?? "unknown"})` : `${answer}.`,
		);
	}
	return response.status === 204 ? undefined : response.json();
}

// Share links: publishing reads the file and holds the token here, in the main
// process; the renderer asks for it when the person presses Publish.
const shareSnapshotDir = path.join(desktopDataDir, "tmp", "share-uploads");
void clearShareSnapshots(shareSnapshotDir).catch(() => undefined);
registerCloudShareIpc({
	ipcMain,
	daemonDataDir: resolvedDaemonDataDir,
	snapshotDir: () => shareSnapshotDir,
	getToken: () => getCloudAccessToken(cloudDataDir()),
	fetch: (url, init) => net.fetch(url, init),
	records: new DaemonShareLinkRecords(requestDaemonJson),
	// A remote host's file is read through its loopback proxy, which adds the
	// host's credential; Node's fetch sends no Origin, as the proxy requires.
	hostApiBase: (hostId) => remoteRegistry.apiBase(hostId),
	fetchHost: (url, init) => fetch(url, init),
});
// Session and project share links this device made, so Copy link works again
// later; only the signed-in account's, which the file names.
const sessionShareUrls = new SessionShareUrls(path.join(desktopDataDir, "session-share-links.bin"), {
	available: protectedStorageAvailable,
	encrypt: (text) => safeStorage.encryptString(text),
	decrypt: (value) => safeStorage.decryptString(value),
}, async () => (await readAuthStore(cloudDataDir())).session?.user.id);
registerSessionShareUrlsIpc(ipcMain, sessionShareUrls);
registerAgentLoginIpc({
	ipcMain,
	daemonPort: () => (daemonStatus.state === "ready" ? daemonStatus.port : undefined),
	trustedSender: (sender) => sender === getShellWebContents(),
});

// A file dropped onto the terminal is delivered as raw bytes (its original path
// is unavailable to the sandboxed renderer on macOS — see webUtils.getPathForFile
// regressions in Electron 30-33). Stash the bytes under the app's own state dir
// and return the path so the terminal can insert it, mirroring how a native
// terminal inserts a dropped file's path.
ipcMain.handle("terminal:saveDroppedFile", async (_event, input: { name: string; bytes: Uint8Array }) => {
	const dir = path.join(app.getPath("userData"), "terminal-drops");
	await mkdir(dir, { recursive: true });
	const base = path.basename(input.name || "").replace(/[^\w.-]+/g, "_") || "dropped";
	const target = path.join(dir, `${Date.now()}-${base}`);
	await writeFile(target, Buffer.from(input.bytes));
	return target;
});

ipcMain.handle("appState:getMigration", async (): Promise<MigrationState> => {
	const runFile = runFilePath();
	if (!runFile) return { status: "pending" };
	return readMigrationState(path.dirname(runFile));
});
ipcMain.handle("appState:setMigration", async (_event, migration: MigrationState) => {
	const runFile = runFilePath();
	if (!runFile) return;
	await updateMigration({ stateDir: path.dirname(runFile), migration, now: () => new Date() });
});
// Read at module load, before this launch writes the marker or starts the
// daemon (which creates ao.db). Preload asks for it synchronously so a first
// run's first frame is the onboarding, not the startup screen.
let firstRunLaunch = (() => {
	const runFile = runFilePath();
	try {
		return runFile ? readFirstRunLaunchSync(path.dirname(runFile), desktopDataDir) : false;
	} catch {
		return false;
	}
})();
ipcMain.on("appState:firstRunLaunch", (event) => {
	event.returnValue = firstRunLaunch;
});
ipcMain.on("appState:sideBySide", (event) => {
	event.returnValue = !cliShadowEnabled(process.env, app.isPackaged);
});
ipcMain.on("appState:localOnly", (event) => {
	event.returnValue = localOnly;
});
ipcMain.handle("appState:getFirstRunProjectPrompt", async (): Promise<"pending" | "seen"> => {
	const runFile = runFilePath();
	return runFile ? readFirstRunProjectPrompt(path.dirname(runFile)) : "seen";
});
ipcMain.handle("appState:getExperimentCohort", async (): Promise<number | null> => {
	return (await loadOrAssignExperimentCohort(desktopDataDir)) ?? null;
});
ipcMain.handle("appState:claimFirstRunExperimentExposure", async (): Promise<boolean> => {
	const runFile = runFilePath();
	return runFile ? claimFirstRunExperimentExposure(path.dirname(runFile)) : false;
});
ipcMain.handle("appState:markFirstRunProjectPromptSeen", async () => {
	firstRunLaunch = false;
	const runFile = runFilePath();
	if (!runFile) return;
	await markFirstRunProjectPromptSeen(path.dirname(runFile));
});

ipcMain.handle("updateSettings:get", async (): Promise<UpdateSettings> => {
	const runFile = runFilePath();
	if (!runFile) return { enabled: false, channel: "latest", nightlyAck: false, feature: null, macDifferentialUpdates: false };
	return readUpdateSettings(path.dirname(runFile));
});
ipcMain.handle("updateSettings:set", async (_event, settings: UpdateSettings) => {
	const runFile = runFilePath();
	if (!runFile) return;
	await setUpdateSettings(path.dirname(runFile), settings);
});
ipcMain.handle("updateSettings:setMacDifferentialUpdates", async (_event, enabled: unknown) => {
	if (typeof enabled !== "boolean") return;
	const runFile = runFilePath();
	if (!runFile) return;
	await setMacDifferentialUpdates(path.dirname(runFile), enabled);
});

ipcMain.handle("uiSettings:get", async (): Promise<UiSettings> => {
	const runFile = runFilePath();
	if (!runFile) return { ...DEFAULT_UI_SETTINGS };
	return readUiSettings(path.dirname(runFile));
});
	ipcMain.handle("uiSettings:set", async (_event, settings: Partial<UiSettings>): Promise<UiSettings> => {
		const runFile = runFilePath();
	const result = !runFile ? coerceUiSettings(settings) : await writeUiSettings(path.dirname(runFile), settings);
	trayController?.setLocale(result.locale);
	cachedUiLocale = result.locale;
	notificationsEnabled = result.notificationsEnabled;
	soundNotificationsEnabled = result.soundNotificationsEnabled;
	terminalShellPreference = result.terminalShell;
	shellEnvPromise = null;
	cachedShellEnv = null;
	return result;
	});

ipcMain.handle("keybindings:get", (): KeybindingOverrides => keybindingOverrides);
ipcMain.handle("keybindings:set", async (_event, overrides: KeybindingOverrides): Promise<KeybindingOverrides> => {
	const runFile = runFilePath();
	if (!runFile) return keybindingOverrides;
	keybindingOverrides = await writeKeybindingOverrides(path.dirname(runFile), overrides);
	// Menu items show the user's own bindings.
	if (process.platform === "darwin" && getShellWebContents()) installMacAppMenu();
	trayController?.refreshMenu();
	return keybindingOverrides;
});
ipcMain.handle("keybindings:setRecording", (event, active: unknown): void => {
	if (event.sender !== getShellWebContents() || typeof active !== "boolean") return;
	keybindingRecordingActive = active;
});

ipcMain.handle("featureBuilds:list", () => listFeatureBuilds());
ipcMain.handle("featureBuilds:getActive", () => getActiveFeatureBuild());

ipcMain.handle("updates:getStatus", (): UpdateStatus => getUpdateStatus());
ipcMain.handle("updates:check", async (_event, options?: UpdateCheckOptions) => {
	const runFile = runFilePath();
	if (!runFile) return;
	await checkForUpdatesNow(path.dirname(runFile), options);
});
ipcMain.handle("updates:returnHome", async (_event, requestId?: string) => {
	const runFile = runFilePath();
	if (!runFile) return;
	await returnToHome(path.dirname(runFile), requestId);
});
ipcMain.handle("updates:download", async (_event, requestId?: string) => {
	await downloadUpdateNow(requestId);
});
ipcMain.handle("updates:install", (_event, confirmedVersion?: string) => quitAndInstallUpdate(confirmedVersion));
// Retry after a failed macOS preparation: Squirrel can't reset a stalled staging
// in-process, so restart AO like a manual quit-and-reopen. install-on-quit is
// already off on the failed path, so quitting can't apply a half-prepared build.
ipcMain.handle("updates:relaunch", () => {
	recordUpdateDiagnostic("retry-relaunch-requested");
	relaunchApp();
});
function relaunchApp(): void {
	exitFeedbackGate.bypass();
	preserveAgentsOnQuit = true;
	app.relaunch();
	desktopQuit.quitCompletely();
}

// Whether THIS boot is a post-update relaunch, so the startup loader can show
// "Updating / Restarting" copy instead of the normal "Connecting" phrases. The
// marker is written on the quitAndInstall path (auto-updater.ts) on every OS and
// consumed exactly once here; a corrupt/stale/mismatched marker reads as false
// (see consumeUpdateRelaunchFlag). Cached so every renderer that asks during the
// same boot gets the same answer and the marker is deleted only once.
let postUpdateRelaunchPromise: Promise<boolean> | undefined;
function detectPostUpdateRelaunch(): Promise<boolean> {
	if (!postUpdateRelaunchPromise) {
		const runFile = runFilePath();
		postUpdateRelaunchPromise =
			app.isPackaged && runFile
				? consumeUpdateRelaunchFlag({ stateDir: path.dirname(runFile), version: app.getVersion() }).catch(() => false)
				: Promise.resolve(false);
	}
	return postUpdateRelaunchPromise;
}
ipcMain.handle("updates:isPostUpdateRelaunch", () => detectPostUpdateRelaunch());

function cancelDockBounce(): void {
	if (pendingBounce === null) return;
	const { id } = pendingBounce;
	pendingBounce = null;
	app.dock?.cancelBounce(id);
}

// One OS toast per tag (a cloud session's mention): a newer one replaces it.
const taggedToasts = createTaggedToasts<ElectronNotification>();

ipcMain.handle(
	"notifications:show",
	(_event, notification: { id: string; title: string; body?: string; type?: string; watched?: boolean; tag?: string; alertWhenFocused?: boolean }): NotificationShowResult => {
		const none: NotificationShowResult = { toasted: false, heldOut: false };
		if (!notification.id || !mainWindow || !allowedWhileNotificationsOff(notification.type, notificationsEnabled)) return none;
		// "Already looking" = the window has focus, or the renderer reports the
		// prompt itself is on screen (`watched`). Visual signals are skipped then.
		// A cloud mention or aside reply, or any notification with the revamp
		// preview on, alerts even while the window has focus (`alertWhenFocused`).
		const looking = alreadyLooking(mainWindow.isFocused(), notification);
		// Holdout (off for every type): a held-out install gets no toast, sound
		// or bounce, only the in-app row. Decided where a toast would show.
		const wouldToast = (!looking || showsWhileLooking(notification.type)) && shouldToast(notification, ElectronNotification.isSupported());
		if (wouldToast && notificationHeldOut(notification.type, lastTelemetryBootstrap?.experimentCohort)) return { toasted: false, heldOut: true };
		// On Linux the sound ignores that guess: Wayland gives apps no reliable
		// visibility, so a window parked on another workspace still reports
		// focused/visible and would otherwise stay silent. macOS and Windows
		// report focus accurately and keep the quieter behaviour.
		const playsSound =
			shouldSignalAttention(notification.type) &&
			soundNotificationsEnabled &&
			(process.platform === "linux" || !looking);
		if (playsSound) playNotificationSound();
		if (looking && !showsWhileLooking(notification.type)) return none;
		// OS toast: a native banner the user can click to jump straight back to the
		// session. Fires for every backend notification type (see shouldToast), so a
		// new type in notification.go never silently loses its toast.
		if (shouldToast(notification, ElectronNotification.isSupported())) {
			const toast = new ElectronNotification({
				title: notification.title,
				body: notification.body,
				// Mute the OS chime when our sound replaces it or the user turned
				// sound notifications off. Honoured on macOS/Windows only; Linux
				// notification daemons ignore it (see toastSilent).
				silent: toastSilent(process.platform, soundNotificationsEnabled, playsSound),
				// AO logo as the notification icon on Windows/Linux. Omitted on macOS,
				// where a custom icon renders only as a redundant right-side content image —
				// macOS uses the app-bundle icon (the AO logo in a packaged build) as the
				// single main icon.
				icon: process.platform === "darwin" ? undefined : windowIconPath(),
			});
			toast.on("click", () => {
				taggedToasts.forget(notification.tag, toast);
				if (!mainWindow) return;
				if (mainWindow.isMinimized()) mainWindow.restore();
				mainWindow.show();
				mainWindow.focus();
				getShellWebContents()?.send("notifications:click", notification.id);
			});
			toast.on("close", () => taggedToasts.forget(notification.tag, toast));
			taggedToasts.show(notification.tag, toast);
			toast.show();
		}
		const result: NotificationShowResult = { toasted: wouldToast, heldOut: false };

		// Dock (macOS) / taskbar (Windows/Linux) attention signal. On macOS every
		// notification bounces the dock — urgency is carried by the bounce type,
		// so a merged PR bounces once while a blocked agent keeps bouncing. On
		// Windows/Linux only the actionable types flash (see
		// shouldSignalAttention), preserving the pre-existing behavior there.
		if (process.platform === "darwin" && app.dock) {
			// A pending critical bounce (agent blocked on the user) is never
			// replaced: a later informational notification must not downgrade it
			// to a one-shot bounce.
			if (shouldReplaceBounce(pendingBounce)) {
				// A focus listener from an earlier un-cancelled bounce still works for
				// the new id, so only attach one at a time.
				const hadPendingBounce = pendingBounce !== null;
				cancelDockBounce();
				const bounceType = dockBounceType(notification.type);
				const id = app.dock.bounce(bounceType);
				if (typeof id === "number" && id >= 0) {
					pendingBounce = { id, critical: bounceType === "critical" };
					if (!hadPendingBounce) mainWindow.once("focus", cancelDockBounce);
				}
			}
		} else if ((process.platform === "win32" || process.platform === "linux") && shouldSignalAttention(notification.type)) {
			if (!isFlashing) {
				isFlashing = true;
				const flashingWindow = mainWindow;
				flashingWindow.flashFrame(true);
				const stopFlashing = () => {
					isFlashing = false;
					flashingWindow.removeListener("focus", stopFlashing);
					flashingWindow.removeListener("closed", stopFlashing);
					if (!flashingWindow.isDestroyed()) flashingWindow.flashFrame(false);
				};
				flashingWindow.once("focus", stopFlashing);
				flashingWindow.once("closed", stopFlashing);
			}
		}
		return result;
	},
);

// The renderer could not decode or start the bundled sound. Beep so the
// notification still makes a sound where the OS beep works at all.
// The shell reports the first frame that shows the workspace, which ends the
// launch. Logged once: a reload reports the frame again.
let launchTimingLogged = false;
ipcMain.on("app:sessionsShown", (event) => {
	if (event.sender !== getShellWebContents() || launchTimingLogged) return;
	launchTimingLogged = true;
	launchTiming.mark("sessionsShown");
	console.info(launchTiming.line());
	if (wrappedStats) setTimeout(() => wrappedStats.warm(), 10_000).unref();
});

ipcMain.on("notifications:soundFailed", (event) => {
	if (event.sender !== getShellWebContents()) return;
	shell.beep();
});

// Dev-only: force attention signal regardless of window focus (for testing)
if (!app.isPackaged) {
	ipcMain.handle("notifications:devBounce", () => {
		if (!mainWindow) return;
		if (process.platform === "darwin") {
			const id = app.dock?.bounce("critical");
			setTimeout(() => {
				if (id !== undefined) app.dock?.cancelBounce(id);
			}, 2000);
		} else if (process.platform === "win32" || process.platform === "linux") {
			mainWindow.flashFrame(true);
			setTimeout(() => {
				mainWindow?.flashFrame(false);
			}, 2000);
		}
		if (soundNotificationsEnabled) {
			playNotificationSound();
		}
	});
}

// Background throttling slows a hidden window's timers to about once a minute.
// While other computers may use this one, the renderer polls who is using it
// and must alert at once, so it turns throttling off for its own window only,
// and back on when sharing is off.
ipcMain.handle("notifications:keepAlertingInBackground", (event, enabled: boolean) => {
	if (event.sender.isDestroyed()) return;
	event.sender.setBackgroundThrottling(enabled !== true);
});

ipcMain.handle("attention:get", () => desktopAttention?.attended() ?? false);

ipcMain.handle("notifications:setBadge", (_event, count: number) => {
	if (!mainWindow) return { error: "no mainWindow" };
	const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
	if (process.platform === "darwin") {
		const dock = app.dock;
		if (!dock) return { error: "no app.dock" };
		try {
			dock.setBadge(n > 0 ? String(n) : "");
		} catch (e) {
			return { error: String(e) };
		}
	} else if (process.platform === "win32") {
		if (n > 0) {
			// Pre-built red dot PNG overlay — indicates unread without needing Canvas.
			const badgeDataUrl =
				"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAN0lEQVR42mNgoAW4o6b2HxumSDNRhhDSjNcQYjVjNYRUzRiGjBpABQMojkaqJCSqJGWqZCZSAQASKE/UCaPI8AAAAABJRU5ErkJggg==";
			const icon = nativeImage.createFromDataURL(badgeDataUrl);
			mainWindow.setOverlayIcon(icon, `${n} unread`);
		} else {
			mainWindow.setOverlayIcon(null, "");
		}
	} else if (process.platform === "linux") {
		// setBadgeCount drives a numeric launcher badge on Unity only, and only
		// when the app ships a matching .desktop entry. Other Linux launchers
		// (KDE, GNOME) expose no equivalent API, so the call is a no-op there.
		// Surface the boolean result so the renderer can tell the badge was not
		// applied instead of assuming unconditional success.
		return { ok: app.setBadgeCount(n) };
	}
	return { ok: true };
});

ipcMain.on(TRAY_SET_ATTENTION_STATE_CHANNEL, (event, state) => trayLifecycle.handleSetAttentionState(event, state));

// The React shell has rendered its first frame (the startup loader counts), so
// the user can see Orchestrator again and the macOS update helper may exit.
// Loading the HTML or merely observing a new PID is not success.
ipcMain.on("updates:shellShown", (event) => {
	if (!app.isPackaged || process.platform !== "darwin" || event.sender !== getShellWebContents()) return;
	const runFile = runFilePath();
	if (!runFile) return;
	void acknowledgeMacUpdateRestart({
		stateDir: path.dirname(runFile),
		appPath: resolveBundlePath(),
		version: app.getVersion(),
	}).then((acknowledged) => {
		if (acknowledged) lifecycleLog("update_restart_acknowledged");
	});
});

ipcMain.on(TRAY_RENDERER_READY_CHANNEL, (event) => {
	trayLifecycle.handleRendererReady(event);

	if (pendingFolderPath && event.sender === getShellWebContents()) {
		event.sender.send(OPEN_FOLDER_PATH_CHANNEL, pendingFolderPath);
		pendingFolderPath = null;
	}

	if (pendingSessionDeepLink && event.sender === getShellWebContents()) {
		event.sender.send(OPEN_SESSION_DEEP_LINK_CHANNEL, pendingSessionDeepLink);
		pendingSessionDeepLink = null;
	}

	if (pendingSettingsSection && event.sender === getShellWebContents()) {
		event.sender.send(OPEN_SETTINGS_SHORTCUT_CHANNEL, pendingSettingsSection);
		pendingSettingsSection = null;
	}
});

// Cloud auth IPC — cloud:getSession, cloud:signIn, cloud:signOut.
// Data dir resolves to AO_DATA_DIR when set, else ~/.ao (prod) or ~/.ao/dev
// (dev), so instances with their own data dir keep their own sign-in.
function cloudDataDir(): string {
	return resolveCloudAuthDir(process.env, os.homedir(), desktopLaunchWorkingDirectory, !isDev);
}

// The control plane the daemon is configured for, the only server the AO
// Cloud token is sent to (the renderer reads the same value from the daemon).
const cloudControlPlaneUrl = createControlPlaneUrlResolver(() =>
	daemonStatus.state === "ready" && daemonStatus.port
		? { baseUrl: `http://127.0.0.1:${daemonStatus.port}`, key: `${daemonStatus.port}:${daemonStatus.pid ?? ""}` }
		: null);

// Cloud sessions' agent browsers, served to the Browser panel's agent tabs.
const cloudAgentProxy = createCloudAgentProxy(cloudDataDir, cloudControlPlaneUrl);
// Cloud sessions' virtual desktops, served to the Cloud-only Desktop inspector tab.
// Only the app's renderer may use the desktop proxy (Origin and CORS).
const cloudDesktopProxy = createCloudDesktopProxy(cloudDataDir, cloudControlPlaneUrl, { rendererOrigin: rendererOriginOf(rendererUrl()) });

// A sign-in completed through the website's return page also hands over that
// visit's id (see CloudSignInContext). It waits here until the renderer takes
// it, once: on the notification below, or when it mounts. A sign-in link that
// starts the app arrives before any window listens (macOS sends open-url
// before ready, and elsewhere the window may still be loading), and a context
// sent then would be lost. A sign-out drops it.
const pendingCloudSignIn = createPendingCloudSignIn();

ipcMain.handle("cloud:takePendingSignIn", () => pendingCloudSignIn.take());

// The account this run last told the renderer about, to notice another one signing in.
let notifiedCloudUserId: string | undefined;

// Whether anything has bound the Cloud artifact previews to an account yet this run.
let artifactSnapshotsBound = false;

function bindArtifactSnapshotsToCloudAccount(userId: string | null): void {
	artifactSnapshotsBound = true;
	artifactSnapshotStore.bindCloudAccount(userId).catch((error) => {
		// The old files stay on record as another account's, so the next sign-in, or the next launch, tries again.
		console.warn("AO: could not delete the cached Cloud artifact previews", error);
	});
}

let signedOutNotified = false;
function notifyRenderersOfCloudSession(
	account: import("./shared/cloud-account").CloudAccount | null,
	signIn?: import("./shared/cloud-account").CloudSignInContext,
): void {
	pendingCloudSignIn.note(account, signIn);
	// Share URLs belong to the account that made them: they go when it signs
	// out or someone else signs in. The first notice of a run has no account
	// to compare with; the store itself never shows another account's (its
	// file names the owner), so one who signed in since the last run never sees them.
	if (!account || (notifiedCloudUserId !== undefined && account.user.id !== notifiedCloudUserId)) {
		void sessionShareUrls.clear().catch(() => undefined);
	}
	if (!account || account.user.id !== notifiedCloudUserId) {
		// Lent links use the account's saved hosts too.
		void refreshLentLinks();
		void remotesIpc.reconcileComputerUseTarget();
	}
	notifiedCloudUserId = account?.user.id;
	// The Cloud artifact previews on disk belong to one account: another one signing in, or this one
	// being lost (a sign-out, or a refresh that failed for good), clears them.
	bindArtifactSnapshotsToCloudAccount(account?.user.id ?? null);
	if (!account) {
		if (!signedOutNotified) void remoteRegistry.disconnectAll();
		void cloudAgentProxy.close();
		void cloudDesktopProxy.close();
	}
	signedOutNotified = !account;
	const contents = getShellWebContents();
	if (!contents || contents.isDestroyed()) return;
	contents.send("cloud:sessionChanged", account);
}

// Telemetry's Cloud binding is retired as part of sign-out itself, not only when
// the renderer later hands the sign-out to the daemon: the app can quit first,
// and a CLI-started daemon would then restore the departed account.
installCloudIPC(cloudDataDir, notifyRenderersOfCloudSession, async () => {
	// Cloud artifact previews cached on disk go with the account, before the app can quit.
	await artifactSnapshotStore.clearCloud().catch((error) => {
		console.warn("AO: could not delete the cached Cloud artifact previews", error);
	});
	await telemetryIdentity.signOut();
});

// Dev-only local (email/password) sign-in against a loopback Docker control
// plane running AO_CLOUD_LOCAL_AUTH. Gated to unpackaged/dev builds + loopback
// CP inside the handlers; a no-op surface for production/WorkOS users.
installCloudLocalAuthIPC(cloudDataDir, notifyRenderersOfCloudSession);

setCloudSignInStateListener((state) => {
	const contents = getShellWebContents();
	if (contents && !contents.isDestroyed()) contents.send("cloud:signInState", state);
});

ipcMain.handle("cloud:completeSignInLink", async (_event, text: unknown): Promise<CloudSignInLinkResult> => {
	const { result, signedIn } = await completeCloudSignInFromPaste(text, cloudDataDir());
	if (signedIn) notifyRenderersOfCloudSession(signedIn.account, signedIn.signIn);
	return result;
});

// While the paste prompt is open it shows a browser hand-off's failure itself, instead of a second dialog.
let signInLinkPrompt: { contents: Electron.WebContents; clear: () => void } | null = null;
ipcMain.on("cloud:signInLinkPromptOpen", (event, open: unknown) => {
	if (signInLinkPrompt && !signInLinkPrompt.contents.isDestroyed()) signInLinkPrompt.contents.off("did-finish-load", signInLinkPrompt.clear);
	signInLinkPrompt = null;
	if (open !== true) return;
	const contents = event.sender;
	const clear = () => {
		if (signInLinkPrompt?.contents === contents) signInLinkPrompt = null;
	};
	// A reloaded page has no prompt open.
	contents.once("did-finish-load", clear);
	signInLinkPrompt = { contents, clear };
});
function signInLinkPromptShowing(): boolean {
	return signInLinkPrompt !== null && !signInLinkPrompt.contents.isDestroyed();
}

// Cloud control-plane proxy IPC — cloudCp:request/openStream/closeStream.
// CP calls go through main so the WorkOS bearer token never reaches a renderer.
const cloudCpProxy = installCloudCpProxy(cloudDataDir, cloudControlPlaneUrl);

// A local folder added to a cloud workspace is uploaded from here, into the
// empty repository the control plane made for it, so the token stays in main.
const folderImportDir = path.join(desktopDataDir, "tmp", "folder-imports");
void clearFolderImports(folderImportDir).catch(() => undefined);
registerCloudFolderPushIpc(ipcMain, {
	controlPlaneUrl: cloudControlPlaneUrl,
	getToken: () => getCloudAccessToken(cloudDataDir()),
	tmpRoot: () => folderImportDir,
	env: () => daemonEnv(),
	homeDir: os.homedir(),
	// The data directory this app resolved (AO_DATA_DIR) and its Electron
	// profile: no folder inside or holding either is uploaded.
	appStateDirs: () => [desktopDataDir, app.getPath("userData")],
	ready: ensureShellEnv,
	trustedSender: (sender) => {
		const contents = sender as WebContents;
		return trustedShellWebContents.get(contents?.id) === contents;
	},
	chosenFolder: isChosenFolder,
});
registerCloudSigninsIpc(ipcMain, {
	readCookies: (sourceId, profileIds, signal) => {
		if (!browserProfileImporter) throw new AoError("BROWSER_IMPORT_UNAVAILABLE", "Browser import is unavailable.");
		return browserProfileImporter.readCookies(sourceId, profileIds, signal);
	},
	controlPlaneUrl: cloudControlPlaneUrl,
	getToken: () => getCloudAccessToken(cloudDataDir()),
	trustedSender: (sender) => {
		const contents = sender as WebContents;
		return trustedShellWebContents.get(contents?.id) === contents;
	},
});
// A moving session's artifact files are read and sent from here, so they are
// streamed from disk and the token stays in main.
registerCloudMoveArtifactsIpc(ipcMain, {
	controlPlaneUrl: cloudControlPlaneUrl,
	getCredential: () => getCloudCredential(cloudDataDir()),
	dataDir: resolvedDaemonDataDir,
	trustedSender: (sender) => {
		const contents = sender as WebContents;
		return trustedShellWebContents.get(contents?.id) === contents;
	},
});
ipcMain.handle("cloudCp:agentBrowserUrl", (_event, baseUrl: unknown, orgId: unknown, sessionId: unknown, startBrowser: unknown) =>
	cloudAgentProxy.agentBrowserUrl(baseUrl, orgId, sessionId, startBrowser));
ipcMain.handle("cloudCp:desktopEndpoint", (_event, baseUrl: unknown, orgId: unknown, sessionId: unknown) =>
	cloudDesktopProxy.desktopEndpoint(baseUrl, orgId, sessionId));

function focusCloudWindow(): void {
	const window = BaseWindow.getAllWindows()[0];
	if (!window) return;
	if (window.isMinimized()) window.restore();
	showWindow(window);
	window.focus();
}

// A shared session's link (ao-app://share/<code>, or ao-app://share/<orgId>/<token>
// from before codes) the renderer has not taken yet: one that arrived before
// the window was ready waits here. The renderer parses and checks it.
let pendingShareLink: string | undefined;

ipcMain.handle("remotes:takePendingAddLink", () => {
	const link = pendingRemoteHostAddLink;
	pendingRemoteHostAddLink = null;
	return link;
});

ipcMain.handle("cloud:takePendingShareLink", () => {
	const link = pendingShareLink;
	pendingShareLink = undefined;
	return link ?? null;
});

// Published artifacts' viewer URLs from ao-app://shared-artifact, already
// checked by parseSharedArtifactLink, kept in arrival order until the renderer
// takes them one by one. Bounded, so a flood of links cannot grow it forever.
const MAX_PENDING_SHARED_ARTIFACTS = 20;
const pendingSharedArtifacts: string[] = [];

ipcMain.handle("cloud:takePendingSharedArtifact", () => pendingSharedArtifacts.shift() ?? null);

// The renderer's fallback: openSharedArtifact accepts only a published
// artifact's page on a known viewer origin, and its window has no preload or
// credentials.
ipcMain.handle("cloud:openSharedArtifactWindow", (_event, viewerUrl: unknown) => {
	if (typeof viewerUrl === "string") openSharedArtifact(viewerUrl);
});

// Slack's answer to connecting a workspace (ao-app://slack), held until the
// renderer takes it. Any page can open that link, so one does not replace
// another, and only the renderer knows which was asked for.
const MAX_PENDING_SLACK_RETURNS = 5;
const pendingSlackReturns: SlackReturn[] = [];

ipcMain.handle("cloud:takePendingSlackReturn", () => pendingSlackReturns.shift() ?? null);

function isShareDeepLink(raw: string): boolean {
	try {
		const url = new URL(raw);
		return url.protocol === "ao-app:" && url.hostname === "share";
	} catch {
		return false;
	}
}

// ao://sessions/… links, from anywhere on the OS. The gate validates them,
// then they join the ao-app://sessions/… path in handleCloudDeepLinkAndFocus
// (queued until the shell is ready, resolved by the shell). A rejected link
// only says so.
async function handleSessionSchemeLink(raw: string): Promise<void> {
	const verdict = classifySessionDeepLink(raw);
	if (verdict.ok) {
		// macOS keeps running after its last window closes. Once startup has made a
		// window at least once, open a new one to take the link (queued until the
		// shell is ready); before that, startup's own window does.
		if (app.isReady() && windowRequestedAt > 0 && BaseWindow.getAllWindows().length === 0) {
			void createWindow().catch((error) => console.error("failed to recreate main window:", error));
		}
		await handleCloudDeepLinkAndFocus(verdict.url);
		return;
	}
	focusCloudWindow();
	await dialog.showMessageBox({
		type: "error",
		title: "Can't open AO link",
		message: verdict.reason === "malformed" ? "This AO link is malformed." : "This AO link points to something AO can't open.",
	});
}

async function handleCloudDeepLinkAndFocus(url: string): Promise<void> {
	// A published artifact's "Open on orchestrator": the Artifacts page opens it,
	// or hands it back to openSharedArtifact's isolated window when it cannot.
	// Only a page on a known viewer: any other site is not an Orchestrator artifact.
	const artifact = parseSharedArtifactLink(url, SHARED_ARTIFACT_VIEWER_ORIGINS);
	if (artifact) {
		await app.whenReady();
		if (getShellWebContents()) {
			// Focused by name: a shared-artifact window left open would otherwise
			// be the first window and take focus. A shell still loading shows
			// itself once ready, so it is left hidden until then.
			if (!mainWindow || !windowsAwaitingFirstShow.has(mainWindow)) focusMainWindow();
		} else if (windowRequestedAt > 0) {
			// A replacement shell shows itself, and so takes focus, once its
			// renderer has loaded (showWhenRendererLoaded).
			try {
				await createWindow();
			} catch (error) {
				// With no shell to take it, the link opens in its own window.
				console.error("AO: could not reopen the window for a shared artifact", error);
				openSharedArtifact(artifact);
				return;
			}
		}
		// Held until the renderer takes it: a page that has loaded may not have
		// subscribed yet, so the send only tells a listening host to take it now.
		if (!pendingSharedArtifacts.includes(artifact)) {
			// Past the bound, a new link opens in its own window rather than being lost.
			if (pendingSharedArtifacts.length >= MAX_PENDING_SHARED_ARTIFACTS) {
				openSharedArtifact(artifact);
				return;
			}
			pendingSharedArtifacts.push(artifact);
		}
		const contents = getShellWebContents();
		if (contents && !contents.isDestroyed() && !contents.isLoading()) contents.send("cloud:openSharedArtifact", artifact);
		return;
	}
	const remoteHost = classifyRemoteHostLink(url);
	if (remoteHost && !remoteHost.ok) {
		console.warn("AO: ignored a malformed remote-hosts link");
		return;
	}
	// macOS keeps the app (and tray) alive after the close button —
	// window-all-closed does not quit — and a link clicked then fires open-url
	// without activate, so nothing else recreates the shell. Hidden utility
	// windows can linger, so the window list is not the test: recreate when
	// there is no shell to deliver to. The queued links below flush once its
	// fresh shell mounts. Windows and Linux with the tray stay alive the same way.
	// Before startup's own window, leave it to startup so only one shell opens.
	if (!getShellWebContents() && windowRequestedAt > 0) void createWindow();
	focusCloudWindow();
	// A shared cloud session: the renderer redeems it and opens the session.
	if (isShareDeepLink(url)) {
		const contents = getShellWebContents();
		if (contents && !contents.isDestroyed() && !contents.isLoading()) contents.send("cloud:openShareLink", url);
		else pendingShareLink = url;
		return;
	}
	if (isSlackDeepLink(url)) {
		const answer = parseSlackReturnLink(url);
		if (!answer) return;
		pendingSlackReturns.push(answer);
		if (pendingSlackReturns.length > MAX_PENDING_SLACK_RETURNS) pendingSlackReturns.shift();
		const contents = getShellWebContents();
		if (contents && !contents.isDestroyed()) contents.send("cloud:slackReturn");
		return;
	}
	// Stripe Checkout and the Customer Portal return here (via the control
	// plane's /billing/return page): open Settings on Billing, which re-reads
	// the plan when it mounts. Queue while the shell is missing or still
	// loading — flushed on renderer ready like the other pending links.
	if (isBillingDeepLink(url)) {
		pendingRemoteHostAddLink = null;
		const contents = getShellWebContents();
		if (contents && !contents.isDestroyed() && !contents.isLoading()) {
			pendingSettingsSection = null;
			contents.send(OPEN_SETTINGS_SHORTCUT_CHANNEL, "billing");
		} else {
			pendingSettingsSection = "billing";
		}
		return;
	}
	if (remoteHost) {
		pendingRemoteHostAddLink = remoteHost.link;
		const contents = getShellWebContents();
		if (contents && !contents.isDestroyed() && !contents.isLoading()) {
			pendingSettingsSection = null;
			contents.send(OPEN_SETTINGS_SHORTCUT_CHANNEL, "remoteHosts");
			contents.send("remotes:addLink");
		} else {
			pendingSettingsSection = "remoteHosts";
		}
		return;
	}
	// ao-app://sessions/… from external tools: forward the canonical URL to the
	// shell, which re-reads it as its in-app ao:// form and resolves it against
	// its workspace lists with the same session-links path as ao:// links
	// (navigate, toast when the session is gone). The canonical form lowercases
	// the scheme and strips query/hash/trailing slashes the ao:// parser would
	// reject. Queue it while the renderer is still mounting (cold start) —
	// flushed on renderer ready, same handshake as pendingFolderPath below.
	const normalized = normalizeSessionDeepLink(url) ?? normalizeProjectDeepLink(url);
	if (normalized) {
		const contents = getShellWebContents()?.isDestroyed() ? null : getShellWebContents();
		// The newest link wins: one queued for the readiness handshake is stale
		// once a newer link arrives, so clear it here either way. Dropping it on
		// the direct-send path keeps the handshake from navigating the stale
		// link after this one; replacing it on the queue path keeps the newest
		// click last.
		pendingSessionDeepLink = null;
		if (contents && !contents.isLoading()) {
			contents.send(OPEN_SESSION_DEEP_LINK_CHANNEL, normalized);
		} else {
			pendingSessionDeepLink = normalized;
		}
		return;
	}
	try {
		const result = await handleCloudDeepLink(url, cloudDataDir());
		if (!result) return;
		notifyRenderersOfCloudSession(result.account, result.signIn);
	} catch (error) {
		console.error("WorkOS callback failed:", error);
		if (!signInLinkPromptShowing()) await showCloudSignInFailure(error);
	}
}

function isBillingDeepLink(raw: string): boolean {
	try {
		const url = new URL(raw);
		return url.protocol === "ao-app:" && url.hostname === "billing";
	} catch {
		return false;
	}
}

// macOS: the OS sends the ao-app:// URL via the open-url event when the app is
// already running. If the app is not running, the URL is passed in process.argv
// on first launch (handled in app.whenReady below).
app.on("open-url", (event, url) => {
	event.preventDefault();
	if (/^ao:\/\//i.test(url)) {
		void handleSessionSchemeLink(url);
		return;
	}
	void handleCloudDeepLinkAndFocus(url);
});

app.on("second-instance", (_event, argv) => {
	const sessionLinkArg = findSessionDeepLinkArg(argv);
	if (sessionLinkArg) {
		void handleSessionSchemeLink(sessionLinkArg);
		return;
	}
	const deepLink = argv.find((value) => value.startsWith("ao-app://"));
	if (deepLink) {
		void handleCloudDeepLinkAndFocus(deepLink);
		return;
	}
	// A folder dropped on the taskbar icon/shortcut while already running.
	// Usually the renderer is already mounted and listening, so send directly
	// — but this can still fire while the first instance is early in
	// app.whenReady() or creating its window, before any shell WebContents
	// exists. Fall back to the same pendingFolderPath queue the cold-start
	// path uses rather than silently dropping it.
	const folderPath = parseOpenFolderPathArg(argv);
	if (folderPath) {
		if (!mainWindow) {
			pendingFolderPath = folderPath;
			if (windowRequestedAt > 0) focusMainWindow();
			return;
		}
		const window = BaseWindow.getAllWindows()[0];
		if (window) {
			if (window.isMinimized()) window.restore();
			showWindow(window);
			window.focus();
		}
		const contents = getShellWebContents();
		if (contents) {
			contents.send(OPEN_FOLDER_PATH_CHANNEL, folderPath);
		} else {
			pendingFolderPath = folderPath;
		}
		return;
	}
	if (!mainWindow) {
		// Before startup's own window, leave it to startup so only one shell opens.
		if (windowRequestedAt > 0) focusMainWindow();
		return;
	}
	const window = BaseWindow.getAllWindows()[0];
	if (!window) return;
	if (window.isMinimized()) window.restore();
	showWindow(window);
	window.focus();
});
// (see forge.config.ts publishers). In dev there is no feed, so it is skipped.
// A live updater additionally requires a signed + notarized build — see
// frontend/docs/desktop-release.md.
function initAutoUpdates(): void {
	if (!app.isPackaged) return;
	const runFile = runFilePath();
	if (!runFile) return;
	const stateDir = path.dirname(runFile);
	// Route update pushes at the shell WebContents, the same target daemon status
	// uses. The shell is a BaseWindow + WebContentsView (#3750), which
	// BrowserWindow.getAllWindows() does not return, so the updater cannot find
	// the renderer on its own. Resolved lazily so a recreated window still gets
	// pushes.
	setRendererSink(() => getShellWebContents());
	void ensureUpdatePrefs(stateDir).then(() => startAutoUpdates(stateDir));
}

// Resolve the bundle path `ao start` will later `open` and stat as a usable app.
// On macOS process.execPath is .../Agent Orchestrator.app/Contents/MacOS/<exe>;
// the thing `ao start` opens is the enclosing `.app` directory, so walk up three
// levels (MacOS -> Contents -> .app). app.getAppPath() is WRONG here: it returns
// the app.asar archive path inside the bundle, not the bundle itself.
// On win32/linux there is no .app wrapper, so record execPath; a richer
// resolveApp() for those platforms lands in T6/T7.
function resolveBundlePath(): string {
	if (process.platform === "darwin") {
		return path.resolve(process.execPath, "..", "..", "..");
	}
	// An AppImage's executable sits in a mount that changes every launch; the .AppImage file is stable.
	const appImage = process.platform === "linux" ? runningAppImagePath(process.env, process.execPath) : null;
	return appImage ?? process.execPath;
}

// `ao start` opens the app with `--installed-via=<value>` so the app can record
// how it arrived on first marker creation. Parse it out of argv; absent => the
// marker defaults installSource to "unknown".
function parseInstalledVia(argv: string[]): string | undefined {
	const flag = argv.find((a) => a.startsWith("--installed-via="));
	return flag ? flag.slice("--installed-via=".length) : undefined;
}

// Write ~/.ao/app-state.json so `ao start`'s resolveApp() can find this bundle
// (spec §7.1). The app is the sole writer (invariant 3) and writes every launch.
// A failure here must NOT block startup, so the caller wraps this in try/catch;
// we still surface it via the log.
async function writeAppStateOnLaunch(): Promise<void> {
	// Reuse the same ~/.ao resolution as running.json; the marker lives beside it
	// (the Go side computes its dir as dirname(RunFilePath)). runFilePath() returns
	// null only when the home dir is unresolvable, in which case we cannot place
	// the marker; the caller's try/catch logs it.
	const runFile = runFilePath();
	if (!runFile) {
		throw new Error("cannot resolve ~/.ao run-file path; skipping app-state marker");
	}
	const stateDir = path.dirname(runFile);
	await writeAppStateMarker({
		stateDir,
		updateRestartProtocol: 1,
		appPath: resolveBundlePath(),
		version: app.getVersion(),
		installedVia: parseInstalledVia(process.argv),
		detectedInstallSource: detectInstallSource({
			platform: process.platform,
			isPackaged: app.isPackaged,
			execPath: process.execPath,
			env: process.env,
			exists: existsSync,
		}),
		now: () => new Date(),
	});
}

void app.whenReady().then(async () => {
	applyUserAgentFallback(app);
	launchTiming.mark("appReady");
	// Memory and CPU for ao.usage.ui_performance. getAppMetrics is cheap; the
	// renderer reads the kept peaks and average when its window flushes. Nothing
	// is kept during an analytics opt-out; the first sample after it only sets
	// the CPU baseline, so the average leaves the opt-out out.
	const sampleResources = () => {
		if (telemetryIdentity.isOptedOut()) resourceSampler.clear();
		else resourceSampler.sample();
	};
	sampleResources();
	setInterval(sampleResources, 10 * 60_000).unref();
	if (process.platform === "darwin") {
		const poolSize = Math.min(Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? "", 10) || 4, 1024);
		const wakePoolThreads = () => {
			let pending = poolSize;
			for (let i = 0; i < poolSize; i++) {
				pbkdf2("", "", 6000, 32, "sha256", () => {
					if (--pending === 0) setTimeout(wakePoolThreads, 60_000).unref();
				});
			}
		};
		setTimeout(wakePoolThreads, 60_000).unref();
	}
	// Before any browser partition exists; both run in the background.
	void sweepTemporaryBrowserPartitions(app.getPath("userData")).then(({ removed, failed }) => {
		if (removed || failed) console.info(`browser storage: removed ${removed} leftover temporary profiles${failed ? `, ${failed} failed` : ""}`);
	});
	void purgeRootCachesOnce(session.defaultSession, app.getPath("userData")).catch((error: unknown) => {
		console.warn("browser storage: root cache purge failed; retrying next launch:", error);
	});
	desktopAttention = createDesktopAttention({
		getWindow: () => mainWindow,
		powerMonitor,
		onChange: (attended) => getShellWebContents()?.send("attention:changed", attended),
	});
	powerMonitor.on("suspend", () => recordUpdateDiagnostic("power-suspend"));
	powerMonitor.on("resume", () => recordUpdateDiagnostic("power-resume"));
	// Nothing says when secure storage comes back (a keychain unlocked, say), so
	// a Cloud sign-in waiting on it is checked again when the person returns.
	powerMonitor.on("unlock-screen", () => recheckSavedSignIn(cloudDataDir()));
	app.on("browser-window-focus", () => recheckSavedSignIn(cloudDataDir()));
	void refreshGitHubOwners();
	const authority = new TelemetryPolicyAuthority({ dataDir: desktopDataDir, packagedDefault: app.isPackaged, platform: process.platform });
	let telemetryRetryTimer: ReturnType<typeof setInterval> | null = null;
	const syncTelemetryRetryTimer = (view: TelemetryPolicyView) => {
		const retryable = telemetryPolicyRetryable(view);
		if (retryable && !telemetryRetryTimer) {
			telemetryRetryTimer = setInterval(() => {
				if (!telemetryPolicyRetryable(policyController.snapshot())) {
					if (telemetryRetryTimer) {
						clearInterval(telemetryRetryTimer);
						telemetryRetryTimer = null;
					}
					return;
				}
				void policyController.retryPendingCleanup();
			}, 1_000);
			telemetryRetryTimer.unref();
		} else if (!retryable && telemetryRetryTimer) {
			clearInterval(telemetryRetryTimer);
			telemetryRetryTimer = null;
		}
	};
	const policyController = new DesktopTelemetryController({
		authority,
		environmentAllowsEvents: rendererTelemetryEnabled(telemetryEnv, app.isPackaged),
		transportFactory: () => initMainSentry(app.getVersion(), desktopDataDir, app.getPath("userData"), isDev),
		clearTransportCache: () => clearMainSentryCache(app.getPath("userData")),
		clearRendererQueues: clearRendererTelemetryQueues,
		broadcast: (view) => {
			syncTelemetryRetryTimer(view);
			for (const shellContents of trustedShellWebContents.values()) if (!shellContents.isDestroyed()) shellContents.send(TELEMETRY_POLICY_CHANGED_CHANNEL, view);
		},
	});
	telemetryPolicyController = policyController;
	telemetryPolicyReady = policyController.initialize()
		.catch((error) => { console.error("telemetry policy bootstrap failed; reporting remains disabled:", error); })
		.then(() => {
			setMainErrorSink((capture) => { policyController.captureMain(capture); });
			syncTelemetryRetryTimer(policyController.snapshot());
		});
	// Capture install provenance BEFORE relocation. moveToApplicationsFolder()
	// relaunches from /Applications WITHOUT forwarding our --installed-via arg, and
	// code past a successful move never runs in this instance, so a post-move-only
	// write would record installSource="unknown" and the sticky logic in
	// writeAppStateMarker would then lock it there forever. Writing now (only when
	// the arg is present, i.e. the npm-bootstrap launch) persists the source so the
	// post-move instance preserves it while refreshing appPath to /Applications.
	if (parseInstalledVia(process.argv)) {
		try {
			await writeAppStateOnLaunch();
		} catch (err) {
			console.error("failed to write pre-relocation app-state marker:", err);
		}
	}

	if (process.platform === "darwin" && app.isPackaged) {
		const bundlePath = resolveBundlePath();
		const action = decideRelocation({
			inApplicationsFolder: app.isInApplicationsFolder(),
			runningVersion: app.getVersion(),
			...inspectInstalledBundle(bundlePath),
		});
		if (action === "handoff") {
			// A stale copy (the original download, a mounted dmg) launching while a
			// newer build sits in /Applications. Relocating here would trash that
			// build and pin the user to this bundle's version forever, so open the
			// install and quit instead. Return before the marker write below: the
			// instance we just launched records the path and version.
			const installed = installedBundlePath(bundlePath);
			console.info(`newer install at ${installed}; handing off and quitting`);
			await shell.openPath(installed);
			exitFeedbackGate.bypass();
			app.quit();
			return;
		}
		if (action === "relocate") {
			try {
				// On success this restarts the app from /Applications, so code past
				// here only runs when no move happened (already there, or declined).
				app.moveToApplicationsFolder();
			} catch (err) {
				console.error("relocation to Applications failed:", err);
			}
		}
	}

	// Refresh the marker post-relocation so appPath records the final bundle path;
	// the sticky installSource preserves the value captured above. Non-fatal and
	// independent of window creation, so run in the background.
	const appStateWritten = writeAppStateOnLaunch().catch((err) => {
		console.error("failed to write app-state marker:", err);
	});
	if (cliShadowEnabled(process.env, app.isPackaged) && (process.platform !== "darwin" || app.isInApplicationsFolder())) {
		void appStateWritten
			.then(ensureShellEnv)
			.then(retryFailedEarlyShellEnvProbe)
			.then(() => linkCliOnFirstLaunch(cachedShellEnv?.PATH))
			.then((result) => {
				if (result) console.log(result.ok ? `AO: first launch linked ao at ${result.linkPath}` : `AO: first launch did not link ao: ${result.message}`);
			})
			.catch((err) => console.error("AO: first launch ao link failed:", err));
	}

	const keybindingRunFile = runFilePath();
	const settingsDir = keybindingRunFile ? path.dirname(keybindingRunFile) : null;
	const [loadedKeybindings, initialUiSettings] = await Promise.all([
		settingsDir ? readKeybindingOverrides(settingsDir) : Promise.resolve<KeybindingOverrides>({}),
		settingsDir ? readUiSettings(settingsDir) : Promise.resolve({ ...DEFAULT_UI_SETTINGS }),
	]);
	keybindingOverrides = loadedKeybindings;
	cachedUiLocale = initialUiSettings.locale;

	registerRendererProtocol();
	// Frames in the shell show pages the app didn't make, such as other people's shared pages:
	// one may save a file when clicked, but not start downloads on its own.
	installShellDownloadGuard(session.defaultSession, [
		RENDERER_ORIGIN,
		...(typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== "undefined" && MAIN_WINDOW_VITE_DEV_SERVER_URL ? [new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin] : []),
	]);
	// A dev build's renderer is http://localhost, which Cloud file hosts refuse to frame; see dev-frame-ancestors.
	if (!app.isPackaged && typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== "undefined" && MAIN_WINDOW_VITE_DEV_SERVER_URL) {
		installDevRendererFraming(session.defaultSession, MAIN_WINDOW_VITE_DEV_SERVER_URL);
	}
	registerArtifactSnapshotProtocol({ protocol, store: artifactSnapshotStore });
	registerLocalFileProtocol({
		protocol,
		store: localFileService,
		allowedOrigins: !app.isPackaged && typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== "undefined" && MAIN_WINDOW_VITE_DEV_SERVER_URL
			? [MAIN_WINDOW_VITE_DEV_SERVER_URL]
			: [],
	});
	// Which account owns the cached Cloud previews from the last run, so a different or lost one clears them
	// even if the app quit before it could.
	// A sign-in hidden by a secure storage outage is not a lost one: leave the previews, and let the
	// session notice that shows it again bind them. Nor is a login file that could not be read: that read
	// is tried again, backing off, until one answers or something else (a session notice, a sign-in) binds
	// them first. Until then the previews stay on disk, unbound, and cards render live.
	const bindArtifactSnapshotsAtStartup = (attempt: number): void => {
		void getCloudSessionCached(cloudDataDir()).then(
			(account) => {
				if (artifactSnapshotsBound) return;
				if (account || !isSavedSignInHidden(cloudDataDir())) bindArtifactSnapshotsToCloudAccount(account?.user.id ?? null);
			},
			() => {
				if (artifactSnapshotsBound) return;
				setTimeout(() => {
					if (!artifactSnapshotsBound) bindArtifactSnapshotsAtStartup(attempt + 1);
				}, Math.min(1_000 * 2 ** attempt, 30_000)).unref();
			},
		);
	};
	bindArtifactSnapshotsAtStartup(0);
	applyRuntimeAppIcon();
	// Dev only: a signal quits fully instead of hiding to the tray. Before ready, Electron's own handlers would win.
	if (!app.isPackaged) {
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => desktopQuit.quitCompletely());
	}
	notificationsEnabled = initialUiSettings.notificationsEnabled;
	soundNotificationsEnabled = initialUiSettings.soundNotificationsEnabled;
	terminalShellPreference = initialUiSettings.terminalShell;
	if (browserQuitRequested) return;
	let awakeTray: ReturnType<typeof createAwakeTrayMonitor> | undefined;
	if (isTrayEnabled(process.platform)) {
		trayController = createTrayController({
			focusWindow: focusMainWindow,
			openOrchestrator: trayLifecycle.openOrchestrator,
			openSettings: trayLifecycle.openSettings,
			settingsAccelerator: () => {
				const binding = effectiveShortcutBindings("open-settings", process.platform === "darwin", keybindingOverrides)[0];
				return binding ? shortcutBindingAccelerator(binding) : undefined;
			},
			setStayAwake: (on) => void awakeTray?.setOn(on),
			quitCompletely: () => {
				quitTelemetry.begin("tray_quit_completely");
				desktopQuit.quitCompletely();
			},
			locale: initialUiSettings.locale,
			iconPath: process.platform === "darwin" ? undefined : windowIconPath(),
		});
	}
	if (trayController) {
		awakeTray = createAwakeTrayMonitor({
			baseURL: () => daemonStatus.state === "ready" && daemonStatus.port ? `http://127.0.0.1:${daemonStatus.port}` : null,
			request: (url, init) => fetch(url, init),
			setState: (active) => trayController?.setAwakeState(active),
			setToggle: (state) => trayController?.setAwakeToggle(state),
			pollIntervalMs: 15_000,
			idlePollIntervalMs: 60_000,
			// Every shell window shows Stay Awake in its sidebar and gets each change.
			// The shell is a WebContentsView, so BrowserWindow.getAllWindows() misses it.
			onAwakeState: (state) => {
				for (const shellContents of trustedShellWebContents.values()) if (!shellContents.isDestroyed()) shellContents.send("awake:state", state);
			},
		});
		app.once("will-quit", () => awakeTray?.dispose());
	}
	// macOS and Linux shutdown, reboot or log out: never hold that quit.
	powerMonitor.on("shutdown", () => {
		systemSessionEnding = true;
		supervisorLink?.noteSystemShutdown();
		dismissQuitFallback();
		quitTelemetry.begin("os_shutdown");
		exitFeedbackGate.bypass();
	});
	if (process.platform === "darwin") {
		powerMonitor.on("shutdown", () => desktopQuit.quitCompletely());
	}
	exitFeedbackFacts.start();
	// Boot the daemon alongside the window, not after it: the board cannot show
	// until the daemon answers. createWindow links the browser runtime itself
	// when the daemon is already ready by the time the window exists. Windows
	// keeps the old order until this path has been tried there.
	const daemonStartsWithWindow = process.platform !== "win32";
	if (daemonStartsWithWindow) void startDaemon();
	await createWindow().catch((error) => {
		for (const artifact of pendingSharedArtifacts.splice(0)) openSharedArtifact(artifact);
		throw error;
	});
	if (browserQuitRequested) return;
	// Not awaited: launch must not wait on this network fetch (up to 10 s). It
	// runs once the window exists so its dialogs attach to it.
	if (app.isPackaged && !localOnly) {
		void import("./main/desktop-version-floor")
			.then(({ checkDesktopVersionFloor }) => checkDesktopVersionFloor({
					parent: () => mainWindow,
					quit: () => {
						exitFeedbackGate.bypass();
						preserveAgentsOnQuit = true;
						desktopQuit.quitCompletely();
					},
				}))
			.catch((err) => console.warn("desktop version floor check failed:", err));
	}
	// A pre-fix bundle cannot be patched retroactively. After the maintained
	// /Applications build runs, offer to retire older AO copies that can still
	// overwrite it if Finder, Spotlight, or an old Dock tile launches them.
	// Not awaited, and only once the window exists: looking in Downloads and
	// Desktop can raise macOS's folder access prompt, and the trash dialog waits
	// for an answer, so either would hold the window. A first run is skipped: no
	// earlier install means no old copy to retire, and a new install should not
	// be asked for access to those folders.
	if (!firstRunAtLaunch) {
		void import("./main/stale-app-copies")
			.then(({ formatStaleAppCopies, retireStaleMacAppCopies }) => {
				const showMessage = (options: Electron.MessageBoxOptions) => {
					const parent = mainWindow;
					return parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
				};
				return retireStaleMacAppCopies({
					platform: process.platform,
					isPackaged: app.isPackaged,
					runningPath: resolveBundlePath(),
					runningVersion: app.getVersion(),
					confirm: async (copies) => {
						const result = await showMessage({
							type: "warning",
							buttons: ["Move old copies to Trash", "Not now"],
							defaultId: 0,
							cancelId: 1,
							title: "Remove old Orchestrator copies",
							message: `Old copies of ${APP_DISPLAY_NAME} can replace your updated app.`,
							detail: `${formatStaleAppCopies(copies)}\n\nMove these copies to Trash to prevent another downgrade. Your Orchestrator projects and sessions will not be removed.`,
							noLink: true,
						});
						return result.response === 0;
					},
					trashItem: (candidate) => shell.trashItem(candidate),
					reportFailures: async (paths) => {
						await showMessage({
							type: "warning",
							buttons: ["OK"],
							defaultId: 0,
							title: "Some old copies could not be removed",
							message: "Move these copies to Trash manually before launching Orchestrator again.",
							detail: paths.join("\n"),
							noLink: true,
						});
					},
				});
			})
			.catch((err) => console.warn("stale AO copy cleanup failed:", err));
	}
	if (!daemonStartsWithWindow) void startDaemon();
	initAutoUpdates();

	// Windows/Linux: on first launch, the deep-link URL may arrive as a
	// process.argv entry (e.g. ao-app://callback?token=...).
	const deepLinkArg = process.argv.find((a) => a.startsWith("ao-app://"));
	if (deepLinkArg) {
		void handleCloudDeepLinkAndFocus(deepLinkArg);
	}

	// Windows/Linux cold launch from an ao:// link; macOS delivers it as open-url.
	const sessionLinkArg = findSessionDeepLinkArg(process.argv);
	if (sessionLinkArg) void handleSessionSchemeLink(sessionLinkArg);

	// Windows/Linux: a folder dropped on the taskbar icon/shortcut while the
	// app was not running launches it with the folder's path in argv. The
	// renderer isn't mounted yet — queue it, flushed on TRAY_RENDERER_READY_CHANNEL.
	const folderPathArg = parseOpenFolderPathArg(process.argv);
	if (folderPathArg) {
		pendingFolderPath = folderPathArg;
	}

	app.on("activate", () => {
		if (!mainWindow) {
			void createWindow().catch((error) => console.error("failed to recreate main window:", error));
		}
	});
});

// Daemon teardown is now handled via the OS-native supervisor socket: the daemon
// self-stops ~5s after the last client (this process) drops its connection.
// Ordinary macOS Quit closes the window and leaves the Dock; the tray stays.
// Full exit drops the supervisor socket, stopping the app-owned daemon after
// its grace period and stopping agents. Planned updates explicitly detach.
setUpdateRestartFailureHandler(() => {
	if (!browserQuitRequested && !agentQuitCleanupPromise && !agentQuitCleanupComplete) focusMainWindow();
});

app.on("before-quit", (event) => {
	if (isUpdateRestartRequested()) quitTelemetry.begin("update_restart");
	const quitTeardownActive = agentQuitCleanupComplete || agentQuitCleanupPromise !== null || browserQuitRequested;
	if (
		!systemSessionEnding &&
		(!chatDraftQuitConfirmed || quitConfirm.awaitingStop()) &&
		!quitTeardownActive &&
		chatDraftFlushGate.intercept(() => app.quit())
	) {
		event.preventDefault();
		return;
	}
	// First-day exit feedback holds a user quit until the dialog is done; an
	// update restart, a shutdown or a forced quit was bypassed before this. An
	// unsafe chat draft asks first, so a cancelled quit never spends the prompt;
	// once confirmed, the re-entered quit reaches the gate.
	const chatDraftConfirmPending = !systemSessionEnding && !quitTeardownActive && chatDraftRisks.length > 0 && !chatDraftQuitConfirmed;
	if (!chatDraftConfirmPending && exitFeedbackGate.intercept(() => app.quit())) {
		event.preventDefault();
		return;
	}
	if (quitConfirm.takeFilePrompt()) dismissQuitFallback();
	if (desktopQuit.handleBeforeQuit(event)) {
		// Hidden to the tray, not quit: a later quit may still ask.
		exitFeedbackGate.reset();
		return;
	}
	if (chatDraftConfirmPending) {
		event.preventDefault();
		if (confirmUnsafeChatDraftLeave(
			chatDraftRisks,
			(options) => dialog.showMessageBoxSync(options),
			chatDraftDialog,
		)) {
			chatDraftQuitConfirmed = true;
			app.quit();
		} else {
			void quitTelemetry.finish("cancelled");
			preserveAgentsOnQuit = false;
			clearUpdateRestartRequest();
			desktopQuit.cancelQuit();
			quitConfirm.reset();
			exitFeedbackGate.reset();
		}
		return;
	}
	if (
		!quitTeardownActive &&
		!systemSessionEnding &&
		!shouldPreserveAgentsOnQuit() &&
		quitConfirm.interceptStop(daemonAttachmentGeneration, daemonStatus.state === "ready"
			? () => readQuitRisk(desktopDaemonForQuit(), fetch)
			: undefined)
	) {
		event.preventDefault();
		return;
	}
	if (mainWindow && !mainWindow.isDestroyed()) {
		writeWindowState(app.getPath("userData"), captureWindowState(mainWindow));
	}
	// Every cancellable prompt (exit feedback, tray hide, unsafe chat draft) has
	// passed; hide visible windows now so quitting feels immediate while async
	// daemon, browser, and side-chat teardown runs in the background.
	dismissQuitFallback();
	hideWindowsForQuit(BaseWindow.getAllWindows());
	if (!agentQuitCleanupComplete) {
		event.preventDefault();
		// Quit has started: a pending crash respawn must not race the agent
		// shutdown request below.
		cancelDaemonAutoRestart();
		if (!agentQuitCleanupPromise) {
			// Fail open: a crashed, hung, or taken-over daemon must never block
			// quit or an update restart. Dropping the supervisor link and the exit
			// handler still clean up an app-owned daemon.
			quitTelemetry.begin("other");
			const quitEventSent = quitTelemetry.finish("quit");
			// Updates and OS shutdown never wait for the quit event. Otherwise,
			// wait for it (up to 2 s) alongside the two daemon requests (up to
			// 3 s each), while the daemon is still available and windows are hidden.
			const quitHeld = isUpdateRestartRequested() || systemSessionEnding ? Promise.resolve() : quitEventSent;
			const checkedGeneration = daemonAttachmentGeneration;
			const approved = quitConfirm.takeCheckedWork();
			if (!systemSessionEnding) supervisorLink?.preserveOnDisconnect();
			agentQuitCleanupPromise = Promise.all([quitHeld, retireSideChatsOnQuit(approved), flushDaemonUsage()])
				.then(() => shutdownDaemonForDesktopQuit(checkedGeneration, approved))
				.catch((error) => {
					console.error("AO: daemon shutdown on desktop quit failed; quitting anyway", error);
				})
				.then(() => {
					agentQuitCleanupComplete = true;
					agentQuitCleanupPromise = null;
					app.quit();
				});
		}
		return;
	}
	browserQuitRequested = true;
	// Never respawn the daemon while the app is shutting down; the daemon's own
	// link-EOF self-stop (or the orphan-cleanup kill below) handles teardown.
	cancelDaemonAutoRestart();
	disposeBrowserRuntimeLink();
	disposeBrowserStreamLink();
	trayLifecycle.dispose();
	trayController = null;
	if (!browserCleanupComplete) {
		event.preventDefault();
		if (!browserQuitCleanupPromise) {
			const cleanup = Promise.all([
				disposeAllBrowserViewHosts(),
				remoteRegistry.closeAll(),
				cloudAgentProxy.close(),
				cloudDesktopProxy.close(),
				telemetryPolicyController?.close() ?? Promise.resolve(),
			]);
			const finishQuit = () => {
				browserCleanupComplete = true;
				browserQuitCleanupPromise = null;
				app.quit();
			};
			browserQuitCleanupPromise = finishUpdateQuit(cleanup, {
				quit: finishQuit,
				exit: () => app.exit(0),
				log: (error) => console.error("quit cleanup:", error),
			});
			// Cleanup just removed the browser IPC handlers. A window left hidden could
			// be reopened while it runs, with every browser feature failing.
			mainWindow?.destroy();
		}
		return;
	}
});

// Last resort: if the OS-native supervisor link is not actually connected
// (daemon socket never bound, e.g. UDS path-length limit, or addr was null),
// the dropped fd will NOT stop the daemon on quit, so kill it here to avoid an
// orphan. Safe because Phase A made the daemon's SIGTERM non-destructive: it
// exits without tearing down sessions, which survive for the next boot to adopt.
// When the link IS connected we do nothing here and rely on the OS closing the
// fd on exit, which covers crash and SIGKILL uniformly.
//
// A keep-alive daemon has no supervisor link on purpose, so never kill it here.
process.on("exit", () => {
	if (daemonProcess && !daemonProcessKeepAlive && !supervisorLink?.connected && !desktopAgentShutdownAccepted) {
		killDaemon(daemonProcess);
	}
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin" && !trayController) {
		app.quit();
	}
});
