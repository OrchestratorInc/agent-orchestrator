import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { aoBridge } from "../lib/bridge";
import { PILOT_PROJECT, type PilotTask, type PilotTaskPR } from "../../shared/pilot-tree";
import type { WorkspaceSummary } from "../types/workspace";
import { PilotMachinePicker, PilotWorkspace, filterTasks } from "./PilotWorkspace";

import { dependencyLayout } from "./PilotDependencies";
import { useUiStore } from "../stores/ui-store";
import { TooltipProvider } from "./ui/tooltip";
import { PILOT_LAYOUT_STORAGE_KEY, usePilotLayoutStore } from "../stores/pilot-layout-store";
import { initialLayout, panes, tabKey, type PilotLayout } from "../lib/pilot-layout";

it("checks for desktop updates from the task workspace", async () => {
	const check = vi.spyOn(aoBridge.updates, "check").mockResolvedValue(undefined);
	mount(true);
	fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
	expect(check).toHaveBeenCalledOnce();
});

it("keeps the same hooks when the shared host appears after the first render", async () => {
	const local = [{ id: PILOT_PROJECT, name: "Shared tasks", sessions: [] } as unknown as WorkspaceSummary];
	const tree = (remoteId?: string) => <QueryClientProvider client={client}><TooltipProvider>
		<PilotWorkspace remoteId={remoteId} local={local} connected composing={false} sidebarOpen onRetry={vi.fn()}><p>Plain</p></PilotWorkspace>
	</TooltipProvider></QueryClientProvider>;
	const client = new QueryClient();
	const view = render(tree());
	expect(screen.getByText("Plain")).toBeTruthy();
	view.rerender(tree("paired"));
	expect(await screen.findByRole("tab", { name: /Shared tasks/ })).toBeTruthy();
});

it("lays out prerequisites left to right without duplicating a shared node", () => {
	const root = { ...leaf, id: "T-1" };
	const first = { ...leaf, dependencies: [root.id] };
	const other = { ...first, id: "T-3" };
	const join = { ...leaf, id: "T-4", dependencies: [first.id, other.id] };
	const { nodes, edges } = dependencyLayout([join, first, other, root]);
	expect(nodes).toHaveLength(4);
	expect(edges).toHaveLength(4);
	const x = (id: string) => nodes.find(n => n.task.id === id)!.position.x;
	for (const edge of edges) expect(x(edge.v)).toBeLessThan(x(edge.w));
});

it("keeps split dependencies at the parent level and shows sibling links inside", () => {
	const prerequisite = { ...leaf, id: "T-1" };
	const first = { ...leaf, id: "T-3", parent: "T-2", dependencies: [prerequisite.id] };
	const second = { ...leaf, id: "T-4", parent: "T-2", dependencies: [first.id] };
	const parent = { ...leaf, split: true, children: [first, second], dependencies: [prerequisite.id] };
	const join = { ...leaf, id: "T-5", dependencies: [parent.id] };
	const graph = dependencyLayout([join, parent, prerequisite]);
	expect(graph.nodes.map(node => node.task.id)).toEqual(["T-5", "T-2", "T-1"]);
	expect(graph.edges.map(({ v, w }) => [v, w])).toEqual(expect.arrayContaining([["T-1", "T-2"], ["T-2", "T-5"]]));
	expect(graph.edges).toHaveLength(2);
	expect(dependencyLayout(parent.children).edges.map(({ v, w }) => [v, w])).toEqual([["T-3", "T-4"]]);
});

it("submits a split from the task tree with the selected pull request base", async () => {
	const task = { ...leaf, parent: null, state: "open", owner: null };
	mount(true, undefined, "principal", [task]);
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task: { ...task, split: true } });
	fireEvent.click(await screen.findByRole("button", { name: "Split T-2 into subtasks" }));
	for (const [index, title] of ["Prepare", "Verify"].entries()) {
		fireEvent.change(screen.getByLabelText("Subtask"), { target: { value: String(index) } });
		fireEvent.change(screen.getByLabelText("Title"), { target: { value: title } });
		for (const label of ["Objective", "Inputs", "Implementation", "Deliverables", "Verification"]) {
			fireEvent.change(screen.getByLabelText(label), { target: { value: "Check the result." } });
		}
	}
	fireEvent.change(screen.getByLabelText("Pull request base"), { target: { value: "@subtask-1" } });
	fireEvent.click(screen.getByRole("button", { name: "Save split" }));
	expect(change).toHaveBeenCalledWith(expect.objectContaining({
		kind: "split", id: task.id, revision: task.revision,
		tasks: [expect.objectContaining({ title: "Prepare" }), expect.objectContaining({ title: "Verify", stacked_on: "@subtask-1" })],
	}), PILOT_PROJECT);
});

it("switches project queues and scopes the chat target and details by project", async () => {
	const read = vi.spyOn(aoBridge.remotes, "taskTree").mockImplementation(async id => ({
		actor: "principal", progress: { done: 0, total: 1 }, tasks: [{ ...leaf, title: id!, parent: null }],
	}));
	const details = vi.spyOn(aoBridge.remotes, "taskDetails").mockResolvedValue({ task: leaf, dependencies: [], dependents: [] });
	const local = [PILOT_PROJECT, "aoq-notes"].map(id => ({ id, name: id === PILOT_PROJECT ? "Shared tasks" : "Notes", sessions: [] } as unknown as WorkspaceSummary));
	render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
		<PilotWorkspace remoteId="paired" local={local} connected composing={false} sidebarOpen onRetry={vi.fn()}>{null}</PilotWorkspace>
	</TooltipProvider></QueryClientProvider>);
	await screen.findByText(PILOT_PROJECT);
	fireEvent.click(screen.getByRole("button", { name: "Notes" }));
	fireEvent.click(await screen.findByText("aoq-notes"));
	expect(read).toHaveBeenCalledWith("aoq-notes");
	expect(details).toHaveBeenCalledWith("T-2", "aoq-notes");
	expect(screen.queryByText(PILOT_PROJECT)).toBeNull();
	fireEvent.click(screen.getByText("New agent"));
	expect(navigate).toHaveBeenCalledWith({ to: "/new", search: { project: "aoq-notes", host: undefined } });
});

it("opens the memory of a project in its own tab, and not for the shared tasks project", async () => {
	vi.spyOn(aoBridge.remotes, "taskTree").mockResolvedValue({ actor: "principal", progress: { done: 0, total: 0 }, tasks: [] });
	const local = [PILOT_PROJECT, "aoq-notes"].map(id => ({ id, name: id === PILOT_PROJECT ? "Shared tasks" : "Notes", sessions: [] } as unknown as WorkspaceSummary));
	render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
		<PilotWorkspace remoteId="paired" local={local} connected composing={false} sidebarOpen onRetry={vi.fn()}>{null}</PilotWorkspace>
	</TooltipProvider></QueryClientProvider>);
	expect(screen.queryByRole("button", { name: "Open Shared tasks memory" })).toBeNull();
	fireEvent.click(await screen.findByRole("button", { name: "Open Notes memory" }));
	expect(await screen.findByRole("tab", { name: /Notes memory/ })).toBeTruthy();
	expect(await screen.findByRole("region", { name: "Notes memory" })).toBeTruthy();
});

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("./ui/resizable", () => ({
	ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	ResizableHandle: () => null,
}));
// The real chat views need the daemon. These stand-ins show which view a tab opened.
vi.mock("./NewChatPage", async () => {
	const { PilotMachinePicker: Picker } = await import("./PilotWorkspace");
	return { NewChatPage: ({ projectId, hostId }: { projectId: string; hostId?: string }) =>
		<div data-testid="new-chat">{projectId}<Picker host={hostId} disabled={false} fallback={null} /></div> };
});
vi.mock("../lib/session-view-chunk", () => ({
	loadSessionView: async () => ({ SessionView: ({ sessionId, hostId }: { sessionId: string; hostId?: string }) =>
		<div data-testid="session-view">{(hostId ?? "local") + "/" + sessionId}</div> }),
}));
vi.mock("./CenterPanelShell", () => ({ CenterPanelShell: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
beforeEach(() => usePilotLayoutStore.setState({ layout: initialLayout(PILOT_PROJECT, "p1") }));
afterEach(() => {
	localStorage.removeItem("ao.pilot.project"); localStorage.removeItem("ao.pilot.agent-collapsed"); localStorage.removeItem(PILOT_LAYOUT_STORAGE_KEY);
	cleanup(); vi.restoreAllMocks(); navigate.mockReset();
});

const leaf: PilotTask = { id: "T-2", seq: 2, creator: "pc-worker", revision: 1, parent: "T-1", summary: false, title: "Run native check", state: "running", priority: "P2", owner: "claude", hosts: ["any"], execution_host: "the-closet" };
const group = { ...leaf, id: "T-1", seq: 1, parent: null, summary: true, state: "open", title: "Parent", progress: { done: 1, total: 2 }, children: [leaf, { ...leaf, id: "T-3", state: "done" }] };

it("archives closed work and can select the archived view", async () => {
	const task = { ...leaf, parent: null, state: "done", revision: 3 };
	mount(true, undefined, "principal", [task]);
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task: { ...task, archived_at: "2026-12-21" } });
	fireEvent.click(await screen.findByRole("button", { name: "Archive T-2" }));
	expect(change).toHaveBeenCalledWith(expect.objectContaining({ kind: "archive", id: task.id, revision: 3 }), PILOT_PROJECT);
	fireEvent.change(screen.getByLabelText("Task archive"), { target: { value: "archived" } });
	expect(screen.queryByText(task.title)).toBeNull();
});

const claimed = { ...leaf, parent: null, revision: 4, owner: "claude-1" };
const agent = (session: string | null, host = "pc") => ({ id: "claude-1", tier: "worker", role: "worker", provider: "claude-code", revision: 1, host, session });
const roles = (...agents: ReturnType<typeof agent>[]) => ({ actor: "principal", agents, requests: [], presets: [] });

it("lets the principal release a claim with a reason, and refuses an empty reason", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue(roles(agent("same")));
	mount(true, undefined, "principal", [claimed]);
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task: { ...claimed, state: "open", owner: null, revision: 5 } });
	fireEvent.click(await screen.findByRole("button", { name: "Release T-2" }));
	// The session still runs, so the dialog starts with no reason.
	const reason = await screen.findByLabelText("Reason");
	expect((reason as HTMLTextAreaElement).value).toBe("");
	expect((screen.getByRole("button", { name: "Release" }) as HTMLButtonElement).disabled).toBe(true);
	fireEvent.change(reason, { target: { value: "  The owner is idle.  " } });
	fireEvent.click(screen.getByRole("button", { name: "Release" }));
	await screen.findByText("T-2 released");
	expect(change).toHaveBeenCalledWith(expect.objectContaining({ kind: "release", id: "T-2", revision: 4, reason: "The owner is idle." }), PILOT_PROJECT);
	expect(screen.queryByLabelText("Reason")).toBeNull();
	expect(screen.queryByLabelText("Stranded claims")).toBeNull();
});

it("shows the claims of a stopped session to the principal and releases one", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue(roles(agent("gone")));
	mount(true, undefined, "principal", [claimed]);
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task: { ...claimed, state: "open", owner: null, revision: 5 } });
	const panel = await screen.findByRole("region", { name: "Stranded claims" });
	expect(panel.textContent).toContain("T-2 · Run native check");
	expect(panel.textContent).toContain("claude-1");
	expect(screen.getByText(/Owner stopped/)).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Release stranded T-2" }));
	// The reason starts with the cause. The principal can send it as it is.
	expect((await screen.findByLabelText("Reason") as HTMLTextAreaElement).value).toBe("The session that claimed this task stopped.");
	fireEvent.click(screen.getByRole("button", { name: "Release" }));
	await screen.findByText("T-2 released");
	expect(change).toHaveBeenCalledWith(expect.objectContaining({ kind: "release", id: "T-2", reason: "The session that claimed this task stopped." }), PILOT_PROJECT);
});

it("keeps the dialog open and shows the error when the home refuses a release", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue(roles(agent("same")));
	mount(true, undefined, "principal", [claimed]);
	vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ code: "TASK_STALE", error: "Stale" });
	fireEvent.click(await screen.findByRole("button", { name: "Release T-2" }));
	fireEvent.change(await screen.findByLabelText("Reason"), { target: { value: "Idle." } });
	fireEvent.click(screen.getByRole("button", { name: "Release" }));
	expect((await screen.findByRole("alert")).textContent).toContain("This task has changed");
	expect(screen.getByLabelText("Reason")).toBeTruthy();
});

it("does not call a running session stranded, and gives agents no release action", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue(roles(agent("same"), { ...agent("gone", "the-closet"), id: "other" }));
	mount(true, undefined, "pc-worker", [claimed]);
	await screen.findByText("Run native check");
	expect(screen.queryByRole("button", { name: "Release T-2" })).toBeNull();
	expect(screen.queryByRole("region", { name: "Stranded claims" })).toBeNull();
	cleanup();
	// A principal still sees no stranded claim while the owner's session runs.
	mount(true, undefined, "principal", [claimed]);
	await screen.findByRole("button", { name: "Release T-2" });
	expect(screen.queryByRole("region", { name: "Stranded claims" })).toBeNull();
	expect(screen.queryByText(/Owner stopped/)).toBeNull();
});

it("keeps the path to a matching task without altering the source tree", () => {
	const result = filterTasks([group], "CLOSET", "running");
	expect(result[0].id).toBe("T-1");
	expect(result[0].children).toEqual([leaf]);
	expect(group.children).toHaveLength(2);
	expect(filterTasks([group], "", "review")).toEqual([]);
});

function mount(connected: boolean, host?: string, actor = "pc-worker", tasks: PilotTask[] = [group], extra: object[] = []) {
	vi.spyOn(aoBridge.remotes, "taskTree").mockResolvedValue({ actor, progress: group.progress, tasks });
	const project = (hostId?: string) => ({ id: PILOT_PROJECT, hostId,
		sessions: [{ id: "same", title: hostId ? "Remote chat" : "Local chat", kind: "worker", provider: "codex" }, ...(hostId ? [] : extra)],
	}) as WorkspaceSummary;
	// The task tree and the new-agent form side by side, as a user opens them.
	usePilotLayoutStore.setState({ layout: { focused: "p2", root: { type: "split", id: "s1", dir: "row", children: [
		{ type: "pane", id: "p1", tabs: [{ kind: "tasks", project: PILOT_PROJECT }], active: "tasks:" + PILOT_PROJECT },
		{ type: "pane", id: "p2", tabs: [{ kind: "new", project: PILOT_PROJECT, host }], active: "new" },
	] } } });
	render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
		<PilotWorkspace remoteId="paired" local={[project()]} remote={[project("paired")]} connected={connected}
			composing sidebarOpen activeHost={host} onRetry={vi.fn()}>
			<PilotMachinePicker host={host} disabled={false} fallback={null} />
		</PilotWorkspace>
	</TooltipProvider></QueryClientProvider>);
}

it("permits the enrolled principal to edit another creator's open group only", async () => {
	mount(true, undefined, "principal");
	vi.spyOn(aoBridge.remotes, "taskDetails").mockResolvedValue({ task: group, dependencies: [], dependents: [] });
	fireEvent.click(await screen.findByRole("button", { name: "Edit T-1" }));
	expect((await screen.findByLabelText("Title")).matches(":disabled")).toBe(false);
	expect(screen.queryByLabelText("Edit T-2")).toBeNull();
	expect(screen.queryByLabelText("Edit T-3")).toBeNull();
});

it("keeps other creators' plans read-only without desktop enrollment", async () => {
	mount(true, undefined, "other-worker");
	await screen.findByText("Parent");
	expect(screen.queryByLabelText("Edit T-1")).toBeNull();
});

it("groups every shared project's agents by project and role, and keeps the collapsed state", async () => {
	vi.spyOn(aoBridge.remotes, "taskTree").mockResolvedValue({ actor: "pc-worker", progress: group.progress, tasks: [group] });
	const other = (hostId?: string) => ({ id: "aoq-other", name: "Other project", hostId,
		sessions: [{ id: "o1", title: "Other worker", kind: "worker", provider: "codex" }] }) as WorkspaceSummary;
	render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
		<PilotWorkspace remoteId="paired" connected composing sidebarOpen onRetry={vi.fn()}
			local={[{ id: PILOT_PROJECT, sessions: [{ id: "p-orch", title: "Lead", kind: "orchestrator", provider: "claude-code" }, { id: "w1", title: "Local chat", kind: "worker", provider: "codex" }] } as WorkspaceSummary, other()]}
			remote={[{ id: PILOT_PROJECT, hostId: "paired", sessions: [{ id: "w1", title: "Remote chat", kind: "worker", provider: "codex" }] } as WorkspaceSummary]}>
			<div />
		</PilotWorkspace>
	</TooltipProvider></QueryClientProvider>);
	// Agents of a project that is not selected show too, and each project lists its roles.
	expect(await screen.findByText("Other worker")).toBeTruthy();
	const shared = within(screen.getByRole("region", { name: "Shared tasks" }));
	expect(shared.getByRole("group", { name: "Shared tasks Orchestrator" })).toBeTruthy();
	expect(shared.getByRole("group", { name: "Shared tasks Worker" })).toBeTruthy();
	expect(shared.getByText("Remote chat")).toBeTruthy();
	expect(shared.getByText("Local chat")).toBeTruthy();
	expect(within(screen.getByRole("region", { name: "Other project" })).getByRole("group", { name: "Other project Worker" })).toBeTruthy();
	// Collapse a role group, then a project group. AO saves both on the device.
	fireEvent.click(shared.getByRole("button", { name: "Worker, 2 agents" }));
	expect(screen.queryByText("Remote chat")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Other project, 1 agent" }));
	expect(screen.queryByText("Other worker")).toBeNull();
	expect(JSON.parse(localStorage.getItem("ao.pilot.agent-collapsed")!).sort()).toEqual([PILOT_PROJECT + "/worker", "aoq-other"]);
	cleanup();
});

it("removes the data of the old manual agent groups", async () => {
	localStorage.setItem("ao.pilot.agent-groups." + PILOT_PROJECT, "{}");
	mount(true);
	await screen.findByText("Local chat");
	expect(localStorage.getItem("ao.pilot.agent-groups." + PILOT_PROJECT)).toBeNull();
	expect(screen.queryByRole("button", { name: "Add group" })).toBeNull();
});

it("shows PR and CI state on a task and opens that task from its session", async () => {
	const request: PilotTaskPR = {
		task_id: "T-2", url: "https://github.com/owner/repo/pull/17", number: 17, repository: "owner/repo",
		session: "same", host: "pc", state: "open", ci: "pending",
	};
	const task = { ...leaf, pull_requests: [request] };
	mount(true, undefined, "principal", [{ ...group, children: [task] }]);
	const link = await screen.findByRole("link", { name: "owner/repo #17" });
	expect(link).toHaveAttribute("href", request.url);
	expect(screen.getByText("Open · Pending")).toBeVisible();
	fireEvent.click(screen.getByText("Local chat"));
	fireEvent.click(await screen.findByRole("button", { name: "T-2 · Run native check" }));
	expect(screen.getByText(task.title).closest("button")).toHaveAttribute("aria-current", "true");
});

it("lists orchestrator sessions in the agent list with an Orchestrator label", async () => {
	mount(true, undefined, "pc-worker", [group], [{ id: "proj-orchestrator-1", title: "Project orchestrator", kind: "orchestrator", provider: "claude-code" }]);
	expect(await screen.findByText("Project orchestrator")).toBeTruthy();
	expect(screen.getByRole("group", { name: "Shared tasks Orchestrator" })).toBeTruthy();
	expect(screen.queryByText(/Local chat.*Orchestrator/)).toBeNull();
});

it("shows one project and tree with both chats, routing new agents by host", async () => {
	mount(true);
	expect(await screen.findByText("Parent")).toBeTruthy();
	expect(screen.getAllByRole("button", { name: "Shared tasks" })).toHaveLength(1);
	expect(screen.getByText("Local chat")).toBeTruthy();
	expect(screen.getByText("Remote chat")).toBeTruthy();
	fireEvent.click(screen.getByText("Parent"));
	expect(screen.queryByText("Run native check")).toBeNull();
	fireEvent.click(await screen.findByRole("button", { name: "the-closet" }));
	expect(navigate).toHaveBeenCalledWith({ to: "/new", search: { project: PILOT_PROJECT, host: "paired" }, replace: true });
});

it("applies and persists appearance from the pilot sidebar", async () => {
	const previous = useUiStore.getState().themePreference;
	try {
		mount(true);
		await screen.findByText("Parent");
		const theme = screen.getByLabelText("Theme");
		fireEvent.change(theme, { target: { value: "dark" } });
		expect(useUiStore.getState().themePreference).toBe("dark");
		expect(document.documentElement.dataset.theme).toBe("dark");
		fireEvent.change(theme, { target: { value: "light" } });
		expect(localStorage.getItem("ao.theme")).toBe("light");
		expect(document.documentElement.dataset.theme).toBe("light");
	} finally {
		useUiStore.getState().setThemePreference(previous);
	}
});

it("disables disconnected remote launches and permits an explicit switch back to PC", async () => {
	mount(false, "paired");
	await screen.findByText("Parent");
	expect((await screen.findByRole("button", { name: "the-closet" })).hasAttribute("disabled")).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "PC" }));
	expect(navigate).toHaveBeenCalledWith({ to: "/new", search: { project: PILOT_PROJECT, host: undefined }, replace: true });
});

it("creates a discovery task without a hypothesis and asks for review", async () => {
	mount(true, undefined, "principal");
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task: leaf });
	await screen.findByText("Parent");
	fireEvent.click(screen.getByText("New task"));
	fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Check the cause" } });
	fireEvent.change(screen.getByLabelText("Task type"), { target: { value: "discovery" } });
	for (const label of ["Question", "Background", "Method", "Expected output"]) {
		fireEvent.change(screen.getByLabelText(label), { target: { value: label } });
	}
	fireEvent.click(screen.getByLabelText("Require my review"));
	fireEvent.click(screen.getByRole("button", { name: "Create task" }));
	expect(change).toHaveBeenCalledWith(expect.objectContaining({ review: true, definition: {
		type: "discovery", question: "Question", background: "Background", method: "Method", expected_output: "Expected output",
	} }), PILOT_PROJECT);
});

it("returns the exact submission that the principal inspected", async () => {
	const task = { ...leaf, state: "review", reviewer: "principal", revision: 5, result: "Three tests passed.", evidence: "log3" };
	mount(true, undefined, "principal", [task]);
	vi.spyOn(aoBridge.remotes, "taskDetails").mockResolvedValue({ task, dependencies: [], dependents: [] });
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task });
	fireEvent.click(await screen.findByRole("button", { name: "Review T-2" }));
	expect(await screen.findByText("log3")).toBeTruthy();
	fireEvent.change(screen.getByLabelText("Review notes"), { target: { value: "Add the input." } });
	fireEvent.click(screen.getByText("Request changes"));
	expect(change).toHaveBeenCalledWith(expect.objectContaining({
		kind: "review", approve: false, id: task.id, revision: 5, body: "Add the input.",
	}), PILOT_PROJECT);
});

it("creates a restricted subtask with a prerequisite from the group row", async () => {
	mount(true);
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task: { ...leaf, id: "T-4" } });
	fireEvent.click(await screen.findByRole("button", { name: "Add subtask to T-1" }));
	fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Verify result" } });
	fireEvent.change(screen.getByRole("combobox", { name: "Priority" }), { target: { value: "P1" } });
	fireEvent.change(screen.getByRole("combobox", { name: "Allowed machines" }), { target: { value: "the-closet" } });
	fireEvent.click(screen.getByRole("checkbox", { name: /T-2/ }));
	expect((screen.getByRole("button", { name: "Create subtask" }) as HTMLButtonElement).disabled).toBe(true);
	for (const label of ["Objective", "Inputs", "Implementation", "Deliverables", "Verification"]) {
		fireEvent.change(screen.getByLabelText(label), { target: { value: label + " text" } });
	}
	fireEvent.click(screen.getByRole("button", { name: "Create subtask" }));
	expect(await screen.findByText("T-4 saved")).toBeTruthy();
	expect(change).toHaveBeenCalledWith(expect.objectContaining({ kind: "create", definition: expect.objectContaining({ type: "execution", objective: "Objective text" }), title: "Verify result", parent: "T-1", hosts: ["the-closet"], after: ["T-2"], priority: "P1" }), PILOT_PROJECT);
});

it("reuses the request ID on an uncertain save and guards group edits by revision", async () => {
	mount(true);
	vi.spyOn(aoBridge.remotes, "taskDetails").mockResolvedValue({ task: group, dependencies: [], dependents: [] });
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValueOnce({ error: "No response", code: "UNKNOWN" })
		.mockResolvedValueOnce({ task: group });
	fireEvent.click(await screen.findByRole("button", { name: "Edit T-1" }));
	fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Changed" } });
	fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
	fireEvent.click(await screen.findByRole("button", { name: "Retry save" }));
	expect(await screen.findByText("T-1 saved")).toBeTruthy();
	expect(change.mock.calls[0][0]).toMatchObject({ kind: "edit", id: "T-1", title: "Changed", revision: 1, hosts: [] });
	expect(change.mock.calls[0]).toEqual(change.mock.calls[1]);
});

const workspaces = [
	{ id: PILOT_PROJECT, name: "Shared tasks", sessions: [{ id: "s-orch", title: "Lead", kind: "orchestrator", provider: "codex" }] },
	{ id: "aoq-notes", name: "Notes", sessions: [{ id: "s-note", title: "Note writer", kind: "worker", provider: "codex" }] },
	{ id: "aoq-docs", name: "Docs", sessions: [] },
] as unknown as WorkspaceSummary[];

function renderPanes(props: Partial<Parameters<typeof PilotWorkspace>[0]> = {}) {
	vi.spyOn(aoBridge.remotes, "taskTree").mockImplementation(async id => ({ actor: "principal", progress: { done: 0, total: 0 }, tasks: [{ ...leaf, parent: null, title: "Task of " + id }] }));
	vi.spyOn(aoBridge.remotes, "taskDetails").mockResolvedValue({ task: leaf, dependencies: [], dependents: [] });
	const view = (extra: typeof props) => <QueryClientProvider client={client}><TooltipProvider>
		<PilotWorkspace remoteId="paired" local={workspaces} connected={false} composing={false} sidebarOpen onRetry={vi.fn()} {...props} {...extra}>{null}</PilotWorkspace>
	</TooltipProvider></QueryClientProvider>;
	const client = new QueryClient();
	const result = render(view({}));
	return { rerender: (extra: typeof props) => result.rerender(view(extra)) };
}

/** The tab names of each pane, in order. */
function paneTabs() {
	return screen.getAllByRole("tablist").map(list => Array.from(list.querySelectorAll("[role=tab]")).map(tab => tab.getAttribute("title")));
}

it("opens two projects and two chats side by side and selects a third project without a change to other panes", async () => {
	const { rerender } = renderPanes();
	await screen.findByText("Task of " + PILOT_PROJECT);
	fireEvent.click(screen.getByRole("button", { name: "Split right" }));
	fireEvent.click(screen.getByRole("button", { name: "Notes" }));
	await screen.findByText("Task of aoq-notes");
	fireEvent.click(screen.getAllByRole("button", { name: "Split right" })[1]);
	fireEvent.click(screen.getByText("Note writer"));
	expect(navigate).toHaveBeenLastCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "aoq-notes", sessionId: "s-note" } });
	fireEvent.click(screen.getAllByRole("button", { name: "Split down" })[2]);
	// Shared tasks is open, so the project shows its agents and focuses the first pane.
	fireEvent.click(screen.getByRole("button", { name: "Shared tasks" }));
	expect(usePilotLayoutStore.getState().layout.focused).toBe("p1");
	fireEvent.pointerDown(screen.getByText("Select a project or an agent to open it here."));
	fireEvent.click(screen.getByText("Lead"));
	expect(await screen.findAllByTestId("session-view")).toHaveLength(2);
	expect(paneTabs()).toEqual([["Shared tasks"], ["Notes"], ["Note writer"], ["Lead"]]);
	// The URL now names the Lead chat.
	rerender({ routeProject: PILOT_PROJECT, activeId: "s-orch" });
	expect(paneTabs()).toEqual([["Shared tasks"], ["Notes"], ["Note writer"], ["Lead"]]);

	// Focus the second pane, then select a third project.
	fireEvent.pointerDown(screen.getByText("Task of aoq-notes"));
	expect(navigate).toHaveBeenLastCalledWith({ to: "/" });
	fireEvent.click(screen.getByRole("button", { name: "Docs" }));
	expect(await screen.findByText("Task of aoq-docs")).toBeTruthy();
	expect(paneTabs()).toEqual([["Shared tasks"], ["Notes", "Docs"], ["Note writer"], ["Lead"]]);
	expect(screen.getByText("Task of " + PILOT_PROJECT)).toBeTruthy();
	expect(screen.getAllByTestId("session-view").map(node => node.textContent)).toEqual(["local/s-note", "local/s-orch"]);

	// A project that is open shows where it is. It does not open a copy.
	fireEvent.click(screen.getByRole("button", { name: "Shared tasks" }));
	expect(paneTabs()).toEqual([["Shared tasks"], ["Notes", "Docs"], ["Note writer"], ["Lead"]]);
	expect(usePilotLayoutStore.getState().layout.focused).toBe("p1");
});

it("shows the project and role of each chat and closes a pane with its last tab", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue({ actor: "principal", requests: [],
		agents: [{ id: "codex-1", tier: "planner", role: "planner", provider: "codex", host: "pc", session: "s-note", revision: 2 }], presets: [] });
	renderPanes();
	fireEvent.click(screen.getByRole("button", { name: "Split right" }));
	fireEvent.click(screen.getByRole("button", { name: "Notes" }));
	fireEvent.click(await screen.findByText("Note writer"));
	expect(await screen.findByText("Notes · Planner")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Shared tasks" }));
	fireEvent.click(screen.getByText("Lead"));
	expect(await screen.findByText("Shared tasks · Orchestrator")).toBeTruthy();
	expect(screen.getAllByText("PC").length).toBeGreaterThan(0);

	fireEvent.click(screen.getByRole("button", { name: "Close Notes" }));
	fireEvent.click(screen.getByRole("button", { name: "Close Note writer" }));
	expect(paneTabs()).toEqual([["Shared tasks", "Lead"]]);
});

it("opens the chat of a link in the focused pane and gives a started agent the place of its form", async () => {
	const { rerender } = renderPanes();
	rerender({ routeProject: "aoq-notes", activeId: "s-note" });
	expect(await screen.findByTestId("session-view")).toHaveTextContent("local/s-note");
	expect(paneTabs()).toEqual([["Shared tasks", "Note writer"]]);

	fireEvent.click(screen.getByRole("button", { name: "Start a new agent" }));
	expect(navigate).toHaveBeenLastCalledWith({ to: "/new", search: { project: "aoq-notes", host: undefined } });
	rerender({ routeProject: "aoq-notes", composing: true });
	expect(await screen.findByTestId("new-chat")).toHaveTextContent("aoq-notes");
	expect(paneTabs()).toEqual([["Shared tasks", "Note writer", "New agent"]]);
	rerender({ routeProject: PILOT_PROJECT, activeId: "s-orch" });
	expect(paneTabs()).toEqual([["Shared tasks", "Note writer", "Lead"]]);
});

it("restores the saved layout and removes tabs for agents and projects that do not exist", async () => {
	const saved: PilotLayout = { focused: "b", root: { type: "split", id: "s", dir: "column", children: [
		{ type: "pane", id: "a", tabs: [{ kind: "tasks", project: "aoq-notes" }, { kind: "chat", project: "aoq-notes", session: "gone" }], active: "chat::gone" },
		{ type: "pane", id: "b", tabs: [{ kind: "tasks", project: "aoq-removed" }, { kind: "chat", project: "aoq-docs", session: "remote", host: "paired" }] },
	] } };
	localStorage.setItem(PILOT_LAYOUT_STORAGE_KEY, JSON.stringify(saved));
	const { readPilotLayout } = await import("../stores/pilot-layout-store");
	usePilotLayoutStore.setState({ layout: readPilotLayout() });
	const { rerender } = renderPanes();
	// The local list removes the missing local chat. The remote chat waits for its host.
	expect(paneTabs()).toEqual([["Notes"], ["aoq-removed", "remote"]]);
	rerender({ connected: true, remoteReady: true, remote: [] });
	expect(paneTabs()).toEqual([["Notes"]]);
	expect(JSON.parse(localStorage.getItem(PILOT_LAYOUT_STORAGE_KEY)!).root).toEqual({ type: "pane", id: "a", tabs: [{ kind: "tasks", project: "aoq-notes" }], active: "tasks:aoq-notes" });
});

it("keeps the focused pane when a view in another pane takes the input focus", async () => {
	renderPanes();
	fireEvent.click(screen.getByRole("button", { name: "Split right" }));
	fireEvent.click(screen.getByRole("button", { name: "Start a new agent" }));
	const form = await screen.findByTestId("new-chat");
	fireEvent.pointerDown(await screen.findByText("Task of " + PILOT_PROJECT));
	expect(usePilotLayoutStore.getState().layout.focused).toBe("p1");
	// The composer of the new-agent form focuses itself.
	fireEvent.focus(form);
	fireEvent.focusIn(form);
	expect(usePilotLayoutStore.getState().layout.focused).toBe("p1");
	fireEvent.click(screen.getByRole("button", { name: "Docs" }));
	expect(paneTabs()).toEqual([["Shared tasks", "Docs"], ["New agent"]]);
	// A key inside a pane focuses it.
	fireEvent.keyUp(form, { key: "a" });
	expect(usePilotLayoutStore.getState().layout.focused).not.toBe("p1");
});

it("does not open a closed tab again when its URL arrives late", async () => {
	usePilotLayoutStore.setState({ layout: { focused: "p1", root: { type: "split", id: "s1", dir: "row", children: [
		{ type: "pane", id: "p1", tabs: [{ kind: "tasks", project: PILOT_PROJECT }], active: "tasks:" + PILOT_PROJECT },
		{ type: "pane", id: "p2", tabs: [{ kind: "new", project: "aoq-notes" }], active: "new" },
	] } } });
	const { rerender } = renderPanes();
	// The press on the close button focuses the pane and asks for its URL. The click closes it.
	const close = await screen.findByRole("button", { name: "Close New agent" });
	fireEvent.pointerDown(close);
	expect(navigate).toHaveBeenLastCalledWith({ to: "/new", search: { project: "aoq-notes", host: undefined } });
	fireEvent.click(close);
	expect(paneTabs()).toEqual([["Shared tasks"]]);
	navigate.mockClear();
	rerender({ routeProject: "aoq-notes", composing: true });
	expect(paneTabs()).toEqual([["Shared tasks"]]);
	expect(navigate).toHaveBeenLastCalledWith({ to: "/" });
});

it("shows an old task as not assessed and an assessed task with its review outcome", async () => {
	const assessed = { ...leaf, id: "T-4", parent: null, title: "Risky change", reviewer: "principal", review_outcome: "approved_after_return",
		review_returns: 2, assessment: { judgement: "medium", risk: "high", scope: "large", reason: "It changes a shared contract.",
			skills: ["go"], allowed_agents: ["claude-code"] } };
	const old = { ...leaf, id: "T-5", parent: null, title: "Old task" };
	mount(true, undefined, "principal", [assessed, old]);
	await screen.findByText("Risky change");
	for (const name of ["Risky change", "Old task"]) fireEvent.click(screen.getByText(name));
	expect(screen.getByText("Judgement medium · Risk high · Scope large")).toBeTruthy();
	expect(screen.getByText("It changes a shared contract.")).toBeTruthy();
	expect(screen.getByText("Approved after 2 returns")).toBeTruthy();
	expect(screen.getByText("Not assessed")).toBeTruthy();
	expect(screen.getByText(/High risk/)).toBeTruthy();
});

it("lets the principal create an assessed task and change one attribute", async () => {
	mount(true, undefined, "principal");
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task: leaf });
	await screen.findByText("Parent");
	fireEvent.click(screen.getByText("New task"));
	fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Plan the move" } });
	for (const label of ["Objective", "Inputs", "Implementation", "Deliverables", "Verification"]) {
		fireEvent.change(screen.getByLabelText(label), { target: { value: label } });
	}
	// A part of an assessment is not enough.
	fireEvent.change(screen.getByLabelText("Risk"), { target: { value: "high" } });
	expect(screen.getByText(/Set the judgement, the risk, the scope and the reason/)).toBeTruthy();
	expect((screen.getByRole("button", { name: "Create task" }) as HTMLButtonElement).disabled).toBe(true);
	fireEvent.change(screen.getByLabelText("Judgement"), { target: { value: "low" } });
	fireEvent.change(screen.getByLabelText("Scope"), { target: { value: "large" } });
	expect(screen.getByText(/This task is large/)).toBeTruthy();
	expect(screen.getByText(/reviewed by you/)).toBeTruthy();
	fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "It moves data." } });
	fireEvent.change(screen.getByLabelText("Skills"), { target: { value: "go, desktop-verify" } });
	fireEvent.click(screen.getByRole("button", { name: "Create task" }));
	expect(change).toHaveBeenCalledWith(expect.objectContaining({ kind: "create", assessment: {
		judgement: "low", risk: "high", scope: "large", reason: "It moves data.", skills: ["go", "desktop-verify"], allowed_agents: [],
	} }), PILOT_PROJECT);
});

it("changes one attribute of an assessed task and keeps the others", async () => {
	const task = { ...leaf, parent: null, title: "Assessed", revision: 3, creator: "principal", state: "open", owner: null, execution_host: null,
		definition: { type: "execution" as const, objective: "O", inputs: "I", implementation: "M", deliverables: "D", verification: "V" },
		assessment: { judgement: "low", risk: "low", scope: "small", reason: "The change is small.", skills: ["go"] } };
	mount(true, undefined, "principal", [task]);
	vi.spyOn(aoBridge.remotes, "taskDetails").mockResolvedValue({ task, dependencies: [], dependents: [] });
	const change = vi.spyOn(aoBridge.remotes, "changePlan").mockResolvedValue({ task });
	fireEvent.click(await screen.findByRole("button", { name: "Edit T-2" }));
	fireEvent.change(await screen.findByLabelText("Risk"), { target: { value: "high" } });
	fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
	expect(change).toHaveBeenCalledWith(expect.objectContaining({ kind: "edit", id: "T-2", revision: 3, assessment: {
		judgement: "low", risk: "high", scope: "small", reason: "The change is small.", skills: ["go"], allowed_agents: [],
	} }), PILOT_PROJECT);
});

it("shows an empty allowed-agents list as not set", async () => {
	const task = { ...leaf, id: "T-6", parent: null, title: "Open to all", assessment: { judgement: "low", risk: "low", scope: "small",
		reason: "The change is small.", skills: [], allowed_agents: null } };
	mount(true, undefined, "principal", [task]);
	fireEvent.click(await screen.findByText("Open to all"));
	expect(screen.getByText("Allowed agents")).toBeTruthy();
	expect(screen.getByText("Not set")).toBeTruthy();
});

const dependencyTree = (): PilotTask[] => {
	const child = (id: string, parent: string, extra: Partial<PilotTask> = {}): PilotTask => ({ ...leaf, id, seq: Number(id.slice(2)), parent, state: "open", title: "Task " + id, ...extra });
	const alpha = { ...group, id: "T-10", seq: 10, title: "Alpha", progress: { done: 0, total: 3 }, children: [
		child("T-5", "T-10", { dependencies: ["T-4"] }), child("T-4", "T-10"), child("T-7", "T-10", { dependencies: ["T-4"] })] };
	const beta = { ...group, id: "T-20", seq: 20, title: "Beta", progress: { done: 0, total: 1 }, children: [child("T-6", "T-20", { dependencies: ["T-4"] })] };
	return [alpha, beta];
};
const row = (id: string) => within(document.getElementById("pilot-task-" + id)!);

it("shows Ready and Waiting with the prerequisites, and what each task blocks", async () => {
	mount(true, undefined, "principal", dependencyTree());
	await screen.findByText("Task T-4");
	const order = ["T-4", "T-5", "T-7"].map(id => document.getElementById("pilot-task-" + id)!);
	expect(order[0].compareDocumentPosition(order[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	expect(row("T-4").getByText("Ready")).toBeTruthy();
	expect(row("T-5").getByText("Waiting")).toBeTruthy();
	expect(row("T-5").getByText(/Waits for/).textContent).toBe("Waits for T-4");
	const blocks = row("T-4").getByText("Blocks 3");
	expect(blocks.getAttribute("title")).toBe("T-5, T-7, T-6");
	expect(blocks.getAttribute("aria-label")).toBe("Blocks 3 tasks: T-5, T-7, T-6");
	expect(row("T-4").queryByText(/Waits for/)).toBeNull();
});

it("filters by Ready and Waiting", async () => {
	mount(true, undefined, "principal", dependencyTree());
	await screen.findByText("Task T-4");
	fireEvent.change(screen.getByLabelText("Filter tasks"), { target: { value: "waiting" } });
	expect(screen.queryByText("Task T-4")).toBeNull();
	expect(screen.getByText("Task T-5")).toBeTruthy();
	fireEvent.change(screen.getByLabelText("Filter tasks"), { target: { value: "ready" } });
	expect(screen.getByText("Task T-4")).toBeTruthy();
	expect(screen.queryByText("Task T-5")).toBeNull();
});

it("opens a closed group and highlights the task when a label names it from another group", async () => {
	const scroll = vi.fn();
	Element.prototype.scrollIntoView = scroll;
	mount(true, undefined, "principal", dependencyTree());
	await screen.findByText("Task T-4");
	fireEvent.click(screen.getByRole("button", { name: /Alpha/ }));
	expect(screen.queryByText("Task T-4")).toBeNull();
	fireEvent.click(row("T-6").getByRole("button", { name: "Show T-4" }));
	expect((await screen.findByText("Task T-4")).closest("li")!.className).toContain("pilot-focus");
	expect(scroll).toHaveBeenCalled();
});

it("moves the last tab of a pane to another pane from the tab menu, and the empty pane closes", async () => {
	mount(true);
	const [tasksTab] = await screen.findAllByRole("tab");
	expect(panes(usePilotLayoutStore.getState().layout.root)).toHaveLength(2);
	fireEvent.contextMenu(tasksTab);
	// Move left and right are the only reorder items, and a pane with one tab cannot split.
	expect(screen.queryByRole("menuitem", { name: "Move to a new pane on the right" })).toBeNull();
	fireEvent.click(await screen.findByRole("menuitem", { name: "Move to pane 2" }));
	const layout = usePilotLayoutStore.getState().layout;
	expect(panes(layout.root)).toHaveLength(1);
	expect(panes(layout.root)[0].tabs.map(tabKey)).toEqual(["new", "tasks:" + PILOT_PROJECT]);
	expect(layout.focused).toBe("p2");
});

it("splits a pane from the tab menu when the pane has more than one tab", async () => {
	mount(true);
	await screen.findAllByRole("tab");
	// The new-agent form moves into the first pane, so that pane has two tabs and the other pane closes.
	act(() => usePilotLayoutStore.getState().drop({ kind: "new", project: PILOT_PROJECT }, { pane: "p1", zone: "middle" }));
	const [tasksTab] = await screen.findAllByRole("tab");
	expect(screen.getAllByRole("tab")).toHaveLength(2);
	fireEvent.contextMenu(tasksTab);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Move to a new pane on the right" }));
	const after = panes(usePilotLayoutStore.getState().layout.root);
	expect(after.map(pane => pane.tabs.map(tabKey))).toEqual([["new"], ["tasks:" + PILOT_PROJECT]]);
});
