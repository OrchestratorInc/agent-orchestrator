import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../lib/query-client";
import { publishSavedRows, showsSavedProject, useSavedRowState, type SidebarSnapshot } from "../lib/sidebar-snapshot";
import { STANDALONE_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import type { RemoteHost } from "./useRemoteHosts";
import { sessionFoldersQueryKey } from "./useSessionFolders";
import { SIDEBAR_WAIT_MS, useSidebarLists } from "./useSidebarLists";

const account = vi.hoisted(() => ({ status: "authenticated", userId: "user-1" }));
const daemon = vi.hoisted(() => ({ settings: { cloudControlPlaneUrl: "https://cloud.test" } as { cloudControlPlaneUrl: string } | undefined }));
vi.mock("../lib/preview-mode", () => ({ usesPreviewWorkspaceData: false }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: account.status, session: account.status === "authenticated" ? { user: { id: account.userId } } : null }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: daemon.settings, error: undefined }) }));

type Input = Parameters<typeof useSidebarLists>[0];

const session = (id: string, extra: Partial<WorkspaceSession> = {}): WorkspaceSession => ({ id, workspaceId: "", workspaceName: "", title: id, provider: "codex", status: "working", updatedAt: "2026-12-01T00:00:00Z", prs: [], ...extra });
const project = (id: string, sessions: WorkspaceSession[], extra: Partial<WorkspaceSummary> = {}): WorkspaceSummary => ({ id, name: id, path: `/repos/${id}`, sessions, ...extra });
const local = () => [project("web", [session("web-1")]), project(STANDALONE_WORKSPACE_ID, [session("solo")])];
const cloudProject = (...ids: string[]) => project("growth", ids.map((id) => session(id)), { kind: "cloud" });
const infra = (...ids: string[]) => project("infra", ids.map((id) => session(id, { hostId: "mini" })), { hostId: "mini" });
const mini = (status: RemoteHost["status"]): RemoteHost => ({ hostId: "mini", label: "Mac mini", url: "https://mini.test", status });

const nothing: Input = { workspaces: undefined, cloudSources: { own: "pending", shared: "pending" }, remoteWorkspaces: [], remoteHosts: [], remoteHostsSettled: false };
const localOnly: Input = { ...nothing, workspaces: local() };
const everything: Input = {
	workspaces: [...local(), cloudProject("growth-1")],
	cloudSources: { own: "ready", shared: "ready" },
	remoteWorkspaces: [infra("infra-1")],
	remoteHosts: [mini("connected")],
	remoteHostsSettled: true,
	remoteLoadedProjectHostIds: ["mini"],
	remoteLoadedSessionHostIds: ["mini"],
};

type Lists = ReturnType<typeof useSidebarLists>;
const rows = (lists: Lists) => [...lists.workspaces, ...lists.remoteWorkspaces].flatMap((workspace) => [workspace.id, ...workspace.sessions.map((entry) => entry.id)]).join(" ");
const ALL_ROWS = rows(everything as unknown as Lists);

function open(input: Input) {
	const seen: string[] = [];
	const view = renderHook((props: Input) => {
		const lists = useSidebarLists(props);
		const now = lists.loading ? "loading" : rows(lists);
		if (seen.at(-1) !== now) seen.push(now);
		return lists;
	}, { initialProps: input });
	return { ...view, seen };
}

const stored = () => Array.from({ length: localStorage.length }, (_, index) => localStorage.getItem(localStorage.key(index) ?? "")).join("");

function savedBy(input: Input) {
	const view = open(input);
	act(() => { vi.advanceTimersByTime(SIDEBAR_WAIT_MS); });
	view.unmount();
	// A restart starts without what this run knew of its rows.
	publishSavedRows(undefined, undefined, { workspaces: [], remoteWorkspaces: [] }, () => "ready");
}

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	Object.assign(account, { status: "authenticated", userId: "user-1" });
	daemon.settings = { cloudControlPlaneUrl: "https://cloud.test" };
	for (const hostId of [undefined, "mini"]) queryClient.setQueryData(sessionFoldersQueryKey(hostId), {});
});
afterEach(() => {
	queryClient.clear();
	vi.useRealTimers();
});

describe("useSidebarLists", () => {
	it("goes from loading to the full list in one step when nothing is saved", () => {
		const { rerender, seen } = open(nothing);
		rerender(localOnly);
		rerender({ ...localOnly, remoteHosts: [mini("connecting")], remoteHostsSettled: true });
		rerender({ ...everything, workspaces: local(), cloudSources: { own: "pending", shared: "pending" } });
		rerender(everything);
		expect(seen).toEqual(["loading", ALL_ROWS]);
	});

	it("shows this computer's list after the limit, names the sources still missing, and adds each in one step", () => {
		const { rerender, result, seen } = open({ ...localOnly, remoteHosts: [mini("connecting")], remoteHostsSettled: true });
		act(() => { vi.advanceTimersByTime(SIDEBAR_WAIT_MS - 1); });
		expect(result.current.loading).toBe(true);
		act(() => { vi.advanceTimersByTime(1); });
		expect(rows(result.current)).toBe(rows(localOnly as unknown as Lists));
		expect(result.current.notices).toEqual([{ state: "pending" }, { hostId: "mini", label: "Mac mini", state: "pending" }]);

		rerender({ ...everything, remoteHosts: [mini("connected")], remoteWorkspaces: [infra()], remoteLoadedSessionHostIds: [], cloudSources: { own: "failed", shared: "ready", error: new Error("down") }, workspaces: local() });
		expect(result.current.notices.map((notice) => notice.state)).toEqual(["failed", "pending"]);
		rerender(everything);
		expect(result.current.notices).toEqual([]);
		expect(seen).toHaveLength(3);
	});

	it("shows the saved list at once, updates its rows in place and changes the rows in one step", () => {
		savedBy(everything);
		const { rerender, result, seen } = open(nothing);
		expect(rows(result.current)).toBe(ALL_ROWS);

		const next = [project("web", [session("web-1", { status: "mergeable" })]), local()[1]];
		rerender({ ...localOnly, workspaces: next });
		expect(result.current.workspaces[0].sessions[0].status).toBe("mergeable");
		rerender({ ...everything, workspaces: [...next, cloudProject("growth-2", "growth-3")], remoteHosts: [mini("connecting")], remoteWorkspaces: [], remoteLoadedProjectHostIds: [], remoteLoadedSessionHostIds: [] });
		expect(seen).toEqual([ALL_ROWS]);
		rerender({ ...everything, workspaces: [...next, cloudProject("growth-2", "growth-3")], remoteWorkspaces: [infra()] });
		expect(seen).toEqual([ALL_ROWS, `web web-1 ${STANDALONE_WORKSPACE_ID} solo growth growth-2 growth-3 infra`]);
	});

	it("keeps the saved rows of a source that is offline, and the live rows of one that goes offline later", () => {
		savedBy(everything);
		const offline: Input = { ...everything, workspaces: local(), cloudSources: { own: "failed", shared: "failed" }, remoteHosts: [mini("offline")], remoteWorkspaces: [], remoteLoadedProjectHostIds: [], remoteLoadedSessionHostIds: [] };
		const { rerender, result } = open(offline);
		expect(rows(result.current).split(" ").sort()).toEqual(ALL_ROWS.split(" ").sort());
		expect(result.current.notices.map((notice) => notice.state)).toEqual(["failed", "failed"]);

		rerender({ ...everything, remoteWorkspaces: [infra("infra-2")] });
		rerender({ ...everything, remoteWorkspaces: [infra("infra-2")], remoteHosts: [mini("offline")], remoteLoadedProjectHostIds: [], remoteLoadedSessionHostIds: [] });
		expect(result.current.remoteWorkspaces[0].sessions.map((entry) => entry.id)).toEqual(["infra-2"]);
	});

	it("shows this account's saved list before the daemon answers, and drops it if the daemon is on another environment", () => {
		savedBy(everything);
		daemon.settings = undefined;
		const { rerender, result } = open(nothing);
		expect(rows(result.current)).toBe(ALL_ROWS);
		account.userId = "user-2";
		const other = open(nothing);
		expect(rows(other.result.current)).toBe("");
		other.unmount();

		account.userId = "user-1";
		daemon.settings = { cloudControlPlaneUrl: "https://staging.test" };
		rerender(localOnly);
		expect(rows(result.current)).toBe("");
		expect(stored()).not.toContain("growth");
	});

	it("waits for the folders with the first list, and shows the saved ones at once on the next start", () => {
		const mini = sessionFoldersQueryKey("mini");
		const folders = { infra: [{ id: "f1", name: "Later", sessionKeys: ["infra-1"] }] };
		queryClient.removeQueries({ queryKey: mini });
		const first = open(everything);
		expect(first.result.current.loading).toBe(true);
		act(() => {
			queryClient.setQueryData(mini, folders);
			queryClient.setQueryData(sessionFoldersQueryKey("another-accounts-host"), folders);
			vi.advanceTimersByTime(0);
		});
		expect(first.result.current.loading).toBe(false);
		act(() => { vi.advanceTimersByTime(SIDEBAR_WAIT_MS); });
		first.unmount();
		expect(stored()).toContain("Later");
		expect(stored()).not.toContain("another-accounts-host");

		queryClient.clear();
		const next = open(nothing);
		expect(queryClient.getQueryData(mini)).toEqual(folders);
		next.rerender({ ...everything, remoteWorkspaces: [infra("infra-1", "infra-2")] });
		expect(next.seen).toEqual([ALL_ROWS]);
		act(() => {
			queryClient.setQueryData(mini, { infra: [{ ...folders.infra[0], sessionKeys: ["infra-1", "infra-2"] }] });
			vi.advanceTimersByTime(0);
		});
		expect(rows(next.result.current)).toContain("infra-2");
	});

	it("starts without a saved list that is damaged", () => {
		savedBy(everything);
		const key = localStorage.key(0) ?? "";
		const good = JSON.parse(localStorage.getItem(key) ?? "{}");
		for (const damage of [{ hosts: [null] }, { workspaces: [null] }, { workspaces: [{ id: "web", sessions: [null] }] }, { folders: { local: { web: [null] } } }]) {
			localStorage.setItem(key, JSON.stringify({ ...good, ...damage }));
			const { result, unmount } = open(nothing);
			expect(result.current.loading).toBe(true);
			unmount();
		}
	});

	it.each([
		["a session field", (saved: SidebarSnapshot) => { Reflect.deleteProperty(saved.workspaces[0].sessions[0], "provider"); }],
		["a session field of another kind", (saved: SidebarSnapshot) => { Reflect.set(saved.workspaces[0].sessions[0], "prs", { items: [] }); }],
		["a project field", (saved: SidebarSnapshot) => { Reflect.deleteProperty(saved.workspaces[0], "path"); }],
		["a session field on another machine", (saved: SidebarSnapshot) => { Reflect.set(saved.remoteWorkspaces[0].sessions[0], "updatedAt", null); }],
	])("starts without a list that an older app saved without %s newer code needs, and saves a new one", (_field, saveAsBefore) => {
		savedBy(everything);
		const key = localStorage.key(0) ?? "";
		const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as SidebarSnapshot;
		saveAsBefore(saved);
		localStorage.setItem(key, JSON.stringify(saved));
		const { rerender, seen } = open(nothing);
		rerender(everything);
		expect(seen).toEqual(["loading", ALL_ROWS]);
		act(() => { vi.advanceTimersByTime(SIDEBAR_WAIT_MS); });
		expect(rows(open(nothing).result.current)).toBe(ALL_ROWS);
	});

	it("keeps the list after an update that changes no required field, and leaves out only an incomplete pull request", () => {
		const pr = { url: "https://git.test/1", number: 1, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-12-01T00:00:00Z" } as const;
		savedBy({ ...everything, workspaces: [project("web", [session("web-1", { prs: [pr, { ...pr, number: 2 }] })])] });
		const key = localStorage.key(0) ?? "";
		const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as SidebarSnapshot;
		Reflect.set(saved.workspaces[0].sessions[0], "fieldNoLongerUsed", true);
		Reflect.deleteProperty(saved.workspaces[0].sessions[0].prs[1], "mergeability");
		saved.workspaces[0].sessions[0].prs.push("https://git.test/3" as never);
		localStorage.setItem(key, JSON.stringify(saved));
		const { result } = open(nothing);
		expect(rows(result.current)).toBe("web web-1 infra infra-1");
		expect(result.current.workspaces[0].sessions[0].prs).toEqual([pr]);
	});

	it("never shows one account's saved projects to another, and forgets them on sign-out", () => {
		savedBy(everything);
		account.userId = "user-2";
		const other = open(nothing);
		expect(other.result.current.loading).toBe(true);
		expect(rows(other.result.current)).toBe("");
		other.unmount();
		expect(stored()).not.toContain("growth");

		account.userId = "user-1";
		const { rerender, result } = open(everything);
		act(() => { vi.advanceTimersByTime(SIDEBAR_WAIT_MS); });
		expect(stored()).toContain("growth");
		account.userId = "user-2";
		rerender({ ...everything });
		expect(rows(result.current)).not.toContain("growth");
		account.status = "unauthenticated";
		rerender({ ...localOnly, remoteHostsSettled: true });
		expect(rows(result.current)).not.toContain("growth");
		expect(stored()).not.toContain("growth");
	});

	it("shows an account again after switching away and back, though its shared list never left", () => {
		const { rerender, result } = open(everything);
		for (const userId of ["user-2", "user-1"]) {
			account.userId = userId;
			rerender({ ...everything });
			expect(rows(result.current)).not.toContain("growth");
			rerender({ ...everything, workspaces: local(), cloudSources: { own: "pending", shared: "ready" } });
			rerender({ ...everything });
			expect(rows(result.current)).toContain("growth");
		}
	});

	it("keeps this computer's rows on sign-in and adds the account's own and shared projects in one step", () => {
		account.status = "unauthenticated";
		const { rerender, seen } = open({ ...localOnly, remoteHostsSettled: true });
		account.status = "authenticated";
		const shared = project("design", [session("design-1")], { kind: "cloud", shared: { role: "viewer" } } as unknown as Partial<WorkspaceSummary>);
		rerender({ ...localOnly, remoteHostsSettled: true });
		rerender({ ...localOnly, remoteHostsSettled: true, workspaces: [...local(), cloudProject("growth-1")], cloudSources: { own: "ready", shared: "pending" } });
		rerender({ ...localOnly, remoteHostsSettled: true, workspaces: [...local(), cloudProject("growth-1"), shared], cloudSources: { own: "ready", shared: "ready" } });
		expect(seen).toHaveLength(2);
		expect(seen[1]).toContain("growth-1 design design-1");

		// Signing in again soon after signing out waits for both once more.
		act(() => { vi.advanceTimersByTime(SIDEBAR_WAIT_MS); });
		account.status = "unauthenticated";
		rerender({ ...localOnly, remoteHostsSettled: true });
		account.status = "authenticated";
		rerender({ ...localOnly, remoteHostsSettled: true, workspaces: [...local(), shared], cloudSources: { own: "pending", shared: "ready" } });
		expect(seen.at(-1)).not.toContain("design");
	});

	it("counts a Cloud project as saved for as long as its saved row is shown", () => {
		savedBy({ ...everything, workspaces: [...local(), cloudProject()] });
		const waiting: Input = { ...everything, cloudSources: { own: "ready", shared: "pending" } };
		const { rerender, result } = open(waiting);
		rerender({ ...waiting, workspaces: [project("web", [session("web-1", { isPinned: true })]), local()[1], cloudProject("growth-1")] });
		expect(rows(result.current)).not.toContain("growth-1");
		expect([showsSavedProject("web"), showsSavedProject("growth")]).toEqual([false, true]);
		rerender(everything);
		expect(rows(result.current)).toContain("growth-1");
		expect(showsSavedProject("growth")).toBe(false);
	});

	it("keeps the saved machines in place, with their current status, until the rows change", () => {
		savedBy(everything);
		const lab: RemoteHost = { hostId: "lab", label: "Lab", url: "https://lab.test", status: "connecting" };
		const { rerender, result } = open(nothing);
		const hosts = () => result.current.remoteHosts.map((host) => `${host.hostId} ${host.status}`);
		rerender({ ...nothing, remoteHosts: [lab, mini("connected")], remoteHostsSettled: true });
		expect(hosts()).toEqual(["mini connected"]);
		rerender({ ...nothing, remoteHosts: [lab], remoteHostsSettled: true });
		expect(hosts()).toEqual(["mini connecting"]);
		rerender({ ...everything, remoteHosts: [{ ...lab, status: "offline" }], remoteWorkspaces: [] });
		expect(hosts()).toEqual(["lab offline"]);
		expect(rows(result.current)).not.toContain("infra");
	});

	it("saves a Scratchpad's archived sessions only when it lists no others", () => {
		const archived = session("old", { isTerminated: true, latestMessage: "long text" } as Partial<WorkspaceSession>);
		savedBy({ ...everything, workspaces: [project("agent", [{ ...archived, id: "old-agent" }], { kind: "cloud", standaloneAgent: true }), project(STANDALONE_WORKSPACE_ID, [archived], { kind: STANDALONE_PROJECT_KIND })] });
		const { result, unmount } = open(nothing);
		expect(result.current.workspaces.flatMap((workspace) => workspace.sessions.map((entry) => entry.id))).toEqual(["old-agent", "old"]);
		expect(stored()).not.toContain("long text");
		unmount();
		savedBy({ ...everything, workspaces: [project(STANDALONE_WORKSPACE_ID, [archived, session("solo")], { kind: STANDALONE_PROJECT_KIND })] });
		expect(open(nothing).result.current.workspaces[0].sessions.map((entry) => entry.id)).toEqual(["solo"]);
	});

	it("keeps the saved rows, and does not leave a page waiting, when this computer's list cannot be read", () => {
		savedBy(everything);
		const { result } = open({ ...everything, workspaces: undefined, localFailed: true, cloudSources: { own: "ready", shared: "ready" } });
		act(() => { vi.advanceTimersByTime(SIDEBAR_WAIT_MS * 2); });
		for (const id of ["web-1", "growth-1"]) {
			expect(rows(result.current)).toContain(id);
			expect(stored()).toContain(id);
			expect(renderHook(() => useSavedRowState("session", id)).result.current).toBe("unread");
		}
	});

	it("tells a page opened from a saved row whether its row is awaited, unreachable, gone or back", () => {
		savedBy(everything);
		const { rerender } = open(nothing);
		const row = renderHook(() => useSavedRowState("session", "growth-1"));
		const kept = renderHook(() => useSavedRowState("session", "web-1"));
		expect([row.result.current, kept.result.current]).toEqual(["pending", "pending"]);
		act(() => rerender({ ...localOnly, cloudSources: { own: "failed", shared: "ready" } }));
		expect([row.result.current, kept.result.current]).toEqual(["unreachable", undefined]);
		act(() => rerender({ ...everything, workspaces: [...local(), cloudProject()] }));
		expect(row.result.current).toBe("gone");
		act(() => rerender({ ...everything, workspaces: [...local(), cloudProject("growth-1")] }));
		expect(row.result.current).toBeUndefined();
	});
});
