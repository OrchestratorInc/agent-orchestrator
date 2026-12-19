import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Goal, GoalStep } from "../hooks/useGoals";
import { GoalsView } from "./GoalsView";
import { TooltipProvider } from "./ui/tooltip";

vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => null }));

const mocks = vi.hoisted(() => ({
	goals: [] as unknown[],
	action: vi.fn(),
	create: vi.fn(),
	updateStep: vi.fn(),
	retry: vi.fn(),
	openSession: vi.fn(),
	workspaces: [] as Array<Record<string, unknown>>,
	cloudAvailable: false,
	cloudProjects: [] as Array<Record<string, unknown>>,
}));

vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => mocks.openSession }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: mocks.workspaces }),
	useCloudProjectsQuery: () => ({ data: mocks.cloudProjects }),
}));
vi.mock("../hooks/useGoals", async (importOriginal) => {
	const mutation = (mutate: ReturnType<typeof vi.fn>) => ({ mutate, isPending: false });
	return {
		...(await importOriginal<typeof import("../hooks/useGoals")>()),
		useGoals: () => ({ data: mocks.goals, isLoading: false, error: null, refetch: vi.fn() }),
		useCloudGoalsScope: () => ({ available: mocks.cloudAvailable, orgId: "org-1" }),
		useCreateGoal: () => mutation(mocks.create),
		useUpdateGoal: () => mutation(vi.fn()),
		useGoalAction: () => mutation(mocks.action),
		useDeleteGoal: () => mutation(vi.fn()),
		useAddGoalStep: () => mutation(vi.fn()),
		useUpdateGoalStep: () => mutation(mocks.updateStep),
		useRetryGoalStep: () => mutation(mocks.retry),
		useDeleteGoalStep: () => mutation(vi.fn()),
	};
});

function step(overrides: Partial<GoalStep>): GoalStep {
	return {
		id: `step-${overrides.key}`,
		goalId: "goal-1",
		key: "tokens",
		position: 0,
		title: "Theme tokens",
		detail: "",
		acceptanceCriteria: "",
		dependsOn: [],
		resolution: "open",
		resolutionNote: "",
		attempt: 1,
		status: "pending",
		createdAt: "2026-12-11T10:00:00Z",
		updatedAt: "2026-12-11T10:00:00Z",
		...overrides,
	} as GoalStep;
}

function goal(overrides: Partial<Goal>): Goal {
	return {
		id: "goal-1",
		source: "local",
		projectId: "proj",
		title: "Add dark mode",
		objective: "Add dark mode across the app",
		acceptanceCriteria: "Every screen follows the system theme",
		state: "running",
		status: "running",
		requireApproval: true,
		pauseOnFailure: false,
		maxParallel: 3,
		planSummary: "",
		planRevision: 1,
		stepCounts: {},
		steps: [],
		createdAt: "2026-12-11T10:00:00Z",
		updatedAt: "2026-12-11T10:00:00Z",
		...overrides,
	} as Goal;
}

function renderView() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<GoalsView />, {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>
				<TooltipProvider>{children}</TooltipProvider>
			</QueryClientProvider>
		),
	});
}

describe("GoalsView", () => {
	beforeEach(() => {
		mocks.goals = [];
		mocks.workspaces = [{ id: "proj", name: "Website", kind: "git" }];
		mocks.cloudAvailable = false;
		mocks.cloudProjects = [];
		vi.clearAllMocks();
	});
	afterEach(cleanup);

	it("explains goals when there are none", () => {
		renderView();
		expect(screen.getByText("No goals yet")).toBeTruthy();
		expect(screen.getByRole("button", { name: "New goal" })).toHaveProperty("disabled", false);
	});

	it("shows each step's state, its worker and its pull request", async () => {
		mocks.goals = [
			goal({
				steps: [
					step({ key: "tokens", title: "Theme tokens", status: "done", resolution: "open", sessionId: "w-1", worker: { sessionId: "w-1", projectId: "proj", displayName: "Theme tokens", harness: "codex", status: "merged", displayStatus: "Merged", kanbanColumn: "done", activityState: "idle", isTerminated: false, pr: { url: "https://example.com/pr/7", number: 7, state: "merged" } } as GoalStep["worker"] }),
					step({ key: "toggle", title: "Settings toggle", position: 1, status: "working", dependsOn: ["tokens"], sessionId: "w-2", worker: { sessionId: "w-2", projectId: "proj", displayName: "Settings toggle", harness: "codex", status: "working", displayStatus: "Working", kanbanColumn: "working", activityState: "active", isTerminated: false } as GoalStep["worker"] }),
					step({ key: "docs", title: "Docs", position: 2, status: "blocked", dependsOn: ["toggle"] }),
				],
			}),
		];
		renderView();
		await userEvent.click(screen.getByText("Add dark mode"));

		const steps = screen.getByRole("list", { name: "Steps" });
		expect(within(steps).getByLabelText("Theme tokens, Done")).toBeTruthy();
		expect(within(steps).getByLabelText("Settings toggle, Working").textContent).toContain("after Theme tokens");
		expect(within(steps).getByLabelText("Docs, Waiting on earlier steps")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open pull request #7" }).getAttribute("href")).toBe("https://example.com/pr/7");
		expect(screen.getByText("1 of 3 steps done")).toBeTruthy();

		await userEvent.click(screen.getByRole("button", { name: "Open worker Settings toggle" }));
		expect(mocks.openSession).toHaveBeenCalledWith("proj", "w-2");

		await userEvent.click(screen.getByRole("button", { name: "Pause" }));
		expect(mocks.action).toHaveBeenCalledWith({ source: "local", id: "goal-1", action: "pause" }, expect.anything());
	});

	it("waits for the user to start a reviewed plan", async () => {
		mocks.goals = [goal({ state: "review", status: "review", steps: [step({})] })];
		renderView();
		await userEvent.click(screen.getByText("Add dark mode"));
		expect(screen.getByText(/No worker starts before you do/)).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Start" }));
		expect(mocks.action).toHaveBeenCalledWith({ source: "local", id: "goal-1", action: "start" }, expect.anything());
	});

	it("creates a goal in the chosen project", async () => {
		renderView();
		await userEvent.click(screen.getByRole("button", { name: "New goal" }));
		const dialog = screen.getByRole("dialog");
		await userEvent.type(within(dialog).getByLabelText("Goal"), "Add dark mode");
		await userEvent.click(within(dialog).getByRole("button", { name: "Create goal" }));
		expect(mocks.create).toHaveBeenCalledWith(
			{ source: "local", body: { projectId: "proj", objective: "Add dark mode", acceptanceCriteria: "", requireApproval: true, pauseOnFailure: false, maxParallel: 3 } },
			expect.anything(),
		);
	});

	it("sends a cloud goal's actions to AO Cloud and marks it", async () => {
		mocks.cloudAvailable = true;
		mocks.cloudProjects = [
			{ id: "cloud-proj", orgId: "org-1", displayName: "Billing", repositoryUrl: "https://github.com/acme/billing", config: {} },
			{ id: "agent-proj", orgId: "org-1", displayName: "My agent", repositoryUrl: "", config: {}, standaloneAgent: true },
		];
		mocks.goals = [goal({ id: "goal-c", source: "cloud", projectId: "cloud-proj", title: "New billing emails", state: "review", status: "review", steps: [step({})] })];
		renderView();
		const row = screen.getByText("New billing emails").closest("[data-goal-row]");
		expect(row?.textContent).toContain("Cloud");
		await userEvent.click(screen.getByText("New billing emails"));
		await userEvent.click(screen.getByRole("button", { name: "Start" }));
		expect(mocks.action).toHaveBeenCalledWith({ source: "cloud", id: "goal-c", action: "start" }, expect.anything());
		expect(screen.getByText("0 of 1 step done")).toBeTruthy();
	});

	it("lists the organization's own cloud projects even when the daemon has none", async () => {
		mocks.cloudAvailable = true;
		mocks.workspaces = [];
		mocks.cloudProjects = [
			{ id: "cloud-proj", orgId: "org-1", displayName: "Billing", repositoryUrl: "https://github.com/acme/billing", config: {} },
			{ id: "agent-proj", orgId: "org-1", displayName: "My agent", repositoryUrl: "", config: {}, standaloneAgent: true },
		];
		renderView();
		await userEvent.click(screen.getByRole("button", { name: "New goal" }));
		const dialog = screen.getByRole("dialog");
		await userEvent.type(within(dialog).getByLabelText("Goal"), "Send receipts");
		await userEvent.click(within(dialog).getByRole("button", { name: "Create goal" }));
		expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ source: "cloud", body: expect.objectContaining({ projectId: "cloud-proj" }) }), expect.anything());
	});

	it("offers Retry only once a step's worker has stopped", async () => {
		const worker = (status: string, isTerminated: boolean) =>
			({ sessionId: `w-${status}`, projectId: "proj", status, displayStatus: status, kanbanColumn: "", activityState: "idle", isTerminated }) as GoalStep["worker"];
		mocks.goals = [
			goal({
				steps: [
					step({ key: "a", title: "Busy step", status: "working", sessionId: "w-working", worker: worker("working", false) }),
					step({ key: "b", title: "Broken step", position: 1, status: "failed", sessionId: "w-failed", worker: worker("failed", true) }),
				],
			}),
		];
		renderView();
		await userEvent.click(screen.getByText("Add dark mode"));
		await userEvent.click(screen.getByRole("button", { name: "Actions for Busy step" }));
		expect(screen.queryByRole("menuitem", { name: "Retry with a new worker" })).toBeNull();
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getByRole("button", { name: "Actions for Broken step" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Retry with a new worker" }));
		expect(mocks.retry).toHaveBeenCalledWith({ source: "local", id: "goal-1", stepId: expect.any(String) }, expect.anything());
	});
});
