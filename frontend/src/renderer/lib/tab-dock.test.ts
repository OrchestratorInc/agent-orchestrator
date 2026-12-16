import { describe, expect, it, vi } from "vitest";
import {
	createDockDropTarget,
	dockSlotRect,
	dockInsertIndex,
	dockMoverFor,
	parseDockDragKey,
	partTabs,
	registerDockMover,
	resolveDockDrop,
	sidebarDragKey,
	type DockLayout,
	type DockStrip,
} from "./tab-dock";

const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });

// Center pane 0..800 with a 36px strip; sidebar 800..1200 with a 32px strip.
const centerStrip: DockStrip = { hit: rect(0, 0, 800, 36), tabs: [rect(120, 0, 100, 36), rect(220, 0, 100, 36)], start: 120 };
const sidebarStrip: DockStrip = { hit: rect(800, 0, 400, 32), tabs: [rect(800, 0, 90, 32), rect(890, 0, 90, 32), rect(980, 0, 90, 32)], keys: ["summary", "files", "browser"], start: 800 };
const layout = (open = true): DockLayout => ({
	center: { strip: centerStrip, body: rect(0, 36, 800, 564) },
	sidebar: { strip: open ? sidebarStrip : null, body: open ? rect(800, 32, 400, 568) : null, open },
});

describe("dock drag keys", () => {
	it("tells a sidebar tab from a center tab with the same id", () => {
		expect(parseDockDragKey("pr:https://x/pull/1")).toEqual({ side: "center", tabId: "pr:https://x/pull/1" });
		expect(parseDockDragKey(sidebarDragKey("pr:https://x/pull/1"))).toEqual({ side: "sidebar", tabId: "pr:https://x/pull/1" });
	});
});

describe("dock geometry", () => {
	it("inserts before the first tab whose middle is right of the pointer", () => {
		expect(dockInsertIndex(sidebarStrip.tabs, 810)).toBe(0);
		expect(dockInsertIndex(sidebarStrip.tabs, 850)).toBe(1);
		expect(dockInsertIndex(sidebarStrip.tabs, 930)).toBe(1);
		expect(dockInsertIndex(sidebarStrip.tabs, 1150)).toBe(3);
		expect(dockInsertIndex([], 10)).toBe(0);
	});

	it("lands the tab where the one it goes in front of stands, after the last, or at an empty strip's start", () => {
		expect(dockSlotRect(sidebarStrip, 1)).toEqual(rect(890, 0, 0, 32));
		expect(dockSlotRect(sidebarStrip, 3).left).toBe(1070);
		expect(dockSlotRect(sidebarStrip, 0).left).toBe(800);
		expect(dockSlotRect({ hit: rect(0, 0, 800, 36), tabs: [], start: 120 }, 0)).toEqual(rect(120, 0, 0, 36));
	});

	it("parts a strip's tabs from the landing spot on, and puts them back", () => {
		const items = document.createElement("div");
		const tabs = ["a", "b", "c"].map((key) => {
			const tab = document.createElement("div");
			tab.setAttribute("data-terminal-tab-key", key);
			Object.defineProperty(tab, "offsetWidth", { value: 90 });
			items.appendChild(tab);
			return tab;
		});
		const undo = partTabs(items, 1, 120);
		expect(tabs.map((tab) => tab.hasAttribute("data-dock-shift"))).toEqual([false, true, true]);
		expect(tabs[1]!.style.getPropertyValue("--dock-shift")).toBe("120px");
		expect(items.style.marginInlineEnd).toBe("120px");
		undo();
		expect(tabs.some((tab) => tab.hasAttribute("data-dock-shift"))).toBe(false);
		expect(items.style.marginInlineEnd).toBe("");
	});

	it("lands a center tab between the sidebar's tabs, or last when dropped on its body", () => {
		const onStrip = resolveDockDrop(layout(), "center", 935, 10);
		expect(onStrip).toMatchObject({ to: "sidebar", index: 2, before: "browser", kind: "insert", zone: "strip" });
		// Past the last tab there is nothing to land in front of.
		expect(resolveDockDrop(layout(), "center", 1150, 10)).toMatchObject({ index: 3, before: null });
		// A little under the strip still counts as onto it.
		expect(resolveDockDrop(layout(), "center", 935, 38)?.zone).toBe("strip");
		const onBody = resolveDockDrop(layout(), "center", 1000, 300);
		expect(onBody).toMatchObject({ to: "sidebar", index: null, kind: "pane", zone: "body", rect: rect(800, 32, 400, 568) });
	});

	it("lands a sidebar tab in the center strip or on the center body, and nowhere on its own side", () => {
		expect(resolveDockDrop(layout(), "sidebar", 200, 10)).toMatchObject({ to: "center", index: 1, kind: "insert" });
		expect(resolveDockDrop(layout(), "sidebar", 400, 300)).toMatchObject({ to: "center", index: null, kind: "pane", zone: "body" });
		expect(resolveDockDrop(layout(), "sidebar", 1000, 300)).toBeNull();
		expect(resolveDockDrop(layout(), "center", 400, 300)).toBeNull();
	});

	it("offers a closed sidebar from the center pane's right edge only", () => {
		const closed = layout(false);
		expect(resolveDockDrop(closed, "center", 400, 300)).toBeNull();
		expect(resolveDockDrop(closed, "center", 760, 300)).toMatchObject({ to: "sidebar", index: null, zone: "edge", rect: rect(480, 36, 320, 564) });
	});
});

describe("dock movers and drop target", () => {
	it("moves a tab through the mover that owns it, at the dropped index", () => {
		const move = vi.fn();
		const unregister = registerDockMover({ canMove: (tabId) => tabId.startsWith("pr:"), move });
		expect(dockMoverFor("file:a.ts", "center")).toBeUndefined();
		const target = createDockDropTarget({
			sidebarOpen: () => true,
			labels: () => ({ toSidebar: "Move to sidebar", toCenter: "Open as a tab" }),
			root: emptyRoot(),
		});
		expect(target.canDrag("pr:u")).toBe(true);
		expect(target.canDrag("file:a.ts")).toBe(false);
		expect(target.canDrag(sidebarDragKey("summary"))).toBe(false);
		// No strips in the document: nothing to land on.
		expect(target.resolve("pr:u", 10, 10)).toBeNull();
		unregister();
		expect(target.canDrag("pr:u")).toBe(false);
		expect(move).not.toHaveBeenCalled();
	});
});

function emptyRoot(): ParentNode {
	return { querySelector: () => null } as unknown as ParentNode;
}
