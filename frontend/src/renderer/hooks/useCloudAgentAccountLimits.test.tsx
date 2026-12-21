import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import { cloudAgentAccountLimitsQueryKey, useCloudAgentAccountActions, useCloudAgentAccountLimits } from "./useCloudAgentAccounts";

const mocks = vi.hoisted(() => ({ listAgentAccountLimits: vi.fn(), userId: "user", baseUrl: "https://cloud.test", ready: true }));

vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ client: { listAgentAccountLimits: mocks.listAgentAccountLimits }, ready: mocks.ready, baseUrl: mocks.baseUrl, userId: mocks.userId }),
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
	beforeEach(() => {
		mocks.listAgentAccountLimits.mockReset();
		mocks.userId = "user";
		mocks.baseUrl = "https://cloud.test";
		mocks.ready = true;
	});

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
		expect(mocks.listAgentAccountLimits).toHaveBeenCalledWith({ refresh: true }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(client.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user"))).toEqual([reading]);
	});

	it("still reloads the accounts when fresh readings fail, keeps the last reading, and reports the failure", async () => {
		mocks.listAgentAccountLimits.mockRejectedValueOnce(new CloudCpError("broken", { status: 500 }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = cloudAgentAccountLimitsQueryKey("https://cloud.test", "user");
		client.setQueryData(key, [reading]);
		const accountsKey = ["cloud-agent-accounts"];
		const sessionKey = ["cloud-agent-accounts", "session", "s-1"];
		client.setQueryData(accountsKey, { agentAccounts: [] });
		client.setQueryData(sessionKey, null);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const { result } = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		await expect(result.current.refreshLimits()).rejects.toThrow("broken");
		expect(client.getQueryData(key)).toEqual([reading]);
		// The accounts and each session's account reload; the limits reading is left as it is.
		expect(client.getQueryState(accountsKey)?.isInvalidated).toBe(true);
		expect(client.getQueryState(sessionKey)?.isInvalidated).toBe(true);
		expect(client.getQueryState(key)?.isInvalidated).toBe(false);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-provider-connections"] });
	});

	it("keeps each person's readings to them, even when a refresh answers after another signs in", async () => {
		let answer: (value: { agentAccountLimits: typeof reading[] }) => void = () => {};
		mocks.listAgentAccountLimits.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const actions = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		const refreshing = actions.result.current.refreshLimits();

		// Someone else signs in before the first person's refresh answers.
		mocks.userId = "other";
		actions.rerender();
		mocks.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [] });
		const limits = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
		await waitFor(() => expect(limits.result.current.data).toEqual([]));

		answer({ agentAccountLimits: [reading] });
		await refreshing;
		expect(client.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "other"))).toEqual([]);
		expect(limits.result.current.data).toEqual([]);
		expect(client.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user"))).toBeUndefined();
	});

	it.each(["sign-out", "control-plane change", "unmount"])("does not recreate cleared readings after %s", async (change) => {
		let answer: (value: { agentAccountLimits: typeof reading[] }) => void = () => {};
		mocks.listAgentAccountLimits.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = cloudAgentAccountLimitsQueryKey("https://cloud.test", "user");
		client.setQueryData(key, [reading]);
		const actions = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		const refreshing = actions.result.current.refreshLimits();

		if (change === "unmount") {
			actions.unmount();
		} else {
			if (change === "sign-out") {
				mocks.userId = "";
				mocks.ready = false;
			} else {
				mocks.baseUrl = "https://other.test";
			}
			actions.rerender();
		}
		client.removeQueries({ queryKey: ["cloud-agent-accounts"] });
		answer({ agentAccountLimits: [reading] });
		await refreshing;
		expect(client.getQueryData(key)).toBeUndefined();
	});
});
