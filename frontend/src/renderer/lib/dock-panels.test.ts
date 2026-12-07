import { renderHook, act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { closeSidebarTab, panelTabId, panelTabView, registerSidebarTabCloser, setDockPanelHost, useDockPanelHosts } from "./dock-panels";

describe("docked panels", () => {
	it("names a docked panel's center tab, and tells it from a PR's", () => {
		expect(panelTabView(panelTabId("summary"))).toBe("summary");
		expect(panelTabView("https://github.com/org/repo/pull/7")).toBeUndefined();
	});

	it("hands the inspector the room the center pane offers, and takes it back", () => {
		const hosts = renderHook(() => useDockPanelHosts("s1"));
		const room = document.createElement("div");
		act(() => setDockPanelHost("s1", "summary", room));
		expect(hosts.result.current.get("summary")).toBe(room);
		act(() => setDockPanelHost("s1", "summary", null));
		expect(hosts.result.current.size).toBe(0);
	});

	it("closes a sidebar tab through the inspector while one is mounted", () => {
		expect(closeSidebarTab("s1", "summary")).toBe(false);
		const close = vi.fn();
		const unregister = registerSidebarTabCloser("s1", close);
		expect(closeSidebarTab("s1", "summary")).toBe(true);
		expect(close).toHaveBeenCalledWith("summary");
		unregister();
		expect(closeSidebarTab("s1", "summary")).toBe(false);
	});
});

describe("which panels dock", () => {
	it("keeps Summary in the sidebar", async () => {
		const { DOCKABLE_PANELS } = await import("./dock-panels");
		expect(DOCKABLE_PANELS.has("summary")).toBe(false);
		expect(DOCKABLE_PANELS.has("reviews")).toBe(true);
	});
});
