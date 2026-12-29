import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readChatSessionDraft, writeChatComposerText } from "../lib/chat-drafts";
import { CloudCpError } from "../lib/cloud-cp";
import { cloudMeQueryKey } from "../lib/cloud-offering";
import { keepTerminalDraft } from "../lib/kept-terminal-draft";
import { settingsQueryKey } from "./useSettings";
import type { WorkspaceSummary } from "../types/workspace";
import { useAddNewOrchestratorRepos, useCreateCloudOrchestrator, useCreateOrchestratorProject, useEnsureChatOrchestrator, useOrchestratorRepoFolders } from "./useProjectBot";

const { postMock, getMock, deleteMock, hostPost, hostGet, hostPatch } = vi.hoisted(() => ({ postMock: vi.fn(), deleteMock: vi.fn(), getMock: vi.fn(), hostPost: vi.fn(), hostGet: vi.fn(), hostPatch: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { POST: postMock, GET: getMock },
	apiErrorCode: (error?: { code?: string }) => error?.code,
	apiErrorDetails: (error?: { details?: object }) => error?.details,
	apiErrorMessage: (error?: { message?: string }, fallback = "Request failed") => error?.message ?? fallback,
}));

vi.mock("../lib/host-clients", () => ({
	clientForHost: () => ({ POST: hostPost, GET: hostGet, PATCH: hostPatch }),
	clientForSessionHost: (hostId?: string) => (hostId === "box" ? { POST: hostPost, GET: hostGet } : { POST: postMock, GET: getMock, DELETE: deleteMock }),
}));

const cloud = vi.hoisted(() => ({
	grants: [] as { githubRepositoryId: string; htmlUrl: string }[],
	client: { listProjectRepositories: vi.fn(), addProjectRepository: vi.fn(), removeProjectRepository: vi.fn(), createOrchestrator: vi.fn(), me: vi.fn(), listUserProviderConnections: vi.fn(), ensureChatOrchestrator: vi.fn() },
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

	it("sends the new orchestrator's name and look as config.identity, which the daemon accepts", async () => {
		postMock.mockResolvedValue({ data: { project: { id: "nova" } } });
		const { result } = renderHook(() => useCreateOrchestratorProject(), { wrapper });
		let id: string | undefined;
		await act(async () => {
			id = await result.current.mutateAsync({ name: "Nova", color: "violet" });
		});
		expect(id).toBe("nova");
		expect(postMock).toHaveBeenCalledWith("/api/v1/projects", {
			body: { path: "", name: "Nova", repos: [], config: { identity: { name: "Nova", color: "violet", setUp: true } } },
		});
		// The daemon refuses an unknown config key, so the retired name must not come back.
		expect(postMock.mock.calls[0][1].body.config).not.toHaveProperty("bot");
	});

	it("sends the picked agent as the orchestrator role, with only the model, mode and effort set", async () => {
		postMock.mockResolvedValue({ data: { project: { id: "nova" } } });
		const { result } = renderHook(() => useCreateOrchestratorProject(), { wrapper });
		await act(() => result.current.mutateAsync({ name: "Nova", color: "violet", agent: { harness: "codex", model: "gpt-5.5", mode: "", effort: "high" } }));
		expect(postMock.mock.calls[0][1].body.config.orchestrator).toEqual({ agent: "codex", agentConfig: { model: "gpt-5.5", effort: "high" } });
		await act(() => result.current.mutateAsync({ name: "Nova", color: "violet", agent: { harness: "amp", model: "", mode: "high", effort: "" } }));
		expect(postMock.mock.calls[1][1].body.config.orchestrator).toEqual({ agent: "amp", agentConfig: { mode: "high" } });
		await act(() => result.current.mutateAsync({ name: "Nova", color: "violet", agent: { harness: "claude-code", model: "", mode: "", effort: "" } }));
		expect(postMock.mock.calls[2][1].body.config.orchestrator).toEqual({ agent: "claude-code" });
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

	it("sends the picked agent as config.orchestrator, as Cloud's project config takes it", async () => {
		const { result } = renderHook(() => useCreateCloudOrchestrator("org-1"), { wrapper });
		await act(() => result.current.mutateAsync({ name: "Nova", color: "violet", agent: { harness: "codex", model: "gpt-5.5", mode: "plan", effort: "low" } }));
		expect(cloud.client.createOrchestrator).toHaveBeenCalledWith("org-1", { name: "Nova", color: "violet", config: { orchestrator: { agent: "codex", agentConfig: { model: "gpt-5.5", effort: "low" } } } });
	});

	it("does not read the offering without a template", async () => {
		const { result } = renderHook(() => useCreateCloudOrchestrator("org-1"), { wrapper });
		await act(() => result.current.mutateAsync({ name: "Nova", color: "violet", objective: "Mine" }));
		expect(cloud.client.me).not.toHaveBeenCalled();
		expect(cloud.client.createOrchestrator).toHaveBeenCalledWith("org-1", { name: "Nova", color: "violet", objective: "Mine" });
	});
});

describe("useEnsureChatOrchestrator on a self-hosted machine", () => {
	let hostMode: string;
	let startedIn: string[];
	beforeEach(() => {
		hostMode = "v1";
		startedIn = [];
		window.localStorage.clear();
		hostGet.mockReset().mockImplementation(async () => ({ data: { orchestratorMode: hostMode } }));
		hostPatch.mockReset().mockImplementation(async (_path: string, { body }: { body: { mode: string } }) => {
			hostMode = body.mode;
			return { data: {} };
		});
		// The daemon greets only when its own mode is V2 as the orchestrator starts.
		hostPost.mockReset().mockImplementation(async () => {
			startedIn.push(hostMode);
			return { data: { state: "ready", session: { id: "nova-1" } } };
		});
	});
	const open = () => renderHook(() => useEnsureChatOrchestrator("nova", { hostId: "box" }, true, true), { wrapper });

	it("starts it in V2 when the machine went back to V1 after this computer last switched it", async () => {
		window.localStorage.setItem("ao.orchestratorMode.hosts", JSON.stringify({ box: "v2" }));
		const { result } = open();
		await waitFor(() => expect(result.current.data?.state).toBe("ready"));
		expect(startedIn).toEqual(["v2"]);
		// Someone puts the machine back in V1 while this page still asks: their choice stands.
		hostMode = "v1";
		await act(() => result.current.refetch());
		expect(hostPatch).toHaveBeenCalledTimes(1);
		expect(hostMode).toBe("v1");
	});

	it("starts nothing while the machine can't be switched, and starts in V2 on Retry", async () => {
		hostPatch.mockResolvedValueOnce({ error: { message: "database is locked" } });
		const { result } = open();
		await waitFor(() => expect(result.current.error).toEqual({ message: "database is locked" }));
		expect(startedIn).toEqual([]);
		await act(() => result.current.refetch());
		expect(startedIn).toEqual(["v2"]);
	});

	it("asks the machine itself, and keeps its mode when an orchestrator this window's list lacks already runs there", async () => {
		const sessions = vi.fn().mockResolvedValueOnce({ error: { message: "database is locked" } }).mockResolvedValue({ data: { sessions: [{ id: "nova-1", kind: "orchestrator" }] } });
		hostGet.mockImplementation(async (path: string, options: object) => path === "/api/v1/sessions" ? sessions(options) : { data: { orchestratorMode: hostMode } });
		const { result } = open();
		await waitFor(() => expect(result.current.error).toEqual({ message: "database is locked" }));
		expect(startedIn).toEqual([]);
		await act(() => result.current.refetch());
		expect(sessions).toHaveBeenLastCalledWith(expect.objectContaining({ params: { query: { project: "nova", orchestratorOnly: true, active: true } } }));
		expect(hostPatch).not.toHaveBeenCalled();
		expect(startedIn).toEqual(["v1"]);
	});

	it("does not switch the machine once this computer went to V1 during the check", async () => {
		const queryClient = new QueryClient();
		let answer = (_: object) => {};
		hostGet.mockImplementation((path: string) => path === "/api/v1/sessions" ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ data: { orchestratorMode: hostMode } }));
		const { result } = renderHook(() => useEnsureChatOrchestrator("nova", { hostId: "box" }, true, true), {
			wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children),
		});
		await waitFor(() => expect(hostGet).toHaveBeenCalledTimes(2));
		queryClient.setQueryData(settingsQueryKey, { orchestratorMode: "v1" });
		answer({ data: { sessions: [] } });
		await waitFor(() => expect(result.current.data?.state).toBe("ready"));
		expect(hostPatch).not.toHaveBeenCalled();
	});
});

describe("a terminal's unsent text", () => {
	const old = { id: "ao-1", createdAt: "2026-12-29T05:00:00Z" };
	const box = (session: { id: string; createdAt: string }) => readChatSessionDraft({ sessionId: session.id, incarnation: session.createdAt }).composer.text;
	const open = () => renderHook(() => useEnsureChatOrchestrator("ao"), { wrapper });
	beforeEach(() => {
		localStorage.clear();
		postMock.mockReset();
	});

	it("is in the message box before the daemon is told it was kept", async () => {
		let atAck = "";
		postMock.mockImplementation(async (_path: string, init: { body?: { keptDraft?: string } }) => {
			if (!init.body) return { data: { state: "waiting", reasonCode: "TERMINAL_DRAFT", draft: "ship it", session: old } };
			atAck = box(old);
			return { data: { state: "ready", session: old } };
		});
		const { result } = open();
		await waitFor(() => expect(result.current.data?.state).toBe("ready"));
		expect(postMock.mock.calls[1][1].body).toEqual({ keptDraft: "ship it" });
		expect(atAck).toBe("ship it");
	});

	it("follows the orchestrator that replaces the terminal", async () => {
		const next = { id: "ao-2", createdAt: "2026-12-29T06:00:00Z" };
		postMock.mockImplementation(async (_path: string, init: { body?: object }) => ({ data: init.body
			? { state: "ready", session: next } : { state: "waiting", reasonCode: "TERMINAL_DRAFT", draft: "ship it", session: old } }));
		const { result } = open();
		await waitFor(() => expect(result.current.data?.state).toBe("ready"));
		expect([box(old), box(next)]).toEqual(["", "ship it"]);
	});

	it("keeps what the message box holds, and one copy of text edited since", () => {
		writeChatComposerText({ sessionId: old.id, incarnation: old.createdAt }, "mine");
		keepTerminalDraft(old, "ship");
		keepTerminalDraft(old, "ship it");
		expect(box(old)).toBe("mine\n\nship it");
	});
});

it("asks again what Cloud offers when that read fails, and starts nothing until it knows", async () => {
	const providers = { providerConnections: [{ id: "g-1", provider: "grok", label: "default", validationState: "valid" }] };
	cloud.client.listUserProviderConnections.mockReset().mockResolvedValueOnce(providers).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(providers);
	cloud.client.me.mockReset().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ chatHarnesses: ["grok"] });
	cloud.client.ensureChatOrchestrator.mockReset().mockResolvedValue({ state: "ready", session: { id: "s-1" } });
	const { result } = renderHook(() => useEnsureChatOrchestrator("nova", { cloudOrgId: "org-1" }), { wrapper });
	for (const failures of [1, 2]) {
		await waitFor(() => expect(result.current.failureCount).toBe(failures), { timeout: 5_000 });
		expect(result.current.isError).toBe(false);
		expect(cloud.client.ensureChatOrchestrator).not.toHaveBeenCalled();
	}
	await waitFor(() => expect(result.current.data?.state).toBe("ready"), { timeout: 5_000 });
	expect(cloud.client.ensureChatOrchestrator).toHaveBeenCalledExactlyOnceWith("org-1", "nova", { harness: "grok" });
}, 15_000);

it("starts on the project's own agent when the control plane has no provider list", async () => {
	cloud.client.listUserProviderConnections.mockReset().mockRejectedValue(new CloudCpError("Not Found", { status: 404 }));
	cloud.client.ensureChatOrchestrator.mockReset().mockResolvedValue({ state: "ready", session: { id: "s-1" } });
	const { result } = renderHook(() => useEnsureChatOrchestrator("nova", { cloudOrgId: "org-1" }), { wrapper });
	await waitFor(() => expect(result.current.data?.state).toBe("ready"));
	expect(cloud.client.ensureChatOrchestrator).toHaveBeenCalledExactlyOnceWith("org-1", "nova", {});
});

it("makes and fills a new orchestrator on the self-hosted machine given, never here", async () => {
	postMock.mockReset();
	getMock.mockReset();
	hostPost.mockResolvedValue({ data: { project: { id: "nova" } } });
	const { result } = renderHook(() => ({
		create: useCreateOrchestratorProject("box"),
		addRepos: useAddNewOrchestratorRepos(undefined, "box"),
	}), { wrapper });
	await act(async () => {
		const id = await result.current.create.mutateAsync({ name: "Nova", color: "violet" });
		await result.current.addRepos(id, false, ["/srv/api"]);
	});
	expect(hostPost.mock.calls.map(([path]) => path)).toEqual(["/api/v1/projects", "/api/v1/projects/{id}/repos"]);
	expect(postMock).not.toHaveBeenCalled();
	expect(getMock.mock.calls.filter(([path]) => path !== "/api/v1/settings")).toEqual([]);
});

it("makes a template's orchestrator with its objective on a machine that predates templates", async () => {
	hostPost.mockReset().mockImplementation(async (_path: string, { body }: { body: { config: { identity: object } } }) =>
		"objectiveTemplate" in body.config.identity ? { error: { code: "INVALID_JSON", message: "Invalid JSON body" } } : { data: { project: { id: "nova" } } });
	const { result } = renderHook(() => useCreateOrchestratorProject("box"), { wrapper });
	const made = { name: "Nova", color: "violet", objective: "Keep my PR review queue clear" };
	await act(async () => expect(await result.current.mutateAsync({ ...made, objectiveTemplate: "pr-reviewer" })).toBe("nova"));
	expect(hostPost.mock.calls.at(-1)?.[1].body.config.identity).toEqual({ ...made, setUp: true });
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
	cloud.client.removeProjectRepository.mockResolvedValue({ repositories: [repository("9", "docs")] });
	await result.current("nova", true, []);
	expect(cloud.client.removeProjectRepository.mock.calls).toEqual([["org-1", "nova", "web"]]);
});

it("adds a new Cloud orchestrator's main repository first, then the rest side by side", async () => {
	cloud.grants = ["a", "b", "c"].map((name) => ({ htmlUrl: `https://github.com/acme/${name}`, githubRepositoryId: name }));
	cloud.client.listProjectRepositories.mockResolvedValue({ repositories: [] });
	const pending = new Map<string, () => void>();
	cloud.client.addProjectRepository.mockImplementation((_org: string, _project: string, id: string) => new Promise<void>((resolve) => pending.set(id, resolve)));
	const { result } = renderHook(() => useAddNewOrchestratorRepos("org-1"), { wrapper });
	const added = result.current("p1", true, ["a", "b", "c"].map((name) => `https://github.com/acme/${name}`));
	await vi.waitFor(() => expect([...pending.keys()]).toEqual(["a"]));
	pending.get("a")!();
	await vi.waitFor(() => expect([...pending.keys()]).toEqual(["a", "b", "c"]));
	pending.get("b")!();
	pending.get("c")!();
	await added;
});

it("adds one at a time again once a retry removes the Cloud orchestrator's only repository", async () => {
	cloud.grants = ["a", "b", "c"].map((name) => ({ htmlUrl: `https://github.com/acme/${name}`, githubRepositoryId: name }));
	const url = (name: string) => `https://github.com/acme/${name}`;
	cloud.client.listProjectRepositories.mockResolvedValueOnce({ repositories: [] });
	cloud.client.addProjectRepository.mockReset().mockResolvedValue({});
	const { result } = renderHook(() => useAddNewOrchestratorRepos("org-1"), { wrapper });
	await result.current("nova", true, [url("a")]);
	cloud.client.listProjectRepositories.mockResolvedValue({ repositories: [{ githubRepositoryId: "a", name: "a", url: url("a") }] });
	cloud.client.removeProjectRepository.mockReset().mockResolvedValue({ repositories: [] });
	const pending = new Map<string, () => void>();
	cloud.client.addProjectRepository.mockImplementation((_org: string, _project: string, id: string) => new Promise<void>((resolve) => pending.set(id, resolve)));
	const added = result.current("nova", true, [url("b"), url("c")]);
	await vi.waitFor(() => expect([...pending.keys()]).toEqual(["b"]));
	pending.get("b")!();
	await vi.waitFor(() => expect([...pending.keys()]).toEqual(["b", "c"]));
	pending.get("c")!();
	await added;
});

it("lists the folders this computer's other orchestrators took as repos, never a scanned one or a plain project's", async () => {
	let finishSecond = () => {};
	const secondHeld = new Promise<void>((resolve) => { finishSecond = resolve; });
	getMock.mockReset().mockImplementation(async (_route: string, { params }: { params: { path: { id: string } } }) => {
		if (params.path.id === "second") await secondHeld;
		return {
			data: {
				repos: params.path.id === "first"
					? [{ name: "my-app", relativePath: "my-app", sourcePath: "/src/my-app", origin: "added" }, { name: "notes", relativePath: "notes", origin: "project" }]
					: [{ name: "api", relativePath: "api", sourcePath: "/src/api", origin: "added" }],
			},
		};
	});
	const workspaces = [
		{ id: "first", rootManaged: true },
		{ id: "second", rootManaged: true },
		{ id: "own", rootManaged: true },
		{ id: "plain", path: "/src/plain" },
		{ id: "remote", rootManaged: true, hostId: "box" },
	] as WorkspaceSummary[];
	const { result } = renderHook(() => useOrchestratorRepoFolders(workspaces, undefined, "own"), { wrapper });
	await vi.waitFor(() => expect(getMock.mock.calls.map(([, options]) => options.params.path.id)).toEqual(["first", "second"]));
	// Nothing shows while one orchestrator is still being read, so the list arrives once, in order.
	await act(async () => {});
	expect(result.current).toEqual([]);
	await act(async () => finishSecond());
	await vi.waitFor(() => expect(result.current).toEqual([{ path: "/src/my-app", name: "my-app" }, { path: "/src/api", name: "api" }]));
});
