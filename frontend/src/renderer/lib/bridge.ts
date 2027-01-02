import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { AoBridge } from "../../preload";
import { coerceUiSettings, DEFAULT_UI_SETTINGS } from "../../shared/ui-locale";
import { createWebSideCloseBridge } from "./web-side-close";
import { SIDE_CLOSE_PROTOCOL_VERSION } from "../../shared/side-close";
import { readLimitedBody } from "../../shared/limited-body";

export type { FeatureBuild } from "../../main/feature-builds";


async function desktopIssueArtifactRequired(): Promise<never> {
	throw new Error("Open the desktop app to add an issue artifact.");
}

export const aoBridge: AoBridge =
	window.ao ??
	({
		wrapped: {
			stats: async () => null,
			prefetch: () => undefined,
		},
		triage: {
			launch: async () => ({ ok: false, error: "report.desktopRequired" as const }),
		},
		awake: {
			pushes: false,
			onState: () => () => undefined,
		},
		dictation: {
			start: async () => false,
			stop: async () => undefined,
			cancel: async () => undefined,
			authorize: async () => ({ granted: true }),
			onEvent: () => () => undefined,
		},
		app: {
			getVersion: async () => "0.0.0-preview",
			flushStorage: () => undefined,
			chooseDirectory: async () => null,
			chooseDirectories: async () => [],
			chooseZipFile: async () => null,
			checkGitRepository: async () => true,
			openExternal: async (url: string) => {
				window.open(url, "_blank", "noopener,noreferrer");
			},
			showPrivacyGuide: async () => undefined,
			updatePrivacyGuide: async () => false,
			closePrivacyGuide: async () => undefined,
			getAppPrivacy: async () => undefined,
			requestAppPrivacy: async () => undefined,
			openChromeExtensions: async () => undefined,
			scanImportFolder: async ({ path }) => ({ path, repos: [] }),
			checkAncestorRepo: async () => undefined,
		getRepositoryBranch: async () => undefined,
		getGitHubLogin: async (_repoPath?: string) => "",
		findArtifactIssues: desktopIssueArtifactRequired,
		publishIssueArtifact: desktopIssueArtifactRequired,
		listGitHubRepos: async () => [],
		getCachedGitHubOwners: async () => [],
		refreshGitHubOwners: async () => [],
		checkGitHubRepositoryAvailability: async () => ({ available: true }),
			getPathForFile: () => "",
			onOpenFolderPath: () => () => undefined,
			onOpenSessionDeepLink: () => () => undefined,
			onNewSessionShortcut: () => () => undefined,
			onKeyboardShortcutsHelp: () => () => undefined,
			onQuitConfirmRequest: () => () => undefined,
			resolveQuitConfirm: () => undefined,
			onExitFeedbackRequest: () => () => undefined,
			onExitFeedbackSecondClose: () => () => undefined,
			reportExitFeedback: () => undefined,
			onNewShellTerminalShortcut: () => () => undefined,
			onCloseShellTerminalShortcut: () => () => undefined,
			setCloseShellTerminalShortcutEnabled: () => undefined,
			setChatDraftRisk: () => undefined,
			onChatDraftFlushRequest: () => () => undefined,
			resolveChatDraftFlush: () => undefined,
			onOpenSettingsShortcut: () => () => undefined,
			onPreviousSessionShortcut: () => () => undefined,
			onNextSessionShortcut: () => () => undefined,
			onPreviousTabShortcut: () => () => undefined,
			onNextTabShortcut: () => () => undefined,
			onShortcut: () => () => undefined,
			onShortcutPressed: () => () => undefined,
			reportSessionsShown: () => undefined,
			setMenuAvailability: () => undefined,
			onMenuAction: () => () => undefined,
			onScrollPhase: () => () => undefined,
		},
		terminal: {
			saveDroppedFile: async () => "",
			setFocused: () => undefined,
			onFontSizeShortcut: () => () => undefined,
		},
		artifactZoom: {
			setEngaged: () => undefined,
			onShortcut: () => () => undefined,
		},
		artifactEscape: {
			setArmed: () => undefined,
			onEscape: () => () => undefined,
		},
		window: {
			getZoomFactor: async () => 1,
			onZoomFactor: () => () => undefined,
			isMaximized: async () => false,
			onMaximized: () => () => undefined,
			isFullScreen: async () => false,
			onFullScreen: () => () => undefined,
			isFocused: async () => (typeof document !== "undefined" ? document.hasFocus() : true),
			onFocused: (listener: (focused: boolean) => void) => {
				if (typeof window === "undefined") return () => undefined;
				const onFocus = () => listener(true);
				const onBlur = () => listener(false);
				window.addEventListener("focus", onFocus);
				window.addEventListener("blur", onBlur);
				return () => {
					window.removeEventListener("focus", onFocus);
					window.removeEventListener("blur", onBlur);
				};
			},
			dragStart: () => undefined,
			dragMove: () => undefined,
			dragEnd: () => undefined,
		},
		theme: {
			set: async () => undefined,
			systemAppearance: async (): Promise<"light" | "dark"> => (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"),
			persistTerminal: async () => undefined,
			setWindowBackground: async () => undefined,
			setWindowTranslucent: async () => undefined,
		},
		menu: {
			action: async () => undefined,
			notifyShellFocus: () => undefined,
		},
		clipboard: {
			writeText: async (text: string) => {
				if (navigator.clipboard?.writeText) {
					await navigator.clipboard.writeText(text);
				}
			},
			readText: async () => (navigator.clipboard?.readText ? navigator.clipboard.readText() : ""),
			writeImage: async (bytes: Uint8Array) => {
				await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(bytes)], { type: "image/png" }) })]);
			},
		},
		chatImage: {
			fetch: async (url: string) => {
				const response = await fetch(url);
				if (!response.ok) throw new Error(`Image request failed (${response.status})`);
				const blob = await response.blob();
				return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type };
			},
			save: async ({ name, bytes }: { name: string; bytes: Uint8Array }) => {
				const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
				const link = document.createElement("a");
				link.href = url;
				link.download = name;
				link.click();
				setTimeout(() => URL.revokeObjectURL(url), 0);
				return true;
			},
		},
		artifactMedia: { save: async () => null },
		slides: { exportPdf: async () => false },
		// Outside the desktop app a made link is remembered for this page only.
		sessionShareUrls: (() => {
			const urls = new Map<string, string>();
			return {
				remember: async (baseUrl: string, linkId: string, url: string) => {
					urls.set(`${baseUrl} ${linkId}`, url);
				},
				recall: async (baseUrl: string, linkIds: readonly string[]) =>
					Object.fromEntries(linkIds.flatMap((id) => {
						const url = urls.get(`${baseUrl} ${id}`);
						return url ? [[id, url]] : [];
					})),
				forget: async (baseUrl: string, linkIds: readonly string[]) => {
					for (const id of linkIds) urls.delete(`${baseUrl} ${id}`);
				},
			};
		})(),
		// Publishing reads local files in the main process: desktop only.
		cloudMove: {
			uploadArtifacts: async () => {
				throw new AoError("ARTIFACT_COPY_DESKTOP_REQUIRED", "Copying artifact files requires the desktop app.");
			},
			downloadArtifacts: async () => {
				throw new AoError("ARTIFACT_COPY_DESKTOP_REQUIRED", "Copying artifact files requires the desktop app.");
			},
			cancelArtifacts: () => undefined,
			onArtifactsProgress: () => () => undefined,
		},
		cloudShare: {
			available: async () => false,
			inspect: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			list: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			hostLinks: async () => [],
			publish: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			cancel: async () => undefined,
			setAccess: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			grants: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			invite: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			removeGrant: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			unpublish: async () => {
				throw new Error("Sharing needs the Orchestrator desktop app.");
			},
			onProgress: () => () => undefined,
		},
		cloudArtifact: {
			fetch: async (url: string, maxBytes?: number) => {
				const response = await fetch(url);
				if (!response.ok) throw new Error(`Artifact request failed (${response.status})`);
				return maxBytes === undefined ? new Uint8Array(await response.arrayBuffer()) : readLimitedBody(response, maxBytes);
			},
			fetchShared: async () => {
				throw new AoError("SHARED_ARTIFACT_NEEDS_DESKTOP", "Reading a shared artifact needs the desktop app");
			},
			openFolder: async () => {
				throw new Error("Opening a folder needs the desktop app");
			},
			onFrameNavigated: () => () => undefined,
		},
		artifactSnapshot: {
			paint: async () => null,
			request: async () => false,
		},
		daemon: {
			getStatus: async () => ({
				state: "stopped",
				message: "Electron preload is not available in browser preview.",
			}),
			start: async () => ({ state: "starting" }),
			stop: async () => ({ state: "stopped" }),
			restart: async () => ({ state: "starting" }),
			onStatus: () => () => undefined,
		},
		agentLogin: { request: async () => null },
		sideChats: import.meta.env.VITE_NO_ELECTRON === "1" ? createWebSideCloseBridge() : {
			protocolVersion: SIDE_CLOSE_PROTOCOL_VERSION,
			mode: "desktop",
			capture: async () => { throw new Error("Desktop side chat bridge is unavailable. Reload the desktop app."); },
			requestClose: async () => { throw new Error("Desktop side chat bridge is unavailable. Reload the desktop app."); },
			getCloseState: async () => { throw new Error("Desktop side chat bridge is unavailable. Reload the desktop app."); },
			onCloseStateChanged: () => () => {},
		},
		editorHandoff: {
			pathAction: async () => { throw new Error("Desktop app is required to open local paths."); },
			getState: async () => ({
				targets: [],
				preferredEditorId: "cursor",
				workspaceAvailable: false,
				unavailableReason: "Desktop app is required to open a workspace.",
			}),
			getEditors: async () => ({ editors: [], preferredEditorId: "cursor" }),
			setPreferredEditor: async () => {
				throw new Error("Desktop app is required to choose an editor.");
			},
			open: async () => {
				throw new Error("Desktop app is required to open a workspace.");
			},
			openArtifacts: async () => {
				throw new AoError("ARTIFACT_OPEN_DESKTOP_REQUIRED", "Desktop app is required to open artifacts.");
			},
			openArtifactInBrowser: async () => {
				throw new AoError("ARTIFACT_OPEN_DESKTOP_REQUIRED", "Desktop app is required to open artifacts.");
			},
			copyWorkspacePath: async () => {
				throw new Error("Desktop app is required to copy a workspace path.");
			},
		},
		localFile: {
			inspect: async () => {
				throw new AoError("LOCAL_FILE_DESKTOP_REQUIRED", "Desktop app is required to open local files.");
			},
			openInDefaultApp: async () => {
				throw new AoError("LOCAL_FILE_DESKTOP_REQUIRED", "Desktop app is required to open local files.");
			},
		},
		telemetry: {
			getBootstrap: async () => null,
			getAnalyticsOptOut: async () => false,
			setAnalyticsOptOut: async (optedOut: boolean) => optedOut,
			onAnalyticsOptOut: () => () => undefined,
			setCloudUser: async () => false,
			setPlan: async () => false,
			getGithubLogin: async () => null,
			getLifetimeSessions: async () => null,
			getDaemonVersion: async () => null,
			getSessionStates: async () => null,
			takeLaunchStart: async () => null,
			takeResourceSummary: async () => null,
			launchSteps: async () => null,
			claimFirstOpen: async () => "ineligible" as const,
			claimWebDownload: async () => null,
			sendExitFeedbackEvent: () => undefined,
			getPolicy: async () => ({ eventsEnabled: false, consentGeneration: "preview", updatedAt: new Date(0).toISOString(), acknowledged: false, state: "applied", environmentVeto: true, durabilitySupported: false, reason: "environment_veto" }),
			setEventsEnabled: async () => ({ eventsEnabled: false, consentGeneration: "preview", updatedAt: new Date(0).toISOString(), acknowledged: false, state: "applied", environmentVeto: true, durabilitySupported: false, reason: "environment_veto" }),
			onPolicy: () => () => false,
			onClearQueues: () => () => false,
			capture: async () => false,
		},
		browser: {
			nativeCompositionEnabled: false,
			reconnectRuntime: async () => undefined,
			giveBack: async () => undefined,
			setAgentTurns: async () => undefined,
			getRuntimeState: async () => ({ connected: false, connecting: false, rejected: false }),
			ensure: async (sessionId: string) => ({
				viewId: `preview:${sessionId}`,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
			setBounds: () => undefined,
			onBoundsApplied: () => () => undefined,
			setOverlayOpen: () => undefined,
			navigate: async ({ viewId, url }) => ({
				viewId,
				url,
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
			historySuggestions: async () => [],
			historyFavicon: async () => undefined,
			userBrowser: async () => null,
			openInUserBrowser: async () => ({ name: "", chrome: false }),
			clear: async (viewId: string) => ({
				viewId,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
			goBack: async (viewId: string) => ({
				viewId,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
			goForward: async (viewId: string) => ({
				viewId,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
			reload: async (viewId: string) => ({
				viewId,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
			stop: async (viewId: string) => ({
				viewId,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
			getFindState: async (viewId: string) => ({
				viewId,
				tabId: "t1",
				query: "",
				activeMatchOrdinal: 0,
				matches: 0,
				finalUpdate: true,
			}),
			findInPage: async ({ viewId, query }) => ({
				viewId,
				tabId: "t1",
				query,
				activeMatchOrdinal: 0,
				matches: 0,
				finalUpdate: true,
			}),
			stopFindInPage: async ({ viewId }) => ({
				viewId,
				tabId: "t1",
				query: "",
				activeMatchOrdinal: 0,
				matches: 0,
				finalUpdate: true,
			}),
			captureScreenshot: async () => {
				throw new Error("Desktop app is required to take a browser screenshot.");
			},
			downloads: {
				list: async () => ({ downloads: [] }),
				action: async () => ({ downloads: [] }),
				clear: async () => ({ downloads: [] }),
				onChanged: () => () => { /* preview has no native download events */ },
			},
			getTabs: async (viewId: string) => ({ viewId, activeTabId: "t1", tabs: [] }),
			selectTab: async ({ viewId, tabId }) => ({ viewId, activeTabId: tabId, tabs: [] }),
			closeTab: async ({ viewId }) => ({ viewId, activeTabId: "", tabs: [] }),
			detachAgentTabs: async (viewId: string) => ({ viewId, activeTabId: "", tabs: [] }),
			muteTab: async ({ viewId, tabId }) => ({ viewId, activeTabId: tabId, tabs: [] }),
			openTab: async ({ viewId }) => ({ viewId, activeTabId: "", tabs: [] }),
			getProfile: async (viewId) => ({ viewId, profileId: null, temporary: true }),
			showProfileMenu: async () => undefined,
			selectProfile: async () => undefined,
			notifyPanelUsed: () => undefined,
			notifyPanelBlur: () => undefined,
			onUsage: () => () => undefined,
			setNewTabsInCloud: () => undefined,
			onNewTab: () => () => undefined,
			onFocusLocation: () => () => undefined,
			onFindOpen: () => () => undefined,
			onReopenClosedTab: () => () => undefined,
			onClosePanel: () => () => undefined,
			devtools: async ({ viewId, operation }) => ({
				viewId,
				open: operation !== "close",
				activeTabId: "",
			}),
			destroy: () => undefined,
			setAnnotationMode: async () => undefined,
			completeAnnotation: async () => undefined,
			discardAnnotations: async () => undefined,
			annotationAction: async () => undefined,
			onNavState: () => () => undefined,
			onFindState: () => () => undefined,
			onPageFocus: () => () => undefined,
			onTabsState: () => () => undefined,
			onAgentActivity: () => () => undefined,
			onRuntimeState: () => () => undefined,
			onDevToolsState: () => () => undefined,
			onProfileState: () => () => undefined,
			onProfileManage: () => () => undefined,
			onProfileSwitchConfirm: () => () => undefined,
			onProfileSwitchFailed: () => () => undefined,
			onAnnotationSubmit: () => () => undefined,
			onAnnotationCancel: () => () => undefined,
			onAnnotationState: () => () => undefined,
		},
		vault: {
			list: async () => ({ available: false, items: [] }),
			save: async () => {
				throw new AoError("VAULT_DESKTOP_REQUIRED", "Saved passwords need the desktop app");
			},
			delete: async () => undefined,
			audit: async () => [],
			reset: async () => undefined,
		},
		browserProfiles: {
			list: async () => ({ profiles: [], defaultProfileId: null }),
			create: async (name: string) => {
				const now = new Date().toISOString();
				return { id: `preview-${name}`, name, createdAt: now, updatedAt: now };
			},
			rename: async ({ id, name }) => {
				const now = new Date().toISOString();
				return { id, name, createdAt: now, updatedAt: now };
			},
			clear: async () => undefined,
			usage: async () => ({ sessions: [] }),
			delete: async () => ({}),
			setDefault: async () => undefined,
			hasSiteData: async () => true,
			discoverImportSources: async () => ({ sources: [] }),
			import: async () => ({ sourceName: "", entries: [] }),
			onImportProgress: () => () => undefined,
		},
		attention: {
			get: async () => false,
			onChange: () => () => undefined,
		},
		notifications: {
			show: async () => undefined,
			setBadge: async () => undefined,
			keepAlertingInBackground: async () => undefined,
			devBounce: async () => undefined,
			onClick: () => () => undefined,
			onPlaySound: () => () => undefined,
			reportSoundFailure: () => undefined,
		},
		tray: {
			setAttentionState: () => undefined,
			onOpenOrchestrator: () => () => undefined,
		},
		appState: {
			firstRunLaunch: () => false,
			sideBySide: () => false,
			localOnly: () => false,
			getMigration: async () => ({ status: "pending" }),
			setMigration: async () => undefined,
			getExperimentCohort: async () => null,
			claimFirstRunExperimentExposure: async () => false,
			getFirstRunProjectPrompt: async () => "seen" as const,
			markFirstRunProjectPromptSeen: async () => undefined,
		},
		cliLink: {
			inspect: async () => ({ ok: false as const, code: "unsupported" as const, message: "The desktop app is required to install the ao command." }),
			link: async () => ({ ok: false as const, code: "unsupported" as const, message: "The desktop app is required to install the ao command." }),
			unlink: async () => ({ ok: false as const, code: "unsupported" as const, message: "The desktop app is required to install the ao command." }),
			addToPath: async () => ({ ok: false as const, code: "unsupported" as const, message: "The desktop app is required to install the ao command." }),
		},
		cliShadow: {
			inspect: async () => ({ kind: "unknown" as const }),
			replace: async () => ({ ok: false as const, code: "io" as const, message: "Not available in this environment." }),
			reveal: async () => undefined,
		},
		updateSettings: {
			get: async () => ({ enabled: false, channel: "latest", nightlyAck: false, feature: null, macDifferentialUpdates: false }),
			set: async () => undefined,
			setMacDifferentialUpdates: async () => undefined,
		},
		systemLoad: {
			// The browser preview has no main process; cloud suggestions then read no load.
			read: async () => {
				throw new AoError("SYSTEM_LOAD_UNAVAILABLE", "System load requires the desktop app.");
			},
		},
		uiSettings: {
			get: async () => ({ ...DEFAULT_UI_SETTINGS }),
			set: async (settings) => coerceUiSettings({ ...DEFAULT_UI_SETTINGS, ...settings }),
		},
		keybindings: {
			get: async () => ({}),
			set: async (overrides) => overrides,
			setRecording: async () => undefined,
		},
		updates: {
			getStatus: async () => ({ state: "idle" }),
			check: async () => undefined,
			returnHome: async () => undefined,
			download: async () => undefined,
			install: async () => undefined,
			isPostUpdateRelaunch: async () => false,
			relaunch: async () => undefined,
			shellShown: () => undefined,
			onStatus: () => () => undefined,
			onTelemetry: () => () => undefined,
		},
		featureBuilds: {
			list: async () => [],
			getActive: async () => null,
		},
		// Lending needs the desktop app; the web build shows the row as off.
		cloudLend: {
			status: async () => ({ screen: false, signedIn: false, state: "off" as const }),
			setScreen: async () => { throw new AoError("CLOUD_LEND_NEEDS_DESKTOP", "Lending this computer needs the desktop app."); },
			onChanged: () => () => undefined,
		},
		// The daemon-served web build has no Electron bridge and so no access to
		// ~/.ao/remotes.json. Reporting no hosts leaves the UI showing local only,
		// which is the truth there.
		remotes: {
			list: async () => [],
			syncAccountHosts: async () => undefined,
			rename: async () => { throw new Error("remote hosts need the desktop app"); },
			linkAccountHost: async () => { throw new Error("remote hosts need the desktop app"); },
			add: async () => "offline" as const,
			update: async () => "offline" as const,
			remove: async () => undefined,
			takePendingAddLink: async () => null,
			onAddLink: () => () => undefined,
			connect: async () => { throw new Error("remote hosts need the desktop app"); },
			disconnect: async () => undefined,
			hostUpdate: async () => null,
			checkHostUpdate: async () => { throw new AoError("REMOTE_HOSTS_NEED_DESKTOP", "remote hosts need the desktop app"); },
			startHostUpdate: async () => { throw new AoError("REMOTE_HOSTS_NEED_DESKTOP", "remote hosts need the desktop app"); },
			logHarnessSync: async () => undefined,
			computerName: async () => { throw new Error("remote hosts need the desktop app"); },
			setLend: async () => { throw new Error("remote hosts need the desktop app"); },
			startMove: async () => { throw new AoError("REMOTE_HOSTS_NEED_DESKTOP", "remote hosts need the desktop app"); },
			onLendChanged: () => () => undefined,
			previewUrl: async (_hostId: string, _sessionId: string, sourceUrl: string) => sourceUrl,
			previewUrls: async (_hostId: string, requests: Array<{ sessionId: string; sourceUrl: string }>) => requests.map(({ sourceUrl }) => sourceUrl),
			resolvePreviewUrl: async (_hostId: string, _sessionId: string, viewedUrl: string) => viewedUrl,
			agentBrowserUrl: async () => "",
			externalUrl: async (_hostId: string, url: string) => url,
			loopbackReach: async () => false,
		},
		cloud: {
			getSession: async () => null,
			signIn: async () => undefined,
			signOut: async () => undefined,
			finishPaneSplit: async () => undefined,
			claimPaneSplit: async () => false,
			providerAuthAvailable: async () => false,
			cancelProviderAuth: async () => undefined,
			connectProviderAuth: async () => {
				throw new Error("Cloud provider sign-in requires the desktop app.");
			},
			localAuthAvailable: async () => false,
			localRegister: async () => {
				throw new Error("Orchestrator Cloud sign-in requires the desktop app.");
			},
			localLogin: async () => {
				throw new Error("Orchestrator Cloud sign-in requires the desktop app.");
			},
			onSessionChanged: () => () => undefined,
			onSignInState: () => () => undefined,
			completeSignInLink: async () => ({ ok: false as const, reason: "invalid_link" as const }),
			setSignInLinkPromptOpen: () => undefined,
			onOpenShareLink: () => () => undefined,
			takePendingShareLink: async () => null,
			onOpenSharedArtifact: () => () => undefined,
			takePendingSharedArtifact: async () => null,
			onSlackReturn: () => () => undefined,
			takePendingSlackReturn: async () => null,
			openSharedArtifactWindow: async () => undefined,
			pushFolderToRepository: async () => ({ status: "error", code: "invalid_request", message: "Uploading folders requires the desktop app." }),
			previewFolderUpload: async () => ({ status: "error", code: "invalid_request", message: "Uploading folders requires the desktop app." }),
			prepareBrowserSignins: async () => { throw new AoError("DESKTOP_ONLY", "Browser sign-ins require the desktop app."); },
			sendBrowserSignins: async () => { throw new AoError("DESKTOP_ONLY", "Browser sign-ins require the desktop app."); },
			discardBrowserSignins: async () => undefined,
			clearBrowserSignins: async () => { throw new AoError("DESKTOP_ONLY", "Browser sign-ins require the desktop app."); },
			takePendingSignIn: async () => null,
		},
		cloudCp: {
			request: async () => {
				throw new Error("Orchestrator Cloud requests require the desktop app.");
			},
			requestBinary: async () => {
				throw new Error("Orchestrator Cloud requests require the desktop app.");
			},
			cancelBinary: () => undefined,
			openStream: async () => {
				throw new Error("Orchestrator Cloud event streams require the desktop app.");
			},
			closeStream: () => undefined,
			onStreamEvent: () => () => undefined,
			agentBrowserUrl: async () => "",
			desktopEndpoint: async () => null,
		},
	} satisfies AoBridge);
