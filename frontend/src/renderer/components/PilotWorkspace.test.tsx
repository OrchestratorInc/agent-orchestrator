import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { PILOT_PROJECT, type PilotTask } from "../../shared/pilot-tree";
import type { WorkspaceSummary } from "../types/workspace";
import { PilotMachinePicker, PilotWorkspace, filterTasks } from "./PilotWorkspace";

import { dependencyLayout } from "./PilotDependencies";
import { useUiStore } from "../stores/ui-store";

it("checks for desktop updates from the task workspace", async () => {
	const check = vi.spyOn(aoBridge.updates, "check").mockResolvedValue(undefined);
	mount(true);
	fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
	expect(check).toHaveBeenCalledOnce();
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

it("switches project queues and scopes the chat target and details by project", async () => {
	const read = vi.spyOn(aoBridge.remotes, "taskTree").mockImplementation(async id => ({
		actor: "principal", progress: { done: 0, total: 1 }, tasks: [{ ...leaf, title: id!, parent: null }],
	}));
	const details = vi.spyOn(aoBridge.remotes, "taskDetails").mockResolvedValue({ task: leaf, dependencies: [], dependents: [] });
	const local = [PILOT_PROJECT, "aoq-notes"].map(id => ({ id, name: id === PILOT_PROJECT ? "Shared tasks" : "Notes", sessions: [] } as unknown as WorkspaceSummary));
	render(<QueryClientProvider client={new QueryClient()}>
		<PilotWorkspace remoteId="paired" local={local} connected composing={false} sidebarOpen onRetry={vi.fn()}>{null}</PilotWorkspace>
	</QueryClientProvider>);
	await screen.findByText(PILOT_PROJECT);
	fireEvent.click(screen.getByText("Notes"));
	fireEvent.click(await screen.findByText("aoq-notes"));
	expect(read).toHaveBeenCalledWith("aoq-notes");
	expect(details).toHaveBeenCalledWith("T-2", "aoq-notes");
	expect(screen.queryByText(PILOT_PROJECT)).toBeNull();
	fireEvent.click(screen.getByText("New agent"));
	expect(navigate).toHaveBeenCalledWith({ to: "/new", search: { project: "aoq-notes", host: undefined } });
});

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("./ui/resizable", () => ({
	ResizablePanelGroup: "div", ResizablePanel: "div", ResizableHandle: () => null,
}));
afterEach(() => { localStorage.removeItem("ao.pilot.project"); localStorage.removeItem("ao.pilot.agent-groups." + PILOT_PROJECT); cleanup(); vi.restoreAllMocks(); navigate.mockReset(); });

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
	render(<QueryClientProvider client={new QueryClient()}>
		<PilotWorkspace remoteId="paired" local={[project()]} remote={[project("paired")]} connected={connected}
			composing sidebarOpen activeHost={host} onRetry={vi.fn()}>
			<PilotMachinePicker host={host} disabled={false} fallback={null} />
		</PilotWorkspace>
	</QueryClientProvider>);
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

it("groups agents from either machine without mixing identical session IDs", async () => {
	mount(true);
	fireEvent.click(await screen.findByRole("button", { name: "Add group" }));
	fireEvent.change(screen.getByLabelText("Group name"), { target: { value: "Build team" } });
	fireEvent.click(screen.getByRole("button", { name: "Save group" }));
	const groupSelect = screen.getByLabelText("Move Remote chat to group") as HTMLSelectElement;
	const id = groupSelect.options[1].value;
	fireEvent.change(groupSelect, { target: { value: id } });
	expect((screen.getByLabelText("Move Local chat to group") as HTMLSelectElement).value).toBe("");
	const group = screen.getByRole("button", { name: "Build team, 1 agent" });
	fireEvent.click(group);
	expect(screen.queryByText("Remote chat")).toBeNull();
	expect(screen.getByText("Local chat")).toBeTruthy();
	const layout = JSON.parse(localStorage.getItem("ao.pilot.agent-groups." + PILOT_PROJECT)!);
	expect(layout.groups[0].collapsed).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "Remove Build team" }));
	expect(screen.getByText("Remote chat")).toBeTruthy();
});

it("lists orchestrator sessions in the agent list with an Orchestrator label", async () => {
	mount(true, undefined, "pc-worker", [group], [{ id: "proj-orchestrator-1", title: "Project orchestrator", kind: "orchestrator", provider: "claude-code" }]);
	expect(await screen.findByText("Project orchestrator")).toBeTruthy();
	expect(screen.getByText(/Claude · Orchestrator/)).toBeTruthy();
	expect(screen.queryByText(/Local chat.*Orchestrator/)).toBeNull();
});

it("shows one project and tree with both chats, routing new agents by host", async () => {
	mount(true);
	expect(await screen.findByText("Parent")).toBeTruthy();
	expect(screen.getAllByText("Shared tasks")).toHaveLength(1);
	expect(screen.getByText("Local chat")).toBeTruthy();
	expect(screen.getByText("Remote chat")).toBeTruthy();
	fireEvent.click(screen.getByText("Parent"));
	expect(screen.queryByText("Run native check")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "the-closet" }));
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
	expect(screen.getByRole("button", { name: "the-closet" }).hasAttribute("disabled")).toBe(true);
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
