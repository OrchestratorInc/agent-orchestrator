// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	edgeAt,
	evenOutAround,
	expandGroupTabOrder,
	groupTabKey,
	halfOf,
	insertBeside,
	layoutBoxes,
	layoutCss,
	MAX_STORED_SPLIT_SESSIONS,
	parseStoredGroups,
	leafKeys,
	reconcileGroups,
	removeLeaf,
	sessionPaneId,
	sessionPaneKey,
	splitBeside,
	ungroupById,
	withoutTab,
	trimStoredGroups,
	setRatioAt,
	type SplitNode,
	type TabGroup,
} from "./pane-split";

const leaf = (key: string): SplitNode => ({ type: "leaf", key });
const twoColumns: SplitNode = { type: "split", dir: "row", ratio: 0.5, a: leaf("chat"), b: leaf("shell") };

describe("group tab order", () => {
	it("keeps the members together at the position where their group was reordered", () => {
		const group: TabGroup = { id: "g", root: twoColumns };
		expect(expandGroupTabOrder(["file", groupTabKey(group), "other"], [group])).toEqual(["file", "chat", "shell", "other"]);
	});
	it("leaves the pinned session out of the auxiliary order", () => {
		const group: TabGroup = { id: "g", root: { ...twoColumns, a: leaf("session") } };
		expect(expandGroupTabOrder([groupTabKey(group), "file"], [group])).toEqual(["shell", "file"]);
	});
});

describe("insertBeside", () => {
	it("splits only the pane the tab was dropped on", () => {
		// A third tab dropped on the bottom of the left column halves that column.
		const root = insertBeside(twoColumns, "chat", "file", "bottom");
		expect(root).toEqual({
			type: "split",
			dir: "row",
			ratio: 0.5,
			a: { type: "split", dir: "column", ratio: 0.5, a: leaf("chat"), b: leaf("file") },
			b: leaf("shell"),
		});
		expect(leafKeys(root)).toEqual(["chat", "file", "shell"]);
	});

	it("puts the new tab first for a left or top drop", () => {
		expect(insertBeside(leaf("chat"), "chat", "shell", "left")).toEqual({
			type: "split", dir: "row", ratio: 0.5, a: leaf("shell"), b: leaf("chat"),
		});
	});
});

describe("removeLeaf", () => {
	it("collapses the split it leaves behind", () => {
		const root = insertBeside(twoColumns, "chat", "file", "bottom");
		expect(removeLeaf(root, "file")).toEqual(twoColumns);
		expect(removeLeaf(twoColumns, "shell")).toEqual(leaf("chat"));
	});
});

describe("reconcileGroups", () => {
	const group: TabGroup = { id: "g", root: insertBeside(twoColumns, "chat", "file", "bottom") };

	it("keeps unchanged groups identical", () => {
		const groups = [group];
		expect(reconcileGroups(groups, new Set(["chat", "file", "shell"]))).toBe(groups);
	});

	it("drops a closed member", () => {
		expect(reconcileGroups([group], new Set(["chat", "shell"]))).toEqual([{ id: "g", root: twoColumns }]);
	});

	it("dissolves a group left with one tab", () => {
		expect(reconcileGroups([{ id: "g", root: twoColumns }], new Set(["chat"]))).toEqual([]);
	});

	it("keeps other sessions' panes beside this session's own tab", () => {
		const root: SplitNode = insertBeside(
			{ type: "split", dir: "row", ratio: 0.5, a: leaf("session"), b: leaf(sessionPaneKey("ao-2")) },
			sessionPaneKey("ao-2"),
			sessionPaneKey("ao-3"),
			"bottom",
		);
		const groups = [{ id: "g", root }];
		expect(reconcileGroups(groups, new Set(["session", sessionPaneKey("ao-2"), sessionPaneKey("ao-3")]))).toBe(groups);
	});

	it("dissolves a group left with only other sessions' panes", () => {
		const root: SplitNode = insertBeside(
			{ type: "split", dir: "row", ratio: 0.5, a: leaf("shell"), b: leaf(sessionPaneKey("ao-2")) },
			sessionPaneKey("ao-2"),
			sessionPaneKey("ao-3"),
			"bottom",
		);
		expect(reconcileGroups([{ id: "g", root }], new Set([sessionPaneKey("ao-2"), sessionPaneKey("ao-3")]))).toEqual([]);
	});
});

describe("session pane keys", () => {
	it("names another session and reads it back", () => {
		expect(sessionPaneKey("ao-2")).toBe("session:ao-2");
		expect(sessionPaneId("session:ao-2")).toBe("ao-2");
	});

	it("leaves this session's own tab and other tabs alone", () => {
		expect(sessionPaneId("session")).toBeUndefined();
		expect(sessionPaneId("session:")).toBeUndefined();
		expect(sessionPaneId("file:session:ao-2")).toBeUndefined();
	});
});

describe("layout", () => {
	it("gives every pane its box", () => {
		const root = setRatioAt(insertBeside(twoColumns, "chat", "file", "bottom"), "r", 0.25);
		const { leaves } = layoutBoxes(root);
		expect(leaves.get("chat")).toEqual({ x: 0, y: 0, w: 0.25, h: 0.5 });
		expect(leaves.get("file")).toEqual({ x: 0, y: 0.5, w: 0.25, h: 0.5 });
		expect(leaves.get("shell")).toEqual({ x: 0.25, y: 0, w: 0.75, h: 1 });
	});

	it("reads ratios from variables so a divider drag needs no render", () => {
		const { leaves, dividers, vars } = layoutCss(twoColumns);
		expect(vars).toEqual({ "--split-r": 0.5 });
		expect(leaves.get("chat")?.width).toBe("calc(((1) * var(--split-r)) * 100%)");
		expect(dividers).toHaveLength(1);
		expect(dividers[0]?.dir).toBe("row");
	});
});

describe("drop zones", () => {
	const rect = { left: 100, top: 50, width: 800, height: 600 };

	it("picks a side half across most of a pane and top or bottom near those edges", () => {
		expect(edgeAt(rect, 200, 350)).toBe("left");
		expect(edgeAt(rect, 800, 350)).toBe("right");
		expect(edgeAt(rect, 500, 60)).toBe("top");
		expect(edgeAt(rect, 500, 640)).toBe("bottom");
		expect(edgeAt(rect, 50, 300)).toBeNull();
	});

	it("previews the half the tab would take", () => {
		expect(halfOf(rect, "bottom")).toEqual({ left: 100, top: 350, width: 800, height: 300 });
	});
});

describe("stored split layouts", () => {
	const leaf = (key: string) => ({ type: "leaf", key });
	const pair = (a: string, b: string, ratio = 0.5) => ({ type: "split", dir: "row", ratio, a: leaf(a), b: leaf(b) });

	it("reads back a saved layout", () => {
		const saved = { "sess-1": [{ id: "g1", root: pair("session", "sh-1", 0.4), focus: "sh-1" }] };
		expect(parseStoredGroups(JSON.stringify(saved))).toEqual(saved);
	});

	it("ignores storage that is missing or not a layout", () => {
		expect(parseStoredGroups(null)).toEqual({});
		expect(parseStoredGroups("{not json")).toEqual({});
		expect(parseStoredGroups("[]")).toEqual({});
		expect(parseStoredGroups(JSON.stringify({ "sess-1": [{ id: "g1", root: { type: "split", dir: "diagonal" } }] }))).toEqual({});
	});

	it("drops tabs that cannot outlive a reload and dissolves what is left alone", () => {
		const saved = { "sess-1": [{ id: "g1", root: pair("session", "pending-shell:1"), focus: "pending-shell:1" }] };
		expect(parseStoredGroups(JSON.stringify(saved), (key) => key.startsWith("pending-shell:"))).toEqual({});
	});

	it("keeps each tab in one group and clamps ratios", () => {
		const saved = { "sess-1": [{ id: "g1", root: pair("a", "b", 7) }, { id: "g2", root: pair("b", "c") }] };
		expect(parseStoredGroups(JSON.stringify(saved))).toEqual({ "sess-1": [{ id: "g1", root: { ...pair("a", "b"), ratio: 0.95 } }] });
	});

	it("remembers only the most recently changed sessions", () => {
		const many = Object.fromEntries(
			Array.from({ length: MAX_STORED_SPLIT_SESSIONS + 5 }, (_, index) => [`sess-${index}`, [{ id: `g${index}`, root: pair("a", "b") as never }]]),
		);
		const trimmed = trimStoredGroups(many);
		expect(Object.keys(trimmed)).toHaveLength(MAX_STORED_SPLIT_SESSIONS);
		expect(trimmed["sess-0"]).toBeUndefined();
		expect(trimmed[`sess-${MAX_STORED_SPLIT_SESSIONS + 4}`]).toBeDefined();
	});
});

describe("splitBeside", () => {
	it("forms a group of the anchor and the tab, focused on the tab", () => {
		const [group] = splitBeside([], "session", "sh-1", "right");
		expect(leafKeys(group!.root)).toEqual(["session", "sh-1"]);
		expect(group!.focus).toBe("sh-1");
	});

	it("joins the anchor's group beside it and moves the tab out of its old group", () => {
		let groups = splitBeside([], "session", "sh-1", "right");
		groups = splitBeside(groups, "file:a", "sh-2", "left");
		groups = splitBeside(groups, "sh-1", "sh-2", "bottom");
		expect(groups).toHaveLength(1);
		expect(leafKeys(groups[0]!.root)).toEqual(["session", "sh-1", "sh-2"]);
		expect(groups[0]!.focus).toBe("sh-2");
	});

	it("leaves the layout alone when a tab is split beside itself", () => {
		const groups = splitBeside([], "session", "sh-1", "right");
		expect(splitBeside(groups, "sh-1", "sh-1", "left")).toBe(groups);
	});

	it("ungroups by id", () => {
		const groups = splitBeside([], "session", "sh-1", "right");
		expect(ungroupById(groups, groups[0]!.id)).toEqual([]);
		expect(ungroupById(groups, "missing")).toBe(groups);
	});

	it("evens out only the row a new pane joined", () => {
		const column: SplitNode = { type: "split", dir: "column", ratio: 0.3, a: { type: "leaf", key: "x" }, b: { type: "leaf", key: "y" } };
		let root: SplitNode = { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", key: "session" }, b: column };
		root = insertBeside(root, "y", "z", "bottom");
		root = insertBeside(root, "session", "w", "right");
		const even = evenOutAround(root, "w");
		const boxes = layoutBoxes(even).leaves;
		expect(boxes.get("session")!.w).toBeCloseTo(1 / 3);
		expect(boxes.get("w")!.w).toBeCloseTo(1 / 3);
		expect(boxes.get("x")!.w).toBeCloseTo(1 / 3);
		// The column beside it keeps the heights it had.
		expect(boxes.get("x")!.h).toBeCloseTo(0.3);
		expect(evenOutAround(root, "missing")).toBe(root);
	});

	it("keeps session panes beside the chat when the split's own tabs close", () => {
		const root: SplitNode = { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", key: "sh-1" }, b: { type: "leaf", key: "session:w1" } };
		const groups: TabGroup[] = [{ id: "g", root, focus: "session:w1" }];
		const [group] = reconcileGroups(groups, new Set(["session", "session:w1"]));
		expect(group?.root).toEqual({ ...root, a: { type: "leaf", key: "session" } });
		// The chat is already in another split: the panes go with the closed tab.
		const taken: TabGroup[] = [...groups, { id: "h", root: { ...root, a: { type: "leaf", key: "session" }, b: { type: "leaf", key: "sh-2" } } }];
		expect(reconcileGroups(taken, new Set(["session", "session:w1", "sh-2"])).map((candidate) => candidate.id)).toEqual(["h"]);
	});

	it("evens out the row a closed pane leaves", () => {
		let root: SplitNode = { type: "leaf", key: "session" };
		for (const key of ["session:a", "session:b", "session:c"]) root = evenOutAround(insertBeside(root, "session", key, "right"), key);
		const [group] = withoutTab([{ id: "g", root }], "session:b", true);
		const boxes = layoutBoxes(group!.root).leaves;
		for (const key of ["session", "session:a", "session:c"]) expect(boxes.get(key)!.w).toBeCloseTo(1 / 3);
		// A split showing other sessions evens out whatever pane closes.
		const withShell = evenOutAround(insertBeside(root, "session:c", "sh-1", "right"), "sh-1");
		const [shellClosed] = withoutTab([{ id: "g", root: withShell }], "sh-1");
		for (const key of ["session", "session:a", "session:b", "session:c"]) expect(layoutBoxes(shellClosed!.root).leaves.get(key)!.w).toBeCloseTo(1 / 4);
		// A worker that ended goes the same way.
		const [ended] = reconcileGroups([{ id: "g", root }], new Set(["session", "session:a", "session:c"]));
		for (const key of ["session", "session:a", "session:c"]) expect(layoutBoxes(ended!.root).leaves.get(key)!.w).toBeCloseTo(1 / 3);
		// The last session pane ending evens out the row too.
		const dragged: SplitNode = { type: "split", dir: "row", ratio: 0.25, a: leaf("session"), b: { type: "split", dir: "row", ratio: 0.5, a: leaf("sh-1"), b: leaf("session:w") } };
		const [lastEnded] = reconcileGroups([{ id: "g", root: dragged }], new Set(["session", "sh-1"]));
		for (const key of ["session", "sh-1"]) expect(layoutBoxes(lastEnded!.root).leaves.get(key)!.w).toBeCloseTo(1 / 2);
	});

	it("evens the row the closed pane was in, not a row nested past a column", () => {
		const files: SplitNode = { type: "split", dir: "row", ratio: 0.7, a: leaf("file:1"), b: leaf("file:2") };
		const column: SplitNode = { type: "split", dir: "column", ratio: 0.5, a: files, b: leaf("file:3") };
		const root: SplitNode = { type: "split", dir: "row", ratio: 0.3, a: leaf("session"), b: { type: "split", dir: "row", ratio: 0.5, a: leaf("session:b"), b: column } };
		const [group] = withoutTab([{ id: "g", root }], "session:b");
		const boxes = layoutBoxes(group!.root).leaves;
		expect(boxes.get("session")!.w).toBeCloseTo(0.5);
		expect(boxes.get("file:1")!.w / (boxes.get("file:1")!.w + boxes.get("file:2")!.w)).toBeCloseTo(0.7);
		// A pane alone in its row below a column leaves the outer row alone.
		const [inner] = withoutTab([{ id: "g", root }], "file:1", true);
		expect(layoutBoxes(inner!.root).leaves.get("session")!.w).toBeCloseTo(0.3);
	});

	it("leaves a split of this session's own tabs as it was when one closes", () => {
		const root: SplitNode = { type: "split", dir: "row", ratio: 0.25, a: leaf("chat"), b: { ...twoColumns, a: leaf("shell"), b: leaf("sh-2") } };
		const [group] = withoutTab([{ id: "g", root }], "sh-2");
		expect(layoutBoxes(group!.root).leaves.get("shell")!.w).toBeCloseTo(0.75);
	});
});
