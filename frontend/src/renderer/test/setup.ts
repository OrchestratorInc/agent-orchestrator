import { afterAll, beforeEach, expect } from "vitest";
import { resetAgentLoginLifecycle } from "../lib/agent-login-lifecycle";
import { resetTileCopyBucketForTest } from "../lib/cloud-tile-bucket";
import { setLoadingDelayForTest } from "../lib/loading-delay";
import { forgetQuestionDraftsForTest } from "../components/chat/questionDrafts";
import { useHarnessAutoUpdateStore } from "../stores/harness-auto-update-store";

// Login lifecycle state is module-wide; a retained disposal must not leak into
// the next test.
beforeEach(() => resetAgentLoginLifecycle());

// The Add Project Cloud tile's copy is a per-install experiment drawn at random:
// tests see the control copy unless one pins another bucket.
beforeEach(() => resetTileCopyBucketForTest(99));

beforeEach(() => setLoadingDelayForTest(0));

// A question's unfinished answers are kept module-wide by request id, which tests reuse.
beforeEach(() => forgetQuestionDraftsForTest());

// Automatic agent updates are on by default; tests opt in so a rendered notice never starts an install.
beforeEach(() => useHarnessAutoUpdateStore.setState({ enabled: false }));

// Guard: Node-environment tests have no DOM, so skip loading jest-dom,
// i18n catalogs, and DOM stubs unless a window exists.
if (typeof window !== "undefined") {
	const [
		,
		jestDomMatchersModule,
		{ appI18n, APP_LOCALES },
		{ coerceUiSettings, DEFAULT_UI_SETTINGS },
		{ appShortcutBus },
		nodeFs,
		nodePath,
	] = await Promise.all([
		import("@testing-library/jest-dom/vitest"),
		import("@testing-library/jest-dom/matchers"),
		import("../i18n"),
		import("../../shared/ui-locale"),
		import("./app-shortcut-bus"),
		import("node:fs"),
		import("node:path"),
	]);

	// The app loads non-English catalogs on demand. Component tests occasionally
	// read other locales synchronously (getFixedT, t after changeLanguage), so
	// load a non-English catalog synchronously on first request instead of
	// parsing all 9 non-English JSON bundles (~4.8 MB) on every jsdom test file.
	const knownLocales = new Set<string>(APP_LOCALES);
	const i18nDir = nodePath.resolve(import.meta.dirname, "../i18n");
	const ensureLocaleLoaded = (lng: unknown): void => {
		const list = typeof lng === "string" ? [lng] : Array.isArray(lng) ? lng : [];
		for (const code of list) {
			if (typeof code !== "string" || code === "en" || !knownLocales.has(code)) continue;
			if (appI18n.hasResourceBundle(code, "translation")) continue;
			const catalogPath = nodePath.join(i18nDir, `${code}.json`);
			if (!nodeFs.existsSync(catalogPath)) continue;
			const catalog = JSON.parse(nodeFs.readFileSync(catalogPath, "utf8")) as Record<string, string | string[]>;
			appI18n.addResourceBundle(code, "translation", catalog, true, true);
		}
	};

	const origChangeLanguage = appI18n.changeLanguage.bind(appI18n);
	appI18n.changeLanguage = ((lng?: string, callback?: Parameters<typeof origChangeLanguage>[1]) => {
		ensureLocaleLoaded(lng);
		return origChangeLanguage(lng, callback);
	}) as typeof appI18n.changeLanguage;

	const origGetFixedT = appI18n.getFixedT.bind(appI18n) as (...args: unknown[]) => unknown;
	appI18n.getFixedT = ((...args: unknown[]) => {
		ensureLocaleLoaded(args[0]);
		return origGetFixedT(...args);
	}) as typeof appI18n.getFixedT;

	const origT = appI18n.t.bind(appI18n) as unknown as (...args: unknown[]) => unknown;
	appI18n.t = ((...args: unknown[]) => {
		const opts = args[1];
		if (opts && typeof opts === "object" && "lng" in opts) {
			ensureLocaleLoaded((opts as { lng?: unknown }).lng);
		}
		return origT(...args);
	}) as unknown as typeof appI18n.t;

	const origGetResourceBundle = appI18n.getResourceBundle.bind(appI18n);
	appI18n.getResourceBundle = ((lng: string, ns: string) => {
		ensureLocaleLoaded(lng);
		return origGetResourceBundle(lng, ns);
	}) as typeof appI18n.getResourceBundle;

	// Vitest 4 can load the convenience entry against a different matcher
	// instance. Register the matchers on the active test runtime as well.
	const { default: defaultMatchers, ...namedMatchers } = jestDomMatchersModule;
	expect.extend(Object.keys(namedMatchers).length > 0 ? namedMatchers : defaultMatchers);
	const emptyRect = () => ({
		bottom: 0,
		height: 0,
		left: 0,
		right: 0,
		top: 0,
		width: 0,
		x: 0,
		y: 0,
		toJSON: () => ({}),
	});

	// JSDOM does not implement the selection geometry rich text editors use to
	// keep the caret visible. Lexical only reads these values; zero geometry is
	// sufficient for component tests.
	if (!Range.prototype.getBoundingClientRect) {
		Range.prototype.getBoundingClientRect = emptyRect;
	}
	if (!Range.prototype.getClientRects) {
		Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
	}
	if (!(Text.prototype as Text & { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect) {
		Object.defineProperty(Text.prototype, "getBoundingClientRect", {
			configurable: true,
			value: emptyRect,
		});
	}
	if (typeof globalThis.ClipboardEvent === "undefined") {
		Object.defineProperty(globalThis, "ClipboardEvent", {
			configurable: true,
			value: class ClipboardEventStub extends Event {},
		});
	}

	class ResizeObserverStub {
		observe() {}
		unobserve() {}
		disconnect() {}
	}

	Object.defineProperty(window, "ResizeObserver", {
		configurable: true,
		writable: true,
		value: ResizeObserverStub,
	});

	// jsdom's rAF tracks pending callbacks around a single setInterval, which
	// wedges after vi.useFakeTimers()/useRealTimers() if a frame was queued.
	const pendingAnimationFrames = new Map<number, () => void>();
	window.requestAnimationFrame = (callback) => {
		const clearTimer = window.clearTimeout;
		const id = window.setTimeout(() => {
			pendingAnimationFrames.delete(id);
			if (typeof window === "undefined") return;
			callback(performance.now());
		}, 16);
		pendingAnimationFrames.set(id, () => {
			if (typeof window !== "undefined") clearTimer.call(window, id);
		});
		return id;
	};
	window.cancelAnimationFrame = (id) => {
		const cancel = pendingAnimationFrames.get(id);
		pendingAnimationFrames.delete(id);
		if (cancel) cancel();
		else window.clearTimeout(id);
	};
	afterAll(() => {
		for (const cancel of pendingAnimationFrames.values()) cancel();
		pendingAnimationFrames.clear();
	});

	// jsdom has no Web Animations API. Components that animate from a
	// requestAnimationFrame callback (the file tree's expand slide) would
	// otherwise throw after their test has already passed.
	if (typeof HTMLElement.prototype.animate !== "function") {
		Object.defineProperty(HTMLElement.prototype, "animate", {
			configurable: true,
			writable: true,
			value: () => ({ cancel() {}, finish() {}, addEventListener() {}, removeEventListener() {}, finished: Promise.resolve() }),
		});
	}

	// jsdom does not implement Element.scrollTo. Chat find repaints from a
	// timer, so a test that finishes first would otherwise see an unhandled
	// "scrollTo is not a function" after it has passed.
	// On Element, where tests that need a spy install it, so theirs replaces this one.
	if (typeof Element.prototype.scrollTo !== "function") {
		Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, writable: true, value: () => {} });
	}

	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		writable: true,
		value: (query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
			addListener: () => undefined,
			removeListener: () => undefined,
			dispatchEvent: () => false,
		}),
	});

	const localStorageStub = (() => {
		const values = new Map<string, string>();
		return {
			get length() { return values.size; },
			key: (index: number) => [...values.keys()][index] ?? null,
			clear: () => values.clear(),
			getItem: (key: string) => values.get(key) ?? null,
			removeItem: (key: string) => values.delete(key),
			setItem: (key: string, value: string) => values.set(key, value),
		};
	})();

	const installLocalStorage = () => {
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			writable: true,
			value: localStorageStub,
		});
	};
	installLocalStorage();
	// A test can spy on the getter and return a Storage that has no clear().
	// The next file's beforeEach calls clear(). Put the stub back first.
	beforeEach(() => {
		if (typeof window.localStorage?.clear !== "function") installLocalStorage();
	});

	HTMLCanvasElement.prototype.getContext = (() => ({})) as unknown as typeof HTMLCanvasElement.prototype.getContext;

	Element.prototype.hasPointerCapture = (() => false) as typeof Element.prototype.hasPointerCapture;
	Element.prototype.setPointerCapture = (() => undefined) as typeof Element.prototype.setPointerCapture;
	Element.prototype.releasePointerCapture = (() => undefined) as typeof Element.prototype.releasePointerCapture;
	Element.prototype.scrollIntoView = (() => undefined) as typeof Element.prototype.scrollIntoView;
	document.elementFromPoint = (() => null) as typeof document.elementFromPoint;

	window.ao = {
		wrapped: { stats: async () => null, prefetch: () => undefined },
		triage: { launch: async () => ({ ok: true }) },
		awake: {
			pushes: false,
			onState: () => () => undefined,
		},
		dictation: {
			start: async () => true,
			stop: async () => undefined,
			cancel: async () => undefined,
			authorize: async () => ({ granted: true }),
			onEvent: () => () => undefined,
		},
		app: {
			getVersion: async () => "0.0.0-test",
			flushStorage: () => undefined,
			chooseDirectory: async () => null,
			chooseDirectories: async () => [],
			chooseZipFile: async () => null,
			checkGitRepository: async () => true,
			openExternal: async () => undefined,
			showPrivacyGuide: async () => undefined,
			updatePrivacyGuide: async () => false,
			closePrivacyGuide: async () => undefined,
			getAppPrivacy: async () => undefined,
			requestAppPrivacy: async () => undefined,
			openChromeExtensions: async () => undefined,
			scanImportFolder: async ({ path }: { path: string }) => ({ path, repos: [] }),
			checkAncestorRepo: async () => undefined,
			getRepositoryBranch: async () => undefined,
			getGitHubLogin: async (_repoPath?: string) => "",
			findArtifactIssues: async () => [],
			publishIssueArtifact: async () => { throw new Error("GitHub is unavailable in this test."); },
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
			onShortcut: (listener: Parameters<typeof appShortcutBus.subscribe>[0]) => appShortcutBus.subscribe(listener),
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
			isFocused: async () => true,
			onFocused: () => () => undefined,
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
			writeText: async () => undefined,
			readText: async () => "",
			writeImage: async () => undefined,
		},
		chatImage: {
			fetch: async () => ({ bytes: new Uint8Array(), mimeType: "image/png" }),
			save: async () => true,
		},
		artifactMedia: { save: async () => null },
		slides: { exportPdf: async () => false },
		sessionShareUrls: {
			remember: async () => undefined,
			recall: async () => ({}),
			forget: async () => undefined,
		},
		cloudShare: {
			available: async () => true,
			inspect: async () => ({ name: "", size: 0, unsupported: false, fingerprint: "" }),
			list: async () => ({ shares: [], limit: 3, used: 0, unlimited: false, privateLinks: false }),
			hostLinks: async () => [],
			publish: async () => ({ status: "cancelled" as const }),
			cancel: async () => undefined,
			unpublish: async () => undefined,
			setAccess: async () => {
				throw new Error("not stubbed");
			},
			grants: async () => ({ people: [], teams: [], workspaces: [] }),
			invite: async () => ({ people: [], teams: [], workspaces: [] }),
			removeGrant: async () => undefined,
			onProgress: () => () => undefined,
		},
		cloudMove: {
			uploadArtifacts: async () => ({ left: [] }),
			downloadArtifacts: async () => ({ files: [], left: [] }),
			cancelArtifacts: () => undefined,
			onArtifactsProgress: () => () => undefined,
		},
		cloudArtifact: {
			fetch: async () => new Uint8Array(),
			fetchShared: async () => ({ bytes: new Uint8Array(), name: "", contentType: "" }),
			openFolder: async () => undefined,
			onFrameNavigated: () => () => undefined,
		},
		artifactSnapshot: {
			paint: async () => null,
			request: async () => false,
		},
		daemon: {
			getStatus: async () => ({ state: "stopped" }),
			start: async () => ({ state: "starting" }),
			stop: async () => ({ state: "stopped" }),
			restart: async () => ({ state: "starting" }),
			onStatus: () => () => undefined,
		},
		agentLogin: { request: async () => null },
		sideChats: {
			protocolVersion: 1, mode: "desktop", capture: async () => undefined,
			requestClose: async () => { throw new Error("Install a close fixture before requesting deletion"); },
			getCloseState: async (sessionId: string) => ({ protocolVersion: 1, epoch: "test-daemon", revision: 0, recovery: "ready", sessionId, sides: [] }),
			onCloseStateChanged: () => () => {},
		},
	editorHandoff: {
			pathAction: async () => undefined,
			getState: async () => ({
				targets: [
					{ id: "cursor", name: "Cursor", kind: "editor" },
					{ id: "file-manager", name: "Finder", kind: "file_manager" },
					{ id: "terminal", name: "Terminal", kind: "terminal" },
				],
				preferredEditorId: "cursor",
				workspaceAvailable: true,
			}),
			getEditors: async () => ({ editors: [{ id: "cursor", name: "Cursor", kind: "editor" }], preferredEditorId: "cursor" }),
			setPreferredEditor: async (editorId) => editorId,
			open: async ({ targetId }) => {
				if (targetId === "file-manager") return { id: "file-manager", name: "Finder", kind: "file_manager" };
				if (targetId === "terminal") return { id: "terminal", name: "Terminal", kind: "terminal" };
				return { id: targetId ?? "cursor", name: "Cursor", kind: "editor" };
			},
			openArtifacts: async ({ targetId }) => targetId === "terminal"
				? { id: "terminal", name: "Terminal", kind: "terminal" }
				: { id: "file-manager", name: "Finder", kind: "file_manager" },
			openArtifactInBrowser: async () => undefined,
			copyWorkspacePath: async () => undefined,
		},
		localFile: {
			inspect: async () => { throw new Error("That file no longer exists."); },
			openInDefaultApp: async () => ({ outcome: "opened" as const }),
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
			getPolicy: async () => ({ eventsEnabled: false, consentGeneration: "test", updatedAt: new Date(0).toISOString(), acknowledged: false, state: "applied", environmentVeto: true, durabilitySupported: false }),
			setEventsEnabled: async () => ({ eventsEnabled: false, consentGeneration: "test", updatedAt: new Date(0).toISOString(), acknowledged: false, state: "applied", environmentVeto: true, durabilitySupported: false }),
			onPolicy: () => () => false,
			onClearQueues: () => () => false,
			capture: async () => false,
		},
		browser: {
			nativeCompositionEnabled: true,
			reconnectRuntime: async () => undefined,
			giveBack: async () => undefined,
			setAgentTurns: async () => undefined,
			getRuntimeState: async () => ({ connected: false, connecting: false, rejected: false }),
			ensure: async (sessionId: string) => ({
				viewId: `test:${sessionId}`,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		setBounds: () => undefined,
		onBoundsApplied: () => () => undefined,
		setOverlayOpen: () => undefined,
		navigate: async ({ viewId }: { viewId: string }) => ({
				viewId,
				url: "",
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
				viewId, tabId: "t1", query: "", activeMatchOrdinal: 0, matches: 0, finalUpdate: true,
			}),
			findInPage: async ({ viewId, query }) => ({
				viewId, tabId: "t1", query, activeMatchOrdinal: 1, matches: 1, finalUpdate: true,
			}),
			stopFindInPage: async ({ viewId }) => ({
				viewId, tabId: "t1", query: "", activeMatchOrdinal: 0, matches: 0, finalUpdate: true,
			}),
			captureScreenshot: async () => undefined,
			downloads: {
				list: async () => ({ downloads: [] }),
				action: async () => ({ downloads: [] }),
				clear: async () => ({ downloads: [] }),
				onChanged: () => () => { /* no-op test subscription */ },
			},
			getTabs: async (viewId: string) => ({ viewId, activeTabId: "t1", tabs: [] }),
			selectTab: async ({ viewId, tabId }) => ({ viewId, activeTabId: tabId, tabs: [] }),
			closeTab: async ({ viewId }) => ({ viewId, activeTabId: "", tabs: [] }),
			detachAgentTabs: async (viewId: string) => ({ viewId, activeTabId: "", tabs: [] }),
			muteTab: async ({ viewId, tabId }) => ({ viewId, activeTabId: tabId, tabs: [] }),
			openTab: async ({ viewId }) => ({ viewId, activeTabId: "", tabs: [] }),
			getProfile: async (viewId: string) => ({ viewId, profileId: null, temporary: true }),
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
				throw new Error("Saved passwords need the desktop app");
			},
			delete: async () => undefined,
			audit: async () => [],
			reset: async () => undefined,
		},
		browserProfiles: {
			list: async () => ({ profiles: [], defaultProfileId: null }),
			create: async (name: string) => {
				const now = new Date().toISOString();
				return { id: `test-${name}`, name, createdAt: now, updatedAt: now };
			},
			rename: async ({ id, name }: { id: string; name: string }) => {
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
			getFirstRunProjectPrompt: async () => "seen",
			markFirstRunProjectPromptSeen: async () => undefined,
		},
		cliLink: {
			inspect: async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" }),
			link: async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" }),
			unlink: async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" }),
			addToPath: async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" }),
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
			read: async () => ({ memory: { usedPct: 40, source: "free" as const }, onBattery: false, readAt: 0 }),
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
		remotes: {
			list: async () => [],
			syncAccountHosts: async () => undefined,
			rename: async () => false,
			linkAccountHost: async () => undefined,
			add: async () => "offline" as const,
			update: async () => "offline" as const,
			remove: async () => undefined,
			takePendingAddLink: async () => null,
			onAddLink: () => () => undefined,
			connect: async () => { throw new Error("no remote hosts in test bridge"); },
			disconnect: async () => undefined,
			hostUpdate: async () => null,
			checkHostUpdate: async () => { throw new Error("no remote hosts in test bridge"); },
			startHostUpdate: async () => { throw new Error("no remote hosts in test bridge"); },
			logHarnessSync: async () => undefined,
			computerName: async () => "Test computer",
			setLend: async () => undefined,
			startMove: async () => ({ ok: false, status: 501, body: {} }),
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
			claimPaneSplit: async () => true,
			providerAuthAvailable: async () => false,
			cancelProviderAuth: async () => undefined,
			connectProviderAuth: async () => undefined,
			localAuthAvailable: async () => false,
			localRegister: async () => {
				throw new Error("not available in tests");
			},
			localLogin: async () => {
				throw new Error("not available in tests");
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
			pushFolderToRepository: async () => ({ status: "error", code: "invalid_request", message: "not available in tests" }),
			previewFolderUpload: async () => ({ status: "ok", source: "import", leftOut: [] }),
			prepareBrowserSignins: async () => ({ token: "test", sites: [], warnings: [] }),
			sendBrowserSignins: async () => ({ sites: 0, cookies: 0, origins: 0, sessions: 0, failed: 0, skippedOrigins: 0, siteDataRefused: false, partitionedDropped: false }),
			discardBrowserSignins: async () => undefined,
			clearBrowserSignins: async () => ({ sites: 0, cookies: 0, origins: 0, sessions: 0, failed: 0, skippedOrigins: 0, siteDataRefused: false, partitionedDropped: false }),
			browserSigninsStatus: async () => ({ keepFromSessions: null }),
			keepBrowserSignins: async ({ keep }: { keep: boolean }) => ({ keepFromSessions: keep, sessions: 0, failed: 0 }),
			takePendingSignIn: async () => null,
		},
		cloudCp: {
			request: async () => ({ status: 401, headers: {}, body: "" }),
			requestBinary: async () => ({ status: 401, headers: {}, body: new Uint8Array() }),
			cancelBinary: () => undefined,
			openStream: async () => ({ streamId: "stream_test" }),
			closeStream: () => undefined,
			onStreamEvent: () => () => undefined,
			agentBrowserUrl: async () => "",
			desktopEndpoint: async () => null,
		},
	};
} // end if (typeof window !== "undefined")
