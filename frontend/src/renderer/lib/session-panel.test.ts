// @vitest-environment node
import { expect, it } from "vitest";
import type { InspectorView } from "../stores/ui-store";
import { shownSidebarTab, sidebarTabState, type SidebarTabState } from "./session-panel";

it.each<[string, InspectorView, InspectorView[], Partial<Record<InspectorView, SidebarTabState>>, InspectorView | undefined]>([
	["keeps a tab that is there", "canvas", ["files", "canvas"], {}, "canvas"],
	["keeps a tab that is still loading", "canvas", ["files", "canvas"], { canvas: "loading" }, "canvas"],
	["goes to the tab before one that is gone", "canvas", ["files", "browser", "canvas", "task"], { canvas: "gone" }, "browser"],
	["goes to the tab after when none is left before", "canvas", ["canvas", "task", "files"], { canvas: "gone" }, "task"],
	["passes over neighbours that are gone too", "canvas", ["reviews", "browser", "canvas"], { canvas: "gone", browser: "gone" }, "reviews"],
	["goes to a neighbour that is still loading", "canvas", ["files", "task", "canvas"], { canvas: "gone", task: "loading" }, "task"],
	["shows no tab, and not Files, when none is left", "canvas", ["canvas"], { canvas: "gone" }, undefined],
])("%s", (_name, chosen, tabs, states, shown) => {
	expect(shownSidebarTab(chosen, tabs, (tab) => states[tab] ?? "there")).toBe(shown);
});

it.each<[boolean, boolean, SidebarTabState]>([
	[true, false, "there"], [true, true, "there"], [false, false, "loading"], [false, true, "gone"],
])("present %s, known %s: %s", (present, known, state) => {
	expect(sidebarTabState(present, known)).toBe(state);
});
