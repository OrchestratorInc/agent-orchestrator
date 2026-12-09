import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Disable motion animations so AnimatePresence unmounts children immediately
// (no exit-animation timer keeps them alive after conditional removal).
vi.mock("motion/react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("motion/react")>();
	return {
		...actual,
		AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
	};
});
import { fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "../../api/schema";
import { SidebarV2 as Sidebar } from "./SidebarV2";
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
import { useUiStore } from "../stores/ui-store";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { useSessionImportStore } from "../stores/session-import-store";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { resetPRTabs } from "../lib/pr-tabs";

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
		useParams: () => {
			useSyncExternalStore(subscribeRoute, routeVersion);
			return { ...mockParams };
		},
		useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) => {
			useSyncExternalStore(subscribeRoute, routeVersion);
			return select({ location: { pathname: mockLocation.pathname } });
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

vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { trackerIntakeEnabled: true }, isLoading: false, error: undefined }),
}));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, POST: postMock },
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
	useSidebarViewStore.setState({ groupBy: "projects", density: "compact", folders: [], collapsedFolderIds: [], editingFolderId: null, orchestratorProjectIds: [], orchestratorDensity: "compact", orchestratorSort: "recent" });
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
		newDesktopUi: false,
		prView: false,
		isCommandPaletteOpen: false,
		newTaskRequest: null,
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


describe("Sessions view menu (group by, density, folders)", () => {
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
	const flatTitles = () =>
		Array.from(
			screen.getByTestId("session-list-flat").querySelectorAll("[data-session-row] button[aria-label^='Open ']"),
			(node) => node.getAttribute("aria-label"),
		);

	it("lists every session in one recency list with Group by None, and keeps projects in the top nav", async () => {
		const user = userEvent.setup();
		useSidebarViewStore.setState({ groupBy: "none" });
		renderSidebar({ workspaces: [project, adhoc] });

		expect(flatTitles()).toEqual(["Open baby", "Open fix login"]);
		expect(document.querySelector("[data-project-label]")).toBeNull();

		await user.click(screen.getByRole("button", { name: "Open fix login" }));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "proj-1-1" },
		});

		// With "Open orchestrator on project click" off, a project opens its board.
		useUiStore.setState({ openOrchestratorOnProjectClick: false });
		await user.click(screen.getByRole("button", { name: "Projects" }));
		// The project's icon is part of the row, so match the name by its text.
		await user.click(await screen.findByRole("menuitem", { name: /Project One/ }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" } });
		expect(spawnMock).not.toHaveBeenCalled();
	});

	it("follows the project-click preference in the Projects menu", async () => {
		const user = userEvent.setup();
		useSidebarViewStore.setState({ groupBy: "none" });
		useUiStore.setState({ openOrchestratorOnProjectClick: true });
		spawnMock.mockResolvedValue("orch-1");
		renderSidebar({ workspaces: [project, adhoc] });

		await user.click(screen.getByRole("button", { name: "Projects" }));
		await user.click(await screen.findByRole("menuitem", { name: /Project One/ }));

		// No orchestrator yet, so choosing the project starts one instead of opening the board.
		await waitFor(() => expect(spawnMock).toHaveBeenCalledWith("proj-1", "sidebar", false, undefined));
		expect(navigateMock).not.toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" } });
	});

	it("switches the grouping and density from the ⋯ menu without closing it, and saves them", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });
		expect(screen.getByTestId("sidebar-projects-scroller")).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Sessions options" }));
		await user.click(await screen.findByRole("menuitemradio", { name: "None" }));

		// The menu stays open, so the next choice needs no reopening.
		expect(screen.getByRole("menuitemradio", { name: "None" })).toHaveAttribute("aria-checked", "true");
		await user.click(screen.getByRole("menuitemradio", { name: "Detailed" }));
		expect(useSidebarViewStore.getState().density).toBe("detailed");
		expect(screen.getByRole("menu")).toBeInTheDocument();

		expect(useSidebarViewStore.getState().groupBy).toBe("none");
		expect(window.localStorage.getItem("ao.sidebar.group-by")).toBe(JSON.stringify("none"));
		expect(await screen.findByTestId("session-list-flat")).toBeInTheDocument();
		expect(screen.queryByTestId("sidebar-projects-scroller")).not.toBeInTheDocument();
	});

	it("files a session into a new folder from its menu, names it, and collapses it", async () => {
		const user = userEvent.setup();
		useSidebarViewStore.setState({ groupBy: "none" });
		renderSidebar({ workspaces: [project, adhoc] });

		fireEvent.contextMenu(screen.getByRole("button", { name: "Open fix login" }));
		await user.click(await screen.findByRole("menuitem", { name: "Move to folder" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "New folder" }));

		const view = useSidebarViewStore.getState();
		expect(view.groupBy).toBe("folders");
		const folder = view.folders[0]!;
		expect(folder.sessionKeys).toEqual(["proj-1-1"]);

		const input = await screen.findByRole("textbox", { name: "Folder name" });
		await user.clear(input);
		await user.type(input, "Launch{Enter}");
		expect(useSidebarViewStore.getState().folders[0]?.name).toBe("Launch");

		const group = document.querySelector<HTMLElement>(`[data-sidebar-folder="${folder.id}"]`)!;
		expect(within(group).getByRole("button", { name: "Open fix login" })).toBeInTheDocument();
		// Unfiled sessions stay above the folders.
		expect(flatTitles()).toEqual(["Open baby"]);

		await user.click(within(group).getByRole("button", { name: "Launch" }));
		expect(within(group).queryByRole("button", { name: "Open fix login" })).not.toBeInTheDocument();
		expect(useSidebarViewStore.getState().collapsedFolderIds).toEqual([folder.id]);
	});

	it("files a dragged session into the folder it is dropped on", () => {
		useSidebarViewStore.setState({ groupBy: "folders", folders: [{ id: "f-1", name: "Launch", sessionKeys: [] }] });
		renderSidebar({ workspaces: [project, adhoc] });

		const row = screen.getByRole("button", { name: "Open baby" }).closest("li")!;
		expect(row).toHaveAttribute("draggable", "true");
		const data = new Map<string, string>();
		const dataTransfer = {
			types: ["application/x-ao-sidebar-session"],
			setData: (type: string, value: string) => data.set(type, value),
			getData: (type: string) => data.get(type) ?? "",
			effectAllowed: "",
			dropEffect: "",
		};
		fireEvent.dragStart(row, { dataTransfer });
		const folder = document.querySelector<HTMLElement>('[data-sidebar-folder="f-1"]')!;
		fireEvent.dragEnter(folder, { dataTransfer });
		fireEvent.drop(folder, { dataTransfer });

		expect(useSidebarViewStore.getState().folders[0]?.sessionKeys).toEqual(["adhoc-1"]);
		expect(within(folder).getByRole("button", { name: "Open baby" })).toBeInTheDocument();
	});

	it("adds the project, not the agent, on a second line in the Detailed density", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		renderSidebar({ workspaces: [project, adhoc] });

		const row = screen.getByRole("button", { name: "Open fix login" });
		expect(row.querySelector("[data-session-detail]")).toHaveTextContent("Project One");
		// The agent is not named on the row: its time or activity ends the line.
		expect(row.querySelector("[data-session-agent]")).toBeNull();
		// The title has the first line to itself; the time or activity ends the second.
		expect(row.querySelector("[data-session-detail] [data-session-activity]")).not.toBeNull();
		expect(row.querySelectorAll("[data-session-activity]")).toHaveLength(1);
	});

	it("keeps a pinned detailed row's pin after its activity", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		const pinned = { ...session, isPinned: true, status: "needs_input" as const };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [pinned] }] });

		const detail = screen.getByRole("button", { name: "Open fix login" }).querySelector("[data-session-detail]");
		// The activity says what it needs, and the pin still shows the row is pinned.
		expect(detail?.querySelector("[data-session-activity] [data-session-pin-inline]")).not.toBeNull();
	});

	it("says what a detailed row's session is doing on its second line, with the harness logo on the title line", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		const reviewing = { ...session, displayStatus: "Reviewing" };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [reviewing] }] });

		const detail = screen.getByRole("button", { name: "Open fix login" }).querySelector("[data-session-detail]");
		// The daemon's phrase replaces the project name; the project keeps its icon.
		expect(detail?.querySelector("[data-session-detail-text]")).toHaveTextContent("Reviewing");
		expect(detail).not.toHaveTextContent("Project One");
		// The harness logo ends the title line, and gives way to the row's buttons on hover.
		expect(detail?.querySelector("[data-session-harness]")).toBeNull();
		const harness = screen.getByRole("button", { name: "Open fix login" }).querySelector('[data-session-harness="claude-code"]');
		expect(harness).toHaveClass("group-hover/session-row:hidden");
	});

	it("leads a detailed row's second line with its PRs", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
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
		const withPRs = { ...session, displayStatus: "Reviewing", prs: [facts(6, { state: "merged" }), facts(7, { ci: "failing" })] };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [withPRs] }] });

		const detail = screen.getByRole("button", { name: "Open fix login" }).querySelector("[data-session-detail-text]");
		expect(detail).toHaveTextContent("#7 CI failing · 2 PRs");
	});

	it("names the project, not Exited, on a stopped detailed row's second line", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		const stopped = { ...session, displayStatus: "Exited" };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [stopped] }] });

		const detail = screen.getByRole("button", { name: "Open fix login" }).querySelector("[data-session-detail-text]");
		expect(detail).toHaveTextContent("Project One");
	});

	it("ends a pinned idle detailed row's second line with its pin, not the time", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		const pinned = { ...session, isPinned: true, lastInteractionAt: "2026-06-30T00:00:00Z" };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [pinned] }] });

		const row = screen.getByRole("button", { name: "Open fix login" });
		expect(row.querySelector("[data-session-activity] [data-session-pin-inline]")).not.toBeNull();
		expect(row.querySelector("[data-session-message-age]")).toBeNull();
		// The hover bar has no second pin mark for a detailed row.
		expect(document.querySelector("[data-session-pin-mark]")).toBeNull();
	});

	it("shows Fixing CI in validating tone when an active session is fixing CI failures", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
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
			],
		};
		renderSidebar({ workspaces: [activeProject] });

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

	it("marks a projectless session's second line with the dashed tile and its label", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		renderSidebar({ workspaces: [project, adhoc] });

		const detail = screen.getByRole("button", { name: "Open baby" }).querySelector("[data-session-detail]");
		expect(detail).toHaveTextContent("Projectless");
		expect(detail?.querySelector("[data-projectless-mark]")).toBeInTheDocument();
		// A session on this computer says nothing about where it runs.
		expect(detail?.querySelector("[data-session-where]")).toBeNull();
	});

	it("opens a new chat in the last project from the Sessions +", async () => {
		const user = userEvent.setup();
		window.localStorage.setItem("ao.newTask.lastProject", "proj-1");
		renderSidebar({ workspaces: [project, adhoc] });

		await user.click(screen.getByRole("button", { name: "New session" }));
		// No menu to choose from: the chat page's picker changes the project.
		expect(screen.queryByRole("menu")).toBeNull();
		expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: "proj-1" });
	});

	it("opens a projectless new chat from the Sessions + when no project was last used", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });

		await user.click(screen.getByRole("button", { name: "New session" }));
		expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: STANDALONE_WORKSPACE_ID });
	});

	it("leads the Orchestrators + menu with New project", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });
		const before = useUiStore.getState().createProjectNonce;

		await user.click(screen.getByRole("button", { name: "Add orchestrator" }));
		const menu = document.querySelector<HTMLElement>("[data-add-orchestrator-menu]")!;
		const items = within(menu).getAllByRole("menuitem");
		expect(items[0]).toHaveTextContent("New project");
		expect(items[1]).toHaveTextContent("Project One");
		await user.click(screen.getByTestId("add-orchestrator-new-project"));
		expect(useUiStore.getState().createProjectNonce).toBe(before + 1);
	});

	it("switches the orchestrator rows' density and order from the Orchestrators ⋯ menu, and saves them", async () => {
		const user = userEvent.setup();
		const other: WorkspaceSummary = { ...workspace, id: "proj-0", name: "Alpha", path: "/tmp/alpha", sessions: [] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", "proj-0"] });
		renderSidebar({ workspaces: [project, other, adhoc] });
		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		// Neither has an orchestrator yet, so Recent keeps the order they were added in.
		expect(rows()).toEqual(["proj-1", "proj-0"]);
		expect(document.querySelector("[data-orchestrator-detail]")).toBeNull();

		await user.click(screen.getByRole("button", { name: "Orchestrator options" }));
		await user.click(await screen.findByRole("menuitemradio", { name: "Detailed" }));
		// The menu stays open for the next choice.
		await user.click(screen.getByRole("menuitemradio", { name: "Name" }));

		expect(rows()).toEqual(["proj-0", "proj-1"]);
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveAttribute("data-orchestrator-density", "detailed");
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-orchestrator-detail]')).toHaveTextContent("Not started");
		expect(useSidebarViewStore.getState()).toMatchObject({ orchestratorDensity: "detailed", orchestratorSort: "name" });
	});

	it("keeps the bottom row's destinations as icons in the collapsed rail", () => {
		useUiStore.setState({ newDesktopUi: true });
		renderSidebar({ workspaces: [project], initialOpen: false });
		expect(document.querySelector("[data-sidebar-brand]")).toBeNull();
		const topNav = document.querySelector("[data-sidebar-topnav]");
		expect(topNav).toHaveTextContent("Automations");
		expect(topNav).toHaveTextContent("Artifacts");
	});

	it("leaves those destinations to the bottom row while the sidebar is open", () => {
		useUiStore.setState({ newDesktopUi: true });
		renderSidebar({ workspaces: [project] });
		expect(document.querySelector("[data-sidebar-brand]")).toBeInTheDocument();
		expect(document.querySelector("[data-sidebar-topnav]")).not.toHaveTextContent("Automations");
		const footer = document.querySelector<HTMLElement>("[data-sidebar-footer-expanded]")!;
		expect(within(footer).getByRole("button", { name: "Automations" })).toBeInTheDocument();
		expect(within(footer).getByRole("button", { name: "Artifacts" })).toBeInTheDocument();
	});
});
