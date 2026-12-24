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

	vi.resetModules();
	const restarted = (await import("./sidebar-view-store")).useSidebarViewStore.getState();
	expect(restarted.sessionsOpen).toBe(false);
	expect(restarted.expandedBots.get("atlas")).toBe(true);
	expect(restarted.expandedBots.get("nova")).toBe(false);
	expect(restarted.expandedBots.has("iris")).toBe(false);
	expect(restarted.density).toBe("detailed");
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

it("keeps pinned orchestrators newest pin first across restarts and drops a removed one's pin", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	useSidebarViewStore.getState().setOrchestratorPinned("proj-1", true);
	useSidebarViewStore.getState().setOrchestratorPinned("box:proj-2", true);
	useSidebarViewStore.getState().setOrchestratorPinned("proj-3", true);
	useSidebarViewStore.getState().setOrchestratorPinned("proj-1", true);
	expect(useSidebarViewStore.getState().pinnedOrchestratorIds).toEqual(["proj-3", "box:proj-2", "proj-1"]);
	useSidebarViewStore.getState().setOrchestratorPinned("proj-3", false);
	useSidebarViewStore.getState().removeOrchestrator("proj-1", ["proj-1", "box:proj-2"]);

	vi.resetModules();
	expect((await import("./sidebar-view-store")).useSidebarViewStore.getState().pinnedOrchestratorIds).toEqual(["box:proj-2"]);
});

it("counts orchestrators messaged within four weeks of the latest one, skipping shared projects", async () => {
	const { recentOrchestratorProjectIds } = await import("./sidebar-view-store");
	const project = (id: string, session: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		({ id, sessions: [{ id: `${id}-1`, kind: "orchestrator", ...session }], ...extra }) as never;
	expect(
		recentOrchestratorProjectIds([
			project("latest", { lastUserMessageAt: "2026-03-20T00:00:00Z" }),
			project("within", { lastUserMessageAt: "2026-02-20T00:00:00Z" }),
			project("stale", { lastUserMessageAt: "2026-02-19T00:00:00Z" }),
			project("never", {}),
			project("worker", { kind: "worker", lastUserMessageAt: "2026-03-20T00:00:00Z" }),
			project("shared", { lastUserMessageAt: "2026-03-20T00:00:00Z" }, { shared: {} }),
			// Newer than every message, and still no reason to drop the messaged ones.
			project("cloud", { cloud: {}, updatedAt: "2026-06-01T00:00:00Z" }),
			project("cloud-ended", { cloud: {}, updatedAt: "2026-03-19T00:00:00Z", isTerminated: true }),
		]),
	).toEqual(["latest", "within", "cloud"]);
	// With nothing messaged, Cloud updates place the window.
	expect(
		recentOrchestratorProjectIds([
			project("newer", { cloud: {}, updatedAt: "2026-03-20T00:00:00Z" }),
			project("older", { cloud: {}, updatedAt: "2026-01-01T00:00:00Z" }),
		]),
	).toEqual(["newer"]);
});
