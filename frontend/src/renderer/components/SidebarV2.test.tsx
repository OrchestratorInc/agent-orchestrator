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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionUiKey } from "../lib/hosts";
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
import type { BotMessagePreview } from "../lib/bot-message-preview";
import { useUiStore } from "../stores/ui-store";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { useSessionImportStore } from "../stores/session-import-store";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { resetPRTabs } from "../lib/pr-tabs";
import { resetSessionPreviewWarmth } from "../hooks/useSessionPreviewHover";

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

const { settingsState, botLastMessages } = vi.hoisted(() => ({
	settingsState: { orchestratorMode: "v1" as "v1" | "v2" },
	botLastMessages: {} as Record<string, BotMessagePreview | null | undefined>,
}));
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { trackerIntakeEnabled: true, orchestratorMode: settingsState.orchestratorMode }, isLoading: false, error: undefined }),
}));
vi.mock("../hooks/useBotLastMessage", () => ({
	useBotLastMessage: (homeSessionId?: string) => ({ data: homeSessionId ? botLastMessages[homeSessionId] : undefined }),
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
	useSidebarViewStore.setState({ groupBy: "projects", density: "compact", orchestratorProjectIds: [], orchestratorOrder: [], orchestratorDensity: "compact", orchestratorSort: "recent", orchestratorActivityAt: {} });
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


describe("Sessions view menu (group by, density)", () => {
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

	it("lists every session in one recency list with Group by None", async () => {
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
	});

	it("keeps a new empty thread below pins and above streaming workers in the flat list", () => {
		const pin = { ...session, id: "pin", title: "pin", isPinned: true };
		const busy = { ...session, id: "busy", title: "busy", createdAt: "2026-06-01T00:00:00Z", updatedAt: "2026-06-05T00:00:00Z" };
		const empty = { ...session, id: "new", title: "new", createdAt: "2026-06-03T00:00:00Z", updatedAt: "2026-06-03T00:00:00Z" };
		useSidebarViewStore.setState({ groupBy: "none" });
		renderSidebar({ workspaces: [{ ...workspace, sessions: [busy, pin, empty] }, adhoc] });
		expect(flatTitles()).toEqual(["Open pin", "Open new", "Open baby", "Open busy"]);
	});

	it("opens a project's board from the collapsed rail's Projects menu", async () => {
		const user = userEvent.setup();
		// With "Open orchestrator on project click" off, a project opens its board.
		useUiStore.setState({ openOrchestratorOnProjectClick: false });
		renderSidebar({ workspaces: [project, adhoc], initialOpen: false });

		await user.click(screen.getByRole("button", { name: "Projects" }));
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

		await user.click(screen.getByRole("button", { name: "Projects" }));
		await user.click(await screen.findByRole("menuitem", { name: /Project One/ }));

		// No orchestrator yet, so choosing the project starts one instead of opening the board.
		await waitFor(() => expect(spawnMock).toHaveBeenCalledWith("proj-1", "sidebar", false, undefined));
		expect(navigateMock).not.toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" } });
	});

	it("names the collapsed rail's create controls New orchestrator in Orchestrator V2", async () => {
		const user = userEvent.setup();
		settingsState.orchestratorMode = "v2";
		try {
			renderSidebar({ workspaces: [project, adhoc], initialOpen: false });
			// The rail's + opens New orchestrator too, so it must not offer a project.
			expect(screen.queryByRole("button", { name: "New project" })).toBeNull();

			await user.click(screen.getByRole("button", { name: "Orchestrators" }));
			expect(await screen.findByRole("menuitem", { name: "New orchestrator" })).toBeInTheDocument();
			expect(screen.queryByRole("menuitem", { name: "New project" })).toBeNull();
		} finally {
			settingsState.orchestratorMode = "v1";
		}
	});

	it("opens Add Project from the Orchestrators ⋯ menu", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });
		const before = useUiStore.getState().createProjectNonce;

		await user.click(screen.getByRole("button", { name: "Orchestrator options" }));
		await user.click(await screen.findByRole("menuitem", { name: "New project" }));
		expect(useUiStore.getState().createProjectNonce).toBe(before + 1);
	});

	it("switches the grouping and density from the ⋯ menu without closing it, and saves them", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });
		expect(screen.getByTestId("sidebar-projects-scroller")).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Sessions options" }));
		expect(await screen.findByRole("menu")).toHaveAttribute("data-side", "right");
		await user.click(await screen.findByRole("menuitemradio", { name: "None" }));

		// The menu stays open, so the next choice needs no reopening.
		expect(screen.getByRole("menuitemradio", { name: "None" })).toHaveAttribute("aria-checked", "true");
		// Each view choice is one segmented row: its options sit side by side in it.
		const groupRow = screen.getByRole("menuitemradio", { name: "None" }).closest("[data-sessions-group-by]")!;
		expect(within(groupRow as HTMLElement).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["None", "Projects"]);
		// Projects are made from the Orchestrators section, not this list.
		expect(screen.queryByRole("menuitem", { name: "New project" })).toBeNull();
		expect(screen.getByRole("menuitemradio", { name: "Compact" }).closest("[data-sessions-density]")).not.toBeNull();
		await user.click(screen.getByRole("menuitemradio", { name: "Detailed" }));
		expect(useSidebarViewStore.getState().density).toBe("detailed");
		expect(screen.getByRole("menu")).toBeInTheDocument();

		expect(useSidebarViewStore.getState().groupBy).toBe("none");
		expect(window.localStorage.getItem("ao.sidebar.group-by")).toBe(JSON.stringify("none"));
		expect(await screen.findByTestId("session-list-flat")).toBeInTheDocument();
		expect(screen.queryByTestId("sidebar-projects-scroller")).not.toBeInTheDocument();
	});

	it("puts a detailed row's PRs where its branch or project would be", () => {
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
		const withPRs = { ...session, prs: [facts(6, { state: "merged" }), facts(7, { ci: "failing" })] };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [withPRs] }] });

		const detail = screen.getByRole("button", { name: "Open fix login" }).querySelector("[data-session-detail]");
		expect(detail?.querySelector("[data-session-detail-text]")).toHaveTextContent("#7 CI failing · 2 PRs");
		expect(detail?.querySelector('[data-session-agent="claude-code"]')).not.toBeNull();
	});

	it("adds the project and agent on a second line in the Detailed density", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		renderSidebar({ workspaces: [project, adhoc] });

		const row = screen.getByRole("button", { name: "Open fix login" });
		expect(row.querySelector("[data-session-detail]")).toHaveTextContent("Project One");
		expect(row.querySelector("[data-session-detail] [data-session-agent]")).toHaveAttribute("data-session-agent", "claude-code");
	});

	it("keeps a project's menu shown at rest only in the Detailed density", () => {
		renderSidebar({ workspaces: [{ ...workspace, sessions: [session] }] });
		const item = () => document.querySelector<HTMLElement>('li[data-project-id="proj-1"]')!;
		const actions = () => item().querySelector<HTMLElement>("[data-project-actions]")!;

		// Compact: the actions wait for hover, and the name has the whole row at rest.
		expect(actions()).toHaveClass("opacity-0");
		expect(actions()).not.toHaveAttribute("data-project-actions-visible");
		expect(item().querySelector("[data-group-header]")).not.toHaveClass("pr-sidebar-project-header-actions");

		act(() => useSidebarViewStore.setState({ density: "detailed" }));
		expect(actions()).not.toHaveClass("opacity-0");
		expect(actions()).toHaveAttribute("data-project-actions-visible");
		expect(within(actions()).getByRole("button", { name: "Project actions for Project One" })).toBeInTheDocument();
		expect(within(actions()).getAllByRole("button")).toHaveLength(1);
		expect(item().querySelector('[data-telemetry-id="sidebar.project_orchestrator"]')).toBeNull();
		expect(item().querySelector("[data-group-header]")).toHaveClass("pr-sidebar-project-header-actions");
	});

	it("keeps a pinned detailed row's pin after its activity", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		const pinned = { ...session, isPinned: true, status: "needs_input" as const };
		renderSidebar({ workspaces: [{ ...workspace, sessions: [pinned] }] });

		// The activity says what it needs, and the pin still shows the row is pinned.
		const row = screen.getByRole("button", { name: "Open fix login" });
		expect(row.querySelector("[data-session-activity] [data-session-pin-inline]")).not.toBeNull();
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

	it("leaves No project off a session's second line when the list is grouped by project", () => {
		useSidebarViewStore.setState({ groupBy: "projects", density: "detailed" });
		renderSidebar({ workspaces: [project, adhoc] });

		// Its group's label already says No project.
		const detail = screen.getByRole("button", { name: "Open baby" }).querySelector("[data-session-detail]");
		expect(detail).not.toHaveTextContent("No project");
		expect(detail?.querySelector("[data-projectless-mark]")).toBeNull();
	});

	it("shows a chat's latest reply on its second line when nothing else would fill it", () => {
		const replied: WorkspaceSummary = {
			...adhoc,
			sessions: adhoc.sessions.map((s) => ({ ...s, latestMessage: "The build is green now." })),
		};
		for (const groupBy of ["projects", "none"] as const) {
			useSidebarViewStore.setState({ groupBy, density: "detailed" });
			renderSidebar({ workspaces: [project, replied] });

			const detail = screen.getByRole("button", { name: "Open baby" }).querySelector("[data-session-detail]");
			expect(detail).toHaveTextContent("The build is green now.");
			expect(detail).not.toHaveTextContent("No project");
			expect(detail?.querySelector("[data-projectless-mark]")).toBeNull();
			cleanup();
		}
	});

	it("marks a projectless session's second line with the dashed tile and its label", () => {
		useSidebarViewStore.setState({ groupBy: "none", density: "detailed" });
		renderSidebar({ workspaces: [project, adhoc] });

		const detail = screen.getByRole("button", { name: "Open baby" }).querySelector("[data-session-detail]");
		expect(detail).toHaveTextContent("No project");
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
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-1", host: undefined, report: undefined },
			replace: false,
		});
	});

	it("opens a projectless new chat from the Sessions + when no project was last used", async () => {
		const user = userEvent.setup();
		renderSidebar({ workspaces: [project, adhoc] });

		await user.click(screen.getByRole("button", { name: "New session" }));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/new",
			search: { project: undefined, host: undefined, report: undefined },
			replace: false,
		});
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

	it("respects the orchestrator list in Orchestrator V2, lets + create or add one, and removes rows via context menu", async () => {
		const user = userEvent.setup();
		const identity = { name: "Nova", color: "blue", setUp: true, nameSet: true };
		const nova: WorkspaceSummary = { ...workspace, identity };
		const other: WorkspaceSummary = { ...workspace, id: "proj-0", name: "Alpha", path: "/tmp/alpha", sessions: [], identity: { ...identity, name: "Alpha" } };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		settingsState.orchestratorMode = "v2";
		try {
			renderSidebar({ workspaces: [nova, other, adhoc] });
			const section = document.querySelector<HTMLElement>("[data-orchestrators-section]")!;
			expect(section.querySelector('[data-orchestrator-row="proj-1"]')).toBeInTheDocument();
			expect(section.querySelector('[data-orchestrator-row="proj-0"]')).toBeNull();
			expect(section.querySelector("[data-orchestrator-starter]")).toBeNull();
			expect(section.querySelector("[data-orchestrator-menu]")).toBeInTheDocument();

			await user.click(within(section).getByRole("button", { name: "Orchestrator options" }));
			expect(await screen.findByRole("menuitemradio", { name: "Detailed" })).toBeInTheDocument();
			expect(screen.queryByRole("menuitem")).toBeNull();
			await user.keyboard("{Escape}");

			const before = useUiStore.getState().createProjectNonce;
			await user.click(within(section).getByRole("button", { name: "Add orchestrator" }));
			const menu = document.querySelector<HTMLElement>("[data-add-orchestrator-menu]")!;
			const items = within(menu).getAllByRole("menuitem");
			expect(items[0]).toHaveTextContent("New orchestrator");
			expect(items[1]).toHaveTextContent("Alpha");
			await user.click(screen.getByTestId("add-orchestrator-new-orchestrator"));
			expect(screen.queryByTestId("add-orchestrator-new-project")).toBeNull();
			expect(useUiStore.getState().createProjectNonce).toBe(before + 1);

			await user.pointer({ keys: "[MouseRight]", target: section.querySelector<HTMLElement>('[data-orchestrator-row="proj-1"] [data-orchestrator-open]')! });
			expect(await screen.findByRole("menuitem", { name: "Orchestrator settings" })).toBeInTheDocument();
			await user.click(await screen.findByRole("menuitem", { name: "Remove from list" }));
			expect(useSidebarViewStore.getState().orchestratorProjectIds).toEqual([]);
			expect(section.querySelector('[data-orchestrator-row="proj-1"]')).toBeNull();
		} finally {
			settingsState.orchestratorMode = "v1";
		}
	});

	it("lists self-hosted machines' orchestrators beside this computer's in Orchestrator V2, even with the same id", async () => {
		const identity = { name: "Nova", color: "blue", setUp: true, nameSet: true };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", sessionUiKey("proj-1", "box-b")] });
		settingsState.orchestratorMode = "v2";
		try {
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
			// Dragging tells the two apart too: the remote row moves above this computer's.
			act(() => dragEnds.get("sidebar-orchestrators")?.({ active: { id: sessionUiKey("proj-1", "box-b") }, over: { id: "proj-1" } }));
			expect(names()[0]).toContain("Release");
			expect(names()[1]).toContain("Nova");
		} finally {
			settingsState.orchestratorMode = "v1";
		}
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
		expect((await screen.findByRole("menuitemradio", { name: "Detailed" })).closest("[data-orchestrators-density]")).not.toBeNull();
		// It opens beside the sidebar, so the rows it changes stay in view.
		expect(document.querySelector("[data-orchestrators-menu]")).toHaveAttribute("data-side", "right");
		await user.click(await screen.findByRole("menuitemradio", { name: "Detailed" }));
		// The menu stays open for the next choice.
		await user.click(screen.getByRole("menuitemradio", { name: "Name" }));

		expect(rows()).toEqual(["proj-0", "proj-1"]);
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveAttribute("data-orchestrator-density", "detailed");
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-orchestrator-detail]')).toHaveTextContent("Not started");
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-orchestrator-open]')).toHaveClass("pl-2.5");
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveClass("[--nav-row-reach:3px]");
		expect(useSidebarViewStore.getState()).toMatchObject({ orchestratorDensity: "detailed", orchestratorSort: "name" });
	});

	it("reorders orchestrator rows by dragging and switches sort to manual", async () => {
		const user = userEvent.setup();
		const alpha: WorkspaceSummary = { ...workspace, id: "proj-0", name: "Alpha", path: "/tmp/alpha", sessions: [] };
		const charlie: WorkspaceSummary = { ...workspace, id: "proj-2", name: "Charlie", path: "/tmp/charlie", sessions: [] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1", "proj-0", "proj-2"] });
		renderSidebar({ workspaces: [project, alpha, charlie, adhoc] });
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

	it("previews an orchestrator's agent and running workers on hover, with its menu button top right inside the lit row", async () => {
		const user = userEvent.setup();
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", title: "Plan the release" };
		const workers = ["one", "two", "three", "four"].map((name, index): WorkspaceSession => ({ ...session, id: `proj-1-w${index}`, title: `worker ${name}` }));
		// The newest interaction sorts it first, so the card shows it among its three.
		workers[0] = { ...workers[0], status: "needs_input", lastInteractionAt: "2026-07-01T00:00:00Z" };
		const gone: WorkspaceSession = { ...session, id: "proj-1-gone", title: "finished worker", status: "terminated", isTerminated: true };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		resetSessionPreviewWarmth();
		renderSidebar({ workspaces: [{ ...workspace, sessions: [orchestrator, ...workers, gone] }, adhoc] });
		const row = document.querySelector<HTMLElement>('[data-orchestrator-row="proj-1"]')!;

		// The menu button shares the row's highlight host and sits on the name's line.
		const menuButton = within(row).getByRole("button", { name: "Project actions for Project One" });
		expect(menuButton.closest(".group\\/nav-row")).toBe(row);
		expect(menuButton).toHaveClass("top-1");
		expect(row.querySelector("[data-orchestrator-meta]")).toHaveClass("top-1");

		await user.hover(row.querySelector("[data-orchestrator-open]")!);
		const card = await waitFor(() => {
			const found = document.querySelector<HTMLElement>("[data-orchestrator-preview]");
			expect(found).not.toBeNull();
			return found!;
		});
		expect(card).toHaveTextContent("Project One");
		expect(card).toHaveTextContent("Plan the release");
		expect(card.querySelector("[data-orchestrator-preview-where]")).toHaveAttribute("data-orchestrator-preview-where", "local");
		expect(card.querySelector("[data-orchestrator-preview-agent]")).toHaveAttribute("data-orchestrator-preview-agent", "claude-code");
		// Running workers only, three of them, then how many more.
		expect(card.querySelectorAll("[data-orchestrator-preview-worker]")).toHaveLength(3);
		expect(card).not.toHaveTextContent("finished worker");
		expect(card).toHaveTextContent("1 more");
		// The status dot is decorative, so its status is spoken as words after the title.
		const asking = card.querySelector<HTMLElement>('[data-orchestrator-preview-worker="proj-1-w0"]')!;
		expect(asking.querySelector("[data-orchestrator-preview-worker-status]")).toHaveTextContent("Needs input");
		expect(row).toHaveAttribute("data-preview-open");
	});

	it("drops an orchestrator row's unread count once its orchestrator is open", () => {
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", status: "idle" };
		const listed = { workspaces: [{ ...workspace, sessions: [orchestrator] }, adhoc] };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		useSessionReadStore.setState({ baseline: 0, readAt: {} });
		renderSidebar(listed);
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toHaveTextContent("1");
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveClass("text-foreground");
		cleanup();

		mockParams.projectId = "proj-1";
		mockParams.sessionId = orchestrator.id;
		renderSidebar(listed);
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toBeNull();
		expect(useSessionReadStore.getState().readAt[":proj-1-orchestrator"]).toBe(Date.parse(orchestrator.updatedAt));
	});

	it("keeps an orchestrator row's unread count on its Orchestrator V2 page until the chat itself shows", () => {
		const orchestrator: WorkspaceSession = { ...session, id: "proj-1-orchestrator", kind: "orchestrator", status: "idle" };
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-1"] });
		useSessionReadStore.setState({ baseline: 0, readAt: {} });
		settingsState.orchestratorMode = "v2";
		mockLocation.pathname = "/orchestrators/proj-1";
		try {
			renderSidebar({ workspaces: [{ ...workspace, identity: { name: "Nova", color: "blue", setUp: true, nameSet: true }, sessions: [orchestrator] }, adhoc] });
			expect(document.querySelector('[data-orchestrator-row="proj-1"] [aria-current="page"]')).not.toBeNull();
			expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toHaveTextContent("1");
		} finally {
			settingsState.orchestratorMode = "v1";
			mockLocation.pathname = "/";
		}
	});

	it("renders latest message preview without static Idle, shows missed assistant count, and moves active orchestrators to the top immediately", () => {
		const olderOrch: WorkspaceSession = { ...session, id: "proj-0-orchestrator", workspaceId: "proj-0", kind: "orchestrator", status: "idle", updatedAt: "2026-06-01T10:00:00Z", lastInteractionAt: "2026-06-01T10:00:00Z" };
		const newerOrch: WorkspaceSession = { ...session, id: "proj-1-orchestrator", workspaceId: "proj-1", kind: "orchestrator", status: "idle", updatedAt: "2026-06-02T12:00:00Z", lastInteractionAt: "2026-06-02T12:00:00Z" };
		const proj0: WorkspaceSummary = { ...workspace, id: "proj-0", name: "Alpha", path: "/tmp/alpha", sessions: [olderOrch] };
		const proj1: WorkspaceSummary = { ...workspace, id: "proj-1", name: "Project One", sessions: [newerOrch] };
		botLastMessages["proj-1-orchestrator"] = {
			text: "PR #42 is ready for review",
			at: "2026-06-02T12:00:00Z",
			fromUser: false,
			assistantMessageTimes: [Date.parse("2026-06-02T11:55:00Z"), Date.parse("2026-06-02T12:00:00Z")],
		};
		useSessionReadStore.setState({ baseline: Date.parse("2026-06-02T00:00:00Z"), readAt: {} });
		useSidebarViewStore.setState({ orchestratorProjectIds: ["proj-0", "proj-1"], orchestratorDensity: "detailed", orchestratorSort: "recent" });
		renderSidebar({ workspaces: [proj0, proj1, adhoc] });

		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		expect(rows()).toEqual(["proj-1", "proj-0"]);
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-orchestrator-detail]')).toHaveTextContent("PR #42 is ready for review");
		expect(document.querySelector('[data-orchestrator-row="proj-1"] [data-unread-count]')).toHaveTextContent("2");
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toHaveClass("text-foreground");
		expect(document.querySelector('[data-orchestrator-row="proj-0"] [data-orchestrator-detail]')).toBeNull();
		expect(document.querySelector('[data-orchestrator-row="proj-0"] [data-unread-count]')).toBeNull();
		expect(document.querySelector('[data-orchestrator-row="proj-0"]')).toHaveClass("text-muted-foreground");

		act(() => {
			useSidebarViewStore.getState().touchOrchestrator("proj-0", Date.parse("2026-06-03T00:00:00Z"));
		});
		expect(rows()).toEqual(["proj-0", "proj-1"]);
	});

	it("points the New orchestrator row at the project whose page is open, ahead of the stored last project", () => {
		const other: WorkspaceSummary = { ...workspace, id: "proj-0", name: "Alpha", path: "/tmp/alpha", sessions: [] };
		// The shell records the open project only after the sidebar renders, so storage can still hold the previous one.
		localStorage.setItem("ao.newTask.lastProject", "proj-1");
		mockParams.projectId = "proj-0";
		renderSidebar({ workspaces: [project, other, adhoc] });
		expect(document.querySelector("[data-orchestrator-starter]")).toHaveAttribute("data-orchestrator-starter", "proj-0");
	});

	it("preloads the recently used orchestrators until the list is edited", async () => {
		const user = userEvent.setup();
		const messaged = (id: string, at: string): WorkspaceSummary => ({
			...workspace,
			id,
			name: id,
			path: `/tmp/${id}`,
			sessions: [{ ...session, id: `${id}-orchestrator`, workspaceId: id, kind: "orchestrator", lastUserMessageAt: at }],
		});
		useSidebarViewStore.setState({ orchestratorProjectIds: null });
		renderSidebar({ workspaces: [messaged("proj-a", "2026-03-20T00:00:00Z"), messaged("proj-b", "2026-03-10T00:00:00Z"), messaged("proj-old", "2026-01-01T00:00:00Z"), adhoc] });
		const rows = () => Array.from(document.querySelectorAll("[data-orchestrator-row]"), (row) => row.getAttribute("data-orchestrator-row"));
		expect(rows()).toEqual(["proj-a", "proj-b"]);
		expect(document.querySelector("[data-orchestrator-starter]")).toBeNull();

		await user.click(within(document.querySelector<HTMLElement>('[data-orchestrator-row="proj-a"]')!).getByRole("button", { name: "Project actions for proj-a" }));
		await user.click(await screen.findByRole("menuitem", { name: "Remove from list" }));

		expect(rows()).toEqual(["proj-b"]);
		expect(useSidebarViewStore.getState().orchestratorProjectIds).toEqual(["proj-b"]);
	});

	it("offers a New orchestrator row for the last project while none are listed", async () => {
		const user = userEvent.setup();
		const other: WorkspaceSummary = { ...workspace, id: "proj-0", name: "Alpha", path: "/tmp/alpha", sessions: [] };
		localStorage.setItem("ao.newTask.lastProject", "proj-1");
		renderSidebar({ workspaces: [other, project, adhoc] });
		const starter = document.querySelector("[data-orchestrator-starter]");
		// The last project wins over the first one in the list.
		expect(starter).toHaveAttribute("data-orchestrator-starter", "proj-1");
		// The project is in the name and tooltip; the compact row is just the slot and its label.
		expect(starter).toHaveTextContent("New orchestrator");
		expect(starter).not.toHaveTextContent("Project One");

		await user.click(screen.getByRole("button", { name: "New orchestrator · Project One" }));

		expect(useSidebarViewStore.getState().orchestratorProjectIds).toEqual(["proj-1"]);
		expect(document.querySelector("[data-orchestrator-starter]")).toBeNull();
		expect(document.querySelector('[data-orchestrator-row="proj-1"]')).toBeInTheDocument();
	});

	it("keeps the bottom row's destinations as icons in the collapsed rail", () => {
		renderSidebar({ workspaces: [project], initialOpen: false });
		expect(document.querySelector("[data-sidebar-brand]")).toBeNull();
		const topNav = document.querySelector("[data-sidebar-topnav]");
		expect(topNav).toHaveTextContent("Automations");
		expect(topNav).toHaveTextContent("Artifacts");
	});

	it("leaves those destinations to the bottom row while the sidebar is open", () => {
		renderSidebar({ workspaces: [project] });
		expect(document.querySelector("[data-sidebar-brand]")).toBeInTheDocument();
		expect(document.querySelector("[data-sidebar-topnav]")).not.toHaveTextContent("Automations");
		const footer = document.querySelector<HTMLElement>("[data-sidebar-footer-expanded]")!;
		expect(within(footer).getByRole("button", { name: "Automations" })).toBeInTheDocument();
		expect(within(footer).getByRole("button", { name: "Artifacts" })).toBeInTheDocument();
	});
});
