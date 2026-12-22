import { scriptApproval } from "./main/script-approval";
import { daemonClient, daemonDestination, desktopProfile, previewOrigin, restrictPartition } from "./main/local-security";
import { AoError } from "../../packages/shared/telemetry/ao-error";
import { installShellDownloadGuard } from "./main/shell-downloads";
import type { SideCloseRequest, SideCloseState } from "./shared/side-close";
import { SideCloseRecovery, type SideSnapshotCoverage } from "./main/side-close";
import { SideCloseController } from "./main/side-close-controller";
import { SideLaunchRecovery } from "./main/side-launch-recovery";
import { launchTriageInTerminal } from "./main/triage-launch";
import { initializeDesktopLog } from "./main/desktop-log";
import { syncMacWindowButtons } from "./main/window-chrome";
import { MAC_INTERFACE_V2_EDGE_EXTRA, MAC_TRAFFIC_LIGHT_ROW_HEIGHT, MAC_WINDOW_BUTTON_X, MAC_WINDOW_BUTTON_RADIUS } from "./shared/window-chrome";
import { app, BaseWindow, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, ipcMain, Menu, nativeTheme, nativeImage, Notification as ElectronNotification, powerMonitor, protocol, safeStorage, screen, shell, session, systemPreferences, WebContentsView, webContents, type WebContents, type OpenDialogOptions } from "electron";
import { readKeybindingOverrides, writeKeybindingOverrides } from "./main/keybinding-settings";
import { readEditorSettings, writeEditorPreference } from "./main/editor-settings";
import { createEditorHandoff } from "./main/editor-handoff";
import { discoverMacTerminalApps } from "./main/mac-terminal-apps";
import { registerCliLinkIpc } from "./main/cli-link-ipc";
import { registerCliShadowIpc } from "./main/cli-shadow-ipc";
import { registerSystemLoadIpc } from "./main/system-load";
import { createCliShadowShellPath } from "./main/cli-shadow-shell-path";
import { cliShadowEnabled } from "./shared/cli-shadow";
import { registerDictationIpc } from "./main/dictation";
import { launchCommand } from "./main/launch-command";
import { readNativeAppIcon } from "./main/native-app-icon";
import {
	coerceUiSettings,
	DEFAULT_UI_SETTINGS,
	readUiSettings,
	writeUiSettings,
	type UiSettings,
} from "./main/ui-settings";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { pbkdf2, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { type DaemonLaunchSpec, bundledDaemonIdentityError, bundledDaemonMissingMessage, resolveDaemonLaunch } from "./shared/daemon-launch";
import { daemonExitReason } from "./shared/daemon-exit-reason";
import { waitForFile } from "./main/wait-for-file";
import { childStdioDrained } from "./main/child-stdio-drained";
import { createListenPortScanner, parseRunFile } from "./shared/daemon-discovery";
import type { DaemonStatus } from "./shared/daemon-status";
import { canonicalPathInside, sameCanonicalPath } from "./shared/path-identity";
import {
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
import { KEYBOARD_SHORTCUTS_HELP_CHANNEL, APP_SHORTCUT_PRESSED_CHANNEL, QUIT_CONFIRM_REQUEST_CHANNEL, QUIT_CONFIRM_RESULT_CHANNEL, type QuitConfirmRequest, SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL, SET_TERMINAL_FOCUSED_CHANNEL, SET_ARTIFACT_ZOOM_ENGAGED_CHANNEL, SET_ARTIFACT_ESCAPE_ARMED_CHANNEL, APP_MENU_ACTION_CHANNEL, APP_MENU_COMMAND_IDS, SET_APP_MENU_AVAILABILITY_CHANNEL, effectiveShortcutBindings, isAppMenuActionId, shortcutBindingAccelerator, type AppMenuAvailability, type AppShortcutId, type KeybindingOverrides } from "./shared/shortcuts";
import { OPEN_SESSION_DEEP_LINK_CHANNEL, normalizeSessionDeepLink } from "./shared/deep-links";
import { createTrayController, type TrayController } from "./main/tray";
import { createTrayLifecycle, isTrayEnabled } from "./main/tray-lifecycle";
import { createDesktopQuitController, hideWindowsForQuit } from "./main/desktop-quit";
import { requestDesktopShutdown } from "./main/desktop-shutdown";
import { createDesktopAttention, type DesktopAttention } from "./main/desktop-attention";
import { createQuitConfirmController } from "./main/quit-confirm";
import { type NotificationShowResult } from "./shared/notification-holdout";
import {
	TRAY_RENDERER_READY_CHANNEL,
	TRAY_SET_ATTENTION_STATE_CHANNEL,
} from "./shared/tray";
import {
	parseChatDraftBoundaryKinds,
	parseChatDraftDialogCopy,
	type ChatDraftDialogCopy,
	SET_CHAT_DRAFT_RISK_CHANNEL,
	type ChatDraftBoundaryKind,
} from "./shared/chat-draft-risk";
import {
	confirmUnsafeChatDraftLeave,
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
import { bundledTmuxBinaryPath, stableBundledTmuxBinaryPath } from "./shared/bundled-tmux";

import { runningAppImagePath } from "./main/linux-url-handler";
import { classifySessionDeepLink, findSessionDeepLinkArg } from "./main/session-deep-link";
import { detectInstallSource } from "./shared/install-environment";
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
import { createAwakeDownloadBridge } from "./main/awake-download-bridge";
import { createBrowserDownloadManager } from "./main/browser-download-manager";
import { registerAgentLoginIpc } from "./main/agent-login-ipc";
import { registerChatImageIpc } from "./main/chat-image-ipc";
import { createArtifactSnapshotStore, registerArtifactSnapshotIpc, registerArtifactSnapshotProtocol } from "./main/artifact-snapshots";
import { ARTIFACT_SNAPSHOT_SCHEME } from "./shared/artifact-snapshot";
import { createLocalFileService, registerLocalFileProtocol } from "./main/local-file";
import { LOCAL_FILE_SCHEME } from "./shared/local-file";
import { createArtifactSnapshotRenderer } from "./main/artifact-snapshot-window";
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
import { cliLinkFirstLaunchPending, markFirstRunProjectPromptSeen, readFirstRunLaunchSync, readFirstRunProjectPrompt, readMigrationState, spendCliLinkFirstLaunch, updateMigration, writeAppStateMarker, type MigrationState } from "./main/app-state";
import { openAllowedAppExternalURL } from "./main/external-open";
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
import { captureMainError, reportDaemonFailure, installIpcGuard } from "./main/main-error-capture";

installIpcGuard(ipcMain, (channel, event) => {
	const sender = event.sender;
	if (sender.isDestroyed() || !event.senderFrame || event.senderFrame !== sender.mainFrame) return false;
	if (channel === "privacyGuide:startDrag") return sender === privacyGuideContents;
	if (channel.startsWith("browser:annotation:")) return sender.session !== session.defaultSession;
	const page = new URL(event.senderFrame.url);
	return trustedShellWebContents.get(sender.id) === sender && page.protocol === "app:" && page.host === "renderer";
});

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

// The name shown in window titles, the menu bar, the dock, and the About panel.
// Packaged bundle and installer filenames are unchanged.
const APP_DISPLAY_NAME = "Orchestrator Local Desktop";

// Must run before app ready so the About panel and default-menu role labels use it.
// Unpackaged runs get a distinct name so the dev window, dock menu, and About
// panel never impersonate the installed app (#3642).
app.setName(app.isPackaged ? APP_DISPLAY_NAME : `${APP_DISPLAY_NAME} (dev)`);

// An unsigned dev Electron is a new app to macOS whenever its binary changes, so Chromium's
// keychain-held cookie key prompted on start. Dev runs use the stand-in key; packaged keep the keychain.
if (!app.isPackaged && process.platform === "darwin") {
	app.commandLine.appendSwitch("use-mock-keychain");
}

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
const { base: desktopDataDir, profile } = desktopProfile(process.env.AO_DATA_DIR);
const daemonFetch = daemonClient(process.env.AO_RUN_FILE || path.join(desktopDataDir, "running.json"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.setPath("crashDumps", path.join(profile, "crash"));
app.setAppLogsPath(path.join(profile, "logs"));
app.enableSandbox();
for (const name of ["disable-background-networking", "disable-component-update", "disable-domain-reliability", "disable-sync", "disable-breakpad", "no-proxy-server", "dns-prefetch-disable"]) app.commandLine.appendSwitch(name);
app.commandLine.appendSwitch("host-resolver-rules", "MAP *.localhost 127.0.0.1, MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE [::1]");
app.commandLine.appendSwitch("disable-automatic-tracing");
app.commandLine.appendSwitch("disable-features", "MediaRouter,OptimizationHints,AutofillServerCommunication,PreconnectToSearch,NetworkPrediction");
app.on("session-created", partition => {
	if (partition !== session.defaultSession) restrictPartition(partition, false, runFilePath(), () => false);
});
app.on("web-contents-created", (_event, contents) => {
	contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
	contents.on("will-attach-webview", event => event.preventDefault());
	contents.setWindowOpenHandler(() => ({ action: "deny" }));
	contents.on("will-redirect", event => {
		const previous = previewOrigin(contents.getURL(), daemonStatus.port);
		if (!previous || previous !== previewOrigin(event.url, daemonStatus.port)) event.preventDefault();
	});
});


const browserVaultAvailable = () => vaultPlatformSupported(process.platform) && safeStorage.isEncryptionAvailable() &&
	(process.platform !== "linux" || !["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend()));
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
const trustedShellWebContents = new Map<number, WebContents>();
let windowRequestedAt = 0;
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
// Billing return (ao-app://billing) that arrived with no shell to take it —
// flushed on the TRAY_RENDERER_READY handshake like pendingSessionDeepLink.
let daemonProcess: ChildProcess | null = null;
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
const awakeDownloads = createAwakeDownloadBridge({
 baseURL: () => daemonStatus.state === "ready" && daemonStatus.port ? `http://127.0.0.1:${daemonStatus.port}` : null,
 // Electron net.fetch adds browser metadata without Origin, which the daemon rejects.
 request: (url, init) => daemonFetch(url, init),
});
app.once("will-quit", () => awakeDownloads.dispose());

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
let preserveAgentsOnQuit = false;
let agentQuitCleanupComplete = false;
let agentQuitCleanupPromise: Promise<void> | null = null;
let desktopAgentShutdownAccepted = false;
let createWindowPromise: Promise<void> | null = null;
const desktopQuit = createDesktopQuitController({
	platform: process.platform,
	hasTray: () => trayController !== null && !browserQuitRequested,
	isUpdateRestartRequested: () => false,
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
});
// macOS app menu Quit. ⌘Q asks the shell to confirm; with no visible window
// there is nowhere to show the dialog, so the shortcut quits directly.
const quitConfirm = createQuitConfirmController({
	canConfirm: () => {
		const shell = getShellWebContents();
		return Boolean(mainWindow?.isVisible() && !mainWindow.isMinimized() && shell && !shell.isDestroyed());
	},
	requestConfirm: () => {
		const shell = getShellWebContents();
		shell?.focus();
		// Mirrors desktopQuit.handleBeforeQuit: with the tray up, quitting only
		// closes the window, and the dialog says so.
		const request: QuitConfirmRequest = {
			keepsRunning: process.platform === "darwin" && trayController !== null && !browserQuitRequested,
		};
		shell?.send(QUIT_CONFIRM_REQUEST_CHANNEL, request);
	},
	quit: () => app.quit(),
});
function menuQuit(fromShortcut: boolean): void {
	quitConfirm.menuQuit(fromShortcut);
}
/** Usage analytics on for the renderer: the same conditions that hand out its PostHog bootstrap. */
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
	return desktopDataDir;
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

if (!app.requestSingleInstanceLock()) {
	app.exit(0);
} else {
	installLifecycleLog();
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
			const types: Record<string, string> = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".woff2": "font/woff2", ".woff": "font/woff", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm", ".json": "application/json", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".webp": "image/webp" };
			return new Response(new Uint8Array(await readFile(target)), { headers: { "Content-Type": types[path.extname(target)] ?? "application/octet-stream", "X-Content-Type-Options": "nosniff" } });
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
	if (!app.isPackaged) return path.join(__dirname, "../../assets/icon-dev.png");
	const iconFile = process.platform === "win32" ? "icon.ico" : "icon.png";
	const candidate = path.join(process.resourcesPath, iconFile);
	if (existsSync(candidate)) return candidate;
	const fallback = path.join(process.resourcesPath, "icon.png");
	return existsSync(fallback) ? fallback : undefined;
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
		createWindow();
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
	fetch: daemonFetch,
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

function setDaemonStatus(nextStatus: DaemonStatus): void {
	reportDaemonFailure(daemonStatus, nextStatus);
	if (nextStatus.state !== "ready" || daemonStatus.state !== "ready" || nextStatus.port !== daemonStatus.port || nextStatus.pid !== daemonStatus.pid) daemonAttachmentGeneration++;
	if (nextStatus.state !== "ready") disposeBrowserRuntimeLink();
	if (nextStatus.state !== "ready") {
		clearSideStateBackstop();
		disposeBrowserStreamLink();
	}
	daemonStatus = nextStatus;
	getShellWebContents()?.send("daemon:status", daemonStatus);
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
			}, { appName: app.name, onQuit: menuQuit }, { ...appMenuOptions(), commands: appMenuCommands }),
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
		}, appMenuOptions()),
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
	const agentBrowserRuntime = new AgentBrowserRuntime({
		binaryPath: resolveAgentBrowserBinaryPath(),
		// Agent Browser creates Unix sockets below each run root. Keep this base
		// deliberately short so the namespace/session suffix stays below macOS's
		// 103-byte sockaddr_un limit; all AO state remains under ~/.ao.
		dataDir: path.join(desktopDataDir, "br"),
		log: (message) => console.log(`AO: ${message}`),
	});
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
		title: app.isPackaged ? APP_DISPLAY_NAME : `${APP_DISPLAY_NAME} (dev)`,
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
	relayScrollPhases(shellWebContents);
	shellWebContents.once("destroyed", () => {
		trustedShellWebContents.delete(shellWebContents.id);
		quitConfirm.reset();
		applyAppMenuAvailability({});
	});
	// A reload drops any open quit dialog, so the next ⌘Q should ask again.
	shellWebContents.on("did-start-loading", () => quitConfirm.reset());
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
	shellWebContents.setWindowOpenHandler(() => {
		return { action: "deny" };
	});

	shellWebContents.on("will-navigate", (event, url) => {
		if (url !== shellWebContents.getURL()) {
			event.preventDefault();
		}
	});

	shellWebContents.on("will-frame-navigate", event => {
		if (!event.isMainFrame && (!daemonStatus.port || !daemonDestination(event.url, daemonStatus.port, true))) event.preventDefault();
	});

	shellWebContents.on("will-prevent-unload", (event) => {
		if (
			chatDraftRisks.length > 0 &&
			(chatDraftQuitConfirmed ||
				chatDraftWindowCloseConfirmed ||
				confirmUnsafeChatDraftLeave(chatDraftRisks, (options) => dialog.showMessageBoxSync(options), chatDraftDialog))
		) {
			// Electron uses preventDefault here to ignore beforeunload and continue
			// leaving.
			event.preventDefault();
			return;
		}
		// Doing nothing honors the renderer's request to stay, so a quit's close
		// did not happen and AO keeps its Dock icon.
		desktopQuit.windowCloseCanceled();
	});

	mainWindow.on("close", (event) => {
		// A close leaves the app on Linux; on macOS and Windows it only hides
		// to the tray when the tray is up.
		const preventClose = shouldPreventUnsafeChatDraftClose(
			chatDraftRisks,
			chatDraftQuitConfirmed || chatDraftWindowCloseConfirmed,
			(options) => dialog.showMessageBoxSync(options),
			chatDraftDialog,
		);
		if (preventClose) {
			desktopQuit.windowCloseCanceled();
			event.preventDefault();
			return;
		}
		if (chatDraftRisks.length > 0) chatDraftWindowCloseConfirmed = true;
		if (mainWindow && !mainWindow.isDestroyed()) {
			writeWindowState(app.getPath("userData"), captureWindowState(mainWindow));
		}
	});
	// Windows shutdown or log off: never hold it.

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
		mainWindow,
		shellWebContents,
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
		}),
		browserHistoryStore,
		browserDownloadManager: createBrowserDownloadManager({
			downloadsDirectory: app.getPath("downloads"),
			historyPath: path.join(desktopDataDir, "browser-downloads.json"),
			shell,
			notify: (state) => { awakeDownloads.update(state); shellWebContents.send("browser:downloadsChanged", state); },
		}),
		clearBrowserProfileData: clearElectronBrowserProfileData,
		openInUserBrowser: (url) => previewOrigin(url, daemonStatus.port) ? userBrowser.open(url) : Promise.reject(new Error("Only local previews are available.")),
		describeUserBrowser: () => userBrowser.describe(),
		openSessionLink: (url) => void openLocalSessionLink(url),
		prepareBrowserPartition: (partition) =>
			applyBrowserIdentity(session.fromPartition(partition), {
				chromeVersion: process.versions.chrome,
				platform: process.platform,
				languages: acceptLanguages(app.getLocale(), app.getPreferredSystemLanguages()),
			}),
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
	shellWebContents.on("did-start-loading", () => {
		terminalFocused = false;
		terminalFontSizeFocused = false;
		artifactZoomEngaged = false;
		trayLifecycle.clear();
	});
	// Main frame only: did-start-loading also fires when an artifact's iframe
	// loads, which would disarm Escape while its viewer or preview is open.
	shellWebContents.on("did-navigate", () => {
		artifactEscapeArmed = false;
	});
	shellWebContents.on("render-process-gone", () => {
		trayLifecycle.clear();
	});
	// A main-frame reload drops the dialog; did-navigate ignores artifact iframes.

	mainWindow.on("closed", () => {
		lifecycleLog("main_window_closed");
		// The snapshot window is a BaseWindow too: left open it would count as the app's last window,
		// and the requests still queued must not open another one.
		artifactSnapshotStore.cancel();
		artifactSnapshotRenderer.close();
		chatDraftRisks = [];
		chatDraftDialog = undefined;
		chatDraftQuitConfirmed = false;
		chatDraftWindowCloseConfirmed = false;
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
const DAEMON_RESTART_STOP_TIMEOUT_MS = 5_000;
const RUN_FILE_POLL_MS = 300;
// Accept run-files stamped slightly before our spawn timestamp: the daemon's
// clock reading and ours race within normal scheduling jitter.
const RUN_FILE_FRESHNESS_SKEW_MS = 2_000;
const DAEMON_PROBE_TIMEOUT_MS = 2_000;

function runFilePath(): string {
	return process.env.AO_RUN_FILE || path.join(desktopDataDir, "running.json");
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
		const response = await daemonFetch(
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

const cachedShellEnv = { PATH: process.env.PATH ?? "" };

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
let stagedBundledTmuxBinary: string | null = null;

// How long a launch waits for a bundled daemon executable that is not on disk
// yet before reporting it missing.
const BUNDLED_DAEMON_WAIT_MS = 10_000;
// How long an exit waits for the daemon's pipes to deliver its last lines,
// which name the fatal error, before it is classified.
const DAEMON_EXIT_DRAIN_MS = 250;

async function ensureBundledTmuxStaged(): Promise<void> {
	const source = bundledTmuxBinaryPath(app.isPackaged, process.resourcesPath, process.platform);
	const destination = stableBundledTmuxBinaryPath(
		app.isPackaged,
		desktopDataDir,
		app.getVersion(),
		process.platform,
		process.arch,
	);
	if (!source || !destination || !existsSync(source)) {
		stagedBundledTmuxBinary = null;
		return;
	}
	if (existsSync(destination)) {
		stagedBundledTmuxBinary = destination;
		return;
	}
	await mkdir(path.dirname(destination), { recursive: true, mode: 0o750 });
	const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
	try {
		await copyFile(source, temporary);
		await chmod(temporary, 0o755);
		await rename(temporary, destination);
	} finally {
		await rm(temporary, { force: true });
	}
	stagedBundledTmuxBinary = destination;
}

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
	const bundledTmuxBinary = stagedBundledTmuxBinary;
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
		...(bundledTmuxBinary ? { AO_TMUX_BINARY: bundledTmuxBinary, AO_TMUX_SOCKET_NAME: "ao" } : {}),
	};
	const env: NodeJS.ProcessEnv = { ...ownerTag, AO_RUN_FILE: runFilePath() };
	for (const key of ["HOME", "PATH", "USER", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "COMSPEC", "AO_PORT"]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
		const dir = process.env[key];
		if (dir && path.isAbsolute(dir) && !/^[\\/]{2}/.test(dir)) env[key] = dir;
	}
	if (process.platform === "darwin") env.PATH = [env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":");
	if (isDev && !env.AO_PORT) env.AO_PORT = String(DEV_DAEMON_PORT);
	return env;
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
		const response = await daemonFetch(`http://127.0.0.1:${port}/${endpoint}`, { signal: controller.signal });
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
		execute: (command, signal) => {
			const host = browserViewHost;
			if (!host) {
				throw Object.assign(new Error("Browser target owner is unavailable"), {
					code: "BROWSER_TARGET_UNAVAILABLE",
				});
			}
			// A render check or measure uses its own hidden offscreen window,
			// never the main window or the session's Browser panel.
			if (command.action === "__render-check") {
				return checkRender({ BrowserWindow, runFile: runFilePath() }, command.args ?? {}, signal);
			}
			if (command.action === "__render-measure") {
				return measureRender({ BrowserWindow, runFile: runFilePath() }, command.args ?? {}, signal);
			}
			return host.execute(command.sessionId, command.action, command.args, signal);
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
	const response = await daemonFetch(`http://127.0.0.1:${status.port}/shutdown`, { method: "POST" });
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
async function startDaemonInner(startEpoch: number, autoRestartIntent: DaemonAutoRestartIntent | undefined, trigger: DaemonStartTrigger, keepAliveOverride?: boolean): Promise<DaemonStatus> {
	// Once quit is past its point of no return, no start of any kind may spawn.
	const startCancelled = () => startEpoch !== daemonStartEpoch || browserQuitRequested ||
		(autoRestartIntent !== undefined && autoRestartIntent.generation !== daemonAutoRestartGeneration);
	if (daemonProcess) {
		return daemonStatus;
	}

	if (startCancelled()) {
		return daemonStatus;
	}

	// Single chokepoint: make sure the login-shell env is resolved before the
	// daemon is spawned, so a Finder/Dock launch hands the daemon a real PATH and
	// shell-exported credentials rather than launchd's minimal env. The probe
	// spawns the user's login shell (0.2-2s with a heavy profile) and only feeds
	// the spawn env, so start it now but only wait for it when we actually spawn:
	// attaching to a running daemon (the common relaunch) no longer waits on it.

	// Attach paths return without awaiting it; keep a rejection observed there.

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

	if (startCancelled()) {
		return daemonStatus;
	}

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
	try {
		await ensureBundledTmuxStaged();
	} catch (err) {
		if (autoRestartIntent && startCancelled()) return daemonStatus;
		setDaemonStatus({
			state: "error",
			message: `Could not stage Orchestrator's bundled tmux under the Orchestrator data directory: ${(err as Error).message}`,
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

	const stopDiscovery = () => {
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
		// able to flip between spawn and port-confirmation. (The process.on("exit")
		// orphan-cleanup below re-reads process.env because this `keep` is scoped
		// to the spawn function — AO_KEEP_DAEMON is set once at startup and never
		// mutated, so both reads agree.)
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
		setDaemonStatus(slowDaemonStartupStatus({
			output: daemonOutput,
			executablePath: launch.command,
			workingDirectory: launch.cwd,
			handshakePath,
		}));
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
	return preserveAgentsOnQuit;
}

async function shutdownDaemonForDesktopQuit(): Promise<void> {
	const accepted = await requestDesktopShutdown({
		keepAlive: keepDaemonAlive(process.env),
		appRunId,
		status: daemonStatus,
		preserveAgents: shouldPreserveAgentsOnQuit,
		readRunInfo: async () => {
			const handshakePath = runFilePath();
			if (!handshakePath) throw new Error("Daemon ownership record is unavailable");
			return parseRunFile(await readFile(handshakePath, "utf8"));
		},
		requestShutdown: (port, body) => daemonFetch(`http://127.0.0.1:${port}/shutdown`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(3000),
		}),
	});
	lifecycleLog("daemon_quit_shutdown", { accepted, daemonPid: daemonProcess?.pid ?? daemonStatus.pid ?? null });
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

registerCliLinkIpc({
	isPackaged: () => app.isPackaged,
	resourcesPath: process.resourcesPath,
	appImage: process.env.APPIMAGE,
	dataDir: desktopDataDir,
	appVersion: app.getVersion(),
	shellEnv: () => daemonEnv(),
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



registerSystemLoadIpc({ ipcMain, powerMonitor });

registerCliShadowIpc({
	enabled: () => cliShadowEnabled(process.env, app.isPackaged),
	shellPath: createCliShadowShellPath({
		settleStartupProbes: async () => {


		},
		startupPath: () => cachedShellEnv?.PATH,
		probe: async () => cachedShellEnv.PATH,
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

ipcMain.handle("sideChats:capture", async (event, ...legacyCloseArguments: unknown[]) => {
	if (event.sender !== getShellWebContents()) throw new Error("Untrusted side chat capture request.");
	if (legacyCloseArguments.length) throw new Error("Side chat close protocol changed. Reload the desktop app.");
	return captureSideChatState();
});
ipcMain.handle("sideChats:confirmClose", () => {
	throw new Error("Side chat close protocol changed. Reload the desktop app.");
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
	return localFileService.inspect(input && typeof input === "object" ? input : { sessionId: "", path: "" });
});
ipcMain.handle("localFile:openInDefaultApp", (event, input) => {
	if (event.sender !== getShellWebContents()) throw new AoError("LOCAL_FILE_UNTRUSTED_IPC", "Untrusted local file request.");
	return localFileService.openInDefaultApp(input && typeof input === "object" ? input : { sessionId: "", path: "" });
});
ipcMain.handle("app:approveScripts", async (_event, input) => {
	const approval = scriptApproval(input);
	const answer = await dialog.showMessageBox({
		type: "warning",
		message: "Allow these workspace scripts and settings for this project?",
		detail: "Setup and cleanup commands run on your computer when worktrees are created or removed. Confirm only after reviewing the entire configuration.\n\n" + approval.detail,
		buttons: ["Cancel", "Allow these scripts"],
		defaultId: 0,
		cancelId: 0,
		noLink: true,
	});
	return answer.response === 1 ? approval.digest : undefined;
});
ipcMain.handle("app:getVersion", () => app.getVersion());
async function triageEnv(): Promise<NodeJS.ProcessEnv> {

	const env = daemonEnv();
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
	windowComposition?.setOverlayOpen(open);
	// Refresh the live page's surface only on macOS: refreshLastFocusedPanelSurface
	// is a macOS-specific compositor workaround (its own docstring says so). On
	// Windows, hiding/restoring the native view under the raised shell causes a
	// brief black flash, and window-composition.ts gates its equivalent nudge to
	// darwin for the same reason.
	if (open && process.platform === "darwin") {
		browserViewHost?.refreshLastFocusedPanelSurface();
	}
});

ipcMain.on(SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL, (_event, enabled: unknown) => {
	closeShellTerminalShortcutEnabled = enabled === true;
});

ipcMain.on(SET_APP_MENU_AVAILABILITY_CHANNEL, (event, availability: unknown) => {
	if (event.sender !== getShellWebContents()) return;
	applyAppMenuAvailability(coerceAppMenuAvailability(availability));
});

ipcMain.on(QUIT_CONFIRM_RESULT_CHANNEL, (event, confirmed: unknown) => {
	if (event.sender !== getShellWebContents() || typeof confirmed !== "boolean") return;
	quitConfirm.resolve(confirmed);
});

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
			return app.quit();
		case "help.shortcuts":
			shell?.focus();
			return shell?.send(KEYBOARD_SHORTCUTS_HELP_CHANNEL);
		case "help.about":
			void dialog.showMessageBox(win, {
				type: "info",
				title: `About ${APP_DISPLAY_NAME}`,
				message: APP_DISPLAY_NAME,
				detail: `Version ${app.getVersion()}`,
				buttons: ["OK"],
			});
			return;
	}
});
async function retireSideChatsOnQuit(): Promise<void> {
	// Retirement stops side-chat hosts, so match the daemon's preserve policy.
	if (shouldPreserveAgentsOnQuit()) return;
	if (daemonStatus.state !== "ready" || !daemonStatus.port) return;
	try {
		const response = await daemonFetch(`http://127.0.0.1:${daemonStatus.port}/api/v1/side-chats/launch/retire`, {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ appRunId }), signal: AbortSignal.timeout(3000),
		});
		if (!response.ok) console.warn("AO: side chat cleanup on quit failed", response.status);
	} catch (error) { console.warn("AO: side chat cleanup on quit failed", error); }
	sideLaunchState = undefined;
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
	return chosen;
}

ipcMain.handle("app:chooseDirectory", async (_event, input?: string | { title?: string; defaultPath?: string }) => {
	const title = typeof input === "string"
		? input
		: input?.title;
	const defaultPath = typeof input === "object" && input !== null && typeof input.defaultPath === "string"
		? input.defaultPath.trim()
		: "";
	return chooseDirectory(title?.trim() || "Choose a git repository", defaultPath === "~/ao/projects" ? path.join(os.homedir(), "ao", "projects") : undefined);
});
ipcMain.handle("app:scanImportFolder", async (_event, input: { path: string; mode: "project" | "workspace" }) => {

	return scanImportFolder(input.path, input.mode, { env: daemonEnv(), homeDir: os.homedir() });
});
ipcMain.handle("app:checkAncestorRepo", async (_event, path: string) => {

	return ancestorRepositorySetupWarning(path, { env: daemonEnv(), homeDir: os.homedir() });
});
ipcMain.handle("app:getRepositoryBranch", async (_event, path: string) => {

	return resolveCheckedOutBranch(path, { env: daemonEnv(), homeDir: os.homedir() });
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
registerArtifactSnapshotIpc({ ipcMain, store: artifactSnapshotStore });
registerAgentLoginIpc({
	ipcMain,
	fetch: daemonFetch,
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
ipcMain.handle("appState:getFirstRunProjectPrompt", async (): Promise<"pending" | "seen"> => {
	const runFile = runFilePath();
	return runFile ? readFirstRunProjectPrompt(path.dirname(runFile)) : "seen";
});
ipcMain.handle("appState:markFirstRunProjectPromptSeen", async () => {
	firstRunLaunch = false;
	const runFile = runFilePath();
	if (!runFile) return;
	await markFirstRunProjectPromptSeen(path.dirname(runFile));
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
	return result;
	});

ipcMain.handle("keybindings:get", (): KeybindingOverrides => keybindingOverrides);
ipcMain.handle("keybindings:set", async (_event, overrides: KeybindingOverrides): Promise<KeybindingOverrides> => {
	const runFile = runFilePath();
	if (!runFile) return keybindingOverrides;
	keybindingOverrides = await writeKeybindingOverrides(path.dirname(runFile), overrides);
	// Menu items show the user's own bindings.
	if (process.platform === "darwin" && getShellWebContents()) installMacAppMenu();
	return keybindingOverrides;
});
ipcMain.handle("keybindings:setRecording", (event, active: unknown): void => {
	if (event.sender !== getShellWebContents() || typeof active !== "boolean") return;
	keybindingRecordingActive = active;
});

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
		// A cloud mention or aside reply about a session not on screen alerts
		// even while the window has focus (`alertWhenFocused`).
		const looking = alreadyLooking(mainWindow.isFocused(), notification);
		// Holdout (off for every type): a held-out install gets no toast, sound
		// or bounce, only the in-app row. Decided where a toast would show.
		const wouldToast = (!looking || showsWhileLooking(notification.type)) && shouldToast(notification, ElectronNotification.isSupported());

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
});
function focusSessionWindow(): void {
	const window = BaseWindow.getAllWindows()[0];
	if (!window) return;
	if (window.isMinimized()) window.restore();
	showWindow(window);
	window.focus();
}
async function handleSessionSchemeLink(raw: string): Promise<void> {
	const verdict = classifySessionDeepLink(raw);
	if (verdict.ok) {
		// macOS keeps running after its last window closes. Once startup has made a
		// window at least once, open a new one to take the link (queued until the
		// shell is ready); before that, startup's own window does.
		if (app.isReady() && windowRequestedAt > 0 && BaseWindow.getAllWindows().length === 0) {
			void createWindow().catch((error) => console.error("failed to recreate main window:", error));
		}
		await openLocalSessionLink(verdict.url);
		return;
	}
	focusSessionWindow();
	await dialog.showMessageBox({
		type: "error",
		title: "Can't open AO link",
		message: verdict.reason === "malformed" ? "This AO link is malformed." : "This AO link points to something AO can't open.",
	});
}

function openLocalSessionLink(url: string): void {
	focusSessionWindow();
	const normalized = normalizeSessionDeepLink(url);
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
}

app.on("open-url", (event, url) => {
	event.preventDefault();
	if (/^ao:\/\//i.test(url)) {
		void handleSessionSchemeLink(url);
		return;
	}
});

app.on("second-instance", (_event, argv) => {
	const sessionLinkArg = findSessionDeepLinkArg(argv);
	if (sessionLinkArg) {
		void handleSessionSchemeLink(sessionLinkArg);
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

app.whenReady().then(async () => {
	applyUserAgentFallback(app);
	restrictPartition(session.defaultSession, true, runFilePath(), contents =>
		trustedShellWebContents.get(contents.id) === contents ||
		contents.getURL() === new URL("artifact-snapshot.html", rendererUrl()).href);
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
	// independent of window creation, so run in the background.
	void writeAppStateOnLaunch().catch((err) => {
		console.error("failed to write app-state marker:", err);
	});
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
	registerArtifactSnapshotProtocol({ protocol, store: artifactSnapshotStore });
	registerLocalFileProtocol({
		protocol,
		store: localFileService,
		allowedOrigins: !app.isPackaged && typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== "undefined" && MAIN_WINDOW_VITE_DEV_SERVER_URL
			? [MAIN_WINDOW_VITE_DEV_SERVER_URL]
			: [],
	});
	applyRuntimeAppIcon();
	notificationsEnabled = initialUiSettings.notificationsEnabled;
	soundNotificationsEnabled = initialUiSettings.soundNotificationsEnabled;
	if (browserQuitRequested) return;
	if (isTrayEnabled(process.platform)) {
		trayController = createTrayController({
			focusWindow: focusMainWindow,
			openSession: trayLifecycle.openSession,
			quitCompletely: () => {
				desktopQuit.quitCompletely();
			},
			locale: initialUiSettings.locale,
			iconPath: process.platform === "win32" ? windowIconPath() : undefined,
		});
	}
	if (trayController) {
		const awakeTray = createAwakeTrayMonitor({
			baseURL: () => daemonStatus.state === "ready" && daemonStatus.port ? `http://127.0.0.1:${daemonStatus.port}` : null,
			request: (url, init) => daemonFetch(url, init),
			setState: (active) => trayController?.setAwakeState(active),
			pollIntervalMs: 15_000,
			idlePollIntervalMs: 60_000,
			// Every shell window shows Stay Awake in its sidebar and gets each change.
			// The shell is a WebContentsView, so BrowserWindow.getAllWindows() misses it.
			onAwakeState: (state) => {
				for (const shellContents of trustedShellWebContents.values()) if (!shellContents.isDestroyed()) shellContents.send("awake:state", state);
			},
		});
		app.once("will-quit", () => awakeTray.dispose());
	}
	// macOS and Linux shutdown, reboot or log out: never hold that quit.
	if (process.platform === "darwin") {
		powerMonitor.on("shutdown", () => desktopQuit.quitCompletely());
	}
	// Boot the daemon alongside the window, not after it: the board cannot show
	// until the daemon answers. createWindow links the browser runtime itself
	// when the daemon is already ready by the time the window exists. Windows
	// keeps the old order until this path has been tried there.
	const daemonStartsWithWindow = process.platform !== "win32";
	if (daemonStartsWithWindow) void startDaemon();
	await createWindow();
	if (browserQuitRequested) return;
	if (!daemonStartsWithWindow) void startDaemon();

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
		if (BaseWindow.getAllWindows().length === 0) {
			void createWindow().catch((error) => console.error("failed to recreate main window:", error));
		}
	});
});
app.on("before-quit", (event) => {
	if (desktopQuit.handleBeforeQuit(event)) {
		return;
	}
	if (chatDraftRisks.length > 0 && !chatDraftQuitConfirmed) {
		event.preventDefault();
		if (confirmUnsafeChatDraftLeave(
			chatDraftRisks,
			(options) => dialog.showMessageBoxSync(options),
			chatDraftDialog,
		)) {
			chatDraftQuitConfirmed = true;
			app.quit();
		} else {
			preserveAgentsOnQuit = false;
			desktopQuit.cancelQuit();
		}
		return;
	}
	if (mainWindow && !mainWindow.isDestroyed()) {
		writeWindowState(app.getPath("userData"), captureWindowState(mainWindow));
	}
	// Every cancellable prompt (exit feedback, tray hide, unsafe chat draft) has
	// passed; hide visible windows now so quitting feels immediate while async
	// daemon, browser, and side-chat teardown runs in the background.
	hideWindowsForQuit(BaseWindow.getAllWindows());
	if (!agentQuitCleanupComplete) {
		event.preventDefault();
		// Quit has started: a pending crash respawn must not race the agent
		// shutdown request below.
		cancelDaemonAutoRestart();
		if (!agentQuitCleanupPromise) {
			agentQuitCleanupPromise = retireSideChatsOnQuit()
				.then(() => shutdownDaemonForDesktopQuit())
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
			]);
			const finishQuit = () => {
				browserCleanupComplete = true;
				browserQuitCleanupPromise = null;
				app.quit();
			};
			browserQuitCleanupPromise = cleanup.then(() => undefined).finally(finishQuit);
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
// AO_KEEP_DAEMON opts out entirely: the daemon is deliberately spawned without a
// supervisor link so it persists across app quit, so this orphan-cleanup kill
// must be skipped — otherwise it would defeat the whole point on quit.
process.on("exit", () => {
	if (daemonProcess && !supervisorLink?.connected && !keepDaemonAlive(process.env) && !desktopAgentShutdownAccepted) {
		killDaemon(daemonProcess);
	}
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin" && !trayController) {
		app.quit();
	}
});
