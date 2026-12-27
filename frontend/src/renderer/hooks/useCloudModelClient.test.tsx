import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCloudAgentCatalogOptions, useCloudModelCatalog, useWarmCloudModelCatalogs } from "./useCloudModelCatalog";
import { useCloudCustomModels } from "./useCloudCustomModels";
import { providerConnectionsKey } from "./useProviderConnections";

const renderer = vi.hoisted(() => ({ userId: "A", baseUrl: "https://one.test" }));
vi.mock("../lib/cloud-session", () => ({
	useCloudSession: () => ({ status: "authenticated", session: { user: { id: renderer.userId } } }),
}));
vi.mock("./useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: renderer.baseUrl } }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org" } }) }));

afterEach(() => {
	vi.unstubAllGlobals();
	renderer.userId = "A";
});

const providers = [{ id: "shared", provider: "codex", label: "default", validationState: "valid", updatedAt: "t" }];
const catalog = (id: string) => ({ source: "worker", models: [{ id, displayName: id }] });
const custom = (id: string) => ({ connections: [{ id }] });
const reply = (data: unknown, status = 200) => ({ status, headers: {}, body: JSON.stringify(data) });

it("binds catalog, picker, warm and custom reads to one desktop user through a same-plane A-B-A switch", async () => {
	const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const old = Promise.withResolvers<ReturnType<typeof catalog>>();
	const oldCustom = Promise.withResolvers<ReturnType<typeof custom>>();
	const list = vi.fn(async (id: string) => catalog(id)).mockReturnValueOnce(old.promise);
	const connections = vi.fn(async (id: string) => custom(id)).mockReturnValueOnce(oldCustom.promise);
	const request = vi.fn(async ({ path, account }: { path: string; account: string }) => {
		if (path.endsWith("/me/providers")) return reply({ providerConnections: providers });
		if (path.endsWith("/custom-model-connections")) return reply(await connections(account));
		return reply(await list(account));
	});
	vi.stubGlobal("aoBridge", { cloudCp: { request } });
	const page = renderHook(() => {
		useWarmCloudModelCatalogs();
		const single = useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true });
		const picker = useQuery(useCloudAgentCatalogOptions("org")("codex")!);
		const endpoints = useCloudCustomModels("org");
		return [single.catalog?.models[0]?.id, picker.data?.models[0]?.id, endpoints.data?.connections[0]?.id];
	}, { wrapper: ({ children }) => <QueryClientProvider client={cache}>{children}</QueryClientProvider> });
	await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
	renderer.userId = "B";
	page.rerender();
	await waitFor(() => expect(page.result.current).toEqual(["B", "B", "B"]));
	renderer.userId = "A";
	page.rerender();
	await waitFor(() => expect(page.result.current).toEqual(["A", "A", "A"]));
	await act(async () => {
		old.resolve(catalog("obsolete"));
		oldCustom.resolve(custom("obsolete"));
		await Promise.all([old.promise, oldCustom.promise]);
	});
	expect(page.result.current).toEqual(["A", "A", "A"]);
	expect(list.mock.calls).toEqual([["A"], ["B"], ["A"]]);
	expect(connections.mock.calls).toEqual([["A"], ["B"], ["A"]]);
	expect(request.mock.calls.filter(([input]) => input.path.endsWith("/me/providers")).map(([input]) => input.account)).toEqual(["A", "B"]);
	page.unmount();
	cache.clear();
});

it.each([
	{ surface: "catalog", useList: () => useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true }).catalog },
	{ surface: "picker", useList: () => useQuery(useCloudAgentCatalogOptions("org")("codex")!).data },
])("rejects a $surface read for A after main switches to B ahead of the renderer", async ({ useList }) => {
	const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	cache.setQueryData(providerConnectionsKey(renderer.baseUrl, "A"), providers, { updatedAt: 1 });
	const request = vi.fn(async ({ path, account }: { path: string; account?: string }) => {
		if (account === "A") return reply({ code: "account_changed" }, 409);
		return reply(path.endsWith("/me/providers") ? { providerConnections: providers } : catalog("B"));
	});
	vi.stubGlobal("aoBridge", { cloudCp: { request } });
	const page = renderHook(() => useList()?.models[0]?.id, {
		wrapper: ({ children }) => <QueryClientProvider client={cache}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(cache.isFetching()).toBe(0));
	expect(request.mock.calls.map(([input]) => input.account)).toEqual(["A", "A"]);
	expect(page.result.current).toBeUndefined();
	renderer.userId = "B";
	page.rerender();
	await waitFor(() => expect(page.result.current).toBe("B"));
	expect(request.mock.calls.map(([input]) => input.account)).toEqual(["A", "A", "B", "B"]);
	page.unmount();
	cache.clear();
});

it("isolates a first provider outage from confirmed catalogs and late replies across A-B-A", async () => {
	const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const knownEmpty = ["cloud-agent-models", renderer.baseUrl, "A", "org", "codex", "", ""];
	cache.setQueryData(knownEmpty, catalog("previous"));
	const old = Promise.withResolvers<ReturnType<typeof catalog>>();
	const models = vi.fn(async (id: string) => catalog(id)).mockReturnValueOnce(old.promise);
	const request = vi.fn(async ({ path, account }: { path: string; account: string }) =>
		path.endsWith("/me/providers") ? reply({}, 503) : reply(await models(account)));
	vi.stubGlobal("aoBridge", { cloudCp: { request } });
	const page = renderHook(() => useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true }), {
		wrapper: ({ children }) => <QueryClientProvider client={cache}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(models).toHaveBeenCalledOnce());
	expect(page.result.current.catalog).toBeUndefined();
	renderer.userId = "B";
	page.rerender();
	await waitFor(() => expect(page.result.current.catalog?.models[0]?.id).toBe("B"));
	models.mockResolvedValueOnce(catalog("refreshed"));
	await act(async () => { await page.result.current.query.refetch(); });
	await waitFor(() => expect(page.result.current.catalog?.models[0]?.id).toBe("refreshed"));
	renderer.userId = "A";
	page.rerender();
	await waitFor(() => expect(page.result.current.catalog?.models[0]?.id).toBe("A"));
	await act(async () => {
		old.resolve(catalog("obsolete"));
		await old.promise;
	});
	expect(page.result.current.catalog?.models[0]?.id).toBe("A");
	expect(cache.getQueryData(knownEmpty)).toEqual(catalog("previous"));
	expect(models.mock.calls).toEqual([["A"], ["B"], ["B"], ["A"]]);
	page.unmount();
	cache.clear();
});
