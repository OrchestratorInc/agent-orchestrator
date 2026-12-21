import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "../lib/bridge";
import {
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";

vi.mock("../components/NotificationCenter", () => ({ NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));

const routeMocks = vi.hoisted(() => ({
	createProjectFlowProps: null as null | {
		firstRunClone?: boolean;
		onFirstRunDismiss?: (action?: "local_folder" | "standalone" | "dismissed") => void;
		onFirstRunProgress?: () => void;
		onCreateProject?: (input: never) => Promise<void>;
		existingProjectPaths?: readonly string[];
		onOpenExistingProject?: (path: string) => void | Promise<void>;
		sourceSignal?: { source: string; nonce: number } | null;
	},
	navigate: vi.fn(),
	workspaces: [] as WorkspaceSummary[],
	requirements: [] as Array<{ id: string; label: string; satisfied: boolean; required: boolean; detail: string }>,
	authRequirement: undefined as { id: string; label: string; satisfied: boolean; required: boolean; detail: string } | undefined,
	startGitHubAuth: vi.fn(),
	markAutoLoginOffered: vi.fn(),
	closeTerminal: vi.fn(),
	createProject: vi.fn(),
	cloudEnabled: false,
	captureRendererEvent: vi.fn().mockResolvedValue(true),
}));

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: routeMocks.captureRendererEvent }));
// The quiet-cloud reminder reads the org's billing; its own tests cover it (components/nudges).
vi.mock("../components/nudges/Nudges", () => ({ ReengageNudge: () => null }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => routeMocks.navigate,
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: routeMocks.workspaces, isSuccess: true }),
}));

vi.mock("../hooks/useCloudGate", () => ({
	useCloudGate: () => ({ cloudEnabled: routeMocks.cloudEnabled }),
}));

vi.mock("../hooks/useSystemRequirementsGate", () => ({
	useSystemRequirementsGate: () => ({ blocked: false, requirements: routeMocks.requirements, query: { refetch: vi.fn() } }),
	useGitHubAuthRequirement: () => ({ data: routeMocks.authRequirement, isFetching: false, refetch: vi.fn() }),
	useGitHubAuthAutoLoginOffered: () => ({ offered: false, markOffered: routeMocks.markAutoLoginOffered }),
	useGitHubAuthTerminal: () => ({ data: null, clear: vi.fn() }),
	useStartGitHubAuthTerminal: () => ({ mutate: routeMocks.startGitHubAuth, isPending: false, isError: false }),
}));

// No agent is signed in here, so Home shows no chat-import card.
vi.mock("../hooks/useAgentReadinessQuery", () => ({
	useEnsureAgentReadiness: () => true,
	useAgentReadinessQuery: () => ({ data: undefined }),
}));

vi.mock("../hooks/useShellTerminals", () => ({
	useCloseShellTerminal: () => ({ mutate: routeMocks.closeTerminal }),
}));

vi.mock("../lib/shell-context", () => ({
	useShell: () => ({
		daemonStatus: { state: "ready" },
		workspaceStartupState: "ready",
		cloneProject: vi.fn(),
		createProject: routeMocks.createProject,
		initializeProjectRepository: vi.fn(),
	}),
	useShellMaybe: () => ({ daemonStatus: { state: "ready" } }),
}));

vi.mock("../components/CreateProjectFlow", () => ({
	CreateProjectFlow: (props: NonNullable<typeof routeMocks.createProjectFlowProps>) => {
		routeMocks.createProjectFlowProps = props;
		return null;
	},
}));

import { HomePage } from "../components/HomePage";

const standaloneSession = (overrides: Partial<WorkspaceSession>): WorkspaceSession => ({
	id: "standalone-1",
	workspaceId: STANDALONE_WORKSPACE_ID,
	workspaceName: "Scratchpad",
	title: "Ad hoc task",
	provider: "codex",
	kind: "worker",
	status: "idle",
	updatedAt: "2026-06-15T00:00:00Z",
	prs: [],
	...overrides,
});

beforeEach(() => {
	vi.restoreAllMocks();
	useUiStore.setState({ developerMode: false, newTaskRequest: null });
	routeMocks.navigate.mockReset();
	routeMocks.workspaces = [];
	routeMocks.createProjectFlowProps = null;
	routeMocks.requirements = [];
	routeMocks.authRequirement = undefined;
	routeMocks.startGitHubAuth.mockReset();
	routeMocks.markAutoLoginOffered.mockReset();
	routeMocks.closeTerminal.mockReset();
	routeMocks.createProject.mockReset().mockResolvedValue(undefined);
	routeMocks.cloudEnabled = false;
	routeMocks.captureRendererEvent.mockClear();
	vi.spyOn(aoBridge.appState, "getExperimentCohort").mockResolvedValue(0);
	vi.spyOn(aoBridge.appState, "claimFirstRunExperimentExposure").mockResolvedValue(true);
});

describe("shell index route", () => {
	it("shows the home actions when no projects exist", () => {
		render(<HomePage />);

		expect(screen.getByText("Get started")).toBeInTheDocument();
		expect(screen.queryByText("Jump back right in")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Import a repo" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open a local folder" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open a workspace" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Start a standalone agent" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "New cloud project" })).not.toBeInTheDocument();
		expect(routeMocks.navigate).not.toHaveBeenCalled();
	});

	it("opens the clone flow from the empty home page", () => {
		render(<HomePage />);

		fireEvent.click(screen.getByRole("button", { name: "Import a repo" }));
		expect(routeMocks.createProjectFlowProps?.sourceSignal?.source).toBe("clone");
	});

	// Cloud is on for everyone: Developer Mode does not decide it.
	it.each([{ developerMode: false }, { developerMode: true }])("swaps standalone for cloud project creation whenever Cloud is on: %j", ({ developerMode }) => {
		useUiStore.setState({ developerMode });
		routeMocks.cloudEnabled = true;
		render(<HomePage />);

		fireEvent.click(screen.getByRole("button", { name: "New cloud project" }));
		expect(routeMocks.createProjectFlowProps?.sourceSignal?.source).toBe("cloud");
		expect(screen.queryByRole("button", { name: "Start a standalone agent" })).not.toBeInTheDocument();
	});

	it.each([{ developerMode: false }, { developerMode: true }])("keeps standalone creation while Cloud is off: %j", ({ developerMode }) => {
		useUiStore.setState({ developerMode });
		routeMocks.cloudEnabled = false;
		render(<HomePage />);

		fireEvent.click(screen.getByRole("button", { name: "Start a standalone agent" }));
		expect(routeMocks.navigate).toHaveBeenCalledWith({
			to: "/new",
			search: { project: undefined, host: undefined, report: undefined },
			replace: false,
		});
		expect(screen.queryByRole("button", { name: "New cloud project" })).not.toBeInTheDocument();
	});

	it("shows cloud creation when standalone sessions exist without a registered project", () => {
		routeMocks.cloudEnabled = true;
		routeMocks.workspaces = [{
			id: STANDALONE_WORKSPACE_ID,
			name: "Scratchpad",
			kind: STANDALONE_PROJECT_KIND,
			path: "Not attached to a project",
			sessions: [standaloneSession({})],
		}];
		render(<HomePage />);

		fireEvent.click(screen.getByRole("button", { name: "New cloud project" }));
		expect(routeMocks.createProjectFlowProps?.sourceSignal?.source).toBe("cloud");
	});

	it("renders the home page instead of redirecting to a scratch board when projects exist", async () => {
		useUiStore.setState({ developerMode: true });
		routeMocks.cloudEnabled = true;
		routeMocks.workspaces = [
			{
				id: "scratch",
				name: "Scratch",
				kind: "scratch",
				path: "/home/me/.ao/scratch/default",
				sessions: [],
			},
		];

		render(<HomePage />);

		expect(screen.getByText("Jump back right in")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "New cloud project" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start a standalone agent" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Connect mobile" })).not.toBeInTheDocument();
		expect(routeMocks.navigate).not.toHaveBeenCalled();
	});

	it("opens a project from the recent-project list", async () => {
		routeMocks.workspaces = [
			{ id: "scratch", name: "Scratch", kind: "scratch", path: "/scratch", sessions: [] },
			{ id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", sessions: [] },
		];

		render(<HomePage />);

		fireEvent.click(screen.getByRole("button", { name: /Project One/ }));
		expect(routeMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId",
			params: { projectId: "proj-1" },
		});
	});

	it("keeps the Scratchpad out of recent projects and the heading count", () => {
		routeMocks.workspaces = [
			{
				id: STANDALONE_WORKSPACE_ID,
				name: "Scratchpad",
				kind: STANDALONE_PROJECT_KIND,
				path: "Not attached to a project",
				sessions: [standaloneSession({ status: "terminated", isTerminated: true })],
			},
		];

		render(<HomePage />);

		expect(screen.getByText("Get started")).toBeInTheDocument();
		expect(screen.queryByText("Jump back right in")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Scratchpad/ })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Start a standalone agent" })).toBeInTheDocument();
	});

	it("lists real projects without the Scratchpad", () => {
		routeMocks.workspaces = [
			{
				id: STANDALONE_WORKSPACE_ID,
				name: "Scratchpad",
				kind: STANDALONE_PROJECT_KIND,
				path: "Not attached to a project",
				sessions: [standaloneSession({})],
			},
			{ id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", sessions: [] },
		];

		render(<HomePage />);

		expect(screen.queryByText("Get started")).not.toBeInTheDocument();
		expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Jump back right in"]);
		expect(screen.getByRole("button", { name: /Project One/ })).toBeInTheDocument();
		expect(screen.queryByText("/repo/project-one")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Scratchpad/ })).not.toBeInTheDocument();
	});

	it("opens an already registered path from the import flow", async () => {
		routeMocks.workspaces = [
			{ id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", sessions: [] },
		];

		render(<HomePage />);

		expect(routeMocks.createProjectFlowProps?.existingProjectPaths).toEqual(["/repo/project-one"]);
		await act(async () => routeMocks.createProjectFlowProps?.onOpenExistingProject?.("/repo/project-one"));
		expect(routeMocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId",
			params: { projectId: "proj-1" },
		});
	});

	it("shows only the first three projects", () => {
		routeMocks.workspaces = [
			{ id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", sessions: [] },
			{ id: "proj-2", name: "Project Two", kind: "single_repo", path: "/repo/project-two", sessions: [] },
			{ id: "proj-3", name: "Project Three", kind: "single_repo", path: "/repo/project-three", sessions: [] },
			{ id: "proj-4", name: "Project Four", kind: "single_repo", path: "/repo/project-four", sessions: [] },
		];

		render(<HomePage />);

		expect(screen.getByRole("button", { name: /Project One/ })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Project Three/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Project Four/ })).not.toBeInTheDocument();
	});
});
