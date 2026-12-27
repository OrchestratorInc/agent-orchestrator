import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useCloudAgentCatalogOptions, useCloudModelCatalog, useWarmCloudModelCatalogs } from "./useCloudModelCatalog";
import { useCloudCustomModels } from "./useCloudCustomModels";

const plane = vi.hoisted(() => ({ userId: "A", clients: new Map<string, unknown>() }));
vi.mock("./useCloudCp", () => ({
	useCloudCp: (_enabled: boolean, options?: { bindAccount?: boolean }) => {
		const userId = plane.userId;
		if (!options?.bindAccount) throw new Error("Unbound catalog request");
		return { baseUrl: "https://one.test", userId, ready: true, client: plane.clients.get(userId) };
	},
}));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org" } }) }));

it("binds catalog, picker, warm and custom reads to one desktop user through a same-plane A-B-A switch", async () => {
	const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const catalog = (id: string) => ({ source: "worker", models: [{ id, displayName: id }] });
	const custom = (id: string) => ({ connections: [{ id }] });
	const old = Promise.withResolvers<ReturnType<typeof catalog>>();
	const oldCustom = Promise.withResolvers<ReturnType<typeof custom>>();
	function client(id: string) {
		const api = {
			listUserProviderConnections: vi.fn().mockResolvedValue({
				providerConnections: [{ id: "shared", provider: "codex", label: "default", validationState: "valid", updatedAt: "t" }],
			}),
			listUserAgentModels: vi.fn().mockResolvedValue(catalog(id)),
			listCustomModelConnections: vi.fn().mockResolvedValue(custom(id)),
		};
		plane.clients.set(id, api);
		return api;
	}
	const a = client("A");
	const b = client("B");
	a.listUserAgentModels.mockReturnValueOnce(old.promise);
	a.listCustomModelConnections.mockReturnValueOnce(oldCustom.promise);
	const page = renderHook(() => {
		useWarmCloudModelCatalogs();
		const single = useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true });
		const picker = useQuery(useCloudAgentCatalogOptions("org")("codex")!);
		const endpoints = useCloudCustomModels("org");
		return [single.catalog?.models[0]?.id, picker.data?.models[0]?.id, endpoints.data?.connections[0]?.id];
	}, { wrapper: ({ children }) => <QueryClientProvider client={cache}>{children}</QueryClientProvider> });
	await waitFor(() => expect(a.listUserAgentModels).toHaveBeenCalledTimes(1));
	plane.userId = "B";
	page.rerender();
	await waitFor(() => expect(page.result.current).toEqual(["B", "B", "B"]));
	plane.userId = "A";
	page.rerender();
	await waitFor(() => expect(page.result.current).toEqual(["A", "A", "A"]));
	await act(async () => {
		old.resolve(catalog("obsolete"));
		oldCustom.resolve(custom("obsolete"));
		await Promise.all([old.promise, oldCustom.promise]);
	});
	expect(page.result.current).toEqual(["A", "A", "A"]);
	expect(a.listUserAgentModels).toHaveBeenCalledTimes(2);
	expect(b.listUserAgentModels).toHaveBeenCalledTimes(1);
	expect(a.listUserProviderConnections).toHaveBeenCalledTimes(1);
	expect(b.listUserProviderConnections).toHaveBeenCalledTimes(1);
	page.unmount();
	cache.clear();
});
