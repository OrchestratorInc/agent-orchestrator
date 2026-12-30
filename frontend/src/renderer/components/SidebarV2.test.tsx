import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Disable motion animations so AnimatePresence unmounts children immediately
// (no exit-animation timer keeps them alive after conditional removal).
vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));
vi.mock("motion/react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("motion/react")>();
	return {
		...actual,
		AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
	};
});
import { act, cleanup, render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { sessionUiKey } from "../lib/hosts";
import { takeSessionSearchReveal } from "../lib/session-search-reveal";
import type { components } from "../../api/schema";
import { SidebarV2 as Sidebar } from "./SidebarV2";
import { orchestratorSidebarLayout, sidebarOrchestrators } from "./projectbots/ProjectBotsSidebar";
import { SettingsProvider } from "./SettingsDialog";
import {
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { agentReadinessQueryKey } from "../hooks/useAgentReadinessQuery";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { useSessionReadStore } from "../stores/session-read-store";
import type { BotMessagePreview } from "../lib/bot-message-preview";
import type { BotOpenQuestion } from "../hooks/useBotOpenQuestion";
import { useUiStore } from "../stores/ui-store";
import { buildSidebarSessionOrder, pinnedFolderId } from "../lib/sidebar-order";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { useSessionImportStore } from "../stores/session-import-store";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { resetPRTabs } from "../lib/pr-tabs";
import { publishSavedRows } from "../lib/sidebar-snapshot";
import { resetSessionPreviewWarmth } from "../hooks/useSessionPreviewHover";
import { FOLDER_HOME_DROP_ID } from "./SidebarProjectFolders";

type DragOverTestEvent = {
	active: {
		id: string;
		rect: { current: { initial: null; translated: null } };
	};
	activatorEvent: null;
	delta: { x: number; y: number };
	over: { id: string; rect: { height: number; top: number } } | null;
};

const {
	checkUpdateMock,
	cloudGateState,
	cloudSessionState,
	dragEnds,
	dragOvers,
	dragStarts,
	downloadUpdateMock,
	deleteMock,
	getMock,
	navigateMock,
	mockLocation,
	mockParams,
	routeStore,
	postMock,
	renameSessionMock,
	spawnMock,
	resumeOrchestratorMock,
	updateStatusMock,
	trustedApi,
} = vi.hoisted(
	() => ({
		cloudGateState: { cloudEnabled: true, localEnabled: true, client: "" },
		cloudSessionState: {
			configured: false,
			session: null as null | { user: { email: string; displayName?: string; avatarUrl?: string } },
			status: "unauthenticated" as "authenticated" | "loading" | "unauthenticated",
			signIn: vi.fn(),
			signOut: vi.fn().mockResolvedValue(undefined),
		},
		dragEnds: new Map<string, (event: { active: { id: string }; over: { id: string } | null }) => void>(),
		dragOvers: new Map<string, (event: DragOverTestEvent) => void>(),
		dragStarts: new Map<string, (event: { active: { id: string } }) => void>(),
		deleteMock: vi.fn(),
		getMock: vi.fn(),
		postMock: vi.fn(),
		navigateMock: vi.fn(),
		mockLocation: { pathname: "/" },
		mockParams: { hostId: undefined as string | undefined, projectId: undefined as string | undefined, sessionId: undefined as string | undefined },
		// The router hooks subscribe to the route, as the real ones do, so a
		// memoized Sidebar still sees a route change without new props.
		routeStore: { version: 0, listeners: new Set<() => void>() },
		renameSessionMock: vi.fn().mockResolvedValue(undefined),
		spawnMock: vi.fn(),
		resumeOrchestratorMock: vi.fn(),
		updateStatusMock: vi.fn(),
		downloadUpdateMock: vi.fn(),
		checkUpdateMock: vi.fn(),
		trustedApi: { current: false },
	}),
);

vi.mock("@dnd-kit/core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@dnd-kit/core")>();
	return {
		...actual,
		DndContext: ({ children, id, onDragEnd, onDragOver, onDragStart }: {
			children: React.ReactNode;
			id?: string;
			onDragEnd?: (event: { active: { id: string }; over: { id: string } | null }) => void;
			onDragOver?: (event: DragOverTestEvent) => void;
			onDragStart?: (event: { active: { id: string } }) => void;
		}) => {
			if (id && onDragEnd) dragEnds.set(id, onDragEnd);
			if (id && onDragOver) dragOvers.set(id, onDragOver);
			if (id && onDragStart) dragStarts.set(id, onDragStart);
			return <div data-dnd-context={id}>{children}</div>;
		},
		DragOverlay: ({ children }: { children: React.ReactNode }) => children,
	};
});

vi.mock("../lib/rename-session", () => ({ renameSession: renameSessionMock }));

vi.mock("../lib/spawn-orchestrator", async (importOriginal) => ({
	// The orchestrator rows read this module's error helpers while rendering.
	...(await importOriginal<typeof import("../lib/spawn-orchestrator")>()),
	spawnOrchestrator: spawnMock,
	resumeOrchestrator: resumeOrchestratorMock,
}));
// Counts session-row renders by id; every SessionRow calls this hook once.
const sessionRowRenders = vi.hoisted(() => new Map<string, number>());
vi.mock("../hooks/useSessionRename", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useSessionRename")>();
	return {
		...actual,
		useSessionRename: (...args: Parameters<typeof actual.useSessionRename>) => {
			const id = args[0]?.id;
			if (id) sessionRowRenders.set(id, (sessionRowRenders.get(id) ?? 0) + 1);
			return actual.useSessionRename(...args);
		},
	};
});
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => cloudSessionState }));
const { needsYouInCloud } = vi.hoisted(() => ({ needsYouInCloud: vi.fn() }));
vi.mock("../hooks/useCloudCp", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useCloudCp")>();
	return { ...actual, useCloudCp: (...args: Parameters<typeof actual.useCloudCp>) => {
		const cloud = actual.useCloudCp(...args);
		return { ...cloud, client: Object.assign(Object.create(cloud.client), { listNeedsYou: needsYouInCloud }) };
	} };
});
vi.mock("../hooks/useCloudGate", () => ({ useCloudGate: () => cloudGateState }));
// Moving a Cloud session here needs its creator and a Cloud that can push its branch.
const cloudMove = vi.hoisted(() => ({ features: ["session.branch"] as string[] }));
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => "user-me" }));
vi.mock("../hooks/useCloudOffering", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useCloudOffering")>();
	return { ...actual, useCloudOffering: (...args: Parameters<typeof actual.useCloudOffering>) => ({ ...actual.useCloudOffering(...args), features: cloudMove.features }) };
});
// Local (dev-only) cloud sign-in is off in these tests; mock it like its cloud
// siblings so the sign-in row never fires a real settings fetch.
vi.mock("../hooks/useCloudLocalAuth", () => ({
	useCloudLocalAuth: () => ({
		available: false,
		cpUrl: "",
		register: async () => {
			throw new Error("useCloudLocalAuth is mocked");
		},
		login: async () => {
			throw new Error("useCloudLocalAuth is mocked");
		},
	}),
}));

vi.mock("../lib/platform", () => ({
	isLinuxPlatform: () => false,
	isMacPlatform: () => true,
	isWindowsPlatform: () => false,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return {
		...actual,
		useNavigate: () => navigateMock,
		useRouter: () => ({
			state: {
				get location() {
					return { pathname: mockLocation.pathname, search: {} };
				},
			},
		}),
		useParams: () => {
			useSyncExternalStore(subscribeRoute, routeVersion);
			return { ...mockParams };
		},
		useRouterState: ({ select }: { select: (state: { location: { pathname: string; search: object } }) => unknown }) => {
			useSyncExternalStore(subscribeRoute, routeVersion);
			return select({ location: { pathname: mockLocation.pathname, search: {} } });
		},
	};
});

function subscribeRoute(listener: () => void) {
	routeStore.listeners.add(listener);
	return () => routeStore.listeners.delete(listener);
}

function routeVersion() {
	return routeStore.version;
}

/** Tells the mocked router hooks that `mockParams` / `mockLocation` changed. */

vi.mock("../lib/bridge", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/bridge")>();
	return {
		aoBridge: {
			...actual.aoBridge,
			updates: {
				...actual.aoBridge.updates,
				getStatus: updateStatusMock,
				download: downloadUpdateMock,
				check: checkUpdateMock,
			},
		},
	};
});

const { botLastMessages } = vi.hoisted(() => ({
	botLastMessages: {} as Record<string, BotMessagePreview | null | undefined>,
}));
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { trackerIntakeEnabled: true, orchestratorMode: "v2" }, isLoading: false, error: undefined }),
}));
vi.mock("../hooks/useBotLastMessage", () => ({
	useBotLastMessage: (homeSessionId?: string) => ({ data: homeSessionId ? botLastMessages[homeSessionId] : undefined }),
}));
const { botOpenQuestions, requestChatItemFocusMock } = vi.hoisted(() => ({
	botOpenQuestions: {} as Record<string, BotOpenQuestion | undefined>,
	requestChatItemFocusMock: vi.fn(),
}));
vi.mock("../hooks/useBotOpenQuestion", () => ({
	useBotOpenQuestion: (sessionId: string | undefined, _hostId: string | undefined, enabled: boolean) => ({ data: sessionId && enabled ? botOpenQuestions[sessionId] : undefined }),
}));
vi.mock("../lib/chat-item-focus", () => ({ requestChatItemFocus: requestChatItemFocusMock }));

vi.mock("../lib/api-client", () => ({
	apiClient: { DELETE: deleteMock, GET: getMock, POST: postMock },
	hasTrustedApiBaseUrl: () => trustedApi.current,
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code
			: undefined,
	apiErrorMessage: (error: unknown) => {
		if (error instanceof Error) return error.message;
		if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
			return error.message;
		}
		return "Request failed";
	},
}));

const workspace: WorkspaceSummary = {
	id: "proj-1",
	name: "Project One",
	path: "/repo/project-one",
	orchestratorAgent: "claude-code",
	sessions: [],
};

const session: WorkspaceSession = {
	id: "proj-1-1",
	workspaceId: "proj-1",
	workspaceName: "Project One",
	title: "fix login",
	provider: "claude-code",
	kind: "worker",
	branch: "session/proj-1-1",
	status: "working",
	updatedAt: "2026-06-30T00:00:00Z",
	prs: [],
};

// The row archive is confirmed, not instant: open the shared modal and accept.



type CreateProjectInput = {
	path: string;
	workerAgent: string;
	orchestratorAgent: string;
	trackerIntake?: unknown;
	asWorkspace?: boolean;
};
type CreateProjectHandler = (input: CreateProjectInput) => Promise<void>;
type CloneProjectHandler = (input: {
	remoteUrl: string;
	destinationParent: string;
	workerAgent: string;
	orchestratorAgent: string;
	trackerIntake?: unknown;
	signal?: AbortSignal;
}) => Promise<void>;
type InitializeProjectHandler = (path: string) => Promise<void>;
type RemoveProjectHandler = (projectId: string, cloud: boolean) => void;
type ImportValidationResult = components["schemas"]["ImportValidationResult"];
type RepoGitStatus = components["schemas"]["RepoGitStatus"];

function repoStatus(repoPath: string, overrides: Partial<RepoGitStatus> = {}): RepoGitStatus {
	return {
		repoPath,
		isRepo: false,
		hasCommit: false,
		hasOrigin: false,
		isEmptyFolder: false,
		needsGitInit: false,
		requiredActions: [],
		blockingErrors: [],
		...overrides,
	};
}

function importValidation(path: string, overrides: Partial<ImportValidationResult> = {}): ImportValidationResult {
	const importKind = overrides.importKind ?? "workspace";
	return {
		importKind,
		isValid: true,
		blockingErrors: [],
		root: repoStatus(path, importKind === "project" ? { isRepo: true, hasCommit: true, hasOrigin: true } : {}),
		childRepos: [],
		nextStep: "continue",
		...overrides,
	};
}

function renderSidebar({
	onCloneProject = vi.fn().mockResolvedValue(undefined) as CloneProjectHandler,
	onCreateProject = vi.fn().mockResolvedValue(undefined) as CreateProjectHandler,
	onInitializeProject = vi.fn().mockResolvedValue(undefined) as InitializeProjectHandler,
	onRemoveProject = vi.fn().mockResolvedValue(undefined) as RemoveProjectHandler,
	seedAgents = true,
	workspaces = [workspace],
	remoteHosts = [],
	remoteWorkspaces = [],
	onCreateRemoteProject = vi.fn().mockResolvedValue(undefined),
	onInitializeRemoteProject = vi.fn().mockResolvedValue(undefined),
	onRemoveRemoteProject = vi.fn().mockResolvedValue(undefined),
	initialOpen = true,
	topbarOffset = "toolbar",
	expandedProjectIds,
	seed,
	withSettingsProvider = false,
}: {
	onCloneProject?: CloneProjectHandler;
	onCreateProject?: CreateProjectHandler;
	onInitializeProject?: InitializeProjectHandler;
	onRemoveProject?: RemoveProjectHandler;
	seedAgents?: boolean;
	workspaces?: WorkspaceSummary[];
	remoteHosts?: RemoteHost[];
	remoteWorkspaces?: WorkspaceSummary[];
	onCreateRemoteProject?: (hostId: string, input: CreateProjectInput) => Promise<void>;
	onInitializeRemoteProject?: (hostId: string, path: string) => Promise<void>;
	onRemoveRemoteProject?: (hostId: string, projectId: string) => Promise<void>;
	initialOpen?: boolean;
	topbarOffset?: "toolbar" | "titlebar" | "trafficLights" | "session";
	expandedProjectIds?: string[];
	seed?: (client: QueryClient) => void;
	withSettingsProvider?: boolean;
} = {}) {
	// Most legacy sidebar tests exercise session rows and assume their fixture
	// project was previously open. Tests for the empty-store behavior opt out.
	window.localStorage.setItem(
		"ao.sidebar.expanded-projects",
		JSON.stringify(expandedProjectIds ?? workspaces.map(({ id }) => id)),
	);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	if (seedAgents) {
		queryClient.setQueryData(agentReadinessQueryKey, {
			agents: [agentReadiness("claude-code", "Claude Code"), agentReadiness("codex", "Codex")],
		});
	}
	seed?.(queryClient);
	const sidebar = (
		<SidebarProvider defaultOpen={initialOpen}>
			<Sidebar
				topbarOffset={topbarOffset}
				onCloneProject={onCloneProject}
				onCreateProject={onCreateProject}
				onInitializeProject={onInitializeProject}
				onRemoveProject={onRemoveProject}
				workspaces={workspaces}
				remoteHosts={remoteHosts}
				remoteWorkspaces={remoteWorkspaces}
				onCreateRemoteProject={onCreateRemoteProject}
				onInitializeRemoteProject={onInitializeRemoteProject}
				onRemoveRemoteProject={onRemoveRemoteProject}
			/>
		</SidebarProvider>
	);
	render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				{withSettingsProvider ? <SettingsProvider>{sidebar}</SettingsProvider> : sidebar}
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return onRemoveProject;
}


/** Projects restore their persisted disclosure state. */



// Cloud is on by default here, so the add-project flow first asks Local or
// Cloud; these tests exercise the local sources behind "Local".


beforeEach(() => {
	window.localStorage.clear();
	useUiStore.setState({ openOrchestratorOnProjectClick: true });
	useSessionReadStore.setState({ baseline: Date.now(), readAt: {} });
	useSidebarOrderStore.setState({ projectOrder: [], pendingCreatedProjectIds: [], pinnedProjectIds: [], sessionOrders: {} });
	useSidebarViewStore.setState({ sessionsOpen: true, expandedBots: new Map<string, boolean>(), density: "compact", orchestratorDensity: "detailed", orchestratorProjectIds: [], orchestratorOrder: [], orchestratorSort: "recent", orchestratorActivityAt: {}, pinnedOrchestratorIds: [], pinnedOpen: true, sessionSort: "recent", sessionOrders: {}, folderOrders: {}, collapsedFolders: new Set() });
	for (const key of Object.keys(botLastMessages)) delete botLastMessages[key];
	useSessionImportStore.setState({ importedCounts: {} });
	dragEnds.clear();
	dragOvers.clear();
	dragStarts.clear();
	document.documentElement.style.removeProperty("--ao-sidebar-w");
	trustedApi.current = false;
	cloudGateState.cloudEnabled = true;
	cloudGateState.localEnabled = true;
	cloudGateState.client = "";
	cloudSessionState.configured = false;
	cloudSessionState.session = null;
	cloudSessionState.status = "unauthenticated";
	cloudSessionState.signIn.mockReset();
	cloudSessionState.signOut.mockReset().mockResolvedValue(undefined);
	useUiStore.setState({
		developerMode: false,
		isCommandPaletteOpen: false,
		newTaskRequest: null,
		newOrchestratorOpen: false,
		settingsModal: null,
		provisioningProjectIds: new Set(),
		restartingProjectIds: new Set(),
		updateInstallPromptOpen: false,
	});
	resetPRTabs();
	getMock.mockReset();
	getMock.mockResolvedValue({
		data: {
			agents: [agentReadiness("claude-code", "Claude Code"), agentReadiness("codex", "Codex")],
		},
		error: undefined,
	});
	postMock.mockReset();
	postMock.mockImplementation(async (path: string, options?: { body?: { importKind?: string; path?: string; remoteUrl?: string } }) => {
		if (path === "/api/v1/projects/clone/check") {
			return { data: { remoteUrl: options?.body?.remoteUrl ?? "", path: "/repo/web-app", exists: false, canUseExisting: false } };
		}
		if (path === "/api/v1/projects/clone/prepare") {
			return {
				data: { path: "/repo/web-app", remoteUrl: "git@github.com:acme/web-app.git", preparationId: "prep-web-app" },
				error: undefined,
			};
		}
		if (path === "/api/v1/imports/validate") {
			const selectedPath = options?.body?.path ?? "/repo/workspace";
			const importKind = options?.body?.importKind ?? "workspace";
			return {
				data: importValidation(selectedPath, { importKind }),
				error: undefined,
			};
		}
		if (path === "/api/v1/imports/prepare-git") {
			const selectedPath = options?.body?.path ?? "/repo/workspace";
			return {
				data: {
					events: [],
					validation: importValidation(selectedPath),
				},
				error: undefined,
			};
		}
		return { data: undefined, error: undefined };
	});
	window.ao!.app.scanImportFolder = vi.fn().mockImplementation(async ({ path }: { path: string }) => ({
		path,
		repos: [],
	}));
	window.ao!.app.getGitHubLogin = vi.fn().mockResolvedValue("test-user");
	window.ao!.app.getRepositoryBranch = vi.fn().mockResolvedValue(undefined);
	navigateMock.mockReset();
	renameSessionMock.mockReset().mockResolvedValue(undefined);
	spawnMock.mockReset();
	resumeOrchestratorMock.mockReset().mockResolvedValue(undefined);
	updateStatusMock.mockReset().mockResolvedValue({ state: "idle" });
	downloadUpdateMock.mockReset().mockResolvedValue(undefined);
	checkUpdateMock.mockReset().mockResolvedValue(undefined);
	mockParams.projectId = undefined;
	mockParams.sessionId = undefined;
	mockParams.hostId = undefined;
	mockLocation.pathname = "/";
});

afterEach(() => {
	vi.restoreAllMocks();
});


describe("Sessions and orchestrators", () => {
	const adhoc: WorkspaceSummary = {
		id: STANDALONE_WORKSPACE_ID,
		name: "Sessions",
		kind: STANDALONE_PROJECT_KIND,
		path: "",
		sessions: [
			{ ...session, id: "adhoc-1", title: "baby", branch: undefined, workspaceId: STANDALONE_WORKSPACE_ID, workspaceName: "Sessions", lastInteractionAt: "2026-06-02T00:00:00Z" },
		],
	};
	const project: WorkspaceSummary = { ...workspace, sessions: [{ ...session, lastInteractionAt: "2026-06-01T00:00:00Z" }] };
	const botProject = (name: string): WorkspaceSummary => ({
		...workspace,
		name,
		identity: { name, color: "blue", setUp: true, nameSet: true },
	});

	const flatTitles = () =>
		Array.from(
			screen.getByTestId("session-list-flat").querySelectorAll("[data-session-row] button[aria-label^='Open ']"),
			(node) => node.getAttribute("aria-label"),
		);

	it("lists project and standalone sessions by recency", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });

		expect(flatTitles()).toEqual(["Open baby", "Open fix login"]);
		expect(document.querySelector("[data-project-label]")).toBeNull();

		await user.click(screen.getByRole("button", { name: "Open fix login" }));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "proj-1-1" },
		});
	});

	it("lists delegated and manual sessions only under their orchestrator", async () => {
		const user = userEvent.setup();
		const parent: WorkspaceSession = { ...session, id: "owner", kind: "orchestrator", title: "Plan" };
		const worker = { ...session, id: "delegated", title: "Build release", parentSessionId: parent.id, latestMessage: "Release notes drafted." };
		useSidebarViewStore.setState({ orchestratorProjectIds: null });
		const workspaces = [{ ...botProject("Nova"), sessions: [parent, worker, ...project.sessions] }, adhoc];
		renderSidebar({ workspaces });

		const sessionIds = (includeCollapsed: boolean) => buildSidebarSessionOrder({
			workspaces,
			includeCollapsed,
			sessionOrders: useSidebarOrderStore.getState().sessionOrders,
		}).map((entry) => entry.sessionId);
		expect(sessionIds(false)).not.toContain(worker.id);
		expect(sessionIds(true)).toContain(worker.id);

		expect(flatTitles()).toEqual(["Open baby"]);
		const standalone = screen.getByRole("button", { name: "Standalone sessions" });
		await user.click(standalone);
		expect(standalone).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByRole("button", { name: "Open baby" })).toBeNull();
		expect(sessionIds(false)).toEqual([]);
		expect(sessionIds(true)).toContain("adhoc-1");
		const toggle = screen.getByRole("button", { name: /Workers · Nova/ });
		await user.click(toggle);
		expect(sessionIds(false)).toContain(worker.id);
		expect(sessionIds(false)).not.toContain("adhoc-1");
		await user.click(standalone);
		const section = document.querySelector<HTMLElement>("[data-orchestrators-section]")!;
		expect(screen.getByText("Standalone sessions")).toBeInTheDocument();
		expect(within(section).getAllByRole("button", { name: "Archive worker" })).toHaveLength(2);
		const workerRow = within(section).getByRole("button", { name: "Open fix login" });
		const delegatedDetail = within(section).getByRole("button", { name: "Open Build release" }).querySelector("[data-session-detail]");
		expect(delegatedDetail).toHaveTextContent("Release notes drafted.");
		expect(delegatedDetail).not.toHaveTextContent("Nova");
		act(() => useSidebarViewStore.getState().setOrchestratorDensity("compact"));
		expect(workerRow.querySelector("[data-session-detail]")).toBeNull();
		await user.click(within(section).getByRole("button", { name: "Open Build release" }));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: worker.id },
		});
		await user.click(toggle);
		expect(within(section).queryByRole("button", { name: "Open Build release" })).toBeNull();
		await user.click(within(section).getByRole("button", { name: "Orchestrator actions for Nova" }));
		await user.click(await screen.findByRole("menuitem", { name: "Open board" }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" }, search: { cloud: false } });

		act(() => useSidebarViewStore.setState({ orchestratorProjectIds: [] }));
		expect(flatTitles()).toEqual(["Open baby"]);
		expect(within(section).getByRole("button", { name: /Workers · Nova/ })).toBeInTheDocument();
	});

	it("files sessions in a project's folders, pinned ones once under Pinned, one waiting on the user between Pinned and the folders, without losing any from the keyboard order or on delete", async () => {
		const user = userEvent.setup();
		const at = (id: string, day: number, extra: Partial<WorkspaceSession> = {}): WorkspaceSession => ({ ...session, id, title: id, lastInteractionAt: `2026-06-0${day}T00:00:00Z`, ...extra });
		const workspaces = [{ ...botProject("Nova"), sessions: [at("owner", 1, { kind: "orchestrator" }), at("fix", 5, { status: "needs_input" }), at("form", 4), at("pin", 3, { isPinned: true })] }, adhoc];
		useSidebarViewStore.setState({
			orchestratorProjectIds: null,
			expandedBots: new Map([["proj-1", true]]),
			collapsedFolders: new Set(),
		});
		postMock.mockResolvedValue({});
		deleteMock.mockResolvedValue({});
		renderSidebar({ workspaces, seed: (client) => client.setQueryData(["session-folders", "local"], { "proj-1": [{ id: "bugs", name: "Bugs", sessionKeys: ["archived-long-ago", "fix", "pin"] }] }) });
		const order = (includeCollapsed = false) => buildSidebarSessionOrder({ workspaces, includeCollapsed, sessionOrders: useSidebarOrderStore.getState().sessionOrders }).map((entry) => entry.sessionId);
		expect(order()).toEqual(["pin", "fix", "form", "adhoc-1"]);

		await user.click(screen.getByRole("button", { name: "Bugs" }));
		expect(screen.getByRole("button", { name: "Open fix" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Bugs, 0" })).toHaveAttribute("aria-expanded", "false");
		expect(order()).toEqual(["pin", "fix", "form", "adhoc-1"]);

		act(() => dragEnds.get("sidebar-folders:proj-1")?.({ active: { id: "form" }, over: { id: "bugs" } }));
		await waitFor(() => expect(order()).toEqual(["pin", "fix", "adhoc-1"]));
		const folder = { params: { path: { id: "proj-1" } } };
		expect(postMock).toHaveBeenCalledWith("/api/v1/projects/{id}/session-folders/assign", { ...folder, body: { folderId: "bugs", sessionIds: ["form"] } });
		act(() => dragEnds.get("sidebar-folders:proj-1")?.({ active: { id: "form" }, over: null }));
		expect(order(true)).toEqual(["pin", "fix", "form", "adhoc-1"]);

		const pinnedFolder = () => document.querySelector<HTMLElement>('[data-sidebar-folder="pinned"]')!;
		expect(within(pinnedFolder()).getByRole("button", { name: "Open pin" })).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: "Open pin" })).toHaveLength(1);
		expect(screen.queryByRole("button", { name: "Actions for Pinned" })).toBeNull();
		await user.click(within(pinnedFolder()).getByRole("button", { name: "Pinned" }));
		expect(order()).toEqual(["fix", "adhoc-1"]);
		await user.click(within(pinnedFolder()).getByRole("button", { name: /^Pinned, 1/ }));
		expect(order()).toEqual(["pin", "fix", "adhoc-1"]);

		act(() => dragEnds.get("sidebar-folders:proj-1")?.({ active: { id: "form" }, over: { id: pinnedFolderId("proj-1") } }));
		await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/pin", { params: { path: { sessionId: "form" } } }));
		act(() => dragEnds.get("sidebar-folders:proj-1")?.({ active: { id: "pin" }, over: { id: "bugs" } }));
		await waitFor(() => expect(deleteMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/pin", { params: { path: { sessionId: "pin" } } }));

		await user.click(screen.getByRole("button", { name: "Actions for Bugs" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete folder" }));
		await waitFor(() => expect(order()).toEqual(["pin", "fix", "form", "adhoc-1"]));
		expect(deleteMock).toHaveBeenCalledWith("/api/v1/projects/{id}/session-folders/{folderId}", { params: { path: { id: "proj-1", folderId: "bugs" } } });
		expect(postMock).toHaveBeenCalledTimes(2);
	});

	it("files standalone sessions in this computer's standalone folders", async () => {
		const user = userEvent.setup();
		const solo = (id: string): WorkspaceSession => ({ ...adhoc.sessions[0], id, title: id });
		const workspaces = [{ ...adhoc, sessions: [solo("solo-a"), solo("solo-b")] }];
		postMock.mockResolvedValue({});
		renderSidebar({ workspaces, seed: (client) => client.setQueryData(["session-folders", "local"], { [STANDALONE_WORKSPACE_ID]: [{ id: "notes", name: "Notes", sessionKeys: ["solo-a"] }] }) });
		const order = (includeCollapsed = false) => buildSidebarSessionOrder({ workspaces, includeCollapsed, sessionOrders: useSidebarOrderStore.getState().sessionOrders }).map((entry) => entry.sessionId);
		expect(order()).toEqual(["solo-a", "solo-b"]);

		await user.click(screen.getByRole("button", { name: "Notes" }));
		expect(screen.queryByRole("button", { name: "Open solo-a" })).toBeNull();
		expect(order()).toEqual(["solo-b"]);
		expect(order(true)).toEqual(["solo-a", "solo-b"]);

		act(() => dragEnds.get(`sidebar-folders:${STANDALONE_WORKSPACE_ID}`)?.({ active: { id: "solo-b" }, over: { id: "notes" } }));
		await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/projects/{id}/session-folders/assign", { params: { path: { id: STANDALONE_WORKSPACE_ID } }, body: { folderId: "notes", sessionIds: ["solo-b"] } }));

		act(() => dragEnds.get(`sidebar-folders:${STANDALONE_WORKSPACE_ID}`)?.({ active: { id: "solo-a" }, over: { id: FOLDER_HOME_DROP_ID } }));
		await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/projects/{id}/session-folders/assign", { params: { path: { id: STANDALONE_WORKSPACE_ID } }, body: { sessionIds: ["solo-a"] } }));
	});

	it("keeps dragged folder and session places through filing, a refused save and unpinning", async () => {
		const solo = (id: string, day: number, extra: Partial<WorkspaceSession> = {}): WorkspaceSession => ({ ...adhoc.sessions[0], id, title: id, lastInteractionAt: `2026-06-0${day}T00:00:00Z`, ...extra });
		const workspaces = [{ ...adhoc, sessions: [solo("held", 8, { isPinned: true }), solo("a", 7), solo("b", 6), solo("c", 5), solo("d", 4), solo("e", 3)] }];
		const folder = (id: string, sessionKeys: string[]) => ({ id, name: id, sessionKeys });
		let client!: QueryClient;
		renderSidebar({ workspaces, seed: (seeded) => {
			client = seeded;
			seeded.setQueryData(["session-folders", "local"], { [STANDALONE_WORKSPACE_ID]: [folder("one", ["a", "b"]), folder("two", ["c"])] });
		} });
		const order = () => buildSidebarSessionOrder({ workspaces, sessionOrders: useSidebarOrderStore.getState().sessionOrders }).map((entry) => entry.sessionId).join(" ");
		const drop = (id: string, over: string) => act(() => dragEnds.get(`sidebar-folders:${STANDALONE_WORKSPACE_ID}`)?.({ active: { id }, over: { id: over } }));
		expect(order()).toBe("held a b c d e");

		drop("two", "one");
		expect(order()).toBe("held c a b d e");
		expect(useSidebarViewStore.getState().sessionSort).toBe("recent");
		drop("one", pinnedFolderId(STANDALONE_WORKSPACE_ID));
		expect(order()).toBe("held c a b d e");

		drop("b", "a");
		expect(order()).toBe("held c b a d e");
		expect(useSidebarViewStore.getState().sessionSort).toBe("manual");
		expect(postMock).not.toHaveBeenCalled();

		postMock.mockResolvedValue({});
		drop("e", "a");
		await waitFor(() => expect(order()).toBe("held c b e a d"));
		expect(postMock).toHaveBeenCalledWith("/api/v1/projects/{id}/session-folders/assign", { params: { path: { id: STANDALONE_WORKSPACE_ID } }, body: { folderId: "one", sessionIds: ["e"] } });

		postMock.mockResolvedValue({ error: { message: "no" } });
		const placed = useSidebarViewStore.getState().sessionOrders;
		drop("e", "end:two");
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(useSidebarViewStore.getState().sessionOrders).toEqual(placed));

		// A new folder has no saved place, and one deleted elsewhere leaves the rest in order.
		act(() => { client.setQueryData(["session-folders", "local"], { [STANDALONE_WORKSPACE_ID]: [folder("one", ["a", "b", "e"]), folder("new", ["d"])] }); });
		await waitFor(() => expect(order()).toBe("held b e a d c"));

		deleteMock.mockReturnValue(new Promise(() => {}));
		drop("held", "a");
		await waitFor(() => expect(deleteMock).toHaveBeenCalled());
		await waitFor(() => expect(client.getQueryData(["session-folders", "local"])).toEqual({ [STANDALONE_WORKSPACE_ID]: [folder("one", ["a", "b", "e", "held"]), folder("new", ["d"])] }));
		expect(postMock).toHaveBeenCalledTimes(2);
		expect(Object.values(useSidebarViewStore.getState().sessionOrders)[0].rest.filter((key) => "b e held a".split(" ").includes(key))).toEqual(["b", "e", "held", "a"]);
	});

	it("keeps a new empty thread below pins and above streaming workers in the flat list", () => {
		const pin = { ...session, id: "pin", title: "pin", isPinned: true };
		const busy = { ...session, id: "busy", title: "busy", createdAt: "2026-06-01T00:00:00Z", updatedAt: "2026-06-05T00:00:00Z" };
		const empty = { ...session, id: "new", title: "new", createdAt: "2026-06-03T00:00:00Z", updatedAt: "2026-06-03T00:00:00Z" };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [busy, pin, empty] }, adhoc] });
		expect(flatTitles()).toEqual(["Open pin", "Open new", "Open baby", "Open busy"]);
	});

	it("opens a project's board from the collapsed rail's Projects menu", async () => {
		const user = userEvent.setup();
		// With "Open orchestrator on project click" off, a project opens its board.
		useUiStore.setState({ openOrchestratorOnProjectClick: false });
		renderSidebar({ workspaces: [project, adhoc], initialOpen: false });

		await user.click(screen.getByRole("button", { name: "Orchestrators" }));
		// The project's icon is part of the row, so match the name by its text.
		await user.click(await screen.findByRole("menuitem", { name: /Project One/ }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" } });
		expect(spawnMock).not.toHaveBeenCalled();
	});

	it("follows the project-click preference in the Projects menu", async () => {
		const user = userEvent.setup();
		useUiStore.setState({ openOrchestratorOnProjectClick: true });
		spawnMock.mockResolvedValue("orch-1");
		renderSidebar({ workspaces: [project, adhoc], initialOpen: false });

		await user.click(screen.getByRole("button", { name: "Orchestrators" }));
		await user.click(await screen.findByRole("menuitem", { name: /Project One/ }));

		// No orchestrator yet, so choosing the project starts one instead of opening the board.
		await waitFor(() => expect(spawnMock).toHaveBeenCalledWith("proj-1", "sidebar", false, undefined));
		expect(navigateMock).not.toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" } });
	});

	it("starts nothing from the Projects menu while the saved list is shown", async () => {
		const user = userEvent.setup();
		useUiStore.setState({ openOrchestratorOnProjectClick: true });
		const none = { workspaces: [], remoteWorkspaces: [] };
		publishSavedRows("account", undefined, none, () => "ready", true);
		try {
			renderSidebar({ workspaces: [project, adhoc], initialOpen: false });
			await user.click(screen.getByRole("button", { name: "Orchestrators" }));
			await user.click(await screen.findByRole("menuitem", { name: /Project One/ }));
			await waitFor(() => expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" }, search: { cloud: false } }));
			expect(spawnMock).not.toHaveBeenCalled();
		} finally {
			publishSavedRows(undefined, undefined, none, () => "ready");
		}
	});

	it("opens bots and offers New orchestrator in the collapsed rail", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [botProject("Nova"), adhoc], initialOpen: false });
		// The rail's + opens New orchestrator too, so it must not offer a project.
		expect(screen.queryByRole("button", { name: "New project" })).toBeNull();

		await user.click(screen.getByRole("button", { name: "Orchestrators" }));
		expect(await screen.findByRole("menuitem", { name: "New orchestrator" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "New project" })).toBeNull();
		await user.click(screen.getByRole("menuitem", { name: /Nova/ }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-1" }, search: {} });
		expect(spawnMock).not.toHaveBeenCalled();
	});

	it("changes density from the ⋯ menu without closing it", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });

		await user.click(screen.getByRole("button", { name: "Standalone session options" }));
		expect(await screen.findByRole("menu")).toHaveAttribute("data-side", "right");
		expect(screen.queryByText("Group by")).toBeNull();
		// Projects are made from the Orchestrators section, not this list.
		expect(screen.queryByRole("menuitem", { name: "New project" })).toBeNull();
		expect(screen.getByRole("menuitemradio", { name: "Compact" }).closest("[data-sessions-density]")).not.toBeNull();
		await user.click(screen.getByRole("menuitemradio", { name: "Detailed" }));
		expect(useSidebarViewStore.getState().density).toBe("detailed");
		expect(screen.getByRole("menu")).toBeInTheDocument();

		expect(await screen.findByTestId("session-list-flat")).toBeInTheDocument();
	});

	it("puts a detailed row's PRs where its branch or project would be", () => {
		useSidebarViewStore.setState({ density: "detailed" });
		const facts = (number: number, overrides: Partial<WorkspaceSession["prs"][number]> = {}) => ({
			url: `https://github.com/acme/app/pull/${number}`,
			number,
			state: "open" as const,
			ci: "passing",
			review: "review_required",
			mergeability: "blocked",
			reviewComments: false,
			updatedAt: "2026-06-30T00:00:00Z",
			...overrides,
		});
		const withPRs = { ...session, prs: [facts(6, { state: "merged" }), facts(7, { ci: "failing" })] };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [withPRs] }] });

		const detail = screen.getByRole("button", { name: "Open fix login" }).querySelector("[data-session-detail]");
		expect(detail?.querySelector("[data-session-detail-text]")).toHaveTextContent("#7 CI failing · 2 PRs");
		expect(detail?.querySelector('[data-session-agent="claude-code"]')).not.toBeNull();
	});

	it("adds the project and agent on a second line in the Detailed density", () => {
		useSidebarViewStore.setState({ density: "detailed" });
		renderSidebar({ workspaces: [project, adhoc] });

		const row = screen.getByRole("button", { name: "Open fix login" });
		expect(row.querySelector("[data-session-detail]")).toHaveTextContent("Project One");
		expect(row.querySelector("[data-session-detail] [data-session-agent]")).toHaveAttribute("data-session-agent", "claude-code");
	});

	it("keeps a pinned detailed row's pin after its activity", () => {
		useSidebarViewStore.setState({ density: "detailed" });
		const pinned = { ...session, isPinned: true, status: "needs_input" as const };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [pinned] }] });

		// The activity says what it needs, and the pin still shows the row is pinned.
		const row = screen.getByRole("button", { name: "Open fix login" });
		expect(row.querySelector("[data-session-activity] [data-session-pin-inline]")).not.toBeNull();
	});

	it("gives a detailed row's activity words their mark's tone", () => {
		useSidebarViewStore.setState({ density: "detailed" });
		const activeProject: WorkspaceSummary = {
			...workspace,
			sessions: [
				{
					...session,
					id: "proj-1-work",
					title: "build feature",
					activity: { state: "active", lastActivityAt: "2026-06-30T00:00:00Z" },
				},
				{
					...session,
					id: "proj-1-ci",
					title: "repair checks",
					scmStatus: "ci_failed",
					kanbanColumn: "validating",
					displayStatus: "Fixing CI failures",
					activity: { state: "active", lastActivityAt: "2026-06-30T00:00:00Z" },
				},
				{ ...session, id: "proj-1-merged", title: "landed work", kanbanColumn: "ready", displayStatus: "Merged" },
				{ ...session, id: "proj-1-ready", title: "ready work", kanbanColumn: "ready", displayStatus: "Mergeable" },
			],
		};
		renderSidebar({ workspaces: [activeProject] });

		const activityOf = (title: string) => screen.getByRole("button", { name: `Open ${title}` }).querySelector("[data-session-activity]");
		expect(activityOf("landed work")).toHaveClass("text-status-merged");
		expect(activityOf("ready work")).toHaveClass("text-status-ready");

		const workingActivity = screen.getByRole("button", { name: "Open build feature" }).querySelector("[data-session-activity]");
		expect(workingActivity).toHaveAttribute("data-session-activity", "working");
		expect(workingActivity).toHaveClass("text-status-working");
		expect(workingActivity).toHaveTextContent("Working");

		const fixingActivity = screen.getByRole("button", { name: "Open repair checks" }).querySelector("[data-session-activity]");
		expect(fixingActivity).toHaveAttribute("data-session-activity", "fixing_ci");
		expect(fixingActivity).toHaveClass("text-status-validating");
		expect(fixingActivity).toHaveTextContent("Fixing CI");
		expect(fixingActivity?.querySelector("[data-session-spinner]")).toHaveClass("session-spinner", "text-status-validating");
	});

	it("shows the first Standalone send before the workspace arrives and clears it on failure", () => {
		renderSidebar({ workspaces: [project] });

		act(() => useUiStore.getState().setNewChatSending(true, "Fix the build"));
		expect(screen.getByText("Fix the build").closest('[role="status"]')).not.toBeNull();

		act(() => useUiStore.getState().setNewChatSending(false));
		expect(screen.queryByText("Fix the build")).toBeNull();
	});

	it("shows a chat's latest reply on its second line when nothing else would fill it", () => {
		const replied: WorkspaceSummary = {
			...adhoc,
			sessions: adhoc.sessions.map((s) => ({ ...s, latestMessage: "The build is green now." })),
		};
		useSidebarViewStore.setState({ density: "detailed" });
		renderSidebar({ workspaces: [project, replied] });
		const detail = screen.getByRole("button", { name: "Open baby" }).querySelector("[data-session-detail]");
		expect(detail).toHaveTextContent("The build is green now.");
		expect(detail).not.toHaveTextContent("Standalone");
	});

	it("shows Standalone on an ungrouped session without a project or reply", () => {
		useSidebarViewStore.setState({ density: "detailed" });
		renderSidebar({ workspaces: [project, adhoc] });

		const detail = screen.getByRole("button", { name: "Open baby" }).querySelector("[data-session-detail]");
		expect(detail).toHaveTextContent("Standalone");
		// A session on this computer says nothing about where it runs.
		expect(detail?.querySelector("[data-session-where]")).toBeNull();
	});

	it("opens a new chat in the last project from the Sessions +", async () => {
		const user = userEvent.setup();
		window.localStorage.setItem("ao.newTask.lastProject", "proj-1");
		renderSidebar({ workspaces: [project, adhoc] });

		await user.click(screen.getByRole("button", { name: "New chat" }));
		// No menu to choose from: the chat page's picker changes the project.
		expect(screen.queryByRole("menu")).toBeNull();
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-1", host: undefined, report: undefined },
			replace: false,
		});
	});

	it("opens a projectless new chat from the Sessions + when no project was last used", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });

		await user.click(screen.getByRole("button", { name: "New chat" }));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/new",
			search: { project: undefined, host: undefined, report: undefined },
			replace: false,
		});
	});

	it("lists every orchestrator in Orchestrator V2, opens the new bot dialog directly, and warns before deletion from the context menu", async () => {
		const user = userEvent.setup();
		const identity = { name: "Nova", color: "blue", setUp: true, nameSet: true };
		const nova: WorkspaceSummary = { ...workspace, identity, sessions: [{ ...session, isTerminated: true, status: "terminated" }] };
		const other: WorkspaceSummary = { ...workspace, id: "proj-0", name: "Alpha", path: "/tmp/alpha", sessions: [], identity: { ...identity, name: "Alpha" } };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", "plain"] });
		const remove = renderSidebar({ workspaces: [nova, other, { ...project, id: "plain" }, adhoc] });
		const section = document.querySelector<HTMLElement>("[data-orchestrators-section]")!;
		expect(section.querySelector('[data-orchestrator-row="proj-1"]')).toBeInTheDocument();
		expect(section.querySelector('[data-orchestrator-row="proj-0"]')).toBeInTheDocument();
		expect(section.querySelector('[data-orchestrator-row="plain"]')).toBeNull();
		expect(section.querySelector("[data-orchestrator-menu]")).toBeInTheDocument();

		await user.click(within(section).getByRole("button", { name: "Orchestrator options" }));
		expect(await screen.findByRole("menuitemradio", { name: "Name" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem")).toBeNull();
		await user.keyboard("{Escape}");

		await user.click(within(section).getByRole("button", { name: "Add orchestrator" }));
		expect(screen.queryByRole("menu")).toBeNull();
		expect(useUiStore.getState().newOrchestratorOpen).toBe(true);

		await user.pointer({ keys: "[MouseRight]", target: section.querySelector<HTMLElement>('[data-orchestrator-row="proj-1"] [data-orchestrator-open]')! });
		expect(await screen.findByRole("menuitem", { name: "Orchestrator settings" })).toBeInTheDocument();
		for (const name of ["New task", "Open orchestrator", "Open board", "Archived workers (1)", "Copy path", "Delete"]) {
			expect(screen.getByRole("menuitem", { name })).toBeInTheDocument();
		}
		expect(screen.queryByRole("menuitem", { name: "Remove from list" })).toBeNull();
		await user.click(screen.getByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete orchestrator" });
		expect(dialog).toHaveTextContent("stops the orchestrator and its live workers");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(remove).not.toHaveBeenCalled();
		expect(section.querySelector('[data-orchestrator-row="proj-1"]')).toBeInTheDocument();
	});

	it("lists self-hosted machines' orchestrators beside this computer's in Orchestrator V2, even with the same id", async () => {
		const identity = { name: "Nova", color: "blue", setUp: true, nameSet: true };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", sessionUiKey("proj-1", "box-b")] });
		renderSidebar({
			workspaces: [{ ...workspace, identity }, adhoc],
			remoteHosts: [{ hostId: "box-b", label: "Box B", url: "http://box-b", status: "connected" }],
			remoteWorkspaces: [{ ...workspace, name: "Aardvark", hostId: "box-b", sessions: [], identity: { ...identity, name: "Release" } }],
		});
		const section = document.querySelector<HTMLElement>("[data-orchestrators-section]")!;
		expect(section.querySelectorAll('[data-orchestrator-row="proj-1"]')).toHaveLength(2);
		const release = within(section).getByRole("button", { name: /Release · Box B$/ });
		// Its hover card names the machine it runs on.
		await userEvent.hover(release);
		await waitFor(() => expect(document.querySelector('[data-orchestrator-preview-where="host"]')).toHaveTextContent("Box B"));
		// By name, rows go by the orchestrator's name they show, not the project's.
		act(() => useSidebarViewStore.setState({ orchestratorSort: "name" }));
		const names = () => Array.from(section.querySelectorAll("[data-orchestrator-open]"), (row) => row.textContent);
		expect(names()[0]).toContain("Nova");
		expect(names()[1]).toContain("Release");
		// Each machine's orchestrators sit under its name, this computer's first, with no host pill on the row.
		expect(Array.from(section.querySelectorAll("[data-orchestrator-place-label]"), (label) => label.textContent)).toEqual(["This computer", "Box B"]);
		expect(within(release).queryByText("Box B")).toBeNull();
		// A drop on another machine's orchestrator leaves each under its own machine.
		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: sessionUiKey("proj-1", "box-b") }, over: { id: "proj-1" } }));
		expect(names()[0]).toContain("Nova");
		expect(names()[1]).toContain("Release");
	});

	it("lists every machine's pins once, in one Pinned section above the machines, in the order ⌘1–9 opens them", async () => {
		const user = userEvent.setup();
		const identity = (name: string) => ({ name, color: "blue", setUp: true, nameSet: true });
		const local = (id: string, name: string): WorkspaceSummary => ({ ...workspace, id, path: `/tmp/${id}`, sessions: [], identity: identity(name) });
		const remote: WorkspaceSummary = { ...workspace, id: "proj-mac", path: "/tmp/proj-mac", hostId: "box-b", sessions: [], identity: identity("Release") };
		const remoteHosts = [{ hostId: "box-b", label: "Box B", url: "http://box-b", status: "connected" as const }];
		const remoteKey = sessionUiKey("proj-mac", "box-b");
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-a", "proj-b", remoteKey], orchestratorSort: "name", pinnedOrchestratorIds: [remoteKey, "proj-b"] });
		const workspaces = [local("proj-a", "Alpha"), local("proj-b", "Bravo"), adhoc];
		renderSidebar({ workspaces, remoteHosts, remoteWorkspaces: [remote] });
		const section = document.querySelector<HTMLElement>("[data-orchestrators-section]")!;
		const pinnedRows = () => Array.from(section.querySelectorAll("[data-pinned-orchestrators] [data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		const rows = () => Array.from(section.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));

		// The pins lead the sidebar in pin order, the remote one naming its machine, and leave their machines' groups.
		expect(section.querySelector("[data-orchestrator-place]")).toHaveAttribute("data-orchestrator-place", "pinned");
		expect(within(section).getByText("Orchestrators").compareDocumentPosition(section.querySelector('[data-orchestrator-place="pinned"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(pinnedRows()).toEqual(["proj-mac", "proj-b"]);
		expect(rows()).toEqual(["proj-mac", "proj-b", "proj-a"]);
		expect(within(section.querySelector<HTMLElement>('[data-pinned-orchestrators] [data-orchestrator-row="proj-mac"]')!).getByText("Box B")).toBeInTheDocument();
		expect(screen.queryByRole("group", { name: "Box B" })).toBeNull();
		const { pinned, places } = orchestratorSidebarLayout(sidebarOrchestrators(workspaces, [remote], useSidebarViewStore.getState()), useSidebarViewStore.getState().pinnedOrchestratorIds, remoteHosts);
		expect([...pinned, ...places.flatMap((place) => place.projects)].map((project) => project.id)).toEqual(rows());

		// A drag reorders the pins among themselves, whatever machine each runs on.
		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: "proj-b" }, over: { id: remoteKey } }));
		expect(pinnedRows()).toEqual(["proj-b", "proj-mac"]);
		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: "proj-a" }, over: { id: "proj-b" } }));
		expect(useSidebarViewStore.getState().pinnedOrchestratorIds).toEqual(["proj-b", remoteKey]);

		// Its heading folds it, and the fold is kept.
		await user.click(within(section).getByRole("button", { name: "Pinned" }));
		expect(within(section).getByRole("button", { name: "Pinned" })).toHaveAttribute("aria-expanded", "false");
		expect(pinnedRows()).toEqual([]);
		expect(rows()).toEqual(["proj-a"]);
		expect(window.localStorage.getItem("ao.sidebar.pinned-open")).toBe("false");
	});

	it("changes orchestrator density and order independently from the Orchestrators ⋯ menu", async () => {
		const user = userEvent.setup();
		const other: WorkspaceSummary = { ...botProject("Alpha"), id: "proj-0", path: "/tmp/alpha", sessions: [] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", "proj-0"] });
		renderSidebar({ workspaces: [other, botProject("Project One"), adhoc] });
		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		// Neither has an orchestrator yet, so Recent keeps the order they were added in.
		expect(rows()).toEqual(["proj-1", "proj-0"]);
		expect(document.querySelector("[data-orchestrator-detail]")).toHaveTextContent("Not started");

		await user.click(screen.getByRole("button", { name: "Orchestrator options" }));
		expect(await screen.findByRole("menuitemradio", { name: "Name" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Detailed" })).toHaveAttribute("aria-checked", "true");
		await user.click(screen.getByRole("menuitemradio", { name: "Compact" }));
		expect(document.querySelector("[data-orchestrator-detail]")).toBeNull();
		await user.click(screen.getByRole("menuitemradio", { name: "Detailed" }));
		// It opens beside the sidebar, so the rows it changes stay in view.
		expect(document.querySelector("[data-orchestrators-menu]")).toHaveAttribute("data-side", "right");
		await user.click(screen.getByRole("menuitemradio", { name: "Name" }));

		expect(rows()).toEqual(["proj-0", "proj-1"]);
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-orchestrator-detail]')).toHaveTextContent("Not started");
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-orchestrator-open]')).toHaveClass("pl-2.5");
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveClass("[--nav-row-reach:3px]");
		expect(useSidebarViewStore.getState()).toMatchObject({ orchestratorSort: "name" });
	});

	it("reorders orchestrator rows by dragging and switches sort to manual", async () => {
		const user = userEvent.setup();
		const alpha: WorkspaceSummary = { ...botProject("Alpha"), id: "proj-0", path: "/tmp/alpha", sessions: [] };
		const charlie: WorkspaceSummary = { ...botProject("Charlie"), id: "proj-2", path: "/tmp/charlie", sessions: [] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", "proj-0", "proj-2"] });
		renderSidebar({ workspaces: [botProject("Project One"), alpha, charlie, adhoc] });
		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		expect(rows()).toEqual(["proj-1", "proj-0", "proj-2"]);

		const onDragEnd = dragEnds.get("sidebar-orchestrators");
		expect(onDragEnd).toBeDefined();
		act(() => {
			onDragEnd?.({ active: { id: "proj-2" }, over: { id: "proj-1" } });
		});

		expect(rows()).toEqual(["proj-2", "proj-1", "proj-0"]);
		expect(useSidebarViewStore.getState()).toMatchObject({
			orchestratorSort: "manual",
			orchestratorOrder: ["proj-2", "proj-1", "proj-0"],
		});

		// Switching to Name re-sorts, and switching back to Manual restores the dragged order.
		await user.click(screen.getByRole("button", { name: "Orchestrator options" }));
		await user.click(await screen.findByRole("menuitemradio", { name: "Name" }));
		expect(rows()).toEqual(["proj-0", "proj-2", "proj-1"]);
		await user.click(screen.getByRole("menuitemradio", { name: "Manual" }));
		expect(rows()).toEqual(["proj-2", "proj-1", "proj-0"]);
	});

	it("drags an orchestrator with its workers and reorders pins among themselves", () => {
		const orch = (id: string): WorkspaceSession => ({ ...session, id: `${id}-orchestrator`, workspaceId: id, kind: "orchestrator", status: "idle" });
		const bot = (id: string, name: string, workers: WorkspaceSession[] = []): WorkspaceSummary => ({ ...botProject(name), id, path: `/tmp/${id}`, sessions: [orch(id), ...workers] });
		const worker: WorkspaceSession = { ...session, id: "proj-b-1", workspaceId: "proj-b", title: "Build release", parentSessionId: "proj-b-orchestrator" };
		useSidebarViewStore.setState({ orchestratorProjectIds: null, orchestratorSort: "recent", pinnedOrchestratorIds: ["proj-a", "proj-b"], expandedBots: new Map([["proj-b", true]]) });
		renderSidebar({ workspaces: [bot("proj-a", "Alpha"), bot("proj-b", "Bravo", [worker]), bot("proj-c", "Charlie"), adhoc] });
		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		const bravoWorkers = () => document.querySelector('[data-orchestrator-row="proj-b"]')?.closest("[data-orchestrator-group]")?.querySelector("[data-orchestrator-workers]");
		expect(rows()).toEqual(["proj-a", "proj-b", "proj-c"]);

		// The workers stay laid out in their orchestrator's group, which moves as one, instead of leaving blank space.
		act(() => dragStarts.get("sidebar-orchestrators")?.({ active: { id: "proj-a" } }));
		expect(bravoWorkers()).toBeInTheDocument();
		expect(bravoWorkers()).not.toHaveClass("invisible");

		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: "proj-a" }, over: { id: "proj-b" } }));
		expect(rows()).toEqual(["proj-b", "proj-a", "proj-c"]);
		expect(useSidebarViewStore.getState()).toMatchObject({ pinnedOrchestratorIds: ["proj-b", "proj-a"], orchestratorSort: "recent" });

		// A drop across the pin boundary keeps both orders.
		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: "proj-c" }, over: { id: "proj-b" } }));
		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: "proj-a" }, over: { id: "proj-c" } }));
		expect(rows()).toEqual(["proj-b", "proj-a", "proj-c"]);
		expect(useSidebarViewStore.getState()).toMatchObject({ pinnedOrchestratorIds: ["proj-b", "proj-a"], orchestratorSort: "recent" });
	});

	it("pins orchestrators above the activity-ordered rest, newest pin first, from the row's ⋯ and context menus", async () => {
		const user = userEvent.setup();
		const orch = (id: string, at: string): WorkspaceSession => ({ ...session, id: `${id}-orchestrator`, workspaceId: id, kind: "orchestrator", status: "idle", updatedAt: at, lastInteractionAt: at, lastUserMessageAt: at });
		const bot = (id: string, name: string, at: string): WorkspaceSummary => ({ ...botProject(name), id, path: `/tmp/${id}`, sessions: [orch(id, at)] });
		useSidebarViewStore.setState({ orchestratorProjectIds: null, orchestratorSort: "recent" });
		renderSidebar({ workspaces: [bot("proj-a", "Alpha", "2026-06-03T00:00:00Z"), bot("proj-b", "Bravo", "2026-06-02T00:00:00Z"), bot("proj-c", "Charlie", "2026-06-01T00:00:00Z"), adhoc] });
		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		const row = (id: string) => document.querySelector<HTMLElement>(`[data-orchestrator-row="${id}"]`)!;
		expect(rows()).toEqual(["proj-a", "proj-b", "proj-c"]);
		expect(document.querySelector("[data-orchestrator-pin-mark]")).toBeNull();

		await user.click(within(row("proj-c")).getByRole("button", { name: "Orchestrator actions for Charlie" }));
		await user.click(await screen.findByRole("menuitem", { name: "Pin to top" }));
		expect(rows()).toEqual(["proj-c", "proj-a", "proj-b"]);
		// The pin takes the time's place, as on a pinned session row.
		expect(row("proj-c").querySelector("[data-orchestrator-pin-mark]")).not.toBeNull();
		expect(row("proj-c").querySelector("[data-session-message-age]")).toBeNull();
		expect(row("proj-a").querySelector("[data-session-message-age]")).not.toBeNull();

		await user.pointer({ keys: "[MouseRight]", target: row("proj-b").querySelector<HTMLElement>("[data-orchestrator-open]")! });
		await user.click(await screen.findByRole("menuitem", { name: "Pin to top" }));
		expect(rows()).toEqual(["proj-b", "proj-c", "proj-a"]);

		// Newer activity does not lift a row past the pins, and a drag across the pins changes nothing.
		act(() => useSidebarViewStore.getState().touchOrchestrator("proj-a", Date.parse("2026-06-09T00:00:00Z")));
		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: "proj-a" }, over: { id: "proj-b" } }));
		act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: "proj-b" }, over: { id: "proj-a" } }));
		expect(rows()).toEqual(["proj-b", "proj-c", "proj-a"]);
		act(() => useSidebarViewStore.setState({ orchestratorSort: "name" }));
		expect(rows()).toEqual(["proj-b", "proj-c", "proj-a"]);
		act(() => useSidebarViewStore.setState({ orchestratorSort: "recent" }));

		await user.click(within(row("proj-b")).getByRole("button", { name: "Orchestrator actions for Bravo" }));
		await user.click(await screen.findByRole("menuitem", { name: "Unpin" }));
		expect(rows()).toEqual(["proj-c", "proj-a", "proj-b"]);
		expect(row("proj-b").querySelector("[data-orchestrator-pin-mark]")).toBeNull();
		expect(useSidebarViewStore.getState().pinnedOrchestratorIds).toEqual(["proj-c"]);
	});

	it("lists every orchestrator on this computer and connected machines, however long ago, never messaged or never opened", () => {
		const messaged = (id: string, at?: string, hostId?: string): WorkspaceSummary => ({
			...botProject(id),
			id,
			path: `/tmp/${id}`,
			...(hostId ? { hostId } : {}),
			sessions: [{ ...session, id: `${id}-orchestrator`, workspaceId: id, kind: "orchestrator", ...(at ? { lastUserMessageAt: at } : {}) }],
		});
		const unopened = (id: string): WorkspaceSummary => ({ ...botProject(id), id, path: `/tmp/${id}`, identity: { name: id, color: "blue", setUp: false, nameSet: false }, sessions: [] });
		useSidebarViewStore.setState({ orchestratorProjectIds: null, orchestratorSort: "name", orchestratorActivityAt: { "cloud-mate": Date.parse("2026-03-21T00:00:00Z") } });
		renderSidebar({
			workspaces: [messaged("proj-a", "2026-03-20T00:00:00Z"), messaged("proj-old", "2026-01-01T00:00:00Z"), unopened("proj-idle"), { ...unopened("cloud-idle-mine"), kind: "cloud", cloudCreatedByUserId: "user-me" }, { ...unopened("cloud-idle-mate"), kind: "cloud", cloudCreatedByUserId: "teammate" }, { ...unopened("cloud-idle-nobody"), kind: "cloud" }, { ...unopened("terminal-only"), identity: { name: "terminal-only", color: "blue", setUp: false, nameSet: false, chatUnsupported: true } }, { ...messaged("cloud-mate"), kind: "cloud", cloudCreatedByUserId: "teammate" }, { ...messaged("cloud-old"), kind: "cloud" }, { ...messaged("cloud-mine"), kind: "cloud", cloudCreatedByUserId: "user-me" }, adhoc],
			remoteHosts: [{ hostId: "box-b", label: "Box B", url: "http://box-b", status: "connected" }],
			remoteWorkspaces: [messaged("proj-mac", undefined, "box-b"), { ...unopened("mac-idle"), hostId: "box-b" }, { ...unopened("mac-old-host"), hostId: "box-b", identity: undefined }],
		});
		expect(Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"))).toEqual(["proj-a", "proj-idle", "proj-old", "cloud-idle-mine", "cloud-mine", "cloud-old", "mac-idle", "proj-mac"]);
		act(() => useSidebarViewStore.getState().touchOrchestrator("cloud-mate", Date.now(), { ensureListed: true }));
		expect(Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"))).toEqual(["proj-a", "proj-idle", "proj-old", "cloud-idle-mine", "cloud-mate", "cloud-mine", "cloud-old", "mac-idle", "proj-mac"]);
	});

	it("labels where orchestrators run only once they run in more than one place, with Retry for an offline or unreachable machine", () => {
		const mac: WorkspaceSummary = { ...botProject("Release"), id: "proj-mac", path: "/tmp/proj-mac", hostId: "box-b", sessions: [] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", sessionUiKey("proj-mac", "box-b")] });
		renderSidebar({ workspaces: [botProject("Project One"), adhoc] });
		expect(document.querySelector("[data-orchestrator-place-label]")).toBeNull();
		cleanup();
		renderSidebar({
			workspaces: [botProject("Project One"), adhoc],
			remoteHosts: [{ hostId: "box-b", label: "Box B", url: "http://box-b", status: "offline", unreachable: true, cantReach: true }],
			remoteWorkspaces: [mac],
		});
		const box = screen.getByRole("group", { name: "Box B" });
		expect(box.querySelector('[data-orchestrator-row="proj-mac"]')).not.toBeNull();
		expect(within(box).getByText("Can't reach this host")).toBeInTheDocument();
		expect(within(box).getByRole("button", { name: "Retry Box B" })).toBeInTheDocument();
		cleanup();
		renderSidebar({
			workspaces: [botProject("Project One"), adhoc],
			remoteHosts: [{ hostId: "box-b", label: "Box B", url: "http://box-b", status: "offline", unreachable: true, wasConnected: true }],
			remoteWorkspaces: [mac],
		});
		const unreachable = screen.getByRole("group", { name: "Box B" });
		expect(within(unreachable).getByText("Reconnecting…")).toBeInTheDocument();
		expect(within(unreachable).getByRole("button", { name: "Retry Box B" })).toBeInTheDocument();
		cleanup();
		renderSidebar({
			workspaces: [botProject("Project One"), adhoc],
			remoteHosts: [{ hostId: "box-b", label: "Box B", url: "http://box-b", status: "connected", missedCheck: "silent" }],
			remoteWorkspaces: [mac],
		});
		const missed = screen.getByRole("group", { name: "Box B" });
		expect(within(missed).getByText("Reconnecting…")).toBeInTheDocument();
		expect(within(missed).queryByRole("button", { name: "Retry Box B" })).toBeNull();
	});


	it("previews an orchestrator's agent on hover, and no workers when none needs the user, with its menu button top right inside the lit row", async () => {
		const user = userEvent.setup();
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", title: "Plan the release" };
		const worker: WorkspaceSession = { ...session, id: "proj-1-w0", title: "worker one" };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		resetSessionPreviewWarmth();
		renderSidebar({ workspaces: [{ ...botProject("Project One"), sessions: [orchestrator, worker] }, adhoc] });
		const row = document.querySelector<HTMLElement>('[data-orchestrator-row="proj-1"]')!;

		// The menu button shares the row's highlight host and sits on the name's line.
		const menuButton = within(row).getByRole("button", { name: "Orchestrator actions for Project One" });
		expect(menuButton.closest(".group\\/nav-row")).toBe(row);
		expect(menuButton).toHaveClass("right-1.5");
		expect(row.querySelector("[data-orchestrator-meta]")).toHaveClass("flex-col");

		await user.hover(row.querySelector("[data-orchestrator-open]")!);
		const card = await waitFor(() => {
			const found = document.querySelector<HTMLElement>("[data-orchestrator-preview]");
			expect(found).not.toBeNull();
			return found!;
		});
		expect(card.querySelector("[data-orchestrator-preview-name]")).toHaveTextContent("Project One");
		expect(card).not.toHaveTextContent("Plan the release");
		expect(card.querySelector("[data-orchestrator-preview-where]")).toHaveAttribute("data-orchestrator-preview-where", "local");
		expect(card.querySelector("[data-orchestrator-preview-agent]")).toHaveAttribute("data-orchestrator-preview-agent", "claude-code");
		// Nothing waits: the header alone.
		expect(card).not.toHaveTextContent("Workers");
		expect(card).not.toHaveTextContent("worker one");
		expect(within(card).queryByTestId("quick-details-needs-you")).toBeNull();
		expect(row).toHaveAttribute("data-preview-open");
	});

	it("lists what an orchestrator's workers need in its hover card, read only while it is open, and opens the worker beside it", async () => {
		const user = userEvent.setup();
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator" };
		const worker: WorkspaceSession = { ...session, id: "proj-1-w0", title: "Region setup", mode: "chat" };
		const items = [
			{ id: "question:1", kind: "question", title: "Copy the staging customers?", text: "Copy them?", sessionId: worker.id, sessionName: worker.title, activityId: "ask-1" },
			{ id: "merge:1", kind: "merge", title: "Fix the login test", text: "", sessionId: worker.id, sessionName: worker.title, prUrl: "https://github.com/o/r/pull/7" },
		];
		const answered = getMock.getMockImplementation();
		getMock.mockImplementation((path: string, ...rest: unknown[]) => path.endsWith("/needs-you") ? Promise.resolve({ data: { items } }) : answered?.(path, ...rest));
		const reads = () => getMock.mock.calls.filter(([path]) => String(path).endsWith("/needs-you")).length;
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		resetSessionPreviewWarmth();
		renderSidebar({ workspaces: [{ ...botProject("Project One"), sessions: [orchestrator, worker] }, adhoc] });
		const open = document.querySelector<HTMLElement>('[data-orchestrator-row="proj-1"] [data-orchestrator-open]')!;
		const card = () => document.querySelector<HTMLElement>("[data-session-preview-card]");
		expect(reads()).toBe(0);

		await user.hover(open);
		const row = await screen.findByRole("button", { name: /Copy the staging customers/ });
		expect(reads()).toBe(1);
		await user.hover(row);
		await new Promise((resolve) => setTimeout(resolve, 150));
		await user.click(row);
		expect(card()).toBeNull();
		expect(navigateMock).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-1" }, search: { panel: true } });
		expect(useUiStore.getState().inspectorSessions["proj-1-orchestrator"]?.view).toBe("session:proj-1-w0");
		expect(takeSessionSearchReveal(worker.id)).toMatchObject({ messageId: "ask-1", docked: true });

		// By keyboard: focus opens the card, the arrows walk it, and Escape goes back to the row.
		await user.unhover(open);
		screen.getAllByRole("button")[0]!.focus();
		act(() => open.focus());
		await screen.findByRole("button", { name: /Copy the staging customers/ });
		await user.keyboard("{ArrowRight}");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(document.activeElement).toHaveTextContent("Copy the staging customers?");
		await user.keyboard("{ArrowDown}{Tab}");
		expect(document.activeElement).toHaveAccessibleName("Merge: open the pull request Fix the login test");
		await user.keyboard("{Escape}");
		expect(open).toHaveFocus();
		await waitFor(() => expect(card()).toBeNull());
	});

	it("lists what a Cloud orchestrator's workers need, and opens its own repository request in its own chat", async () => {
		const user = userEvent.setup();
		const cloud = { orgId: "org-1" } as WorkspaceSession["cloud"];
		const orchestrator: WorkspaceSession = { ...session, id: "cloud-orchestrator", title: "Project One", kind: "orchestrator", cloud };
		const worker: WorkspaceSession = { ...session, id: "cloud-w0", title: "Region setup", cloud };
		cloudMove.features = ["orchestrator.needs-you"];
		onTestFinished(() => { cloudMove.features = ["session.branch"]; });
		needsYouInCloud.mockResolvedValue({ items: [
			{ id: "permission:p1", kind: "permission", title: "Add acme/widgets to the project", sessionId: orchestrator.id, sessionName: orchestrator.title },
			{ id: "question:q1", kind: "question", title: "Which region?", sessionId: worker.id, sessionName: worker.title, requestId: "q1" },
		] });
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		resetSessionPreviewWarmth();
		renderSidebar({ workspaces: [{ ...botProject("Project One"), kind: "cloud", cloudOrgId: "org-1", sessions: [orchestrator, worker] }, adhoc] });
		const open = document.querySelector<HTMLElement>('[data-orchestrator-row="proj-1"] [data-orchestrator-open]')!;
		expect(needsYouInCloud).not.toHaveBeenCalled();
		await user.hover(open);
		await user.click(await screen.findByRole("button", { name: /Which region/ }));
		expect(needsYouInCloud).toHaveBeenCalledWith("org-1", "proj-1", expect.anything());
		expect(useUiStore.getState().inspectorSessions[orchestrator.id]?.view).toBe("session:cloud-w0");
		expect(takeSessionSearchReveal(worker.id)).toMatchObject({ messageId: "cloud-input-q1", docked: true });

		await user.unhover(open);
		await user.hover(open);
		await user.click(await screen.findByRole("button", { name: /Add acme\/widgets/ }));
		expect(useUiStore.getState().inspectorSessions[orchestrator.id]?.view).toBe("session:cloud-w0");
		expect(JSON.stringify(navigateMock.mock.lastCall)).toContain(orchestrator.id);
	});

	it("shows the question an orchestrator waits on in its row and hover card, and opens the chat at it", async () => {
		const user = userEvent.setup();
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", status: "needs_input" };
		const library = { type: "string", title: "Library", description: "Which chart library?", oneOf: [{ const: "recharts", title: "Recharts (Recommended)" }, { const: "visx", title: "visx" }] };
		const theme = { type: "string", title: "Theme", description: "Follow the dark theme?", oneOf: [{ const: "yes", title: "Yes" }, { const: "no", title: "No" }] };
		botOpenQuestions[orchestrator.id] = {
			harness: "claude-code",
			activity: {
				kind: "activity", id: "ask-1", sequence: 3, revision: 1, requestId: "ao-ask-1", activityKind: "user_input", status: "pending",
				summary: "Which chart library?", createdAt: "2026-12-17T00:00:00Z",
				detail: { inputMode: "form", schema: { type: "object", properties: { question_0: library, question_1: theme } } },
			},
		};
		botLastMessages[orchestrator.id] = { text: "A later reply", at: "2026-12-17T00:05:00Z", fromUser: false, assistantMessageTimes: [] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		resetSessionPreviewWarmth();
		renderSidebar({ workspaces: [{ ...botProject("Project One"), sessions: [orchestrator] }, adhoc] });
		const row = document.querySelector<HTMLElement>('[data-orchestrator-row="proj-1"]')!;
		expect(row.querySelector("[data-orchestrator-detail]")).toHaveTextContent("Which chart library?");

		await user.hover(row.querySelector("[data-orchestrator-open]")!);
		const question = await waitFor(() => {
			const found = document.querySelector<HTMLElement>('[data-orchestrator-preview-question="ask-1"]');
			expect(found).not.toBeNull();
			return found!;
		});
		expect(question).toHaveTextContent("Asked you a question");
		expect(question).toHaveTextContent("1 of 2");
		expect(question.querySelector("[data-orchestrator-preview-question-prompt]")).toHaveTextContent("Which chart library?");
		expect(question).not.toHaveTextContent("Recharts");
		expect(within(question).queryByRole("button")).toBeNull();

		await user.click(row.querySelector("[data-orchestrator-open]")!);
		expect(requestChatItemFocusMock).toHaveBeenCalledWith("proj-1-orchestrator", "ask-1");

		requestChatItemFocusMock.mockClear();
		act(() => useUiStore.setState({ botChatStyles: { "proj-1": "full" } }));
		await user.click(row.querySelector("[data-orchestrator-open]")!);
		expect(requestChatItemFocusMock).not.toHaveBeenCalled();
		useUiStore.setState({ botChatStyles: {} });
		delete botOpenQuestions[orchestrator.id];
		delete botLastMessages[orchestrator.id];
	});

	it("drops an orchestrator row's unread count once its orchestrator is open", () => {
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", status: "idle" };
		const listed = { workspaces: [{ ...botProject("Project One"), sessions: [orchestrator] }, adhoc] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		useSessionReadStore.setState({ baseline: 0, readAt: {} });
		const replyAt = Date.parse(orchestrator.updatedAt) + 1000;
		botLastMessages[orchestrator.id] = {
			text: "Recovered reply",
			at: new Date(replyAt).toISOString(),
			fromUser: false,
			assistantMessageTimes: [replyAt],
		};
		renderSidebar(listed);
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toHaveTextContent("1");
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveClass("text-foreground");
		cleanup();

		mockParams.projectId = "proj-1";
		mockParams.sessionId = orchestrator.id;
		renderSidebar(listed);
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toBeNull();
		expect(useSessionReadStore.getState().readAt[":proj-1-orchestrator"]).toBe(replyAt);
	});

	it("counts only the replies nobody has read on another device", () => {
		const [first, second] = ["2026-06-02T11:00:00Z", "2026-06-02T12:00:00Z"];
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", status: "idle", updatedAt: "2026-06-02T13:00:00Z", replyAt: second };
		const count = (over: Partial<WorkspaceSession>) => {
			renderSidebar({ workspaces: [{ ...botProject("Project One"), sessions: [{ ...orchestrator, ...over }] }, adhoc] });
			const shown = document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')?.textContent;
			cleanup();
			return shown;
		};
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		useSessionReadStore.setState({ baseline: 0, readAt: {} });
		botLastMessages[orchestrator.id] = { text: "Done", at: second, fromUser: false, assistantMessageTimes: [Date.parse(first), Date.parse(second)] };
		expect(count({ unread: true })).toBe("2");
		expect(count({ unread: true, readAt: first })).toBe("1");
		expect(count({ unread: false, readAt: second })).toBeUndefined();
		delete botLastMessages[orchestrator.id];
		expect(count({ unread: false, readAt: second })).toBeUndefined();
	});

	it("keeps an orchestrator row's unread count on its Orchestrator V2 page until the chat itself shows", () => {
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", status: "idle" };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		useSessionReadStore.setState({ baseline: 0, readAt: {} });
		mockLocation.pathname = "/orchestrators/proj-1";
		try {
			renderSidebar({ workspaces: [{ ...workspace, identity: { name: "Nova", color: "blue", setUp: true, nameSet: true }, sessions: [orchestrator] }, adhoc] });
			expect(document.querySelector('[data-orchestrator-row="proj-1"] [aria-current="page"]')).not.toBeNull();
			expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toHaveTextContent("1");
		} finally {
			mockLocation.pathname = "/";
		}
	});

	it("shows the latest message or empty preview, counts missed replies, and moves active orchestrators to the top immediately", () => {
		const olderOrch: WorkspaceSession = { ...session, id: "proj-0-orchestrator", workspaceId: "proj-0", kind: "orchestrator", status: "idle", updatedAt: "2026-06-01T10:00:00Z", lastInteractionAt: "2026-06-01T10:00:00Z" };
		const newerOrch: WorkspaceSession = { ...session, id: "proj-1-orchestrator", workspaceId: "proj-1", kind: "orchestrator", status: "idle", updatedAt: "2026-06-02T12:00:00Z", lastInteractionAt: "2026-06-02T12:00:00Z" };
		const proj0: WorkspaceSummary = { ...botProject("Alpha"), id: "proj-0", path: "/tmp/alpha", sessions: [olderOrch] };
		const proj1: WorkspaceSummary = { ...botProject("Project One"), sessions: [newerOrch] };
		botLastMessages["proj-1-orchestrator"] = {
			text: "PR #42 is ready for review",
			at: "2026-06-02T12:00:00Z",
			fromUser: false,
			assistantMessageTimes: [Date.parse("2026-06-02T11:55:00Z"), Date.parse("2026-06-02T12:00:00Z")],
		};
		useSessionReadStore.setState({ baseline: Date.parse("2026-06-02T00:00:00Z"), readAt: {} });
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-0", "proj-1"], orchestratorSort: "recent" });
		renderSidebar({ workspaces: [proj0, proj1, adhoc] });

		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		expect(rows()).toEqual(["proj-1", "proj-0"]);
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-orchestrator-detail]')).toHaveTextContent("PR #42 is ready for review");
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toHaveTextContent("2");
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveClass("text-foreground");
		expect(document.querySelector('[data-orchestrator-row="proj-0"] [data-orchestrator-detail]')).toHaveTextContent("No messages yet");
		expect(document.querySelector('[data-orchestrator-row="proj-0"] [data-unread-count]')).toBeNull();
		expect(document.querySelector('[data-orchestrator-row="proj-0"]')).toHaveClass("text-muted-foreground");

		act(() => {
			useSidebarViewStore.getState().touchOrchestrator("proj-0", Date.parse("2026-06-03T00:00:00Z"));
		});
		expect(rows()).toEqual(["proj-0", "proj-1"]);
	});

	it("lists older orchestrators and confirms deletion from the actions menu", async () => {
		const user = userEvent.setup();
		const messaged = (id: string, at: string): WorkspaceSummary => ({
			...botProject(id),
			id,
			path: `/tmp/${id}`,
			sessions: [{ ...session, id: `${id}-orchestrator`, workspaceId: id, kind: "orchestrator", lastUserMessageAt: at }],
		});
		useSidebarViewStore.setState({ orchestratorProjectIds: null });
		const remove = renderSidebar({ workspaces: [messaged("proj-a", "2026-03-20T00:00:00Z"), messaged("proj-b", "2026-03-10T00:00:00Z"), messaged("proj-old", "2026-01-01T00:00:00Z"), adhoc] });
		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		expect(rows()).toEqual(["proj-a", "proj-b", "proj-old"]);

		await user.click(within(document.querySelector<HTMLElement>('[data-orchestrator-row="proj-a"]')!).getByRole("button", { name: "Orchestrator actions for proj-a" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete orchestrator" });
		expect(remove).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("button", { name: "Delete" }));
		expect(remove).toHaveBeenCalledWith("proj-a", false);
	});

	it("keeps the toolbar destinations in the collapsed rail", () => {
		renderSidebar({ workspaces: [project], initialOpen: false });
		expect(document.querySelector("[data-sidebar-nav-strip]")).toBeNull();
		const topNav = document.querySelector<HTMLElement>("[data-sidebar-topnav]")!;
		expect(topNav).toHaveTextContent("Automations");
		expect(topNav).toHaveTextContent("Artifacts");
		expect(topNav).toHaveTextContent("Pull requests");
		expect(topNav.querySelector('[data-telemetry-id="sidebar.usage"]')).not.toBeNull();
		expect(screen.getByTestId("rail-devices-menu").closest("[data-sidebar-rail-footer]")).not.toBeNull();
	});

	it("opens the Pull requests page from the toolbar and marks it while it is open", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project] });
		const toolbar = () => document.querySelector<HTMLElement>('[data-slot="sidebar-header"] [data-sidebar-nav-strip]')!;
		const button = within(toolbar()).getByRole("button", { name: "Pull requests" });
		expect(within(toolbar()).getAllByRole("button")[2]).toBe(button);
		expect(button).not.toHaveAttribute("aria-current");
		await user.click(button);
		expect(navigateMock).toHaveBeenCalledWith({ to: "/pull-requests" });
		cleanup();
		mockLocation.pathname = "/pull-requests";
		renderSidebar({ workspaces: [project] });
		expect(within(toolbar()).getByRole("button", { name: "Pull requests" })).toHaveAttribute("aria-current", "page");
	});

	it("groups destinations with Search and keeps the account, Devices, bell and Settings in the footer", async () => {
		const user = userEvent.setup();
		useUiStore.setState({ developerMode: true, notificationsRevamp: true });
		cloudSessionState.configured = true;
		cloudSessionState.status = "authenticated";
		cloudSessionState.session = { user: { displayName: "Alex", email: "alex@example.com" } };
		renderSidebar({ workspaces: [project] });
		expect(document.querySelector("[data-sidebar-brand]")).toBeNull();
		const toolbar = document.querySelector<HTMLElement>('[data-slot="sidebar-header"] [data-sidebar-nav-strip]')!;
		const buttons = within(toolbar).getAllByRole("button");
		expect(buttons[0]).toHaveAccessibleName("Automations");
		expect(buttons[1]).toHaveAccessibleName("Artifacts");
		expect(within(toolbar).queryByRole("button", { name: /^Devices/ })).toBeNull();
		expect(buttons.at(-2)).toHaveAccessibleName("Usage");
		expect(buttons.at(-1)).toHaveAccessibleName("Search");

		const footer = document.querySelector<HTMLElement>("[data-sidebar-footer-expanded]")!;
		expect(within(footer).getByTestId("footer-app-menu")).toHaveTextContent("Alex");
		expect(within(footer).getByRole("button", { name: /^Devices/ })).toBeInTheDocument();
		expect(within(footer).getByRole("button", { name: "Notifications" })).toBeInTheDocument();
		expect(footer.querySelector('[data-telemetry-id="sidebar.settings"]')).toHaveAccessibleName("Settings");
		expect(within(footer).queryByRole("button", { name: "Automations" })).toBeNull();

		await user.click(within(toolbar).getByRole("button", { name: "Usage" }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/usage" });
		await user.click(within(toolbar).getByRole("button", { name: "Search" }));
		expect(useUiStore.getState().isCommandPaletteOpen).toBe(true);
	});
});
