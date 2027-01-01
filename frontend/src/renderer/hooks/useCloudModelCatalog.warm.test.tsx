import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudModelCatalogWarmer } from "../components/CloudModelCatalogWarmer";
import { apiClient } from "../lib/api-client";
import { agentModelsQueryOptions } from "./useAgentModelsQuery";
import { invalidateCloudModelCatalogs, useCloudModelCatalog } from "./useCloudModelCatalog";

const listUserAgentModels = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
	ready: true,
	orgId: "org-1" as string | undefined,
	connections: [] as Array<{ id: string; provider: string; label: string; validationState: string; updatedAt: string }>,
}));
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ ready: state.ready, baseUrl: "https://cp.test", userId: "user-1", client: { listUserAgentModels } }),
}));
vi.mock("./useCloudOrg", () => ({
	useCloudOrg: () => ({ org: state.orgId ? { id: state.orgId } : undefined }),
}));
vi.mock("./useProviderConnections", () => ({
	useProviderConnections: () => ({ data: state.connections, isError: false }),
}));

const connection = (provider: string, updatedAt = "t1") => ({ id: `c-${provider}`, provider, label: "default", validationState: "valid", updatedAt });
const catalog = (id: string) => ({ source: "worker", models: [{ id, displayName: id, default: true }] });

function Probe({ agent, onModels }: { agent: string; onModels: (ids: string[] | undefined) => void }) {
	const { catalog: list } = useCloudModelCatalog({ orgId: "org-1", agent, enabled: true });
	onModels(list?.models.map((model) => model.id));
	return null;
}

describe("useWarmCloudModelCatalogs", () => {
	beforeEach(() => {
		listUserAgentModels.mockReset();
		listUserAgentModels.mockImplementation(async (_org: string, agent: string) => catalog(`${agent}-model`));
		state.ready = true;
		state.orgId = "org-1";
		state.connections = [];
	});

	it("loads the models of every logged-in Cloud harness, and only those", async () => {
		state.connections = [connection("codex"), { ...connection("cursor"), validationState: "invalid" }];
		render(<QueryClientProvider client={new QueryClient()}><CloudModelCatalogWarmer /></QueryClientProvider>);
		await waitFor(() => expect(listUserAgentModels).toHaveBeenCalledTimes(1));
		expect(listUserAgentModels).toHaveBeenCalledWith("org-1", "codex", expect.anything());
	});

	it("never asks for OpenCode's models, which Cloud keeps no list for", async () => {
		state.connections = [connection("opencode"), connection("cursor")];
		render(<QueryClientProvider client={new QueryClient()}><CloudModelCatalogWarmer /></QueryClientProvider>);
		await waitFor(() => expect(listUserAgentModels).toHaveBeenCalledWith("org-1", "cursor", expect.anything()));
		expect(listUserAgentModels).toHaveBeenCalledTimes(1);
	});

	it("loads a harness's models as soon as it is logged in", async () => {
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><CloudModelCatalogWarmer /></QueryClientProvider>);
		expect(listUserAgentModels).not.toHaveBeenCalled();

		// A login refreshes the connections, which now hold the harness.
		state.connections = [connection("claude-code")];
		view.rerender(<QueryClientProvider client={client}><CloudModelCatalogWarmer /></QueryClientProvider>);
		await waitFor(() => expect(listUserAgentModels).toHaveBeenCalledWith("org-1", "claude-code", expect.anything()));

		// Logging in again (a new credential) loads the list again.
		state.connections = [connection("claude-code", "t2")];
		view.rerender(<QueryClientProvider client={client}><CloudModelCatalogWarmer /></QueryClientProvider>);
		await waitFor(() => expect(listUserAgentModels).toHaveBeenCalledTimes(2));
	});

	it("hands the loaded list to a picker at once, without asking Cloud again", async () => {
		state.connections = [connection("codex")];
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><CloudModelCatalogWarmer /></QueryClientProvider>);
		await waitFor(() => expect(listUserAgentModels).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(client.isFetching()).toBe(0));

		const seen: Array<string[] | undefined> = [];
		view.rerender(<QueryClientProvider client={client}><CloudModelCatalogWarmer /><Probe agent="codex" onModels={(ids) => seen.push(ids)} /></QueryClientProvider>);
		expect(seen[0]).toEqual(["codex-model"]);
		expect(listUserAgentModels).toHaveBeenCalledTimes(1);
	});

	it("isolates local and Cloud lists through A-B-A, late replies and a failed Cloud read", async () => {
		const client = new QueryClient();
		const a = Promise.withResolvers<ReturnType<typeof catalog>>();
		const b = Promise.withResolvers<ReturnType<typeof catalog>>();
		listUserAgentModels.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
			.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(catalog("new-a"));
		const local = vi.spyOn(apiClient, "GET").mockResolvedValue({ data: {
			agentId: "codex", models: [{ id: "local", label: "Local" }], selectionMode: "catalog",
			allowCustom: false, customModelEntry: "none", source: "cli", stale: false, fetchedAt: "",
		} } as never);
		function Lists({ cloud }: { cloud: boolean }) {
			const remote = useCloudModelCatalog({ orgId: "org-1", agent: "codex", enabled: cloud });
			const device = useQuery({ ...agentModelsQueryOptions("codex", "", undefined, true), enabled: !cloud });
			return <>{cloud ? remote.catalog?.models[0]?.id ?? remote.gap : device.data?.models[0]?.id}</>;
		}
		const page = (cloud: boolean) => <QueryClientProvider client={client}><Lists cloud={cloud} /></QueryClientProvider>;
		const view = render(page(false));
		try {
			await waitFor(() => expect(view.container.textContent).toBe("local"));
			state.connections = [connection("codex")];
			view.rerender(page(true));
			expect(view.container.textContent).toBe("");
			state.connections = [{ ...connection("codex"), id: "b" }];
			view.rerender(page(true));
			state.connections = [connection("codex")];
			view.rerender(page(true));
			await waitFor(() => expect(view.container.textContent).toBe("failed"));
			await act(() => invalidateCloudModelCatalogs(client, {
				baseUrl: "https://cp.test", userId: "user-1", orgId: "org-1", agent: "codex",
			}));
			await waitFor(() => expect(view.container.textContent).toBe("new-a"));
			await act(async () => {
				b.resolve(catalog("old-b"));
				a.resolve(catalog("old-a"));
				await Promise.all([a.promise, b.promise]);
			});
			expect(view.container.textContent).toBe("new-a");
			view.rerender(page(false));
			expect(view.container.textContent).toBe("local");
			expect(local).toHaveBeenCalledTimes(1);
			expect(listUserAgentModels).toHaveBeenCalledTimes(4);
		} finally {
			local.mockRestore();
			view.unmount();
			client.clear();
			window.localStorage.clear();
		}
	});

	it("asks nothing while signed out of Cloud or without an organization", async () => {
		state.connections = [connection("codex")];
		state.ready = false;
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><CloudModelCatalogWarmer /></QueryClientProvider>);
		state.ready = true;
		state.orgId = undefined;
		view.rerender(<QueryClientProvider client={client}><CloudModelCatalogWarmer /></QueryClientProvider>);
		await new Promise((done) => setTimeout(done, 10));
		expect(listUserAgentModels).not.toHaveBeenCalled();
	});
});
