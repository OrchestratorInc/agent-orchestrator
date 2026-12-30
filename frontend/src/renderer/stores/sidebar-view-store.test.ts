import { beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
	window.localStorage.clear();
	vi.resetModules();
});

it("defaults to one ungrouped list of compact rows and sorts orchestrators by recency", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	expect(useSidebarViewStore.getState()).toMatchObject({ density: "compact", orchestratorDensity: "detailed", orchestratorSort: "recent" });
});

it("restores the view choices after a renderer restart", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	useSidebarViewStore.getState().setSessionsOpen(false);
	useSidebarViewStore.getState().setWorkersExpanded("atlas", true);
	useSidebarViewStore.getState().setWorkersExpanded("nova", false);
	useSidebarViewStore.getState().setDensity("detailed");
	useSidebarViewStore.getState().setOrchestratorDensity("compact");
	useSidebarViewStore.getState().setOrchestratorSort("name");
	useSidebarViewStore.getState().setFolderOrder("atlas", ["bugs", "ideas"]);

	vi.resetModules();
	const restarted = (await import("./sidebar-view-store")).useSidebarViewStore.getState();
	expect(restarted.sessionsOpen).toBe(false);
	expect(restarted.expandedBots.get("atlas")).toBe(true);
	expect(restarted.expandedBots.get("nova")).toBe(false);
	expect(restarted.expandedBots.has("iris")).toBe(false);
	expect(restarted.density).toBe("detailed");
	expect(restarted.folderOrders).toEqual({ atlas: ["bugs", "ideas"] });
	expect(restarted.orchestratorDensity).toBe("compact");
	expect(restarted.orchestratorSort).toBe("name");
});

it("ignores saved values it does not know", async () => {
	window.localStorage.setItem("ao.sidebar.density", "{");
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	expect(useSidebarViewStore.getState()).toMatchObject({ density: "compact" });
});

it("leaves the Orchestrators list unset until it is edited, and keeps an emptied one", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	expect(useSidebarViewStore.getState().orchestratorProjectIds).toBeNull();
	useSidebarViewStore.getState().removeOrchestrator("proj-1", ["proj-1"]);

	vi.resetModules();
	expect((await import("./sidebar-view-store")).useSidebarViewStore.getState().orchestratorProjectIds).toEqual([]);
});

it("persists a manual orchestrator order across restarts and drops removed projects from it", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	useSidebarViewStore.getState().setOrchestratorOrder(["proj-2", "proj-1", "proj-2"]);
	expect(useSidebarViewStore.getState()).toMatchObject({
		orchestratorOrder: ["proj-2", "proj-1"],
		orchestratorSort: "manual",
	});

	useSidebarViewStore.getState().removeOrchestrator("proj-2", ["proj-2", "proj-1"]);

	vi.resetModules();
	const restarted = (await import("./sidebar-view-store")).useSidebarViewStore.getState();
	expect(restarted.orchestratorOrder).toEqual(["proj-1"]);
	expect(restarted.orchestratorSort).toBe("manual");
});

it("keeps pinned orchestrators newest pin first, in their dragged order across restarts, and drops a removed one's pin", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	useSidebarViewStore.getState().setOrchestratorPinned("proj-1", true);
	useSidebarViewStore.getState().setOrchestratorPinned("box:proj-2", true);
	useSidebarViewStore.getState().setOrchestratorPinned("proj-3", true);
	useSidebarViewStore.getState().setOrchestratorPinned("proj-1", true);
	expect(useSidebarViewStore.getState().pinnedOrchestratorIds).toEqual(["proj-3", "box:proj-2", "proj-1"]);
	useSidebarViewStore.getState().setPinnedOrchestratorOrder(["proj-1", "proj-3", "box:proj-2"]);
	useSidebarViewStore.getState().setOrchestratorPinned("proj-3", false);
	useSidebarViewStore.getState().setOrchestratorPinned("proj-4", true);
	useSidebarViewStore.getState().removeOrchestrator("proj-4", ["proj-4", "proj-1", "box:proj-2"]);
	expect(useSidebarViewStore.getState().pinnedOrchestratorIds).toEqual(["proj-1", "box:proj-2"]);

	vi.resetModules();
	expect((await import("./sidebar-view-store")).useSidebarViewStore.getState().pinnedOrchestratorIds).toEqual(["proj-1", "box:proj-2"]);
});
