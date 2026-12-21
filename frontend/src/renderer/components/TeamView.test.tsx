import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { TeamView, type TeamState } from "./TeamView";

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), navigate: vi.fn(), search: {} as Record<string, string> }));
vi.mock("../lib/api-client", () => ({
	apiClient: { GET: mocks.get, POST: mocks.post },
	apiErrorMessage: (error: { message: string }) => error.message,
}));
vi.mock("@tanstack/react-router", () => ({
	useSearch: () => mocks.search,
	useNavigate: () => mocks.navigate,
	Link: ({ children, params }: { children: ReactNode; params?: { projectId: string; sessionId: string } }) => (
		<a href={params ? `/projects/${params.projectId}/sessions/${params.sessionId}` : "#"}>{children}</a>
	),
}));
vi.mock("./PageTopbar", () => ({
	PageTopbar: ({ lead }: { lead: ReactNode }) => <header>{lead}</header>,
	PageTopbarTitle: ({ children }: { children: ReactNode }) => <h1>{children}</h1>,
}));

const initial: TeamState = {
	enabled: true,
	roles: [
		{
			id: "orchestrator",
			tier: "orchestrator",
			instructions: "Sign off missions",
		},
		{ id: "chief", tier: "chief", instructions: "Drive workers" },
		{ id: "worker", tier: "worker", instructions: "Implement tasks" },
		{
			id: "planner",
			tier: "planner",
			instructions: "Plan missions with the user",
		},
	],
	agents: [
		{
			id: "orch",
			tier: "orchestrator",
			role: "orchestrator",
			parent: null,
			provider: "codex",
			enabled: 1,
			session_id: null,
			launch_error: null,
			revision: 1,
		},
		{
			id: "chief-one",
			tier: "chief",
			role: "chief",
			parent: "orch",
			provider: "codex",
			enabled: 1,
			session_id: null,
			launch_error: null,
			revision: 1,
		},
	],
	missions: [],
	drafts: [],
	tasks: [],
	messages: [],
	pending: {},
};

function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<TeamView />
		</QueryClientProvider>,
	);
}

async function openMenuItem(name: string) {
	fireEvent.keyDown(await screen.findByRole("button", { name: "More team actions" }), { key: "Enter" });
	fireEvent.click(await screen.findByRole("menuitem", { name }));
}

function serve(state: TeamState) {
	mocks.get.mockImplementation(async (path: string) =>
		path === "/api/v1/projects"
			? { data: { projects: [{ id: "project", name: "My project" }] } }
			: { data: { result: structuredClone(state) } },
	);
}

function plannedState(): TeamState {
	const state = structuredClone(initial);
	state.agents.push({
		...state.agents[0],
		id: "project-planner",
		tier: "planner",
		role: "planner",
		session_id: "project-4",
	});
	state.drafts.push({
		id: "csv-export",
		planner: "project-planner",
		chief: "chief-one",
		supervisor: "chief-one",
		workers: ["worker-one"],
		objective: "Export filtered reports",
		criteria: "Filters preserved",
		plan: "Inspect, implement, test",
		status: "draft",
		revision: 7,
		mission: null,
	});
	return state;
}

beforeEach(() => {
	mocks.search = {};
	mocks.get.mockReset();
	mocks.post.mockReset();
	mocks.get.mockImplementation(async (path: string) =>
		path === "/api/v1/projects"
			? { data: { projects: [{ id: "project", name: "My project" }] } }
			: { data: { result: structuredClone(initial) } },
	);
	mocks.post.mockResolvedValue({ data: { result: {} } });
});
afterEach(cleanup);

describe("project teams", () => {
	it("saves the selected supervisor and named workers in a mission spec", async () => {
		const state = structuredClone(initial);
		for (const id of ["worker-b", "worker-c"]) state.agents.push({ ...state.agents[1], id, tier: "worker", role: "worker", parent: "chief-one" });
		serve(state);
		mount();
		await openMenuItem("Define mission");
		fireEvent.change(screen.getByLabelText("Responsible supervisor"), { target: { value: "chief-one" } });
		fireEvent.change(screen.getByLabelText("Mission title"), { target: { value: "staffed-export" } });
		fireEvent.change(screen.getByLabelText("Objective"), { target: { value: "Export reports" } });
		fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "Verified" } });
		fireEvent.click(screen.getByRole("checkbox", { name: /worker-b/ }));
		fireEvent.click(screen.getByRole("checkbox", { name: /worker-c/ }));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
			params: { path: { projectId: "project" } }, body: { operation: "mission-create", arguments: {
				mission: "staffed-export", supervisor: "chief-one", objective: "Export reports", criteria: "Verified", workers: ["worker-b", "worker-c"],
			} },
		}));
	});

	it("requires a worker roster before releasing a complete planning draft", async () => {
		const state = plannedState(); state.drafts[0].workers = [];
		serve(state); mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Planning" }));
		expect(screen.getByRole("button", { name: "Release mission csv-export" })).toBeDisabled();
		expect(screen.getByText("Assigned workers: Unassigned")).toBeInTheDocument();
	});

	it("offers only the selected mission's staffed workers when assigning a task", async () => {
		const state = structuredClone(initial);
		for (const [id, worker] of [["first", "worker-b"], ["second", "worker-c"]]) state.missions.push({ id, chief: "chief-one", supervisor: "chief-one", workers: [worker], orchestrator: "orch", objective: "Deliver", criteria: "Verify", status: "active", revision: 1, result: null, evidence: null, review: null });
		serve(state); mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		fireEvent.click(screen.getByRole("button", { name: "Assign worker task" }));
		expect(screen.getByLabelText("Worker")).toHaveValue("worker-b");
		fireEvent.change(screen.getByLabelText("Mission"), { target: { value: "second" } });
		expect(screen.getByLabelText("Worker")).toHaveValue("worker-c");
		expect(within(screen.getByLabelText("Worker")).queryByRole("option", { name: "worker-b" })).not.toBeInTheDocument();
	});

	it("revises a mission roster with its current revision and preserves a conflicting edit", async () => {
		const state = plannedState();
		for (const id of ["worker-b", "worker-c"]) state.agents.push({ ...state.agents[1], id, tier: "worker", role: "worker", parent: "chief-one" });
		state.missions.push({ id: "staffed", chief: "chief-one", supervisor: "chief-one", workers: ["worker-b"], orchestrator: "orch", objective: "Deliver", criteria: "Verified", status: "active", revision: 4, result: null, evidence: null, review: null });
		serve(state); mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		fireEvent.click(screen.getByRole("button", { name: "Edit staffing for staffed" }));
		fireEvent.click(screen.getByRole("checkbox", { name: /worker-c/ }));
		mocks.post.mockResolvedValue({ error: { message: "Mission changed" } });
		fireEvent.click(screen.getByRole("button", { name: "Save staffing" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Mission changed");
		expect(screen.getByRole("checkbox", { name: /worker-c/ })).toBeChecked();
		expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
			params: { path: { projectId: "project" } }, body: { operation: "mission-staff", arguments: { mission: "staffed", revision: 4, workers: ["worker-b", "worker-c"] } },
		});
	});
	it("spawns Muse workers through the terminal interface", async () => {
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Spawn agent" }));
		fireEvent.change(screen.getByLabelText("Provider"), {
			target: { value: "muse" },
		});
		expect(screen.getByLabelText("Interface")).toHaveValue("tui");
		expect(
			within(screen.getByLabelText("Interface")).queryByRole("option", {
				name: "Chat",
			}),
		).not.toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Agent name"), {
			target: { value: "muse-worker" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-add",
					arguments: {
						agent: "muse-worker",
						role: "worker",
						parent: "chief-one",
						provider: "muse",
						mode: "tui",
					},
				},
			}),
		);
	});
	it("spawns Antigravity workers on a chosen model through the Chat interface", async () => {
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Spawn agent" }));
		fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "agy" } });
		expect(screen.getByLabelText("Interface")).toHaveValue("tui");
		fireEvent.change(screen.getByLabelText("Interface"), { target: { value: "chat" } });
		fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "agy-worker" } });
		fireEvent.change(screen.getByLabelText(/^Model/), { target: { value: "gemini-3-pro" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-add",
					arguments: { agent: "agy-worker", role: "worker", parent: "chief-one", provider: "agy", mode: "chat", model: "gemini-3-pro" },
				},
			}),
		);
	});
	it("spawns Claude Code workers through either interface", async () => {
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Spawn agent" }));
		fireEvent.change(screen.getByLabelText("Provider"), {
			target: { value: "claude-code" },
		});
		expect(screen.getByLabelText("Interface")).toHaveValue("tui");
		expect(
			within(screen.getByLabelText("Interface")).getByRole("option", {
				name: "Chat",
			}),
		).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Agent name"), {
			target: { value: "claude-worker" },
		});
		fireEvent.change(screen.getByLabelText("Interface"), {
			target: { value: "chat" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-add",
					arguments: {
						agent: "claude-worker",
						role: "worker",
						parent: "chief-one",
						provider: "claude-code",
						mode: "chat",
					},
				},
			}),
		);
	});

	it("spawns an agent on a chosen model, and leaves the model out when blank", async () => {
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Spawn agent" }));
		fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "strong-worker" } });
		fireEvent.change(screen.getByLabelText(/^Model/), { target: { value: "gpt-5.5" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: { operation: "agent-add", arguments: expect.objectContaining({ agent: "strong-worker", provider: "codex", model: "gpt-5.5" }) },
			}),
		);
	});
	it("registers a project from a typed folder and opens team setup", async () => {
		mocks.get.mockImplementation(async (path: string) =>
			path === "/api/v1/projects"
				? { data: { projects: [] } }
				: { data: { result: { ...structuredClone(initial), enabled: false } } },
		);
		mocks.post.mockResolvedValue({ data: { project: { id: "new-project" } } });
		mount();
		fireEvent.change(await screen.findByLabelText("Project folder"), {
			target: { value: "C:\\projects\\example" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Add project folder" }));
		expect(await screen.findByRole("heading", { name: "Enable project team" })).toBeInTheDocument();
		expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects", {
			body: { path: "C:\\projects\\example" },
		});
		expect(screen.getByText("DATASHARD_MEMORY_ROOT")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "new-project" } },
				body: { operation: "enable", arguments: {} },
			}),
		);
	});

	it("keeps the project folder and shows registration failures", async () => {
		mocks.get.mockResolvedValue({ data: { projects: [] } });
		mocks.post.mockResolvedValue({
			error: { message: "Git repository needs an initial commit" },
		});
		mount();
		fireEvent.change(await screen.findByLabelText("Project folder"), {
			target: { value: "C:\\projects\\empty" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Add project folder" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Git repository needs an initial commit");
		expect(screen.getByLabelText("Project folder")).toHaveValue("C:\\projects\\empty");
	});
	it("shows agents with their open tasks and session controls", async () => {
		const state = structuredClone(initial);
		state.agents.push({
			...state.agents[1],
			id: "worker-one",
			tier: "worker",
			role: "worker",
			parent: "chief-one",
			session_id: "project-5",
		});
		state.tasks.push({
			id: "verify-export",
			mission: "export",
			worker: "worker-one",
			objective: "Verify report exports",
			status: "review",
			revision: 2,
			result: "Verified",
			evidence: "Tests pass",
			review: null,
		});
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Agents" }));
		const worker = screen.getByRole("article", { name: "worker-one" });
		expect(within(worker).getByText("Worker")).toBeInTheDocument();
		expect(within(worker).getByText("Codex").closest("[data-harness]")).toHaveAttribute("data-harness", "codex");
		expect(within(worker).getByText("Reports to chief-one")).toBeInTheDocument();
		expect(within(worker).getByRole("img", { name: "Codex" })).toHaveAttribute("data-harness", "codex");
		expect(within(worker).getByText("Task verify-export · export · review")).toBeInTheDocument();
		expect(screen.queryByText(/Revision/)).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Open session" })).toHaveAttribute(
			"href",
			"/projects/project/sessions/project-5",
		);
		expect(within(worker).getByRole("button", { name: "Stop" })).toBeInTheDocument();
		expect(within(worker).getByRole("button", { name: "Pause" })).toBeInTheDocument();
	});
	it("creates a project planner in chat mode without a supervisor", async () => {
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Create planner" }));
		expect(screen.queryByLabelText("Supervisor")).not.toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Agent name"), {
			target: { value: "planner-one" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-add",
					arguments: {
						agent: "planner-one",
						role: "planner",
						parent: null,
						mode: "chat",
						provider: "codex",
					},
				},
			}),
		);
	});

	it("opens the planner workspace and saves an initial planning request", async () => {
		serve(plannedState());
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Work with planner" }));
		expect(screen.getByRole("link", { name: "Open planner conversation" })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Request mission planning" }));
		fireEvent.change(screen.getByLabelText("Mission title"), {
			target: { value: "new-goal" },
		});
		fireEvent.change(screen.getByLabelText("Mission objective"), {
			target: { value: "Explore export requirements" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "draft-create",
					arguments: {
						draft: "new-goal",
						objective: "Explore export requirements",
						criteria: "",
						plan: "",
						supervisor: null,
						workers: [],
					},
				},
			}),
		);
	});

	it("releases only the explicitly reviewed draft revision", async () => {
		serve(plannedState());
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Planning" }));
		fireEvent.click(screen.getByRole("button", { name: "Release mission csv-export" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "draft-release",
					arguments: { draft: "csv-export", revision: 7 },
				},
			}),
		);
	});

	it("keeps an incomplete draft out of execution", async () => {
		const state = plannedState();
		state.drafts[0].criteria = "";
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Planning" }));
		expect(screen.getByRole("button", { name: "Release mission csv-export" })).toBeDisabled();
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("preserves draft edits when a newer planner revision conflicts", async () => {
		serve(plannedState());
		mocks.post.mockResolvedValue({
			error: { message: "Draft changed. Read its latest revision" },
		});
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Planning" }));
		fireEvent.click(screen.getByRole("button", { name: "Edit draft csv-export" }));
		fireEvent.change(screen.getByLabelText("Execution plan and constraints"), {
			target: { value: "My proposed approach" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Draft changed");
		expect(screen.getByLabelText("Execution plan and constraints")).toHaveValue("My proposed approach");
	});

	it("shows mission ownership and transfers a mission with its workers", async () => {
		const state = plannedState();
		state.agents.push({ ...state.agents[1], id: "chief-two" });
		state.agents.push({
			...state.agents[1],
			id: "worker-one",
			tier: "worker",
			role: "worker",
			parent: "chief-one",
			revision: 4,
		});
		state.missions.push({
			id: "export",
			chief: "chief-one",
			supervisor: "chief-one",
			orchestrator: "orch",
			objective: "Ship export",
			criteria: "Verified export",
			plan: "Approved plan",
			status: "active",
			revision: 3,
			result: null,
			evidence: null,
			review: null,
		});
		state.tasks.push({
			id: "csv-task",
			mission: "export",
			worker: "worker-one",
			objective: "Build export",
			status: "assigned",
			revision: 1,
			result: null,
			evidence: null,
			review: null,
		});
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Org chart" }));
		const chief = await screen.findByRole("article", {
			name: "Chief chief-one",
		});
		expect(within(chief).getByText("export / active")).toBeInTheDocument();
		expect(within(chief).getByText("worker-one / worker")).toBeInTheDocument();
		fireEvent.click(within(chief).getByRole("button", { name: "Transfer mission export" }));
		fireEvent.change(screen.getByLabelText("New supervisor"), {
			target: { value: "chief-two" },
		});
		fireEvent.click(screen.getByRole("checkbox"));
		fireEvent.click(screen.getByRole("button", { name: "Save assignment" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "mission-reassign",
					arguments: {
						mission: "export",
						supervisor: "chief-two",
						revision: 3,
						move_workers: true,
					},
				},
			}),
		);
	});

	it("moves a worker using its org chart revision", async () => {
		const state = structuredClone(initial);
		state.agents.push(
			{ ...state.agents[1], id: "chief-two" },
			{
				...state.agents[1],
				id: "worker-one",
				tier: "worker",
				role: "worker",
				parent: "chief-one",
				revision: 4,
			},
		);
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Org chart" }));
		fireEvent.click(await screen.findByRole("button", { name: "Move worker worker-one" }));
		fireEvent.change(screen.getByLabelText("New supervisor"), {
			target: { value: "chief-two" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save assignment" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-reparent",
					arguments: {
						agent: "worker-one",
						parent: "chief-two",
						revision: 4,
					},
				},
			}),
		);
	});
	it("spawns a worker with its role and supervisor through the daemon", async () => {
		mount();
		await screen.findByRole("button", { name: "Spawn agent" });
		fireEvent.click(screen.getByRole("button", { name: "Spawn agent" }));
		fireEvent.change(screen.getByLabelText("Agent name"), {
			target: { value: "worker-one" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-add",
					arguments: {
						agent: "worker-one",
						role: "worker",
						parent: "chief-one",
						mode: "tui",
						provider: "codex",
					},
				},
			}),
		);
	});

	it("shows server validation errors while preserving form input", async () => {
		mocks.post.mockResolvedValue({
			error: { message: "Chief belongs to another orchestrator" },
		});
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Spawn agent" }));
		fireEvent.change(screen.getByLabelText("Agent name"), {
			target: { value: "worker-one" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Chief belongs to another orchestrator");
		expect(screen.getByLabelText("Agent name")).toHaveValue("worker-one");
	});

	it("distinguishes delivered mail from a handled receipt", async () => {
		const state = structuredClone(initial);
		state.messages.push({
			id: "msg-one",
			sender: "chief-one",
			recipient: "worker",
			subject: "Assignment",
			body: "Read the full brief",
			created_at: new Date().toISOString(),
			delivered_at: new Date().toISOString(),
			acknowledged_at: null,
		});
		mocks.get.mockImplementation(async (path: string) =>
			path === "/api/v1/projects"
				? { data: { projects: [{ id: "project", name: "My project" }] } }
				: { data: { result: state } },
		);
		mount();
		await openMenuItem("Message log");
		expect(screen.getByText("Delivered · pending action")).toBeInTheDocument();
		expect(screen.getByText("Read the full brief")).toBeInTheDocument();
	});

	it("requires explicit team enablement for an unconfigured project", async () => {
		mocks.get.mockImplementation(async (path: string) =>
			path === "/api/v1/projects"
				? { data: { projects: [{ id: "project", name: "My project" }] } }
				: { data: { result: { ...initial, enabled: false } } },
		);
		mount();
		expect(await screen.findByRole("button", { name: "Enable team" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Spawn agent" })).not.toBeInTheDocument();
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("spawns a worker reporting directly to the orchestrator", async () => {
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Spawn agent" }));
		expect(within(screen.getByLabelText("Supervisor")).getByRole("option", { name: "orch" })).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Supervisor"), { target: { value: "orch" } });
		fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "direct-worker" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-add",
					arguments: { agent: "direct-worker", role: "worker", parent: "orch", mode: "tui", provider: "codex" },
				},
			}),
		);
	});

	it("staffs a directly supervised mission with only the orchestrator's workers", async () => {
		const state = structuredClone(initial);
		state.agents.push(
			{ ...state.agents[1], id: "worker-b", tier: "worker", role: "worker", parent: "chief-one" },
			{ ...state.agents[1], id: "worker-d", tier: "worker", role: "worker", parent: "orch" },
		);
		serve(state);
		mount();
		await openMenuItem("Define mission");
		fireEvent.change(screen.getByLabelText("Responsible supervisor"), { target: { value: "orch" } });
		expect(screen.queryByRole("checkbox", { name: /worker-b/ })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("checkbox", { name: /worker-d/ }));
		fireEvent.change(screen.getByLabelText("Mission title"), { target: { value: "direct-work" } });
		fireEvent.change(screen.getByLabelText("Objective"), { target: { value: "Ship directly" } });
		fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "Verified" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
			params: { path: { projectId: "project" } }, body: { operation: "mission-create", arguments: {
				mission: "direct-work", supervisor: "orch", objective: "Ship directly", criteria: "Verified", workers: ["worker-d"],
			} },
		}));
	});

	it("shows directly supervised missions and workers on the orchestrator card", async () => {
		const state = structuredClone(initial);
		state.agents.push({ ...state.agents[1], id: "worker-d", tier: "worker", role: "worker", parent: "orch" });
		state.missions.push({ id: "direct", chief: "orch", supervisor: "orch", workers: ["worker-d"], orchestrator: "orch", objective: "Ship directly", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Org chart" }));
		const card = await screen.findByRole("article", { name: "orchestrator orch" });
		expect(within(card).getByText("direct / active")).toBeInTheDocument();
		expect(within(card).getByText("worker-d / worker")).toBeInTheDocument();
		fireEvent.click(within(card).getByRole("button", { name: "Transfer mission direct" }));
		fireEvent.change(screen.getByLabelText("New supervisor"), { target: { value: "chief-one" } });
		fireEvent.click(screen.getByRole("checkbox"));
		fireEvent.click(screen.getByRole("button", { name: "Save assignment" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "mission-reassign",
					arguments: { mission: "direct", supervisor: "chief-one", revision: 1, move_workers: true },
				},
			}),
		);
	});

	it("moves a direct worker to a chief from the orchestrator card", async () => {
		const state = structuredClone(initial);
		state.agents.push({ ...state.agents[1], id: "worker-d", tier: "worker", role: "worker", parent: "orch", revision: 2 });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Org chart" }));
		const card = await screen.findByRole("article", { name: "orchestrator orch" });
		fireEvent.click(within(card).getByRole("button", { name: "Move worker worker-d" }));
		fireEvent.change(screen.getByLabelText("New supervisor"), { target: { value: "chief-one" } });
		fireEvent.click(screen.getByRole("button", { name: "Save assignment" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-reparent",
					arguments: { agent: "worker-d", parent: "chief-one", revision: 2 },
				},
			}),
		);
	});

	it("releases a directly supervised draft and names the orchestrator as owner", async () => {
		const state = plannedState();
		state.agents.push({ ...state.agents[1], id: "worker-d", tier: "worker", role: "worker", parent: "orch" });
		state.drafts.push({
			id: "direct-plan",
			planner: "project-planner",
			chief: "orch",
			supervisor: "orch",
			workers: ["worker-d"],
			objective: "Ship directly",
			criteria: "Verified",
			plan: "Build and verify",
			status: "draft",
			revision: 1,
			mission: null,
		});
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Planning" }));
		expect(screen.getByRole("button", { name: "Release mission direct-plan" })).toBeEnabled();
		expect(screen.getByText("Planner project-planner / proposed supervisor orch")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Release mission direct-plan" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: { operation: "draft-release", arguments: { draft: "direct-plan", revision: 1 } },
			}),
		);
	});

	it("labels directly supervised missions in the missions view", async () => {
		const state = structuredClone(initial);
		state.missions.push(
			{ id: "direct", chief: "orch", supervisor: "orch", workers: [], orchestrator: "orch", objective: "Ship directly", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null },
			{ id: "led", chief: "chief-one", supervisor: "chief-one", workers: [], orchestrator: "orch", objective: "Ship led", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null },
		);
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		expect(screen.getByText("Directly supervised by orch")).toBeInTheDocument();
		expect(screen.getByText("Supervisor chief-one · Final signoff orch")).toBeInTheDocument();
	});
});

describe("project teams cleanup", () => {
	it("derives the agent ID from its name and avoids one already in use", async () => {
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Spawn agent" }));
		fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "Chief One" } });
		expect(screen.getByText("chief-one-2")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "agent-add",
					arguments: { agent: "chief-one-2", role: "worker", parent: "chief-one", mode: "tui", provider: "codex" },
				},
			}),
		);
	});

	it("opens on threads with no standing explainer, mailbox or workers tab", async () => {
		mount();
		expect(await screen.findByRole("tab", { name: "Threads" })).toHaveAttribute("aria-selected", "true");
		expect(screen.queryByRole("tab", { name: "Workers" })).not.toBeInTheDocument();
		expect(screen.queryByRole("tab", { name: "Mailbox" })).not.toBeInTheDocument();
		expect(screen.queryByRole("region", { name: "Team workflow" })).not.toBeInTheDocument();
		expect(screen.queryByText("Role definitions")).not.toBeInTheDocument();
	});

	it("opens on the project and tab picked in the sidebar", async () => {
		mocks.search = { project: "project", tab: "planning" };
		serve(plannedState());
		mount();
		expect(await screen.findByRole("tab", { name: "Planning" })).toHaveAttribute("aria-selected", "true");
		expect(await screen.findByRole("button", { name: "Release mission csv-export" })).toBeInTheDocument();
	});

	it("keeps role definitions in a drawer", async () => {
		mount();
		await openMenuItem("Role definitions");
		const drawer = await screen.findByRole("dialog", { name: "Role definitions" });
		expect(within(drawer).getByText("Drive workers")).toBeInTheDocument();
	});
});

describe("team review actions", () => {
	function reviewState() {
		const state = structuredClone(initial);
		state.agents[0].session_id = "project-1";
		state.agents[1].session_id = "project-2";
		state.principal = { id: "principal", name: "George" };
		state.agents.push(
			{ ...state.agents[1], id: "worker-d", tier: "worker", role: "worker", parent: "orch" },
			{ ...state.agents[1], id: "worker-b", tier: "worker", role: "worker", parent: "chief-one" },
		);
		return state;
	}

	it("accepts a directly supervised task as the Principal", async () => {
		const state = reviewState();
		state.missions.push({ id: "direct", chief: "orch", supervisor: "orch", workers: ["worker-d"], orchestrator: "orch", objective: "Ship directly", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		state.tasks.push({ id: "dt1", mission: "direct", worker: "worker-d", objective: "Do it", status: "review", revision: 2, result: "Done", evidence: "Tests", review: null });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		expect(screen.getByText(/Task dt1 is waiting for orch's review\. Deciding here records it as yours and notifies orch\./)).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Review feedback for dt1"), { target: { value: "Looks good" } });
		fireEvent.click(screen.getByRole("button", { name: "Accept as George" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "review",
					arguments: { kind: "task", record: "dt1", revision: 2, approve: true, feedback: "Looks good" },
				},
			}),
		);
	});

	it("returns a chief-led task as the Principal", async () => {
		const state = reviewState();
		state.missions.push({ id: "led", chief: "chief-one", supervisor: "chief-one", workers: ["worker-b"], orchestrator: "orch", objective: "Ship led", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		state.tasks.push({ id: "ct1", mission: "led", worker: "worker-b", objective: "Do it", status: "review", revision: 3, result: "Done", evidence: "Tests", review: null });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		fireEvent.change(screen.getByLabelText("Review feedback for ct1"), { target: { value: "Fix the edge case" } });
		fireEvent.click(screen.getByRole("button", { name: "Return as George" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "review",
					arguments: { kind: "task", record: "ct1", revision: 3, approve: false, feedback: "Fix the edge case" },
				},
			}),
		);
	});

	it("submits direct mission results as the Principal", async () => {
		const state = reviewState();
		state.missions.push({ id: "direct", chief: "orch", supervisor: "orch", workers: ["worker-d"], orchestrator: "orch", objective: "Ship directly", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		state.tasks.push({ id: "dt1", mission: "direct", worker: "worker-d", objective: "Do it", status: "accepted", revision: 5, result: "Done", evidence: "Tests", review: "Verified" });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		fireEvent.change(screen.getByLabelText("Mission result for direct"), { target: { value: "Shipped" } });
		fireEvent.change(screen.getByLabelText("Verification evidence for direct"), { target: { value: "Checks green" } });
		fireEvent.click(screen.getByRole("button", { name: "Submit results as George" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "submit",
					arguments: { kind: "mission", record: "direct", revision: 1, result: "Shipped", evidence: "Checks green" },
				},
			}),
		);
	});

	it("submits chief-led mission results as the Principal", async () => {
		const state = reviewState();
		state.missions.push({ id: "led", chief: "chief-one", supervisor: "chief-one", workers: ["worker-b"], orchestrator: "orch", objective: "Ship led", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		state.tasks.push({ id: "ct1", mission: "led", worker: "worker-b", objective: "Do it", status: "accepted", revision: 3, result: "Done", evidence: "Tests", review: "Verified" });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		fireEvent.change(screen.getByLabelText("Mission result for led"), { target: { value: "Shipped" } });
		fireEvent.change(screen.getByLabelText("Verification evidence for led"), { target: { value: "Checks green" } });
		fireEvent.click(screen.getByRole("button", { name: "Submit results as George" }));
		await waitFor(() =>
			expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: "project" } },
				body: {
					operation: "submit",
					arguments: { kind: "mission", record: "led", revision: 1, result: "Shipped", evidence: "Checks green" },
				},
			}),
		);
	});

	it("signs off a submitted mission as the Principal in both modes", async () => {
		for (const supervisor of ["orch", "chief-one"]) {
			mocks.post.mockClear();
			const state = reviewState();
			const id = supervisor === "orch" ? "direct" : "led";
			state.missions.push({ id, chief: supervisor, supervisor, workers: [], orchestrator: "orch", objective: "Ship", criteria: "Verified", status: "review", revision: 2, result: "Shipped", evidence: "Checks", review: null });
			serve(state);
			mount();
			fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
			fireEvent.change(screen.getByLabelText(`Review feedback for ${id}`), { target: { value: "Final signoff" } });
			fireEvent.click(screen.getByRole("button", { name: "Approve as George" }));
			await waitFor(() =>
				expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
					params: { path: { projectId: "project" } },
					body: {
						operation: "review",
						arguments: { kind: "mission", record: id, revision: 2, approve: true, feedback: "Final signoff" },
					},
				}),
			);
			cleanup();
		}
	});

	it("hides review actions outside their valid state", async () => {
		const state = reviewState();
		state.missions.push({ id: "led", chief: "chief-one", supervisor: "chief-one", workers: ["worker-b"], orchestrator: "orch", objective: "Ship led", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		state.tasks.push({ id: "ct1", mission: "led", worker: "worker-b", objective: "Do it", status: "assigned", revision: 1, result: null, evidence: null, review: null });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		expect(screen.queryByLabelText("Review feedback for ct1")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Accept as George" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Return as George" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Submit results as George" })).not.toBeInTheDocument();
	});

	it("lets the Principal decide when the reviewer has no attached session", async () => {
		const state = reviewState();
		state.agents[0].session_id = null;
		state.missions.push({ id: "direct", chief: "orch", supervisor: "orch", workers: ["worker-d"], orchestrator: "orch", objective: "Ship directly", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		state.tasks.push({ id: "dt1", mission: "direct", worker: "worker-d", objective: "Do it", status: "review", revision: 2, result: "Done", evidence: "Tests", review: null });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		expect(await screen.findByText(/Deciding here records it as yours and notifies orch\./)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Accept as George" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Accept as orch" })).not.toBeInTheDocument();
	});

	it("surfaces daemon revision errors and keeps the entered feedback", async () => {
		const state = reviewState();
		state.missions.push({ id: "led", chief: "chief-one", supervisor: "chief-one", workers: ["worker-b"], orchestrator: "orch", objective: "Ship led", criteria: "Verified", status: "active", revision: 1, result: null, evidence: null, review: null });
		state.tasks.push({ id: "ct1", mission: "led", worker: "worker-b", objective: "Do it", status: "review", revision: 2, result: "Done", evidence: "Tests", review: null });
		serve(state);
		mount();
		fireEvent.click(await screen.findByRole("tab", { name: "Missions" }));
		fireEvent.change(screen.getByLabelText("Review feedback for ct1"), { target: { value: "Verified" } });
		mocks.post.mockResolvedValue({ error: { message: "State changed. Read the latest submission before reviewing" } });
		fireEvent.click(screen.getByRole("button", { name: "Accept as George" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("State changed. Read the latest submission before reviewing");
		expect(screen.getByLabelText("Review feedback for ct1")).toHaveValue("Verified");
		expect(mocks.post).toHaveBeenCalledWith("/api/v1/projects/{projectId}/team", {
			params: { path: { projectId: "project" } },
			body: {
				operation: "review",
				arguments: { kind: "task", record: "ct1", revision: 2, approve: true, feedback: "Verified" },
			},
		});
	});
});

function threadState(): TeamState {
	const state = structuredClone(initial);
	state.agents.push({ ...state.agents[0], id: "explore-export", tier: "thread", role: "thread", parent: null, provider: "claude-code", session_id: "project-9" });
	state.threads = [{
		id: "explore-export", agent: "explore-export", title: "Explore export", prompt: "Explore export\nCheck filters.",
		bootstrap: "Project memory namespace: ao-1", status: "open", draft: null,
		created_at: "2026-11-29T00:00:00Z", updated_at: "2026-11-29T00:00:00Z",
	}];
	return state;
}

const teamPost = (operation: string, arguments_: Record<string, unknown>) => [
	"/api/v1/projects/{projectId}/team",
	{ params: { path: { projectId: "project" } }, body: { operation, arguments: arguments_ } },
];

describe("threads", () => {
	it("starts a thread from one ask with a derived ID and opens it once launched", async () => {
		const state = structuredClone(initial);
		serve(state);
		mount();
		fireEvent.change(await screen.findByLabelText("Thread ask"), { target: { value: "Explore export\nCheck filters." } });
		fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(...teamPost("thread-create", {
			thread: "explore-export", prompt: "Explore export\nCheck filters.", title: "Explore export", provider: "claude-code", mode: "chat",
		})));
		serve(threadState());
		await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "project", sessionId: "project-9" },
		}), { timeout: 5000 });
	});

	it("starts a thread on the chosen model and labels it with the harness and model", async () => {
		serve(structuredClone(initial));
		mount();
		fireEvent.change(await screen.findByLabelText("Thread ask"), { target: { value: "Explore export" } });
		fireEvent.change(screen.getByLabelText("Thread model"), { target: { value: " claude-opus-5-5 " } });
		fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(...teamPost("thread-create", {
			thread: "explore-export", prompt: "Explore export", title: "Explore export", provider: "claude-code", mode: "chat", model: "claude-opus-5-5",
		})));
	});

	it("starts an Antigravity thread in Chat", async () => {
		localStorage.clear(); // An earlier test remembers its model choice.
		serve(structuredClone(initial));
		mount();
		fireEvent.change(await screen.findByLabelText("Thread ask"), { target: { value: "Explore export" } });
		fireEvent.change(screen.getByLabelText("Thread provider"), { target: { value: "agy" } });
		expect(screen.getByLabelText("Thread interface")).toHaveValue("chat");
		expect(screen.getByLabelText("Thread interface")).toBeEnabled();
		fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(...teamPost("thread-create", {
			thread: "explore-export", prompt: "Explore export", title: "Explore export", provider: "agy", mode: "chat",
		})));
	});

	it("labels a thread with its harness and chosen model", async () => {
		const state = threadState();
		state.agents[state.agents.length - 1].model = "claude-opus-5-5";
		serve(state);
		mount();
		const label = await screen.findByText(/Claude Code · claude-opus-5-5/);
		expect(label.closest("[data-harness]")).toHaveAttribute("data-harness", "claude-code");
	});

	it("shows the chosen harness's mark beside the thread provider picker", async () => {
		localStorage.clear();
		serve(structuredClone(initial));
		mount();
		const picker = await screen.findByLabelText("Thread provider");
		expect(picker.parentElement?.querySelector("[data-harness]")).toHaveAttribute("data-harness", "claude-code");
		fireEvent.change(picker, { target: { value: "muse" } });
		expect(picker.parentElement?.querySelector("[data-harness]")).toHaveAttribute("data-harness", "muse");
	});

	it("enables the team before the first thread of an unconfigured project", async () => {
		serve({ ...initial, enabled: false });
		mount();
		expect(await screen.findByText("Starting the first thread connects this project to its datashard memory.")).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Thread ask"), { target: { value: "Map the auth flow" } });
		fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(...teamPost("thread-create", expect.objectContaining({ thread: "map-the-auth-flow" }))));
		expect(mocks.post.mock.calls.map((call) => call[1].body.operation)).toEqual(["enable", "thread-create"]);
	});

	it("lists open threads with what they started with, and closes one", async () => {
		serve(threadState());
		mount();
		const row = await screen.findByRole("article", { name: "Explore export" });
		expect(within(row).getByText("Running")).toBeInTheDocument();
		expect(within(row).getByText("Project memory namespace: ao-1")).toBeInTheDocument();
		expect(within(row).getByRole("link", { name: "Open" })).toHaveAttribute("href", "/projects/project/sessions/project-9");
		fireEvent.click(within(row).getByRole("button", { name: "Close" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(...teamPost("thread-close", { thread: "explore-export" })));
	});

	it("promotes a thread into a draft and can keep its agent as a worker", async () => {
		serve(threadState());
		mount();
		const row = await screen.findByRole("article", { name: "Explore export" });
		fireEvent.click(within(row).getByRole("button", { name: "Promote to mission" }));
		const dialog = await screen.findByRole("dialog", { name: "Promote to mission" });
		expect(within(dialog).getByLabelText("Mission title")).toHaveValue("Explore export");
		fireEvent.change(within(dialog).getByLabelText("Acceptance criteria (optional)"), { target: { value: "Filters kept" } });
		fireEvent.change(within(dialog).getByLabelText("Keep this agent on the mission"), { target: { value: "chief-one" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Create draft" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(...teamPost("thread-promote", {
			thread: "explore-export", draft: "explore-export", objective: "Explore export", criteria: "Filters kept", supervisor: "chief-one",
		})));
	});
});
