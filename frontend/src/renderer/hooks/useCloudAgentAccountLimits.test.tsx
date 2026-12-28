import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentAccountsQueryKey, useAgentAccountActions, useAgentAccounts } from "./useAgentAccounts";
import { CloudCpError } from "../lib/cloud-cp";
import { providerConnectionsKey } from "./useProviderConnections";
import { refreshCloudAgentAccounts, cloudAgentAccountsListKey, cloudSessionAccountKey, cloudAgentAccountLimitsQueryKey, useCloudAgentAccountActions, useCloudAgentAccountLimits } from "./useCloudAgentAccounts";

const mocks = vi.hoisted(() => ({ listAgentAccountLimits: vi.fn(), local: vi.fn(), login: vi.fn(), userId: "user", baseUrl: "https://cloud.test", ready: true }));

vi.mock("../lib/host-clients", () => ({ clientForSessionHost: () => ({ GET: mocks.local, POST: mocks.login }) }));

vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ client: { listAgentAccountLimits: mocks.listAgentAccountLimits }, ready: mocks.ready, baseUrl: mocks.baseUrl, userId: mocks.userId }),
}));

function wrapper(client: QueryClient) {
	return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const reading = {
	accountId: "11111111-1111-4111-8111-111111111111",
	agent: "codex" as const,
	windows: [],
	source: "usage_endpoint" as const,
	observedAt: "2026-11-30T11:59:00Z",
};

beforeEach(() => {
	mocks.listAgentAccountLimits.mockReset();
	mocks.local.mockReset();
	mocks.login.mockReset();
	mocks.userId = "user";
	mocks.baseUrl = "https://cloud.test";
	mocks.ready = true;
});

describe("useCloudAgentAccountLimits", () => {
	it("drops only the replaced login while reloading and ignores a late refresh from its old credential", async () => {
		const client = new QueryClient();
		const key = cloudAgentAccountLimitsQueryKey(mocks.baseUrl, mocks.userId);
		const other = { ...reading, accountId: "other" };
		client.setQueryData(key, [reading, other]);
		const late = Promise.withResolvers<{ agentAccountLimits: typeof reading[] }>();
		mocks.listAgentAccountLimits.mockReturnValueOnce(late.promise);
		const { result } = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		const oldRefresh = result.current.refreshLimits();
		await refreshCloudAgentAccounts(client, mocks.baseUrl, mocks.userId, {
			replaced: { agent: reading.agent, accountId: reading.accountId },
		});
		expect(client.getQueryData(key)).toEqual([other]);
		late.resolve({ agentAccountLimits: [reading] });
		await oldRefresh;
		expect(client.getQueryData(key)).toEqual([other]);
	});

	it("reads the accounts' limits", async () => {
		mocks.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [reading] });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
		await waitFor(() => expect(result.current.data).toEqual([reading]));
		expect(mocks.listAgentAccountLimits).toHaveBeenCalledWith(undefined, expect.anything());
	});

	it("is null against a control plane without the route, and fails on anything else", async () => {
		for (const status of [404, 501]) {
			mocks.listAgentAccountLimits.mockRejectedValueOnce(new CloudCpError("not here", { status }));
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { result } = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
			await waitFor(() => expect(result.current.isSuccess).toBe(true));
			expect(result.current.data).toBeNull();
		}
		mocks.listAgentAccountLimits.mockRejectedValueOnce(new CloudCpError("broken", { status: 500 }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.error?.message).toBe("broken");
	});

	it("refreshes by asking for fresh readings and keeps what they say", async () => {
		mocks.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [reading] });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		await result.current.refreshLimits();
		expect(mocks.listAgentAccountLimits).toHaveBeenCalledWith({ refresh: true }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(client.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user"))).toEqual([reading]);
	});

	it("still reloads the accounts when fresh readings fail, keeps the last reading, and reports the failure", async () => {
		mocks.listAgentAccountLimits.mockRejectedValueOnce(new CloudCpError("broken", { status: 500 }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = cloudAgentAccountLimitsQueryKey("https://cloud.test", "user");
		client.setQueryData(key, [reading]);
		const accountsKey = cloudAgentAccountsListKey(mocks.baseUrl, mocks.userId);
		const sessionKey = cloudSessionAccountKey(mocks.baseUrl, mocks.userId, "org", "s-1");
		const other = cloudAgentAccountsListKey(mocks.baseUrl, "other");
		const provider = providerConnectionsKey(mocks.baseUrl, mocks.userId);
		const otherProvider = providerConnectionsKey(mocks.baseUrl, "other");
		client.setQueryData(provider, ["stale"]);
		client.setQueryData(otherProvider, ["current"]);
		client.setQueryData(other, []);
		client.setQueryData(accountsKey, []);
		client.setQueryData(sessionKey, null);
		const { result } = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		await expect(result.current.refreshLimits()).rejects.toThrow("broken");
		expect(client.getQueryData(key)).toEqual([reading]);
		// The accounts and each session's account reload; the limits reading is left as it is.
		expect(client.getQueryState(accountsKey)?.isInvalidated).toBe(true);
		expect(client.getQueryState(sessionKey)?.isInvalidated).toBe(true);
		expect(client.getQueryState(key)?.isInvalidated).toBe(false);
		expect(client.getQueryState(other)?.isInvalidated).toBe(false);
		expect(client.getQueryState(provider)?.isInvalidated).toBe(true);
		expect(client.getQueryData(provider)).toEqual(["stale"]);
		expect(client.getQueryState(otherProvider)?.isInvalidated).toBe(false);
		expect(client.getQueryData(otherProvider)).toEqual(["current"]);
	});

	it("keeps each person's readings to them, even when a refresh answers after another signs in", async () => {
		let answer: (value: { agentAccountLimits: typeof reading[] }) => void = () => {};
		mocks.listAgentAccountLimits.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const actions = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		const refreshing = actions.result.current.refreshLimits();

		// Someone else signs in before the first person's refresh answers.
		mocks.userId = "other";
		actions.rerender();
		mocks.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [] });
		const limits = renderHook(() => useCloudAgentAccountLimits(), { wrapper: wrapper(client) });
		await waitFor(() => expect(limits.result.current.data).toEqual([]));

		answer({ agentAccountLimits: [reading] });
		await refreshing;
		expect(client.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "other"))).toEqual([]);
		expect(limits.result.current.data).toEqual([]);
		expect(client.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user"))).toBeUndefined();
	});

	it.each(["sign-out", "control-plane change", "unmount"])("does not recreate cleared readings after %s", async (change) => {
		let answer: (value: { agentAccountLimits: typeof reading[] }) => void = () => {};
		mocks.listAgentAccountLimits.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = cloudAgentAccountLimitsQueryKey("https://cloud.test", "user");
		client.setQueryData(key, [reading]);
		const actions = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		const refreshing = actions.result.current.refreshLimits();

		if (change === "unmount") {
			actions.unmount();
		} else {
			if (change === "sign-out") {
				mocks.userId = "";
				mocks.ready = false;
			} else {
				mocks.baseUrl = "https://other.test";
			}
			actions.rerender();
		}
		client.removeQueries({ queryKey: ["cloud-agent-accounts"] });
		answer({ agentAccountLimits: [reading] });
		await refreshing;
		expect(client.getQueryData(key)).toBeUndefined();
	});
});

describe("usage refresh scope", () => {
	const local = { id: "local", provider: "codex" };
	const cloudKey = cloudAgentAccountLimitsQueryKey("https://cloud.test", "user");

	function setup(cloud: boolean, cached = true) {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
		if (cached) {
			client.setQueryData(agentAccountsQueryKey, [local]);
			client.setQueryData(cloudKey, [reading]);
		}
		const hook = renderHook((isCloud: boolean) => {
			const accounts = useAgentAccounts(!isCloud);
			const limits = useCloudAgentAccountLimits(isCloud);
			const localActions = useAgentAccountActions();
			const cloudActions = useCloudAgentAccountActions();
			return {
				refresh: isCloud ? cloudActions.refreshLimits : localActions.refresh,
				afterLogin: isCloud ? cloudActions.refresh : () => localActions.verifyLogin("op"),
				data: isCloud ? limits.data : accounts.data,
			};
		}, { initialProps: cloud, wrapper: wrapper(client) });
		return { ...hook, client };
	}

	it.each(["add", "replace"])(`does not join a refresh started before an immediate setup token %s`, async (operation) => {
		const client = new QueryClient();
		const { result } = renderHook(() => useAgentAccountActions(), { wrapper: wrapper(client) });
		const old = Promise.withResolvers<unknown>();
		const saved = { id: "saved", provider: "claude", keyHint: "1234" };
		mocks.local.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ data: { accounts: [saved] } });
		mocks.login.mockResolvedValueOnce({ data: { account: saved } });
		const first = result.current.refresh();
		const request = { method: "setup_token" } as const;
		if (operation === "replace") await result.current.signInAgain(saved.id, request);
		else await result.current.startLogin("claude", request);
		const latest = result.current.refresh();
		old.resolve({ data: { accounts: [] } });
		await Promise.all([first, latest]);
		expect(client.getQueryData(agentAccountsQueryKey)).toEqual([saved]);
		expect(mocks.local).toHaveBeenCalledTimes(2);
	});

	it.each(["user", "server"])("keeps the active Cloud refresh when an old %s finishes a mutation", async (change) => {
		const client = new QueryClient();
		const { result, rerender } = renderHook(() => useCloudAgentAccountActions(), { wrapper: wrapper(client) });
		const previousLogin = result.current.refresh;
		if (change === "user") mocks.userId = "other";
		else mocks.baseUrl = "https://other.test";
		rerender();
		const key = cloudAgentAccountLimitsQueryKey(mocks.baseUrl, mocks.userId);
		client.setQueryData(key, []);
		const pending = Promise.withResolvers<unknown>();
		mocks.listAgentAccountLimits.mockReturnValueOnce(pending.promise);
		const manual = result.current.refreshLimits();
		await previousLogin();
		pending.resolve({ agentAccountLimits: [reading] });
		await manual;
		expect(client.getQueryData(key)).toEqual([reading]);
		expect(mocks.listAgentAccountLimits.mock.calls[0][1].signal.aborted).toBe(false);
	});

	for (const cloud of [false, true]) {
		const name = cloud ? "Cloud" : "Local";
		const key = cloud ? cloudKey : agentAccountsQueryKey;
		const request = cloud ? mocks.listAgentAccountLimits : mocks.local;
		const original = cloud ? [reading] : [local];
		const empty = cloud ? { agentAccountLimits: [] } : { data: { accounts: [] } };
		const previous = cloud ? { agentAccountLimits: [reading] } : { data: { accounts: [local] } };

		it.each(["invalidate", "poll"])(`orders a second ${name} %s during a manual refresh of invalidated data`, async (operation) => {
			const { result, client } = setup(cloud);
			const first = Promise.withResolvers<unknown>();
			const manual = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(first.promise).mockReturnValueOnce(manual.promise).mockResolvedValueOnce(empty);
			const filters = { queryKey: key, exact: true };
			const initial = client.invalidateQueries(filters);
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
			const refresh = result.current.refresh();
			const signal = request.mock.calls[1][1].signal;
			if (operation === "invalidate") await client.invalidateQueries(filters);
			else await client.refetchQueries(filters);
			expect(client.getQueryData(key)).toEqual([]);
			manual.resolve(previous);
			first.resolve(previous);
			await Promise.all([initial, refresh]);
			expect(client.getQueryData(key)).toEqual(operation === "invalidate" ? [] : original);
			expect(signal.aborted).toBe(operation === "invalidate");
		});

		it.each(["failure", "unmount"])(`leaves stale ${name} readings invalidated after manual refresh %s`, async (outcome) => {
			const { result, client, unmount } = setup(cloud);
			const pending = Promise.withResolvers<unknown>();
			await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
			request.mockReturnValueOnce(pending.promise);
			const refresh = result.current.refresh();
			if (outcome === "unmount") {
				unmount();
				expect(client.getQueryState(key)?.isInvalidated).toBe(true);
				pending.resolve(empty);
				await refresh;
			} else {
				pending.reject(new Error("offline"));
				await expect(refresh).rejects.toThrow("offline");
			}
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
			expect(client.getQueryData(key)).toEqual(original);
		});

		it(`supersedes a pending ${name} refresh on sign-in after a poll has failed`, async () => {
			const { result, client } = setup(cloud);
			const pending = Promise.withResolvers<unknown>();
			request.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(empty);
			await client.refetchQueries({ queryKey: key, exact: true });
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
			const refresh = result.current.refresh();
			const signal = request.mock.calls[1][1].signal;
			mocks.login.mockResolvedValueOnce({ data: { status: "complete" } });
			await result.current.afterLogin();
			expect(client.getQueryData(key)).toEqual([]);
			pending.resolve(previous);
			await refresh;
			expect(client.getQueryData(key)).toEqual([]);
			expect(signal.aborted).toBe(true);
		});

		it.each(["success", "failure"])(`keeps a late ${name} %s in its original scope`, async (outcome) => {
			const { result, rerender, client } = setup(cloud);
			const pending = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(pending.promise);
			const refresh = result.current.refresh();
			rerender(!cloud);
			const opposite = Promise.withResolvers<unknown>();
			(cloud ? mocks.local : mocks.listAgentAccountLimits).mockReturnValueOnce(opposite.promise);
			const active = result.current.refresh();
			if (outcome === "success") {
				pending.resolve(empty);
				await refresh;
			} else {
				pending.reject(new Error("provider offline"));
				await expect(refresh).rejects.toThrow("provider offline");
			}
			expect(result.current.data).toEqual(cloud ? [local] : [reading]);
			expect(client.getQueryState(cloud ? agentAccountsQueryKey : cloudKey)?.isInvalidated).toBe(false);
			opposite.resolve(cloud ? { data: { accounts: [] } } : { agentAccountLimits: [] });
			await active;
			await waitFor(() => expect(result.current.data).toEqual([]));
			rerender(cloud);
			expect(result.current.data).toEqual(outcome === "success" ? [] : original);
			if (outcome === "failure") {
				request.mockResolvedValueOnce(empty);
				await result.current.refresh();
				expect(client.getQueryData(key)).toEqual([]);
			}
		});

		it.each(["write", "invalidate"])(`keeps newer ${name} account changes on a quick round trip (%s)`, async (change) => {
			const { result, rerender, client } = setup(cloud);
			const pending = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(pending.promise).mockResolvedValue(empty);
			const refresh = result.current.refresh();
			rerender(!cloud);
			if (change === "write") client.setQueryData(key, []);
			else await client.invalidateQueries({ queryKey: key, exact: true });
			rerender(cloud);
			await waitFor(() => expect(result.current.data).toEqual([]));
			pending.resolve(previous);
			await refresh;
			expect(client.getQueryData(key)).toEqual([]);
		});

		it(`shares a pending ${name} refresh on a quick round trip`, async () => {
			const { result, rerender } = setup(cloud);
			const pending = Promise.withResolvers<unknown>();
			request.mockReturnValue(pending.promise);
			const first = result.current.refresh();
			rerender(!cloud);
			rerender(cloud);
			const second = result.current.refresh();
			pending.resolve(empty);
			await Promise.all([first, second]);
			expect(request).toHaveBeenCalledTimes(1);
			await waitFor(() => expect(result.current.data).toEqual([]));
		});

		it(`shares the ${name} read between views until its last caller leaves`, async () => {
			const client = new QueryClient();
			const mount = () => renderHook(() => {
				const localActions = useAgentAccountActions();
				const cloudActions = useCloudAgentAccountActions();
				return cloud ? cloudActions.refreshLimits : localActions.refresh;
			}, { wrapper: wrapper(client) });
			const page = mount();
			const settings = mount();
			const pending = Promise.withResolvers<unknown>();
			request.mockReturnValue(pending.promise);
			const both = Promise.all([page.result.current(), settings.result.current()]);
			const signal = request.mock.calls[0][1].signal;
			page.unmount();
			expect(signal.aborted).toBe(false);
			pending.resolve(empty);
			await both;
			expect(request).toHaveBeenCalledTimes(1);
			expect(client.getQueryData(key)).toEqual([]);
		});

		it.each(["poll first", "manual first", "manual first across environments"])(`keeps the ${name} refresh with an older poll (%s)`, async (order) => {
			const { result, client, rerender } = setup(cloud);
			const older = Promise.withResolvers<unknown>();
			const newer = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
			const poll = client.refetchQueries({ queryKey: key, exact: true });
			const signal = request.mock.calls[0][1].signal;
			const refresh = result.current.refresh();
			if (cloud) expect(request.mock.calls[0][0]).toBeUndefined();
			else expect(request.mock.calls[0][1].params.query).toEqual({ cached: true });
			if (order === "poll first") {
				older.resolve(previous);
				await poll;
			}
			if (order === "manual first across environments") rerender(!cloud);
			newer.resolve(empty);
			await refresh;
			if (order !== "poll first") older.resolve(previous);
			await poll;
			expect(client.getQueryData(key)).toEqual([]);
			if (order === "manual first across environments") {
				expect(result.current.data).toEqual(cloud ? [local] : [reading]);
				rerender(cloud);
			}
			await waitFor(() => expect(result.current.data).toEqual([]));
			expect(signal?.aborted).toBe(true);
			expect(request).toHaveBeenCalledTimes(2);
		});

		it(`preserves the first ${name} load if a simultaneous manual refresh fails`, async () => {
			const first = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("offline"));
			const { result, client } = setup(cloud, false);
			await expect(result.current.refresh()).rejects.toThrow("offline");
			expect(request.mock.calls[0][1].signal?.aborted).not.toBe(true);
			first.resolve(previous);
			await waitFor(() => expect(client.getQueryData(key)).toEqual(original));
			expect(request).toHaveBeenCalledTimes(2);
		});

		it.each(["success", "failure"])(`cancels the older ${name} poll when manual refresh starts and ignores its late %s`, async (outcome) => {
			const { result, client } = setup(cloud);
			const older = Promise.withResolvers<unknown>();
			const manual = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(older.promise).mockReturnValueOnce(manual.promise);
			const poll = client.refetchQueries({ queryKey: key, exact: true });
			const signal = request.mock.calls[0][1].signal;
			const refresh = result.current.refresh();
			const abortedAtStart = signal?.aborted;
			if (outcome === "success") older.resolve(empty);
			else older.reject(new Error("late poll"));
			await poll;
			const during = client.getQueryState(key);
			manual.reject(new Error("manual failed"));
			await expect(refresh).rejects.toThrow("manual failed");
			expect(during?.status).toBe("success");
			expect(during?.data).toEqual(original);
			expect(client.getQueryData(key)).toEqual(original);
			expect(abortedAtStart).toBe(true);
			request.mockResolvedValueOnce(empty);
			await result.current.refresh();
			expect(client.getQueryData(key)).toEqual([]);
			expect(request).toHaveBeenCalledTimes(3);
		});

		it.each(["success", "failure"])(`discards a ${name} poll started during a manual refresh even if it ignores abort with late %s`, async (outcome) => {
			const { result, client } = setup(cloud);
			const manual = Promise.withResolvers<unknown>();
			const pollReply = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(manual.promise).mockReturnValueOnce(pollReply.promise);
			const refresh = result.current.refresh();
			const poll = client.refetchQueries({ queryKey: key, exact: true });
			const signal = request.mock.calls[1][1].signal;
			manual.resolve(empty);
			await refresh;
			if (outcome === "success") pollReply.resolve(previous);
			else pollReply.reject(new Error("late poll"));
			await poll;
			expect(client.getQueryData(key)).toEqual([]);
			expect(client.getQueryState(key)?.status).toBe("success");
			expect(signal?.aborted).toBe(true);
			expect(request).toHaveBeenCalledTimes(2);
		});

		it.each(["success", "failure"])(`discards stale ${name} %s after changing identity and returning`, async (outcome) => {
			const client = new QueryClient();
			const { result, rerender } = renderHook((id: string) => {
				mocks.userId = id;
				const localActions = useAgentAccountActions(id === "user" ? undefined : id);
				const cloudActions = useCloudAgentAccountActions();
				return cloud ? cloudActions.refreshLimits : localActions.refresh;
			}, { initialProps: "user", wrapper: wrapper(client) });
			const old = Promise.withResolvers<unknown>();
			request.mockReturnValueOnce(old.promise).mockResolvedValueOnce(empty);
			const stale = result.current();
			const signal = request.mock.calls[0][1].signal;
			rerender("other");
			expect(signal.aborted).toBe(true);
			rerender("user");
			await result.current();
			if (outcome === "success") old.resolve(previous);
			else old.reject(new Error("late"));
			await stale;
			expect(client.getQueryData(key)).toEqual([]);
		});
	}
});
