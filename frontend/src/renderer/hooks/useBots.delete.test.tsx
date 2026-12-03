import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { deleteMock } = vi.hoisted(() => ({ deleteMock: vi.fn() }));
vi.mock("../lib/api-client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { DELETE: deleteMock } };
});

import { useBotPendingStore } from "../stores/bot-pending-store";
import { botsQueryKey, useDeleteBotInBackground, type Bot } from "./useBots";

const bots = [{ id: "b1", name: "Bot 1" }, { id: "b2", name: "Bot 2" }] as Bot[];

function setup() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(botsQueryKey, bots);
	vi.spyOn(client, "invalidateQueries").mockResolvedValue();
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useDeleteBotInBackground(), { wrapper });
	return { client, deleteBot: result.current };
}

describe("useDeleteBotInBackground", () => {
	beforeEach(() => {
		deleteMock.mockReset();
		useBotPendingStore.setState({ creating: [], deleting: {} });
	});

	it("marks the bot Deleting… at once and drops it from the list when the API is done", async () => {
		let finish!: (value: { error?: unknown }) => void;
		deleteMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const { client, deleteBot } = setup();
		const onFailed = vi.fn();
		act(() => deleteBot("b1", onFailed));
		expect(useBotPendingStore.getState().deleting).toEqual({ b1: true });
		expect(client.getQueryData<Bot[]>(botsQueryKey)?.map((bot) => bot.id)).toEqual(["b1", "b2"]);
		await act(async () => finish({}));
		await waitFor(() => expect(useBotPendingStore.getState().deleting).toEqual({}));
		expect(client.getQueryData<Bot[]>(botsQueryKey)?.map((bot) => bot.id)).toEqual(["b2"]);
		expect(onFailed).not.toHaveBeenCalled();
	});

	it("brings the row back and reports the error when the API refuses", async () => {
		const error = { code: "INTERNAL", message: "could not stop a session" };
		deleteMock.mockResolvedValue({ error });
		const { client, deleteBot } = setup();
		const onFailed = vi.fn();
		act(() => deleteBot("b1", onFailed));
		await waitFor(() => expect(onFailed).toHaveBeenCalledWith(error));
		expect(useBotPendingStore.getState().deleting).toEqual({});
		expect(client.getQueryData<Bot[]>(botsQueryKey)?.map((bot) => bot.id)).toEqual(["b1", "b2"]);
	});

	it("reports a network failure the same way", async () => {
		deleteMock.mockRejectedValue(new TypeError("Failed to fetch"));
		const { deleteBot } = setup();
		const onFailed = vi.fn();
		act(() => deleteBot("b1", onFailed));
		await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.any(TypeError)));
		expect(useBotPendingStore.getState().deleting).toEqual({});
	});

	it("ignores a second delete of a bot already being deleted", () => {
		deleteMock.mockReturnValue(new Promise(() => {}));
		const { deleteBot } = setup();
		act(() => {
			deleteBot("b1", vi.fn());
			deleteBot("b1", vi.fn());
		});
		expect(deleteMock).toHaveBeenCalledTimes(1);
	});
});
