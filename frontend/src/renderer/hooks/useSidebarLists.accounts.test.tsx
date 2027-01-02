import { QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudOnboardingGate } from "../components/CloudOnboardingGate";
import { queryClient } from "../lib/query-client";
import { sessionFoldersQueryKey } from "./useSessionFolders";
import { SIDEBAR_WAIT_MS, useSidebarLists } from "./useSidebarLists";
import { useWorkspaceQuery } from "./useWorkspaceQuery";

const cloud = vi.hoisted(() => ({ userId: "user-1" as string, orgs: {} as Record<string, string>, delayMs: 0, down: false }));
vi.mock("../lib/preview-mode", () => ({ usesPreviewWorkspaceData: false, previewSample: undefined }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: cloud.userId ? "authenticated" : "unauthenticated", session: cloud.userId ? { user: { id: cloud.userId } } : null }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "https://cloud.test", cloudEnabled: true }, error: undefined, isLoading: false }) }));
vi.mock("../lib/api-client", () => ({
	apiClient: { GET: async (url: string) => ({ data: url.endsWith("projects") ? { projects: [{ id: "web", name: "web", path: "/repos/web" }] } : { sessions: [] } }) },
	hasTrustedApiBaseUrl: () => true,
}));
vi.mock("../lib/cloud-cp/renderer-client", () => {
	const answer = async <T,>(value: () => T) => {
		const read = value();
		if (cloud.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, cloud.delayMs));
		if (cloud.down) throw new Error("offline");
		return read;
	};
	const project = (id: string, orgId: string) => ({ id, orgId, displayName: id, config: {} });
	const session = (id: string, projectId: string) => ({ id, projectId, displayName: id, kind: "worker", harness: "codex", status: "idle", activityState: "idle", isTerminated: false, updatedAt: "2026-12-01T00:00:00Z" });
	return {
		createRendererCloudCpClient: () => ({
			me: () => answer(() => ({ user: { id: cloud.userId }, organizations: [{ id: cloud.orgs[cloud.userId] }], activeOrganizationId: cloud.orgs[cloud.userId] })),
			listProjects: (orgId: string, { standaloneAgents }: { standaloneAgents: string }) =>
				answer(() => ({ items: standaloneAgents === "only" ? [] : [project(`project-of-${cloud.userId}`, orgId), project("team", orgId)] })),
			listSessions: () => answer(() => ({ items: [session(`session-of-${cloud.userId}`, "team")] })),
			listSharedProjects: () => answer(() => ({ shared: [{ grant: { role: "viewer" }, project: project(`shared-with-${cloud.userId}`, "org-3") }] })),
			listSharedProjectSessions: (_orgId: string, projectId: string) => answer(() => ({ sessions: [session(`session-${projectId}`, projectId)] })),
		}),
	};
});

type Lists = ReturnType<typeof useSidebarLists>;
let lists: Lists;
let othersSeen: string[] = [];
const rows = () => lists.workspaces.flatMap((workspace) => [workspace.id, ...workspace.sessions.map((session) => session.id)]);
const rowsOf = (userId: string) => ["web", `project-of-${userId}`, "team", `session-of-${userId}`, `shared-with-${userId}`, `session-shared-with-${userId}`];
const saved = () => Array.from({ length: localStorage.length }, (_, index) => localStorage.getItem(localStorage.key(index) ?? "")).join("");

function Sidebar() {
	const workspaces = useWorkspaceQuery();
	lists = useSidebarLists({ workspaces: workspaces.data, cloudSources: workspaces.cloudSources, remoteWorkspaces: [], remoteHosts: [], remoteHostsSettled: true });
	othersSeen.push(...rows().filter((row) => row.includes("user-") && !row.endsWith(cloud.userId)));
	return null;
}
const app = () => <QueryClientProvider client={queryClient}><Sidebar /><CloudOnboardingGate /></QueryClientProvider>;
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("one Cloud account directly replacing another", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localStorage.clear();
		othersSeen = [];
		Object.assign(cloud, { userId: "user-1", orgs: { "user-1": "org-1", "user-2": "org-2" }, delayMs: 0, down: false });
		queryClient.setQueryData(sessionFoldersQueryKey(), {});
	});
	afterEach(() => {
		queryClient.clear();
		vi.useRealTimers();
	});

	it.each([
		["different organizations", "org-2", 0], ["different organizations, slowly", "org-2", 200],
		["the same organization", "org-1", 0], ["the same organization, slowly", "org-1", 200],
	])("settles and saves again after switching away and back: %s", async (_case, secondOrg, delayMs) => {
		cloud.orgs["user-2"] = secondOrg;
		cloud.delayMs = delayMs;
		const view = render(app());
		await wait(SIDEBAR_WAIT_MS + 2_000);
		for (const userId of ["user-2", "user-1", "user-2", "user-1"]) {
			cloud.userId = userId;
			view.rerender(app());
			await wait(SIDEBAR_WAIT_MS + 2_000);
			expect(rows()).toEqual(rowsOf(userId));
			expect(lists.notices).toEqual([]);
			for (const row of rowsOf(userId)) expect(saved()).toContain(`"id":"${row}"`);
			expect(saved()).not.toContain(userId === "user-1" ? "user-2" : "user-1");
		}
		expect(othersSeen).toEqual([]);
	});

	it("settles when Cloud is unreachable on the way back", async () => {
		const view = render(app());
		await wait(SIDEBAR_WAIT_MS + 2_000);
		cloud.userId = "user-2";
		view.rerender(app());
		await wait(SIDEBAR_WAIT_MS + 2_000);
		cloud.down = true;
		cloud.userId = "user-1";
		view.rerender(app());
		await wait(SIDEBAR_WAIT_MS + 2_000);
		expect(lists.notices.map((notice) => notice.state)).toEqual(["failed"]);
		cloud.down = false;
		await wait(20_000);
		expect(lists.notices).toEqual([]);
		expect(saved()).toContain("project-of-user-1");
	});
});
