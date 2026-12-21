import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { useOrchestratorNotifications } from "./useOrchestratorNotifications";

const { getMock, patchMock } = vi.hoisted(() => ({ getMock: vi.fn(), patchMock: vi.fn() }));
vi.mock("../lib/api-client", async (original) => {
	const actual = await original<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { ...actual.apiClient, GET: getMock, PATCH: patchMock } };
});
const { cloud } = vi.hoisted(() => ({ cloud: { current: {} as Record<string, unknown> } }));
vi.mock("./useNotificationPreferences", () => ({ useNotificationPreferences: () => cloud.current }));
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

describe("with Orchestrator Cloud", () => {
	const save = vi.fn();
	const refetch = vi.fn();
	beforeEach(() => {
		save.mockReset().mockResolvedValue({});
		refetch.mockReset();
		getMock.mockReset().mockResolvedValue({ data: { orchestratorMode: "v2", orchestratorNotifications: { needsYou: true, routines: false } } });
		patchMock.mockReset().mockResolvedValue({ data: { orchestratorNotifications: { needsYou: true, routines: true } } });
		cloud.current = { readable: true, preferences: undefined, refetch, save };
	});
	const change = async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useOrchestratorNotifications(), {
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.notifications).toBeDefined());
		act(() => result.current.update({ routines: true }));
		return result;
	};

	it("waits for the Cloud's switches when they have not loaded, and saves to both", async () => {
		refetch.mockResolvedValue({ data: { orchestratorNeedsYou: true, orchestratorRoutines: false } });
		await change();
		await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(1));
		expect(save).toHaveBeenCalledWith({ orchestratorNeedsYou: true, orchestratorRoutines: true });
	});

	it("fails, changing nothing, when the Cloud's switches cannot be read", async () => {
		refetch.mockRejectedValue(new CloudCpError("offline", { status: 503 }));
		const result = await change();
		await waitFor(() => expect(result.current.failed).toBe(true));
		expect(save).not.toHaveBeenCalled();
		expect(patchMock).not.toHaveBeenCalled();
	});

	it("keeps the switches still, and saves nowhere, while the Cloud sign-in is read", async () => {
		cloud.current = { ...cloud.current, readable: false, signingIn: true };
		const result = await change();
		expect(result.current.saving).toBe(true);
		await waitFor(() => expect(result.current.failed).toBe(true));
		expect(save).not.toHaveBeenCalled();
		expect(patchMock).not.toHaveBeenCalled();
	});

	it.each([
		["answers without them", () => refetch.mockResolvedValue({ data: { mentions: true } })],
		["has no preferences", () => refetch.mockRejectedValue(new CloudCpError("not found", { status: 404 }))],
		["is not signed in to", () => { cloud.current = { ...cloud.current, readable: false }; }],
	])("saves on this computer alone when the Cloud %s", async (_name, arrange) => {
		arrange();
		await change();
		await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(1));
		expect(save).not.toHaveBeenCalled();
	});
});
