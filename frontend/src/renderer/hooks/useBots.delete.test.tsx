import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { deleteMock, getMock } = vi.hoisted(() => ({ deleteMock: vi.fn(), getMock: vi.fn() }));
vi.mock("../lib/api-client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { DELETE: deleteMock, GET: getMock } };
});

import { readBotSetup, resetBotSetupCache, writeBotSetup } from "../lib/bot-setup";
import { useBotPendingStore } from "../stores/bot-pending-store";
import { botDeleteWatch, botsQueryKey, useDeleteBotInBackground, type Bot } from "./useBots";

const record = { repos: { later: true as const } };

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
		getMock.mockReset();
		getMock.mockResolvedValue({ error: { code: "BOT_NOT_FOUND" } });
		botDeleteWatch.intervalMs = 0;
		window.localStorage.clear();
		resetBotSetupCache();
		writeBotSetup("b1", record);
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
		await waitFor(() => expect(readBotSetup("b1")).toBeUndefined());
		expect(onFailed).not.toHaveBeenCalled();
	});

	it("keeps the setup history while the delete runs, and forgets it once the bot is gone", async () => {
		let gone = false;
		getMock.mockImplementation(async () => ({ error: { code: gone ? "BOT_NOT_FOUND" : "BOT_DELETING" } }));
		deleteMock.mockResolvedValue({});
		const { deleteBot } = setup();
		const onFailed = vi.fn();
		act(() => deleteBot("b1", onFailed));
		await waitFor(() => expect(getMock.mock.calls.length).toBeGreaterThan(2));
		expect(readBotSetup("b1")).toEqual(record);
		gone = true;
		await waitFor(() => expect(readBotSetup("b1")).toBeUndefined());
		expect(onFailed).not.toHaveBeenCalled();
	});

	it("keeps the setup history and reports it when the delete gives up and the bot comes back", async () => {
		getMock.mockResolvedValueOnce({ error: { code: "BOT_DELETING" } }).mockResolvedValue({ data: { bot: bots[0] } });
		deleteMock.mockResolvedValue({});
		const { client, deleteBot } = setup();
		const onFailed = vi.fn();
		act(() => deleteBot("b1", onFailed));
		await waitFor(() => expect(onFailed).toHaveBeenCalledWith({ code: "BOT_DELETE_FAILED" }));
		expect(readBotSetup("b1")).toEqual(record);
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: botsQueryKey });
	});

	it("brings the row back and reports the error when the API refuses", async () => {
		const error = { code: "INTERNAL", message: "could not stop a session" };
		deleteMock.mockResolvedValue({ error });
		const { client, deleteBot } = setup();
		const onFailed = vi.fn();
		act(() => deleteBot("b1", onFailed));
		await waitFor(() => expect(onFailed).toHaveBeenCalledWith(error));
		expect(useBotPendingStore.getState().deleting).toEqual({});
		expect(readBotSetup("b1")).toEqual(record);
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
