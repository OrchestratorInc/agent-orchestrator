import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import {
	CLOUD_PROJECT_KIND,
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { SessionArchiveShortcut, SessionTopbarActions } from "./SessionTopbarActions";
import { TooltipProvider } from "./ui/tooltip";
import { appShortcutBus } from "../test/app-shortcut-bus";
import { notifySessionPaneFocus, registerSessionPaneTarget } from "../lib/session-pane-target";
import { aoBridge } from "../lib/bridge";
import { ProjectBoardActions } from "./ProjectBoardActions";
import { useProjectOrchestratorAction } from "../hooks/useProjectOrchestratorAction";
import { editorHandoffQueryKey } from "../hooks/useEditorHandoff";
import { sessionInterfaceTransitionQueryKey } from "../hooks/useSessionInterfaceTransition";
import { sessionInterfaceTransitionStatus } from "../test/interface-transition-fixtures";
import { OrchestratorSpawnError } from "../lib/spawn-orchestrator";

const { locationMock, modeMock, navigateMock, onKilledMock, paramsMock, guestMock, parentMock, postMock, spawnMock, useWorkspaceQueryMock } = vi.hoisted(() => ({
	locationMock: { pathname: "/" },
	modeMock: { current: "v1" as "v1" | "v2" },
	navigateMock: vi.fn(),
	onKilledMock: vi.fn(),
	paramsMock: { hostId: undefined as string | undefined, projectId: undefined as string | undefined, sessionId: undefined as string | undefined },
	guestMock: { current: undefined as unknown },
	parentMock: { current: undefined as unknown },
	postMock: vi.fn(),
	spawnMock: vi.fn(),
	useWorkspaceQueryMock: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return {
		...actual,
		useLocation: () => locationMock,
		useNavigate: () => navigateMock,
		useParams: () => paramsMock,
	};
});

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: useWorkspaceQueryMock,
	useWorkspaceScope: (projectId?: string, sessionId?: string) => {
		const query = useWorkspaceQueryMock();
		const project = query.data?.find((workspace: WorkspaceSummary) => workspace.id === projectId);
		const session = query.data
			?.flatMap((workspace: WorkspaceSummary) => workspace.sessions)
			.find((candidate: WorkspaceSession) => candidate.id === sessionId);
		return {
			...query,
			data: {
				project,
				hasWorkerSessions: project?.sessions.some((candidate: WorkspaceSession) => candidate.kind !== "orchestrator") ?? false,
				session,
				orchestrator: project?.sessions.find((candidate: WorkspaceSession) => candidate.kind === "orchestrator"),
				parent: parentMock.current,
				guestProject: guestMock.current,
			},
		};
	},
	workspaceQueryKey: ["workspaces"],
	remoteWorkspaceQueryKey: (hostId: string) => ["remote-workspaces", hostId],
	workspaceQueryKeyForHost: (hostId?: string) => hostId ? ["remote-workspaces", hostId] : ["workspaces"],
}));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		POST: postMock,
	},
	getApiBaseUrl: () => "http://127.0.0.1:3001",
	subscribeApiBaseUrl: () => () => undefined,
	hasTrustedApiBaseUrl: () => false,
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined,
	apiErrorMessage: (error: unknown, fallback = "Request failed") => {
		if (error instanceof Error) return error.message;
		if (typeof error === "object" && error !== null && "message" in error) {
			return String((error as { message: unknown }).message);
		}
		return fallback;
	},
}));

vi.mock("../lib/spawn-orchestrator", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/spawn-orchestrator")>(),
	spawnOrchestrator: spawnMock,
}));
vi.mock("../hooks/useHostConnection", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useHostConnection")>(),
	useConnectedHosts: () => ["box-a"],
}));
vi.mock("../hooks/useOrchestratorMode", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useOrchestratorMode")>(),
	useOrchestratorMode: () => modeMock.current,
}));
vi.mock("../lib/telemetry", () => ({
	addRendererExceptionStep: vi.fn(),
	captureRendererEvent: vi.fn(),
	captureRendererException: vi.fn(),
}));
vi.mock("./NotificationCenter", () => ({
	NotificationCenter: () => <button aria-label="Notifications" type="button" />,
}));
// The move buttons decide for themselves whether a session can move; here they
// only mark where the top bar mounts them.

const worker: WorkspaceSession = {
	id: "sess-1",
	workspaceId: "proj-1",
	workspaceName: "my-app",
	title: "do the thing",
	provider: "claude-code",
	kind: "worker",
	branch: "ao/sess-1",
	status: "working",
	updatedAt: "2026-06-10T00:00:00Z",
	prs: [],
};

const secondWorker: WorkspaceSession = {
	...worker,
	id: "sess-2",
	title: "do the other thing",
	branch: "ao/sess-2",
};

const orchestrator: WorkspaceSession = {
	id: "orch-1",
	workspaceId: "proj-1",
	workspaceName: "my-app",
	title: "orchestrator",
	provider: "claude-code",
	kind: "orchestrator",
	branch: "main",
	status: "working",
	updatedAt: "2026-06-10T00:00:00Z",
	prs: [],
};

function sessionWith(overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return {
		...worker,
		activity: { state: "active", lastActivityAt: "2026-06-10T00:00:00Z" },
		...overrides,
	};
}

function renderTopbar(session: WorkspaceSession, sessionAction?: ReactNode) {
	return renderTopbarSessions([session], session.id, sessionAction);
}

function renderTopbarSessions(
	sessions: WorkspaceSession[],
	sessionId: string,
	sessionAction?: ReactNode,
	projectKind: WorkspaceSummary["kind"] = "single_repo",
) {
	const data: WorkspaceSummary[] = [
		{
			id: sessions[0].workspaceId,
			name: sessions[0].workspaceName,
			path: "/repo/my-app",
			orchestratorAgent: "claude-code",
			kind: projectKind,
			sessions,
		},
	];
	useWorkspaceQueryMock.mockReturnValue({ data, isError: false, isLoading: false, isSuccess: true });
	paramsMock.projectId = sessions[0].workspaceId;
	paramsMock.sessionId = sessionId;
	const queryClient = new QueryClient();
	queryClient.setQueryData(["workspaces"], data);
	const topbar = () => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<SessionTopbarActions sessionAction={sessionAction} />
			</TooltipProvider>
		</QueryClientProvider>
	);
	const result = render(topbar());
	return { ...result, queryClient, rerenderTopbar: () => result.rerender(topbar()) };
}

// The board header renders ProjectBoardActions; drive them through the same
// orchestrator hook the board uses so the activity and resume paths stay covered.
function BoardActionsHarness({ workspace }: { workspace: WorkspaceSummary }) {
	const actions = useProjectOrchestratorAction({
		projectId: workspace.id,
		project: workspace,
		orchestrator: workspace.sessions.find((candidate) => candidate.kind === "orchestrator"),
		source: "board",
	});
	return <ProjectBoardActions actions={actions} placement="header" />;
}

function renderBoardActions(sessions: WorkspaceSession[], overrides: Partial<WorkspaceSummary> = {}) {
	const workspace: WorkspaceSummary = {
		id: sessions[0].workspaceId,
		name: sessions[0].workspaceName,
		path: "/repo/my-app",
		orchestratorAgent: "claude-code",
		kind: "single_repo",
		sessions,
		...overrides,
	};
	useWorkspaceQueryMock.mockReturnValue({ data: [workspace], isError: false, isLoading: false, isSuccess: true });
	const queryClient = new QueryClient();
	queryClient.setQueryData(["workspaces"], [workspace]);
	return render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<BoardActionsHarness workspace={workspace} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

function renderKill(session: WorkspaceSession = worker, orchestratorId?: string) {
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	const killButton = (currentSession: WorkspaceSession, currentOrchestratorId?: string) => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<SessionArchiveShortcut
					session={currentSession}
					orchestratorId={currentOrchestratorId}
					onKilled={onKilledMock}
				/>
			</TooltipProvider>
		</QueryClientProvider>
	);
	const result = render(killButton(session, orchestratorId));
	return {
		...result,
		queryClient,
		rerenderKill: (nextSession: WorkspaceSession, nextOrchestratorId?: string) =>
			result.rerender(killButton(nextSession, nextOrchestratorId)),
	};
}

// The top bar has no Archive button; ⌘⇧A opens the same confirmation.
function openArchiveConfirm() {
	act(() => appShortcutBus.emit({ id: "archive-session" }));
}

async function clickKillDialogConfirm() {
	const dialog = await screen.findByRole("dialog", { name: "Are you sure you want to archive this session?" });
	await userEvent.click(within(dialog).getByRole("button", { name: "Confirm, archive session" }));
}

beforeEach(() => {
	locationMock.pathname = "/";
	modeMock.current = "v1";
	guestMock.current = undefined;
	parentMock.current = undefined;
	navigateMock.mockReset();
	onKilledMock.mockReset();
	paramsMock.projectId = undefined;
	paramsMock.sessionId = undefined;
	paramsMock.hostId = undefined;
	postMock.mockReset();
	postMock.mockResolvedValue({ data: { ok: true, sessionId: "sess-1" }, error: undefined });
	useWorkspaceQueryMock.mockReset();
	useWorkspaceQueryMock.mockReturnValue({ data: [], isError: false, isLoading: false, isSuccess: true });
	useUiStore.setState({ inspectorSessions: {}, settingsModal: null, newTaskRequest: null });
});

describe("optimistic orchestrator topbar", () => {
	it("uses the actual orchestrator actions before a session exists", () => {
		useWorkspaceQueryMock.mockReturnValue({ data: [], isError: false, isLoading: false, isSuccess: true });
		render(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider><SessionTopbarActions startingOrchestrator /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByRole("button", { name: "New task" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Board" })).toBeDisabled();
		expect(screen.queryByRole("button", { name: "Notifications" })).not.toBeInTheDocument();
		// Open-in-editor lives in session menus and Cues are removed.
		expect(screen.queryByRole("button", { name: "Choose editor", hidden: true })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Run a cue" })).not.toBeInTheDocument();
	});

	it("reserves no editor slot on a remote host, where the session has none", () => {
		useWorkspaceQueryMock.mockReturnValue({ data: [], isError: false, isLoading: false, isSuccess: true });
		render(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider><SessionTopbarActions startingOrchestrator route={{ hostId: "host-1", projectId: "proj-1" }} /></TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.queryByRole("button", { name: "Choose editor", hidden: true })).not.toBeInTheDocument();
	});
});

describe("SessionTopbarActions embedded actions", () => {
	// The branch belongs to detail surfaces, not the top bar: an orchestrator's
	// actions stay intact (#3874, regressed by the badge #4252 added beside these actions).
	it("keeps the worktree branch out of the orchestrator actions", () => {
		renderTopbar(sessionWith({ ...orchestrator, branch: "ao/orch-root" }));

		expect(screen.queryByText("ao/orch-root")).toBeNull();
		expect(screen.getByRole("button", { name: "Board" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "New task" })).toBeInTheDocument();
	});

	// The shared topbar has no identity block, so the owner tag of a session
	// someone the project was shared with asked for leads the session actions.
	it("tags a shared cloud session with its requester", () => {
		const { container, unmount } = renderTopbar(sessionWith({ cloud: { orgId: "org", requestedBy: { userId: "u1", name: "Vaanya" } } }));
		const tag = container.querySelector("[data-session-owner-tag]");
		expect(tag).not.toBeNull();
		expect(screen.getByTestId("workspace-topbar-actions").firstElementChild).toBe(tag);
		unmount();

		const plain = renderTopbar(sessionWith());
		expect(plain.container.querySelector("[data-session-owner-tag]")).toBeNull();
	});

	it("offers no orchestrator in a Cloud standalone agent, which has none", () => {
		const agent = sessionWith({ workspaceId: "agent-1", workspaceName: "Fix the flake", cloud: { orgId: "org" } });
		const data: WorkspaceSummary[] = [
			{ id: "agent-1", name: "Fix the flake", path: "", kind: "cloud", cloudOrgId: "org", standaloneAgent: true, sessions: [agent] },
		];
		useWorkspaceQueryMock.mockReturnValue({ data, isError: false, isLoading: false, isSuccess: true });
		paramsMock.projectId = "agent-1";
		paramsMock.sessionId = agent.id;
		render(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider>
					<SessionTopbarActions />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.queryByRole("button", { name: "Open orchestrator" })).toBeNull();
	});

	it("opens the archive confirmation from ⌘⇧A in a Cloud standalone agent, and returns home once confirmed", async () => {
		const agent = sessionWith({ workspaceId: "agent-1", workspaceName: "Fix the flake", cloud: { orgId: "org" } });
		const data: WorkspaceSummary[] = [
			{ id: "agent-1", name: "Fix the flake", path: "", kind: "cloud", cloudOrgId: "org", standaloneAgent: true, sessions: [agent] },
		];
		useWorkspaceQueryMock.mockReturnValue({ data, isError: false, isLoading: false, isSuccess: true });
		paramsMock.projectId = "agent-1";
		paramsMock.sessionId = agent.id;
		render(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider>
					<SessionTopbarActions />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		openArchiveConfirm();
		await clickKillDialogConfirm();
		// The Cloud archive goes to the control plane, not the local daemon.
		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledWith({ to: "/" });
	});

	it("leaves ⌘⇧A inert while another session's split pane has focus", async () => {
		const setMenuAvailability = vi.spyOn(aoBridge.app, "setMenuAvailability");
		const archiveAvailable = () => setMenuAvailability.mock.lastCall?.[0]["archive-session"];
		let paneFocus: string | undefined = "other-worker";
		const unregister = registerSessionPaneTarget({
			sessionId: worker.id,
			canOpen: () => true,
			open: () => undefined,
			showing: () => true,
			focusedPaneSessionId: () => paneFocus,
			dropAt: () => null,
		});
		renderKill();
		openArchiveConfirm();
		expect(screen.queryByRole("dialog")).toBeNull();
		// The native menu item follows pane focus too.
		act(() => {
			paneFocus = undefined;
			notifySessionPaneFocus();
		});
		await waitFor(() => expect(archiveAvailable()).toBe(true));
		act(() => {
			paneFocus = "other-worker";
			notifySessionPaneFocus();
		});
		await waitFor(() => expect(archiveAvailable()).toBe(false));
		setMenuAvailability.mockRestore();
		unregister();
		openArchiveConfirm();
		expect(await screen.findByRole("dialog", { name: "Are you sure you want to archive this session?" })).toBeInTheDocument();
	});

	it("leaves ⌘⇧A inert on a Cloud session shared from another organization", () => {
		renderTopbar(sessionWith({ cloud: { orgId: "org", shared: true } }));
		openArchiveConfirm();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("renders only session actions when embedded in the terminal bar", () => {
		renderTopbar(
			sessionWith(),
			<>
				<button type="button">New terminal</button>
				<button type="button">Session option</button>
				<button type="button">Switch to chat UI</button>
			</>,
		);

		expect(screen.queryByText("ao/sess-1")).toBeNull();
		expect(screen.queryByText("Working")).toBeNull();
		const buttons = within(screen.getByTestId("workspace-topbar-actions")).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent);
		expect(buttons[0]).toBe("Open orchestrator");
		expect(buttons.slice(1, 4)).toEqual(["New terminal", "Session option", "Switch to chat UI"]);
		expect(screen.queryByRole("button", { name: "Archive session" })).not.toBeInTheDocument();
	});

	it("uses the same embedded actions for a remote session, routed to its host", async () => {
		paramsMock.hostId = "box-a";
		const view = renderTopbarSessions([{ ...worker, hostId: "box-a" }, { ...orchestrator, hostId: "box-a" }], worker.id);
		expect(screen.queryByRole("button", { name: /open in.*editor/i })).not.toBeInTheDocument();
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/host/$hostId/project/$projectId/session/$sessionId", params: { hostId: "box-a", projectId: "proj-1", sessionId: "orch-1" } });
		view.unmount();
		renderTopbarSessions([{ ...orchestrator, hostId: "box-a" }], orchestrator.id);
		await userEvent.click(screen.getByRole("button", { name: "New task" }));
		expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: "proj-1", hostId: "box-a" });
	});

	it("marks embedded session actions compact when requested", () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider>
					<SessionTopbarActions compactActions sessionAction={<button type="button">New terminal</button>} />
				</TooltipProvider>
			</QueryClientProvider>,
		);

		expect(screen.getByTestId("workspace-topbar-actions")).toHaveAttribute("data-compact-actions", "true");
	});

});

describe("SessionTopbarActions route", () => {
	// A session switch renders in the background while the previous session
	// stays on screen; its actions must follow that session, not the URL.
	function renderRouted(urlSessionId: string, routeSessionId?: string) {
		const data: WorkspaceSummary[] = [{
			id: "proj-1",
			name: "my-app",
			path: "/repo/my-app",
			orchestratorAgent: "claude-code",
			kind: "single_repo",
			sessions: [worker, orchestrator],
		}];
		useWorkspaceQueryMock.mockReturnValue({ data, isError: false, isLoading: false, isSuccess: true });
		paramsMock.projectId = "proj-1";
		paramsMock.sessionId = urlSessionId;
		const route = routeSessionId ? { projectId: "proj-1", sessionId: routeSessionId } : undefined;
		return render(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider><SessionTopbarActions route={route} /></TooltipProvider>
			</QueryClientProvider>,
		);
	}

	it("follows the session it is rendered for over the URL", () => {
		const held = renderRouted(worker.id, orchestrator.id);
		expect(screen.getByRole("button", { name: "New task" })).toBeInTheDocument();
		held.unmount();

		renderRouted(orchestrator.id, worker.id);
		expect(screen.queryByRole("button", { name: "New task" })).toBeNull();
	});

	it("falls back to the URL without a route", () => {
		renderRouted(orchestrator.id);
		expect(screen.getByRole("button", { name: "New task" })).toBeInTheDocument();
	});
});

describe("SessionTopbarActions orchestrator actions", () => {
	it.each([
		["active", "Working"],
		["waiting_input", "Input Needed"],
	] as const)("shows %s orchestrator activity on the project board", (state, label) => {
		renderBoardActions([
			{
				...orchestrator,
				activity: { state, lastActivityAt: "2026-06-10T00:00:00Z" },
			},
		]);

		const button = screen.getByRole("button", { name: `Orchestrator, ${label}` });
		const indicator = button.querySelector("span.size-dot-sm");
		expect(indicator).toBeNull();
	});

	it("opens an exited orchestrator at once and shows a rejected resume request", async () => {
		postMock.mockRejectedValueOnce(new Error("resume request failed"));
		const exitedOrchestrator = {
			...orchestrator,
			activity: { state: "exited", lastActivityAt: "2026-06-10T00:00:00Z" },
			status: "exited",
		} satisfies WorkspaceSession;
		renderBoardActions([worker, exitedOrchestrator]);

		await userEvent.click(screen.getByRole("button", { name: "Orchestrator, Exited" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("resume request failed");
		expect(navigateMock).toHaveBeenCalledTimes(1);
	});

	it("opens a V2 orchestrator's page at once and leaves its resume to that page", async () => {
		modeMock.current = "v2";
		const exitedOrchestrator = {
			...orchestrator,
			activity: { state: "exited", lastActivityAt: "2026-06-10T00:00:00Z" },
			status: "exited",
		} satisfies WorkspaceSession;
		renderBoardActions([worker, exitedOrchestrator], { identity: { name: "Nova", color: "blue", nameSet: true, setUp: true } });

		await userEvent.click(screen.getByRole("button", { name: "Orchestrator, Exited" }));

		expect(navigateMock).toHaveBeenCalledExactlyOnceWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-1" }, search: {} });
		expect(postMock).not.toHaveBeenCalled();
	});

	const nova = { name: "Nova", color: "blue", nameSet: true, setUp: true };
	const buttonOf = () => screen.queryByRole("button", { name: "Open orchestrator" });

	it("opens the parent from the shortcut and leaves the button out, in V1 only while the parent runs", () => {
		const home = { id: "home", name: "home", kind: "single_repo", identity: nova };
		parentMock.current = { project: home, orchestrator: { ...orchestrator, id: "orch-home", workspaceId: "home" } };
		const { rerenderTopbar } = renderTopbarSessions([worker, orchestrator], worker.id);
		expect(buttonOf()).toBeNull();
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(navigateMock).toHaveBeenLastCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "home", sessionId: "orch-home" } });

		parentMock.current = { project: home };
		rerenderTopbar();
		expect(buttonOf()).toBeNull();
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(navigateMock).toHaveBeenLastCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "proj-1", sessionId: "orch-1" } });

		modeMock.current = "v2";
		rerenderTopbar();
		expect(buttonOf()).toBeNull();
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(navigateMock).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "home" }, search: {} });
	});

	it.each(["v1", "v2"] as const)("keeps the Orchestrator button in %s only for a worker whose project has no orchestrator", (mode) => {
		modeMock.current = mode;
		const { unmount } = renderTopbarSessions([worker, orchestrator], worker.id);
		expect(buttonOf()).toBeNull();
		unmount();
		renderTopbarSessions([worker], worker.id);
		expect(buttonOf()).toBeInTheDocument();
	});

	it("opens the shared project's orchestrator for a guest whose worker names no parent", () => {
		guestMock.current = { id: "shared-1", name: "Shared", kind: "cloud", identity: nova, cloudOrchestratorMode: "v2", shared: { wholeProject: true } };
		renderTopbarSessions([worker], "shared-worker");
		expect(buttonOf()).toBeNull();
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(navigateMock).toHaveBeenCalledExactlyOnceWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "shared-1" }, search: {} });
		expect(spawnMock).not.toHaveBeenCalled();
	});

	it("opens the board from a labeled Board button on orchestrator sessions", async () => {
		renderTopbar(orchestrator);

		const boardButton = screen.getByRole("button", { name: "Board" });
		expect(boardButton).toHaveTextContent("Board");
		expect(boardButton).toHaveClass("before:bg-interactive-hover");
		expect(screen.queryByText("my-app")).not.toBeInTheDocument();
		await userEvent.click(boardButton);
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId",
			params: { projectId: "proj-1" },
		});
	});

	// One emphasized action per view, at the end of the row: New task on an
	// orchestrator; a worker's Orchestrator link stays quiet.
	it("ends the orchestrator row with the only emphasized action", () => {
		renderTopbar(orchestrator);

		const buttons = within(screen.getByTestId("workspace-topbar-actions")).getAllByRole("button");
		const newTask = screen.getByRole("button", { name: "New task" });
		expect(newTask).toHaveClass("button-raised", "text-primary-foreground");
		expect(buttons.at(-1)).toBe(newTask);
		expect(buttons.filter((button) => button.classList.contains("[--button-color:var(--primary)]"))).toEqual([newTask]);
	});

	it("keeps the worker's Orchestrator link quiet and drops the Archive button", () => {
		renderTopbarSessions([worker], worker.id);

		expect(screen.getByRole("button", { name: "Open orchestrator" })).toHaveClass("before:bg-interactive-hover");
		expect(screen.getByRole("button", { name: "Open orchestrator" })).not.toHaveClass("[--button-color:var(--primary)]");
		expect(screen.queryByRole("button", { name: "Archive session" })).not.toBeInTheDocument();
	});

	it("starts the orchestrator of a project with no orchestrator agent instead of opening settings", async () => {
		spawnMock.mockResolvedValue("orch-new");
		useWorkspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "proj-1",
					name: "my-app",
					path: "/repo/my-app",
					sessions: [worker],
				},
			],
			isError: false,
			isLoading: false,
		});
		paramsMock.projectId = "proj-1";
		paramsMock.sessionId = "sess-1";
		render(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider>
					<SessionTopbarActions />
				</TooltipProvider>
			</QueryClientProvider>,
		);

		await userEvent.click(screen.getByRole("button", { name: "Open orchestrator" }));

		await waitFor(() => expect(spawnMock).toHaveBeenCalled());
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("opens local project agent settings when the daemon cannot fill a missing agent", async () => {
		spawnMock.mockRejectedValueOnce(new OrchestratorSpawnError("Configure an orchestrator agent", "AGENT_REQUIRED"));
		renderTopbarSessions([worker], worker.id);

		await userEvent.click(screen.getByRole("button", { name: "Open orchestrator" }));

		await waitFor(() => expect(useUiStore.getState().settingsModal).toEqual({
			scope: "project", projectId: "proj-1", section: "agents",
		}));
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("opens remote project agent settings when the daemon cannot fill a missing agent", async () => {
		paramsMock.hostId = "box-a";
		spawnMock.mockRejectedValueOnce(new OrchestratorSpawnError("Configure an orchestrator agent", "AGENT_REQUIRED"));
		renderTopbarSessions([{ ...worker, hostId: "box-a" }], worker.id);

		await userEvent.click(screen.getByRole("button", { name: "Open orchestrator" }));

		await waitFor(() => expect(useUiStore.getState().settingsModal).toEqual({
			scope: "project", projectId: "proj-1", hostId: "box-a", section: "agents",
		}));
		expect(spawnMock).toHaveBeenCalledWith("proj-1", "topbar", false, undefined, undefined, "box-a");
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("opens the project orchestrator from the open-orchestrator shortcut", () => {
		renderTopbarSessions([worker, orchestrator], worker.id);

		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));

		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "orch-1" },
		});
	});

	it("opens an exited orchestrator without resuming during an interface transition", () => {
		const exitedOrchestrator = {
			...orchestrator,
			activity: { state: "exited", lastActivityAt: "2026-06-10T00:00:00Z" },
			status: "exited",
		} satisfies WorkspaceSession;
		const view = renderTopbarSessions([worker, exitedOrchestrator], worker.id);
		act(() => {
			view.queryClient.setQueryData(
				sessionInterfaceTransitionQueryKey(exitedOrchestrator.id),
				sessionInterfaceTransitionStatus(exitedOrchestrator.id),
			);
		});
		view.rerenderTopbar();

		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));

		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "orch-1" },
		});
	});

	it("hides project-only orchestrator actions for ad hoc sessions", () => {
		renderTopbarSessions(
			[
				sessionWith({
					workspaceId: STANDALONE_WORKSPACE_ID,
					workspaceName: "Scratchpad",
					branch: undefined,
				}),
			],
			"sess-1",
			undefined,
			STANDALONE_PROJECT_KIND,
		);

		expect(screen.queryByRole("button", { name: "Open orchestrator" })).not.toBeInTheDocument();
	});

	it("switches from a worker to its orchestrator as soon as termination is confirmed", async () => {
		postMock.mockReturnValue(new Promise(() => {}));
		renderTopbarSessions([worker, orchestrator], worker.id);

		openArchiveConfirm();
		await clickKillDialogConfirm();

		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "orch-1" },
		});
	});
});

describe("SessionTopbarActions panel controls", () => {
	it("leaves inspector and notification controls to the panel", () => {
		useUiStore.setState({ inspectorSessions: { "sess-1": { isOpen: true, view: "summary" } } });
		renderTopbarSessions([worker], "sess-1");

		expect(screen.queryByRole("button", { name: "Close inspector panel" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Notifications" })).not.toBeInTheDocument();
	});
});

describe("SessionTopbarActions open-in-editor shortcut", () => {
	async function waitForHandoffReady(queryClient: QueryClient, sessionId = "sess-1") {
		await waitFor(() =>
			expect(queryClient.getQueryState(editorHandoffQueryKey(sessionId))?.status).toBe("success"),
		);
		await act(async () => {});
	}

	it("omits the open-in-editor button from the topbar while keeping ⌘O working for local sessions", async () => {
		const openMock = vi.fn().mockResolvedValue({ id: "cursor", name: "Cursor", kind: "editor" });
		const getStateMock = vi.fn().mockResolvedValue({
			targets: [
				{ id: "cursor", name: "Cursor", kind: "editor" },
				{ id: "file-manager", name: "Finder", kind: "file_manager" },
			],
			preferredEditorId: "cursor",
			workspaceAvailable: true,
		});
		window.ao!.editorHandoff.getState = getStateMock;
		window.ao!.editorHandoff.open = openMock;

		const view = renderTopbarSessions([worker], "sess-1");

		await waitForHandoffReady(view.queryClient);
		expect(getStateMock).toHaveBeenCalledWith("sess-1");
		expect(screen.queryByRole("button", { name: "Open in Cursor" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Choose editor" })).not.toBeInTheDocument();

		act(() => appShortcutBus.emit({ id: "open-in-editor" }));
		await waitFor(() => expect(openMock).toHaveBeenCalledWith({ sessionId: "sess-1" }));
	});

	it("falls back to Finder on ⌘O when no editor is installed", async () => {
		const openMock = vi.fn().mockResolvedValue({ id: "file-manager", name: "Finder", kind: "file_manager" });
		const getStateMock = vi.fn().mockResolvedValue({
			targets: [{ id: "file-manager", name: "Finder", kind: "file_manager" }],
			preferredEditorId: "cursor",
			workspaceAvailable: true,
		});
		window.ao!.editorHandoff.getState = getStateMock;
		window.ao!.editorHandoff.open = openMock;

		const view = renderTopbarSessions([worker], "sess-1");
		await waitForHandoffReady(view.queryClient);

		act(() => appShortcutBus.emit({ id: "open-in-editor" }));
		await waitFor(() => expect(openMock).toHaveBeenCalledWith({ sessionId: "sess-1", targetId: "file-manager" }));
	});

	it("ignores ⌘O when the workspace is unavailable and surfaces launch errors via toast", async () => {
		const openMock = vi.fn().mockRejectedValue(new Error("Could not open Cursor."));
		const getStateMock = vi.fn().mockResolvedValue({
			targets: [{ id: "cursor", name: "Cursor", kind: "editor" }],
			preferredEditorId: "cursor",
			workspaceAvailable: false,
			unavailableReason: "Workspace removed",
		});
		window.ao!.editorHandoff.getState = getStateMock;
		window.ao!.editorHandoff.open = openMock;

		const view = renderTopbarSessions([worker], "sess-1");
		await waitForHandoffReady(view.queryClient);

		act(() => appShortcutBus.emit({ id: "open-in-editor" }));
		expect(openMock).not.toHaveBeenCalled();

		view.unmount();
		getStateMock.mockResolvedValue({
			targets: [{ id: "cursor", name: "Cursor", kind: "editor" }],
			preferredEditorId: "cursor",
			workspaceAvailable: true,
		});
		const nextView = renderTopbarSessions([worker], "sess-1");
		await waitForHandoffReady(nextView.queryClient);

		act(() => appShortcutBus.emit({ id: "open-in-editor" }));
		await waitFor(() => expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Open in Cursor",
			body: "Could not open Cursor.",
			tone: "error",
		}));
	});

	it("skips local editor handoff lookup for a cloud session", async () => {
		const getStateMock = vi.fn();
		window.ao!.editorHandoff.getState = getStateMock;

		renderTopbarSessions([worker], "sess-1", undefined, CLOUD_PROJECT_KIND);

		await waitFor(() => {
			expect(screen.queryByRole("button", { name: "Open in Cursor" })).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Choose editor" })).not.toBeInTheDocument();
		});
		expect(getStateMock).not.toHaveBeenCalled();
	});
});

describe("SessionArchiveShortcut", () => {
	it("opens the same confirmation from the archive shortcut, and archives only after Confirm", async () => {
		renderKill();

		act(() => appShortcutBus.emit({ id: "archive-session" }));

		const dialog = await screen.findByRole("dialog", { name: "Are you sure you want to archive this session?" });
		expect(postMock).not.toHaveBeenCalled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(postMock).not.toHaveBeenCalled();

		act(() => appShortcutBus.emit({ id: "archive-session" }));
		await clickKillDialogConfirm();
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
	});

	it("asks for confirmation in the shared modal before archiving", async () => {
		renderKill();

		expect(screen.queryByRole("button")).not.toBeInTheDocument();
		openArchiveConfirm();
		expect(postMock).not.toHaveBeenCalled();
		const confirmation = screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" });
		expect(confirmation).toHaveClass("left-[50%]", "top-[50%]", "bg-popover", "p-0");
		expect(confirmation).toHaveTextContent("You can always restore it from the Archive section later.");
		expect(within(confirmation).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
		expect(within(confirmation).getByRole("button", { name: "Confirm, archive session" })).toHaveTextContent("Confirm");

		await clickKillDialogConfirm();

		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/kill", {
			params: { path: { sessionId: "sess-1" } },
		});
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	describe("with artifacts", () => {
		const artifact = (name: string): NonNullable<WorkspaceSession["artifactFiles"]>[number] => ({
			kind: "markdown",
			name,
			path: name,
			size: 1,
			updatedAt: "2026-10-01T00:00:00Z",
		});
		const withArtifacts = (names: string[], outputType: WorkspaceSession["outputType"] = "artifact") =>
			({ ...worker, outputType, artifactFiles: names.map(artifact) }) as WorkspaceSession;
		const openDialog = async () => {
			openArchiveConfirm();
			return screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" });
		};

		it("offers an unchecked delete box and keeps the artifacts by default", async () => {
			renderKill(withArtifacts(["report.md", "notes.md"]));

			const dialog = await openDialog();
			const box = within(dialog).getByRole("checkbox", { name: "Also delete 2 artifacts" });
			expect(box).not.toBeChecked();
			expect(dialog).toHaveTextContent("Also delete 2 artifactsCan't be undone.");
			expect(dialog).not.toHaveTextContent("report.md");

			await clickKillDialogConfirm();

			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
			expect(postMock.mock.calls[0]?.[1]).toEqual({ params: { path: { sessionId: "sess-1" } }, body: undefined });
		});

		it("asks the daemon to delete the artifacts when the box is checked", async () => {
			renderKill(withArtifacts(["report.md"]));

			const dialog = await openDialog();
			expect(dialog).toHaveTextContent("Can't be undone.");
			await userEvent.click(within(dialog).getByRole("checkbox", { name: "Also delete 1 artifact" }));
			expect(within(dialog).getByRole("button", { name: "Confirm, archive session" })).toHaveClass("[--button-color:var(--color-danger-strong)]");
			await clickKillDialogConfirm();

			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/kill", {
				params: { path: { sessionId: "sess-1" } },
				body: { deleteArtifacts: true },
			});
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		});

		it("unchecks the box when the dialog opens again", async () => {
			renderKill(withArtifacts(["report.md"]));

			let dialog = await openDialog();
			await userEvent.click(within(dialog).getByRole("checkbox", { name: "Also delete 1 artifact" }));
			await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

			dialog = await openDialog();
			expect(within(dialog).getByRole("checkbox", { name: "Also delete 1 artifact" })).not.toBeChecked();
			expect(postMock).not.toHaveBeenCalled();
		});

		it("warns when the daemon does not confirm the delete", async () => {
			useUiStore.setState({ globalToasts: [] });
			// A failed delete and an older daemon both answer without artifactsDeleted.
			postMock.mockResolvedValue({ data: { ok: true, sessionId: "sess-1" }, error: undefined });
			renderKill(withArtifacts(["report.md"]));

			const dialog = await openDialog();
			await userEvent.click(within(dialog).getByRole("checkbox", { name: "Also delete 1 artifact" }));
			await clickKillDialogConfirm();

			await waitFor(() =>
				expect(useUiStore.getState().globalToasts).toEqual([
					expect.objectContaining({
						title: "Session archived, artifacts kept",
						body: "Its artifact files could not be deleted and are still on disk.",
						tone: "error",
					}),
				]),
			);
		});

		it("does not warn once the daemon confirms the delete", async () => {
			useUiStore.setState({ globalToasts: [] });
			postMock.mockResolvedValue({ data: { ok: true, sessionId: "sess-1", artifactsDeleted: true }, error: undefined });
			const { queryClient } = renderKill(withArtifacts(["report.md"]));

			const dialog = await openDialog();
			await userEvent.click(within(dialog).getByRole("checkbox", { name: "Also delete 1 artifact" }));
			await clickKillDialogConfirm();

			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
			await waitFor(() =>
				expect(queryClient.getMutationCache().getAll().map((mutation) => mutation.state.status)).toEqual(["success"]),
			);
			expect(useUiStore.getState().globalToasts).toEqual([]);
		});
	});

	it("can back out of the confirmation without killing", async () => {
		renderKill();

		openArchiveConfirm();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("surfaces the daemon error when the kill fails", async () => {
		postMock.mockResolvedValue({ data: undefined, error: { message: "session not found" } });
		renderKill();

		openArchiveConfirm();
		await clickKillDialogConfirm();

		expect(await screen.findByText("session not found")).toBeInTheDocument();
		openArchiveConfirm();
		expect(screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" })).toBeInTheDocument();
	});

	it("clears a stale daemon error before retrying the kill", async () => {
		postMock
			.mockResolvedValueOnce({ data: undefined, error: { message: "session not found" } })
			.mockReturnValue(new Promise(() => {}));
		renderKill();

		openArchiveConfirm();
		await clickKillDialogConfirm();
		expect(await screen.findByText("session not found")).toBeInTheDocument();

		openArchiveConfirm();
		await clickKillDialogConfirm();

		await waitFor(() => expect(screen.queryByText("session not found")).not.toBeInTheDocument());
	});

	it("returns to the project orchestrator immediately after confirming", async () => {
		let resolveKill!: (value: { data: { ok: boolean; sessionId: string }; error: undefined }) => void;
		postMock.mockReturnValue(
			new Promise((resolve) => {
				resolveKill = resolve;
			}),
		);
		renderKill(worker, orchestrator.id);

		openArchiveConfirm();
		await clickKillDialogConfirm();

		expect(onKilledMock).toHaveBeenCalledWith("proj-1", "orch-1", undefined);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		resolveKill({ data: { ok: true, sessionId: "sess-1" }, error: undefined });
	});

	it("shows pending and failure feedback after navigating to the orchestrator", async () => {
		let finishKill!: (value: {
			data: undefined;
			error: { message: string };
			response: { status: number };
		}) => void;
		postMock.mockReturnValue(
			new Promise((resolve) => {
				finishKill = resolve;
			}),
		);
		const view = renderTopbarSessions([worker, orchestrator], worker.id);

		openArchiveConfirm();
		await clickKillDialogConfirm();
		paramsMock.sessionId = orchestrator.id;
		view.rerenderTopbar();

		expect(screen.getByRole("status")).toHaveTextContent("Archiving do the thing");
		finishKill({
			data: undefined,
			error: { message: "runtime teardown failed" },
			response: { status: 500 },
		});

		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("runtime teardown failed");
		expect(alert).toHaveAttribute("title", "do the thing: runtime teardown failed");
	});

	it("falls back to the project board when no orchestrator is available", async () => {
		renderKill();

		openArchiveConfirm();
		await clickKillDialogConfirm();

		await waitFor(() => {
			expect(onKilledMock).toHaveBeenCalledWith("proj-1", undefined, undefined);
		});
	});

	it("scopes Archiving state to the worker id during rapid switching", async () => {
		let resolveKill!: (value: { data: { ok: boolean; sessionId: string }; error: undefined }) => void;
		postMock.mockReturnValue(
			new Promise((resolve) => {
				resolveKill = resolve;
			}),
		);
		const view = renderTopbarSessions([worker, secondWorker], "sess-1");

		openArchiveConfirm();
		await clickKillDialogConfirm();
		// A pending archive ignores the shortcut.
		openArchiveConfirm();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

		paramsMock.sessionId = "sess-2";
		view.rerenderTopbar();
		openArchiveConfirm();
		expect(screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

		paramsMock.sessionId = "sess-1";
		view.rerenderTopbar();
		openArchiveConfirm();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

		resolveKill({ data: { ok: true, sessionId: "sess-1" }, error: undefined });
		await waitFor(() => expect(view.queryClient.isMutating()).toBe(0));
	});

	it("keeps kill failures with their worker and clears only that worker pending state", async () => {
		let resolveKill!: (value: { data: undefined; error: { message: string }; response: { status: number } }) => void;
		postMock.mockReturnValue(
			new Promise((resolve) => {
				resolveKill = resolve;
			}),
		);
		const view = renderTopbarSessions([worker, secondWorker], "sess-1");

		openArchiveConfirm();
		await clickKillDialogConfirm();
		paramsMock.sessionId = "sess-2";
		view.rerenderTopbar();
		resolveKill({ data: undefined, error: { message: "worker one failed" }, response: { status: 500 } });

		await waitFor(() => expect(view.queryClient.isMutating()).toBe(0));
		expect(screen.queryByText("worker one failed")).not.toBeInTheDocument();

		paramsMock.sessionId = "sess-1";
		view.rerenderTopbar();
		expect(await screen.findByText("worker one failed")).toBeInTheDocument();
	});
});
