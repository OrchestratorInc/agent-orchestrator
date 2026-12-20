import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCreateOrchestratorProject, useStartNewOrchestratorChat } from "./useProjectBot";

const { postMock, getMock } = vi.hoisted(() => ({ postMock: vi.fn(), getMock: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { POST: postMock, GET: getMock },
	apiErrorCode: () => undefined,
	apiErrorMessage: (_error: unknown, fallback = "Request failed") => fallback,
}));

function wrapper({ children }: { children: ReactNode }) {
	const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	return createElement(QueryClientProvider, { client: queryClient }, children);
}

describe("useCreateOrchestratorProject", () => {
	beforeEach(() => postMock.mockReset());

	it("sends the new orchestrator's look as config.identity, which the daemon accepts", async () => {
		postMock.mockResolvedValue({ data: { project: { id: "nova" } } });
		const { result } = renderHook(() => useCreateOrchestratorProject(), { wrapper });
		let id: string | undefined;
		await act(async () => {
			id = await result.current.mutateAsync({ name: "Nova", color: "violet" });
		});
		expect(id).toBe("nova");
		expect(postMock).toHaveBeenCalledWith("/api/v1/projects", {
			body: { path: "", name: "Nova", repos: [], config: { identity: { color: "violet", setUp: true } } },
		});
		// The daemon refuses an unknown config key, so the retired name must not come back.
		expect(postMock.mock.calls[0][1].body.config).not.toHaveProperty("bot");
	});
});

describe("useStartNewOrchestratorChat", () => {
	beforeEach(() => {
		postMock.mockReset();
		getMock.mockReset();
	});

	it("tries again when a session read fails to reach the daemon, and waits until the session is provisioned", async () => {
		postMock.mockResolvedValue({ data: { state: "ready", session: { id: "s1" } } });
		getMock
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce({ data: { session: { id: "s1", provisionState: "provisioning" } } })
			.mockResolvedValue({ data: { session: { id: "s1", provisionState: "ready" } } });
		const { result } = renderHook(() => useStartNewOrchestratorChat(), { wrapper });
		await act(() => result.current("nova"));
		expect(getMock).toHaveBeenCalledTimes(3);
	});
});
