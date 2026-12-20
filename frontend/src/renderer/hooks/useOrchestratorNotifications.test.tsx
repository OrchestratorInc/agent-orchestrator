import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { useOrchestratorNotifications } from "./useOrchestratorNotifications";

const { getMock, patchMock } = vi.hoisted(() => ({ getMock: vi.fn(), patchMock: vi.fn() }));
vi.mock("../lib/api-client", async (original) => {
	const actual = await original<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { ...actual.apiClient, GET: getMock, PATCH: patchMock } };
});
vi.mock("./useOrchestratorMode", () => ({ useOrchestratorMode: () => "v2" }));

it("keeps the saved choice when settings cannot be read again", async () => {
	getMock.mockResolvedValueOnce({ data: { orchestratorMode: "v2", orchestratorNotifications: { needsYou: true, routines: false } } });
	getMock.mockResolvedValue({ error: { message: "offline" } });
	patchMock.mockResolvedValue({ data: { orchestratorNotifications: { needsYou: true, routines: true } } });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useOrchestratorNotifications(), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.notifications?.routines).toBe(false));

	act(() => result.current.update({ routines: true }));

	await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(result.current.saving).toBe(false));
	expect(result.current.notifications).toEqual({ needsYou: true, routines: true });
});
