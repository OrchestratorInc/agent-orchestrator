import { describe, expect, it } from "vitest";
import {
	activeTab, closeTab, findTab, focusedPane, initialLayout, panes, parseLayout, pruneTabs, replaceTab, revealTab, splitPane, tabKey,
	type PilotLayout, type PilotTab,
} from "./pilot-layout";

const tasksA: PilotTab = { kind: "tasks", project: "aoq-a" };
const tasksB: PilotTab = { kind: "tasks", project: "aoq-b" };
const tasksC: PilotTab = { kind: "tasks", project: "aoq-c" };
const chat1: PilotTab = { kind: "chat", project: "aoq-a", session: "s1" };
const chat2: PilotTab = { kind: "chat", project: "aoq-b", session: "s2", host: "closet" };

/** Two projects and two chats side by side, in four panes. */
function fourPanes(): PilotLayout {
	let layout = initialLayout("aoq-a", "p1");
	layout = revealTab(splitPane(layout, "p1", "row", "p2"), tasksB);
	layout = revealTab(splitPane(layout, "p2", "row", "p3"), chat1);
	return revealTab(splitPane(layout, "p3", "row", "p4"), chat2);
}

function snapshot(layout: PilotLayout) {
	return panes(layout.root).map(pane => ({ id: pane.id, tabs: pane.tabs.map(tabKey), active: pane.active }));
}

describe("selection rules", () => {
	it("opens a closed tab in the focused pane and changes no other pane", () => {
		const before = fourPanes();
		const after = revealTab({ ...before, focused: "p2" }, tasksC);
		const [p1, p2, p3, p4] = snapshot(after);
		expect(p2).toEqual({ id: "p2", tabs: [tabKey(tasksB), tabKey(tasksC)], active: tabKey(tasksC) });
		expect([p1, p3, p4]).toEqual(snapshot(before).filter(pane => pane.id !== "p2"));
		expect(after.focused).toBe("p2");
	});

	it("shows an open tab where it is and focuses its pane", () => {
		let layout = revealTab(fourPanes(), tasksC);
		layout = revealTab({ ...layout, focused: "p1" }, chat1);
		expect(findTab(layout, tabKey(chat1))?.pane.id).toBe("p3");
		expect(layout.focused).toBe("p3");
		expect(snapshot(layout).flatMap(pane => pane.tabs).filter(key => key === tabKey(chat1))).toHaveLength(1);
		const p4 = panes(layout.root).find(pane => pane.id === "p4")!;
		expect(activeTab(p4)).toEqual(tasksC);
	});

	it("adds a new tab after the active tab", () => {
		let layout = revealTab(revealTab(initialLayout("aoq-a", "p1"), tasksB), chat1);
		layout = revealTab({ ...layout, root: { ...layout.root, active: tabKey(tasksA) } as PilotLayout["root"] }, tasksC);
		expect(snapshot(layout)[0].tabs).toEqual([tasksA, tasksC, tasksB, chat1].map(tabKey));
	});

	it("keeps one new-agent form and updates its project and host", () => {
		let layout = revealTab(initialLayout("aoq-a", "p1"), { kind: "new", project: "aoq-a" });
		layout = revealTab(layout, { kind: "new", project: "aoq-b", host: "closet" });
		expect(snapshot(layout)[0].tabs).toEqual([tabKey(tasksA), "new"]);
		expect(findTab(layout, "new")?.tab).toEqual({ kind: "new", project: "aoq-b", host: "closet" });
	});

	it("puts a started chat in the place of the new-agent form", () => {
		let layout = revealTab(initialLayout("aoq-a", "p1"), { kind: "new", project: "aoq-a" });
		layout = replaceTab(layout, "new", chat1);
		expect(snapshot(layout)[0]).toEqual({ id: "p1", tabs: [tabKey(tasksA), tabKey(chat1)], active: tabKey(chat1) });
	});
});

describe("split and close", () => {
	it("adds a sibling in the same direction and splits the pane's size", () => {
		let layout = splitPane(initialLayout("aoq-a", "p1"), "p1", "row", "p2");
		layout = { ...layout, root: { ...layout.root, sizes: [60, 40] } as PilotLayout["root"] };
		layout = splitPane(layout, "p1", "row", "p3");
		expect(layout.root.type === "split" && layout.root.children.map(child => child.id)).toEqual(["p1", "p3", "p2"]);
		expect(layout.root.type === "split" && layout.root.sizes).toEqual([30, 30, 40]);
		expect(layout.focused).toBe("p3");
		expect(focusedPane(layout).tabs).toEqual([]);
	});

	it("nests a split in the other direction", () => {
		const layout = splitPane(splitPane(initialLayout("aoq-a", "p1"), "p1", "row", "p2"), "p2", "column", "p3");
		expect(layout.root.type === "split" && layout.root.dir).toBe("row");
		const right = layout.root.type === "split" ? layout.root.children[1] : undefined;
		expect(right?.type === "split" && [right.dir, right.children.map(child => child.id)]).toEqual(["column", ["p2", "p3"]]);
	});

	it("closes the pane with its last tab and focuses a neighbor", () => {
		const layout = closeTab({ ...fourPanes(), focused: "p3" }, "p3", tabKey(chat1));
		expect(snapshot(layout).map(pane => pane.id)).toEqual(["p1", "p2", "p4"]);
		expect(layout.focused).toBe("p2");
	});

	it("collapses a split that has one child left", () => {
		const layout = closeTab(splitPane(initialLayout("aoq-a", "p1"), "p1", "column", "p2"), "p1", tabKey(tasksA));
		expect(layout.root).toEqual({ type: "pane", id: "p2", tabs: [] });
	});

	it("keeps an empty pane when the last pane closes", () => {
		const layout = closeTab(initialLayout("aoq-a", "p1"), "p1", tabKey(tasksA));
		expect(layout).toEqual({ root: { type: "pane", id: "p1", tabs: [] }, focused: "p1" });
	});

	it("shows the next tab when the active tab closes", () => {
		const layout = closeTab(revealTab(revealTab(initialLayout("aoq-a", "p1"), tasksB), chat1), "p1", tabKey(tasksB));
		expect(snapshot(layout)[0]).toEqual({ id: "p1", tabs: [tabKey(tasksA), tabKey(chat1)], active: tabKey(chat1) });
	});
});

describe("save and restore", () => {
	it("restores a saved layout", () => {
		const layout = fourPanes();
		expect(parseLayout(JSON.stringify(layout))).toEqual(layout);
	});

	it("keeps one memory tab for each project, apart from its tasks tab", () => {
		const memory = { kind: "memory", project: "aoq-a" } as const;
		expect(tabKey(memory)).toBe("memory:aoq-a");
		const layout = revealTab(revealTab(revealTab(initialLayout("aoq-a", "p1"), memory), memory), { kind: "memory", project: "aoq-b" });
		expect(snapshot(layout)[0].tabs).toEqual([tabKey(tasksA), "memory:aoq-a", "memory:aoq-b"]);
		expect(parseLayout(JSON.stringify(layout))).toEqual(layout);
	});

	it("rejects data that is not a layout", () => {
		expect(parseLayout("not json")).toBeUndefined();
		expect(parseLayout(JSON.stringify({ root: { type: "pane" } }))).toBeUndefined();
		expect(parseLayout(null)).toBeUndefined();
	});

	it("drops a duplicate tab, a bad tab and a bad focus", () => {
		const text = JSON.stringify({ focused: "gone", root: { type: "split", id: "s", dir: "row", sizes: [50, 50], children: [
			{ type: "pane", id: "p1", tabs: [tasksA, { kind: "chat", project: "aoq-a" }], active: "missing" },
			{ type: "pane", id: "p2", tabs: [tasksA, chat1] },
		] } });
		const layout = parseLayout(text)!;
		expect(snapshot(layout)).toEqual([
			{ id: "p1", tabs: [tabKey(tasksA)], active: tabKey(tasksA) },
			{ id: "p2", tabs: [tabKey(chat1)], active: tabKey(chat1) },
		]);
		expect(layout.focused).toBe("p1");
	});

	it("removes tabs for projects and agents that do not exist and closes empty panes", () => {
		const layout = pruneTabs(fourPanes(), tab => !(tab.kind === "chat" && tab.session === "s1") && tab.project !== "aoq-b");
		expect(snapshot(layout).map(pane => pane.tabs)).toEqual([[tabKey(tasksA)]]);
	});

	it("returns the same layout when every tab exists", () => {
		const layout = fourPanes();
		expect(pruneTabs(layout, () => true)).toBe(layout);
	});
});
