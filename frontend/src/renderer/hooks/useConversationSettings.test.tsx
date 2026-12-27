import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatFixtureEmpty } from "../lib/chat-fixture";

const { patch, get } = vi.hoisted(() => ({ patch: vi.fn(), get: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: () => ({ PATCH: patch, GET: get }) }));
vi.mock("../lib/api-client", () => ({
	getApiBaseUrl: () => "",
	apiErrorMessage: () => "Failed", apiErrorCode: () => undefined,
}));
import { applyConversationRows, conversationQueryKey, isLocalConversationRefreshing, refreshLocalConversationOnce, refreshRemoteConversation, useConversationCommands } from "./useConversation";

describe("confirmed conversation settings", () => {
	beforeEach(() => { patch.mockReset(); get.mockReset(); });

	it.each([undefined, "remote"])("ignores stale settings from an open read and streamed updates across a lost write response (host %s)", async (host) => {
		const client = new QueryClient();
		const key = conversationQueryKey("session-a", host);
		const snapshot = { ...chatFixtureEmpty, sessionId: "session-a", nativeForkAvailableAfterSequence: 0, settings: { model: "original" } };
		client.setQueryData(key, { pages: [snapshot], pageParams: [undefined] });
		const oldRead = Promise.withResolvers<unknown>();
		const freshRead = Promise.withResolvers<unknown>();
		get.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise);
		const wrapper = ({ children }: { children: ReactNode }) =>
			<QueryClientProvider client={client}>{children}</QueryClientProvider>;
		const { result } = renderHook(() => useConversationCommands("session-a", host), { wrapper });
		const refresh = async () => {
			if (host) return refreshRemoteConversation(client, "session-a", host);
			refreshLocalConversationOnce(client, "session-a");
			await waitFor(() => expect(isLocalConversationRefreshing(client, "session-a")).toBe(false));
		};
		const stale = refresh();
		patch.mockRejectedValueOnce(new TypeError("Connection lost"));
		act(() => result.current.chooseSettings({ model: "picked" }));
		await waitFor(() => expect(result.current.error).toBe("Failed"));
		oldRead.resolve({ data: { ...snapshot, controller: "ready" } });
		await stale;
		expect(client.getQueryData(key)).toMatchObject({ pages: [{ settings: { model: "picked" }, settingsUnconfirmed: true }] });
		applyConversationRows(client, host, {
			v: 1, sessionId: snapshot.sessionId, mode: "sync", set: { ...snapshot, controller: "ready", title: "Updated" },
		});
		expect(client.getQueryData(key)).toMatchObject({ pages: [{ title: "Updated", settings: { model: "picked" }, settingsUnconfirmed: true }] });
		const fresh = host ? undefined : refresh();
		freshRead.resolve({ data: { ...snapshot, controller: "ready", settings: { model: "accepted" } } });
		await fresh;
		await waitFor(() => expect(client.getQueryData(key)).toMatchObject({ pages: [{ settings: { model: "accepted" } }] }));
		expect(client.getQueryData(key)).not.toMatchObject({ pages: [{ settingsUnconfirmed: true }] });
	});

	it.each([
		{ first: { data: { model: "confirmed" } }, expected: "confirmed", evicted: false },
		{ first: { error: "rejected", response: { status: 400 } }, expected: "original", evicted: false },
		{ first: { data: { model: "confirmed" } }, expected: "confirmed", evicted: true },
	])("restores the $expected model when a second pick is rejected after remount (evicted $evicted)", async ({ first, expected, evicted }) => {
		const earlier = Promise.withResolvers<unknown>();
		const latest = Promise.withResolvers<unknown>();
		patch.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(latest.promise);
		const client = new QueryClient();
		const key = conversationQueryKey("session-a");
		const snapshot = { ...chatFixtureEmpty, sessionId: "session-a", settings: { model: "original" } };
		client.setQueryData(key, { pages: [snapshot], pageParams: [undefined] });
		vi.spyOn(client, "invalidateQueries").mockReturnValue(new Promise(() => {}));
		const wrapper = ({ children }: { children: ReactNode }) =>
			<QueryClientProvider client={client}>{children}</QueryClientProvider>;
		const initial = renderHook(() => useConversationCommands("session-a"), { wrapper });
		act(() => initial.result.current.chooseSettings({ model: "first" }));
		await waitFor(() => expect(initial.result.current.choosingSettings).toBe(true));
		initial.unmount();
		if (evicted) {
			client.removeQueries({ queryKey: key, exact: true });
			client.setQueryData(key, { pages: [snapshot], pageParams: [undefined] });
		}
		const { result } = renderHook(() => useConversationCommands("session-a"), { wrapper });
		expect(result.current.choosingSettings).toBe(true);
		act(() => result.current.chooseSettings({ model: "last" }));
		await waitFor(() => expect(client.getQueryData(key)).toMatchObject({ pages: [{ settings: { model: "last" } }] }));
		await act(async () => earlier.resolve(first));
		expect(client.getQueryData(key)).toMatchObject({ pages: [{ settings: { model: "last" }, settingsUnconfirmed: true }] });
		await act(async () => latest.resolve({ error: "rejected", response: { status: 400 } }));
		await waitFor(() => expect(result.current.choosingSettings).toBe(false));
		expect(client.getQueryData(key)).toMatchObject({ pages: [{ settings: { model: expected } }] });
	});

	it.each(["lost response", "server error"])("keeps a pick unconfirmed after a %s while the reread stalls", async (failure) => {
		const client = new QueryClient();
		const key = conversationQueryKey("session-a");
		const snapshot = { ...chatFixtureEmpty, sessionId: "session-a", settings: { model: "previous" } };
		client.setQueryData(key, { pages: [snapshot], pageParams: [undefined] });
		vi.spyOn(client, "invalidateQueries").mockReturnValue(new Promise(() => {}));
		const wrapper = ({ children }: { children: ReactNode }) =>
			<QueryClientProvider client={client}>{children}</QueryClientProvider>;
		const { result } = renderHook(() => useConversationCommands("session-a"), { wrapper });
		if (failure === "lost response") patch.mockRejectedValueOnce(new TypeError("Connection lost"));
		else patch.mockResolvedValueOnce({ error: "Gateway timeout", response: { status: 504 } });
		act(() => result.current.chooseSettings({ model: "picked" }));
		await waitFor(() => expect(result.current.error).toBe("Failed"));
		expect(client.getQueryData(key)).toMatchObject({ pages: [{ settings: { model: "picked" }, settingsUnconfirmed: true }] });
		patch.mockResolvedValueOnce({ data: { model: "next" } });
		act(() => result.current.chooseSettings({ model: "next" }));
		await waitFor(() => expect(client.getQueryData(key)).toMatchObject({
			pages: [{ settings: { model: "next" }, settingsUnconfirmed: false }],
		}));
	});

	it("updates the confirmed policy before enabling controls, without waiting on a slow snapshot refresh", async () => {
		let finish!: (value: unknown) => void;
		patch.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
		const client = new QueryClient();
		const snapshot = { ...chatFixtureEmpty, sessionId: "session-a", settings: { approvalMode: "default" } };
		client.setQueryData(conversationQueryKey("session-a"), { pages: [snapshot], pageParams: [undefined] });
		const invalidate = vi.spyOn(client, "invalidateQueries").mockReturnValue(new Promise(() => {}));
		const wrapper = ({ children }: { children: ReactNode }) =>
			<QueryClientProvider client={client}>{children}</QueryClientProvider>;
		const { result, rerender } = renderHook(({ id }) => useConversationCommands(id), { wrapper, initialProps: { id: "session-a" } });
		act(() => result.current.chooseSettings({ approvalMode: "auto" }));
		await waitFor(() => expect(result.current.choosingSettings).toBe(true));
		// Navigation during the write must not update the newly opened session.
		rerender({ id: "session-b" });
		expect(result.current.choosingSettings).toBe(false);
		rerender({ id: "session-a" });
		expect(result.current.choosingSettings).toBe(true);
		rerender({ id: "session-b" });
		await act(async () => { finish({ data: { approvalMode: "auto" } }); });
		await waitFor(() => expect(result.current.choosingSettings).toBe(false));
		expect(client.getQueryData(conversationQueryKey("session-a"))).toMatchObject({
			pages: [{ settings: { approvalMode: "auto" } }],
		});
		expect(client.getQueryData(conversationQueryKey("session-b"))).toBeUndefined();
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["project"] });
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["project-config"] });
	});
});
