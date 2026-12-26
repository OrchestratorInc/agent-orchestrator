import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { invalidateProviderConnections, providerConnectionsKey, providerConnectionsQueryKey, useProviderConnections } from "./useProviderConnections";

const cp = vi.hoisted(() => ({ userId: "a", baseUrl: "https://one.test", ready: true, client: { listUserProviderConnections: vi.fn() } }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => cp }));

const connections = (id: string) => ({ providerConnections: [{ id, provider: "codex" }] });

function Probe() {
	const result = useProviderConnections();
	return <span>{result.isError ? "error" : result.data?.[0]?.id}</span>;
}

beforeEach(() => {
	cp.client.listUserProviderConnections.mockReset();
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
