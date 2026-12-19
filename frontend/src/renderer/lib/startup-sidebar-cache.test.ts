import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import {
	readStartupSidebarSnapshot,
	scheduleStartupSidebarSnapshot,
	STARTUP_SIDEBAR_MAX_AGE_MS,
	STARTUP_SIDEBAR_MAX_CHARS,
	writeStartupSidebarSnapshot,
} from "./startup-sidebar-cache";

function workspace(sessions: Partial<WorkspaceSession>[] = [{}]): WorkspaceSummary {
	return {
		id: "p1",
		name: "Project",
		kind: "git",
		path: "/repo",
		sessions: sessions.map((session, index) => ({
			id: `s${index}`,
			title: "Fix login",
			status: "working",
			latestMessage: "secret reply text",
			url: "http://127.0.0.1:3001/s",
			previewUrl: "http://127.0.0.1:3001/preview",
			terminalHandleId: "t1",
			branch: "fix/login",
			...session,
		})),
	} as unknown as WorkspaceSummary;
}

describe("startup sidebar snapshot", () => {
	beforeEach(() => localStorage.clear());
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("keeps what the sidebar draws and drops message text and connection URLs", () => {
		writeStartupSidebarSnapshot([workspace()], 1_000);
		const [saved] = readStartupSidebarSnapshot(2_000) ?? [];
		expect(saved?.name).toBe("Project");
		expect(saved?.sessions[0]).toMatchObject({ id: "s0", title: "Fix login", status: "working", branch: "fix/login" });
		expect(saved?.sessions[0]).not.toHaveProperty("latestMessage");
		expect(saved?.sessions[0]).not.toHaveProperty("url");
		expect(saved?.sessions[0]).not.toHaveProperty("previewUrl");
		expect(saved?.sessions[0]).not.toHaveProperty("terminalHandleId");
		expect(JSON.stringify(localStorage)).not.toContain("secret reply text");
	});

	it("shows nothing for an old, foreign-version, unreadable or empty snapshot", () => {
		writeStartupSidebarSnapshot([workspace()], 0);
		expect(readStartupSidebarSnapshot(STARTUP_SIDEBAR_MAX_AGE_MS + 1)).toBeUndefined();

		localStorage.setItem("ao.startupSidebar", JSON.stringify({ v: 999, savedAt: 0, workspaces: [workspace()] }));
		expect(readStartupSidebarSnapshot(1)).toBeUndefined();

		localStorage.setItem("ao.startupSidebar", "{not json");
		expect(readStartupSidebarSnapshot(1)).toBeUndefined();

		writeStartupSidebarSnapshot([workspace()], 0);
		writeStartupSidebarSnapshot([], 0);
		expect(localStorage.getItem("ao.startupSidebar")).toBeNull();
	});

	it("keeps only local projects, not Cloud ones", () => {
		const cloud = { ...workspace(), id: "c1", kind: "cloud" } as WorkspaceSummary;
		writeStartupSidebarSnapshot([workspace(), cloud], 0);
		expect(readStartupSidebarSnapshot(1)?.map((saved) => saved.id)).toEqual(["p1"]);
		// A list of only Cloud projects keeps no snapshot.
		writeStartupSidebarSnapshot([cloud], 0);
		expect(localStorage.getItem("ao.startupSidebar")).toBeNull();
	});

	it("does not keep a list too large to read on the first frame", () => {
		const huge = workspace(Array.from({ length: 2_000 }, () => ({ title: "x".repeat(500) })));
		writeStartupSidebarSnapshot([huge], 0);
		expect(STARTUP_SIDEBAR_MAX_CHARS).toBeLessThan(2_000 * 500);
		expect(localStorage.getItem("ao.startupSidebar")).toBeNull();
	});

	it("writes the latest list once after a burst of changes", () => {
		vi.useFakeTimers();
		vi.stubGlobal("requestIdleCallback", undefined);
		// The test setup swaps in a plain localStorage object, so spy on it, not Storage.prototype.
		const setItem = vi.spyOn(localStorage, "setItem");
		scheduleStartupSidebarSnapshot([workspace([{ title: "first" }])]);
		scheduleStartupSidebarSnapshot([workspace([{ title: "latest" }])]);
		expect(setItem).not.toHaveBeenCalled();
		vi.advanceTimersByTime(5_000);
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(readStartupSidebarSnapshot()?.[0]?.sessions[0]?.title).toBe("latest");
		// Closing the window saves the latest list again, with a fresh time.
		window.dispatchEvent(new Event("pagehide"));
		expect(setItem).toHaveBeenCalledTimes(2);
	});
});
