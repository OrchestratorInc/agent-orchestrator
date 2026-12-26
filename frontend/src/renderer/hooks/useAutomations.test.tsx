import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAutomations, useCreateAutomation, useDeleteAutomation, useRemoteAutomations, useRunAutomation } from "./useAutomations";

const { getMock, postMock, remote } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), remote: { GET: vi.fn(), DELETE: vi.fn() } }));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, POST: postMock },
	apiErrorMessage: () => "request failed",
}));
vi.mock("../lib/host-clients", async () => {
	const { apiClient } = await import("../lib/api-client");
	return { clientForSessionHost: (hostId?: string) => hostId === "https://nuc" ? remote : apiClient };
});
vi.mock("./useHostConnection", () => ({ useConnectedHosts: () => ["https://nuc"] }));

function wrapper(queryClient: QueryClient) {
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}

describe("useAutomations", () => {
	beforeEach(() => {
		getMock.mockReset();
		postMock.mockReset();
	});

	it("fetches every automation page", async () => {
		getMock
			.mockResolvedValueOnce({ data: { automations: [{ id: "automation-1" }], nextCursor: "cursor-2" }, error: undefined })
			.mockResolvedValueOnce({ data: { automations: [{ id: "automation-2" }] }, error: undefined });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		const { result } = renderHook(() => useAutomations(), { wrapper: wrapper(queryClient) });

		await waitFor(() => expect(result.current.data?.map((item) => item.id)).toEqual(["automation-1", "automation-2"]));
		expect(getMock).toHaveBeenNthCalledWith(1, "/api/v1/automations", { params: { query: { limit: 100, cursor: undefined } } });
		expect(getMock).toHaveBeenNthCalledWith(2, "/api/v1/automations", { params: { query: { limit: 100, cursor: "cursor-2" } } });
	});

	it("names the daemon's project-less automations by the Scratchpad's id", async () => {
		getMock.mockResolvedValueOnce({ data: { automations: [{ id: "scratch", projectId: "" }, { id: "project", projectId: "demo" }] }, error: undefined });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		const { result } = renderHook(() => useAutomations(), { wrapper: wrapper(queryClient) });

		await waitFor(() => expect(result.current.data?.map((item) => item.projectId)).toEqual(["__standalone__", "demo"]));
	});

	it("creates a Scratchpad automation with no project and lists it by the Scratchpad's id", async () => {
		postMock.mockResolvedValue({ data: { automation: { id: "scratch", projectId: "" } }, error: undefined });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCreateAutomation(), { wrapper: wrapper(queryClient) });

		let created: { projectId: string } | undefined;
		await act(async () => {
			created = await result.current.mutateAsync({ projectId: "__standalone__", displayName: "Digest", prompt: "Summarize", kind: "worker", timezone: "UTC", harness: "codex" });
		});

		expect(postMock).toHaveBeenCalledWith("/api/v1/automations", { body: expect.objectContaining({ projectId: "", harness: "codex" }) });
		expect(created?.projectId).toBe("__standalone__");
	});

	it("runs a local automation and refreshes the list with the queued run", async () => {
		const queuedRun = { id: "run-1", status: "pending", manual: true };
		getMock
			.mockResolvedValueOnce({ data: { automations: [{ id: "a1" }] } })
			.mockResolvedValueOnce({ data: { automations: [{ id: "a1", latestRun: queuedRun }] } });
		postMock.mockResolvedValue({ data: { run: queuedRun } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => ({
			automations: useAutomations(),
			run: useRunAutomation(),
		}), { wrapper: wrapper(queryClient) });
		await waitFor(() => expect(result.current.automations.data?.[0]?.id).toBe("a1"));

		await act(async () => { await result.current.run.mutateAsync({ id: "a1" }); });

		expect(postMock).toHaveBeenCalledWith("/api/v1/automations/{automationId}/run", { params: { path: { automationId: "a1" } } });
		await waitFor(() => expect(result.current.automations.data?.[0]?.latestRun).toEqual(queuedRun));
	});

	it("reads a remote machine's automations from that machine and deletes them there", async () => {
		remote.GET.mockResolvedValue({ data: { automations: [{ id: "nightly", projectId: "my-home" }, { id: "digest", projectId: "my-home" }] } });
		remote.DELETE.mockResolvedValue({});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => ({ remote: useRemoteAutomations(), remove: useDeleteAutomation() }), { wrapper: wrapper(queryClient) });
		await waitFor(() => expect(result.current.remote[0]?.data?.map((item) => item.id)).toEqual(["nightly", "digest"]));
		expect(result.current.remote[0]?.hostId).toBe("https://nuc");

		await act(async () => { await result.current.remove.mutateAsync({ id: "nightly", hostId: "https://nuc" }); });

		expect(remote.DELETE).toHaveBeenCalledWith("/api/v1/automations/{automationId}", { params: { path: { automationId: "nightly" } } });
		expect(getMock).not.toHaveBeenCalled();
		await waitFor(() => expect(result.current.remote[0]?.data?.map((item) => item.id)).toEqual(["digest"]));
	});
});
