import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCreateOrchestratorProject } from "./useProjectBot";

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { POST: postMock },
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
