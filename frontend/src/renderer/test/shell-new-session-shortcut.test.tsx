import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CancelledError, type QueryClient } from "@tanstack/react-query";
import { Suspense, useLayoutEffect, useSyncExternalStore, type ComponentType, type PropsWithChildren } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppShortcutEvent, KeybindingOverrides } from "../../shared/shortcuts";
import { TooltipProvider } from "../components/ui/tooltip";
import { sessionUiKey } from "../lib/hosts";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { sidebarScope, writeSidebarSnapshot } from "../lib/sidebar-snapshot";
import { useSessionLinkNavigation } from "../lib/use-session-link-navigation";
import { useLocalSignInDialogStore } from "../stores/local-signin-dialog-store";
import { useUiStore } from "../stores/ui-store";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";

const shellMocks = vi.hoisted(() => {
	const state = {
		orchestratorMode: "v1" as "v1" | "v2",
		chatLinks: [] as string[],
		chatSource: undefined as "cloud" | undefined,
		newSessionListener: undefined as (() => void) | undefined,
		keyboardShortcutsListener: undefined as (() => void) | undefined,
		quitConfirmListener: undefined as ((request: { keepsRunning: boolean }) => void) | undefined,
		newShellTerminalListener: undefined as (() => void) | undefined,
		openSettingsListener: undefined as ((section?: string) => void) | undefined,
		previousSessionListener: undefined as (() => void) | undefined,
		nextSessionListener: undefined as (() => void) | undefined,
		appShortcutListeners: new Set<(event: AppShortcutEvent) => void>(),
		openFolderPathListener: undefined as ((path: string) => void) | undefined,
		sessionDeepLinkListener: undefined as ((rawUrl: string) => void) | undefined,
		remoteLoadedProjectHostIds: [] as string[],
		harnessNoticeEnabled: [] as boolean[],
		remoteLoadedSessionHostIds: [] as string[],
		cloudSessionStatus: "authenticated" as "loading" | "authenticated" | "unauthenticated",
		cloudClient: {} as Record<string, unknown>,
		cloudReady: false,
		cloudEnabled: false,
		cloudOrg: { org: undefined as { id: string } | undefined, isLoading: false },
		sharedCloudLoading: false,
		cloudBaseUrl: "",
		localAuth: false,
		signInStateListener: undefined as ((state: { phase: string; startedAt?: number }) => void) | undefined,
		remoteHostsState: null as null | { hosts: Array<{ hostId: string; status: string }>; listed: boolean; settled: boolean; refresh: () => Promise<void> },
		routeParams: {} as { hostId?: string; projectId?: string; sessionId?: string; orchestratorId?: string },
		routeSearch: {} as Record<string, unknown>,
		linkedSession: undefined as { sessionId: string; projectId: string; scope: "cloud" | "local" } | undefined,
		matchRouteTarget: null as string | null,
		workspaces: [] as WorkspaceSummary[],
		remoteWorkspaces: [] as WorkspaceSummary[],
		remoteFailedHostIds: [] as string[],
		openRemoteOrchestrator: undefined as ((hostId: string, projectId: string) => void) | undefined,
		removeRemoteProject: undefined as ((hostId: string, projectId: string) => void) | undefined,
		configureRemoteProject: undefined as ((hostId: string, projectId: string) => void) | undefined,
		workspaceQuery: {
			data: [] as WorkspaceSummary[],
			dataUpdatedAt: 0,
			isError: false,
			isSuccess: true,
		},
		daemonStatus: { state: "stopped" } as {
			state: "ready" | "starting" | "stopped" | "error";
			port?: number;
			pid?: number;
			code?: "not_ready";
		},
		shellValue: undefined as
				| {
						workspaceStartupState?: string;
						linkedTerminal?: { current: import("../lib/shell-context").LinkedTerminal | null };
						createProject?: (input: {
							path: string;
							defaultBranch?: string;
							workerAgent: string;
							orchestratorAgent: string;
							asWorkspace?: boolean;
							clonePreparationId?: string;
						}) => Promise<void>;
				  }
			| undefined,
	};
	return {
		navigate: vi.fn(),
		onNewSessionShortcut: vi.fn((listener: () => void) => {
			state.newSessionListener = listener;
			return vi.fn();
		}),
		onKeyboardShortcutsHelp: vi.fn((listener: () => void) => {
			state.keyboardShortcutsListener = listener;
			return vi.fn();
		}),
		onQuitConfirmRequest: vi.fn((listener: (request: { keepsRunning: boolean }) => void) => {
			state.quitConfirmListener = listener;
			return vi.fn();
		}),
		resolveQuitConfirm: vi.fn(),
		reportSessionsShown: vi.fn(),
		shellShown: vi.fn(),
		onNewShellTerminalShortcut: vi.fn((listener: () => void) => {
			state.newShellTerminalListener = listener;
			return vi.fn();
		}),
		openShellTerminalHost: vi.fn((_hostId?: string) => {}),
		openShellTerminal: vi.fn((input: { projectId?: string; sessionId?: string }) => ({
			handleId: "pending-shell:test",
			projectId: input.projectId,
			sessionId: input.sessionId,
			workingDir: "",
			title: "Terminal 1",
			createdAt: new Date().toISOString(),
			optimistic: true as const,
		})),
		onOpenSettingsShortcut: vi.fn((listener: (section?: string) => void) => {
			state.openSettingsListener = listener;
			return vi.fn();
		}),
		onPreviousSessionShortcut: vi.fn((listener: () => void) => {
			state.previousSessionListener = listener;
			return vi.fn();
		}),
		onNextSessionShortcut: vi.fn((listener: () => void) => {
			state.nextSessionListener = listener;
			return vi.fn();
		}),
		onShortcut: vi.fn((listener: (event: AppShortcutEvent) => void) => {
			state.appShortcutListeners.add(listener);
			return () => state.appShortcutListeners.delete(listener);
		}),
		router: {
			history: { canGoBack: vi.fn(() => true), back: vi.fn(), forward: vi.fn() },
			subscribe: vi.fn((_event: string, _listener: (event: { pathChanged: boolean; hrefChanged: boolean; fromLocation?: { state: { __TSR_index: number } }; toLocation: { pathname: string; href: string; state?: { __TSR_index: number; scopeReset?: boolean } } }) => void) => () => {}),
		},
		getPathForFile: vi.fn((file: File) => `/dropped/${file.name}`),
		onOpenFolderPath: vi.fn((listener: (path: string) => void) => {
			state.openFolderPathListener = listener;
			return vi.fn();
		}),
		onOpenSessionDeepLink: vi.fn((listener: (rawUrl: string) => void) => {
			state.sessionDeepLinkListener = listener;
			return vi.fn();
		}),
		// Bumped after each render of ShellRoute; see useShellMockState.
		stateVersion: { value: 0, listeners: new Set<() => void>() },
		getKeybindings: vi.fn(async () => ({})),
		setKeybindings: vi.fn(async (overrides: KeybindingOverrides) => overrides),
		setKeybindingRecording: vi.fn(async () => undefined),
		queryClient: {
			ensureQueryData: vi.fn(),
			fetchQuery: vi.fn(),
			getQueryCache: () => ({ findAll: () => [], subscribe: () => () => undefined }),
			getQueryData: vi.fn(),
			getQueryState: vi.fn(),
			invalidateQueries: vi.fn(),
			cancelQueries: vi.fn(),
			prefetchQuery: vi.fn(async () => undefined),
			refetchQueries: vi.fn(async () => undefined),
			getQueriesData: vi.fn((_filters?: { queryKey?: readonly unknown[] }): unknown[] => []),
			setQueryData: vi.fn(),
			setQueriesData: vi.fn(),
		},
		remoteDelete: vi.fn(),
		listRemoteHosts: vi.fn(async () => []),
		cloudSignIn: vi.fn(async () => undefined),
		retainSession: vi.fn(),
		seedProject: vi.fn(),
		state,
	};
});

vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQueryClient: () => shellMocks.queryClient,
	// TerminalCacheProvider owns reviewer queries in production. This shell-only
	// harness has no routed terminal children and intentionally omits a provider.
	useQueries: () => [],
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	createFileRoute: () => (options: unknown) => ({ options }),
	Outlet: () => shellMocks.state.chatLinks.length ? <CloudChatLinks /> : <input aria-label="Page draft" defaultValue="" />,
	useMatch: () => undefined,
	useNavigate: () => shellMocks.navigate,
	useRouter: () => shellMocks.router,
	useParams: () => shellMocks.state.routeParams,
	useSearch: () => shellMocks.state.routeSearch,
	useRouterState: ({
		select,
	}: {
		select: (state: { location: { search: unknown; pathname: string; state: { linkedSession: typeof shellMocks.state.linkedSession } }; matches: { pathname: string }[] }) => unknown;
	}) =>
		select({
			location: { state: { linkedSession: shellMocks.state.linkedSession }, search: shellMocks.state.routeSearch ?? {}, pathname: shellMocks.state.matchRouteTarget ?? "" },
			matches: [{ pathname: shellMocks.state.matchRouteTarget ?? "" }],
		}),
}));

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: {
			onScrollPhase: () => () => {},
			onCloseShellTerminalShortcut: () => () => {},
			onPreviousTabShortcut: () => () => {},
			onNextTabShortcut: () => () => {},
			setCloseShellTerminalShortcutEnabled: () => {},
			onNewSessionShortcut: shellMocks.onNewSessionShortcut,
			onKeyboardShortcutsHelp: shellMocks.onKeyboardShortcutsHelp,
			onQuitConfirmRequest: shellMocks.onQuitConfirmRequest,
			onChatDraftFlushRequest: () => () => undefined,
			resolveChatDraftFlush: () => undefined,
			onExitFeedbackRequest: () => () => undefined,
			onExitFeedbackSecondClose: () => () => undefined,
			reportExitFeedback: () => undefined,
			resolveQuitConfirm: shellMocks.resolveQuitConfirm,
			reportSessionsShown: shellMocks.reportSessionsShown,
			onNewShellTerminalShortcut: shellMocks.onNewShellTerminalShortcut,
			onOpenSettingsShortcut: shellMocks.onOpenSettingsShortcut,
			onPreviousSessionShortcut: shellMocks.onPreviousSessionShortcut,
			onNextSessionShortcut: shellMocks.onNextSessionShortcut,
			onShortcut: shellMocks.onShortcut,
			getPathForFile: shellMocks.getPathForFile,
			onOpenFolderPath: shellMocks.onOpenFolderPath,
			onOpenSessionDeepLink: shellMocks.onOpenSessionDeepLink,
		},
		keybindings: {
			get: shellMocks.getKeybindings,
			set: shellMocks.setKeybindings,
			setRecording: shellMocks.setKeybindingRecording,
		},
		window: {},
		tray: {
			setAttentionState: () => undefined,
			onOpenOrchestrator: () => () => undefined,
		},
		remotes: { list: shellMocks.listRemoteHosts },
		updates: { shellShown: shellMocks.shellShown },
		cloud: {
			signIn: shellMocks.cloudSignIn,
			localAuthAvailable: async () => shellMocks.state.localAuth,
			onSignInState: (listener: (state: { phase: string; startedAt?: number }) => void) => {
				shellMocks.state.signInStateListener = listener;
				return () => undefined;
			},
		},
		terminal: { setFocused: () => undefined },
	},
}));

vi.mock("../hooks/useSessionFolders", async (original) => ({ ...(await original<typeof import("../hooks/useSessionFolders")>()), useFoldersPending: () => false }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: (options?: { includeCloud?: boolean }) => {
		useShellMockState();
		const query = shellMocks.state.workspaceQuery;
		return options?.includeCloud === false ? { ...query, data: query.data.filter((entry) => entry.kind !== "cloud") } : query;
	},
	useWorkspacePolling: () => undefined,
	useRemoteWorkspaces: () => {
		useShellMockState();
		return { data: shellMocks.state.remoteWorkspaces, failedHostIds: shellMocks.state.remoteFailedHostIds, loadedProjectHostIds: shellMocks.state.remoteLoadedProjectHostIds, loadedSessionHostIds: shellMocks.state.remoteLoadedSessionHostIds };
	},
	useWorkspaceTraySessions: () => ({ data: [] }),
	useWorkspaceScope: () => ({ data: undefined }),
	useCloudProjectsQuery: () => ({ data: shellMocks.state.workspaces.filter((entry) => entry.kind === "cloud" && !entry.shared), isSuccess: true }),
	toCloudWorkspace: (project: WorkspaceSummary) => project,
	useCloudSessionsQuery: () => ({ data: [], isSuccess: true }),
	retainLinkedCloudProject: shellMocks.seedProject,
	retainLinkedCloudSession: shellMocks.retainSession,
	useSharedCloudWorkspacesQuery: () => {
		useShellMockState();
		return { isLoading: shellMocks.state.sharedCloudLoading };
	},
	workspaceQueryKey: ["workspaces"],
	sharedCloudWorkspacesQueryKey: ["cloud-shared-workspaces"],
	remoteWorkspaceQueryKey: (hostId: string) => ["remote-workspaces", hostId],
	remoteProjectsQueryKey: (hostId: string) => ["remote-workspaces", hostId, "projects"],
	remoteSessionsQueryKey: (hostId: string) => ["remote-workspaces", hostId, "sessions"],
	cloudProjectsQueryKey: ["cloud-projects"],
	cloudSessionsQueryKey: ["cloud-sessions"],
	workspaceQueryOptions: {},
	toWorkspaceSession: (session: { id: string }, project: { id: string; name: string }) => ({ ...session, workspaceId: project.id, workspaceName: project.name }),
}));

vi.mock("../lib/host-clients", () => {
	const noHosts: string[] = [];
	const noLabels = new Map<string, string>();
	return {
		adoptHostLabel: vi.fn(),
		clientForHost: () => ({ DELETE: shellMocks.remoteDelete }),
		connectHost: vi.fn(),
		connectedHosts: () => noHosts,
		disconnectHost: vi.fn(),
		showHostLabel: vi.fn(),
		shownHostLabels: () => noLabels,
		subscribeConnectedHosts: () => () => undefined,
	};
});

// Remote-hosts-off (the beforeEach default) looks like listed: false, as the
// real hook leaves it. When a test leaves remoteHostsState null, the real
// hook runs (used by the startup recheck test through the bridge mock).
vi.mock("../hooks/useRemoteHosts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useRemoteHosts")>();
	return {
		...actual,
		useRemoteHosts: (): { hosts: Array<{ hostId: string; status: string }>; listed: boolean; settled: boolean; refresh: () => Promise<void> } => {
			useShellMockState();
			return shellMocks.state.remoteHostsState ?? actual.useRemoteHosts();
		},
	};
});

vi.mock("../hooks/useHostUpdates", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useHostUpdates")>()),
	useHostUpdatePolling: () => {},
}));

vi.mock("../lib/cloud-session", () => ({
	useCloudSession: () => {
		useShellMockState();
		return {
			status: shellMocks.state.cloudSessionStatus,
			session: shellMocks.state.cloudSessionStatus === "authenticated" ? { user: { id: "test-user" } } : null,
		};
	},
}));
vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "", cloudEnabled: shellMocks.state.cloudEnabled, orchestratorMode: shellMocks.state.orchestratorMode } }), useSettingsPolling: () => undefined }));
vi.mock("../hooks/useSyncNotificationsRevamp", () => ({ useSyncNotificationsRevamp: () => undefined }));
vi.mock("../hooks/useSyncPersonalSkillsToCloud", () => ({ useSyncPersonalSkillsToCloud: () => undefined }));

vi.mock("../hooks/useDaemonStatus", () => ({
	useDaemonStatus: () => {
		useShellMockState();
		return shellMocks.state.daemonStatus;
	},
}));

vi.mock("../lib/api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/api-client")>()),
	apiClient: { POST: vi.fn(), DELETE: vi.fn(), PATCH: vi.fn(), PUT: vi.fn() },
	apiErrorCode: (error: { code?: string } | undefined) => error?.code,
	apiErrorMessage: (error: { message?: string } | undefined) => error?.message ?? "request failed",
	hasTrustedApiBaseUrl: () => true,
}));

vi.mock("../lib/daemon-status", () => ({
	refreshDaemonStatus: vi.fn(async () => shellMocks.state.daemonStatus),
}));

// TerminalCacheProvider resolves the cloud terminal transport in production.
// These shell shortcut tests never mount a terminal, so keep that unrelated
// settings/query path out of the provider-free harness.
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => {
		useShellMockState();
		return { client: shellMocks.state.cloudClient, ready: shellMocks.state.cloudReady, baseUrl: shellMocks.state.cloudBaseUrl, userId: "test-user" };
	},
}));

vi.mock("../hooks/useAgentAccounts", async (original) => ({
	...await original<typeof import("../hooks/useAgentAccounts")>(),
	useSessionAgentAccounts: () => ({ data: undefined, isPending: false, fetchStatus: "idle" }),
}));

vi.mock("../hooks/useCloudAccountSwitchReset", async (original) => ({
	...await original<typeof import("../hooks/useCloudAccountSwitchReset")>(),
	useCloudAccountSwitchReset: () => undefined,
}));
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => undefined }));

// Holds Cloud model lists through react-query, which this provider-free harness stubs out.
vi.mock("../components/CloudModelCatalogWarmer", () => ({ CloudModelCatalogWarmer: () => null }));
vi.mock("../components/BrowserTurnRuntime", () => ({ BrowserTurnRuntime: () => null }));
vi.mock("../components/chat/CloudBotMentionRuntime", () => ({ CloudBotMentionRuntime: () => null }));

vi.mock("../components/LinkNoAccessDialog", async (original) => {
	const real = await original<typeof import("../components/LinkNoAccessDialog")>();
	return {
		LinkNoAccessDialog: (props: Parameters<typeof real.LinkNoAccessDialog>[0]) => props.noAccess?.rawUrl && !props.noAccess.signedOut
			? <button type="button" onClick={() => props.onGranted?.(props.noAccess!.rawUrl!, "org-2")}>granted elsewhere</button>
			: <real.LinkNoAccessDialog {...props} />,
	};
});

vi.mock("../hooks/useCloudOrg", () => ({
	useCloudOrg: () => {
		useShellMockState();
		return { ...shellMocks.state.cloudOrg, error: undefined, ready: shellMocks.state.cloudReady };
	},
}));

// The shell layout opens standalone terminals; this suite only covers the
// shortcut subscriptions, so the mutation is stubbed rather than driven.
vi.mock("../hooks/useShellTerminals", () => ({
	adoptedShellHandle: () => undefined,
	isPendingShellHandle: (handleId: string) => handleId.startsWith("pending-shell:"),
	shellTabIdentity: (handleId: string) => handleId,
	useShellTerminals: () => ({ data: [], isSuccess: true }),
	useOpenShellTerminal: (hostId?: string) => ({
		open: (input: { projectId?: string; sessionId?: string }) => {
			shellMocks.openShellTerminalHost(hostId);
			return shellMocks.openShellTerminal(input);
		},
		mutate: shellMocks.openShellTerminal,
	}),
}));

vi.mock("../hooks/useAgentReadinessQuery", () => ({
	agentReadinessQueryKey: ["agent-readiness"],
	// The shell reports the install's agent inventory once per launch, so the
	// mock has to answer this too. Undefined data means the hook reports nothing,
	// which keeps these shortcut tests free of telemetry side effects.
	useAgentReadinessQuery: () => ({ data: undefined }),
	useEnsureAgentReadiness: vi.fn(),
	useProjectAgentDefaults: () => async () => ({ workerAgent: "claude-code", orchestratorAgent: "claude-code", reviewerAgent: "claude-code" }),
}));

// ao.setup.checked reads the startup checks' react-query cache; these
// shortcut tests render the shell without a QueryClient.
vi.mock("../hooks/useAgentInventoryTelemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useAgentInventoryTelemetry")>()),
	useSetupCheckedTelemetry: () => undefined,
}));

vi.mock("../components/CloudAccessPrompt", () => ({ CloudAccessPrompt: () => null }));
vi.mock("../components/NotificationCenter", () => ({ NotificationRuntime: () => null, NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));
vi.mock("../components/cloud-suggestions/CloudSuggestionsHost", () => ({ CloudSuggestionsHost: () => null }));
vi.mock("../components/MoveSessionDialog", () => ({ MoveSessionDialog: () => <div data-testid="move-session" /> }));
vi.mock("../components/cloud-suggestions/MoveSessionsDialog", () => ({ MoveSessionsDialog: () => <div data-testid="move-sessions" /> }));
vi.mock("../components/HarnessUpdateNotice", () => ({
	HarnessUpdateNotice: ({ enabled }: { enabled: boolean }) => {
		shellMocks.state.harnessNoticeEnabled.push(enabled);
		return <div data-enabled={String(enabled)} data-testid="harness-update-notice" />;
	},
}));
vi.mock("../components/SessionTopbarActions", () => ({ SessionTopbarActions: () => null }));
vi.mock("../components/DaemonStartupLoader", () => ({
	DaemonStartupLoader: () => <div data-testid="daemon-startup-loader" />,
}));
vi.mock("../components/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("../components/OrchestratorReplacementDialog", () => ({ OrchestratorReplacementDialog: () => null }));
vi.mock("../components/OpenShareLinkDialog", () => ({ ShareLinkHost: () => null }));
vi.mock("../components/SharedArtifactLinkHost", () => ({ SharedArtifactLinkHost: () => null }));
vi.mock("../components/SlackConnectHost", () => ({ SlackConnectHost: () => null }));
vi.mock("../components/TitlebarNav", async () => {
	const { sidebarIsVisible, useUiStore: useStore } = await vi.importActual<
		typeof import("../stores/ui-store")
	>("../stores/ui-store");
	return {
		useCanGoForward: () => false,
		TitlebarNav: ({ onBack }: { onBack?: () => void }) => {
			const isSidebarOpen = useStore(sidebarIsVisible);
			const toggleSidebar = useStore((state) => state.toggleSidebar);
			return (
				<>
					<button type="button" aria-label="Titlebar Back" onClick={onBack} />
					<button
						aria-label={isSidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
						onClick={toggleSidebar}
						type="button"
					/>
				</>
			);
		},
	};
});
vi.mock("../components/WindowTitlebar", () => ({ WindowTitlebar: ({ onBack }: { onBack?: () => void }) => <button type="button" aria-label="Windows Back" onClick={onBack} /> }));
vi.mock("../components/SettingsDialog", async () => {
	const { useUiStore: useStore } = await vi.importActual<typeof import("../stores/ui-store")>("../stores/ui-store");
	return {
		SettingsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
		SettingsPane: () => null,
		useSettingsPage: () => useStore((state) => state.settingsModal?.scope === "global")
			? { close: useStore.getState().closeSettings, navigation: { canGoBack: true, canGoForward: false, back: vi.fn(), forward: vi.fn() } }
			: null,
	};
});
vi.mock("../components/KeyboardShortcutsDialog", () => ({
	KeyboardShortcutsDialog: ({ open, onCustomize }: { open: boolean; onCustomize?: () => void }) => (open ? <div data-testid="keyboard-shortcuts"><button type="button" onClick={onCustomize}>Customize</button></div> : null),
}));
vi.mock("../lib/shell-context", () => ({
	ShellProvider: ({ children, value }: PropsWithChildren<{ value?: { workspaceStartupState?: string } }>) => {
		shellMocks.state.shellValue = value;
		return children;
	},
}));
// First-run onboarding and the funnel after it load their own queries;
// this harness has no query provider and doesn't exercise them.
vi.mock("../components/onboarding/FirstRunOnboarding", () => ({ FirstRunOnboarding: () => null }));
vi.mock("../components/ArchiveOnMergeNotice", () => ({ ArchiveOnMergeNotice: () => null }));
vi.mock("../components/projectbots/OrchestratorV2IntroHost", () => ({ OrchestratorV2IntroHost: () => null }));
vi.mock("../components/onboarding/FirstTaskFunnel", () => ({ FirstTaskFunnel: () => null }));
vi.mock("../components/ui/sidebar", () => ({
	SidebarProvider: ({ children, open }: PropsWithChildren<{ open?: boolean }>) => (
		<div data-open={open ? "true" : "false"} data-testid="sidebar-provider">
			{children}
		</div>
	),
}));

vi.mock("../components/NewTaskNavigator", async () => {
	const { useUiStore: useStore } = await vi.importActual<typeof import("../stores/ui-store")>("../stores/ui-store");
	return {
		NewTaskNavigator: () => {
			const request = useStore((state) => state.newTaskRequest);
			return request ? <div data-testid="new-task-flow" data-project={request.projectId} data-host={request.hostId} /> : null;
		},
	};
});

vi.mock("../components/GlobalToast", async () => {
	const { useUiStore: useStore } = await vi.importActual<typeof import("../stores/ui-store")>("../stores/ui-store");
	return {
		GlobalToast: () => {
			const toast = useStore((state) => state.globalToast);
			return toast ? <div data-testid="global-toast">{toast.title}</div> : null;
		},
	};
});

vi.mock("../components/SidebarV2", () => ({ SidebarV2: () => null }));
vi.mock("../components/Sidebar", async () => {
	const { useUiStore: useStore } = await vi.importActual<typeof import("../stores/ui-store")>("../stores/ui-store");
	return {
		SIDEBAR_DEFAULT_WIDTH: 240,
		Sidebar: ({ topbarOffset, onOpenRemoteOrchestrator, onRemoveRemoteProject, onConfigureRemoteProject }: {
			topbarOffset?: string;
			onOpenRemoteOrchestrator: (hostId: string, projectId: string) => void;
			onRemoveRemoteProject: (hostId: string, projectId: string) => void;
			onConfigureRemoteProject: (hostId: string, projectId: string) => void;
		}) => {
			shellMocks.state.openRemoteOrchestrator = onOpenRemoteOrchestrator;
			shellMocks.state.removeRemoteProject = onRemoveRemoteProject;
			shellMocks.state.configureRemoteProject = onConfigureRemoteProject;
			const nonce = useStore((state) => state.createProjectNonce);
			const folderDropRequest = useStore((state) => state.folderDropRequest);
			return (
				<div data-testid="sidebar" data-topbar-offset={topbarOffset}>
					{nonce > 0 || folderDropRequest ? (
						<div data-path={folderDropRequest?.path} data-testid="create-project-flow" />
					) : null}
				</div>
			);
		},
	};
});

import { Route } from "../routes/_shell";
import { apiClient, setApiDaemonStatus } from "../lib/api-client";
import { refreshDaemonStatus } from "../lib/daemon-status";
import { setEventsConnectionState } from "../lib/events-connection";
const ShellRouteComponent = Route.options.component as ComponentType & { preload?: () => Promise<void> };

/**
 * The mocked hooks read plain mutable state, so nothing tells a memoized
 * component beneath the route that it changed. Each hook subscribes here, and
 * every render of ShellRoute (view.rerender) notifies them, as a real store
 * update would.
 */
function subscribeShellMockState(listener: () => void) {
	shellMocks.stateVersion.listeners.add(listener);
	return () => {
		shellMocks.stateVersion.listeners.delete(listener);
	};
}

function useShellMockState() {
	useSyncExternalStore(subscribeShellMockState, () => shellMocks.stateVersion.value);
}

function CloudChatLinks() {
	const open = useSessionLinkNavigation(undefined, shellMocks.state.chatSource);
	return shellMocks.state.chatLinks.map((url) => (
		<a key={url} href={url} onClick={(event) => {
			event.preventDefault();
			open(url);
		}}>{url}</a>
	));
}

function ShellRoute() {
	useLayoutEffect(() => {
		shellMocks.stateVersion.value += 1;
		for (const listener of [...shellMocks.stateVersion.listeners]) listener();
	});
	return <ShellRouteComponent />;
}

const workspaces = [
	{
		id: "proj-1",
		name: "Project One",
		path: "/one",
		sessions: [
			{ id: "sess-1", workspaceId: "proj-1", status: "working" },
			{ id: "sess-2", workspaceId: "proj-1", status: "terminated", isTerminated: true },
			{ id: "sess-merged-terminated", workspaceId: "proj-1", status: "merged", isTerminated: true },
			{ id: "sess-3", workspaceId: "proj-1", status: "idle" },
		],
	},
	{
		id: "proj-2",
		name: "Project Two",
		path: "/two",
		sessions: [{ id: "sess-cross", workspaceId: "proj-2", status: "working" }],
	},
] as unknown as WorkspaceSummary[];

async function renderShell() {
	const view = await act(async () => {
		return render(
			<Suspense fallback={null}>
				<ShellRoute />
			</Suspense>,
			{ wrapper: TooltipProvider },
		);
	});
	await waitFor(() => expect(shellMocks.onNewSessionShortcut).toHaveBeenCalledTimes(1), { timeout: 30_000 });
	await waitFor(() => expect(shellMocks.onKeyboardShortcutsHelp).toHaveBeenCalledTimes(1));
	await waitFor(() => expect(shellMocks.onNewShellTerminalShortcut).toHaveBeenCalledTimes(1));
	await waitFor(() => expect(shellMocks.onOpenSettingsShortcut).toHaveBeenCalledTimes(1));
	await waitFor(() => expect(shellMocks.onPreviousSessionShortcut).toHaveBeenCalledTimes(1));
	await waitFor(() => expect(shellMocks.onNextSessionShortcut).toHaveBeenCalledTimes(1));
	await waitFor(() => expect(shellMocks.onShortcut).toHaveBeenCalled());
	return view;
}

function setWorkspaces(list: WorkspaceSummary[]) {
	shellMocks.state.workspaces = list;
	shellMocks.state.workspaceQuery = { data: list, dataUpdatedAt: 0, isError: false, isSuccess: true };
}

/** Delivers an application shortcut the way the main process does. */
function emitAppShortcut(event: AppShortcutEvent) {
	act(() => {
		for (const listener of [...shellMocks.state.appShortcutListeners]) listener(event);
	});
}

function emitShortcut() {
	const listener = shellMocks.state.newSessionListener;
	if (!listener) throw new Error("shell shortcut listener was not registered");
	act(() => listener());
}

beforeEach(() => {
	// The shell remembers the last project for ⌘N outside one; start each test clean.
	window.localStorage.removeItem("ao.newTask.lastProject");
	shellMocks.navigate.mockReset();
	shellMocks.onNewSessionShortcut.mockClear();
	shellMocks.onKeyboardShortcutsHelp.mockClear();
	shellMocks.onNewShellTerminalShortcut.mockClear();
	shellMocks.openShellTerminal.mockClear();
	shellMocks.openShellTerminalHost.mockClear();
	shellMocks.state.newShellTerminalListener = undefined;
	shellMocks.onOpenSettingsShortcut.mockClear();
	shellMocks.onPreviousSessionShortcut.mockClear();
	shellMocks.onNextSessionShortcut.mockClear();
	shellMocks.onShortcut.mockClear();
	shellMocks.state.appShortcutListeners.clear();
	shellMocks.router.history.canGoBack.mockReset().mockReturnValue(true);
	shellMocks.router.history.back.mockClear();
	shellMocks.router.history.forward.mockClear();
	useSidebarOrderStore.setState({ projectOrder: [], pendingCreatedProjectIds: [], sessionOrders: {} });
	shellMocks.getPathForFile.mockClear();
	shellMocks.onOpenFolderPath.mockClear();
	shellMocks.state.newSessionListener = undefined;
	shellMocks.state.keyboardShortcutsListener = undefined;
	shellMocks.state.quitConfirmListener = undefined;
	shellMocks.resolveQuitConfirm.mockClear();
	shellMocks.state.openSettingsListener = undefined;
	shellMocks.state.previousSessionListener = undefined;
	shellMocks.state.nextSessionListener = undefined;
	shellMocks.state.openFolderPathListener = undefined;
	shellMocks.state.chatLinks = [];
	shellMocks.state.chatSource = undefined;
	shellMocks.state.sessionDeepLinkListener = undefined;
	shellMocks.onOpenSessionDeepLink.mockClear();
	shellMocks.state.routeParams = {};
	shellMocks.state.routeSearch = {};
	shellMocks.state.linkedSession = undefined;
	shellMocks.state.matchRouteTarget = null;
	shellMocks.state.orchestratorMode = "v1";
	useSidebarViewStore.setState(useSidebarViewStore.getInitialState());
	shellMocks.state.workspaces = workspaces;
	shellMocks.state.remoteWorkspaces = [];
	shellMocks.state.remoteFailedHostIds = [];
	shellMocks.state.cloudClient = {};
	shellMocks.state.cloudReady = false;
	shellMocks.state.cloudEnabled = false;
	shellMocks.state.cloudOrg = { org: undefined, isLoading: false };
	shellMocks.state.sharedCloudLoading = false;
	shellMocks.state.cloudBaseUrl = "";
	shellMocks.state.localAuth = false;
	shellMocks.listRemoteHosts.mockReset().mockResolvedValue([]);
	shellMocks.state.removeRemoteProject = undefined;
	shellMocks.state.configureRemoteProject = undefined;
	shellMocks.remoteDelete.mockReset().mockResolvedValue({});
	shellMocks.state.workspaceQuery = {
		data: workspaces,
		dataUpdatedAt: 0,
		isError: false,
		isSuccess: true,
	};
	shellMocks.state.daemonStatus = { state: "error", code: "not_ready" };
	shellMocks.state.shellValue = undefined;
	vi.mocked(apiClient.PATCH).mockReset().mockResolvedValue({ error: undefined });
	vi.mocked(apiClient.PUT).mockReset().mockResolvedValue({ error: undefined });
	shellMocks.queryClient.fetchQuery.mockReset().mockResolvedValue(workspaces);
	shellMocks.queryClient.getQueryData.mockReset().mockReturnValue(workspaces);
	shellMocks.queryClient.getQueryState.mockReset().mockReturnValue({ dataUpdatedAt: 0 });
	shellMocks.queryClient.refetchQueries.mockReset().mockResolvedValue(undefined);
	shellMocks.queryClient.getQueriesData.mockReset().mockReturnValue([[["cloud-shared-workspaces", "", "test-user"], []]]);
	useUiStore.setState({
		legacySidebar: false,
		projectCreationPending: false,
		provisioningProjectIds: new Set(),
		createProjectNonce: 0,
		developerMode: false,
		folderDropRequest: null,
		globalToast: null,
		isSidebarOpen: true,
		newTaskRequest: null,
		remoteHosts: false,
		newShellTerminalNonce: 0,
		activeShellTerminalHandleId: null,
		settingsModal: null,
	});
});

describe("shell workspace startup", () => {
	// The shell lazy-loads the starting chat; warm the module so the first render
	// that needs it resolves within findBy's default timeout.
	beforeAll(async () => {
		await ShellRouteComponent.preload?.();
		await import("../components/chat/OrchestratorStartingChat");
	}, 120_000);
	it("reports the first frame that shows the workspace, for launch timing", async () => {
		shellMocks.reportSessionsShown.mockClear();
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		await renderShell();
		await waitFor(() => expect(shellMocks.reportSessionsShown).toHaveBeenCalledTimes(1));
	});

	it("reports no frame while the daemon has failed, even with workspace data cached", async () => {
		shellMocks.reportSessionsShown.mockClear();
		shellMocks.state.daemonStatus = { state: "error", code: "not_ready" };
		expect(shellMocks.state.workspaceQuery.data).toBeDefined();
		await renderShell();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(shellMocks.reportSessionsShown).not.toHaveBeenCalled();
	});

	it("reports no frame while the startup loader is up", async () => {
		shellMocks.reportSessionsShown.mockClear();
		shellMocks.state.daemonStatus = { state: "starting", port: 4777 };
		await renderShell();
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(shellMocks.reportSessionsShown).not.toHaveBeenCalled();
	});

	it("keeps the move dialogs, and so a running move, while a daemon restart puts the startup loader up", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		const view = await renderShell();
		const dialogs = [screen.getByTestId("move-session"), screen.getByTestId("move-sessions")];
		shellMocks.state.daemonStatus = { state: "starting", port: 4777 };
		view.rerender(
			<Suspense fallback={null}>
				<ShellRoute />
			</Suspense>,
		);
		expect(await screen.findByTestId("daemon-startup-loader")).toBeInTheDocument();
		expect([screen.getByTestId("move-session"), screen.getByTestId("move-sessions")]).toEqual(dialogs);
		for (const dialog of dialogs) expect(dialog.isConnected).toBe(true);
	});

	it("acknowledges an update restart while the startup loader is up", async () => {
		shellMocks.shellShown.mockClear();
		shellMocks.state.daemonStatus = { state: "starting", port: 4777 };
		await renderShell();
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
		expect(shellMocks.shellShown).toHaveBeenCalledTimes(1);
	});

	it("opens the shared Project settings dialog for the selected remote host", async () => {
		shellMocks.state.remoteWorkspaces = [
			{ hostId: "box-a", id: "shared", name: "Shared", path: "/a", sessions: [] },
			{ hostId: "box-b", id: "shared", name: "Shared", path: "/b", sessions: [] },
		] as WorkspaceSummary[];
		await renderShell();

		act(() => shellMocks.state.configureRemoteProject?.("box-b", "shared"));
		expect(useUiStore.getState().settingsModal).toEqual({ scope: "project", projectId: "shared", hostId: "box-b" });
	});

	it("leaves a remote session only when removing its project on the same host", async () => {
		useUiStore.setState({ developerMode: true, remoteHosts: true });
		shellMocks.state.routeParams = { hostId: "box-a", sessionId: "same-session" };
		shellMocks.state.remoteWorkspaces = [
			{ hostId: "box-a", id: "project-a", sessions: [{ id: "same-session" }] },
			{ hostId: "box-b", id: "project-b", sessions: [{ id: "same-session" }] },
		] as WorkspaceSummary[];
		await renderShell();

		// Removal is optimistic and runs in the background; the page is left
		// before the project disappears, and only when it shows that project.
		act(() => shellMocks.state.removeRemoteProject?.("box-b", "project-b"));
		await waitFor(() => expect(shellMocks.remoteDelete).toHaveBeenCalledTimes(1));
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		act(() => shellMocks.state.removeRemoteProject?.("box-a", "project-a"));
		await waitFor(() => expect(shellMocks.remoteDelete).toHaveBeenCalledTimes(2));
		expect(shellMocks.navigate).toHaveBeenCalledWith({ to: "/", replace: true });
	});

	it("never removes a project that only the saved sidebar names, or another folder's under the same id", async () => {
		useUiStore.setState({ developerMode: true, remoteHosts: true });
		shellMocks.state.cloudSessionStatus = "authenticated";
		shellMocks.listRemoteHosts.mockReturnValue(new Promise(() => undefined));
		const row = (id: string, path: string) => ({ hostId: "box-a", id, name: id, path, sessions: [] }) as unknown as WorkspaceSummary;
		writeSidebarSnapshot(sidebarScope("", "test-user"), { workspaces: [], remoteWorkspaces: [row("saved-only", "/a"), row("reused", "/old"), row("kept", "/kept")], hosts: [{ hostId: "box-a", label: "Box A", url: "https://box-a.test" }] });
		shellMocks.state.remoteWorkspaces = [row("reused", "/new"), row("kept", "/kept")];
		await renderShell();

		for (const id of ["saved-only", "reused"]) {
			act(() => shellMocks.state.removeRemoteProject?.("box-a", id));
			expect(useUiStore.getState().globalToast?.title).toBe(`Could not remove ${id}`);
		}
		act(() => shellMocks.state.removeRemoteProject?.("box-a", "kept"));
		await waitFor(() => expect(shellMocks.remoteDelete).toHaveBeenCalledTimes(1));
		expect(shellMocks.remoteDelete).toHaveBeenCalledWith(expect.anything(), { params: { path: { id: "kept" } } });
	});

	it.each([
		["its machine's sessions are still unread", []],
		["the saved list still shows because another machine has not answered", ["box-a"]],
	])("opens a saved row's own orchestrator, and starts none, while %s", async (_when, loadedSessionHostIds) => {
		useUiStore.setState({ developerMode: true, remoteHosts: true });
		shellMocks.state.cloudSessionStatus = "authenticated";
		const project = (sessions: unknown[]) => ({ hostId: "box-a", id: "infra", name: "Infra", path: "/infra", sessions }) as unknown as WorkspaceSummary;
		writeSidebarSnapshot(sidebarScope("", "test-user"), {
			workspaces: [], remoteWorkspaces: [project([{ id: "infra-orch", kind: "orchestrator", status: "working", hostId: "box-a" }])],
			hosts: [{ hostId: "box-a", label: "Box A", url: "https://box-a.test" }],
		});
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connected" }, { hostId: "box-b", status: "connecting" }], listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteLoadedProjectHostIds = ["box-a"];
		shellMocks.state.remoteLoadedSessionHostIds = loadedSessionHostIds;
		shellMocks.state.remoteWorkspaces = [project([])];
		await renderShell();
		act(() => shellMocks.state.openRemoteOrchestrator?.("box-a", "infra"));
		expect(shellMocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { hostId: "box-a", projectId: "infra", sessionId: "infra-orch" } }));
		localStorage.clear();
		Object.assign(shellMocks.state, { remoteWorkspaces: [], remoteLoadedProjectHostIds: [], remoteLoadedSessionHostIds: [], remoteHostsState: { hosts: [], listed: false, settled: true, refresh: async () => undefined } });
	});

	it("resyncs Developer Mode when an attached daemon restarts on the same port", async () => {
		useUiStore.setState({ developerMode: true });
		shellMocks.state.daemonStatus = { state: "ready", port: 4777, pid: 101 };
		const view = await renderShell();
		await waitFor(() => expect(apiClient.PATCH).toHaveBeenCalledTimes(1));
		expect(apiClient.PATCH).toHaveBeenCalledWith("/api/v1/settings/chat-hibernation", {
			body: { enabled: true },
		});
		await waitFor(() => expect(apiClient.PUT).toHaveBeenCalledWith("/api/v1/usage/limit-history", {
			body: { enabled: true },
		}));

		shellMocks.state.daemonStatus = { state: "ready", port: 4777, pid: 202 };
		view.rerender(
			<Suspense fallback={null}>
				<ShellRoute />
			</Suspense>,
		);

		await waitFor(() => expect(apiClient.PATCH).toHaveBeenCalledTimes(2));
	});

	it("starts agent update checks once launch has settled, not with the app", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			shellMocks.state.daemonStatus = { state: "ready", port: 4777, pid: 101 };
			const view = await renderShell();
			// Each check can hold a daemon connection for seconds on a fresh daemon.
			expect(screen.getByTestId("harness-update-notice")).toHaveAttribute("data-enabled", "false");
			await act(async () => {
				vi.advanceTimersByTime(15_000);
			});
			expect(screen.getByTestId("harness-update-notice")).toHaveAttribute("data-enabled", "true");

			// A new daemon that replaces it while still ready waits out its own launch,
			// from its very first render: one enabled render already starts a check.
			shellMocks.state.harnessNoticeEnabled = [];
			shellMocks.state.daemonStatus = { state: "ready", port: 4777, pid: 202 };
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
			expect(screen.getByTestId("harness-update-notice")).toHaveAttribute("data-enabled", "false");
			expect(shellMocks.state.harnessNoticeEnabled).not.toContain(true);
			await act(async () => {
				vi.advanceTimersByTime(15_000);
			});
			expect(screen.getByTestId("harness-update-notice")).toHaveAttribute("data-enabled", "true");
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the harness update notice mounted while a one-time notice modal is open so in-flight update state is preserved", async () => {
		useUiStore.setState({ archiveOnMergeNoticeOpen: true });
		try {
			shellMocks.state.daemonStatus = { state: "ready", port: 4777, pid: 101 };
			await renderShell();
			expect(screen.getByTestId("harness-update-notice")).toBeInTheDocument();
		} finally {
			useUiStore.setState({ archiveOnMergeNoticeOpen: false });
		}
	});

	it("keeps chat hibernation disabled when Developer Mode is off", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777, pid: 101 };
		await renderShell();

		await waitFor(() => expect(apiClient.PATCH).toHaveBeenCalledWith("/api/v1/settings/chat-hibernation", {
			body: { enabled: false },
		}));
		await waitFor(() => expect(apiClient.PUT).toHaveBeenCalledWith("/api/v1/usage/limit-history", {
			body: { enabled: false },
		}));
	});

	it("routes duplicate-path project adds to the registered project and shows a toast", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		vi.mocked(apiClient.POST).mockResolvedValueOnce({
			data: undefined,
			error: {
				code: "PATH_ALREADY_REGISTERED",
				message: "A project at this path is already registered",
			},
		});

		await renderShell();

		await expect(
			shellMocks.state.shellValue?.createProject?.({
				path: "/one/",
				workerAgent: "codex",
				orchestratorAgent: "codex",
			}),
		).resolves.toBeUndefined();

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId",
			params: { projectId: "proj-1" },
		});
		expect(screen.getByTestId("global-toast")).toHaveTextContent("Project already added");
	});

	it("finishes clone provisioning after registration committed but its response was lost", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		shellMocks.state.routeParams = { projectId: "proj-1" };
		vi.mocked(apiClient.POST)
			.mockReset()
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce({ error: {
				code: "PATH_ALREADY_REGISTERED", message: "Already registered", details: { existingProjectId: "proj-1" },
			} })
			.mockResolvedValueOnce({ data: { session: {
				id: "orch-existing", projectId: "proj-1", kind: "orchestrator", mode: "chat",
			} } });
		await renderShell();
		const input = { path: "/one", workerAgent: "codex", orchestratorAgent: "codex", clonePreparationId: "prepared" };
		await expect(shellMocks.state.shellValue?.createProject?.(input)).rejects.toThrow("Failed to fetch");
		await expect(shellMocks.state.shellValue?.createProject?.(input)).resolves.toBeUndefined();
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "orch-existing" },
		}));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/sessions", {
			body: { projectId: "proj-1", kind: "orchestrator", harness: "codex", async: true },
		});
		expect(apiClient.POST).toHaveBeenCalledTimes(3);
		expect(useUiStore.getState().provisioningProjectIds.has("proj-1")).toBe(false);
	});

	it("uses the daemon project identity when an imported path is an alias", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		vi.mocked(apiClient.POST).mockResolvedValueOnce({ error: {
			code: "PATH_ALREADY_REGISTERED", message: "Already registered", details: { existingProjectId: "proj-1" },
		} });
		await renderShell();
		await expect(shellMocks.state.shellValue?.createProject?.({
			path: "/alias/one", workerAgent: "codex", orchestratorAgent: "codex",
		})).resolves.toBeUndefined();
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId", params: { projectId: "proj-1" },
		});
	});

	it("refreshes a stale project list before opening the daemon's registered identity", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		vi.mocked(apiClient.POST).mockResolvedValueOnce({ error: {
			code: "PATH_ALREADY_REGISTERED", message: "Already registered", details: { existingProjectId: "new-registration" },
		} });
		await renderShell();
		shellMocks.queryClient.fetchQuery.mockResolvedValueOnce([{ ...workspaces[0], id: "new-registration", path: "/canonical" }]);
		await expect(shellMocks.state.shellValue?.createProject?.({ path: "/alias", workerAgent: "codex", orchestratorAgent: "codex" })).resolves.toBeUndefined();
		expect(shellMocks.queryClient.fetchQuery).toHaveBeenCalledWith(expect.objectContaining({ staleTime: 0, retry: false }));
		expect(shellMocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "new-registration" } });
	});

	it.each([undefined, null, 123, [], "", "missing", "../outside"])(
		"does not navigate to an unverified conflict identity: %j", async (existingProjectId) => {
			shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
			vi.mocked(apiClient.POST).mockResolvedValueOnce({ error: {
				code: "PATH_ALREADY_REGISTERED", message: "Already registered", requestId: "request-4403", details: { existingProjectId },
			} });
			await renderShell();
			await expect(shellMocks.state.shellValue?.createProject?.({ path: "/unknown", workerAgent: "codex", orchestratorAgent: "codex" })).rejects.toMatchObject({
				code: "PATH_ALREADY_REGISTERED", requestId: "request-4403", details: { existingProjectId },
			});
			expect(shellMocks.navigate).not.toHaveBeenCalled();
		},
	);

	it("preserves the original conflict when refreshing registered projects fails", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		vi.mocked(apiClient.POST).mockResolvedValueOnce({ error: {
			code: "PATH_ALREADY_REGISTERED", message: "Already registered", details: { existingProjectId: "not-cached" },
		} });
		await renderShell();
		shellMocks.queryClient.fetchQuery.mockRejectedValueOnce(new Error("refresh failed"));
		await expect(shellMocks.state.shellValue?.createProject?.({ path: "/unknown", workerAgent: "codex", orchestratorAgent: "codex" })).rejects.toMatchObject({ code: "PATH_ALREADY_REGISTERED", message: "Already registered" });
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("forwards an explicit default branch when creating a local project", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		vi.mocked(apiClient.POST).mockResolvedValueOnce({
			data: {
				project: {
					id: "proj-new",
					name: "proj-new",
					kind: "single_repo",
					path: "/repo/project",
					workspaceRepos: [],
				},
			},
		});

		await renderShell();

		await shellMocks.state.shellValue?.createProject?.({
			path: "/repo/project",
			defaultBranch: "main",
			workerAgent: "codex",
			orchestratorAgent: "codex",
		});

		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/projects", {
			body: {
				path: "/repo/project",
				asWorkspace: undefined,
				config: {
					defaultBranch: "main",
					worker: { agent: "codex" },
					orchestrator: { agent: "codex" },
				},
			},
		});
	});

	it("shows the Cloud loader while opening a cloud orchestrator", async () => {
		shellMocks.state.workspaces = [{ ...workspaces[0], kind: "cloud", sessions: [] }];
		shellMocks.state.workspaceQuery.data = shellMocks.state.workspaces;
		shellMocks.state.routeParams = { projectId: workspaces[0].id };
		useUiStore.getState().setProjectProvisioning(workspaces[0].id, true);
		await renderShell();
		expect(await screen.findByTestId("cloud-session-loader-screen")).toBeInTheDocument();
		expect(screen.queryByLabelText("Message the agent")).not.toBeInTheDocument();
	});

	it("opens optimistic chat during submission without a loading page", async () => {
		useUiStore.getState().setProjectCreationPending(true);
		const view = await renderShell();
		const composer = await screen.findByLabelText("Message the agent");
		expect(composer.closest("form")).toHaveAttribute("data-starting", "true");
		expect(screen.getByTestId("session-workspace-topbar")).toBeVisible();
		shellMocks.state.routeParams = { projectId: "proj-1" };
		act(() => {
			useUiStore.getState().setProjectProvisioning("proj-1", true);
			useUiStore.getState().setProjectCreationPending(false);
		});
		view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>);
		expect(screen.getByText("Starting your orchestrator")).toBeInTheDocument();
		shellMocks.state.routeParams = { projectId: "proj-1", sessionId: "sess-1" };
		view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>);
		expect(screen.getByLabelText("Message the agent")).toBe(composer);
		expect(screen.getByText("Starting your orchestrator")).toBeInTheDocument();
		act(() => useUiStore.getState().setProjectProvisioning("proj-1", false));
		expect(screen.queryByText("Starting your orchestrator")).not.toBeInTheDocument();
	});

	const spawnNewProject = () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 3001 };
		vi.mocked(apiClient.POST)
			.mockResolvedValueOnce({ data: { project: { id: "proj-new", name: "New", kind: "single_repo", path: "/repo/new" } } })
			.mockResolvedValueOnce({ data: { session: { id: "orch-new", projectId: "proj-new", kind: "orchestrator", mode: "chat", provisionState: "provisioning" } } });
	};

	it.each([
		{ savedOrder: ["proj-2", "proj-1"] },
		{ savedOrder: ["proj-2", "proj-1", "proj-new"] },
	])("saves a newly created project first ahead of saved order $savedOrder", async ({ savedOrder }) => {
		spawnNewProject();
		useSidebarOrderStore.getState().setProjectOrder(savedOrder);
		await renderShell();
		await shellMocks.state.shellValue?.createProject?.({ path: "/repo/new", workerAgent: "codex", orchestratorAgent: "codex" });

		expect(useSidebarOrderStore.getState().projectOrder).toEqual(["proj-new", "proj-2", "proj-1"]);
		expect(JSON.parse(window.localStorage.getItem("ao.sidebar.project-order") ?? "null")).toEqual(["proj-new", "proj-2", "proj-1"]);
	});

	it("opens the returned orchestrator without waiting for a workspace refetch", async () => {
		spawnNewProject();
		shellMocks.state.routeParams = { projectId: "proj-new" };
		await renderShell();
		await shellMocks.state.shellValue?.createProject?.({ path: "/repo/new", workerAgent: "codex", orchestratorAgent: "codex" });
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-new", sessionId: "orch-new" },
		}));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/sessions", {
			body: { projectId: "proj-new", kind: "orchestrator", harness: "codex", async: true },
		});
		const publish = shellMocks.queryClient.setQueryData.mock.calls.at(-1)?.[1] as (current: WorkspaceSummary[]) => WorkspaceSummary[];
		expect(publish([{ ...workspaces[0], id: "proj-new", name: "New", sessions: [] }])[0].sessions[0]).toMatchObject({ id: "orch-new", mode: "chat", provisionState: "provisioning" });
		expect(useUiStore.getState().provisioningProjectIds.has("proj-new")).toBe(false);
	});

	it("does not pull the user back to a new orchestrator after they left the project", async () => {
		spawnNewProject();
		shellMocks.state.routeParams = { projectId: "other" };
		await renderShell();
		await shellMocks.state.shellValue?.createProject?.({ path: "/repo/new", workerAgent: "codex", orchestratorAgent: "codex" });
		await waitFor(() => expect(useUiStore.getState().provisioningProjectIds.has("proj-new")).toBe(false));
		expect(shellMocks.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ to: "/projects/$projectId/sessions/$sessionId" }));
	});

	it("leaves the session topbar row to the session split instead of reserving a full-width shell row", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		const sidebar = screen.getByTestId("sidebar");
		expect(screen.queryByTestId("session-topbar-host")).not.toBeInTheDocument();
		// The route shell owns only the frame. SessionView places its topbar host
		// inside the terminal panel so the inspector header can occupy this row too.
		expect(sidebar).not.toHaveAttribute("data-topbar-offset", "session");
		expect(document.querySelector(".center-panel-shell--session > .center-panel-surface")).toBeInTheDocument();
	});

	it("reveals the shell while session recovery remains pending", async () => {
		const checking: WorkspaceSummary[] = workspaces.map((workspace) => ({ ...workspace,
			sessions: workspace.sessions.map((session) => ({ ...session, statusReadiness: "checking" })),
		}));
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		shellMocks.state.workspaceQuery = { data: checking, dataUpdatedAt: 100, isError: false, isSuccess: true };
		shellMocks.queryClient.getQueryState.mockReturnValue({ dataUpdatedAt: 100 });
		shellMocks.queryClient.fetchQuery.mockResolvedValueOnce(checking);
		await renderShell();
		await waitFor(() => expect(shellMocks.state.shellValue?.workspaceStartupState).toBe("ready"));
		expect(screen.queryByTestId("daemon-startup-loader")).not.toBeInTheDocument();
		expect(screen.getByTestId("sidebar-provider")).toBeInTheDocument();
	});

	it("keeps the saved sidebar on screen from before the daemon answers until the shell is ready", async () => {
		localStorage.clear();
		shellMocks.state.cloudSessionStatus = "authenticated";
		localStorage.setItem(`ao.sidebar.saved:${JSON.stringify(["", "test-user"])}`, JSON.stringify({ version: 1, workspaces, remoteWorkspaces: [], hosts: [] }));
		shellMocks.state.daemonStatus = { state: "starting" };
		shellMocks.queryClient.fetchQuery.mockResolvedValue(workspaces);
		const view = await renderShell();
		const sidebar = screen.getByTestId("sidebar");
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
		expect(shellMocks.queryClient.fetchQuery).not.toHaveBeenCalled();

		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>);
		await waitFor(() => expect(screen.queryByTestId("daemon-startup-loader")).not.toBeInTheDocument());
		expect(screen.getByTestId("sidebar")).toBe(sidebar);
		view.unmount();
		localStorage.clear();
	});

	it("waits for the first read and preserves a collapsed sidebar preference", async () => {
		localStorage.clear();
		let resolveFetch: ((value: WorkspaceSummary[]) => void) | undefined;
		useUiStore.setState({ isSidebarOpen: false });
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		shellMocks.state.workspaceQuery = {
			data: [],
			dataUpdatedAt: 100,
			isError: false,
			isSuccess: true,
		};
		shellMocks.queryClient.getQueryState.mockReturnValue({ dataUpdatedAt: 100 });
		shellMocks.queryClient.fetchQuery.mockReturnValueOnce(
			new Promise<WorkspaceSummary[]>((resolve) => {
				resolveFetch = resolve;
			}),
		);

		const view = await renderShell();
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
		expect(screen.queryByTestId("sidebar-provider")).not.toBeInTheDocument();

		await act(async () => resolveFetch?.(workspaces));

		await waitFor(() => expect(shellMocks.state.shellValue?.workspaceStartupState).toBe("ready"));
		expect(screen.getByTestId("sidebar-provider")).toHaveAttribute("data-open", "false");
		expect(useUiStore.getState().isSidebarOpen).toBe(false);
		view.unmount();
	});

	it("does not turn a cancelled confirmed fetch into a startup error", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		shellMocks.state.workspaceQuery = {
			data: [],
			dataUpdatedAt: 100,
			isError: false,
			isSuccess: true,
		};
		shellMocks.queryClient.getQueryState.mockReturnValue({ dataUpdatedAt: 100 });
		shellMocks.queryClient.fetchQuery.mockRejectedValueOnce(new CancelledError());

		await renderShell();

		await waitFor(() => expect(shellMocks.queryClient.fetchQuery).toHaveBeenCalled());
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
	});

	it("forces a workspace fetch when a daemon returns ready on the same port", async () => {
		const show = (state: "starting" | "ready") => {
			shellMocks.state.daemonStatus = { state, port: 4777 };
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
		};
		shellMocks.state.daemonStatus = { state: "starting", port: 4777 };
		shellMocks.queryClient.fetchQuery.mockResolvedValue(workspaces);

		const view = await renderShell();
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
		expect(shellMocks.queryClient.fetchQuery).not.toHaveBeenCalled();

		show("ready");
		await waitFor(() => expect(shellMocks.state.shellValue?.workspaceStartupState).toBe("ready"));
		show("starting");
		show("ready");

		await waitFor(() =>
			expect(shellMocks.queryClient.fetchQuery).toHaveBeenCalledWith(expect.objectContaining({ staleTime: 0 })),
		);
		await waitFor(() => expect(shellMocks.state.shellValue?.workspaceStartupState).toBe("ready"));
	});

	it("recovers after a newer workspace query succeeds", async () => {
		shellMocks.state.daemonStatus = { state: "ready", port: 4777 };
		shellMocks.state.workspaceQuery = {
			data: workspaces,
			dataUpdatedAt: 100,
			isError: false,
			isSuccess: true,
		};
		shellMocks.queryClient.getQueryState.mockReturnValue({ dataUpdatedAt: 100 });
		shellMocks.queryClient.fetchQuery.mockRejectedValueOnce(new Error("temporary failure"));

		const view = await renderShell();
		await waitFor(() => expect(shellMocks.state.shellValue?.workspaceStartupState).toBe("error"));

		shellMocks.state.workspaceQuery = {
			...shellMocks.state.workspaceQuery,
			dataUpdatedAt: 200,
		};
		view.rerender(
			<Suspense fallback={null}>
				<ShellRoute />
			</Suspense>,
		);

		await waitFor(() => expect(shellMocks.state.shellValue?.workspaceStartupState).toBe("ready"));
	});
});

describe("shell route loader", () => {
	const loader = Route.options.loader as (args: {
		context: { queryClient: Pick<QueryClient, "fetchQuery" | "getQueryData" | "getQueryState"> };
	}) => Promise<unknown>;

	beforeEach(() => {
		setApiDaemonStatus({ state: "stopped" });
		setEventsConnectionState("idle");
		vi.mocked(refreshDaemonStatus).mockClear();
	});

	it("treats a workspace fetch cancelled by a newer refetch as warmed, not a shell error", async () => {
		const fetchQuery = vi.fn(() => Promise.reject(new CancelledError()));
		await expect(loader({ context: { queryClient: { fetchQuery, getQueryData: () => workspaces } as unknown as QueryClient } })).resolves.toBeUndefined();
		expect(fetchQuery).toHaveBeenCalledTimes(1);
	});

	it("still fails the shell on a real workspace fetch error", async () => {
		const failure = new Error("daemon down");
		const fetchQuery = vi.fn(() => Promise.reject(failure));
		await expect(loader({ context: { queryClient: { fetchQuery, getQueryData: () => workspaces } as unknown as QueryClient } })).rejects.toBe(failure);
	});

	it("does not hold the shell back for the first read of the workspaces", () => {
		const fetchQuery = vi.fn(() => new Promise(() => undefined));
		expect(loader({ context: { queryClient: { fetchQuery, getQueryData: () => undefined } as unknown as QueryClient } })).toBeUndefined();
	});

	it("skips daemon IPC and workspace fetch when daemon is ready, SSE is connected, and workspaces are cached", async () => {
		setApiDaemonStatus({ state: "ready", port: 4777 });
		setEventsConnectionState("connected");
		const fetchQuery = vi.fn();
		const getQueryData = vi.fn(() => workspaces);
		await expect(loader({ context: { queryClient: { fetchQuery, getQueryData } as unknown as QueryClient } })).resolves.toBe(workspaces);
		expect(refreshDaemonStatus).not.toHaveBeenCalled();
		expect(fetchQuery).not.toHaveBeenCalled();

		setEventsConnectionState("disconnected");
		fetchQuery.mockResolvedValueOnce(workspaces);
		await expect(loader({ context: { queryClient: { fetchQuery, getQueryData } as unknown as QueryClient } })).resolves.toBe(workspaces);
		expect(refreshDaemonStatus).toHaveBeenCalledTimes(1);
		expect(fetchQuery).toHaveBeenCalledTimes(1);
	});

	it("bypasses the cached fast path and fetches with staleTime 0 when the workspace query is errored", async () => {
		setApiDaemonStatus({ state: "ready", port: 4777 });
		setEventsConnectionState("connected");
		const freshWorkspaces = [...workspaces];
		const fetchQuery = vi.fn().mockResolvedValueOnce(freshWorkspaces);
		const getQueryData = vi.fn(() => workspaces);
		const getQueryState = vi.fn(() => ({ status: "error" as const }));

		await expect(
			loader({
				context: {
					queryClient: { fetchQuery, getQueryData, getQueryState } as unknown as QueryClient,
				},
			}),
		).resolves.toBe(freshWorkspaces);
		expect(refreshDaemonStatus).not.toHaveBeenCalled();
		expect(fetchQuery).toHaveBeenCalledTimes(1);
		expect(fetchQuery).toHaveBeenCalledWith(expect.objectContaining({ staleTime: 0 }));
	});
});

describe("shell sidebar toggle", () => {
	it("does not open a collapsed sidebar on titlebar hover", async () => {
		useUiStore.setState({ isSidebarOpen: false });
		await renderShell();

		const provider = screen.getByTestId("sidebar-provider");
		const expandTrigger = screen.getByRole("button", { name: "Expand sidebar" });

		expect(provider).toHaveAttribute("data-open", "false");
		fireEvent.pointerEnter(expandTrigger);

		expect(provider).toHaveAttribute("data-open", "false");
		expect(useUiStore.getState().isSidebarOpen).toBe(false);
	});

	it("opens the sidebar when the titlebar toggle is clicked", async () => {
		useUiStore.setState({ isSidebarOpen: false });
		await renderShell();

		fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));

		expect(useUiStore.getState().isSidebarOpen).toBe(true);
		expect(screen.getByTestId("sidebar-provider")).toHaveAttribute("data-open", "true");
		expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
	});
});

describe("shell new-shell-terminal shortcut subscription", () => {
	function pressNewShellTerminal() {
		const listener = shellMocks.state.newShellTerminalListener;
		if (!listener) throw new Error("new-shell-terminal listener was not registered");
		act(() => listener());
	}

	// Regression: the shell LAYOUT must own this, not the session view. When the
	// session view owned it, the shortcut did nothing outside a session route —
	// nothing was mounted to hear it.
	// Regression (#4772): ⌘T on the project board has no session to open a terminal in.
	it("ignores the shortcut on the project board", async () => {
		shellMocks.state.routeParams = { projectId: "proj-1" };
		await renderShell();

		pressNewShellTerminal();

		expect(useUiStore.getState().newShellTerminalNonce).toBe(0);
		expect(shellMocks.openShellTerminal).not.toHaveBeenCalled();
	});

	// Regression: a terminal opened from a session view must carry the session
	// id, not just its owning project's, so the daemon can resolve the
	// session's own worktree instead of the registered project root.
	it("scopes the terminal to the session in scope", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		pressNewShellTerminal();

		expect(shellMocks.openShellTerminal).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "proj-1", sessionId: "sess-1" }),
		);
	});

	it.each(["listed", "off-page", "pending", "other worker", "local collision"])("keeps a linked Cloud worker's shortcut off the local daemon (%s)", async (result) => {
		const route = { projectId: "proj-cloud", sessionId: "worker" };
		shellMocks.state.routeParams = route;
		shellMocks.state.linkedSession = { ...route, scope: "cloud" };
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		shellMocks.state.cloudReady = true;
		const worker = { id: route.sessionId, cloud: { orgId: "org-1" } };
		if (result === "listed") setWorkspaces([{ id: route.projectId, kind: "cloud", cloudOrgId: "org-1", sessions: [worker] }] as unknown as WorkspaceSummary[]);
		if (result === "local collision") setWorkspaces([{ id: route.projectId, sessions: [{ id: route.sessionId }] }] as WorkspaceSummary[]);
		await renderShell();
		const action = vi.fn();
		const terminal = shellMocks.state.shellValue?.linkedTerminal;
		if (terminal && result !== "pending") terminal.current = { ...route, sessionId: result === "other worker" ? "other" : route.sessionId, open: action };
		pressNewShellTerminal();
		expect(action).toHaveBeenCalledTimes(result === "off-page" ? 1 : 0);
		if (result === "listed") expect(shellMocks.openShellTerminal).toHaveBeenCalledExactlyOnceWith({ ...route, cloud: worker.cloud });
		else {
			expect(shellMocks.openShellTerminal).not.toHaveBeenCalled();
			if (result !== "off-page") expect(useUiStore.getState().globalToast?.title).toContain("terminal");
		}
	});

	it("preserves the cloud identity for a session-scoped terminal", async () => {
		const session = workspaces[0]!.sessions[0]!;
		session.cloud = { orgId: "cloud-org" };
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		pressNewShellTerminal();

		expect(shellMocks.openShellTerminal).toHaveBeenCalledWith(
			expect.objectContaining({
				projectId: "proj-1",
				sessionId: "sess-1",
				cloud: { orgId: "cloud-org" },
			}),
		);
		delete session.cloud;
	});

	// Session terminals always belong to the session on screen — there is no
	// longer an "owner" session whose worktree could be borrowed here (#3208).
	it("scopes the terminal to the session on screen, not the route's project alone", async () => {
		shellMocks.state.routeParams = { projectId: "proj-2", sessionId: "sess-cross" };
		await renderShell();

		pressNewShellTerminal();

		expect(shellMocks.openShellTerminal).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "proj-2", sessionId: "sess-cross" }),
		);
	});

	it("re-fires on a repeat press so a second terminal can be opened", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		pressNewShellTerminal();
		pressNewShellTerminal();

		expect(useUiStore.getState().newShellTerminalNonce).toBe(2);
		expect(shellMocks.openShellTerminal).toHaveBeenCalledTimes(2);
	});

	// Regression: ⌘T did nothing on a remote machine's session.
	it("opens the terminal on the remote host that owns the session on screen", async () => {
		shellMocks.state.routeParams = { hostId: "box-a", projectId: "remote-proj", sessionId: "remote-sess" };
		await renderShell();

		pressNewShellTerminal();

		expect(shellMocks.openShellTerminal).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "remote-proj", sessionId: "remote-sess" }),
		);
		expect(shellMocks.openShellTerminalHost).toHaveBeenLastCalledWith("box-a");
	});
});

describe("shell keyboard-shortcuts help subscription", () => {
	it("opens the Shortcuts settings page from Customize and closes help", async () => {
		await renderShell();
		act(() => shellMocks.state.keyboardShortcutsListener?.());
		fireEvent.click(screen.getByRole("button", { name: "Customize" }));

		expect(screen.queryByTestId("keyboard-shortcuts")).not.toBeInTheDocument();
		expect(useUiStore.getState().settingsModal).toEqual({ scope: "global", section: "shortcuts" });
	});

	it("opens the keyboard-shortcuts dialog", async () => {
		await renderShell();

		const listener = shellMocks.state.keyboardShortcutsListener;
		if (!listener) throw new Error("keyboard-shortcuts listener was not registered");
		act(() => listener());

		expect(screen.getByTestId("keyboard-shortcuts")).toBeInTheDocument();
	});
});

describe("shell quit confirm subscription", () => {
	it("shows the quit confirm over the startup loader and resolves it either way", async () => {
		shellMocks.state.daemonStatus = { state: "starting", port: 4777 };
		await renderShell();
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();

		const listener = shellMocks.state.quitConfirmListener;
		if (!listener) throw new Error("quit confirm listener was not registered");
		act(() => listener({ keepsRunning: true }));
		fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(shellMocks.resolveQuitConfirm).toHaveBeenLastCalledWith(false);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Quit Orchestrator?" })).not.toBeInTheDocument());

		act(() => listener({ keepsRunning: true }));
		fireEvent.click(await screen.findByRole("button", { name: "Quit" }));
		expect(shellMocks.resolveQuitConfirm).toHaveBeenLastCalledWith(true);
		expect(shellMocks.resolveQuitConfirm).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
	});

	it("opens the Quit AO? dialog on request and reports the answer to the main process", async () => {
		await renderShell();

		const listener = shellMocks.state.quitConfirmListener;
		if (!listener) throw new Error("quit confirm listener was not registered");
		act(() => listener({ keepsRunning: true }));
		expect(
			await screen.findByText("Orchestrator will keep running in the background. You can reopen it from the menu bar."),
		).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Quit" }));
		expect(shellMocks.resolveQuitConfirm).toHaveBeenCalledExactlyOnceWith(true);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Quit Orchestrator?" })).not.toBeInTheDocument());

		act(() => listener({ keepsRunning: false }));
		expect(await screen.findByText("Are you sure you want to quit Orchestrator?")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(shellMocks.resolveQuitConfirm).toHaveBeenLastCalledWith(false);
	});
});

describe("shell new-session shortcut subscription", () => {
	it("opens the new-task page directly for the route project", async () => {
		shellMocks.state.routeParams = { projectId: "proj-1" };
		await renderShell();

		emitShortcut();

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-1", host: undefined, report: undefined },
			replace: false,
		});
		expect(screen.queryByTestId("new-task-flow")).not.toBeInTheDocument();
		expect(screen.queryByTestId("create-project-flow")).not.toBeInTheDocument();
	});

	it("opens the new-task page directly for the project owning the current session", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		emitShortcut();

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-1", host: undefined, report: undefined },
			replace: false,
		});
	});

	it.each([
		{ sessionId: "standalone-1", project: undefined },
		{ sessionId: "automation-worker", project: "proj-2" },
	])("uses the session's own scope for Cmd+N before $sessionId appears in the workspace list", async ({ sessionId, project }) => {
		window.localStorage.setItem("ao.newTask.lastProject", "proj-1");
		shellMocks.state.routeParams = { sessionId };
		shellMocks.state.matchRouteTarget = `/sessions/${sessionId}`;
		await renderShell();
		shellMocks.queryClient.getQueryData.mockImplementation((key: readonly unknown[]) =>
			key[0] === "session" && key[1] === sessionId ? (project ? { id: sessionId, workspaceId: project } : undefined) : workspaces,
		);

		emitShortcut();

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project, host: undefined, report: undefined },
			replace: false,
		});
	});

	it("opens the standalone new-task page directly when no project is in scope", async () => {
		await renderShell();

		emitShortcut();

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project: undefined, host: undefined, report: undefined },
			replace: false,
		});
		expect(screen.queryByTestId("create-project-flow")).not.toBeInTheDocument();
	});

	it("opens in the last project from a page with no project in scope", async () => {
		window.localStorage.setItem("ao.newTask.lastProject", "proj-1");
		await renderShell();

		emitShortcut();

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-1", host: undefined, report: undefined },
			replace: false,
		});
	});

	it.each(["/new", "/NEW"])("stays with the project the new chat page shows at %s, not the last one opened", async (path) => {
		window.localStorage.setItem("ao.newTask.lastProject", "proj-1");
		shellMocks.state.matchRouteTarget = path;
		shellMocks.state.routeSearch = { project: "proj-2" };
		await renderShell();
		const resetBefore = useUiStore.getState().newChatResetNonce;

		emitShortcut();

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-2", host: undefined, report: undefined },
			replace: true,
		});
		expect(useUiStore.getState().newChatResetNonce).toBe(resetBefore + 1);
	});

	it("stays with the project and host a remote new chat page shows", async () => {
		shellMocks.state.matchRouteTarget = "/new";
		shellMocks.state.routeSearch = { project: "remote-proj", host: "host-a" };
		await renderShell();

		emitShortcut();

		const flow = screen.getByTestId("new-task-flow");
		expect(flow).toHaveAttribute("data-project", "remote-proj");
		expect(flow).toHaveAttribute("data-host", "host-a");
	});

	it.each([undefined, "host-a"])("keeps the V2 orchestrator on screen and its machine (%s), not the last project", async (host) => {
		window.localStorage.setItem("ao.newTask.lastProject", "proj-1");
		shellMocks.state.routeParams = { orchestratorId: "proj-2" };
		shellMocks.state.matchRouteTarget = "/orchestrators/proj-2";
		shellMocks.state.routeSearch = host ? { host } : {};
		await renderShell();

		emitShortcut();

		if (host) {
			const flow = screen.getByTestId("new-task-flow");
			expect(flow).toHaveAttribute("data-project", "proj-2");
			expect(flow).toHaveAttribute("data-host", host);
			return;
		}
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-2", host: undefined, report: undefined },
			replace: false,
		});
	});

	it("routes cloud or provisioning projects through requestNewTask instead of bypassing NewTaskNavigator", async () => {
		shellMocks.state.routeParams = { projectId: "cloud-1" };
		await renderShell();

		emitShortcut();

		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(screen.getByTestId("new-task-flow")).toHaveAttribute("data-project", "cloud-1");
	});
});

describe("shell application shortcut subscriptions", () => {
	it("opens settings", async () => {
		await renderShell();

		act(() => shellMocks.state.openSettingsListener?.());

		expect(useUiStore.getState().settingsModal).toEqual({ scope: "global" });
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("leaves an open Remote hosts page mounted when a link asks for it", async () => {
		await renderShell();
		act(() => shellMocks.state.openSettingsListener?.("remoteHosts"));
		const opened = useUiStore.getState().settingsModal;
		expect(opened).toMatchObject({ scope: "global", section: "remoteHosts" });
		act(() => useUiStore.getState().setRemoteHostsPageOpen(true));
		act(() => shellMocks.state.openSettingsListener?.("remoteHosts"));
		expect(useUiStore.getState().settingsModal).toBe(opened);
		act(() => useUiStore.getState().setRemoteHostsPageOpen(false));
	});

	// Sidebar order for the fixture: sess-3, sess-1 (newest first; terminated
	// sessions are not listed), then proj-2's sess-cross.
	it("moves to the next session in sidebar order, crossing into the next project", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		act(() => shellMocks.state.nextSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-2", sessionId: "sess-cross" },
		});
	});

	it("moves to the previous session and skips terminated ones", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		act(() => shellMocks.state.previousSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-3" },
		});
	});

	it("wraps to the last session when moving previous from the first", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-3" };
		await renderShell();

		act(() => shellMocks.state.previousSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-2", sessionId: "sess-cross" },
		});
	});

	it("wraps to the first session when moving next from the last", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-cross" };
		await renderShell();

		act(() => shellMocks.state.nextSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-3" },
		});
	});

	it("starts at the first session going forward and the last going backward from a project board", async () => {
		shellMocks.state.routeParams = { projectId: "proj-1" };
		await renderShell();

		act(() => shellMocks.state.nextSessionListener?.());
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-3" },
		});

		act(() => shellMocks.state.previousSessionListener?.());
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-2", sessionId: "sess-cross" },
		});
	});

	it("follows the project order the user dragged the sidebar into", async () => {
		useSidebarOrderStore.setState({ projectOrder: ["proj-2", "proj-1"] });
		shellMocks.state.routeParams = { sessionId: "sess-cross" };
		await renderShell();

		act(() => shellMocks.state.nextSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-3" },
		});
	});

	it("follows the session order the user dragged within a project", async () => {
		useSidebarOrderStore.setState({ sessionOrders: { "proj-1": ["sess-1", "sess-3"] } });
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		act(() => shellMocks.state.nextSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-3" },
		});
	});

	it("lists each project's pinned sessions first within that project, once", async () => {
		setWorkspaces([
			{
				...workspaces[0],
				sessions: [
					{ id: "sess-1", workspaceId: "proj-1", status: "working" },
					{ id: "sess-3", workspaceId: "proj-1", status: "idle", isPinned: true, pinnedAt: "2026-10-10T00:00:00Z" },
				],
			},
			{
				...workspaces[1],
				sessions: [{ id: "sess-cross", workspaceId: "proj-2", status: "working", isPinned: true, pinnedAt: "2026-10-11T00:00:00Z" }],
			},
		] as unknown as WorkspaceSummary[]);
		shellMocks.state.routeParams = { sessionId: "sess-3" };
		await renderShell();

		// Pinned sess-3 leads its own project; proj-2's newer pin stays in proj-2.
		emitAppShortcut({ id: "jump-to-session", index: 0 });
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-3" },
		});
		emitAppShortcut({ id: "jump-to-session", index: 1 });
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
		emitAppShortcut({ id: "jump-to-session", index: 2 });
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-2", sessionId: "sess-cross" },
		});
	});

	it.each(["v1", "v2"] as const)("jumps to sessions in legacy sidebar order in %s and ignores digits past the end", async (mode) => {
		shellMocks.state.orchestratorMode = mode;
		useUiStore.setState({ legacySidebar: mode === "v2" });
		await renderShell();

		emitAppShortcut({ id: "jump-to-session", index: 1 });
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});

		shellMocks.navigate.mockClear();
		emitAppShortcut({ id: "jump-to-session", index: 8 });
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("follows V2 bot activity and drag order without falling back to session positions", async () => {
		shellMocks.state.orchestratorMode = "v2";
		setWorkspaces(workspaces.map((workspace) => ({
			...workspace,
			identity: { name: workspace.name, color: "blue", setUp: true, nameSet: true },
		})));
		useSidebarViewStore.setState({
			orchestratorProjectIds: ["missing", "proj-1", "proj-2"],
			orchestratorSort: "recent",
			orchestratorActivityAt: { "proj-2": 100 },
		});
		await renderShell();
		const first = (id: string) => {
			emitAppShortcut({ id: "jump-to-session", index: 0 });
			expect(shellMocks.navigate).toHaveBeenLastCalledWith({
				to: "/orchestrators/$orchestratorId", params: { orchestratorId: id }, search: {},
			});
		};
		first("proj-2");
		useSidebarViewStore.getState().touchOrchestrator("proj-1", 200);
		first("proj-1");
		useSidebarViewStore.getState().setOrchestratorOrder(["proj-2", "proj-1"]);
		first("proj-2");

		shellMocks.navigate.mockClear();
		emitAppShortcut({ id: "jump-to-session", index: 2 });
		emitAppShortcut({ id: "jump-to-session", index: 8 });
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("numbers V2 bots with sessions even when omitted from the saved list and opens the right host for duplicate project IDs", async () => {
		shellMocks.state.orchestratorMode = "v2";
		const bot = (name: string) => ({ name, color: "blue", setUp: true, nameSet: true });
		setWorkspaces([{ ...workspaces[0], identity: bot("Atlas") }, { ...workspaces[1], identity: bot("Beta") }]);
		shellMocks.state.remoteWorkspaces = [{ ...workspaces[0], hostId: "box", identity: bot("Scout") }];
		useSidebarViewStore.setState({
			orchestratorProjectIds: [sessionUiKey("proj-1", "box"), "proj-1"],
			orchestratorSort: "name",
		});
		await renderShell();
		emitAppShortcut({ id: "jump-to-session", index: 1 });
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-2" }, search: {},
		});
		emitAppShortcut({ id: "jump-to-session", index: 2 });
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({
			to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-1" }, search: { host: "box" },
		});
	});

	it("leaves the digits to the command palette while it is open", async () => {
		await renderShell();
		useUiStore.setState({ isCommandPaletteOpen: true });

		emitAppShortcut({ id: "jump-to-session", index: 0 });

		expect(shellMocks.navigate).not.toHaveBeenCalled();
		useUiStore.setState({ isCommandPaletteOpen: false });
	});

	it("jumps between sessions that need attention, skipping the rest", async () => {
		const working = (id: string) => ({ id, workspaceId: "proj-1", status: "working" });
		const needsInput = (id: string) => ({ id, workspaceId: "proj-1", status: "needs_input" });
		setWorkspaces([
			{ ...workspaces[0], sessions: [working("a"), needsInput("b"), working("c"), needsInput("d")] },
			{ ...workspaces[1], sessions: [working("e")] },
		] as unknown as WorkspaceSummary[]);
		shellMocks.state.routeParams = { sessionId: "d" };
		await renderShell();
		const ids = () => shellMocks.navigate.mock.calls.map(([target]) => target.params.sessionId);

		emitAppShortcut({ id: "next-attention-session" });
		emitAppShortcut({ id: "previous-attention-session" });

		// Sidebar order is d, c, b, a (newest first) then e; the only other
		// attention session from d is b, both ways round.
		expect(ids().every((id) => id === "b")).toBe(true);
		expect(ids().length).toBeGreaterThan(0);
	});

	it("says so when nothing needs attention", async () => {
		shellMocks.state.routeParams = { sessionId: "sess-1" };
		await renderShell();

		emitAppShortcut({ id: "next-attention-session" });

		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast?.title).toBe("No other sessions need attention");
	});

	it("goes back and forward through route history", async () => {
		await renderShell();

		emitAppShortcut({ id: "history-back" });
		emitAppShortcut({ id: "history-forward" });

		expect(shellMocks.router.history.back).toHaveBeenCalledTimes(1);
		expect(shellMocks.router.history.forward).toHaveBeenCalledTimes(1);
	});

	it.each([
		["home", {}, "/"],
		["project board", { projectId: "proj-1" }, "/projects/$projectId"],
		["project session", { projectId: "proj-1", sessionId: "sess-1" }, "/projects/$projectId/sessions/$sessionId"],
		["standalone session", { sessionId: "standalone-1" }, "/sessions/$sessionId"],
	] as const)("returns from Settings to %s without changing its route or draft", async (_origin, params, route) => {
		shellMocks.state.routeParams = params;
		shellMocks.state.matchRouteTarget = route;
		await renderShell();
		const draft = screen.getByRole("textbox", { name: "Page draft" });
		fireEvent.change(draft, { target: { value: "Keep my draft" } });
		for (const canGoBack of [false, true]) {
			shellMocks.router.history.canGoBack.mockReturnValue(canGoBack);
			for (const action of ["Titlebar Back", "Windows Back", "shortcut"]) {
				act(() => useUiStore.getState().openGlobalSettings("harness"));
				if (action === "shortcut") emitAppShortcut({ id: "history-back" });
				else fireEvent.click(screen.getByRole("button", { name: action }));
				expect(useUiStore.getState().settingsModal).toBeNull();
				expect(screen.getByRole("textbox", { name: "Page draft" })).toBe(draft);
				expect(draft).toHaveValue("Keep my draft");
			}
		}
		expect(shellMocks.router.history.back).not.toHaveBeenCalled();
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		// The next shortcut resumes ordinary route navigation.
		emitAppShortcut({ id: "history-back" });
		expect(shellMocks.router.history.back).toHaveBeenCalledTimes(1);
	});

	it("does not go back past the first route", async () => {
		shellMocks.router.history.canGoBack.mockReturnValue(false);
		await renderShell();

		emitAppShortcut({ id: "history-back" });

		expect(shellMocks.router.history.back).not.toHaveBeenCalled();
	});

	it.each(["Titlebar Back", "Windows Back", "shortcut"])("returns to covered project settings using %s", async (action) => {
		await renderShell();
		act(() => {
			useUiStore.getState().openProjectSettings("proj-1");
			useUiStore.getState().openGlobalSettings("harness", { preserveProject: true });
		});
		if (action === "shortcut") emitAppShortcut({ id: "history-back" });
		else fireEvent.click(screen.getByRole("button", { name: action }));
		expect(useUiStore.getState().settingsModal).toEqual({ scope: "project", projectId: "proj-1" });
		expect(shellMocks.router.history.back).not.toHaveBeenCalled();
	});

	it("toggles the sidebar from the main-process shortcut", async () => {
		useUiStore.setState({ isSidebarOpen: true });
		await renderShell();

		emitAppShortcut({ id: "toggle-sidebar" });
		expect(useUiStore.getState().isSidebarOpen).toBe(false);
		emitAppShortcut({ id: "toggle-sidebar" });
		expect(useUiStore.getState().isSidebarOpen).toBe(true);
	});

	it("moves between standalone sessions without constructing a project route", async () => {
		const standalone = {
			id: "__standalone__",
			name: "Standalone agents",
			kind: "standalone",
			path: "",
			sessions: [
				{ id: "standalone-1", workspaceId: "", status: "working" },
				{ id: "standalone-2", workspaceId: "", status: "idle" },
			],
		} as unknown as WorkspaceSummary;
		shellMocks.state.routeParams = { sessionId: "standalone-1" };
		shellMocks.state.workspaces = [...workspaces, standalone];
		shellMocks.state.workspaceQuery = {
			data: shellMocks.state.workspaces,
			dataUpdatedAt: 0,
			isError: false,
			isSuccess: true,
		};
		await renderShell();

		// The Scratchpad lists newest first (standalone-2, standalone-1).
		act(() => shellMocks.state.previousSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/sessions/$sessionId",
			params: { sessionId: "standalone-2" },
		});
	});

	it("cycles only sessions on the selected remote host when IDs collide", async () => {
		shellMocks.state.routeParams = { hostId: "box-b", sessionId: "sess-1" };
		shellMocks.state.remoteWorkspaces = [
			{ hostId: "box-a", id: "proj-1", sessions: [
				{ id: "sess-1", status: "working" }, { id: "box-a-next", status: "idle" },
			] },
			{ hostId: "box-b", id: "proj-1", sessions: [
				{ id: "sess-1", status: "working" }, { id: "box-b-next", status: "idle" },
			] },
		] as WorkspaceSummary[];
		await renderShell();

		act(() => shellMocks.state.nextSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "box-b", projectId: "proj-1", sessionId: "box-b-next" },
		});
	});

	it("cycles remote standalone sessions on their host", async () => {
		shellMocks.state.routeParams = { hostId: "box-b", sessionId: "standalone-1" };
		shellMocks.state.remoteWorkspaces = [{
			hostId: "box-b", id: "__standalone__", sessions: [
				{ id: "standalone-1", status: "working" },
				{ id: "standalone-2", status: "idle" },
			],
		}] as WorkspaceSummary[];
		await renderShell();

		act(() => shellMocks.state.previousSessionListener?.());

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/session/$sessionId",
			params: { hostId: "box-b", sessionId: "standalone-2" },
		});
	});
});

describe("shell folder drag-and-drop", () => {
	function fileDragTransfer(options: { fileName?: string; isDirectory: boolean }) {
		const file = new File([], options.fileName ?? "dropped-folder");
		return {
			dropEffect: "none",
			items: [
				{
					getAsFile: () => file,
					kind: "file",
					webkitGetAsEntry: () => ({ isDirectory: options.isDirectory }),
				},
			],
			types: ["Files"],
		};
	}

	it("does not show the overlay for a plain-file drag", async () => {
		await renderShell();

		fireEvent.dragEnter(window, { dataTransfer: fileDragTransfer({ isDirectory: false }) });
		expect(screen.queryByTestId("folder-drop-overlay")).not.toBeInTheDocument();
	});

	it("shows the drop overlay while a folder is dragged over the window, and hides it on leave", async () => {
		await renderShell();

		fireEvent.dragEnter(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		expect(screen.getByTestId("folder-drop-overlay")).toBeInTheDocument();

		fireEvent.dragLeave(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		expect(screen.queryByTestId("folder-drop-overlay")).not.toBeInTheDocument();
	});

	// Regression: dragenter/dragleave fire again for every child-element boundary
	// the pointer crosses while hovering inside the window, not just at the
	// window's own edge. A relatedTarget-blind counter is what keeps the overlay
	// from flickering off mid-drag.
	it("does not flicker the overlay when the pointer crosses a child element", async () => {
		await renderShell();

		fireEvent.dragEnter(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		fireEvent.dragEnter(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		expect(screen.getByTestId("folder-drop-overlay")).toBeInTheDocument();

		fireEvent.dragLeave(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		expect(screen.getByTestId("folder-drop-overlay")).toBeInTheDocument();

		fireEvent.dragLeave(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		expect(screen.queryByTestId("folder-drop-overlay")).not.toBeInTheDocument();
	});

	it("resolves the dropped folder's real path and opens the create-project flow", async () => {
		await renderShell();

		fireEvent.dragEnter(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		fireEvent.drop(window, { dataTransfer: fileDragTransfer({ fileName: "my-project", isDirectory: true }) });

		expect(shellMocks.getPathForFile).toHaveBeenCalledTimes(1);
		expect(screen.queryByTestId("folder-drop-overlay")).not.toBeInTheDocument();
		expect(screen.getByTestId("create-project-flow")).toHaveAttribute("data-path", "/dropped/my-project");
		expect(useUiStore.getState().folderDropRequest).toEqual({ nonce: 1, path: "/dropped/my-project" });
	});

	it("ignores a drop that is not a folder", async () => {
		await renderShell();

		fireEvent.drop(window, { dataTransfer: fileDragTransfer({ isDirectory: false }) });

		expect(shellMocks.getPathForFile).not.toHaveBeenCalled();
		expect(useUiStore.getState().folderDropRequest).toBeNull();
		expect(screen.queryByTestId("create-project-flow")).not.toBeInTheDocument();
	});

	it("re-fires on a repeated drop so a second folder can be added", async () => {
		await renderShell();

		fireEvent.drop(window, { dataTransfer: fileDragTransfer({ fileName: "first", isDirectory: true }) });
		fireEvent.drop(window, { dataTransfer: fileDragTransfer({ fileName: "second", isDirectory: true }) });

		expect(useUiStore.getState().folderDropRequest).toEqual({ nonce: 2, path: "/dropped/second" });
	});

	// Regression: XtermTerminal used to stopPropagation() on a plain (non-folder)
	// file drop, so this drop event never reached the window and dragDepthRef
	// was never reset. The next folder drag then bumped from a stale nonzero
	// depth, missed the === 1 branch, and never showed the overlay. Xterm no
	// longer stops propagation for a non-directory drop, so this event now
	// always reaches the window; this test locks in that the window's own
	// reset logic correctly recovers once it does.
	it("does not suppress the next folder drag's overlay after a plain file drop resets the counter", async () => {
		await renderShell();

		fireEvent.dragEnter(window, { dataTransfer: fileDragTransfer({ isDirectory: false }) });
		fireEvent.drop(window, { dataTransfer: fileDragTransfer({ isDirectory: false }) });
		expect(screen.queryByTestId("folder-drop-overlay")).not.toBeInTheDocument();

		fireEvent.dragEnter(window, { dataTransfer: fileDragTransfer({ isDirectory: true }) });
		expect(screen.getByTestId("folder-drop-overlay")).toBeInTheDocument();
	});
});

describe("shell taskbar-icon folder drop subscription", () => {
	it("opens the create-project flow for a folder dropped on the app's icon/shortcut", async () => {
		await renderShell();
		expect(shellMocks.onOpenFolderPath).toHaveBeenCalledTimes(1);

		const listener = shellMocks.state.openFolderPathListener;
		if (!listener) throw new Error("open-folder-path listener was not registered");
		act(() => listener("/dropped-on-icon/my-project"));

		expect(useUiStore.getState().folderDropRequest).toEqual({ nonce: 1, path: "/dropped-on-icon/my-project" });
		expect(screen.getByTestId("create-project-flow")).toHaveAttribute("data-path", "/dropped-on-icon/my-project");
	});
});

/** Delivers an ao-app:// session deep link the way the main process does. */
function emitSessionDeepLink(rawUrl: string) {
	const listener = shellMocks.state.sessionDeepLinkListener;
	if (!listener) throw new Error("session deep link listener was not registered");
	act(() => listener(rawUrl));
}

describe("shell session deep links", () => {
	// The startup gate needs the confirmed startup fetch: a ready daemon plus
	// its resolved re-fetch marks the first workspace page trustworthy.
	function setReadyDaemon() {
		shellMocks.state.daemonStatus = { state: "ready", port: 4266, pid: 1234 };
	}
	async function renderShellWithReadyDaemon() {
		setReadyDaemon();
		const view = await renderShell();
		await act(async () => {
			await Promise.resolve();
		});
		return view;
	}

	beforeEach(() => {
		shellMocks.state.remoteLoadedProjectHostIds = [];
		shellMocks.state.remoteLoadedSessionHostIds = [];
		shellMocks.state.cloudSessionStatus = "authenticated";
		shellMocks.state.remoteHostsState = { hosts: [], listed: false, settled: true, refresh: async () => undefined };
	});

	it("navigates to a live session named by an ao-app link", async () => {
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
	});

	it("closes global settings so the linked session is not left hidden behind it", async () => {
		await renderShellWithReadyDaemon();
		act(() => useUiStore.setState({ settingsModal: { scope: "global" } }));
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
	});

	it("holds a link that arrives before the first workspace page succeeds, then flushes it", async () => {
		// Daemon-not-ready startup: the query sits in error with no data, so the
		// workspace lists are empty and a naive handler would toast not-found
		// for a session that exists.
		shellMocks.state.workspaces = [];
		shellMocks.state.workspaceQuery = { data: [], dataUpdatedAt: 0, isError: true, isSuccess: false };
		const view = await renderShell();

		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toBeNull();

		// The daemon becomes ready and the confirmed startup fetch lands.
		shellMocks.state.workspaces = workspaces;
		shellMocks.state.workspaceQuery = { data: workspaces, dataUpdatedAt: 0, isError: false, isSuccess: true };
		setReadyDaemon();
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
			await Promise.resolve();
		});

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
	});

	it("waits for the confirmed startup fetch when a cached empty page already succeeded", async () => {
		// The route loader cached [] before the daemon port was known: the query
		// is green, but startup has not confirmed the page yet (CodeRabbit round
		// 2). Processing now would toast not-found for a session that exists.
		shellMocks.state.workspaces = [];
		shellMocks.state.workspaceQuery = { data: [], dataUpdatedAt: 0, isError: false, isSuccess: true };
		const view = await renderShell();

		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toBeNull();

		// The confirmed startup fetch lands with real data.
		shellMocks.state.workspaces = workspaces;
		shellMocks.state.workspaceQuery = { data: workspaces, dataUpdatedAt: 0, isError: false, isSuccess: true };
		setReadyDaemon();
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
			await Promise.resolve();
		});

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
	});

	it("keeps the workspace that resolved the session, not a same-id local project", async () => {
		// Local project `proj-1` lacks `sess-x`; the remote host's `proj-1` has
		// it. The remote workspace must win route and hostId, not a local
		// project picked by id alone (CodeRabbit round 2).
		shellMocks.state.workspaces = [
			{ id: "proj-1", name: "Local", path: "/local", sessions: [{ id: "sess-other", status: "idle" }] },
		] as unknown as WorkspaceSummary[];
		shellMocks.state.workspaceQuery = { data: shellMocks.state.workspaces, dataUpdatedAt: 0, isError: false, isSuccess: true };
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-1", hostId: "box-a", sessions: [{ id: "sess-x", status: "working" }] },
		] as unknown as WorkspaceSummary[];
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-x");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "box-a", projectId: "proj-1", sessionId: "sess-x" },
		});
	});

	it("opens this machine's session when a remote machine has the same id", async () => {
		shellMocks.state.workspaces = [
			{ id: "proj-1", name: "Local", path: "/local", sessions: [{ id: "sess-1", status: "working" }] },
		] as unknown as WorkspaceSummary[];
		shellMocks.state.workspaceQuery = { data: shellMocks.state.workspaces, dataUpdatedAt: 0, isError: false, isSuccess: true };
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-1", hostId: "box-a", sessions: [{ id: "sess-1", status: "working" }] },
		] as unknown as WorkspaceSummary[];
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("opens the machine where the session was used last when two remote machines have the same id", async () => {
		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connected" }, { hostId: "box-b", status: "connected" }], listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteLoadedProjectHostIds = ["box-a", "box-b"];
		shellMocks.state.remoteLoadedSessionHostIds = ["box-a", "box-b"];
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-remote", hostId: "box-a", sessions: [{ id: "sess-remote", status: "working", lastInteractionAt: "2026-12-01T10:00:00Z" }] },
			{ id: "proj-remote", hostId: "box-b", sessions: [{ id: "sess-remote", status: "working", lastInteractionAt: "2026-12-02T10:00:00Z" }] },
		] as unknown as WorkspaceSummary[];
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-remote/sess-remote");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "box-b", projectId: "proj-remote", sessionId: "sess-remote" },
		});
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	function setupCloudChat(client: Record<string, unknown>, ...links: string[]) {
		shellMocks.state.cloudClient = client;
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		shellMocks.state.chatSource = "cloud";
		shellMocks.state.chatLinks = links;
	}

	async function renderCloudChat(getSession: ReturnType<typeof vi.fn>, ...links: string[]) {
		setupCloudChat({ getSession }, ...links);
		await renderShellWithReadyDaemon();
		return (name: string) => fireEvent.click(screen.getByRole("link", { name }));
	}

	function cloudLinkTarget(projectId: string, sessionId: string) {
		return {
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId, sessionId },
			state: { linkedSession: { projectId, sessionId, scope: "cloud" } },
		};
	}

	it("preserves the Cloud destination selected from a listed match in local Chat", async () => {
		const url = "ao://sessions/proj-cloud/worker";
		const getSession = vi.fn();
		setupCloudChat({ getSession }, url);
		shellMocks.state.chatSource = undefined;
		const cloud = { id: "proj-cloud", kind: "cloud", cloudOrgId: "org-1", sessions: [{ id: "worker" }] } as unknown as WorkspaceSummary;
		setWorkspaces([...workspaces, cloud]);
		await renderShellWithReadyDaemon();
		fireEvent.click(screen.getByRole("link", { name: url }));
		expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("proj-cloud", "worker"));
		expect(getSession).not.toHaveBeenCalled();
	});

	it("opens the same unlisted session from Cloud Chat and an external link", async () => {
		const url = "ao://sessions/proj-cloud/sess-cloud";
		const session = { id: "sess-cloud", projectId: "proj-cloud", orgId: "org-1" };
		const getSession = vi.fn(async () => ({ session }));
		const click = await renderCloudChat(getSession, url);
		const destination = cloudLinkTarget("proj-cloud", "sess-cloud");
		click(url);
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledWith(destination));
		expect(getSession).toHaveBeenCalledWith("org-1", "sess-cloud");
		expect(useUiStore.getState().globalToast).toBeNull();
		emitSessionDeepLink("ao-app://sessions/proj-cloud/sess-cloud");
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenNthCalledWith(2, destination));
	});

	it("keeps a pending Chat open when Electron delivers an unsupported session route", async () => {
		const url = "ao://sessions/proj-cloud/sess-cloud";
		const session = { id: "sess-cloud", projectId: "proj-cloud", orgId: "org-1" };
		const click = await renderCloudChat(vi.fn(async () => ({ session })), url);
		await act(async () => {
			click(url);
			emitSessionDeepLink("ao-app://sessions/proj-cloud/other/kill");
		});
		expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("proj-cloud", "sess-cloud"));
	});

	it("keeps Settings open when a Chat lookup finishes after a sidebar click", async () => {
		const url = "ao://sessions/proj-cloud/worker";
		const click = await renderCloudChat(vi.fn(async () => ({ session: { id: "worker", projectId: "proj-cloud", orgId: "org-1" } })), url);
		await act(async () => {
			click(url);
			useUiStore.getState().openGlobalSettings();
		});
		expect(useUiStore.getState().settingsModal?.scope).toBe("global");
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it.each(["unlisted", "listed", "active share", "revoked share"])("distinguishes Cloud session routes from a local project with the same id (%s)", async (state) => {
		const url = "ao://sessions/proj-cloud/worker";
		const session = { id: "worker", projectId: "proj-cloud", orgId: "org-1" };
		const local: WorkspaceSummary = { id: "proj-cloud", name: "Local", path: "/local", sessions: [] };
		const cloud = { ...local, kind: "cloud", cloudOrgId: "org-1", sessions: [session], shared: state.endsWith("share") ? {} : undefined } as unknown as WorkspaceSummary;
		if (state === "active share") shellMocks.queryClient.getQueriesData.mockReturnValue([[["cloud-shared-workspaces", "", "test-user"], [cloud]]]);
		setWorkspaces(state === "unlisted" ? [local] : [local, cloud]);
		const click = await renderCloudChat(vi.fn(async () => ({ session })), url);
		await act(async () => { click(url); });
		if (state === "listed" || state === "active share") expect(shellMocks.navigate).toHaveBeenCalledTimes(1);
		else expect(shellMocks.navigate).not.toHaveBeenCalled();
		if (state.endsWith("share")) expect(shellMocks.queryClient.refetchQueries).toHaveBeenCalled();
	});

	it("keeps the existing IPC listener current across organization changes", async () => {
		const getSession = vi.fn(async (orgId: string, id: string) => ({ session: { id, projectId: "proj-cloud", orgId } }));
		setupCloudChat({ getSession });
		const view = await renderShellWithReadyDaemon();
		const listener = shellMocks.state.sessionDeepLinkListener;
		shellMocks.state.cloudOrg = { org: { id: "org-2" }, isLoading: false };
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		await act(async () => { listener?.("ao-app://sessions/proj-cloud/worker"); });
		expect(getSession).toHaveBeenCalledExactlyOnceWith("org-2", "worker");
		expect(shellMocks.navigate).toHaveBeenCalledTimes(1);
	});

	it("authorizes a queued external session in the new organization before navigating", async () => {
		const getSession = vi.fn(async (orgId: string, id: string) => ({ session: { id, projectId: "proj-cloud", orgId } }));
		setupCloudChat({ getSession });
		shellMocks.state.sharedCloudLoading = true;
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-cloud/worker");
		expect(getSession).not.toHaveBeenCalled();
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		shellMocks.state.cloudOrg = { org: { id: "org-2" }, isLoading: false };
		shellMocks.state.sharedCloudLoading = false;
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		expect(getSession).toHaveBeenCalledExactlyOnceWith("org-2", "worker");
		expect(shellMocks.navigate).toHaveBeenCalledTimes(1);
		expect(getSession).toHaveBeenCalledBefore(shellMocks.navigate);
	});

	it("refuses a mismatched or denied Cloud Chat lookup", async () => {
		const url = "ao://sessions/proj-cloud/sess-cloud";
		const getSession = vi.fn()
			.mockResolvedValueOnce({ session: { id: "other", projectId: "proj-cloud", orgId: "org-1" } })
			.mockResolvedValueOnce({ session: { id: "sess-cloud", projectId: "other", orgId: "org-1" } })
			.mockResolvedValueOnce({ session: { id: "sess-cloud", projectId: "proj-cloud", orgId: "other" } })
			.mockRejectedValueOnce(new CloudCpError("forbidden", { status: 403 }));
		const click = await renderCloudChat(getSession, url);
		for (let mismatch = 0; mismatch < 3; mismatch++) {
			await act(async () => { click(url); });
			expect(useUiStore.getState().globalToast?.title).toContain("Session not found");
			act(() => useUiStore.setState({ globalToast: null }));
		}
		await act(async () => { click(url); });
		expect(await screen.findByRole("dialog", { name: "You don't have access to this session" })).toBeInTheDocument();
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("opens a local session from Cloud Chat without querying Cloud or guessing between paired hosts", async () => {
		const local = "ao://sessions/proj-1/sess-1";
		const ambiguous = "ao://sessions/duplicate/worker";
		const getSession = vi.fn();
		const ids = ["box-a", "box-b"];
		shellMocks.state.remoteHostsState = { hosts: ids.map((hostId) => ({ hostId, status: "connected" })), listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteLoadedProjectHostIds = ids;
		shellMocks.state.remoteLoadedSessionHostIds = ids;
		shellMocks.state.remoteWorkspaces = ids.map((hostId) => ({
			id: "duplicate", hostId, sessions: [{ id: "worker" }],
		})) as WorkspaceSummary[];
		const click = await renderCloudChat(getSession, local, ambiguous);
		click(local);
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
			state: { linkedSession: { projectId: "proj-1", sessionId: "sess-1", scope: "local" } },
		});
		click(ambiguous);
		expect(shellMocks.navigate).toHaveBeenCalledTimes(1);
		expect(useUiStore.getState().globalToast?.title).toContain("Session not found");
		expect(getSession).not.toHaveBeenCalled();
	});

	it.each(["paired", "local", "denied"])("keeps an unlisted Cloud worker distinct from a machine with the same IDs (%s)", async (collision) => {
		const url = "ao://sessions/proj-cloud/worker";
		const session = { id: "worker", projectId: "proj-cloud", orgId: "org-1" };
		const getSession = vi.fn(async () => {
			if (collision === "denied") throw new CloudCpError("not found", { status: 404 });
			return { session };
		});
		const cloud = { id: "proj-cloud", name: "Cloud", kind: "cloud", cloudOrgId: "org-1", sessions: [] } as unknown as WorkspaceSummary;
		const machine = { id: "proj-cloud", path: "/machine", sessions: [session] } as unknown as WorkspaceSummary;
		setWorkspaces(collision === "local" ? [cloud, machine] : [cloud]);
		setupCloudChat({ getSession }, url);
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box", status: "connected" }], listed: true, settled: false, refresh: async () => undefined };
		if (collision !== "local") shellMocks.state.remoteWorkspaces = [{ ...machine, hostId: "box" }];
		const view = await renderShellWithReadyDaemon();
		fireEvent.click(screen.getByRole("link", { name: url }));
		shellMocks.state.remoteHostsState = { ...shellMocks.state.remoteHostsState, settled: true };
		shellMocks.state.remoteLoadedProjectHostIds = ["box"];
		shellMocks.state.remoteLoadedSessionHostIds = ["box"];
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		expect(getSession).toHaveBeenCalledExactlyOnceWith("org-1", "worker");
		if (collision === "paired") expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("proj-cloud", "worker"));
		else expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("preserves an external lookup when the Chat destination is offline", async () => {
		const url = "ao://sessions/remote/worker";
		const session = { id: "external", projectId: "proj-cloud", orgId: "org-1" };
		const getSession = vi.fn(async () => ({ session }));
		shellMocks.state.remoteWorkspaces = [{ id: "remote", hostId: "offline", sessions: [{ id: "worker" }] }] as WorkspaceSummary[];
		const click = await renderCloudChat(getSession, url);
		await act(async () => {
			emitSessionDeepLink("ao-app://sessions/proj-cloud/external");
			click(url);
		});
		expect(shellMocks.navigate).toHaveBeenCalledWith(cloudLinkTarget("proj-cloud", "external"));
	});

	it.each(["accepted", "denied"])("holds an earlier external result until the newer Chat lookup is %s", async (outcome) => {
		const url = "ao://sessions/proj-cloud/newer";
		const getSession = vi.fn(async (_org: string, id: string) => {
			if (id === "newer" && outcome === "denied") throw new CloudCpError("forbidden", { status: 403 });
			return { session: { id, projectId: "proj-cloud", orgId: "org-1" } };
		});
		const click = await renderCloudChat(getSession, url);
		await act(async () => {
			emitSessionDeepLink("ao-app://sessions/proj-cloud/older");
			click(url);
		});
		expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("proj-cloud", outcome === "accepted" ? "newer" : "older"));
	});

	it.each(["allowed", "denied", "local collision"])("rechecks a deferred external session after an organization change (%s)", async (access) => {
		const url = "ao://sessions/proj-cloud/chat";
		let finishChat: () => void;
		const getSession = vi.fn(async (orgId: string, id: string) => {
			if (id === "chat") await new Promise<void>((resolve) => { finishChat = resolve; });
			if (orgId === "org-2" && access === "denied") throw new CloudCpError("forbidden", { status: 403 });
			return { session: { id, projectId: "proj-cloud", orgId } };
		});
		setupCloudChat({ getSession }, url);
		const view = await renderShellWithReadyDaemon();
		await act(async () => {
			emitSessionDeepLink("ao-app://sessions/proj-cloud/external");
			fireEvent.click(screen.getByRole("link", { name: url }));
		});
		expect(shellMocks.navigate).not.toHaveBeenCalled();

		// A paired computer now lists the same id. It cannot answer for Cloud.
		shellMocks.state.remoteWorkspaces = [{ id: "proj-cloud", hostId: "box", sessions: [{ id: "external" }] }] as WorkspaceSummary[];
		if (access === "local collision") setWorkspaces([{ id: "proj-cloud", sessions: [{ id: "external" }] }] as WorkspaceSummary[]);
		shellMocks.state.cloudOrg = { org: { id: "org-2" }, isLoading: false };
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		await act(async () => { finishChat(); });
		expect(getSession.mock.calls).toEqual([["org-1", "external"], ["org-1", "chat"], ["org-2", "external"]]);
		if (access === "local collision") {
			expect(shellMocks.navigate).not.toHaveBeenCalled();
			expect(useUiStore.getState().globalToast).toBeTruthy();
		} else if (access === "denied") {
			expect(shellMocks.navigate).not.toHaveBeenCalled();
			expect(await screen.findByRole("dialog", { name: "You don't have access to this session" })).toBeInTheDocument();
		} else {
			expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("proj-cloud", "external"));
		}
	});

	it.each(["project selection", "account reset", "project removal", "Back to reset", "Forward to reset"])("handles a retried external link after %s", async (reason) => {
		const url = "ao://sessions/proj-cloud/chat";
		let release!: () => void;
		const pending = new Promise<void>((resolve) => { release = resolve; });
		const getSession = vi.fn(async (orgId: string, id: string) => {
			await pending;
			return { session: { id, projectId: "proj-cloud", orgId } };
		});
		shellMocks.router.subscribe.mockClear();
		setupCloudChat({ getSession }, url);
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-cloud/external");
		fireEvent.click(screen.getByRole("link", { name: url }));
		shellMocks.state.cloudOrg = { org: { id: "org-2" }, isLoading: false };
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		expect(getSession).toHaveBeenLastCalledWith("org-2", "external");
		const reset = reason === "account reset";
		const history = reason.endsWith("to reset");
		const index = reason === "Back to reset" ? 0 : history || reason === "project selection" ? 2 : 1;
		const href = reason === "project selection" ? "/projects/selected" : "/";
		for (const [event, listener] of shellMocks.router.subscribe.mock.calls) {
			if (event === "onBeforeNavigate") listener({
				pathChanged: true, hrefChanged: true, fromLocation: { state: { __TSR_index: 1 } },
				toLocation: { pathname: href, href, state: { __TSR_index: index, scopeReset: reset || history } },
			});
		}
		await act(async () => { release(); });
		if (reset) expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("proj-cloud", "external"));
		else expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it.each(["allowed", "denied", "local collision"])("rechecks a deferred external project after an organization change (%s)", async (access) => {
		const url = "ao://sessions/proj-cloud/chat";
		const getProject = vi.fn(async (orgId: string, id: string) => {
			if (orgId === "org-2" && access === "denied") throw new CloudCpError("forbidden", { status: 403 });
			return { project: { orgId, id } };
		});
		setupCloudChat({ getProject, getSession: () => new Promise(() => {}) }, url);
		const view = await renderShellWithReadyDaemon();
		await act(async () => {
			emitSessionDeepLink("ao-app://projects/proj-new");
			fireEvent.click(screen.getByRole("link", { name: url }));
		});
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		// A paired computer now lists the same id. It cannot answer for Cloud.
		const twin: WorkspaceSummary = { id: "proj-new", name: "Twin", path: "/twin", sessions: [] };
		shellMocks.state.remoteWorkspaces = [{ ...twin, hostId: "box" }];
		if (access === "local collision") setWorkspaces([twin]);
		shellMocks.state.cloudOrg = { org: { id: "org-2" }, isLoading: false };
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		expect(getProject.mock.calls).toEqual([["org-1", "proj-new"], ["org-2", "proj-new"]]);
		if (access === "denied") {
			expect(shellMocks.navigate).not.toHaveBeenCalled();
			expect(await screen.findByRole("dialog", { name: "You don't have access to this project" })).toBeInTheDocument();
		} else {
			expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/projects/$projectId", params: { projectId: "proj-new" }, search: { cloud: true } });
		}
	});

	it.each(["project", "session"])("rechecks a listed Cloud %s removed while Chat held it", async (kind) => {
		const url = "ao://sessions/proj-cloud/chat";
		let refuse!: () => void;
		const read = vi.fn().mockRejectedValue(new CloudCpError("not found", { status: 404 }));
		const getSession = (_orgId: string, id: string) => id === "chat"
			? new Promise((_resolve, reject) => { refuse = () => reject(new CloudCpError("offline", { status: 503 })); })
			: read();
		setupCloudChat({ getSession, getProject: read }, url);
		shellMocks.state.remoteHostsState = { hosts: [], listed: false, settled: false, refresh: async () => undefined };
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink(kind === "project" ? "ao-app://projects/target" : "ao-app://sessions/target/worker");
		fireEvent.click(screen.getByRole("link", { name: url }));
		const owned = { id: "target", kind: "cloud", cloudOrgId: "org-1", sessions: [{ id: "worker" }] } as unknown as WorkspaceSummary;
		setWorkspaces([...workspaces, owned]);
		shellMocks.state.remoteHostsState = { ...shellMocks.state.remoteHostsState, settled: true };
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		expect(read).not.toHaveBeenCalled();
		setWorkspaces(workspaces);
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		await act(async () => { refuse(); });
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(read).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("dialog", { name: `You don't have access to this ${kind}` })).toBeInTheDocument();
	});

	it.each(["recovers", "still down", "denied"])("retries a transient failure while rechecking a held session once (%s)", async (outcome) => {
		const url = "ao://sessions/proj-cloud/chat";
		let refuse!: () => void;
		const worker = { session: { id: "worker", projectId: "target", orgId: "org-1" } };
		const read = vi.fn().mockResolvedValueOnce(worker).mockRejectedValueOnce(new CloudCpError("unavailable", { status: 503 }));
		if (outcome === "recovers") read.mockResolvedValue(worker);
		else read.mockRejectedValue(new CloudCpError("unavailable", { status: outcome === "denied" ? 403 : 503 }));
		const getSession = (_orgId: string, id: string) => id === "chat"
			? new Promise((_resolve, reject) => { refuse = () => reject(new CloudCpError("offline", { status: 503 })); })
			: read();
		setupCloudChat({ getSession }, url);
		await renderShellWithReadyDaemon();
		await act(async () => {
			emitSessionDeepLink("ao-app://sessions/target/worker");
			fireEvent.click(screen.getByRole("link", { name: url }));
		});
		expect(read).toHaveBeenCalledTimes(1);
		await act(async () => { refuse(); });
		expect(read).toHaveBeenCalledTimes(3);
		if (outcome === "recovers") expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("target", "worker"));
		else expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it.each(["project", "session"])("rechecks a direct Cloud %s removed while Chat held it", async (kind) => {
		const url = "ao://sessions/proj-cloud/chat";
		let refuse!: () => void;
		const read = vi.fn()
			.mockResolvedValueOnce({ project: { id: "target", orgId: "org-1" }, session: { id: "worker", projectId: "target", orgId: "org-1" } })
			.mockRejectedValueOnce(new CloudCpError("not found", { status: 404 }));
		const getSession = (_orgId: string, id: string) => id === "chat"
			? new Promise((_resolve, reject) => { refuse = () => reject(new CloudCpError("offline", { status: 503 })); })
			: read();
		setupCloudChat({ getSession, getProject: read }, url);
		await renderShellWithReadyDaemon();
		await act(async () => {
			emitSessionDeepLink(kind === "project" ? "ao-app://projects/target" : "ao-app://sessions/target/worker");
			fireEvent.click(screen.getByRole("link", { name: url }));
		});
		expect(read).toHaveBeenCalledTimes(1);
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		await act(async () => { refuse(); });
		expect(read).toHaveBeenCalledTimes(2);
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog", { name: `You don't have access to this ${kind}` })).toBeInTheDocument();
	});

	it("rechecks a share when Chat starts and fails during the external read", async () => {
		const url = "ao://sessions/proj-cloud/chat";
		const getSession = vi.fn(async (_orgId: string, id: string) => {
			throw new CloudCpError("failed", { status: id === "chat" ? 503 : 404 });
		});
		const click = await renderCloudChat(getSession, url);
		let release!: () => void;
		const read = shellMocks.queryClient.refetchQueries.mockImplementationOnce(() => new Promise<undefined>((done) => { release = () => done(undefined); }));
		const shared = [{ id: "shared", kind: "cloud", sessions: [{ id: "worker" }] }];
		shellMocks.queryClient.getQueriesData.mockReturnValueOnce([[["cloud-shared-workspaces", "", "test-user"], shared]]);
		await act(async () => { emitSessionDeepLink("ao-app://sessions/shared/worker"); });
		expect(read).toHaveBeenCalledTimes(1);
		await act(async () => { click(url); });
		await act(async () => { release(); });
		expect(read).toHaveBeenCalledTimes(2);
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog", { name: "You don't have access to this session" })).toBeInTheDocument();
	});

	it.each(["active", "revoked"])("rechecks a held external share on release (%s)", async (access) => {
		const url = "ao://sessions/proj-cloud/chat";
		let refuse!: () => void;
		const getSession = vi.fn(() => new Promise((_resolve, reject) => {
			refuse = () => reject(new CloudCpError("offline", { status: 503 }));
		}));
		setupCloudChat({ getSession }, url);
		shellMocks.state.remoteHostsState = { hosts: [], listed: false, settled: false, refresh: async () => undefined };
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/shared/worker");
		fireEvent.click(screen.getByRole("link", { name: url }));
		const shared = { id: "shared", kind: "cloud", cloudOrgId: "owner", shared: {}, sessions: [{ id: "worker" }] } as unknown as WorkspaceSummary;
		setWorkspaces([...workspaces, shared]);
		shellMocks.state.remoteHostsState = { ...shellMocks.state.remoteHostsState, settled: true };
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		const read = shellMocks.queryClient.refetchQueries.mockClear();
		if (access === "active") shellMocks.queryClient.getQueriesData.mockReturnValue([[["cloud-shared-workspaces", "", "test-user"], [shared]]]);
		await act(async () => { refuse(); });
		expect(shellMocks.navigate).toHaveBeenCalledTimes(access === "active" ? 1 : 0);
		expect(read).toHaveBeenCalledWith({ queryKey: ["cloud-shared-workspaces", "", "test-user"], exact: true }, { throwOnError: true });
	});

	it.each(["connected", "offline", "local removed", "project moved", "project replaced", "disconnect before refusal"])("keeps a deferred link on its chosen machine (%s)", async (status) => {
		const ids = ["box-a", "box-b"];
		const url = "ao://sessions/proj-cloud/chat";
		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.remoteHostsState = { hosts: ids.map((hostId) => ({ hostId, status: "connected" })), listed: true, settled: true, refresh: async () => undefined };
		let refuse!: () => void;
		const getSession = vi.fn(() => new Promise((_resolve, reject) => {
			refuse = () => reject(new CloudCpError("forbidden", { status: 403 }));
		}));
		setupCloudChat({ getSession }, url);
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink(status.startsWith("project ") ? "ao-app://projects/duplicate" : "ao-app://sessions/duplicate/worker");
		fireEvent.click(screen.getByRole("link", { name: url }));

		const hosts = (latest: string) => ids.map((hostId) => ({
			id: "duplicate", hostId, path: "/original", sessions: [{ id: "worker", lastInteractionAt: hostId === latest ? "2026-12-02T00:00:00Z" : "2026-12-01T00:00:00Z" }],
		})) as WorkspaceSummary[];
		shellMocks.state.remoteLoadedProjectHostIds = ids;
		shellMocks.state.remoteLoadedSessionHostIds = ids;
		shellMocks.state.remoteWorkspaces = hosts("box-b");
		if (status === "local removed") setWorkspaces([{ id: "duplicate", sessions: [{ id: "worker" }] }] as WorkspaceSummary[]);
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		shellMocks.state.remoteWorkspaces = hosts("box-a");
		if (status === "project replaced") shellMocks.state.remoteWorkspaces = hosts("box-a").map((entry) => ({ ...entry, path: "/replacement" }));
		if (status === "project moved") shellMocks.state.remoteWorkspaces = hosts("box-b").slice(1);
		if (status === "local removed") setWorkspaces(workspaces);
		if (status === "offline" || status === "disconnect before refusal") {
			shellMocks.state.remoteHostsState = { ...shellMocks.state.remoteHostsState, hosts: [
				{ hostId: "box-a", status: "connected" }, { hostId: "box-b", status: "offline" },
			] };
		}
		if (status !== "disconnect before refusal") shellMocks.state.cloudOrg = { org: { id: "org-2" }, isLoading: false };
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		if (status === "disconnect before refusal") await act(async () => { refuse(); });
		if (status !== "connected") {
			expect(shellMocks.navigate).not.toHaveBeenCalled();
			expect(useUiStore.getState().globalToast).not.toBeNull();
			return;
		}
		expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "box-b", projectId: "duplicate", sessionId: "worker" },
		});
	});

	it("drops a pending Chat lookup when the user selects a different New Chat project", async () => {
		const url = "ao://sessions/proj-cloud/slow";
		const getSession = vi.fn(async () => ({ session: { id: "slow", projectId: "proj-cloud", orgId: "org-1" } }));
		shellMocks.router.subscribe.mockClear();
		const click = await renderCloudChat(getSession, url);
		await act(async () => {
			click(url);
			const pathname = "/new";
			for (const [event, listener] of shellMocks.router.subscribe.mock.calls) {
				if (event === "onBeforeNavigate") listener({ pathChanged: false, hrefChanged: true, toLocation: { pathname, href: "/new?project=proj-2" } });
			}
		});
		expect(getSession).toHaveBeenCalled();
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it.each(["external", "local Chat"])("keeps a queued %s link through Cloud discovery", async (source) => {
		const getSession = vi.fn(async (_orgId: string, sessionId: string) => ({ session: { id: sessionId, projectId: "proj-cloud", orgId: "org-1", isTerminated: false } }));
		shellMocks.state.cloudClient = { getSession };
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: undefined, isLoading: true };
		const valid = "ao://sessions/proj-cloud/sess-cloud";
		const malformed = "ao://sessions/proj-cloud/sess-cloud/kill";
		shellMocks.state.chatLinks = [valid, malformed];
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
		if (source === "external") emitSessionDeepLink("ao-app://sessions/proj-cloud/sess-cloud");
		else fireEvent.click(screen.getByRole("link", { name: valid }));
		expect(getSession).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toBeNull();
		fireEvent.click(screen.getByRole("link", { name: malformed }));
		expect(useUiStore.getState().globalToast?.title).toContain("malformed");

		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
		});
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledWith(cloudLinkTarget("proj-cloud", "sess-cloud")));
		expect(getSession).toHaveBeenCalledWith("org-1", "sess-cloud");

		emitSessionDeepLink("ao-app://sessions/proj-other/sess-cloud");
		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toContain("Session not found"));
		expect(shellMocks.navigate).toHaveBeenCalledTimes(2);
	});

	it("drops a Cloud lookup a newer link replaced, and tells an outage from a missing session", async () => {
		let answer: (value: unknown) => void = () => undefined;
		const getSession = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
		shellMocks.state.cloudClient = { getSession };
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-cloud/sess-cloud");
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		await act(async () => answer({ session: { id: "sess-cloud", projectId: "proj-cloud", orgId: "org-1", isTerminated: false } }));
		expect(shellMocks.navigate).toHaveBeenCalledTimes(1);
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});

		shellMocks.state.cloudClient.getSession = vi.fn(async () => { throw new CloudCpError("unavailable", { status: 503 }); });
		emitSessionDeepLink("ao-app://sessions/proj-cloud/sess-down");
		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toContain("unreachable"));
		useUiStore.setState({ globalToast: null });
		shellMocks.state.cloudClient.getSession = vi.fn(async () => { throw new CloudCpError("not found", { status: 404 }); });
		emitSessionDeepLink("ao-app://sessions/proj-cloud/sess-gone");
		// Not shared with this person, or gone: the control plane can't say which, and the link grants nothing.
		const dialog = await screen.findByRole("dialog", { name: "You don't have access to this session" });
		expect(dialog).toHaveTextContent("Ask the person who sent the link to add you");
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("reads the shared list again before telling someone just added that they lack access", async () => {
		const getProject = vi.fn(async () => { throw new CloudCpError("not found", { status: 404 }); });
		const getSession = vi.fn(async () => { throw new CloudCpError("not found", { status: 404 }); });
		shellMocks.state.cloudClient = { getProject, getSession };
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		const shared = [{ id: "proj-other-org", kind: "cloud", sessions: [{ id: "sess-other-org" }] }];
		let refetched = false;
		shellMocks.queryClient.refetchQueries.mockImplementation(async () => { refetched = true; });
		shellMocks.queryClient.getQueriesData.mockImplementation((filters?: { queryKey?: readonly unknown[] }) =>
			refetched && filters?.queryKey?.[0] === "cloud-shared-workspaces" ? [[["cloud-shared-workspaces", "", "test-user"], shared]] : []);
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://projects/proj-other-org");
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-other-org" }, search: { cloud: true } }));
		expect(shellMocks.queryClient.refetchQueries).toHaveBeenCalledWith({ queryKey: ["cloud-shared-workspaces", "", "test-user"], exact: true }, { throwOnError: true });
		expect(shellMocks.queryClient.getQueriesData).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["cloud-shared-workspaces", "", "test-user"], exact: true }));
		emitSessionDeepLink("ao-app://sessions/proj-other-org/sess-other-org");
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenLastCalledWith(cloudLinkTarget("proj-other-org", "sess-other-org")));
		expect(screen.queryByRole("dialog")).toBeNull();
		// A failed refresh cannot confirm a previously shared session.
		shellMocks.queryClient.refetchQueries.mockRejectedValueOnce(new Error("offline"));
		emitSessionDeepLink("ao-app://sessions/proj-other-org/sess-other-org");
		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toMatch(/try again/i));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(shellMocks.navigate).toHaveBeenCalledTimes(2);
		emitSessionDeepLink("ao-app://sessions/proj-other-org/sess-other-org");
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledTimes(3));
		emitSessionDeepLink("ao-app://projects/proj-private");
		await screen.findByRole("dialog", { name: "You don't have access to this project" });
	});

	it("opens a project named by a plain project link, own or shared", async () => {
		shellMocks.state.workspaces = [
			...workspaces,
			{ id: "proj-shared", kind: "cloud", sessions: [] },
		] as unknown as WorkspaceSummary[];
		shellMocks.state.workspaceQuery = { data: shellMocks.state.workspaces, dataUpdatedAt: 0, isError: false, isSuccess: true };
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://projects/proj-1");
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" }, search: { cloud: false } });
		emitSessionDeepLink("ao-app://projects/proj-shared");
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-shared" }, search: { cloud: true } });
	});

	it("opens a Cloud project the lists do not have yet, and tells anyone it isn't shared with that they lack access", async () => {
		const getProject = vi.fn(async (_orgId: string, projectId: string) => {
			if (projectId === "proj-new") return { project: { id: projectId } };
			throw new CloudCpError("not found", { status: 404 });
		});
		shellMocks.state.cloudClient = { getProject };
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://projects/proj-new");
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-new" }, search: { cloud: true } }));
		// Kept in the projects list, so its board has it before the list is read again.
		expect(shellMocks.seedProject).toHaveBeenCalledWith(expect.anything(), "", "test-user", "org-1", { id: "proj-new" });
		emitSessionDeepLink("ao-app://projects/proj-private");
		const dialog = await screen.findByRole("dialog", { name: "You don't have access to this project" });
		expect(getProject).toHaveBeenCalledWith("org-1", "proj-private");
		expect(dialog).toHaveTextContent("It hasn't been shared with you");
		expect(shellMocks.navigate).toHaveBeenCalledTimes(1);
		await userEvent.click(within(dialog).getByRole("button", { name: "OK" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		// A newer link that opens takes the place of an earlier refusal.
		emitSessionDeepLink("ao-app://projects/proj-private");
		await screen.findByRole("dialog", { name: "You don't have access to this project" });
		emitSessionDeepLink("ao-app://projects/proj-1");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(shellMocks.navigate).toHaveBeenLastCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" }, search: { cloud: false } });
	});

	it("drops a lookup that answers after the Cloud account signed out", async () => {
		const answers: Array<(error: unknown) => void> = [];
		const pending = () => new Promise((_resolve, reject) => { answers.push(reject); });
		shellMocks.state.cloudClient = { getProject: vi.fn(pending), getSession: vi.fn(pending) };
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://projects/proj-private");
		await waitFor(() => expect(answers).toHaveLength(1));

		// Signed out: the Cloud client is no longer ready.
		shellMocks.state.cloudReady = false;
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
		});
		await act(async () => answers[0]!(new CloudCpError("not found", { status: 404 })));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("asks someone signed out of Cloud to sign in before a plain link can open", async () => {
		shellMocks.state.cloudEnabled = true;
		shellMocks.state.cloudSessionStatus = "unauthenticated";
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://projects/proj-private");
		const dialog = await screen.findByRole("dialog", { name: "Sign in to open this project" });
		await userEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
		expect(shellMocks.cloudSignIn).toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		emitSessionDeepLink("ao-app://sessions/proj-cloud/sess-gone");
		expect(await screen.findByRole("dialog", { name: "Sign in to open this session" })).toBeInTheDocument();
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("opens a granted session of another organization in that organization", async () => {
		const url = "ao-app://sessions/proj-far/worker";
		setupCloudChat({ getSession: vi.fn(async () => { throw new CloudCpError("not found", { status: 404 }); }) });
		shellMocks.state.cloudBaseUrl = "https://cp.example.test";
		await renderShellWithReadyDaemon();
		emitSessionDeepLink(url);
		const enter = await screen.findByRole("button", { name: "granted elsewhere" });
		shellMocks.retainSession.mockImplementationOnce(() => {
			shellMocks.queryClient.getQueriesData.mockReturnValue([[["cloud-shared-workspaces"], [{ id: "proj-far", kind: "cloud", cloudOrgId: "org-2", sessions: [{ id: "worker" }] }]]]);
		});
		await userEvent.click(enter);
		expect(shellMocks.retainSession).toHaveBeenCalledExactlyOnceWith("https://cp.example.test", "test-user", { orgId: "org-2", projectId: "proj-far", sessionId: "worker" });
		await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledExactlyOnceWith(cloudLinkTarget("proj-far", "worker")));
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it.each(["completed", "failed", "dialog closed", "another sign-in"])("opens a link only after the sign-in it started (%s)", async (outcome) => {
		shellMocks.state.cloudEnabled = true;
		shellMocks.state.cloudSessionStatus = "unauthenticated";
		shellMocks.state.cloudBaseUrl = "https://cp.example.test";
		shellMocks.state.localAuth = outcome === "dialog closed";
		const getSession = vi.fn(async () => ({ session: { id: "worker", projectId: "proj-cloud", orgId: "org-1" } }));
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-cloud/worker");
		await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Sign in" }));
		if (outcome === "dialog closed") {
			await waitFor(() => expect(useLocalSignInDialogStore.getState().open).toBe(true));
			act(() => useLocalSignInDialogStore.getState().setOpen(false));
		} else {
			await waitFor(() => expect(shellMocks.cloudSignIn).toHaveBeenCalled());
			const report = shellMocks.state.signInStateListener!;
			report({ phase: "waiting", startedAt: 1 });
			if (outcome === "failed") report({ phase: "failed" });
			if (outcome === "another sign-in") report({ phase: "waiting", startedAt: 2 });
		}
		setupCloudChat({ getSession });
		shellMocks.state.cloudSessionStatus = "authenticated";
		await act(async () => { view.rerender(<Suspense fallback={null}><ShellRoute /></Suspense>); });
		if (outcome === "completed") await waitFor(() => expect(shellMocks.navigate).toHaveBeenCalledWith(cloudLinkTarget("proj-cloud", "worker")));
		else expect(getSession).not.toHaveBeenCalled();
	});

	it("says a missing session in a project on this computer is gone, even signed out of Cloud", async () => {
		shellMocks.state.cloudEnabled = true;
		shellMocks.state.cloudSessionStatus = "unauthenticated";
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-gone");
		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toContain("Session not found"));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(shellMocks.navigate).not.toHaveBeenCalled();
	});

	it("drops a Cloud lookup when a newer link waits for a paired machine", async () => {
		let answer: (value: unknown) => void = () => undefined;
		shellMocks.state.cloudClient = { getSession: vi.fn(() => new Promise((resolve) => { answer = resolve; })) };
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-cloud/sess-cloud");

		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connecting" }], listed: true, settled: true, refresh: async () => undefined };
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
		});
		emitSessionDeepLink("ao-app://sessions/proj-remote/sess-remote");
		await act(async () => answer({ session: { id: "sess-cloud", projectId: "proj-cloud", orgId: "org-1", isTerminated: false } }));
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("holds a remote-targeted link until the host's workspace data settles", async () => {
		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connecting" }], listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteWorkspaces = [];
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-remote/sess-remote");
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toBeNull();

		// The host connects and its project and session queries land.
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connected" }], listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteLoadedProjectHostIds = ["box-a"];
		shellMocks.state.remoteLoadedSessionHostIds = ["box-a"];
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-remote", hostId: "box-a", sessions: [{ id: "sess-remote", status: "working" }] },
		] as unknown as WorkspaceSummary[];
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
		});

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "box-a", projectId: "proj-remote", sessionId: "sess-remote" },
		});
	});

	it("handles links while signed out, when remote hosts can never be listed", async () => {
		// The remote-hosts preference defaults to on, but useRemoteHosts only
		// lists for an authenticated account. Signed out, the remote wait must
		// not hold local links forever (CodeRabbit round 4).
		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.cloudSessionStatus = "unauthenticated";
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
	});

	it("holds a remote link until the host's session query lands, not just its project query", async () => {
		// A host's project and session queries settle independently; with only
		// the project loaded its workspaces still have sessions: [], and an
		// immediate lookup would drop the link with a false not-found
		// (CodeRabbit round 4).
		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connected" }], listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteLoadedProjectHostIds = ["box-a"];
		shellMocks.state.remoteLoadedSessionHostIds = [];
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-remote", hostId: "box-a", sessions: [] },
		] as unknown as WorkspaceSummary[];
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-remote/sess-remote");
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toBeNull();

		// The session query lands and the held link resolves.
		shellMocks.state.remoteLoadedSessionHostIds = ["box-a"];
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-remote", hostId: "box-a", sessions: [{ id: "sess-remote", status: "working" }] },
		] as unknown as WorkspaceSummary[];
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
		});

		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "box-a", projectId: "proj-remote", sessionId: "sess-remote" },
		});
	});

	it("finds a standalone session on a later host sharing the standalone project id", async () => {
		// Every connected host contributes its own __standalone__ workspace to
		// one merged list, so the first id match is not necessarily the one
		// holding the session (CodeRabbit round 4).
		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connected" }, { hostId: "box-b", status: "connected" }], listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteLoadedProjectHostIds = ["box-a", "box-b"];
		shellMocks.state.remoteLoadedSessionHostIds = ["box-a", "box-b"];
		shellMocks.state.remoteWorkspaces = [
			{ id: STANDALONE_WORKSPACE_ID, hostId: "box-a", sessions: [{ id: "sess-a", status: "working" }] },
			{ id: STANDALONE_WORKSPACE_ID, hostId: "box-b", sessions: [{ id: "sess-b", status: "working" }] },
		] as unknown as WorkspaceSummary[];
		await renderShellWithReadyDaemon();
		emitSessionDeepLink(`ao-app://sessions/${STANDALONE_WORKSPACE_ID}/sess-b`);
		// A standalone session takes the host-scoped scratchpad route.
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/session/$sessionId",
			params: { hostId: "box-b", sessionId: "sess-b" },
		});
	});

	it("opens a terminated session", async () => {
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-2");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-2" },
		});
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("holds a link to a shared project's session until the shared projects load", async () => {
		const getSession = vi.fn(async () => { throw new CloudCpError("not found", { status: 404 }); });
		shellMocks.state.cloudClient = { getSession };
		shellMocks.state.cloudReady = true;
		shellMocks.state.cloudOrg = { org: { id: "org-1" }, isLoading: false };
		shellMocks.state.sharedCloudLoading = true;
		const view = await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-shared/sess-shared");
		expect(getSession).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toBeNull();

		const loaded = [...workspaces, { id: "proj-shared", kind: "cloud", sessions: [{ id: "sess-shared", status: "terminated", isTerminated: true }] }] as unknown as WorkspaceSummary[];
		shellMocks.state.workspaces = loaded;
		shellMocks.state.workspaceQuery = { data: loaded, dataUpdatedAt: 0, isError: false, isSuccess: true };
		shellMocks.state.sharedCloudLoading = false;
		await act(async () => {
			view.rerender(
				<Suspense fallback={null}>
					<ShellRoute />
				</Suspense>,
			);
		});
		expect(shellMocks.navigate).toHaveBeenCalledWith(cloudLinkTarget("proj-shared", "sess-shared"));
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("shows the quiet not-found toast for a stale link", async () => {
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-gone");
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast?.title).toContain("Session not found");
	});

	it("reports a failed remote host as unavailable, not a missing session", async () => {
		// A host whose session query failed settles the gate with empty session
		// lists (CodeRabbit round 4). A miss on such a project is "could not
		// load", not "does not exist" — the session may still exist there.
		useUiStore.setState({ remoteHosts: true });
		shellMocks.state.remoteHostsState = { hosts: [{ hostId: "box-a", status: "connected" }], listed: true, settled: true, refresh: async () => undefined };
		shellMocks.state.remoteFailedHostIds = ["box-a"];
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-remote", hostId: "box-a", sessions: [] },
		] as unknown as WorkspaceSummary[];
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-remote/sess-remote");
		expect(shellMocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast?.title).toContain("host");
		expect(useUiStore.getState().globalToast?.title).not.toContain("Session not found");
	});

	it("falls back to a remote workspace when the session is not local", async () => {
		shellMocks.state.remoteWorkspaces = [
			{ id: "proj-remote", hostId: "box-a", sessions: [{ id: "sess-remote", status: "working" }] },
		] as unknown as WorkspaceSummary[];
		await renderShellWithReadyDaemon();
		emitSessionDeepLink("ao-app://sessions/proj-remote/sess-remote");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "box-a", projectId: "proj-remote", sessionId: "sess-remote" },
		});
	});

	it("opens an artifact link in the destination session", async () => {
		await renderShellWithReadyDaemon();
		const openSpy = vi.spyOn(useUiStore.getState(), "requestWorkspaceFileOpen").mockImplementation(() => {});
		emitSessionDeepLink("ao-app://sessions/proj-1/sess-1/artifacts/report.md");
		expect(openSpy).toHaveBeenCalledWith("sess-1", "report.md", undefined, "artifact");
		expect(shellMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
		});
		openSpy.mockRestore();
	});
});
