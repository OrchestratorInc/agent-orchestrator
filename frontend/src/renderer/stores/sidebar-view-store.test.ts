import { beforeEach, expect, it, vi } from "vitest";
import { parseFolders } from "./sidebar-view-store";

beforeEach(() => {
	window.localStorage.clear();
	vi.resetModules();
});

it("defaults to one ungrouped list of detailed rows, and compact orchestrators by recency", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	expect(useSidebarViewStore.getState()).toMatchObject({ groupBy: "none", density: "detailed", folders: [], orchestratorDensity: "compact", orchestratorSort: "recent" });
});

it("restores the view choices and folders after a renderer restart", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	useSidebarViewStore.getState().setDensity("compact");
	useSidebarViewStore.getState().setOrchestratorDensity("detailed");
	useSidebarViewStore.getState().setOrchestratorSort("name");
	const id = useSidebarViewStore.getState().createFolder("Launch", ["s-1"]);
	useSidebarViewStore.getState().setFolderCollapsed(id, true);

	vi.resetModules();
	const restarted = (await import("./sidebar-view-store")).useSidebarViewStore.getState();
	expect(restarted.groupBy).toBe("folders");
	expect(restarted.density).toBe("compact");
	expect(restarted.orchestratorDensity).toBe("detailed");
	expect(restarted.orchestratorSort).toBe("name");
	expect(restarted.folders).toEqual([{ id, name: "Launch", sessionKeys: ["s-1"] }]);
	expect(restarted.collapsedFolderIds).toEqual([id]);
	// Editing a new folder's name is not a saved state.
	expect(restarted.editingFolderId).toBeNull();
});

it("ignores saved values it does not know", async () => {
	window.localStorage.setItem("ao.sidebar.group-by", JSON.stringify("tags"));
	window.localStorage.setItem("ao.sidebar.density", "{");
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	expect(useSidebarViewStore.getState()).toMatchObject({ groupBy: "none", density: "detailed" });
});

it("starts naming a new folder and switches the list to folders", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	const id = useSidebarViewStore.getState().createFolder("New folder");
	expect(useSidebarViewStore.getState()).toMatchObject({ groupBy: "folders", editingFolderId: id });
	useSidebarViewStore.getState().renameFolder(id, "  Launch  ");
	expect(useSidebarViewStore.getState().folders[0]?.name).toBe("Launch");
	// A blank name keeps the old one.
	useSidebarViewStore.getState().renameFolder(id, "   ");
	expect(useSidebarViewStore.getState().folders[0]?.name).toBe("Launch");
});

it("keeps a session in one folder at a time and unfiles it on delete", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	const store = useSidebarViewStore.getState();
	const a = store.createFolder("A", ["s-1", "s-2"]);
	const b = useSidebarViewStore.getState().createFolder("B", ["s-2"]);
	expect(useSidebarViewStore.getState().folders.map((folder) => folder.sessionKeys)).toEqual([["s-1"], ["s-2"]]);

	useSidebarViewStore.getState().moveSessionToFolder("s-1", b);
	expect(useSidebarViewStore.getState().folders.map((folder) => folder.sessionKeys)).toEqual([[], ["s-1", "s-2"]]);

	useSidebarViewStore.getState().moveSessionToFolder("s-2", null);
	expect(useSidebarViewStore.getState().folders.map((folder) => folder.sessionKeys)).toEqual([[], ["s-1"]]);

	useSidebarViewStore.getState().setFolderCollapsed(b, true);
	useSidebarViewStore.getState().deleteFolder(b);
	expect(useSidebarViewStore.getState().folders.map((folder) => folder.id)).toEqual([a]);
	expect(useSidebarViewStore.getState().collapsedFolderIds).toEqual([]);
});

it("drops malformed saved folders and a session filed twice", () => {
	expect(parseFolders([
		{ id: "a", name: "A", sessionKeys: ["s-1", 3] },
		{ id: "b", name: "B", sessionKeys: ["s-1", "s-2"] },
		{ id: 4, name: "bad" },
		null,
	])).toEqual([
		{ id: "a", name: "A", sessionKeys: ["s-1"] },
		{ id: "b", name: "B", sessionKeys: ["s-2"] },
	]);
	expect(parseFolders("nope")).toEqual([]);
});

it("leaves the Orchestrators list unset until it is edited, and keeps an emptied one", async () => {
	const { useSidebarViewStore } = await import("./sidebar-view-store");
	expect(useSidebarViewStore.getState().orchestratorProjectIds).toBeNull();
	useSidebarViewStore.getState().removeOrchestrator("proj-1", ["proj-1"]);

	vi.resetModules();
	expect((await import("./sidebar-view-store")).useSidebarViewStore.getState().orchestratorProjectIds).toEqual([]);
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
