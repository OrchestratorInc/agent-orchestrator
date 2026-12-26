import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { cloudMeQueryKey } from "../lib/cloud-offering";
import { useCloudBilling } from "./useCloudBilling";
import { orgCoderConfigQueryKey } from "./useOrgCoderConfig";

const getBilling = vi.hoisted(() => vi.fn());
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: { getBilling }, ready: true }) }));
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
