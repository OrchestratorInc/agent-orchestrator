import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import { useUiStore } from "../stores/ui-store";
import { noteSettingsNavigation } from "./app-links";
import { SessionLinkFallbackContext, useSessionLinkNavigation } from "./use-session-link-navigation";

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), restore: vi.fn(), workspace: vi.fn(), cloudProjects: vi.fn(), cloudSessions: vi.fn(), routerNavigate: vi.fn(), location: { pathname: "/" } }));
vi.mock("./navigate-to-session", async (original) => ({ ...await original<typeof import("./navigate-to-session")>(), useNavigateToSession: () => mocks.navigate }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ baseUrl: "cp", userId: "me" }) }));
vi.mock("../hooks/useRestoreSession", () => ({ useRestoreSession: () => mocks.restore }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => mocks.workspace(),
	useCloudProjectsQuery: () => mocks.cloudProjects(),
	useCloudSessionsQuery: () => mocks.cloudSessions(),
	workspaceQueryOptions: { queryKey: ["workspaces"] },
	cloudProjectsQueryKey: ["cloud-projects"],
	sharedCloudWorkspacesQueryKey: ["cloud-shared-workspaces"],
	toCloudWorkspace: (project: { id: string; displayName?: string }, sessions: Array<{ id: string; projectId: string }>) => ({
		id: project.id,
		name: project.displayName ?? project.id,
		path: "",
		sessions: sessions.filter((session) => session.projectId === project.id),
	}),
	remoteWorkspaceQueryKey: (hostId: string) => ["remote-workspaces", hostId],
}));
// Place links (app-links) route through these; session links never do.
type To = { to: string; params?: Record<string, string> };
const pathOf = ({ to, params = {} }: To) => to.replace(/\$(\w+)/g, (_, name: string) => params[name] ?? "");
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => mocks.routerNavigate,
	useRouter: () => ({ state: { location: mocks.location }, buildLocation: (to: To) => ({ pathname: pathOf(to) }) }),
}));
vi.mock("../hooks/useCloudOrg",() => ({ useCloudOrg: () => ({ ready: true, org: { id: "org-1" } }) }));

describe("useSessionLinkNavigation", () => {
	let queryClient: QueryClient;
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	beforeEach(() => {
		queryClient = new QueryClient();
		mocks.navigate.mockReset();
		mocks.restore.mockReset();
		mocks.restore.mockResolvedValue({ status: "success" });
		mocks.workspace.mockClear();
		mocks.cloudProjects.mockClear();
		mocks.cloudSessions.mockClear();
		mocks.cloudProjects.mockReturnValue({ isSuccess: true, data: [] });
		mocks.cloudSessions.mockReturnValue({ isSuccess: true, data: [] });
		useUiStore.setState({ globalToast: null, globalToasts: [], globalToastSequence: 0 });
		mocks.workspace.mockReturnValue({
			isSuccess: true,
			data: [
				{ id: "other-project", sessions: [{ id: "other-session", isTerminated: false }] },
				{ id: "project", sessions: [{ id: "session", title: "renamed", isTerminated: false }, { id: "terminated", isTerminated: true }] },
			],
		});
	});

	it("selects the exact cross-project session by stable ID", () => {
		const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
		act(() => expect(result.current("ao://sessions/other-project/other-session")).toBe(true));
		expect(mocks.navigate).toHaveBeenCalledWith("other-project", "other-session");
		expect(useUiStore.getState().globalToasts).toEqual([]);
	});

	it("resolves a remote chat link on its source host without querying local or Cloud", () => {
		mocks.workspace.mockReturnValue({ isSuccess: true, data: [{ id: "project", sessions: [{ id: "session", isTerminated: true }] }] });
		queryClient.setQueryData(["remote-workspaces", "box-a"], [{ id: "project", sessions: [{ id: "session", isTerminated: false }] }]);
		queryClient.setQueryData(["remote-workspaces", "box-b"], [{ id: "project", sessions: [{ id: "session", isTerminated: true }] }]);
		const { result } = renderHook(() => useSessionLinkNavigation("box-a"), { wrapper });
		act(() => expect(result.current("ao://sessions/project/session")).toBe(true));
		expect(mocks.navigate).toHaveBeenCalledWith("project", "session", "box-a");
		expect(mocks.workspace).not.toHaveBeenCalled();
		expect(mocks.cloudProjects).not.toHaveBeenCalled();
		expect(mocks.cloudSessions).not.toHaveBeenCalled();
	});

	it("resolves a Cloud chat link without querying local or remote workspaces", () => {
			mocks.workspace.mockReturnValue({ isSuccess: false, data: undefined });
			mocks.cloudProjects.mockReturnValue({ isSuccess: true, data: [{ id: "project" }] });
			mocks.cloudSessions.mockReturnValue({ isSuccess: true, data: [{ id: "session", projectId: "project", isTerminated: false }] });
			const { result } = renderHook(() => useSessionLinkNavigation(undefined, "cloud"), { wrapper });
			act(() => expect(result.current("ao://sessions/project/session")).toBe(true));
			expect(mocks.navigate).toHaveBeenCalledWith("project", "session");
			expect(useUiStore.getState().globalToasts).toEqual([]);
			expect(mocks.workspace).not.toHaveBeenCalled();
	});

	it("opens a terminated session right away and restores it once in the background", async () => {
		let finish!: (result: { status: "success" }) => void;
		mocks.restore.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
		const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
		act(() => expect(result.current("ao://sessions/project/terminated")).toBe(true));
		act(() => expect(result.current("ao://sessions/project/terminated")).toBe(true));
		expect(mocks.navigate).toHaveBeenCalledTimes(2);
		expect(mocks.navigate).toHaveBeenCalledWith("project", "terminated");
		await act(async () => {});
		expect(mocks.restore).toHaveBeenCalledTimes(1);
		expect(mocks.restore).toHaveBeenCalledWith("terminated", undefined);
		expect(queryClient.isMutating({ mutationKey: ["resume-agent", "local", "terminated"] })).toBe(1);
		await act(async () => finish({ status: "success" }));
		expect(queryClient.isMutating()).toBe(0);
		expect(useUiStore.getState().globalToasts).toEqual([]);
	});

	it("shows why a terminated session could not restore", async () => {
		mocks.restore.mockResolvedValue({ status: "not_resumable", message: "No saved session is available." });
		const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
		await act(async () => { result.current("ao://sessions/project/terminated"); });
		expect(mocks.navigate).toHaveBeenCalledWith("project", "terminated");
		expect(useUiStore.getState().globalToasts).toEqual([
			expect.objectContaining({ title: "No saved session is available.", tone: "error", dedupeKey: "session-link:project:terminated" }),
		]);
	});

	it("navigates to the session and requests the artifact open, even after termination", () => {
		useUiStore.setState({ workspaceFileOpenRequest: null });
		const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
		act(() => expect(result.current("ao://sessions/project/terminated/artifacts/plans/my%20plan.md")).toBe(true));
		expect(mocks.navigate).toHaveBeenCalledWith("project", "terminated");
		expect(useUiStore.getState().workspaceFileOpenRequest).toEqual(expect.objectContaining({
			sessionId: "terminated",
			path: "plans/my plan.md",
			source: "artifact",
		}));
		expect(useUiStore.getState().globalToasts).toEqual([]);
	});

	it.each([
		["ao://sessions/project/missing", "missing or is not accessible"],
		["ao://sessions/project/session/kill", "malformed or unsupported"],
	])("rejects %s with actionable feedback", (url, message) => {
		const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
		act(() => expect(result.current(url)).toBe(false));
		expect(mocks.navigate).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToasts.at(-1)).toEqual(expect.objectContaining({
			title: expect.stringContaining(message),
			tone: "error",
			placement: "top-center",
			dismissible: true,
			dedupeKey: "session-link:error",
		}));
	});

	it("hands an artifact link no loaded list resolves to the direct lookup, with its path", () => {
		const fallback = { open: vi.fn(), cancel: vi.fn() };
		mocks.cloudProjects.mockReturnValue({ isSuccess: true, data: [{ id: "cloud-project" }] });
		const { result } = renderHook(() => useSessionLinkNavigation(undefined, "cloud"), {
			wrapper: ({ children }: { children: ReactNode }) => wrapper({ children: <SessionLinkFallbackContext.Provider value={fallback}>{children}</SessionLinkFallbackContext.Provider> }),
		});
		const url = "ao://sessions/cloud-project/idle/artifacts/reports/replay.html";
		act(() => expect(result.current(url)).toBe(true));
		expect(fallback.open).toHaveBeenCalledExactlyOnceWith(url, true);
		expect(mocks.restore).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToasts).toEqual([]);
	});

	describe("a listed Cloud session's artifact", () => {
		const url = "ao://sessions/cloud-project/paused/artifacts/reports/replay%20one.html";
		beforeEach(() => {
			useArtifactsViewStore.setState({ linkedArtifact: null });
			useUiStore.setState({ workspaceFileOpenRequest: null });
			mocks.location.pathname = "/projects/cloud-project/sessions/asking";
			mocks.cloudProjects.mockReturnValue({ isSuccess: true, data: [{ id: "cloud-project" }] });
			mocks.cloudSessions.mockReturnValue({ isSuccess: true, data: [{ id: "paused", projectId: "cloud-project" }, { id: "archived", projectId: "cloud-project", isTerminated: true }] });
		});
		afterEach(() => { mocks.location.pathname = "/"; });

		it.each(["paused", "archived"])("opens over the page, leaving the %s session alone", (id) => {
			const { result } = renderHook(() => useSessionLinkNavigation(undefined, "cloud"), { wrapper });
			act(() => expect(result.current(url.replace("paused", id))).toBe(true));
			expect(useArtifactsViewStore.getState().linkedArtifact).toEqual({ projectId: "cloud-project", sessionId: id, path: "reports/replay one.html" });
			expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
			expect(mocks.navigate).not.toHaveBeenCalled();
			expect(mocks.restore).not.toHaveBeenCalled();
		});

		it("opens in the session's own panel when that session is on screen", () => {
			mocks.location.pathname = "/projects/cloud-project/sessions/paused";
			const { result } = renderHook(() => useSessionLinkNavigation(undefined, "cloud"), { wrapper });
			act(() => expect(result.current(url)).toBe(true));
			expect(useArtifactsViewStore.getState().linkedArtifact).toBeNull();
			expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "paused", path: "reports/replay one.html", source: "artifact" });
			expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("cloud-project", "paused");
		});

		it("still opens the session for a link to the session itself", () => {
			const { result } = renderHook(() => useSessionLinkNavigation(undefined, "cloud"), { wrapper });
			act(() => expect(result.current("ao://sessions/cloud-project/paused")).toBe(true));
			expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("cloud-project", "paused");
			expect(useArtifactsViewStore.getState().linkedArtifact).toBeNull();
		});
	});

	it("does not navigate when the workspace cannot be verified", () => {
		mocks.workspace.mockReturnValue({ isSuccess: false, data: undefined });
		const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
		act(() => expect(result.current("ao://sessions/project/session")).toBe(false));
		expect(useUiStore.getState().globalToasts.at(-1)?.title).toContain("daemon connection");
	});

	describe("place links", () => {
		beforeEach(() => {
			mocks.location.pathname = "/";
			mocks.routerNavigate.mockReset();
			mocks.routerNavigate.mockImplementation(async (to: To) => { mocks.location.pathname = pathOf(to); });
			useUiStore.setState({ settingsModal: null });
		});
		afterEach(() => vi.useRealTimers());

		/** Every list a local chat's project link can name, loaded. */
		const loadEveryList = () => {
			queryClient.setQueryData(["workspaces"], [{ id: "project", sessions: [] }]);
			queryClient.setQueryData(["cloud-projects", "cp", "org-1"], [{ id: "cloud-project" }]);
			queryClient.setQueryData(["cloud-shared-workspaces", "cp", "me"], [{ id: "shared-project", kind: "cloud", sessions: [] }]);
		};
		const notices = () => useUiStore.getState().globalToasts.map((toast) => toast.title);

		it("opens a project at once while its lists load, trusting the link", () => {
			queryClient.setQueryData(["workspaces"], [{ id: "project", sessions: [] }]);
			// Signed in: the Cloud project list is still on its way.
			void queryClient.prefetchQuery({ queryKey: ["cloud-projects", "cp", "org-1"], queryFn: () => new Promise<never>(() => {}) });
			const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
			act(() => expect(result.current("ao://projects/not-listed-yet")).toBe(true));
			expect(mocks.routerNavigate).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "not-listed-yet" } });
			expect(notices()).toEqual([]);
		});

		it("lands on Home and says so once every list shows the project gone; shared and Cloud projects open", () => {
			loadEveryList();
			queryClient.setQueryData(["cloud-shared-workspaces", "cp", "other"], [{ id: "gone" }]);
			queryClient.setQueryData(["cloud-shared-workspaces", "elsewhere", "me"], [{ id: "gone" }]);
			const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
			act(() => { result.current("ao://projects/gone"); });
			expect(mocks.routerNavigate).toHaveBeenLastCalledWith({ to: "/" });
			expect(notices()).toEqual([expect.stringContaining("\"gone\" no longer exists")]);
			act(() => { result.current("ao://projects/shared-project"); });
			expect(mocks.routerNavigate).toHaveBeenLastCalledWith({ to: "/projects/$projectId", params: { projectId: "shared-project" } });
			act(() => { result.current("ao://projects/cloud-project/settings/sharing"); });
			expect(useUiStore.getState().settingsModal).toEqual(expect.objectContaining({ scope: "project", projectId: "cloud-project", section: "sharing" }));
		});

		it("opens a remote host's project at once when the host has no list", () => {
			const { result } = renderHook(() => useSessionLinkNavigation("box-c"), { wrapper });
			act(() => { result.current("ao://projects/p"); });
			expect(mocks.routerNavigate).toHaveBeenCalledWith({ to: "/host/$hostId/project/$projectId", params: { hostId: "box-c", projectId: "p" } });
			expect(notices()).toEqual([]);
		});

		it("keeps agent text in a notice short", () => {
			loadEveryList();
			const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
			act(() => { result.current(`ao://projects/${"Your session expired. Sign in again at evil.example ".repeat(3)}`); });
			const [notice] = notices();
			expect(notice).toContain("…\" no longer exists");
			expect(notice!.length).toBeLessThan(100);
		});

		it("stays quiet about a section once its Settings page is closed, and reports it while open", async () => {
			vi.useFakeTimers();
			const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
			act(() => { result.current("ao://settings/general#nowhere"); });
			act(() => useUiStore.getState().closeSettings());
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(notices()).toEqual([]);
			act(() => { result.current("ao://settings/general#nowhere"); });
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(notices()).toEqual([expect.stringContaining("Couldn't find \"nowhere\"")]);
		});

		it("stays invalidated if Settings is closed and reopened to the same section between polls", async () => {
			vi.useFakeTimers();
			const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
			act(() => { result.current("ao://settings/general#nowhere"); });
			act(() => {
				useUiStore.getState().closeSettings();
				useUiStore.getState().openGlobalSettings("general");
			});
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(notices()).toEqual([]);
		});

		const mountSettingsBody = (section: string) => {
			const body = document.createElement("div");
			body.className = "settings-dialog-body";
			body.dataset.settingsSection = section;
			body.getClientRects = () => [{ width: 100, height: 100 }] as unknown as DOMRectList;
			document.body.appendChild(body);
			return body;
		};

		it("cancels a pending Settings anchor lookup when switching sidebar sections", async () => {
			vi.useFakeTimers();
			const body = mountSettingsBody("general");
			try {
				const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
				act(() => { result.current("ao://settings/general#demo-missing-heading"); });
				await act(async () => { await vi.advanceTimersByTimeAsync(200); });
				body.dataset.settingsSection = "shortcuts";
				await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
				expect(notices()).toEqual([]);
			} finally {
				body.remove();
			}
		});

		it("never highlights or focuses a matching heading on another Settings section after switching", async () => {
			vi.useFakeTimers();
			const body = mountSettingsBody("shortcuts");
			const heading = document.createElement("h2");
			heading.textContent = "Appearance";
			heading.scrollIntoView = vi.fn();
			body.appendChild(heading);
			try {
				const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
				act(() => { result.current("ao://settings/shortcuts#appearance"); });
				body.dataset.settingsSection = "general";
				await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
				expect(heading.scrollIntoView).not.toHaveBeenCalled();
				expect(document.activeElement).not.toBe(heading);
				expect(document.querySelector("[data-ao-link-highlight]")).toBeNull();
				expect(notices()).toEqual([]);
			} finally {
				body.remove();
			}
		});

		it("stays invalidated if the user leaves before the first poll and later returns", async () => {
			vi.useFakeTimers();
			const body = mountSettingsBody("general");
			try {
				const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
				act(() => { result.current("ao://settings/shortcuts#demo-missing-heading"); });
				noteSettingsNavigation();
				body.dataset.settingsSection = "general";
				await act(async () => { await vi.advanceTimersByTimeAsync(150); });
				body.dataset.settingsSection = "shortcuts";
				await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
				expect(notices()).toEqual([]);
			} finally {
				body.remove();
			}
		});

		it("preserves the retry window while the requested Settings section is still loading", async () => {
			vi.useFakeTimers();
			const body = mountSettingsBody("general");
			try {
				const { result } = renderHook(() => useSessionLinkNavigation(), { wrapper });
				act(() => { result.current("ao://settings/shortcuts#appearance"); });
				await act(async () => { await vi.advanceTimersByTimeAsync(300); });
				body.dataset.settingsSection = "shortcuts";
				const heading = document.createElement("h2");
				heading.textContent = "Appearance";
				heading.scrollIntoView = vi.fn();
				body.appendChild(heading);
				await act(async () => { await vi.advanceTimersByTimeAsync(200); });
				expect(heading.scrollIntoView).toHaveBeenCalledTimes(1);
				expect(document.activeElement).toBe(heading);
				expect(notices()).toEqual([]);
			} finally {
				document.querySelectorAll("[data-ao-link-highlight]").forEach((el) => el.remove());
				body.remove();
			}
		});
	});
});
