import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));
vi.mock("../lib/api-client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { POST: postMock } };
});

import { apiErrorMessage } from "../lib/api-client";
import { botsQueryKey, useCreateBot } from "./useBots";

const input = { name: "Bot 1", color: "teal", repos: [] } as unknown as Parameters<ReturnType<typeof useCreateBot>["mutateAsync"]>[0];

function setup() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useCreateBot(), { wrapper });
	return { result, invalidate };
}

describe("useCreateBot failures", () => {
	beforeEach(() => postMock.mockReset());

	it("lists a half-created bot so it can be deleted, keeping the server's message", async () => {
		const message = "The bot's home session could not start and bot b1 could not be removed. Delete it to finish.";
		postMock.mockResolvedValue({ error: { code: "BOT_CREATE_INCOMPLETE", message, details: { botId: "b1" } } });
		const { result, invalidate } = setup();
		let thrown: unknown;
		await act(async () => {
			await result.current.mutateAsync(input).catch((err: unknown) => { thrown = err; });
		});
		expect(apiErrorMessage(thrown, "fallback")).toBe(message);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: botsQueryKey });
	});

	it("leaves the list alone for other failures", async () => {
		postMock.mockResolvedValue({ error: { code: "BOT_NAME_EXISTS", message: "A bot with this name already exists" } });
		const { result, invalidate } = setup();
		await act(async () => {
			await result.current.mutateAsync(input).catch(() => undefined);
		});
		expect(invalidate).not.toHaveBeenCalled();
	});
});
