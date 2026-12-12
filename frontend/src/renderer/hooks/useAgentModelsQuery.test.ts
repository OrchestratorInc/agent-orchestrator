import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../lib/api-client";
import { cacheAgentModels, readCachedAgentModels } from "../lib/agent-model-cache";
import { agentModelsQueryOptions, discardPendingAgentModelReads, invalidateAgentModelCatalogs, modelCatalogAuthIssue, openCodePickerCatalog, refreshAgentModels, type AgentModelCatalog } from "./useAgentModelsQuery";

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: vi.fn(), POST: vi.fn() },
	apiErrorMessage: () => "Model request failed",
}));

beforeEach(() => window.localStorage.clear());
afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
	window.localStorage.clear();
});

describe("cached model loading", () => {
	const catalog: AgentModelCatalog = {
		agentId: "codex", models: [{ id: "model-one", label: "Model one" }],
		allowCustom: false, customModelEntry: "none", selectionMode: "catalog",
		source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z",
	};

	it("shows the DB catalog while the task response is still pending, then updates recency", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let finish!: (value: { data: AgentModelCatalog }) => void;
		const taskResponse = new Promise<{ data: AgentModelCatalog }>((resolve) => { finish = resolve; });
		vi.mocked(apiClient.GET).mockResolvedValueOnce({ data: catalog } as never).mockReturnValueOnce(taskResponse as never);
		const observer = new QueryObserver(client, agentModelsQueryOptions("codex", ""));
		const unsubscribe = observer.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(catalog));
			expect(observer.getCurrentResult().isFetching).toBe(true);
			expect(observer.getCurrentResult().isPending).toBe(false);
			expect(apiClient.GET).toHaveBeenNthCalledWith(1, "/api/v1/agents/{agent}/models", {
				params: { path: { agent: "codex" }, query: { projectId: undefined, catalogOnly: true } },
			});
			const enriched = { ...catalog, models: [{ ...catalog.models[0], lastUsedAt: "2026-10-18T01:00:00Z" }] };
			finish({ data: enriched });
			await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(enriched));
		} finally {
			finish({ data: catalog });
			unsubscribe();
			client.clear();
		}
	});

	it("shows Settings' catalog for the same scope while the DB read fails", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(agentModelsQueryOptions("codex", "", undefined, true).queryKey, catalog);
		vi.mocked(apiClient.GET).mockRejectedValueOnce(new Error("daemon unavailable"));
		const options = agentModelsQueryOptions("codex", "");
		await expect(client.fetchQuery({ ...options, retry: false })).rejects.toThrow("daemon unavailable");
		expect(client.getQueryData(options.queryKey)).toEqual(catalog);
		expect(apiClient.GET).toHaveBeenCalledTimes(1);
		client.clear();
	});

	it("restores models synchronously after a frontend restart, then applies the DB update before recency", async () => {
		cacheAgentModels({ ...catalog, refreshRecommended: true, refreshState: "refreshing" }, "codex", "");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let finishDB!: (value: { data: AgentModelCatalog }) => void;
		let finishRecency!: (value: { data: AgentModelCatalog }) => void;
		const dbResponse = new Promise<{ data: AgentModelCatalog }>((resolve) => { finishDB = resolve; });
		const recencyResponse = new Promise<{ data: AgentModelCatalog }>((resolve) => { finishRecency = resolve; });
		vi.mocked(apiClient.GET).mockReturnValueOnce(dbResponse as never).mockReturnValueOnce(recencyResponse as never);
		const observer = new QueryObserver(client, agentModelsQueryOptions("codex", ""));
		expect(observer.getCurrentResult().data?.models).toEqual(catalog.models);
		expect(observer.getCurrentResult().data?.refreshRecommended).toBe(false);
		const unsubscribe = observer.subscribe(() => {});
		const updated = { ...catalog, models: [...catalog.models, { id: "model-two", label: "Model two" }] };
		try {
			expect(observer.getCurrentResult().isPending).toBe(false);
			finishDB({ data: updated });
			await vi.waitFor(() => expect(observer.getCurrentResult().data?.models).toEqual(updated.models));
			expect(observer.getCurrentResult().isFetching).toBe(true);
			expect(readCachedAgentModels("codex", "")?.models).toEqual(updated.models);
			finishRecency({ data: updated });
			await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
		} finally {
			finishDB({ data: updated });
			finishRecency({ data: updated });
			unsubscribe();
			client.clear();
		}
	});

	it("keeps the saved frontend catalog when its background DB read fails", async () => {
		cacheAgentModels(catalog, "codex", "");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		vi.mocked(apiClient.GET).mockRejectedValueOnce(new Error("DB unavailable"));
		const options = agentModelsQueryOptions("codex", "");
		await expect(client.fetchQuery(options)).rejects.toThrow("DB unavailable");
		expect(client.getQueryData<AgentModelCatalog>(options.queryKey)?.models).toEqual(catalog.models);
		client.clear();
	});

	it("reuses fresh in-memory models on remount and revalidates after ten minutes", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		vi.mocked(apiClient.GET).mockResolvedValue({ data: catalog } as never);
		const options = agentModelsQueryOptions("codex", "");
		await client.fetchQuery(options);
		expect(apiClient.GET).toHaveBeenCalledTimes(2);
		const freshObserver = new QueryObserver(client, options);
		const unsubscribeFresh = freshObserver.subscribe(() => {});
		try {
			expect(freshObserver.getCurrentResult().data).toEqual(catalog);
			expect(freshObserver.getCurrentResult().isFetching).toBe(false);
			expect(apiClient.GET).toHaveBeenCalledTimes(2);
		} finally {
			unsubscribeFresh();
		}
		client.setQueryData(options.queryKey, catalog, { updatedAt: Date.now() - 10 * 60 * 1_000 - 1 });
		const staleObserver = new QueryObserver(client, options);
		const unsubscribeStale = staleObserver.subscribe(() => {});
		try {
			expect(staleObserver.getCurrentResult().data).toEqual(catalog);
			await vi.waitFor(() => expect(apiClient.GET).toHaveBeenCalledTimes(4));
			await vi.waitFor(() => expect(staleObserver.getCurrentResult().isFetching).toBe(false));
		} finally {
			unsubscribeStale();
			client.clear();
		}
	});

	it("does not let a slow DB read overwrite a manual refresh in memory or storage", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let finishDB!: (value: { data: AgentModelCatalog }) => void;
		const dbResponse = new Promise<{ data: AgentModelCatalog }>((resolve) => { finishDB = resolve; });
		vi.mocked(apiClient.GET).mockReturnValueOnce(dbResponse as never);
		const options = agentModelsQueryOptions("codex", "");
		const pending = client.fetchQuery(options);
		await vi.waitFor(() => expect(apiClient.GET).toHaveBeenCalledTimes(1));
		const fresh = { ...catalog, models: [{ id: "new-model", label: "New model" }] };
		client.setQueryData(options.queryKey, fresh);
		cacheAgentModels(fresh, "codex", "");
		finishDB({ data: catalog });
		expect(await pending).toEqual(fresh);
		expect(client.getQueryData(options.queryKey)).toEqual(fresh);
		expect(readCachedAgentModels("codex", "")?.models).toEqual(fresh.models);
		expect(apiClient.GET).toHaveBeenCalledTimes(1);
		client.clear();
	});

	it("does not let a slow recency response overwrite a newer background catalog", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let finish!: (value: { data: AgentModelCatalog }) => void;
		const recency = new Promise<{ data: AgentModelCatalog }>((resolve) => { finish = resolve; });
		vi.mocked(apiClient.GET).mockResolvedValueOnce({ data: catalog } as never).mockReturnValueOnce(recency as never);
		const options = agentModelsQueryOptions("codex", "");
		const pending = client.fetchQuery(options);
		await vi.waitFor(() => expect(apiClient.GET).toHaveBeenCalledTimes(2));
		const fresh = { ...catalog, models: [{ id: "new-model", label: "New model" }] };
		client.setQueryData(options.queryKey, fresh);
		finish({ data: catalog });
		expect(await pending).toEqual(fresh);
		expect(readCachedAgentModels("codex", "")?.models).toEqual(fresh.models);
		client.clear();
	});

	it("preserves recency for surviving models while refreshing DB facts, even if the history read fails", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions("codex", "");
		const lastUsedAt = "2026-10-18T01:00:00Z";
		client.setQueryData(options.queryKey, { ...catalog, models: [
			{ ...catalog.models[0], lastUsedAt }, { id: "removed-model", label: "Removed model", lastUsedAt },
		] });
		await client.invalidateQueries({ queryKey: options.queryKey });
		const dbCatalog = { ...catalog, models: [
			{ ...catalog.models[0], label: "Renamed model" }, { id: "new-default", label: "New default", isDefault: true },
		] };
		let failHistory!: (error: Error) => void;
		const history = new Promise<never>((_resolve, reject) => { failHistory = reject; });
		vi.mocked(apiClient.GET).mockResolvedValueOnce({ data: dbCatalog } as never).mockReturnValueOnce(history as never);
		const observer = new QueryObserver(client, options);
		const unsubscribe = observer.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(apiClient.GET).toHaveBeenCalledTimes(2));
			const expectedModels = [{ ...dbCatalog.models[0], lastUsedAt }, dbCatalog.models[1]];
			expect(observer.getCurrentResult().data?.models).toEqual(expectedModels);
			expect(readCachedAgentModels("codex", "")?.models).toEqual(expectedModels);
			failHistory(new Error("history unavailable"));
			await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
			expect(observer.getCurrentResult().data?.models).toEqual(expectedModels);
		} finally {
			failHistory(new Error("history unavailable"));
			unsubscribe();
			client.clear();
		}
	});

	it("keeps saved recency when Settings refreshes the same DB catalog", async () => {
		const lastUsedAt = "2026-10-18T01:00:00Z";
		cacheAgentModels({ ...catalog, models: [{ ...catalog.models[0], lastUsedAt }] }, "codex", "");
		vi.mocked(apiClient.GET).mockResolvedValueOnce({ data: catalog } as never);
		const client = new QueryClient();
		await client.fetchQuery(agentModelsQueryOptions("codex", "", undefined, true));
		expect(readCachedAgentModels("codex", "")?.models[0].lastUsedAt).toBe(lastUsedAt);
		client.clear();
	});

	it("ignores corrupt saved data and still reads models from the DB", async () => {
		cacheAgentModels(catalog, "codex", "");
		window.localStorage.setItem(window.localStorage.key(0)!, "not JSON");
		expect(readCachedAgentModels("codex", "")).toBeUndefined();
		vi.mocked(apiClient.GET).mockResolvedValue({ data: catalog } as never);
		const client = new QueryClient();
		expect((await client.fetchQuery(agentModelsQueryOptions("codex", ""))).models).toEqual(catalog.models);
		client.clear();
	});

	it("continues using the DB when browser storage cannot be written", async () => {
		vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
		vi.mocked(apiClient.GET).mockResolvedValue({ data: catalog } as never);
		const client = new QueryClient();
		expect((await client.fetchQuery(agentModelsQueryOptions("codex", ""))).models).toEqual(catalog.models);
		client.clear();
	});

	it("bounds saved snapshots by write recency without removing other renderer state", () => {
		window.localStorage.setItem("another-feature", "keep");
		for (let project = 0; project < 10; project++) cacheAgentModels(catalog, "codex", `project-${project}`);
		cacheAgentModels(catalog, "codex", "project-0");
		cacheAgentModels(catalog, "codex", "project-10");
		cacheAgentModels(catalog, "codex", "project-11");
		expect(window.localStorage.length).toBe(11);
		expect(readCachedAgentModels("codex", "project-0")?.models).toEqual(catalog.models);
		expect(readCachedAgentModels("codex", "project-1")).toBeUndefined();
		expect(readCachedAgentModels("codex", "project-2")).toBeUndefined();
		expect(readCachedAgentModels("codex", "project-11")?.models).toEqual(catalog.models);
		expect(window.localStorage.getItem("another-feature")).toBe("keep");
	});

	it("bounds the total snapshot size and skips catalogs larger than the cache budget", () => {
		const large = { ...catalog, models: [{ id: "large", label: "x".repeat(300_000) }] };
		cacheAgentModels(large, "codex", "first");
		cacheAgentModels(large, "codex", "second");
		expect(readCachedAgentModels("codex", "first")).toBeUndefined();
		expect(readCachedAgentModels("codex", "second")?.models).toEqual(large.models);
		cacheAgentModels({ ...large, models: [{ id: "huge", label: "x".repeat(600_000) }] }, "codex", "second");
		expect(readCachedAgentModels("codex", "second")).toBeUndefined();
	});

	it.each(["catalog", "history"])("ignores a cancelled pre-login %s response after login revalidation", async (phase) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const beforeLogin = { ...catalog, warning: "Not signed in", warningCode: "auth_required" as const };
		const afterLogin = { ...catalog, models: [{ id: "signed-in-model", label: "Signed in model" }] };
		cacheAgentModels(beforeLogin, "codex", "");
		let finishOld!: (value: { data: AgentModelCatalog }) => void;
		const oldResponse = new Promise<{ data: AgentModelCatalog }>((resolve) => { finishOld = resolve; });
		if (phase === "history") vi.mocked(apiClient.GET).mockResolvedValueOnce({ data: beforeLogin } as never);
		vi.mocked(apiClient.GET).mockReturnValueOnce(oldResponse as never).mockResolvedValue({ data: afterLogin } as never);
		const options = agentModelsQueryOptions("codex", "");
		const observer = new QueryObserver(client, options);
		const unsubscribe = observer.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(apiClient.GET).toHaveBeenCalledTimes(phase === "catalog" ? 1 : 2));
			await invalidateAgentModelCatalogs(client, "codex");
			expect(observer.getCurrentResult().data).toEqual(afterLogin);
			finishOld({ data: beforeLogin });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(observer.getCurrentResult().data).toEqual(afterLogin);
			expect(readCachedAgentModels("codex", "")?.models).toEqual(afterLogin.models);
			expect(readCachedAgentModels("codex", "")?.warning).toBeUndefined();
			expect(apiClient.GET).toHaveBeenCalledTimes(phase === "catalog" ? 3 : 4);
		} finally {
			finishOld({ data: beforeLogin });
			unsubscribe();
			client.clear();
		}
	});

	it("clears all saved project catalogs for the changed login without touching another host", async () => {
		cacheAgentModels(catalog, "codex", "");
		cacheAgentModels(catalog, "codex", "project-two");
		cacheAgentModels(catalog, "codex", "", "box-a");
		const client = new QueryClient();
		await invalidateAgentModelCatalogs(client, "codex");
		expect(readCachedAgentModels("codex", "")).toBeUndefined();
		expect(readCachedAgentModels("codex", "project-two")).toBeUndefined();
		expect(readCachedAgentModels("codex", "", "box-a")?.models).toEqual(catalog.models);
		client.clear();
	});

	it("keeps a stale Settings catalog visible when its background read fails", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const settingsOptions = agentModelsQueryOptions("codex", "", undefined, true);
		client.setQueryData(settingsOptions.queryKey, catalog);
		await client.invalidateQueries({ queryKey: settingsOptions.queryKey });
		vi.mocked(apiClient.GET).mockRejectedValueOnce(new Error("daemon unavailable"));
		const options = agentModelsQueryOptions("codex", "");
		await expect(client.fetchQuery(options)).rejects.toThrow("daemon unavailable");
		expect(client.getQueryData(options.queryKey)).toEqual(catalog);
		client.clear();
	});

	it.each([
		{ agent: "codex", project: "@cred:openai_api_key", host: undefined },
		{ agent: "codex", project: "", host: "box-a" },
		{ agent: "claude-code", project: "", host: undefined },
	])("does not borrow a catalog from a different scope: %j", async ({ agent, project, host }) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		cacheAgentModels({ ...catalog, agentId: agent }, agent, project, host);
		client.setQueryData(agentModelsQueryOptions(agent, project, host, true).queryKey, catalog);
		vi.mocked(apiClient.GET).mockRejectedValueOnce(new Error("DB read failed"));
		const options = agentModelsQueryOptions("codex", "");
		await expect(client.fetchQuery({ ...options, retry: false })).rejects.toThrow("DB read failed");
		expect(client.getQueryData(options.queryKey)).toBeUndefined();
		client.clear();
	});
});

describe("modelCatalogAuthIssue", () => {
	it("reads the daemon's warning code", () => {
		expect(modelCatalogAuthIssue({ warning: "x", warningCode: "auth_required" })).toBe("required");
		expect(modelCatalogAuthIssue({ warning: "x", warningCode: "auth_expired" })).toBe("expired");
	});

	it("recognizes login wording from daemons that predate warning codes", () => {
		expect(modelCatalogAuthIssue({ warning: "claude-code: model discovery: Anthropic rejected the credential: OAuth access token has expired. Re-authenticate to continue." })).toBe("required");
		expect(modelCatalogAuthIssue({ warning: "Kiro is not signed in; sign in to load its models" })).toBe("required");
	});

	it("leaves other warnings alone", () => {
		expect(modelCatalogAuthIssue({ warning: "codex model discovery returned no models" })).toBeUndefined();
		expect(modelCatalogAuthIssue({ warning: "Models loaded, but Orchestrator could not update the model cache." })).toBeUndefined();
		expect(modelCatalogAuthIssue(undefined)).toBeUndefined();
	});
});

describe("invalidateAgentModelCatalogs", () => {
	function seeded() {
		const client = new QueryClient();
		const keys = {
			local: ["agent-models", "claude-code", ""],
			localProject: ["agent-models", "claude-code", "proj-1"],
			otherAgent: ["agent-models", "codex", ""],
			remote: ["agent-models", "box-a", "claude-code", ""],
			pickerRevalidation: ["agent-model-revalidation", "claude-code", "", "t1"],
			composerRevalidation: ["agent-model-revalidation", "", "claude-code", "", "t1"],
			settingsRevalidation: ["agent-model-revalidation", "local", "claude-code", "", "t1"],
			remoteRevalidation: ["agent-model-revalidation", "box-a", "claude-code", "", "t1"],
			otherRevalidation: ["agent-model-revalidation", "", "codex", "", "t1"],
		} as const;
		for (const key of Object.values(keys)) client.setQueryData(key, { models: [] });
		const invalidated = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated === true;
		return { client, keys, invalidated };
	}

	it("drops one agent's local catalogs and revalidations only", async () => {
		const { client, keys, invalidated } = seeded();
		await invalidateAgentModelCatalogs(client, "claude-code");
		expect([keys.local, keys.localProject, keys.pickerRevalidation, keys.composerRevalidation, keys.settingsRevalidation].every(invalidated)).toBe(true);
		expect([keys.otherAgent, keys.remote, keys.remoteRevalidation, keys.otherRevalidation].some(invalidated)).toBe(false);
	});

	it("scopes a remote host's invalidation to that host", async () => {
		const { client, keys, invalidated } = seeded();
		await invalidateAgentModelCatalogs(client, "claude-code", "box-a");
		expect(invalidated(keys.remote) && invalidated(keys.remoteRevalidation)).toBe(true);
		expect([keys.local, keys.composerRevalidation, keys.otherRevalidation].some(invalidated)).toBe(false);
	});
});


describe("OpenCode single-read catalogs", () => {
	// First-paint reads (runnableOnly) go to their own mock, so the picker
	// reads below keep their queued responses and call counts.
	const pickerGET = vi.fn();
	const firstPaintGET = vi.fn();
	beforeEach(() => {
		firstPaintGET.mockImplementation(() => new Promise(() => {}));
		vi.mocked(apiClient.GET).mockImplementation(((path: string, init: { params: { query?: { runnableOnly?: boolean } } }) =>
			(init.params.query?.runnableOnly ? firstPaintGET : pickerGET)(path, init)) as never);
	});

	it("shows an already-loaded Settings catalog during its single OpenCode read", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const catalog: AgentModelCatalog = { agentId: "opencode", models: [{ id: "provider/model", label: "Model" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		client.setQueryData(agentModelsQueryOptions("opencode", "", undefined, true).queryKey, catalog);
		let finish!: (value: { data: AgentModelCatalog }) => void;
		pickerGET.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as never);
		const observer = new QueryObserver(client, agentModelsQueryOptions("opencode", ""));
		const unsubscribe = observer.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(catalog));
			expect(pickerGET).toHaveBeenCalledTimes(1);
			finish({ data: catalog });
			await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
		} finally { finish({ data: catalog }); unsubscribe(); client.clear(); }
	});

	it.each(["opencode", "opencode-v2"])("reuses the pending %s device read after an observer remount", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions(agentId, "");
		const catalog: AgentModelCatalog = { agentId, models: [{ id: "provider/model", label: "Model" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		let finish!: (value: { data: AgentModelCatalog }) => void;
		pickerGET.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as never);
		const first = new QueryObserver(client, options);
		const unsubscribe = first.subscribe(() => {});
		await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
		unsubscribe();
		const second = new QueryObserver(client, options);
		const unsubscribeSecond = second.subscribe(() => {});
		try {
			finish({ data: catalog });
			await vi.waitFor(() => expect(second.getCurrentResult().data).toEqual(catalog));
			expect(pickerGET).toHaveBeenCalledTimes(1);
		} finally { finish({ data: catalog }); unsubscribeSecond(); client.clear(); }
	});

	it.each(["opencode", "opencode-v2"])("discards a detached %s read on CDC invalidation before remount", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions(agentId, "");
		const old: AgentModelCatalog = { agentId, models: [{ id: "provider/old", label: "Old" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		const fresh = { ...old, models: [{ id: "provider/new", label: "New", efforts: ["low", "high"] }] };
		let finishOld!: (value: { data: AgentModelCatalog }) => void;
		let finishNew!: (value: { data: AgentModelCatalog }) => void;
		pickerGET
			.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }) as never)
			.mockReturnValueOnce(new Promise((resolve) => { finishNew = resolve; }) as never);
		const first = new QueryObserver(client, options);
		const unsubscribeFirst = first.subscribe(() => {});
		let unsubscribeSecond = () => {};
		let unsubscribeThird = () => {};
		try {
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
			unsubscribeFirst();
			expect(client.getQueryState(options.queryKey)?.fetchStatus).toBe("idle");
			// Match CDC's ordinary query invalidation, without the login helper
			// or any explicit pending-map clearing.
			await client.invalidateQueries({ queryKey: ["agent-models", agentId] }, { cancelRefetch: false });
			const second = new QueryObserver(client, options);
			unsubscribeSecond = second.subscribe(() => {});
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(2));
			finishOld({ data: old });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(client.getQueryData(options.queryKey)).toBeUndefined();
			expect(readCachedAgentModels(agentId, "", undefined, "picker")).toBeUndefined();
			// Settling the old GET must not remove the new pending entry.
			unsubscribeSecond();
			const third = new QueryObserver(client, options);
			unsubscribeThird = third.subscribe(() => {});
			finishNew({ data: fresh });
			await vi.waitFor(() => expect(third.getCurrentResult().data).toEqual(fresh));
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(fresh.models);
			expect(pickerGET).toHaveBeenCalledTimes(2);
			expect(third.getCurrentResult().isStale).toBe(false);
		} finally {
			finishOld({ data: old });
			finishNew?.({ data: fresh });
			unsubscribeFirst(); unsubscribeSecond(); unsubscribeThird(); client.clear();
		}
	});

	// What event-transport does for a catalog change event.
	const catalogEvent = (client: QueryClient, agentId: string) => {
		discardPendingAgentModelReads(["agent-models", agentId], { reread: true });
		return client.invalidateQueries({ queryKey: ["agent-models", agentId] }, { cancelRefetch: false });
	};

	it.each(["opencode", "opencode-v2"])("discards detached %s reads across two inactive catalog event cycles", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions(agentId, "");
		const first: AgentModelCatalog = { agentId, models: [{ id: "provider/first", label: "First" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		const second = { ...first, models: [{ id: "provider/second", label: "Second" }] };
		const fresh = { ...first, models: [{ id: "provider/new", label: "New", efforts: ["low", "high"] }] };
		const finish: Array<(value: { data: AgentModelCatalog }) => void> = [];
		pickerGET.mockImplementation((() => new Promise((resolve) => { finish.push(resolve); })) as never);
		const unsubscribes: Array<() => void> = [];
		const mount = () => {
			const observer = new QueryObserver(client, options);
			unsubscribes.push(observer.subscribe(() => {}));
			return observer;
		};
		try {
			mount();
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
			unsubscribes.pop()?.();
			await catalogEvent(client, agentId);
			mount();
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(2));
			unsubscribes.pop()?.();
			// TanStack now skips the next invalidate event for this query.
			expect(client.getQueryState(options.queryKey)?.isInvalidated).toBe(true);
			await catalogEvent(client, agentId);
			mount();
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(3));
			finish[0]({ data: first });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(client.getQueryData(options.queryKey)).toBeUndefined();
			expect(readCachedAgentModels(agentId, "", undefined, "picker")).toBeUndefined();
			// An older read's cleanup must keep the replacement shared.
			unsubscribes.pop()?.();
			const last = mount();
			finish[2]({ data: fresh });
			await vi.waitFor(() => expect(last.getCurrentResult().data).toEqual(fresh));
			// Nor may the read from between the events overwrite it later.
			finish[1]({ data: second });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(last.getCurrentResult().data).toEqual(fresh);
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(fresh.models);
			expect(pickerGET).toHaveBeenCalledTimes(3);
			expect(last.getCurrentResult().isStale).toBe(false);
		} finally {
			for (const resolve of finish) resolve({ data: first });
			for (const unsubscribe of unsubscribes) unsubscribe();
			client.clear();
		}
	});

	it.each(["opencode", "opencode-v2"])("discards a detached %s read on one catalog event after a failed read", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions(agentId, "");
		const old: AgentModelCatalog = { agentId, models: [{ id: "provider/old", label: "Old" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		const fresh = { ...old, models: [{ id: "provider/new", label: "New" }] };
		let finishOld!: (value: { data: AgentModelCatalog }) => void;
		let finishNew!: (value: { data: AgentModelCatalog }) => void;
		pickerGET
			.mockRejectedValueOnce(new Error("daemon unavailable"))
			.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }) as never)
			.mockReturnValueOnce(new Promise((resolve) => { finishNew = resolve; }) as never);
		const failed = new QueryObserver(client, options);
		let unsubscribe = failed.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(failed.getCurrentResult().status).toBe("error"));
			unsubscribe();
			// A failed read marks the query invalidated without an invalidate event.
			expect(client.getQueryState(options.queryKey)?.isInvalidated).toBe(true);
			unsubscribe = new QueryObserver(client, options).subscribe(() => {});
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(2));
			unsubscribe();
			await catalogEvent(client, agentId);
			const remounted = new QueryObserver(client, options);
			unsubscribe = remounted.subscribe(() => {});
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(3));
			finishOld({ data: old });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(remounted.getCurrentResult().data).toBeUndefined();
			expect(readCachedAgentModels(agentId, "", undefined, "picker")).toBeUndefined();
			finishNew({ data: fresh });
			await vi.waitFor(() => expect(remounted.getCurrentResult().data).toEqual(fresh));
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(fresh.models);
		} finally {
			finishOld?.({ data: old });
			finishNew?.({ data: fresh });
			unsubscribe();
			client.clear();
		}
	});

	it.each(["opencode", "opencode-v2"])("re-reads a running %s prefetch overtaken by a catalog change after a generic resync", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions(agentId, "");
		const seed: AgentModelCatalog = { agentId, models: [{ id: "provider/seed", label: "Seed" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		const old = { ...seed, models: [{ id: "provider/old", label: "Old" }] };
		const fresh = { ...seed, models: [{ id: "provider/new", label: "New" }] };
		let finishOld!: (value: { data: AgentModelCatalog }) => void;
		let finishNew!: (value: { data: AgentModelCatalog }) => void;
		pickerGET
			.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }) as never)
			.mockReturnValueOnce(new Promise((resolve) => { finishNew = resolve; }) as never);
		client.setQueryData(options.queryKey, seed);
		// An earlier event leaves the query invalidated, so TanStack emits no
		// invalidate event for the next one.
		await client.invalidateQueries({ queryKey: ["agent-models", agentId] }, { cancelRefetch: false });
		const prefetch = client.prefetchQuery(options);
		try {
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
			// Without an observer nothing cancels this read, and the transport
			// schedules no catch-up for it.
			expect(client.isFetching({ queryKey: ["agent-models", agentId], type: "active" })).toBe(0);
			// A lifecycle resync only stops sharing the read. The later catalog
			// change must still reach it.
			discardPendingAgentModelReads(["agent-models"]);
			await client.invalidateQueries({ queryKey: ["agent-models"] }, { cancelRefetch: false });
			await catalogEvent(client, agentId);
			finishOld({ data: old });
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(2));
			expect(client.getQueryData(options.queryKey)).toEqual(seed);
			finishNew({ data: fresh });
			await prefetch;
			expect(client.getQueryData(options.queryKey)).toEqual(fresh);
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(fresh.models);
		} finally {
			finishOld({ data: old });
			finishNew({ data: fresh });
			await prefetch;
			client.clear();
		}
	});

	it("restarts only the changed agent's evicted prefetch", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const entry = (agentId: string, id: string): AgentModelCatalog => ({ agentId, models: [{ id, label: id }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" });
		const changed = agentModelsQueryOptions("opencode", "");
		const other = agentModelsQueryOptions("opencode-v2", "");
		const finish: Record<string, Array<(value: { data: AgentModelCatalog }) => void>> = { "opencode": [], "opencode-v2": [] };
		pickerGET.mockImplementation(((_path: string, init: { params: { path: { agent: string } } }) =>
			new Promise((resolve) => { finish[init.params.path.agent].push(resolve); })) as never);
		client.setQueryData(changed.queryKey, entry("opencode", "seed"));
		client.setQueryData(other.queryKey, entry("opencode-v2", "seed"));
		// Both queries are already invalidated, so TanStack emits no further
		// invalidate events for them.
		await client.invalidateQueries({ queryKey: ["agent-models"] }, { cancelRefetch: false });
		const prefetches = Promise.all([client.prefetchQuery(changed), client.prefetchQuery(other)]);
		try {
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(2));
			discardPendingAgentModelReads(["agent-models"]);
			await catalogEvent(client, "opencode");
			finish["opencode"][0]({ data: entry("opencode", "old") });
			finish["opencode-v2"][0]({ data: entry("opencode-v2", "current") });
			await vi.waitFor(() => expect(finish["opencode"]).toHaveLength(2));
			finish["opencode"][1]({ data: entry("opencode", "new") });
			await prefetches;
			expect(client.getQueryData(changed.queryKey)?.models).toEqual(entry("opencode", "new").models);
			expect(readCachedAgentModels("opencode", "", undefined, "picker")?.models).toEqual(entry("opencode", "new").models);
			expect(client.getQueryData(other.queryKey)?.models).toEqual(entry("opencode-v2", "current").models);
			expect(pickerGET).toHaveBeenCalledTimes(3);
		} finally {
			for (const resolve of [...finish["opencode"], ...finish["opencode-v2"]]) resolve({ data: entry("opencode", "old") });
			await prefetches;
			client.clear();
		}
	});

	it.each(["opencode", "opencode-v2"])("publishes a slow %s read that outlasts several fallback polls", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions(agentId, "");
		const catalog: AgentModelCatalog = { agentId, models: [{ id: "provider/model", label: "Model" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		const finish: Array<(value: { data: AgentModelCatalog }) => void> = [];
		pickerGET.mockImplementation((() => new Promise((resolve) => { finish.push(resolve); })) as never);
		// What event-transport does on each 2 s fallback poll: no catalog change.
		const poll = () => {
			discardPendingAgentModelReads(["agent-models", agentId]);
			void client.invalidateQueries({ queryKey: ["agent-models", agentId] }, { cancelRefetch: false });
		};
		const observer = new QueryObserver(client, options);
		const unsubscribe = observer.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
			poll(); poll(); poll();
			finish[0]({ data: catalog });
			// The first poll's invalidate event restarts the read once.
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(2));
			// Later polls during the retry must let it finish.
			poll(); poll(); poll();
			finish[1]({ data: catalog });
			await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(catalog));
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(catalog.models);
			expect(pickerGET).toHaveBeenCalledTimes(2);
		} finally {
			for (const resolve of finish) resolve({ data: catalog });
			unsubscribe();
			client.clear();
		}
	});

	it("does not reuse a pending OpenCode read after login invalidation", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions("opencode", "");
		const before: AgentModelCatalog = { agentId: "opencode", models: [], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, warning: "Not signed in", fetchedAt: "2026-10-18T00:00:00Z" };
		const after = { ...before, warning: undefined, models: [{ id: "provider/new", label: "New" }] };
		let finish!: (value: { data: AgentModelCatalog }) => void;
		pickerGET.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as never).mockResolvedValue({ data: after } as never);
		const observer = new QueryObserver(client, options);
		const unsubscribe = observer.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
			await invalidateAgentModelCatalogs(client, "opencode");
			expect(observer.getCurrentResult().data).toEqual(after);
			finish({ data: before });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(observer.getCurrentResult().data).toEqual(after);
			expect(readCachedAgentModels("opencode", "", undefined, "picker")?.models).toEqual(after.models);
			expect(readCachedAgentModels("opencode", "", undefined, "picker")?.warning).toBeUndefined();
			expect(pickerGET).toHaveBeenCalledTimes(2);
		} finally { finish({ data: before }); unsubscribe(); client.clear(); }
	});

	it("keeps a manual refresh that arrives during an OpenCode read", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = agentModelsQueryOptions("opencode", "");
		const old: AgentModelCatalog = { agentId: "opencode", models: [{ id: "provider/old", label: "Old" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		const fresh = { ...old, models: [{ id: "provider/new", label: "New" }] };
		let finish!: (value: { data: AgentModelCatalog }) => void;
		pickerGET.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as never);
		const pending = client.fetchQuery(options);
		try {
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
			client.setQueryData(options.queryKey, fresh);
			finish({ data: old });
			expect(await pending).toEqual(fresh);
			expect(readCachedAgentModels("opencode", "", undefined, "picker")?.models).toEqual(fresh.models);
		} finally { finish({ data: old }); client.clear(); }
	});

	it.each(["opencode", "opencode-v2"])("deduplicates concurrent %s opens across projects and caches remounts", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const catalog: AgentModelCatalog = { agentId, models: [{ id: "provider/model", label: "Model", efforts: ["low", "high"], lastUsedAt: "2026-10-18T01:00:00Z" }], selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z" };
		pickerGET.mockResolvedValue({ data: catalog } as never);
		try {
			const [first, second] = await Promise.all([
				client.fetchQuery(agentModelsQueryOptions(agentId, "project-a")),
				client.fetchQuery(agentModelsQueryOptions(agentId, "project-b")),
			]);
			expect(first).toEqual(catalog);
			expect(second).toEqual(catalog);
			await client.fetchQuery(agentModelsQueryOptions(agentId, "project-c"));
			expect(pickerGET).toHaveBeenCalledTimes(1);
			expect(pickerGET).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", { params: { path: { agent: agentId }, query: { projectId: undefined } } });
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(catalog.models);
			// Settings still explicitly requests every provider's browsing metadata.
			await client.fetchQuery(agentModelsQueryOptions(agentId, "", undefined, true));
			expect(pickerGET).toHaveBeenCalledTimes(2);
			expect(pickerGET).toHaveBeenLastCalledWith("/api/v1/agents/{agent}/models", { params: { path: { agent: agentId }, query: { projectId: undefined, catalogOnly: true } } });
		} finally { client.clear(); }
	});

	// A full catalog as Settings receives it: ACP choices plus the native
	// provider cache, with the metadata only Settings shows.
	const fullCatalog = (agentId: string): AgentModelCatalog => ({
		agentId,
		models: [
			{ id: "acp/default", label: "Default", isDefault: true, contextWindow: 200_000, inputs: ["text", "image"] },
			{ id: "acp/other", label: "Other", contextWindow: 128_000 },
			{ id: "cache/unrunnable", label: "Unrunnable", contextWindow: 64_000 },
		],
		runnableModels: ["acp/default", "acp/other"],
		selectionMode: "catalog", customModelEntry: "direct", allowCustom: true, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z",
	});
	// What the daemon sends a picker for the same catalog.
	const pickerCatalog = (agentId: string): AgentModelCatalog => ({
		...fullCatalog(agentId),
		models: [{ id: "acp/default", label: "Default", isDefault: true }, { id: "acp/other", label: "Other" }],
	});

	it.each(["opencode", "opencode-v2"])("keeps Settings' full %s snapshot when a picker saves its reduced catalog", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		cacheAgentModels(fullCatalog(agentId), agentId, "");
		pickerGET.mockResolvedValueOnce({ data: pickerCatalog(agentId) } as never).mockRejectedValueOnce(new Error("daemon unavailable"));
		try {
			expect(await client.fetchQuery(agentModelsQueryOptions(agentId, ""))).toEqual(pickerCatalog(agentId));
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(pickerCatalog(agentId).models);
			expect(readCachedAgentModels(agentId, "")?.models).toEqual(fullCatalog(agentId).models);
			// Settings opens on its own snapshot, context windows included, even
			// when its read fails.
			const settings = new QueryObserver(client, agentModelsQueryOptions(agentId, "", undefined, true));
			const unsubscribe = settings.subscribe(() => {});
			try {
				await vi.waitFor(() => expect(settings.getCurrentResult().status).toBe("error"));
				expect(settings.getCurrentResult().data?.models.map((model) => model.contextWindow)).toEqual([200_000, 128_000, 64_000]);
			} finally { unsubscribe(); }
		} finally { client.clear(); }
	});

	it("saves a picker refresh to the picker snapshot only", async () => {
		vi.mocked(apiClient.POST).mockResolvedValueOnce({ data: fullCatalog("opencode") } as never);
		cacheAgentModels(fullCatalog("opencode"), "opencode", "");
		// An older daemon may still send every model; the picker keeps its choices.
		expect((await refreshAgentModels("opencode", "")).models.map((model) => model.id)).toEqual(["acp/default", "acp/other"]);
		expect(readCachedAgentModels("opencode", "", undefined, "picker")?.models.map((model) => model.id)).toEqual(["acp/default", "acp/other"]);
		expect(readCachedAgentModels("opencode", "")?.models).toEqual(fullCatalog("opencode").models);
	});

	it.each(["opencode", "opencode-v2"])("narrows a full %s response to the runnable choices and default", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const full = { ...fullCatalog(agentId), runnableModels: ["acp/other"] };
		pickerGET.mockResolvedValueOnce({ data: full } as never);
		try {
			const catalog = await client.fetchQuery(agentModelsQueryOptions(agentId, ""));
			expect(catalog.models.map((model) => model.id)).toEqual(["acp/default", "acp/other"]);
		} finally { client.clear(); }
	});

	it("offers every model of a catalog that names no runnable models", () => {
		const scoped = { ...fullCatalog("opencode"), runnableModels: undefined };
		expect(openCodePickerCatalog(scoped)).toBe(scoped);
	});

	it.each(["opencode", "opencode-v2"])("paints %s picker choices from Settings' snapshot before the picker read returns", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		cacheAgentModels(fullCatalog(agentId), agentId, "");
		let finish!: (value: { data: AgentModelCatalog }) => void;
		pickerGET.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as never);
		const observer = new QueryObserver(client, agentModelsQueryOptions(agentId, ""));
		const unsubscribe = observer.subscribe(() => {});
		try {
			// No picker snapshot exists yet, and the read (with session-history
			// recency) is still pending.
			expect(observer.getCurrentResult().data?.models.map((model) => model.id)).toEqual(["acp/default", "acp/other"]);
			expect(observer.getCurrentResult().isPending).toBe(false);
			await vi.waitFor(() => expect(pickerGET).toHaveBeenCalledTimes(1));
			const used = pickerCatalog(agentId);
			used.models[1] = { ...used.models[1], lastUsedAt: "2026-10-18T01:00:00Z" };
			finish({ data: used });
			await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(used));
		} finally { finish?.({ data: pickerCatalog(agentId) }); unsubscribe(); client.clear(); }
	});

	it("prefers the saved picker snapshot over Settings' catalog", () => {
		cacheAgentModels(fullCatalog("opencode"), "opencode", "");
		const saved = { ...pickerCatalog("opencode"), models: [{ id: "acp/saved", label: "Saved" }] };
		cacheAgentModels(saved, "opencode", "", undefined, "picker");
		const initial = agentModelsQueryOptions("opencode", "").initialData;
		expect(typeof initial === "function" ? initial() : initial).toMatchObject({ models: saved.models });
	});

	it("narrows Settings' loaded catalog used as the picker's first paint", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(agentModelsQueryOptions("opencode", "", undefined, true).queryKey, fullCatalog("opencode"));
		let finish!: (value: { data: AgentModelCatalog }) => void;
		pickerGET.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as never);
		const observer = new QueryObserver(client, agentModelsQueryOptions("opencode", ""));
		const unsubscribe = observer.subscribe(() => {});
		try {
			await vi.waitFor(() => expect(observer.getCurrentResult().data?.models.map((model) => model.id)).toEqual(["acp/default", "acp/other"]));
			expect(pickerGET).toHaveBeenCalledTimes(1);
		} finally { finish({ data: pickerCatalog("opencode") }); unsubscribe(); client.clear(); }
	});

	it.each(["opencode", "opencode-v2"])("paints an empty-cache %s picker from a read without recency", async (agentId) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let finish!: (value: { data: AgentModelCatalog }) => void;
		pickerGET.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }) as never);
		// An older daemon ignores runnableOnly and sends every model.
		firstPaintGET.mockResolvedValueOnce({ data: fullCatalog(agentId) } as never);
		const observer = new QueryObserver(client, agentModelsQueryOptions(agentId, ""));
		const unsubscribe = observer.subscribe(() => {});
		try {
			// Nothing is saved or loaded, and the picker read is still pending.
			await vi.waitFor(() => expect(observer.getCurrentResult().data?.models.map((model) => model.id)).toEqual(["acp/default", "acp/other"]));
			expect(observer.getCurrentResult().isFetching).toBe(true);
			expect(pickerGET).toHaveBeenCalledTimes(1);
			expect(pickerGET).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", { params: { path: { agent: agentId }, query: { projectId: undefined } } });
			expect(firstPaintGET).toHaveBeenCalledTimes(1);
			expect(firstPaintGET).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", { params: { path: { agent: agentId }, query: { projectId: undefined, catalogOnly: true, runnableOnly: true } } });
			// The first paint is not saved over either snapshot.
			expect(readCachedAgentModels(agentId, "")).toBeUndefined();
			expect(readCachedAgentModels(agentId, "", undefined, "picker")).toBeUndefined();
			const used = pickerCatalog(agentId);
			used.models[1] = { ...used.models[1], lastUsedAt: "2026-10-18T01:00:00Z" };
			finish({ data: used });
			// The picker read replaces the first paint; it is not a newer catalog.
			await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(used));
			expect(readCachedAgentModels(agentId, "", undefined, "picker")?.models).toEqual(used.models);
			expect(readCachedAgentModels(agentId, "")).toBeUndefined();
		} finally { finish?.({ data: pickerCatalog(agentId) }); unsubscribe(); client.clear(); }
	});

	it("does not let a late first paint replace the picker read", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let finishFirstPaint!: (value: { data: AgentModelCatalog }) => void;
		firstPaintGET.mockReturnValueOnce(new Promise((resolve) => { finishFirstPaint = resolve; }) as never);
		pickerGET.mockResolvedValueOnce({ data: pickerCatalog("opencode") } as never);
		try {
			expect(await client.fetchQuery(agentModelsQueryOptions("opencode", ""))).toEqual(pickerCatalog("opencode"));
			finishFirstPaint({ data: { ...pickerCatalog("opencode"), models: [{ id: "acp/stale", label: "Stale" }] } });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(client.getQueryData(agentModelsQueryOptions("opencode", "").queryKey)).toEqual(pickerCatalog("opencode"));
		} finally { client.clear(); }
	});

	it("makes no first-paint read when the picker has something to show", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		cacheAgentModels(pickerCatalog("opencode"), "opencode", "", undefined, "picker");
		pickerGET.mockResolvedValueOnce({ data: pickerCatalog("opencode") } as never);
		try {
			await client.fetchQuery(agentModelsQueryOptions("opencode", ""));
			expect(pickerGET).toHaveBeenCalledTimes(1);
			expect(firstPaintGET).not.toHaveBeenCalled();
		} finally { client.clear(); }
	});
});
