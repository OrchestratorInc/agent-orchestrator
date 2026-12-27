import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useCloudAgentCatalogOptions, useCloudModelCatalog } from "./useCloudModelCatalog";
import { invalidateProviderConnections, providerConnectionsKey, providerConnectionsQueryKey, useProviderConnections } from "./useProviderConnections";

const cp = vi.hoisted(() => ({ userId: "a", baseUrl: "https://one.test", ready: true, client: { listUserProviderConnections: vi.fn(), listUserAgentModels: vi.fn() } }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => cp }));

const connections = (id: string) => ({ providerConnections: [{ id, provider: "codex" }] });

function Probe() {
	const result = useProviderConnections();
	return <span>{result.isError ? "error" : result.data?.[0]?.id}</span>;
}

beforeEach(() => {
	cp.client.listUserProviderConnections.mockReset();
	cp.client.listUserAgentModels.mockReset();
	cp.userId = "a";
	cp.baseUrl = "https://one.test";
	cp.ready = true;
});

it("isolates pending provider lists across A-B-A, sign-out and control plane changes", async () => {
	const old = Promise.withResolvers<ReturnType<typeof connections>>();
	const other = Promise.withResolvers<ReturnType<typeof connections>>();
	const list = cp.client.listUserProviderConnections.mockReturnValueOnce(old.promise).mockReturnValueOnce(other.promise)
		.mockResolvedValueOnce(connections("new-a")).mockResolvedValue(connections("server-two"));
	const client = new QueryClient();
	const page = () => <QueryClientProvider client={client}><Probe /><Probe /></QueryClientProvider>;
	const view = render(page());
	cp.userId = "b";
	view.rerender(page());
	cp.userId = "a";
	view.rerender(page());
	expect(list).toHaveBeenCalledTimes(3);
	expect(list.mock.calls[0][0].signal.aborted).toBe(true);
	await waitFor(() => expect(view.container.textContent).toBe("new-anew-a"));
	await act(async () => {
		other.resolve(connections("b"));
		old.resolve(connections("old-a"));
		await Promise.all([old.promise, other.promise]);
	});
	expect(view.container.textContent).toBe("new-anew-a");
	cp.ready = false;
	cp.userId = "";
	view.rerender(page());
	expect(view.container.textContent).toBe("");
	cp.ready = true;
	cp.userId = "a";
	cp.baseUrl = "https://two.test";
	view.rerender(page());
	expect(view.container.textContent).toBe("");
	await waitFor(() => expect(view.container.textContent).toBe("server-twoserver-two"));
	expect(list).toHaveBeenCalledTimes(4);
	view.unmount();
	client.clear();
});

it("keeps a failed user's read separate and accepts an account invalidation on recovery", async () => {
	const list = cp.client.listUserProviderConnections.mockResolvedValueOnce(connections("one"))
		.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(connections("two"));
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const page = () => <QueryClientProvider client={client}><Probe /></QueryClientProvider>;
	const view = render(page());
	await waitFor(() => expect(view.container.textContent).toBe("one"));
	cp.userId = "b";
	view.rerender(page());
	expect(view.container.textContent).toBe("");
	await waitFor(() => expect(view.container.textContent).toBe("error"));
	await act(() => client.invalidateQueries({ queryKey: providerConnectionsQueryKey }));
	await waitFor(() => expect(view.container.textContent).toBe("two"));
	expect(list).toHaveBeenCalledTimes(3);
	view.unmount();
	client.clear();
});

it("replaces a pending first read on login without cancelling another user's read", async () => {
	const old = Promise.withResolvers<ReturnType<typeof connections>>();
	const list = cp.client.listUserProviderConnections.mockReturnValueOnce(old.promise).mockResolvedValue(connections("after-login"));
	const client = new QueryClient();
	const view = render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
	const other = Promise.withResolvers<string>();
	const untouched = client.fetchQuery({ queryKey: providerConnectionsKey(cp.baseUrl, "b"), queryFn: () => other.promise });
	const pending = invalidateProviderConnections(client, cp.baseUrl, cp.userId);
	other.resolve("still active");
	expect(await untouched).toBe("still active");
	old.resolve(connections("before-login"));
	await act(() => pending);
	await waitFor(() => expect(view.container.textContent).toBe("after-login"));
	expect(list).toHaveBeenCalledTimes(2);
	view.unmount();
	client.clear();
});

it("withholds the previous list when resolving the new default fails and retries identity first", async () => {
	const list = cp.client.listUserProviderConnections;
	const saved = (id: string) => ({ providerConnections: [{ id, provider: "codex", label: "default", validationState: "valid", updatedAt: id }] });
	list.mockResolvedValueOnce(saved("A")).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(saved("B"));
	const models = cp.client.listUserAgentModels;
	for (const id of ["A", "B"]) models.mockResolvedValueOnce({ source: "worker", models: [{ id }] });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const page = renderHook(() => useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true }), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(page.result.current.catalog?.models[0]?.id).toBe("A"));
	await act(() => invalidateProviderConnections(client, cp.baseUrl, cp.userId));
	await waitFor(() => expect(page.result.current.gap).toBe("failed"));
	expect(page.result.current.catalog).toBeUndefined();
	expect(models).toHaveBeenCalledTimes(1);
	await act(async () => { await page.result.current.query.refetch(); });
	await waitFor(() => expect(page.result.current.catalog?.models[0]?.id).toBe("B"));
	expect(list).toHaveBeenCalledTimes(3);
	expect(models).toHaveBeenCalledTimes(2);
	page.unmount();
	client.clear();
});

it("keeps the active account intact when a bound save completes after a renderer account switch", async () => {
	const list = cp.client.listUserProviderConnections.mockResolvedValueOnce(connections("before")).mockResolvedValueOnce(connections("after"));
	const client = new QueryClient();
	const captured = providerConnectionsKey(cp.baseUrl, "a");
	const elsewhere = providerConnectionsKey("https://two.test", "b");
	client.setQueryData(captured, connections("a"));
	client.setQueryData(elsewhere, connections("other"));
	cp.userId = "b";
	const page = render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
	await waitFor(() => expect(page.container.textContent).toBe("before"));
	await act(() => invalidateProviderConnections(client, cp.baseUrl, "a"));
	expect(page.container.textContent).toBe("before");
	expect(list).toHaveBeenCalledTimes(1);
	expect(client.getQueryData(captured)).toBeUndefined();
	expect(client.getQueryData(elsewhere)).toEqual(connections("other"));
	page.unmount();
	client.clear();
});

it.each([true, false])("withholds the previous list until picker discovery recovers (new default %s)", async (connected) => {
	const lookup = Promise.withResolvers<never>();
	const list = cp.client.listUserProviderConnections.mockReturnValueOnce(lookup.promise)
		.mockResolvedValueOnce({ providerConnections: connected
			? [{ id: "c", provider: "codex", label: "default", validationState: "valid", updatedAt: "t" }]
			: [] });
	const models = cp.client.listUserAgentModels.mockResolvedValue({ models: [{ id: "current", displayName: "Current" }] });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(["cloud-agent-models", cp.baseUrl, cp.userId, "org", "codex", "", ""], {
		models: [{ id: "previous", displayName: "Previous" }],
	});
	const page = renderHook(() => useQuery({ ...useCloudAgentCatalogOptions("org")("codex")!, enabled: true }), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await act(async () => { await Promise.resolve(); });
	expect(page.result.current.isPending).toBe(true);
	expect(page.result.current.data).toBeUndefined();
	await act(async () => lookup.reject(new Error("offline")));
	await waitFor(() => expect(page.result.current.data?.refreshError).toBeTruthy());
	expect(page.result.current.data?.models).toEqual([]);
	expect(models).not.toHaveBeenCalled();
	expect(list).toHaveBeenCalledOnce();
	await act(async () => { await page.result.current.refetch(); });
	await waitFor(() => expect(page.result.current.data?.models[0]?.id).toBe(connected ? "current" : "previous"));
	expect(list).toHaveBeenCalledTimes(2);
	expect(models).toHaveBeenCalledTimes(connected ? 1 : 0);
	page.unmount();
	client.clear();
});
