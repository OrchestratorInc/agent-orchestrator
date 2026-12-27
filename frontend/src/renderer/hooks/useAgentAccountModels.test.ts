import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { readCachedAgentModels } from "../lib/agent-model-cache";
import { agentAccountsQueryKeyFor, useAgentAccountActions, useAgentAccounts } from "./useAgentAccounts";
import { agentModelsQueryKey, refreshAgentModels } from "./useAgentModelsQuery";

const GET = vi.hoisted(() => vi.fn());
const POST = vi.hoisted(() => vi.fn());
const PUT = vi.hoisted(() => vi.fn());
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: () => ({ GET, POST, PUT }), clientForHost: () => ({ POST }) }));
vi.mock("../lib/api-client", () => ({ apiClient: { POST } }));

const catalog = (id: string) => ({ data: { agentId: "codex", models: [{ id, label: id }], selectionMode: "catalog", source: "cli", stale: false, fetchedAt: "", allowCustom: false, customModelEntry: "none" } });

it.each(["makeDefault", "replaceApiKey", "startLogin", "signInAgain", "verifyLogin"] as const)("retires a delayed model refresh after %s", async (action) => {
	const client = new QueryClient();
	const host = "box-a";
	const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
	const view = renderHook(() => useAgentAccountActions(host), { wrapper });
	const old = Promise.withResolvers<unknown>();
	const saved = { id: "b", provider: "codex", default: true };
	const account = { data: { accounts: [saved] } };
	POST.mockReset().mockReturnValueOnce(old.promise);
	if (action === "makeDefault") POST.mockResolvedValueOnce(account);
	else if (action === "replaceApiKey") PUT.mockResolvedValueOnce(account);
	else POST.mockResolvedValueOnce({ data: { provider: "codex", account: saved, status: "complete" } });
	POST.mockResolvedValueOnce(catalog("B"));
	const key = agentModelsQueryKey("codex", "", host);
	const load = async () => client.setQueryData(key, await refreshAgentModels("codex", "", host));
	const first = Promise.allSettled([load()]);
	if (action === "makeDefault") await view.result.current.makeDefault("b");
	else if (action === "replaceApiKey") await view.result.current.replaceApiKey("b", "fixture");
	else if (action === "startLogin") await view.result.current.startLogin("codex");
	else if (action === "signInAgain") await view.result.current.signInAgain("b");
	else await view.result.current.verifyLogin("op");
	const second = load();
	expect(POST).toHaveBeenCalledTimes(action === "replaceApiKey" ? 2 : 3);
	old.resolve(catalog("A"));
	await second;
	expect((await first)[0]).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
	expect(client.getQueryData(key)).toMatchObject(catalog("B").data);
	expect(readCachedAgentModels("codex", "", host)).toMatchObject(catalog("B").data);
	view.unmount();
	client.clear();
	window.localStorage.clear();
});

it("keeps an active model refresh when adding a secondary key without a cached account list", async () => {
	const client = new QueryClient();
	const view = renderHook(() => useAgentAccountActions(), {
		wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
	});
	const accounts = [
		{ id: "existing", provider: "claude", default: true },
		{ id: "secondary", provider: "claude", default: false, kind: "api_key" },
	];
	const pending = Promise.withResolvers<unknown>();
	POST.mockReset().mockImplementation((path) => path === "/api/v1/agents/accounts/api-keys"
		? Promise.resolve({ data: { accounts } }) : pending.promise);
	const refresh = refreshAgentModels("claude-code", "");
	await view.result.current.addApiKey("claude", "Secondary", "fixture");
	const joined = refreshAgentModels("claude-code", "");
	pending.resolve({ data: { ...catalog("current").data, agentId: "claude-code" } });
	await Promise.all([refresh, joined]);
	expect(POST).toHaveBeenCalledTimes(2);
	expect(client.getQueryData(agentAccountsQueryKeyFor())).toEqual(accounts);
	expect(readCachedAgentModels("claude-code", "")?.models[0]?.id).toBe("current");
	view.unmount();
	client.clear();
	window.localStorage.clear();
});

it("retires the old default before a concurrent account poll finishes reloading", async () => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const old = Promise.withResolvers<unknown>();
	const mutation = Promise.withResolvers<unknown>();
	const reload = Promise.withResolvers<unknown>();
	const accounts = (id: string) => ({ data: { accounts: [{ id, provider: "codex", default: true }] } });
	GET.mockReset().mockResolvedValueOnce(accounts("a")).mockReturnValueOnce(reload.promise);
	POST.mockReset().mockReturnValueOnce(old.promise).mockReturnValueOnce(mutation.promise).mockResolvedValueOnce(catalog("B"));
	const view = renderHook(() => ({ accounts: useAgentAccounts(), actions: useAgentAccountActions() }), {
		wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
	});
	const key = agentModelsQueryKey("codex", "");
	const load = async () => client.setQueryData(key, await refreshAgentModels("codex", ""));
	const first = Promise.allSettled([load()]);
	const change = view.result.current.actions.makeDefault("b");
	await waitFor(() => expect(view.result.current.accounts.data?.[0]?.id).toBe("a"));
	mutation.resolve(accounts("b"));
	await waitFor(() => expect(GET).toHaveBeenCalledTimes(2));
	const next = load();
	expect(POST).toHaveBeenCalledTimes(3);
	await next;
	old.resolve(catalog("A"));
	await act(async () => {
		reload.resolve(accounts("b"));
		await change;
	});
	expect((await first)[0]).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
	expect(client.getQueryData(key)).toMatchObject(catalog("B").data);
	expect(readCachedAgentModels("codex", "")).toMatchObject(catalog("B").data);
	view.unmount();
	client.clear();
	window.localStorage.clear();
});
