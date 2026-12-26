import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { PilotTask } from "../../shared/pilot-tree";
import { DependencyGraph } from "./PilotDependencies";
import { taskActions, type TaskAction } from "./PilotDependencyMenu";

const task = (id: string, extra: Partial<PilotTask> = {}): PilotTask => ({
	id, seq: Number(id.slice(2)), creator: "pc-worker", revision: 4, parent: "T-10", summary: false, title: "Task " + id,
	state: "open", priority: "P2", owner: null, hosts: ["any"], execution_host: null, ...extra,
});
const kinds = (actions: TaskAction[]) => actions.map(a => a.kind === "remove" ? "remove " + a.prerequisite : a.kind);

it("offers only the actions that the user can do in the task state", () => {
	const open = task("T-5", { dependencies: ["T-1", "T-2"] });
	expect(kinds(taskActions(open, "principal", false))).toEqual(["edit", "add", "remove T-1", "remove T-2", "move"]);
	// The creator can plan their own open task, but cannot archive.
	expect(kinds(taskActions(open, "pc-worker", false))).toEqual(["edit", "add", "remove T-1", "remove T-2", "move"]);
	expect(taskActions(open, "other-worker", false)).toEqual([]);
	const running = task("T-5", { state: "running", dependencies: ["T-1"] });
	expect(taskActions(running, "principal", false)).toEqual([]);
	const review = task("T-5", { state: "review", reviewer: "principal" });
	expect(kinds(taskActions(review, "principal", false))).toEqual(["approve", "return"]);
	expect(taskActions(review, "pc-worker", false)).toEqual([]);
	expect(taskActions({ ...review, reviewer: "planner" }, "principal", false)).toEqual([]);
	const done = task("T-5", { state: "done" });
	expect(kinds(taskActions(done, "principal", true))).toEqual(["archive"]);
	expect(taskActions(done, "pc-worker", true)).toEqual([]);
	expect(kinds(taskActions({ ...done, archived_at: "2026-12-21" }, "principal", true))).toEqual(["restore"]);
	// An archived open task cannot be planned.
	expect(taskActions({ ...open, archived_at: "2026-12-21" }, "principal", false)).toEqual([]);
});

beforeAll(() => {
	Element.prototype.scrollIntoView = vi.fn();
	Element.prototype.hasPointerCapture = vi.fn(() => false);
	Element.prototype.releasePointerCapture = vi.fn();
});
afterEach(cleanup);

const alpha = task("T-10", { parent: null, summary: true, title: "Alpha" });
const beta = task("T-20", { parent: null, summary: true, title: "Beta" });
const t4 = task("T-4");
const t5 = task("T-5", { dependencies: ["T-4"] });
const t7 = task("T-7", { dependencies: ["T-5"] });
const t8 = task("T-8", { parent: "T-20" });
const done = task("T-9", { state: "done" });
const tree = (): PilotTask[] => [{ ...alpha, children: [t4, t5, t7, done] }, { ...beta, children: [t8] }];

function mount(actor = "principal", archiveAllowed = (id: string) => id === "T-9") {
	const apply = vi.fn(), archive = vi.fn(), plan = vi.fn();
	const all = tree();
	render(<DependencyGraph tasks={all} tree={all} actor={actor} plan={plan} apply={apply} archive={archive} archiveAllowed={archiveAllowed} />);
	return { apply, archive, plan, user: userEvent.setup() };
}
const open = (user: ReturnType<typeof userEvent.setup>, id: string) => user.click(screen.getByRole("button", { name: "Actions for " + id }));

it("shows the menu items of an open task and edits through the plan dialog", async () => {
	const { user, plan } = mount();
	await open(user, "T-5");
	expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["Edit", "Add prerequisite…", "Remove prerequisite T-4", "Move to group"]);
	await user.click(screen.getByRole("menuitem", { name: "Edit" }));
	expect(plan).toHaveBeenCalledWith({ edit: expect.objectContaining({ id: "T-5" }) });
});

it("removes a prerequisite with the task revision", async () => {
	const { user, apply } = mount();
	await open(user, "T-5");
	await user.click(screen.getByRole("menuitem", { name: "Remove prerequisite T-4" }));
	expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "remove", id: "T-5", revision: 4, prerequisite: "T-4" }), "T-5 no longer waits for T-4");
});

it("moves a task to another group or to the top level", async () => {
	const { user, apply } = mount();
	await open(user, "T-5");
	await user.click(screen.getByRole("menuitem", { name: "Move to group" }));
	// The task is in Alpha, so Alpha is not a destination.
	expect(screen.queryByRole("menuitem", { name: /T-10/ })).toBeNull();
	// A pointer that leaves the sub trigger closes the sub menu in jsdom, so click the item directly.
	fireEvent.click(screen.getByRole("menuitem", { name: "T-20 · Beta" }));
	expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "move", id: "T-5", parent: "T-20" }), "T-5 moved to T-20");
});

it("lists only prerequisites that cannot make a loop and adds the one that the user picks", async () => {
	const { user, apply } = mount();
	await open(user, "T-4");
	await user.click(screen.getByRole("menuitem", { name: "Add prerequisite…" }));
	const dialog = within(await screen.findByRole("dialog"));
	// T-5 waits for T-4 and T-7 waits for T-5, so neither can be a prerequisite of T-4.
	expect(dialog.queryByRole("button", { name: /T-5/ })).toBeNull();
	expect(dialog.queryByRole("button", { name: /T-7/ })).toBeNull();
	expect(dialog.queryByRole("button", { name: /T-4 ·/ })).toBeNull();
	expect(dialog.getAllByRole("button").map(button => button.textContent).filter(text => text?.startsWith("T-"))).toEqual(["T-9 · Task T-9", "T-8 · Task T-8"]);
	await user.click(dialog.getByRole("button", { name: /T-8/ }));
	expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "add", id: "T-4", prerequisite: "T-8" }), "T-4 now waits for T-8");
	expect(screen.queryByRole("dialog")).toBeNull();
});

it("archives a closed task through the same menu and opens from a right click", async () => {
	const { archive } = mount();
	const node = screen.getByText("Task T-9").closest(".pilot-node")!;
	fireEvent.contextMenu(node);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
	expect(archive).toHaveBeenCalledWith(expect.objectContaining({ id: "T-9" }));
});

it("shows no actions to a user who cannot change the task", async () => {
	const { user } = mount("someone-else");
	await open(user, "T-5");
	expect(screen.getByRole("menuitem", { name: "No actions" }).getAttribute("aria-disabled")).toBe("true");
});
