import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, useState, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProviderConnections } from "./useProviderConnections";
import type { CloudCpAgentAccount } from "../lib/cloud-cp";
import { isCloudSubscriptionAccount, useCloudAgentAccounts, useCloudSessionAgentAccount, useCloudAgentAccountActions } from "./useCloudAgentAccounts";

type CredentialType = CloudCpAgentAccount["credentialType"];

const subscriptions: CredentialType[] = ["oauth_token", "auth_json", "access_token", "google_oauth"];
const keys: CredentialType[] = ["api_key", "anthropic_api_key", "openai_api_key", "openrouter_api_key", "opencode_api_key"];

describe("isCloudSubscriptionAccount", () => {
	it.each(subscriptions)("counts a %s login as a subscription", (credentialType) => {
		expect(isCloudSubscriptionAccount({ credentialType })).toBe(true);
	});

	it.each(keys)("does not count a %s as a subscription", (credentialType) => {
		expect(isCloudSubscriptionAccount({ credentialType })).toBe(false);
	});
});

const cloud = vi.hoisted(() => ({
	baseUrl: "https://a.example.test", userId: "first", ready: true,
	client: { listAgentAccounts: vi.fn(), listUserProviderConnections: vi.fn(), getSessionAgentAccount: vi.fn(), makeAgentAccountDefault: vi.fn() },
}));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => cloud }));

beforeEach(() => {
	cloud.ready = true;
	cloud.userId = "first";
	cloud.baseUrl = "https://a.example.test";
	for (const mock of Object.values(cloud.client)) mock.mockReset();
});

function Wrapper({ children }: { children: ReactNode }) {
	const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	return createElement(QueryClientProvider, { client }, children);
}

function useLoginState(org: string) {
	const accounts = useCloudAgentAccounts();
	const providers = useProviderConnections();
	const binding = useCloudSessionAgentAccount(org, "session");
	return [accounts.data?.[0]?.id, providers.data?.[0]?.id, binding.data?.accountId];
}

it("isolates accounts, connections and session selections on direct user and server changes and sign-out", async () => {
	const identity = () => cloud.baseUrl + cloud.userId;
	cloud.client.listAgentAccounts.mockImplementation(async () => ({ agentAccounts: [{ id: identity() }] }));
	cloud.client.listUserProviderConnections.mockImplementation(async () => ({ providerConnections: [{ id: identity() }] }));
	cloud.client.getSessionAgentAccount.mockImplementation(async (org: string) => ({ accountId: identity() + org }));
	const { result, rerender } = renderHook(useLoginState, { wrapper: Wrapper, initialProps: "org" });
	const loaded = (org: string) => waitFor(() => expect(result.current).toEqual([identity(), identity(), identity() + org]));
	await loaded("org");
	cloud.userId = "second";
	rerender("org");
	expect(result.current).toEqual([undefined, undefined, undefined]);
	await loaded("org");
	cloud.baseUrl = "https://b.example.test";
	rerender("org");
	expect(result.current).toEqual([undefined, undefined, undefined]);
	await loaded("org");
	rerender("other-org");
	expect(result.current[2]).toBeUndefined();
	await loaded("other-org");
	cloud.ready = false;
	cloud.userId = "";
	rerender("other-org");
	expect(result.current).toEqual([undefined, undefined, undefined]);
});

it("rejects late login reads after a Cloud user round trip even when the original keys are reused", async () => {
	const old = Promise.withResolvers<void>();
	const reads = [cloud.client.listAgentAccounts, cloud.client.listUserProviderConnections, cloud.client.getSessionAgentAccount];
	cloud.client.listAgentAccounts.mockImplementationOnce(async () => {
		await old.promise;
		return { agentAccounts: [{ id: "obsolete" }] };
	}).mockImplementation(async () => ({ agentAccounts: [{ id: cloud.userId }] }));
	cloud.client.listUserProviderConnections.mockImplementationOnce(async () => {
		await old.promise;
		return { providerConnections: [{ id: "obsolete" }] };
	}).mockImplementation(async () => ({ providerConnections: [{ id: cloud.userId }] }));
	cloud.client.getSessionAgentAccount.mockImplementationOnce(async () => {
		await old.promise;
		return { accountId: "obsolete" };
	}).mockImplementation(async () => ({ accountId: cloud.userId }));
	const { result, rerender } = renderHook(() => useLoginState("org"), { wrapper: Wrapper });
	await waitFor(() => expect(reads.every((read) => read.mock.calls.length === 1)).toBe(true));
	const signals = reads.map((read) => read.mock.calls[0].at(-1).signal);
	cloud.userId = "second";
	rerender();
	await waitFor(() => expect(result.current).toEqual(["second", "second", "second"]));
	expect(signals.every((signal) => signal.aborted)).toBe(true);
	cloud.userId = "first";
	rerender();
	expect(result.current).toEqual([undefined, undefined, undefined]);
	await waitFor(() => expect(result.current).toEqual(["first", "first", "first"]));
	await act(async () => old.resolve());
	expect(result.current).toEqual(["first", "first", "first"]);
	for (const read of reads) expect(read).toHaveBeenCalledTimes(3);
});

it("clears the previous provider on a failed post-mutation refresh and rejects its late response before recovery", async () => {
	const old = Promise.withResolvers<unknown>();
	const read = cloud.client.listUserProviderConnections;
	read.mockResolvedValueOnce({ providerConnections: [{ id: "original" }] })
		.mockReturnValueOnce(old.promise)
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValue({ providerConnections: [{ id: "replacement" }] });
	const { result } = renderHook(() => ({ providers: useProviderConnections(), actions: useCloudAgentAccountActions() }), { wrapper: Wrapper });
	await waitFor(() => expect(result.current.providers.data?.[0]?.id).toBe("original"));
	expect(result.current.providers.isError).toBe(false);
	const previous = result.current.providers.refetch();
	await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
	await act(async () => result.current.actions.makeDefault("replacement"));
	await waitFor(() => expect(result.current.providers.isError).toBe(true));
	expect(result.current.providers.data).toBeUndefined();
	expect(read.mock.calls[1][0].signal.aborted).toBe(true);
	await act(async () => {
		old.resolve({ providerConnections: [{ id: "old" }] });
		await previous;
	});
	expect(result.current.providers.data).toBeUndefined();
	await act(async () => { await result.current.providers.refetch(); });
	await waitFor(() => expect(result.current.providers.data?.[0]?.id).toBe("replacement"));
	expect(read).toHaveBeenCalledTimes(4);
});

it("replaces initial reads started before a default change even if they finish last", async () => {
	const old = Promise.withResolvers<void>();
	cloud.client.listAgentAccounts.mockImplementationOnce(async () => { await old.promise; return { agentAccounts: [{ id: "old" }] }; })
		.mockResolvedValue({ agentAccounts: [{ id: "new" }] });
	cloud.client.listUserProviderConnections.mockImplementationOnce(async () => { await old.promise; return { providerConnections: [{ id: "old" }] }; })
		.mockResolvedValue({ providerConnections: [{ id: "new" }] });
	cloud.client.getSessionAgentAccount.mockResolvedValue({ accountId: "bound" });
	const { result } = renderHook(() => ({ state: useLoginState("org"), actions: useCloudAgentAccountActions() }), { wrapper: Wrapper });
	const change = result.current.actions.makeDefault("new");
	await act(async () => {
		await Promise.resolve();
		old.resolve();
		await change;
	});
	await waitFor(() => expect(result.current.state).toEqual(["new", "new", "bound"]));
});

it("rereads fresh Cloud login state once on reconnect and recovers after failure", async () => {
	const offline = new Error("offline");
	cloud.client.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [{ id: "before" }] })
		.mockRejectedValueOnce(offline).mockResolvedValue({ agentAccounts: [{ id: "after" }] });
	cloud.client.listUserProviderConnections.mockResolvedValueOnce({ providerConnections: [{ id: "before" }] })
		.mockRejectedValueOnce(offline).mockResolvedValue({ providerConnections: [{ id: "after" }] });
	cloud.client.getSessionAgentAccount.mockResolvedValueOnce({ accountId: "before" })
		.mockRejectedValueOnce(offline).mockResolvedValue({ accountId: "after" });
	const { result } = renderHook(() => {
		const accounts = useCloudAgentAccounts();
		const providers = useProviderConnections();
		const binding = useCloudSessionAgentAccount("org", "session");
		return { data: [accounts.data?.[0]?.id, providers.data?.[0]?.id, binding.data?.accountId], failed: [accounts, providers, binding].every((q) => q.isError) };
	}, { wrapper: Wrapper });
	const reconnect = () => act(async () => {
		onlineManager.setOnline(false);
		onlineManager.setOnline(true);
	});
	await waitFor(() => expect(result.current.data).toEqual(["before", "before", "before"]));
	await reconnect();
	await waitFor(() => expect(result.current.failed).toBe(true));
	expect(result.current.data).toEqual(["before", "before", "before"]);
	await reconnect();
	await waitFor(() => expect(result.current.data).toEqual(["after", "after", "after"]));
	expect(cloud.client.listAgentAccounts).toHaveBeenCalledTimes(3);
	expect(cloud.client.listUserProviderConnections).toHaveBeenCalledTimes(3);
	expect(cloud.client.getSessionAgentAccount).toHaveBeenCalledTimes(3);
});

it("keeps a late Cloud default change from restarting the next user’s account reads", async () => {
	const saved = Promise.withResolvers<void>();
	cloud.client.makeAgentAccountDefault.mockReturnValueOnce(saved.promise);
	cloud.client.listAgentAccounts.mockImplementation(async () => ({ agentAccounts: [{ id: cloud.userId }] }));
	cloud.client.listUserProviderConnections.mockImplementation(async () => ({ providerConnections: [{ id: cloud.userId }] }));
	cloud.client.getSessionAgentAccount.mockImplementation(async () => ({ accountId: cloud.userId }));
	const { result, rerender } = renderHook(() => ({ state: useLoginState("org"), actions: useCloudAgentAccountActions() }), { wrapper: Wrapper });
	await waitFor(() => expect(result.current.state).toEqual(["first", "first", "first"]));
	const change = result.current.actions.makeDefault("account");
	cloud.userId = "second";
	rerender();
	await waitFor(() => expect(result.current.state).toEqual(["second", "second", "second"]));
	await act(async () => { saved.resolve(); await change; });
	expect(result.current.state).toEqual(["second", "second", "second"]);
	for (const read of [cloud.client.listAgentAccounts, cloud.client.listUserProviderConnections, cloud.client.getSessionAgentAccount]) {
		expect(read).toHaveBeenCalledTimes(2);
	}
});
