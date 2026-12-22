import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudMeQueryKey } from "../lib/cloud-offering";
import { useAddNewOrchestratorRepos, useCreateCloudOrchestrator, useCreateOrchestratorProject, useStartNewOrchestratorChat } from "./useProjectBot";

const { postMock, getMock, deleteMock, hostPost, hostGet } = vi.hoisted(() => ({ postMock: vi.fn(), deleteMock: vi.fn(), getMock: vi.fn(), hostPost: vi.fn(), hostGet: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { POST: postMock, GET: getMock },
	apiErrorCode: (error?: { code?: string }) => error?.code,
	apiErrorDetails: (error?: { details?: object }) => error?.details,
	apiErrorMessage: (error?: { message?: string }, fallback = "Request failed") => error?.message ?? fallback,
}));

vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (hostId?: string) => (hostId === "box" ? { POST: hostPost, GET: hostGet } : { POST: postMock, GET: getMock, DELETE: deleteMock }),
}));

const cloud = vi.hoisted(() => ({
	grants: [] as { githubRepositoryId: string; htmlUrl: string }[],
	client: { listProjectRepositories: vi.fn(), addProjectRepository: vi.fn(), removeProjectRepository: vi.fn(), createOrchestrator: vi.fn(), me: vi.fn() },
}));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: cloud.client }) }));
vi.mock("./useCloudGitHubAppRepositories", () => ({
	useCloudGitHubAppRepositories: () => ({ refetch: async () => ({ data: cloud.grants }) }),
}));

function wrapper({ children }: { children: ReactNode }) {
	const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	return createElement(QueryClientProvider, { client: queryClient }, children);
}

describe("useCreateOrchestratorProject", () => {
	beforeEach(() => postMock.mockReset());

	it("sends the new orchestrator's look as config.identity, which the daemon accepts", async () => {
		postMock.mockResolvedValue({ data: { project: { id: "nova" } } });
		const { result } = renderHook(() => useCreateOrchestratorProject(), { wrapper });
		let id: string | undefined;
		await act(async () => {
			id = await result.current.mutateAsync({ name: "Nova", color: "violet" });
		});
		expect(id).toBe("nova");
		expect(postMock).toHaveBeenCalledWith("/api/v1/projects", {
			body: { path: "", name: "Nova", repos: [], config: { identity: { color: "violet", setUp: true } } },
		});
		// The daemon refuses an unknown config key, so the retired name must not come back.
		expect(postMock.mock.calls[0][1].body.config).not.toHaveProperty("bot");
	});
});

describe("useCreateCloudOrchestrator", () => {
	const input = { name: "Nova", color: "violet", objective: "Keep my PR review queue clear", objectiveTemplate: "pr-reviewer" };
	const me = (features: string[]) => ({ organizations: [{ id: "org-1", offering: { providers: ["nodeops"], features } }] });
	beforeEach(() => {
		cloud.client.me.mockReset();
		cloud.client.createOrchestrator.mockReset().mockResolvedValue({ project: { id: "nova" } });
	});

	it("sends the picked objective's template when the control plane takes it by the time of the create", async () => {
		cloud.client.me.mockResolvedValue(me([]));
		const { result } = renderHook(() => useCreateCloudOrchestrator("org-1"), { wrapper });
		await act(() => result.current.mutateAsync(input));
		expect(cloud.client.createOrchestrator).toHaveBeenLastCalledWith("org-1", { name: "Nova", color: "violet", objective: input.objective });
		cloud.client.me.mockResolvedValue(me(["orchestrator.objectives"]));
		await act(() => result.current.mutateAsync(input));
		expect(cloud.client.createOrchestrator).toHaveBeenLastCalledWith("org-1", input);
	});

	it("does not settle for an offering read that started before the create", async () => {
		const queryClient = new QueryClient();
		void queryClient.fetchQuery({ queryKey: [...cloudMeQueryKey, undefined, undefined], queryFn: () => new Promise((resolve) => setTimeout(() => resolve(me([])), 20)) });
		cloud.client.me.mockResolvedValue(me(["orchestrator.objectives"]));
		const { result } = renderHook(() => useCreateCloudOrchestrator("org-1"), {
			wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children),
		});
		await act(() => result.current.mutateAsync(input));
		expect(cloud.client.createOrchestrator).toHaveBeenCalledWith("org-1", input);
	});

	it("fails rather than drop the template when the offering cannot be read", async () => {
		cloud.client.me.mockRejectedValue(new Error("offline"));
		const { result } = renderHook(() => useCreateCloudOrchestrator("org-1"), { wrapper });
		await act(() => expect(result.current.mutateAsync(input)).rejects.toThrow("offline"));
		expect(cloud.client.createOrchestrator).not.toHaveBeenCalled();
	});

	it("does not read the offering without a template", async () => {
		const { result } = renderHook(() => useCreateCloudOrchestrator("org-1"), { wrapper });
		await act(() => result.current.mutateAsync({ name: "Nova", color: "violet", objective: "Mine" }));
		expect(cloud.client.me).not.toHaveBeenCalled();
		expect(cloud.client.createOrchestrator).toHaveBeenCalledWith("org-1", { name: "Nova", color: "violet", objective: "Mine" });
	});
});

describe("useStartNewOrchestratorChat", () => {
	beforeEach(() => {
		postMock.mockReset();
		getMock.mockReset();
	});

	it("tries again when a session read fails to reach the daemon, and waits until the session is provisioned", async () => {
		postMock.mockResolvedValue({ data: { state: "ready", session: { id: "s1" } } });
		getMock
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce({ data: { session: { id: "s1", provisionState: "provisioning" } } })
			.mockResolvedValue({ data: { session: { id: "s1", provisionState: "ready" } } });
		const { result } = renderHook(() => useStartNewOrchestratorChat(), { wrapper });
		await act(() => result.current("nova"));
		expect(getMock).toHaveBeenCalledTimes(3);
	});
});

it("makes, fills and starts a new orchestrator on the self-hosted machine given, never here", async () => {
	postMock.mockReset();
	getMock.mockReset();
	hostPost.mockImplementation(async (path: string) =>
		path.endsWith("ensure-chat") ? { data: { state: "ready", session: { id: "s1" } } } : { data: { project: { id: "nova" } } });
	hostGet.mockResolvedValue({ data: { session: { id: "s1", provisionState: "ready" } } });
	const { result } = renderHook(() => ({
		create: useCreateOrchestratorProject("box"),
		addRepos: useAddNewOrchestratorRepos(undefined, "box"),
		start: useStartNewOrchestratorChat("box"),
	}), { wrapper });
	await act(async () => {
		const id = await result.current.create.mutateAsync({ name: "Nova", color: "violet" });
		await result.current.addRepos(id, false, ["/srv/api"]);
		await result.current.start(id);
	});
	expect(hostPost.mock.calls.map(([path]) => path)).toEqual(["/api/v1/projects", "/api/v1/projects/{id}/repos", "/api/v1/projects/{id}/orchestrator/ensure-chat"]);
	expect(hostGet).toHaveBeenCalledTimes(1);
	expect(postMock).not.toHaveBeenCalled();
	// This app still reads its own settings here; the new chat's session is read only there.
	expect(getMock.mock.calls.filter(([path]) => path !== "/api/v1/settings")).toEqual([]);
});

it("adds folders that share a name, and the rest when one is refused, then names the refused one", async () => {
	const joined: { name: string; path: string }[] = [];
	postMock.mockReset().mockImplementation(async (_route: string, { body }: { body: { path: string; name?: string } }) => {
		const name = body.name ?? body.path.split("/").pop()!;
		if (body.path === "/src/fork") return { error: { code: "PROJECT_REPO_ORIGIN_TAKEN", message: "Same origin as api." } };
		if (joined.some((repo) => repo.name === name)) return { error: { code: "PROJECT_REPO_NAME_TAKEN" } };
		if (joined.some((repo) => repo.path === body.path)) return { error: { code: "PROJECT_REPO_ALREADY_ADDED" } };
		joined.push({ name, path: body.path });
		return { data: {} };
	});
	const { result } = renderHook(() => useAddNewOrchestratorRepos(undefined), { wrapper });
	await expect(result.current("nova", false, ["/a/api", "/src/fork", "/b/api", "/src/web"])).rejects.toThrow("/src/fork: Same origin as api.");
	const all = [{ name: "api", path: "/a/api" }, { name: "api-2", path: "/b/api" }, { name: "web", path: "/src/web" }];
	expect(joined).toEqual(all);
	// The retry without it finds them all there.
	getMock.mockReset().mockResolvedValue({ data: { repos: joined.map((repo) => ({ name: repo.name, sourcePath: repo.path, origin: "added" })) } });
	await result.current("nova", false, ["/a/api", "/b/api", "/src/web"]);
	expect(joined).toEqual(all);
});

it("takes out only what an earlier try added once it is no longer picked, before Add later finishes", async () => {
	postMock.mockReset().mockImplementation(async (_route: string, { body }: { body: { path: string } }) => {
		if (body.path === "/src/bad") return { error: { code: "REPO_PATH_MISSING", message: "Gone." } };
		return body.path === "/src/shared" ? { error: { code: "PROJECT_REPO_ALREADY_ADDED", details: { name: "shared" } } } : { data: {} };
	});
	// docs and shared were attached by another client.
	getMock.mockReset().mockResolvedValue({ data: { repos: ["web", "docs", "shared"].map((name) => ({ name, sourcePath: `/src/${name}`, origin: "added" })) } });
	deleteMock.mockReset().mockResolvedValue({});
	const { result } = renderHook(() => useAddNewOrchestratorRepos(undefined), { wrapper });
	await expect(result.current("nova", false, ["/src/bad", "/src/web", "/src/shared"])).rejects.toThrow("/src/bad: Gone.");
	await result.current("nova", false, []);
	expect(deleteMock.mock.calls.map(([, { params }]) => params.path)).toEqual([{ id: "nova", name: "web" }]);
});

it("takes out only the Cloud repositories an earlier try added", async () => {
	const repository = (id: string, name: string) => ({ githubRepositoryId: id, name, url: `https://github.com/acme/${name}` });
	const attached = [repository("9", "docs")];
	cloud.grants = [{ githubRepositoryId: "1", htmlUrl: "https://github.com/acme/web" }];
	cloud.client.listProjectRepositories.mockImplementation(async () => ({ repositories: [...attached] }));
	cloud.client.addProjectRepository.mockImplementation(async () => void attached.push(repository("1", "web")));
	const { result } = renderHook(() => useAddNewOrchestratorRepos("org-1"), { wrapper });
	await expect(result.current("nova", true, ["https://github.com/acme/web", "https://github.com/acme/gone"])).rejects.toThrow("acme/gone");
	await result.current("nova", true, []);
	expect(cloud.client.removeProjectRepository.mock.calls).toEqual([["org-1", "nova", "web"]]);
});
