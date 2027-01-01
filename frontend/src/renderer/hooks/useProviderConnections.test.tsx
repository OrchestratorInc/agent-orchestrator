import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import { isRefreshingCatalog } from "./useAgentModelsQuery";
import { useCloudAgentAccountActions } from "./useCloudAgentAccounts";
import { useCloudAgentCatalogOptions, useCloudModelCatalog } from "./useCloudModelCatalog";
import { invalidateProviderConnections, providerConnectionsKey, providerConnectionsQueryKey, useProviderConnections } from "./useProviderConnections";

const cp = vi.hoisted(() => ({ userId: "a", baseUrl: "https://one.test", ready: true, client: { makeAgentAccountDefault: vi.fn(), removeAgentAccount: vi.fn(), listUserProviderConnections: vi.fn(), listUserAgentModels: vi.fn() } }));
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

it("discards a delayed Codex list after removing the Cloud login, including for a new task", async () => {
	const list = cp.client.listUserProviderConnections.mockResolvedValueOnce({
		providerConnections: [{ id: "old", provider: "codex", label: "default", validationState: "valid", updatedAt: "1" }],
	}).mockResolvedValue({ providerConnections: [] });
	const old = Promise.withResolvers<unknown>();
	const models = cp.client.listUserAgentModels.mockReturnValueOnce(old.promise)
		.mockResolvedValue({ source: "release", models: [{ id: "public" }] });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const page = renderHook(() => ({
		actions: useCloudAgentAccountActions(),
		picker: useQuery(useCloudAgentCatalogOptions("org", true)("codex")!),
	}), { wrapper });
	await waitFor(() => expect(models).toHaveBeenCalledTimes(1));
	await act(() => page.result.current.actions.remove("old"));
	await waitFor(() => expect(page.result.current.picker.data?.models[0]?.id).toBe("public"));
	expect(models.mock.calls[0][2].signal.aborted).toBe(true);
	await act(async () => old.resolve({ source: "worker", models: [{ id: "late" }] }));
	const task = renderHook(() => useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true }), { wrapper });
	expect(task.result.current.catalog?.models[0]?.id).toBe("public");
	expect(page.result.current.picker.data?.models[0]?.id).toBe("public");
	expect(list).toHaveBeenCalledTimes(2);
	expect(models).toHaveBeenCalledTimes(2);
	task.unmount();
	page.unmount();
	client.clear();
});

it("withholds the previous list when resolving the new default fails and retries identity first", async () => {
	const list = cp.client.listUserProviderConnections;
	const saved = (id: string) => ({ providerConnections: [{ id, provider: "codex", label: "default", validationState: "valid", updatedAt: id }] });
	list.mockResolvedValueOnce(saved("A")).mockRejectedValueOnce(new Error("offline"))
		.mockRejectedValueOnce(new CloudCpError("Missing providers", { status: 404 })).mockResolvedValueOnce(saved("B"));
	const models = cp.client.listUserAgentModels;
	for (const id of ["A", "B"]) models.mockResolvedValueOnce({ source: "worker", models: [{ id }] });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const page = renderHook(() => ({
		actions: useCloudAgentAccountActions(),
		...useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true }),
		picker: useQuery(useCloudAgentCatalogOptions("org", true)("codex")!),
	}), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(page.result.current.catalog?.models[0]?.id).toBe("A"));
	expect(page.result.current.picker.data?.models[0]?.id).toBe("A");
	await act(() => page.result.current.actions.makeDefault("B"));
	await waitFor(() => expect(page.result.current.gap).toBe("failed"));
	expect(page.result.current.catalog).toBeUndefined();
	expect(page.result.current.picker.data?.models).toEqual([]);
	expect(page.result.current.picker.data?.refreshError).toBeTruthy();
	expect(models).toHaveBeenCalledTimes(1);
	await act(async () => { expect(await page.result.current.query.refetch()).toBeUndefined(); });
	expect(page.result.current.catalog).toBeUndefined();
	expect(page.result.current.picker.data?.models).toEqual([]);
	expect(models).toHaveBeenCalledTimes(1);
	await act(async () => { await page.result.current.query.refetch(); });
	await waitFor(() => expect(page.result.current.catalog?.models[0]?.id).toBe("B"));
	expect(page.result.current.picker.data?.models[0]?.id).toBe("B");
	expect(list).toHaveBeenCalledTimes(4);
	expect(models).toHaveBeenCalledTimes(2);
	page.unmount();
	client.clear();
});

it("shares one 404 fallback with New Task and replaces it on provider recovery", async () => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const list = cp.client.listUserProviderConnections.mockRejectedValueOnce(new CloudCpError("missing", { status: 404 }))
		.mockResolvedValueOnce({ providerConnections: [{ id: "restored", provider: "codex", label: "default", validationState: "valid", updatedAt: "t" }] });
	const models = cp.client.listUserAgentModels.mockResolvedValueOnce({ source: "release", models: [{ id: "temporary" }] })
		.mockResolvedValueOnce({ source: "worker", models: [{ id: "current" }] });
	const page = renderHook(() => {
		const single = useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true });
		const picker = useQuery(useCloudAgentCatalogOptions("org", true)("codex")!);
		return [single.catalog?.models[0]?.id, picker.data?.models[0]?.id];
	}, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
	await waitFor(() => expect(page.result.current).toEqual(["temporary", "temporary"]));
	expect(list).toHaveBeenCalledOnce();
	expect(models).toHaveBeenCalledOnce();
	await act(() => client.invalidateQueries({ queryKey: providerConnectionsKey(cp.baseUrl, cp.userId) }));
	await waitFor(() => expect(page.result.current).toEqual(["current", "current"]));
	expect(list).toHaveBeenCalledTimes(2);
	expect(models).toHaveBeenCalledTimes(2);
	page.unmount();
	client.clear();
});

it.each([403, 503])("keeps open pickers gated on provider status %i", async (status) => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const list = cp.client.listUserProviderConnections.mockRejectedValue(new CloudCpError("failed", { status }));
	const page = renderHook(() => useQuery(useCloudAgentCatalogOptions("org", true)("codex")!), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(page.result.current.data?.refreshError).toBeTruthy());
	expect(page.result.current.data?.models).toEqual([]);
	expect(list).toHaveBeenCalledOnce();
	expect(cp.client.listUserAgentModels).not.toHaveBeenCalled();
	page.unmount();
	client.clear();
});

it("retires a temporary list when login resets a failing provider lookup", async () => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	cp.client.listUserProviderConnections.mockRejectedValue(new CloudCpError("offline", { status: 503 }));
	const models = cp.client.listUserAgentModels.mockResolvedValue({ models: [{ id: "original" }] });
	const page = renderHook(() => useCloudModelCatalog({ agent: "codex", orgId: "org", enabled: true }), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(page.result.current.catalog?.models[0].id).toBe("original"));
	await act(() => invalidateProviderConnections(client, cp.baseUrl, cp.userId));
	await waitFor(() => expect(page.result.current.gap).toBe("failed"));
	expect(page.result.current.catalog).toBeUndefined();
	expect(models).toHaveBeenCalledOnce();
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
	expect(isRefreshingCatalog(page.result.current.data)).toBe(true);
	expect(page.result.current.data?.models).toEqual([]);
	expect(page.result.current.data?.refreshError).toBeUndefined();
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

it("retries discovery once per picker opening and shares that attempt with manual retry", async () => {
	const retry = Promise.withResolvers<never>();
	const list = cp.client.listUserProviderConnections.mockRejectedValueOnce(new Error("offline"))
		.mockReturnValueOnce(retry.promise).mockResolvedValueOnce({ providerConnections: [] });
	const models = cp.client.listUserAgentModels.mockResolvedValue({ models: [{ id: "resolved", displayName: "Resolved" }] });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const page = renderHook((open) => {
		const options = useCloudAgentCatalogOptions("org", open);
		const first = useQuery({ ...options("codex")!, enabled: open });
		const second = useQuery({ ...options("agy")!, enabled: open });
		return { first, second };
	}, {
		initialProps: false,
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(page.result.current.first.data?.refreshError).toBeTruthy());
	// The picker must bound an explicit retry even if the global policy retries.
	client.setDefaultOptions({ queries: { retry: 3, retryDelay: 0 } });
	const manual = page.result.current.first.refetch;
	page.rerender(true);
	expect(list).toHaveBeenCalledTimes(2);
	let request!: Promise<unknown>;
	act(() => { request = manual({ cancelRefetch: false }); });
	page.rerender(true);
	expect(list).toHaveBeenCalledTimes(2);
	await act(async () => {
		retry.reject(new Error("still offline"));
		await expect(request).resolves.toMatchObject({ isError: false });
	});
	await waitFor(() => expect(page.result.current.second.data?.refreshError).toBeTruthy());
	expect(models).not.toHaveBeenCalled();
	expect(list).toHaveBeenCalledTimes(2);
	page.rerender(false);
	page.rerender(true);
	await waitFor(() => expect(page.result.current.first.data?.models[0]?.id).toBe("resolved"));
	expect(list).toHaveBeenCalledTimes(3);
	expect(models).toHaveBeenCalledTimes(2);
	page.unmount();
	client.clear();
});

it("drops a late discovery retry after a desktop account switch on the same Cloud URL", async () => {
	const old = Promise.withResolvers<ReturnType<typeof connections>>();
	const list = cp.client.listUserProviderConnections.mockRejectedValueOnce(new Error("offline"))
		.mockReturnValueOnce(old.promise).mockResolvedValueOnce(connections("second"));
	const models = cp.client.listUserAgentModels.mockResolvedValue({ models: [{ id: "second", displayName: "Second" }] });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const page = renderHook((open) => useQuery({ ...useCloudAgentCatalogOptions("org", open)("codex")!, enabled: open }), {
		initialProps: false,
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(page.result.current.data?.refreshError).toBeTruthy());
	page.rerender(true);
	expect(list).toHaveBeenCalledTimes(2);
	cp.userId = "b";
	page.rerender(true);
	await waitFor(() => expect(page.result.current.data?.models[0]?.id).toBe("second"));
	expect(list.mock.calls[1][0].signal.aborted).toBe(true);
	await act(async () => old.resolve(connections("late-a")));
	expect(client.getQueryData(providerConnectionsKey(cp.baseUrl, "b"))).toEqual(connections("second").providerConnections);
	expect(models).toHaveBeenCalledOnce();
	expect(list).toHaveBeenCalledTimes(3);
	page.unmount();
	client.clear();
});

it("lets the picker prefetch distinct harnesses during discovery without starting another read", async () => {
	const lookup = Promise.withResolvers<never>();
	const list = cp.client.listUserProviderConnections.mockReturnValueOnce(lookup.promise);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const page = renderHook(() => useCloudAgentCatalogOptions("org"), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	const options = [page.result.current("codex")!, page.result.current("agy")!];
	expect(options[0].queryKey).not.toEqual(options[1].queryKey);
	for (const item of options) {
		await client.prefetchQuery(item);
		expect(client.getQueryState(item.queryKey)?.status).toBe("success");
	}
	expect(list).toHaveBeenCalledOnce();
	expect(cp.client.listUserAgentModels).not.toHaveBeenCalled();
	await act(async () => lookup.reject(new Error("offline")));
	await waitFor(() => expect(client.getQueryState(providerConnectionsKey(cp.baseUrl, cp.userId))?.status).toBe("error"));
	await client.prefetchQuery(page.result.current("codex")!);
	expect(list).toHaveBeenCalledOnce();
	page.unmount();
	client.clear();
});

it("shares Cursor Auto retries across pickers and retires a delayed listing on key replacement", async () => {
	vi.useFakeTimers();
	const client = new QueryClient();
	const key = providerConnectionsKey(cp.baseUrl, cp.userId);
	const login = (updatedAt: string) => [{ id: "saved", provider: "cursor", label: "default", validationState: "valid", updatedAt }];
	client.setQueryData(key, login("A"));
	const auto = { source: "worker", models: [{ id: "auto", displayName: "Auto" }] };
	const old = Promise.withResolvers<typeof auto>();
	const list = cp.client.listUserAgentModels.mockResolvedValueOnce(auto)
		.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(old.promise)
		.mockResolvedValue({ source: "worker", models: [{ id: "b", displayName: "B" }] });
	const after = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
	const page = renderHook(() => ({
		task: useCloudModelCatalog({ orgId: "org", agent: "cursor", enabled: true }),
		picker: useQuery(useCloudAgentCatalogOptions("org", true)("cursor")!),
	}), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
	try {
		await after(15_020);
		expect(list).toHaveBeenCalledTimes(2);
		expect(page.result.current.task.catalog).toEqual(auto);
		expect(page.result.current.picker.data?.models[0].id).toBe("auto");
		await after(29_950);
		expect(list).toHaveBeenCalledTimes(2);
		await after(50);
		expect(list).toHaveBeenCalledTimes(3);
		await act(async () => { client.setQueryData(key, login("B")); });
		await after(20);
		await after(20);
		expect(list.mock.calls[2][2].signal.aborted).toBe(true);
		old.resolve({ source: "worker", models: [{ id: "a", displayName: "A" }] });
		await after(600_000);
		expect(list).toHaveBeenCalledTimes(4);
		expect(page.result.current.task.catalog?.models[0].id).toBe("b");
		expect(page.result.current.picker.data?.models[0].id).toBe("b");
	} finally {
		page.unmount();
		client.clear();
		vi.useRealTimers();
	}
});
