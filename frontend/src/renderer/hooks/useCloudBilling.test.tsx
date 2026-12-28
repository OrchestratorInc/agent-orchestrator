import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudMeQueryKey } from "../lib/cloud-offering";
import { useCloudBilling } from "./useCloudBilling";
import { useCloudDailyUsage } from "./useCloudDailyUsage";
import { orgCoderConfigQueryKey } from "./useOrgCoderConfig";

const getBilling = vi.hoisted(() => vi.fn());
const cloud = vi.hoisted(() => ({ getDailyBillingUsage: vi.fn(), baseUrl: "https://cloud.test", userId: "user" }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({
	client: { getBilling, getDailyBillingUsage: cloud.getDailyBillingUsage }, ready: true, baseUrl: cloud.baseUrl, userId: cloud.userId,
}) }));
vi.mock("./useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ org: { id: "org-1" }, selfServeBilling: true }) }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));

beforeEach(() => {
	cloud.baseUrl = "https://cloud.test";
	cloud.userId = "user";
});

it("reads the offering and the org's own Coder again once a plan starts", async () => {
	getBilling.mockResolvedValue({ entitled: false });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const invalidate = vi.spyOn(queryClient, "invalidateQueries");
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useCloudBilling(), { wrapper });
	await waitFor(() => expect(result.current.data).toEqual({ entitled: false }));
	expect(invalidate).not.toHaveBeenCalled();
	getBilling.mockResolvedValue({ entitled: true });
	await result.current.refetch();
	await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: cloudMeQueryKey }));
	expect(invalidate).toHaveBeenCalledWith({ queryKey: orgCoderConfigQueryKey });
});

it.each(["control plane", "person"])("isolates billing when the %s changes within the same organization", async (change) => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const starter = { plan: "starter", entitled: true };
	const refresh = Promise.withResolvers<unknown>();
	const next = Promise.withResolvers<unknown>();
	getBilling.mockReset().mockResolvedValueOnce(starter).mockReturnValueOnce(refresh.promise).mockReturnValueOnce(next.promise);
	const { result, rerender } = renderHook(() => useCloudBilling({ refreshMs: 60_000 }), { wrapper });
	await waitFor(() => expect(result.current.data?.plan).toBe("starter"));
	const pending = result.current.refetch();
	if (change === "control plane") cloud.baseUrl = "https://other.test";
	else cloud.userId = "other";
	rerender();
	expect(result.current.data).toBeUndefined();
	expect(getBilling.mock.calls[1][1].signal.aborted).toBe(true);
	next.resolve({ plan: "pro", entitled: true });
	await waitFor(() => expect(result.current.data?.plan).toBe("pro"));
	await act(async () => {
		refresh.resolve(starter);
		await pending;
	});
	expect(result.current.data?.plan).toBe("pro");
});

it.each(["organization", "control plane", "person"])("retains daily usage across ranges only within the same %s", async (change) => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const first = { timeZone: "UTC", days: [{ date: "2026-12-01", sessionHours: 0.75 }] };
	const range = Promise.withResolvers<unknown>();
	const next = Promise.withResolvers<unknown>();
	cloud.getDailyBillingUsage.mockReset().mockResolvedValueOnce(first).mockReturnValueOnce(range.promise).mockReturnValueOnce(next.promise);
	const { result, rerender } = renderHook(({ org, days }) => useCloudDailyUsage(org, days, true), {
		initialProps: { org: "one", days: 7 }, wrapper,
	});
	await waitFor(() => expect(result.current.data).toEqual(first));
	rerender({ org: "one", days: 30 });
	expect(result.current.isPlaceholderData).toBe(true);
	if (change === "control plane") cloud.baseUrl = "https://other.test";
	if (change === "person") cloud.userId = "other";
	rerender({ org: change === "organization" ? "two" : "one", days: 7 });
	expect(result.current.data).toBeUndefined();
	expect(cloud.getDailyBillingUsage.mock.calls[1][2].signal.aborted).toBe(true);
	next.resolve({ timeZone: "UTC", days: [] });
	range.resolve(first);
	await waitFor(() => expect(result.current.data?.days).toEqual([]));
});
