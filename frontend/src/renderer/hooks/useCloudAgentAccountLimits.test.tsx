import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import { cloudAgentAccountLimitsQueryKey, useCloudAgentAccountActions, useCloudAgentAccountLimits } from "./useCloudAgentAccounts";

const mocks = vi.hoisted(() => ({ listAgentAccountLimits: vi.fn() }));

vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ client: { listAgentAccountLimits: mocks.listAgentAccountLimits }, ready: true, baseUrl: "https://cloud.test", userId: "user" }),
}));

function wrapper(client: QueryClient) {
	return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const reading = {
	accountId: "11111111-1111-4111-8111-111111111111",
	agent: "codex" as const,
	windows: [],
	source: "usage_endpoint" as const,
	observedAt: "2026-11-30T11:59:00Z",
};

describe("useCloudAgentAccountLimits", () => {
	beforeEach(() => mocks.listAgentAccountLimits.mockReset());

	it("reads the accounts' limits", async () => {
		mocks.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [reading] });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
		await waitFor(() => expect(result.current.data).toEqual([reading]));
		expect(mocks.listAgentAccountLimits).toHaveBeenCalledWith(undefined, expect.anything());
	});

	it("is null against a control plane without the route, and fails on anything else", async () => {
		for (const status of [404, 501]) {
			mocks.listAgentAccountLimits.mockRejectedValueOnce(new CloudCpError("not here", { status }));
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { result } = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
			await waitFor(() => expect(result.current.isSuccess).toBe(true));
			expect(result.current.data).toBeNull();
		}
		mocks.listAgentAccountLimits.mockRejectedValueOnce(new CloudCpError("broken", { status: 500 }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.error?.message).toBe("broken");
	});

	it("refreshes by asking for fresh readings and keeps what they say", async () => {
		mocks.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [reading] });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		await result.current.refreshLimits();
		expect(mocks.listAgentAccountLimits).toHaveBeenCalledWith({ refresh: true });
		expect(client.getQueryData(cloudAgentAccountLimitsQueryKey)).toEqual([reading]);
	});
});
