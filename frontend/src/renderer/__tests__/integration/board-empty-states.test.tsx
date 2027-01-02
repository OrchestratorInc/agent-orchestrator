import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render as rtlRender, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type ReactNode } from "react";
import { TooltipProvider } from "../../components/ui/tooltip";

function render(ui: ReactNode) {
	const result = rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
	return {
		...result,
		rerender: (nextUi: ReactNode) => result.rerender(<TooltipProvider>{nextUi}</TooltipProvider>),
	};
}

// Drives the real useWorkspaceQuery + SessionsBoard end to end for the two
// first-run states, mocking only the HTTP client, the router, and the native
// folder picker: an empty daemon shows the import chooser (no column shells), a
// fresh project shows the task invitation, and any session brings the columns back.
const { getMock, postMock, deleteMock, navigateMock, chooseDirectoryMock, clipboardWriteMock, spawnOrchestratorMock, terminalPanePropsMock, paramsMock } = vi.hoisted(() => ({
	getMock: vi.fn(),
	postMock: vi.fn(),
	deleteMock: vi.fn(),
	navigateMock: vi.fn(),
	chooseDirectoryMock: vi.fn(),
	clipboardWriteMock: vi.fn(),
	spawnOrchestratorMock: vi.fn(),
	terminalPanePropsMock: vi.fn(),
	paramsMock: { projectId: undefined as string | undefined, sessionId: undefined as string | undefined },
}));

vi.mock("../../lib/platform", async (importOriginal) => ({
	...await importOriginal<typeof import("../../lib/platform")>(),
}));

vi.mock("../../lib/spawn-orchestrator", () => ({
	isChatPreflightCode: (code?: string) => code === "CHAT_DRIVER_UNAVAILABLE",
	isChatPreflightError: (error: unknown) =>
		error instanceof Error && (error as Error & { code?: string }).code === "CHAT_DRIVER_UNAVAILABLE",
	spawnOrchestrator: spawnOrchestratorMock,
}));

vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: getMock, POST: postMock, DELETE: deleteMock },
	apiErrorCode: () => undefined,
	apiErrorMessage: (e: unknown) => (e instanceof Error ? e.message : "error"),
	hasTrustedApiBaseUrl: () => true,
	getApiBaseUrl: () => "http://127.0.0.1:3001",
	subscribeApiBaseUrl: () => () => undefined,
}));

vi.mock("../../components/TerminalPane", () => ({
	TerminalPane: (props: { focusRequested?: boolean; onTerminalStateChange?: (state: "attached" | "exited") => void }) => {
		terminalPanePropsMock(props);
		return <div data-focus-requested={props.focusRequested ? "true" : "false"} data-testid="terminal-pane" />;
	},
}));

vi.mock("../../lib/bridge", () => ({
	aoBridge: {
		app: {
			chooseDirectory: chooseDirectoryMock,
			openExternal: vi.fn(),
			// The starting orchestrator's chat mounts ChatWorkspace in place of the board.
			onCloseShellTerminalShortcut: () => () => undefined,
			setCloseShellTerminalShortcutEnabled: vi.fn(),
			onPreviousTabShortcut: () => () => undefined,
			onNextTabShortcut: () => () => undefined,
			// The board and session actions subscribe to the open-orchestrator shortcut.
			onShortcut: () => () => undefined,
		},
		clipboard: { writeText: clipboardWriteMock },
		// CreateProjectFlow reads the cloud session (Local | Cloud gating);
		// signed-out keeps these tests on the local-only flow.
		cloud: {
			getSession: async () => null,
			signIn: async () => undefined,
			signOut: async () => undefined,
			onSessionChanged: () => () => undefined,
		},
	},
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return {
		...actual,
		useNavigate: () => navigateMock,
		useParams: () => paramsMock,
		useLocation: () => ({ pathname: paramsMock.projectId ? `/projects/${paramsMock.projectId}` : "/" }),
	};
});

import { SessionsBoard } from "../../components/SessionsBoard";
import { GitHubLoginActions, GitHubLoginTerminal, useGitHubLogin } from "../../components/GitHubOnboardingNotice";
import { githubAuthRequirementQueryOptions } from "../../hooks/useSystemRequirementsGate";
import { GitHubSetupPanel } from "../../components/FirstRunSteps";
import { workspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { shellTerminalsQueryKey } from "../../hooks/useShellTerminals";
import type { WorkspaceSummary } from "../../types/workspace";
import { ShellProvider, type ShellContextValue } from "../../lib/shell-context";
import { resetOnboardingTelemetryForTests } from "../../lib/onboarding-telemetry";
import { useUiStore } from "../../stores/ui-store";

type Project = { id: string; name: string; path: string; orchestratorAgent?: string };
type Session = Record<string, unknown>;

function respondWith(
	projects: Project[],
	sessions: Session[],
	githubAuthenticated = true,
	githubCliSatisfied: boolean | null = true,
) {
	getMock.mockImplementation(async (url: string) => {
		if (url === "/api/v1/projects") return { data: { projects }, error: undefined };
		if (url === "/api/v1/sessions") return { data: { sessions }, error: undefined };
		if (url === "/api/v1/system/requirements") {
			return {
				data: {
					ready: true,
					requirements: [
						{ id: "git", label: "git", satisfied: true, required: true, detail: "/usr/bin/git" },
						{ id: "harness", label: "agent harness", satisfied: true, required: true, detail: "Claude Code" },
						...(githubCliSatisfied === null
							? []
							: [{ id: "gh", label: "gh", satisfied: githubCliSatisfied, required: false, detail: githubCliSatisfied ? "/usr/bin/gh" : "Not found" }]),
					],
				},
				error: undefined,
			};
		}
		if (url === "/api/v1/system/github-auth") {
			return {
				data: {
					id: "github-auth",
					label: "GitHub access",
					satisfied: githubAuthenticated,
					required: false,
					detail: githubAuthenticated ? "GitHub CLI is signed in." : "Sign in with `gh auth login`.",
				},
				error: undefined,
			};
		}
		return { data: undefined, error: undefined };
	});
}

const project: Project = {
	id: "proj-1",
	name: "my-app",
	path: "/repo/my-app",
	orchestratorAgent: "claude-code",
};

const workerSession: Session = {
	id: "sess-1",
	projectId: "proj-1",
	displayName: "fix the bug",
	harness: "claude-code",
	kind: "worker",
	status: "working",
	isTerminated: false,
	updatedAt: "2026-07-04T10:00:00Z",
	prs: [],
};

const orchestratorSession: Session = {
	id: "proj-1-orchestrator",
	projectId: "proj-1",
	displayName: "orchestrator",
	harness: "claude-code",
	kind: "orchestrator",
	status: "working",
	isTerminated: false,
	updatedAt: "2026-07-04T10:00:00Z",
	prs: [],
};

const createProjectMock = vi.fn().mockResolvedValue(undefined);
const cloneProjectMock = vi.fn().mockResolvedValue(undefined);
const initializeProjectRepositoryMock = vi.fn().mockResolvedValue(undefined);

// Kept from the latest renderBoard call so tests can rerender with the same
// providers (e.g. simulating a projectId route-param change on a mounted board).
let lastQueryClient: QueryClient | null = null;
let lastShell: ShellContextValue | null = null;

function renderBoard(ui: ReactNode) {
	lastQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	lastShell = {
		daemonStatus: { state: "ready" } as ShellContextValue["daemonStatus"],
		workspaceStartupState: "ready",
		cloneProject: cloneProjectMock,
		createProject: createProjectMock,
		initializeProjectRepository: initializeProjectRepositoryMock,
		openRemoteProjectSettings: vi.fn(),
	};
	return render(
		<QueryClientProvider client={lastQueryClient}>
			<ShellProvider value={lastShell}>{ui}</ShellProvider>
		</QueryClientProvider>,
	);
}

// The kanban columns render as <section> elements; the empty states render none.
const columnCount = () => document.querySelectorAll("section").length;
// Working, Validating, Needs attention, Ready to merge and Finished.
const BOARD_LANES = 5;

beforeEach(() => {
	vi.clearAllMocks();
	paramsMock.projectId = undefined;
	paramsMock.sessionId = undefined;
	cloneProjectMock.mockResolvedValue(undefined);
	createProjectMock.mockResolvedValue(undefined);
	initializeProjectRepositoryMock.mockResolvedValue(undefined);
	clipboardWriteMock.mockResolvedValue(undefined);
	postMock.mockResolvedValue({
		data: {
			shellTerminal: {
				handleId: "shellterm-github",
				workingDir: "/tmp/auth",
				title: "Connect GitHub",
				createdAt: "2026-07-04T10:00:00Z",
			},
		},
		error: undefined,
	});
	deleteMock.mockResolvedValue({ error: undefined });
	useUiStore.setState({
		orchestratorReplacementErrors: {},
		orchestratorStartupErrors: {},
		provisioningProjectIds: new Set(),
		restartingProjectIds: new Set(),
		settingsModal: null,
	});
});

describe("global board first launch", () => {
	it("runs the lightweight requirements preflight while loading the board", async () => {
		respondWith([], []);
		renderBoard(<SessionsBoard />);

		await waitFor(() => {
			expect(getMock.mock.calls.some(([url]) => url === "/api/v1/projects")).toBe(true);
			expect(getMock.mock.calls.some(([url]) => url === "/api/v1/sessions")).toBe(true);
		});
		expect(await screen.findByText("New project")).toBeInTheDocument();
		expect(getMock.mock.calls.some(([url]) => url === "/api/v1/system/requirements")).toBe(true);
	});

	it("renders the board shell while the daemon is booting", async () => {
		respondWith([], []);
		lastQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		lastShell = {
			daemonStatus: { state: "starting" } as ShellContextValue["daemonStatus"],
			workspaceStartupState: "loading",
			cloneProject: cloneProjectMock,
			createProject: createProjectMock,
			initializeProjectRepository: initializeProjectRepositoryMock,
			openRemoteProjectSettings: vi.fn(),
		};
		render(
			<QueryClientProvider client={lastQueryClient}>
				<ShellProvider value={lastShell}>
					<SessionsBoard />
				</ShellProvider>
			</QueryClientProvider>,
		);

		expect(await screen.findByTestId("board")).toBeInTheDocument();
		expect(screen.getByTestId("daemon-startup-loader")).toBeInTheDocument();
	});

	it("shows the import chooser instead of empty columns when no projects exist", async () => {
		respondWith([], []);
		renderBoard(<SessionsBoard />);

		expect(await screen.findByText("New project")).toBeInTheDocument();
		expect(screen.getByText("How do you want to start?")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Import a repo" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open a workspace" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open a local folder" })).toBeInTheDocument();
		expect(columnCount()).toBe(0);
		// The welcome carries its own orientation — no dangling "Board" header.
		expect(screen.queryByText("Board")).not.toBeInTheDocument();
	});

	it("keeps GitHub sign-in user initiated when the board loads signed out", async () => {
		respondWith([], [], false);
		renderBoard(<StrictMode><SessionsBoard /></StrictMode>);

		expect(await screen.findByText("New project")).toBeInTheDocument();
		expect(screen.queryByTestId("github-auth-terminal")).not.toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalledWith("/api/v1/system/github-auth/terminal");
	});

	function failGitHubCheck() {
		respondWith([], [], false);
		const originalGet = getMock.getMockImplementation()!;
		getMock.mockImplementation(async (url: string) => {
			if (url === "/api/v1/shell-terminals") return { data: { shellTerminals: [] } };
			if (url === "/api/v1/system/github-auth") return { error: { code: "GITHUB_AUTH_CHECK_FAILED" } };
			return originalGet(url);
		});
	}

	it.each([false, true])("allows manual login after a failed GitHub check (previously missing CLI: %s)", async (wasMissing) => {
		function Login() {
			const login = useGitHubLogin();
			return <><GitHubLoginActions login={login} /><GitHubLoginTerminal login={login} /></>;
		}
		resetOnboardingTelemetryForTests();
		window.localStorage.removeItem("ao.telemetry.onboardingSteps");
		const steps = () => JSON.parse(window.localStorage.getItem("ao.telemetry.onboardingSteps") ?? "[]");
		failGitHubCheck();
		const client = new QueryClient();
		if (wasMissing) {
			client.setQueryData(githubAuthRequirementQueryOptions.queryKey, { id: "gh", satisfied: false });
		}
		render(<QueryClientProvider client={client}><Login /></QueryClientProvider>);
		const signIn = await screen.findByRole("button", { name: "Sign in" });
		expect(steps()).toEqual(["github_auth:viewed"]);
		expect(postMock).not.toHaveBeenCalled();
		await userEvent.click(signIn);
		await screen.findByTestId("github-auth-terminal");
		expect(postMock).toHaveBeenCalledExactlyOnceWith("/api/v1/system/github-auth/terminal");

		respondWith([], [], true);
		await userEvent.click(screen.getByRole("button", { name: "Check again" }));
		await waitFor(() => expect(screen.queryByTestId("github-auth-terminal")).not.toBeInTheDocument());
		expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
		expect(steps()).toEqual(["github_auth:viewed", "github_auth:completed"]);
		expect(postMock).toHaveBeenCalledTimes(1);
	});

	it("waits for confirmed sign-out before auto-login after a failed GitHub recheck", async () => {
		const client = new QueryClient();
		const { queryKey } = githubAuthRequirementQueryOptions;
		client.setQueryData(queryKey, { id: "github-auth", satisfied: false });
		failGitHubCheck();
		const { result } = renderHook(useGitHubLogin, {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(client.getQueryState(queryKey)?.status).toBe("error"));
		expect(result.current.terminal).toBeNull();
		expect(postMock).not.toHaveBeenCalled();

		respondWith([], [], false);
		await act(async () => { await client.refetchQueries({ queryKey }); });
		await waitFor(() => expect(result.current.terminal?.title).toBe("Connect GitHub"));
	});

	it("does not open GitHub sign-in when the initial auth check succeeds", async () => {
		respondWith([], []);
		renderBoard(<SessionsBoard />);

		expect(await screen.findByText("New project")).toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalledWith("/api/v1/system/github-auth/terminal");
	});

	describe("explicit GitHub setup", () => {
		it("starts sign-in once on user action and focuses the attached terminal", async () => {
			respondWith([], [], false);
			renderBoard(<StrictMode><GitHubSetupPanel onReady={vi.fn()} /></StrictMode>);

			expect(postMock).not.toHaveBeenCalled();
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await screen.findByTestId("github-auth-terminal");
			expect(postMock).toHaveBeenCalledExactlyOnceWith("/api/v1/system/github-auth/terminal");
			expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-focus-requested", "false");
			act(() => terminalPanePropsMock.mock.lastCall?.[0].onTerminalStateChange?.("attached"));
			expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-focus-requested", "true");
		});

		it("adopts a daemon-owned login after renderer state is lost", async () => {
			respondWith([], [], false);
			const originalGet = getMock.getMockImplementation()!;
			getMock.mockImplementation(async (url: string) => url === "/api/v1/shell-terminals"
				? { data: { shellTerminals: [{ handleId: "surviving-login", title: "Connect GitHub", workingDir: "/tmp/auth", createdAt: "2026-07-04T10:00:00Z" }] } }
				: originalGet(url));
			const first = renderBoard(<GitHubSetupPanel onReady={vi.fn()} />);
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await waitFor(() => expect(terminalPanePropsMock).toHaveBeenCalledWith(expect.objectContaining({ terminalTarget: expect.objectContaining({ handleId: "surviving-login" }) })));
			first.unmount();
			terminalPanePropsMock.mockClear();
			renderBoard(<GitHubSetupPanel onReady={vi.fn()} />);
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await waitFor(() => expect(terminalPanePropsMock).toHaveBeenCalledWith(expect.objectContaining({ terminalTarget: expect.objectContaining({ handleId: "surviving-login" }) })));
			expect(postMock).not.toHaveBeenCalled();
		});

		it("does not spawn when daemon terminal reconciliation fails", async () => {
			respondWith([], [], false);
			const originalGet = getMock.getMockImplementation()!;
			getMock.mockImplementation(async (url: string) => url === "/api/v1/shell-terminals"
				? { error: new Error("Terminal list unavailable") }
				: originalGet(url));
			renderBoard(<GitHubSetupPanel onReady={vi.fn()} />);
			// Keep the retry, without racing its default one-second delay against findByRole.
			lastQueryClient!.setQueryDefaults(shellTerminalsQueryKey, { retryDelay: 0 });
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("Terminal list unavailable");
			expect(getMock.mock.calls.filter(([url]) => url === "/api/v1/shell-terminals")).toHaveLength(2);
			expect(postMock).not.toHaveBeenCalled();
		});

		it("preserves the app-owned login across skipping setup and remounting", async () => {
			respondWith([], [], false);
			const onSkip = vi.fn();
			const view = renderBoard(<GitHubSetupPanel onReady={vi.fn()} onSkip={onSkip} />);
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await screen.findByTestId("github-auth-terminal");
			await userEvent.click(screen.getByRole("button", { name: "Continue without it" }));
			expect(onSkip).toHaveBeenCalledOnce();
			view.unmount();
			render(<QueryClientProvider client={lastQueryClient!}><ShellProvider value={lastShell!}><GitHubSetupPanel onReady={vi.fn()} /></ShellProvider></QueryClientProvider>);
			await screen.findByTestId("github-auth-terminal");
			expect(postMock).toHaveBeenCalledOnce();
			expect(deleteMock).not.toHaveBeenCalled();
		});

		it("retains the login handle when retry cannot close its PTY", async () => {
			respondWith([], [], false);
			renderBoard(<GitHubSetupPanel onReady={vi.fn()} />);
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await screen.findByTestId("github-auth-terminal");
			act(() => terminalPanePropsMock.mock.lastCall?.[0].onTerminalStateChange?.("exited"));
			deleteMock.mockResolvedValue({ error: new Error("Close failed") });
			await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
			await waitFor(() => {
				expect(deleteMock).toHaveBeenCalledOnce();
				expect(lastQueryClient!.isMutating()).toBe(0);
			});
			expect(screen.getByTestId("github-auth-terminal")).toBeInTheDocument();
			expect(postMock).toHaveBeenCalledOnce();
		});

		it("retains the login handle when cleanup after sign-in fails", async () => {
			respondWith([], [], false);
			const onReady = vi.fn();
			renderBoard(<GitHubSetupPanel onReady={onReady} />);
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await screen.findByTestId("github-auth-terminal");
			deleteMock.mockResolvedValue({ error: new Error("Close failed") });
			respondWith([], [], true);
			await act(async () => { await lastQueryClient!.invalidateQueries({ queryKey: ["github-auth-requirement"] }); });
			await waitFor(() => {
				expect(deleteMock).toHaveBeenCalledOnce();
				expect(lastQueryClient!.isMutating()).toBe(0);
			});
			expect(onReady).toHaveBeenCalledOnce();
			expect(screen.getByTestId("github-auth-terminal")).toBeInTheDocument();
			expect(postMock).toHaveBeenCalledOnce();
		});

		it("retries an exited login after closing its previous terminal", async () => {
			respondWith([], [], false);
			renderBoard(<GitHubSetupPanel onReady={vi.fn()} />);
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await screen.findByTestId("github-auth-terminal");
			act(() => terminalPanePropsMock.mock.lastCall?.[0].onTerminalStateChange?.("attached"));
			act(() => terminalPanePropsMock.mock.lastCall?.[0].onTerminalStateChange?.("exited"));
			await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
			await waitFor(() => expect(deleteMock).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", { params: { path: { handleId: "shellterm-github" } } }));
			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
			act(() => terminalPanePropsMock.mock.lastCall?.[0].onTerminalStateChange?.("attached"));
			expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-focus-requested", "true");
		});

		it("keeps explicit sign-in available when GitHub CLI readiness is unknown", async () => {
			respondWith([], [], false, null);
			renderBoard(<GitHubSetupPanel onReady={vi.fn()} />);
			expect(postMock).not.toHaveBeenCalled();
			expect(screen.queryByRole("button", { name: "Get GitHub CLI" })).not.toBeInTheDocument();
			await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
			await screen.findByTestId("github-auth-terminal");
			act(() => terminalPanePropsMock.mock.lastCall?.[0].onTerminalStateChange?.("attached"));
			expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-focus-requested", "true");
		});
	});

	it("opens the native folder picker from the Project card", async () => {
		respondWith([], []);
		chooseDirectoryMock.mockResolvedValue(null);
		renderBoard(<SessionsBoard />);

		await userEvent.click(await screen.findByRole("button", { name: "Open a local folder" }));
		expect(chooseDirectoryMock).toHaveBeenCalledTimes(1);
		expect(chooseDirectoryMock).toHaveBeenCalledWith("Choose a project repository");
	});

	it("opens the native folder picker from the Workspace card", async () => {
		respondWith([], []);
		chooseDirectoryMock.mockResolvedValue(null);
		renderBoard(<SessionsBoard />);

		await userEvent.click(await screen.findByRole("button", { name: "Open a workspace" }));
		expect(chooseDirectoryMock).toHaveBeenCalledTimes(1);
		expect(chooseDirectoryMock).toHaveBeenCalledWith("Choose a workspace folder");
	});

	it("shows a visible error when the folder picker fails", async () => {
		respondWith([], []);
		chooseDirectoryMock.mockRejectedValue(new Error("dialog unavailable"));
		renderBoard(<SessionsBoard />);

		await userEvent.click(await screen.findByRole("button", { name: "Open a local folder" }));
		const messages = await screen.findAllByText("dialog unavailable");
		expect(messages.some((el) => !el.classList.contains("sr-only"))).toBe(true);
	});

	it("keeps the columns once a project exists", async () => {
		respondWith([project], [workerSession]);
		renderBoard(<SessionsBoard />);

		expect(await screen.findByText("fix the bug")).toBeInTheDocument();
		expect(screen.queryByText("New project")).not.toBeInTheDocument();
		expect(columnCount()).toBe(BOARD_LANES);
	});

	it("keeps populated columns visible after the daemon reports a startup failure", async () => {
		respondWith([project], [workerSession]);
		lastQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		lastShell = {
			daemonStatus: { state: "stopped", code: "exited" } as ShellContextValue["daemonStatus"],
			workspaceStartupState: "loading",
			cloneProject: cloneProjectMock,
			createProject: createProjectMock,
			initializeProjectRepository: initializeProjectRepositoryMock,
			openRemoteProjectSettings: vi.fn(),
		};
		render(
			<QueryClientProvider client={lastQueryClient}>
				<ShellProvider value={lastShell}>
					<SessionsBoard />
				</ShellProvider>
			</QueryClientProvider>,
		);

		expect(await screen.findByText("fix the bug")).toBeInTheDocument();
		expect(screen.queryByTestId("daemon-startup-loader")).not.toBeInTheDocument();
		expect(columnCount()).toBe(BOARD_LANES);
	});
});

describe("project board with no sessions", () => {
	it("shows the task invitation instead of empty columns", async () => {
		respondWith([project], []);
		renderBoard(<SessionsBoard projectId="proj-1" />);

		expect(await screen.findByText("No tasks yet")).toBeInTheDocument();
		// Both launchers remain reachable from the empty-state invitation.
		expect(screen.getAllByRole("button", { name: "Spawn orchestrator agent" }).length).toBeGreaterThan(0);
		expect(screen.getAllByRole("button", { name: "New task" }).length).toBeGreaterThan(0);
		expect(screen.queryByText("New project")).not.toBeInTheDocument();
		expect(columnCount()).toBe(0);
	});

	it("surfaces the daemon error when spawning the orchestrator fails", async () => {
		respondWith([project], []);
		spawnOrchestratorMock.mockRejectedValue(new Error("branch is already checked out in another worktree"));
		renderBoard(<SessionsBoard projectId="proj-1" />);

		await screen.findByText("No tasks yet");
		const [spawnButton] = screen.getAllByRole("button", { name: "Spawn orchestrator agent" });
		await userEvent.click(spawnButton);

		expect(await screen.findByText(/branch is already checked out/)).toBeInTheDocument();
	});

	it("offers an explicit Terminal UI fallback when Chat preflight fails", async () => {
		respondWith([project], []);
		const preflightError = Object.assign(new Error("Claude Code is unavailable"), {
			code: "CHAT_DRIVER_UNAVAILABLE",
		});
		spawnOrchestratorMock.mockRejectedValueOnce(preflightError).mockResolvedValueOnce("proj-1-orchestrator");
		renderBoard(<SessionsBoard projectId="proj-1" />);

		await screen.findByText("No tasks yet");
		const [spawnButton] = screen.getAllByRole("button", { name: "Spawn orchestrator agent" });
		await userEvent.click(spawnButton);
		await userEvent.click(await screen.findByRole("button", { name: "Create as Terminal UI" }));

		expect(spawnOrchestratorMock).toHaveBeenNthCalledWith(1, "proj-1", "board", false, undefined);
		expect(spawnOrchestratorMock).toHaveBeenNthCalledWith(2, "proj-1", "board", false, "tui");
	});

	it("starts the orchestrator of a project with no orchestrator agent instead of opening settings", async () => {
		const unconfiguredProject = { ...project, orchestratorAgent: undefined };
		respondWith([unconfiguredProject], []);
		renderBoard(<SessionsBoard projectId="proj-1" />);

		await screen.findByText("No tasks yet");
		const [spawnButton] = screen.getAllByRole("button", { name: "Spawn orchestrator agent" });
		await userEvent.click(spawnButton);

		await waitFor(() => expect(spawnOrchestratorMock).toHaveBeenCalledWith("proj-1", "board", false, undefined));
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("shows the project creation startup error after navigating to the project board", async () => {
		respondWith([project], []);
		useUiStore
			.getState()
			.setOrchestratorStartupError(
				"proj-1",
				"Project added, but orchestrator did not start: branch is already checked out in another worktree",
			);
		renderBoard(<SessionsBoard projectId="proj-1" />);

		// The header copy yields to the center invitation once the empty board resolves.
		await screen.findByTestId("project-board-empty");
		expect(await screen.findByText(/Project added, but orchestrator did not start/)).toBeInTheDocument();
		expect(screen.getByText(/branch is already checked out/)).toBeInTheDocument();
	});

	it("shows the starting orchestrator chat in place of the board while it starts in the background", async () => {
		respondWith([project], []);
		useUiStore.getState().setProjectProvisioning("proj-1", true);
		renderBoard(<SessionsBoard projectId="proj-1" />);

		expect(await screen.findByLabelText("Message the agent")).toBeInTheDocument();
		expect(screen.getByLabelText("Message the agent").closest("form")).toHaveAttribute("data-starting", "true");
		expect(screen.queryByTestId("board")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Spawn orchestrator agent" })).not.toBeInTheDocument();
		act(() => useUiStore.getState().setProjectProvisioning("proj-1", false));
		expect(await screen.findByTestId("project-board-empty")).toBeInTheDocument();
		expect(screen.queryByLabelText("Message the agent")).not.toBeInTheDocument();
	});

	it("clears the project creation startup error when retrying orchestrator spawn", async () => {
		respondWith([project], []);
		useUiStore
			.getState()
			.setOrchestratorStartupError(
				"proj-1",
				"Project added, but orchestrator did not start: branch is already checked out in another worktree",
			);
		spawnOrchestratorMock.mockResolvedValue("proj-1-orchestrator");
		renderBoard(<SessionsBoard projectId="proj-1" />);

		await screen.findByText(/Project added, but orchestrator did not start/);
		const [spawnButton] = screen.getAllByRole("button", { name: "Spawn orchestrator agent" });
		await userEvent.click(spawnButton);

		await waitFor(() =>
			expect(screen.queryByText(/Project added, but orchestrator did not start/)).not.toBeInTheDocument(),
		);
		expect(useUiStore.getState().orchestratorStartupErrors["proj-1"]).toBeUndefined();
	});

	it("clears a project creation startup error when switching projects", async () => {
		const otherProject: Project = { id: "proj-2", name: "other-app", path: "/repo/other-app" };
		respondWith([project, otherProject], []);
		useUiStore
			.getState()
			.setOrchestratorStartupError(
				"proj-1",
				"Project added, but orchestrator did not start: branch is already checked out in another worktree",
			);
		const { rerender } = renderBoard(<SessionsBoard projectId="proj-1" />);

		await screen.findByText(/Project added, but orchestrator did not start/);
		rerender(
			<QueryClientProvider client={lastQueryClient!}>
				<ShellProvider value={lastShell!}>
					<SessionsBoard projectId="proj-2" />
				</ShellProvider>
			</QueryClientProvider>,
		);

		await screen.findByText("No tasks yet");
		await waitFor(() => expect(useUiStore.getState().orchestratorStartupErrors["proj-1"]).toBeUndefined());
		expect(screen.queryByText(/Project added, but orchestrator did not start/)).not.toBeInTheDocument();
	});

	it("clears a project creation startup error once an orchestrator exists", async () => {
		respondWith([project], [orchestratorSession]);
		useUiStore
			.getState()
			.setOrchestratorStartupError(
				"proj-1",
				"Project added, but orchestrator did not start: branch is already checked out in another worktree",
			);
		renderBoard(<SessionsBoard projectId="proj-1" />);

		await screen.findByText("No tasks yet");
		await waitFor(() => expect(useUiStore.getState().orchestratorStartupErrors["proj-1"]).toBeUndefined());
		expect(screen.queryByText(/Project added, but orchestrator did not start/)).not.toBeInTheDocument();
	});

	it("clears a stale spawn error when switching projects", async () => {
		const otherProject: Project = { id: "proj-2", name: "other-app", path: "/repo/other-app" };
		respondWith([project, otherProject], []);
		spawnOrchestratorMock.mockRejectedValue(new Error("branch is already checked out in another worktree"));
		const { rerender } = renderBoard(<SessionsBoard projectId="proj-1" />);

		await screen.findByText("No tasks yet");
		const [spawnButton] = screen.getAllByRole("button", { name: "Spawn orchestrator agent" });
		await userEvent.click(spawnButton);
		await screen.findByText(/branch is already checked out/);

		rerender(
			<QueryClientProvider client={lastQueryClient!}>
				<ShellProvider value={lastShell!}>
					<SessionsBoard projectId="proj-2" />
				</ShellProvider>
			</QueryClientProvider>,
		);
		await screen.findByText("No tasks yet");
		expect(screen.queryByText(/branch is already checked out/)).not.toBeInTheDocument();
	});

	it("keeps the columns once the project has a session", async () => {
		respondWith([project], [workerSession]);
		renderBoard(<SessionsBoard projectId="proj-1" />);

		expect(await screen.findByText("fix the bug")).toBeInTheDocument();
		expect(screen.queryByText("No tasks yet")).not.toBeInTheDocument();
		expect(columnCount()).toBe(BOARD_LANES);
	});
});

// Mount the actual header and board together. Separate component tests cannot
// catch divergent emptiness decisions or independent in-flight launch state.
describe("shared project board actions", () => {
	function board(projectId = "proj-1") {
		paramsMock.projectId = projectId;
		return <SessionsBoard projectId={projectId} />;
	}

	function updateWorkers(sessions: WorkspaceSummary["sessions"]) {
		act(() => lastQueryClient!.setQueryData<WorkspaceSummary[]>(workspaceQueryKey, (workspaces) =>
			workspaces?.map((workspace) => workspace.id === "proj-1" ? { ...workspace, sessions } : workspace),
		));
	}

	it("keeps header action styling consistent as the center invitation appears and disappears", async () => {
		respondWith([project], []);
		renderBoard(board());
		const empty = await screen.findByTestId("project-board-empty");
		const headerTask = screen.getAllByRole("button", { name: "New task" }).find((button) => !empty.contains(button))!;
		const headerOrchestrator = screen.getAllByRole("button", { name: "Spawn orchestrator agent" }).find((button) => !empty.contains(button))!;
		expect(headerTask).toHaveClass("[--button-color:var(--primary)]");
		expect(headerOrchestrator).toHaveClass("before:bg-interactive-hover");
		expect(headerTask).toHaveAttribute("data-priority", "primary");
		expect(headerTask.querySelector("[data-compact-label]")).not.toBeNull();
		expect(within(empty).getByRole("button", { name: "Spawn orchestrator agent" })).toHaveClass("[--button-color:var(--primary)]");
		expect(within(empty).getByRole("button", { name: "New task" })).toHaveClass("[--button-color:var(--secondary)]");

		for (const button of screen.getAllByRole("button", { name: "New task" })) {
			useUiStore.setState({ newTaskRequest: null });
			await userEvent.click(button);
			expect(useUiStore.getState().newTaskRequest?.projectId).toBe("proj-1");
		}

		const worker: WorkspaceSummary["sessions"][number] = {
			id: "worker-1", workspaceId: "proj-1", workspaceName: "my-app", title: "First task",
			provider: "claude-code", kind: "worker", status: "working", updatedAt: "2026-07-04T10:00:00Z", prs: [],
		};
		for (const session of [worker, { ...worker, status: "terminated" as const, isTerminated: true }]) {
			updateWorkers([session]);
			await waitFor(() => expect(screen.queryByTestId("project-board-empty")).not.toBeInTheDocument());
			expect(screen.getByRole("button", { name: "New task" })).toHaveClass("[--button-color:var(--primary)]");
			expect(screen.getByRole("button", { name: "Spawn orchestrator agent" })).toHaveClass("before:bg-interactive-hover");
		}
		updateWorkers([]);
		await screen.findByTestId("project-board-empty");
		expect(headerTask).toHaveClass("[--button-color:var(--primary)]");
	});

	it("shows the starting chat while a request is pending, then restores the board with Terminal UI recovery", async () => {
		respondWith([project], []);
		let rejectSpawn!: (error: Error) => void;
		spawnOrchestratorMock.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { rejectSpawn = reject; }));
		spawnOrchestratorMock.mockResolvedValueOnce("orch-retry");
		renderBoard(board());
		await screen.findByTestId("project-board-empty");
		const buttons = screen.getAllByRole("button", { name: "Spawn orchestrator agent" });
		expect(buttons).toHaveLength(2);
		act(() => { buttons[0].click(); buttons[1].click(); });
		await waitFor(() => expect(spawnOrchestratorMock).toHaveBeenCalledTimes(1));
		expect(await screen.findByLabelText("Message the agent")).toBeInTheDocument();
		// The header actions live inside the board, so they leave with it.
		expect(screen.queryByRole("button", { name: "Spawn orchestrator agent" })).not.toBeInTheDocument();
		act(() => rejectSpawn(Object.assign(new Error("Chat driver unavailable"), { code: "CHAT_DRIVER_UNAVAILABLE" })));
		expect(await screen.findByText("Chat driver unavailable")).toBeInTheDocument();
		for (const button of screen.getAllByRole("button", { name: "Spawn orchestrator agent" })) expect(button).toBeEnabled();
		await userEvent.click(await screen.findByRole("button", { name: "Create as Terminal UI" }));
		await waitFor(() => expect(spawnOrchestratorMock).toHaveBeenCalledTimes(2));
		expect(spawnOrchestratorMock).toHaveBeenLastCalledWith("proj-1", "board", false, "tui");
		await waitFor(() => expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "proj-1", sessionId: "orch-retry" },
		}));
	});

	it.each(["success", "failure"])("keeps a late %s scoped to its original project", async (outcome) => {
		respondWith([project, { ...project, id: "proj-2", name: "other-app" }], []);
		let resolveSpawn!: (id: string) => void;
		let rejectSpawn!: (error: Error) => void;
		spawnOrchestratorMock.mockImplementationOnce(() => new Promise<string>((resolve, reject) => {
			resolveSpawn = resolve; rejectSpawn = reject;
		}));
		const view = renderBoard(board());
		await screen.findByTestId("project-board-empty");
		await userEvent.click(screen.getAllByRole("button", { name: "Spawn orchestrator agent" })[0]);
		await waitFor(() => expect(spawnOrchestratorMock).toHaveBeenCalledTimes(1));
		expect(await screen.findByLabelText("Message the agent")).toBeInTheDocument();
		view.rerender(<QueryClientProvider client={lastQueryClient!}><ShellProvider value={lastShell!}>{board("proj-2")}</ShellProvider></QueryClientProvider>);
		await waitFor(() => {
			for (const button of screen.getAllByRole("button", { name: "Spawn orchestrator agent" })) expect(button).toBeEnabled();
		});
		act(() => outcome === "success" ? resolveSpawn("old-project-orchestrator") : rejectSpawn(new Error("Old project failed")));
		await waitFor(() => expect(lastQueryClient!.isMutating()).toBe(0));
		expect(navigateMock).not.toHaveBeenCalled();
		expect(screen.queryByText("Old project failed")).not.toBeInTheDocument();
	});

	it.each(["loading", "error", "missing"])("does not demote header actions for a %s project", async (state) => {
		if (state === "loading") getMock.mockImplementation(() => new Promise(() => undefined));
		else if (state === "error") getMock.mockResolvedValue({ error: new Error("Offline") });
		else respondWith([], []);
		renderBoard(board());
		if (state === "missing") await waitFor(() => expect(lastQueryClient!.getQueryState(workspaceQueryKey)?.status).toBe("success"));
		expect(screen.queryByTestId("project-board-empty")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "New task" })).toHaveClass("[--button-color:var(--primary)]");
		expect(screen.getByRole("button", { name: "Spawn orchestrator agent" })).toHaveClass("before:bg-interactive-hover");
	});
});
