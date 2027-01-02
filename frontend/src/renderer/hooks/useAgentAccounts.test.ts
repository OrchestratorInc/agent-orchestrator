import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { act, createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentAccountLabel, agentAccountName, agentAccountProviderFor, agentAccountProviderHarness, agentAccountProviderNames, agentAccountsQueryKeyFor, oneRowPerLogin, useAgentAccountActions, useAgentAccounts, useSessionAgentAccounts, withoutSameLogins } from "./useAgentAccounts";

import { agentReadiness } from "../test/agent-readiness-fixtures";
import { agentReadinessQueryKeyForHost } from "./useAgentReadinessQuery";

const { GET, POST, DELETE, ensure } = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), DELETE: vi.fn(), ensure: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: () => ({ GET, POST, DELETE }), clientForHost: () => ({ POST: ensure }) }));
vi.mock("../lib/api-client", () => ({ apiClient: { POST: ensure } }));

afterEach(() => vi.useRealTimers());

describe("agentAccountProviderFor", () => {
	it("names the account provider of each harness with accounts", () => {
		expect(agentAccountProviderFor("claude-code")).toBe("claude");
		expect(agentAccountProviderFor("codex")).toBe("codex");
		expect(agentAccountProviderFor("agy")).toBe("agy");
		expect(agentAccountProviderFor("gemini")).toBeNull();
	});

	it("leaves out a device-only provider, whose own login is the only one it has", () => {
		expect(agentAccountProviderFor("opencode")).toBeNull();
	});
});

describe("agentAccountProviderHarness", () => {
	it("is the harness each provider's accounts sign in, the inverse of agentAccountProviderFor", () => {
		expect(agentAccountProviderHarness).toEqual({ claude: "claude-code", codex: "codex", agy: "agy", opencode: "opencode", grok: "grok" });
		for (const [provider, harness] of Object.entries(agentAccountProviderHarness)) {
			expect(agentAccountProviderFor(harness)).toBe(provider === "opencode" || provider === "grok" ? null : provider);
		}
	});
});

describe("agentAccountProviderNames", () => {
	it("names each provider as people know it", () => {
		expect(agentAccountProviderNames).toEqual({ claude: "Claude Code", codex: "Codex", agy: "AGY", opencode: "OpenCode", grok: "Grok" });
	});
});

const cli = { id: "device-claude", sameLoginAs: "acct-a" };
const a = { id: "acct-a" };
const b = { id: "acct-b" };
const ids = (accounts: { id: string }[]) => accounts.map((account) => account.id);

describe("withoutSameLogins", () => {
	it("lists the CLI's login once, as the saved account signed in as it", () => {
		expect(ids(withoutSameLogins([cli, a, b]))).toEqual(["acct-a", "acct-b"]);
	});

	it("keeps the CLI's login when it is no saved account's", () => {
		expect(ids(withoutSameLogins([{ id: "device-claude" }, a, b]))).toEqual(["device-claude", "acct-a", "acct-b"]);
	});

	it("keeps the CLI's login when the account it names is not listed", () => {
		expect(ids(withoutSameLogins([cli, b]))).toEqual(["device-claude", "acct-b"]);
	});

	it("keeps the CLI's login when it is the kept account, and its saved twin too", () => {
		expect(ids(withoutSameLogins([cli, a, b], "device-claude"))).toEqual(["device-claude", "acct-a", "acct-b"]);
		expect(ids(withoutSameLogins([cli, a, b], "acct-a"))).toEqual(["acct-a", "acct-b"]);
	});
});

describe("oneRowPerLogin", () => {
	it("lists a login once whichever of its two accounts is kept", () => {
		expect(ids(oneRowPerLogin([cli, a, b], "device-claude"))).toEqual(["device-claude", "acct-b"]);
		expect(ids(oneRowPerLogin([cli, a, b], "acct-a"))).toEqual(["acct-a", "acct-b"]);
		expect(ids(oneRowPerLogin([cli, a, b]))).toEqual(["acct-a", "acct-b"]);
	});
});

describe("agentAccountLabel", () => {
	const t = (key: string, options?: { provider: string }) => key === "settings.agentAccounts.cliLoginOf" ? `${options?.provider} CLI login` : key;
	const acme = { id: "acct-a", provider: "claude" as const, device: false, email: "a@example.com", orgName: "Acme" };
	const personal = { id: "acct-p", provider: "claude" as const, device: false, email: "A@example.com", orgName: "Personal" };
	const device = { id: "device-claude", provider: "claude" as const, device: true, email: "a@example.com", orgName: "Acme" };
	const other = { id: "acct-b", provider: "claude" as const, device: false, email: "b@example.com", orgName: "Acme" };

	it("is the email when no other listed account shares it", () => {
		expect(agentAccountLabel(acme, [acme, other], t)).toBe("a@example.com");
	});

	it("adds the organization when the same email is in another organization", () => {
		expect(agentAccountLabel(acme, [acme, personal], t)).toBe("a@example.com · Acme");
		expect(agentAccountLabel(personal, [acme, personal], t)).toBe("A@example.com · Personal");
	});

	it("marks the CLI's login when the organization does not tell them apart", () => {
		expect(agentAccountLabel(device, [device, acme], t)).toBe("a@example.com · Claude Code CLI login");
		expect(agentAccountLabel(acme, [device, acme], t)).toBe("a@example.com");
		expect(agentAccountLabel({ ...device, orgName: undefined }, [device, { ...acme, orgName: undefined }], t)).toBe("a@example.com · Claude Code CLI login");
	});

	it("keeps the CLI's tag, not its organization, beside a same-email account whose organization is unknown", () => {
		const cli = { ...device, orgId: "de6f970e-1", orgName: "a@example.com's Organization" };
		const signedOut = { id: "acct-s", provider: "claude" as const, device: false, email: "a@example.com", signedIn: false };
		expect(agentAccountLabel(cli, [cli, signedOut], t)).toBe("a@example.com · Claude Code CLI login");
		expect(agentAccountLabel(signedOut, [cli, signedOut], t)).toBe("a@example.com");
	});

	it("tells a CLI login with no organization from a signed-out saved account of its email", () => {
		// Signed out, so the daemon does not link the two, and both rows are listed.
		const saved = { id: "acct-0", provider: "claude" as const, device: false, email: "b@example.com", orgId: "0a1b2c3d-1111-4111-8111-111111111111", orgName: "Acme", signedIn: false };
		const cli = { id: "device-claude", provider: "claude" as const, device: true, email: "b@example.com", signedIn: false };
		const rows = oneRowPerLogin([saved, cli]);
		expect(rows.map((row) => agentAccountLabel(row, rows, t))).toEqual(["b@example.com · Acme", "b@example.com · Claude Code CLI login"]);
	});

	it("tells the CLI login from the other organization's account of its email", () => {
		// The daemon links the CLI login to the first same-email account (Acme), so it lists beside Gamma.
		const acmeAccount = { id: "acct-0", provider: "claude" as const, device: false, email: "a@example.com", orgId: "0a1b2c3d-1111-4111-8111-111111111111", orgName: "Acme", signedIn: true };
		const gamma = { id: "acct-1", provider: "claude" as const, device: false, email: "A@Example.com", orgName: "Gamma", signedIn: true };
		const cli = { id: "device-claude", provider: "claude" as const, device: true, email: "A@Example.com", signedIn: true, sameLoginAs: "acct-0" };
		const rows = oneRowPerLogin([acmeAccount, gamma, cli], "device-claude");
		expect(rows.map((row) => agentAccountLabel(row, rows, t))).toEqual(["A@Example.com · Gamma", "A@Example.com · Claude Code CLI login"]);
	});

	it("adds the organization ID when names cannot tell organizations apart", () => {
		const one = { ...acme, orgId: "1a2b3c4d-0000-4000-8000-000000000001" };
		const two = { ...acme, id: "acct-2", orgId: "9f8e7d6c-0000-4000-8000-000000000002" };
		expect(agentAccountLabel(one, [one, two], t)).toBe("a@example.com · Acme · 1a2b3c4d");
		expect(agentAccountLabel(two, [one, two], t)).toBe("a@example.com · Acme · 9f8e7d6c");
		const unnamedOne = { ...one, orgName: undefined };
		const unnamedTwo = { ...two, orgName: undefined };
		expect(agentAccountLabel(unnamedOne, [unnamedOne, unnamedTwo], t)).toBe("a@example.com · 1a2b3c4d");
		expect(agentAccountLabel(unnamedTwo, [unnamedOne, unnamedTwo], t)).toBe("a@example.com · 9f8e7d6c");
	});

	it("gives every same-email account a distinct label", () => {
		const one = { ...acme, orgId: "aaaaaaaa-1" };
		const cli = { ...device, orgId: "aaaaaaaa-1" };
		const two = { ...acme, id: "acct-2", orgId: "bbbbbbbb-2" };
		const peers = [cli, one, two];
		const labels = peers.map((account) => agentAccountLabel(account, peers, t));
		expect(labels).toEqual(["a@example.com · Acme · aaaaaaaa · Claude Code CLI login", "a@example.com · Acme · aaaaaaaa", "a@example.com · Acme · bbbbbbbb"]);
		expect(new Set(labels).size).toBe(3);
	});
});

describe("agentAccountName", () => {
	const t = (key: string, options?: { provider: string }) => key === "settings.agentAccounts.cliLoginOf" ? `${options?.provider} CLI login` : key === "settings.agentAccounts.oauthToken" ? "OAuth token" : key;

	it("is the email when there is one", () => {
		expect(agentAccountName({ provider: "claude", email: "a@example.com", signedIn: false }, t)).toBe("a@example.com");
	});

	it("is an OAuth token only for a signed-in Claude login that reports no email", () => {
		expect(agentAccountName({ provider: "claude", signedIn: true }, t)).toBe("OAuth token");
	});

	it("is the CLI login when signed out with no email", () => {
		expect(agentAccountName({ provider: "claude", signedIn: false }, t)).toBe("Claude Code CLI login");
		expect(agentAccountName({ provider: "codex", signedIn: false }, t)).toBe("Codex CLI login");
	});
});

describe("useAgentAccounts", () => {
	it("asks again soon only while the daemon replaces an old reading", async () => {
		vi.useFakeTimers();
		const account = { id: "device-claude", provider: "claude" };
		GET.mockResolvedValueOnce({ data: { accounts: [{ ...account, refreshing: true }] } }).mockResolvedValue({ data: { accounts: [account] } });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useAgentAccounts(), {
			wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
		});
		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(result.current.data?.[0]?.refreshing).toBe(true);
		await act(() => vi.advanceTimersByTimeAsync(2_100));
		expect(result.current.data?.[0]?.refreshing).toBeUndefined();
		await act(() => vi.advanceTimersByTimeAsync(50_000));
		expect(GET).toHaveBeenCalledTimes(2);
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		expect(GET).toHaveBeenCalledTimes(3);
	});
});

function accountView(client: QueryClient, hostId?: string) {
	return renderHook(() => ({ accounts: useAgentAccounts(true, hostId), actions: useAgentAccountActions(hostId) }), {
		wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
	});
}

it.each([undefined, "box"])("keeps a default change ahead of an old poll and updates only its host's login (%s)", async (hostId) => {
	const old = Promise.withResolvers<unknown>();
	GET.mockReset().mockReturnValueOnce(old.promise);
	const saved = { id: "saved", provider: "codex", default: true };
	POST.mockResolvedValueOnce({ data: { accounts: [saved] } });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = agentReadinessQueryKeyForHost(hostId);
	const other = agentReadinessQueryKeyForHost(hostId ? undefined : "box");
	const before = agentReadiness("codex", "Codex", { authentication: "unauthorized" });
	const after = agentReadiness("codex", "Codex");
	const untouched = agentReadiness("agy");
	client.setQueryData(key, { agents: [untouched, before] });
	client.setQueryData(other, { agents: [before] });
	ensure.mockReset().mockResolvedValueOnce({ data: { agents: [after] } });
	const { result } = accountView(client, hostId);
	const signal = GET.mock.calls[0][1].signal;
	await act(async () => {
		await result.current.actions.makeDefault(saved.id);
		old.resolve({ data: { accounts: [] } });
	});
	await waitFor(() => expect(client.getQueryData(agentAccountsQueryKeyFor(hostId))).toEqual([saved]));
	expect(signal.aborted).toBe(true);
	expect(client.getQueryData(key)).toEqual({ agents: [untouched, after] });
	expect(client.getQueryData(other)).toEqual({ agents: [before] });
	expect(GET).toHaveBeenCalledTimes(1);
	expect(ensure).toHaveBeenCalledExactlyOnceWith("/api/v1/agents/readiness/ensure", { body: { purpose: "display", agentIds: ["codex"] } });
});

it.each([undefined, "box"])("rereads bindings only on the host that removed a login (%s)", async (hostId) => {
	const old = Promise.withResolvers<unknown>();
	GET.mockReset().mockReturnValueOnce(old.promise).mockResolvedValue({ data: { codex: "default" } });
	DELETE.mockResolvedValueOnce({ data: { accounts: [] } });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	const other = [...agentAccountsQueryKeyFor(hostId ? undefined : "box"), "session", "same"];
	client.setQueryData(other, { codex: "saved" });
	const { result } = renderHook(() => ({
		actions: useAgentAccountActions(hostId),
		binding: useSessionAgentAccounts("same", hostId),
	}), {
		wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
	});
	const signal = GET.mock.calls[0][1].signal;
	await act(async () => {
		await result.current.actions.remove("saved");
		old.resolve({ data: { codex: "saved" } });
	});
	expect(signal.aborted).toBe(true);
	await waitFor(() => expect(result.current.binding.data).toEqual({ codex: "default" }));
	expect(GET).toHaveBeenCalledTimes(2);
	expect(client.getQueryState(other)?.isInvalidated).toBe(false);
});

it("keeps a late forced account refresh from restoring the login before a default change", async () => {
	const old = Promise.withResolvers<unknown>();
	const before = { id: "a", provider: "claude", default: true };
	const after = { ...before, id: "b" };
	GET.mockReset().mockResolvedValueOnce({ data: { accounts: [before] } }).mockReturnValueOnce(old.promise);
	POST.mockResolvedValueOnce({ data: { accounts: [after] } });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = accountView(client);
	await waitFor(() => expect(result.current.accounts.data).toEqual([before]));
	const refresh = result.current.actions.refresh();
	await waitFor(() => expect(GET).toHaveBeenCalledTimes(2));
	await act(async () => {
		await result.current.actions.makeDefault(after.id);
		old.resolve({ data: { accounts: [before] } });
		await refresh;
	});
	expect(client.getQueryData(agentAccountsQueryKeyFor())).toEqual([after]);
});

it("keeps independent readiness results across providers when they arrive in reverse order", async () => {
	const first = Promise.withResolvers<unknown>();
	const accounts = [{ id: "a", provider: "codex" }, { id: "b", provider: "claude" }];
	GET.mockReset().mockResolvedValue({ data: { accounts } });
	POST.mockReset().mockResolvedValue({ data: { accounts } });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = agentReadinessQueryKeyForHost();
	const codex = agentReadiness("codex");
	const claude = agentReadiness("claude-code");
	client.setQueryData(key, { agents: [codex, claude].map(({ id }) => agentReadiness(id, id, { authentication: "unauthorized" })) });
	ensure.mockReset().mockReturnValueOnce(first.promise).mockResolvedValueOnce({ data: { agents: [claude] } });
	const { result } = accountView(client);
	await waitFor(() => expect(result.current.accounts.data).toEqual(accounts));
	await act(async () => {
		await result.current.actions.makeDefault("a");
		await result.current.actions.makeDefault("b");
	});
	await act(async () => first.resolve({ data: { agents: [codex] } }));
	expect(client.getQueryData(key)).toEqual({ agents: [claude, codex] });
	expect(ensure).toHaveBeenCalledTimes(2);
});

it("keeps a sign-out written during a default login check", async () => {
	const old = Promise.withResolvers<unknown>();
	const saved = { id: "saved", provider: "codex" };
	GET.mockReset().mockResolvedValue({ data: { accounts: [saved] } });
	POST.mockReset().mockResolvedValue({ data: { accounts: [{ ...saved, default: true }] } });
	ensure.mockReset().mockReturnValueOnce(old.promise);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = agentReadinessQueryKeyForHost();
	const signedIn = agentReadiness("codex", "Codex");
	const signedOut = agentReadiness("codex", "Codex", { authentication: "unauthorized" });
	client.setQueryData(key, { agents: [signedIn] });
	const { result } = accountView(client);
	await waitFor(() => expect(result.current.accounts.data).toEqual([saved]));
	await act(async () => result.current.actions.makeDefault(saved.id));
	expect(ensure).toHaveBeenCalledOnce();
	client.setQueryData(key, { agents: [signedOut] });
	await act(async () => old.resolve({ data: { agents: [signedIn] } }));
	expect(client.getQueryData(key)).toEqual({ agents: [signedOut] });
});

it("keeps the latest login after quick A-B-A changes and a late readiness result", async () => {
	const first = Promise.withResolvers<unknown>();
	const a = { id: "a", provider: "codex", default: true };
	const b = { ...a, id: "b" };
	GET.mockReset().mockResolvedValue({ data: { accounts: [a] } });
	POST.mockReset().mockResolvedValueOnce({ data: { accounts: [b] } }).mockResolvedValueOnce({ data: { accounts: [a] } });
	const before = agentReadiness("codex", "Codex", { authentication: "unauthorized" });
	const after = agentReadiness("codex", "Codex");
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = agentReadinessQueryKeyForHost();
	client.setQueryData(key, { agents: [before] });
	ensure.mockReset().mockReturnValueOnce(first.promise).mockResolvedValueOnce({ data: { agents: [after] } });
	const { result } = accountView(client);
	await waitFor(() => expect(result.current.accounts.data).toEqual([a]));
	await act(async () => {
		await result.current.actions.makeDefault(b.id);
		await result.current.actions.makeDefault(a.id);
	});
	expect(client.getQueryData(key)).toEqual({ agents: [after] });
	await act(async () => first.resolve({ data: { agents: [before] } }));
	expect(client.getQueryData(key)).toEqual({ agents: [after] });
	expect(client.getQueryData(agentAccountsQueryKeyFor())).toEqual([a]);
	expect(GET).toHaveBeenCalledTimes(1);
});
