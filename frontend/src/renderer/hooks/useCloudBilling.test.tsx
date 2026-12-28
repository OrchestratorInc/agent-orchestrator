import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { cloudMeQueryKey } from "../lib/cloud-offering";
import { useCloudBilling } from "./useCloudBilling";
import { useCloudDailyUsage } from "./useCloudDailyUsage";
import { orgCoderConfigQueryKey } from "./useOrgCoderConfig";

const getBilling = vi.hoisted(() => vi.fn());
const daily = vi.hoisted(() => ({ get: vi.fn(), baseUrl: "https://cloud.test", userId: "user" }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({
	client: { getBilling, getDailyBillingUsage: daily.get }, ready: true, baseUrl: daily.baseUrl, userId: daily.userId,
}) }));
vi.mock("./useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ org: { id: "org-1" }, selfServeBilling: true }) }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));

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

it.each(["organization", "control plane", "person"])("retains daily usage across ranges only within the same %s", async (change) => {
	daily.baseUrl = "https://cloud.test";
	daily.userId = "user";
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const first = { timeZone: "UTC", days: [{ date: "2026-12-01", sessionHours: 0.75 }] };
	const range = Promise.withResolvers<unknown>();
	const next = Promise.withResolvers<unknown>();
	daily.get.mockReset().mockResolvedValueOnce(first).mockReturnValueOnce(range.promise).mockReturnValueOnce(next.promise);
	const { result, rerender } = renderHook(({ org, days }) => useCloudDailyUsage(org, days, true), {
		initialProps: { org: "one", days: 7 }, wrapper,
	});
	await waitFor(() => expect(result.current.data).toEqual(first));
	rerender({ org: "one", days: 30 });
	expect(result.current.isPlaceholderData).toBe(true);
	if (change === "control plane") daily.baseUrl = "https://other.test";
	if (change === "person") daily.userId = "other";
	rerender({ org: change === "organization" ? "two" : "one", days: 7 });
	expect(result.current.data).toBeUndefined();
	expect(daily.get.mock.calls[1][2].signal.aborted).toBe(true);
	next.resolve({ timeZone: "UTC", days: [] });
	range.resolve(first);
	await waitFor(() => expect(result.current.data?.days).toEqual([]));
});
