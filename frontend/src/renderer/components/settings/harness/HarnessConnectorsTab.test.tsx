import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../ui/tooltip";
import { HarnessConnectorsTab } from "./HarnessConnectorsTab";

const h = vi.hoisted(() => ({
	accounts: [] as Array<Record<string, unknown>>,
	accountsError: undefined as Error | undefined,
	refetchAccounts: vi.fn(),
	fetchConnectors: vi.fn(),
	openWindow: vi.fn(async (_provider: string, _page?: string) => undefined),
	closedListeners: new Set<(provider: "claude" | "codex") => void>(),
}));

vi.mock("../../../hooks/useAgentAccounts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../hooks/useAgentAccounts")>()),
	useAgentAccounts: () => h.accountsError
		? { data: undefined, error: h.accountsError, isPending: false, refetch: h.refetchAccounts }
		: { data: h.accounts, error: null, isPending: false, refetch: h.refetchAccounts },
	fetchAgentAccountConnectors: h.fetchConnectors,
}));
vi.mock("../../../lib/bridge", () => ({
	aoBridge: {
		app: {
			openConnectorsWindow: h.openWindow,
			onConnectorsWindowClosed: (listener: (provider: "claude" | "codex") => void) => {
				h.closedListeners.add(listener);
				return () => h.closedListeners.delete(listener);
			},
		},
	},
}));

const claudeAccount = (overrides: Record<string, unknown>) => ({
	id: "device-claude", provider: "claude", device: true, default: true, kind: "subscription",
	signedIn: true, loggedIn: true, email: "me@example.com", ...overrides,
});

const codexAccount = (overrides: Record<string, unknown>) => ({
	id: "device-codex", provider: "codex", device: true, default: true, kind: "subscription",
	signedIn: true, loggedIn: true, email: "me@example.com", ...overrides,
});

const renderTabWithHandle = (onOpenAccount = vi.fn(), provider: "claude" | "codex" = "claude") => render(
	<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
		<TooltipProvider><HarnessConnectorsTab provider={provider} onOpenAccount={onOpenAccount} /></TooltipProvider>
	</QueryClientProvider>,
);

const renderTab = (onOpenAccount = vi.fn(), provider: "claude" | "codex" = "claude") => {
	renderTabWithHandle(onOpenAccount, provider);
	return onOpenAccount;
};

afterEach(() => {
	h.accounts = [];
	h.accountsError = undefined;
	h.refetchAccounts.mockReset();
	h.fetchConnectors.mockReset();
	h.openWindow.mockClear();
	h.closedListeners.clear();
});

describe("HarnessConnectorsTab", () => {
	it("lists the default account's claude.ai connectors with their status", async () => {
		h.accounts = [claudeAccount({})];
		h.fetchConnectors.mockResolvedValue({
			accountId: "device-claude",
			checkedAt: "2026-11-27T10:00:00Z",
			connectors: [
				{ name: "Gmail", status: "connected" },
				{ name: "AI Producer", status: "needs_auth" },
			],
		});
		renderTab();
		expect(await screen.findByText("Gmail")).toBeInTheDocument();
		expect(screen.getByText("Connected")).toBeInTheDocument();
		expect(screen.getByText("Needs sign-in")).toBeInTheDocument();
		expect(h.fetchConnectors).toHaveBeenCalledWith("device-claude", false, undefined);
	});

	it("explains that a setup token account cannot load connectors", async () => {
		h.accounts = [claudeAccount({ id: "token", device: false, kind: "setup_token" })];
		h.fetchConnectors.mockResolvedValue({ accountId: "token", unavailable: "setup_token", connectors: [] });
		const onOpenAccount = renderTab();
		expect(await screen.findByText("Not available with a setup token")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Check again/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Open Account" }));
		expect(onOpenAccount).toHaveBeenCalled();
	});

	it("reads the list again on Check again", async () => {
		h.accounts = [claudeAccount({})];
		h.fetchConnectors.mockResolvedValue({ accountId: "device-claude", connectors: [{ name: "Gmail", status: "connected" }] });
		renderTab();
		await userEvent.click(await screen.findByRole("button", { name: /Check again/ }));
		await waitFor(() => expect(h.fetchConnectors).toHaveBeenCalledWith("device-claude", true, undefined));
	});

	it("adds connectors in the claude.ai window and reads the list again when it closes", async () => {
		h.accounts = [claudeAccount({})];
		h.fetchConnectors.mockResolvedValue({ accountId: "device-claude", connectors: [{ name: "Gmail", status: "connected" }] });
		renderTab();
		await userEvent.click(await screen.findByRole("button", { name: /Add or manage connectors/ }));
		expect(h.openWindow).toHaveBeenCalledWith("claude", undefined);
		expect(h.fetchConnectors).not.toHaveBeenCalledWith("device-claude", true, undefined);

		h.fetchConnectors.mockResolvedValue({
			accountId: "device-claude",
			connectors: [{ name: "Gmail", status: "connected" }, { name: "Google Calendar", status: "connected" }],
		});
		act(() => { for (const listener of h.closedListeners) listener("claude"); });
		expect(await screen.findByText("Google Calendar")).toBeInTheDocument();
		expect(h.fetchConnectors).toHaveBeenLastCalledWith("device-claude", true, undefined);
	});

	it("signs in to a connector in the claude.ai window", async () => {
		h.accounts = [claudeAccount({})];
		h.fetchConnectors.mockResolvedValue({ accountId: "device-claude", connectors: [{ name: "Slack", status: "needs_auth" }] });
		renderTab();
		await userEvent.click(await screen.findByRole("button", { name: /Sign in/ }));
		expect(h.openWindow).toHaveBeenCalledWith("claude", undefined);
		act(() => { for (const listener of h.closedListeners) listener("claude"); });
	});

	it("reads the list again when the claude.ai window closed while Settings showed another tab", async () => {
		h.accounts = [claudeAccount({})];
		h.fetchConnectors.mockResolvedValue({ accountId: "device-claude", connectors: [{ name: "Gmail", status: "connected" }] });
		const { unmount } = renderTabWithHandle();
		await userEvent.click(await screen.findByRole("button", { name: /Add or manage connectors/ }));
		unmount();
		expect(h.closedListeners.size).toBe(0);

		h.fetchConnectors.mockResolvedValue({
			accountId: "device-claude",
			connectors: [{ name: "Gmail", status: "connected" }, { name: "Google Calendar", status: "connected" }],
		});
		renderTab();
		expect(await screen.findByText("Google Calendar")).toBeInTheDocument();
		expect(h.fetchConnectors).toHaveBeenLastCalledWith("device-claude", true, undefined);
	});

	it("says when an account has no connectors", async () => {
		h.accounts = [claudeAccount({})];
		h.fetchConnectors.mockResolvedValue({ accountId: "device-claude", connectors: [] });
		renderTab();
		expect(await screen.findByText("No connectors on this account")).toBeInTheDocument();
	});

	it("shows a failed account request with a retry instead of saying there is no account", async () => {
		h.accountsError = new Error("daemon unreachable");
		renderTab();
		expect(screen.getByText("Couldn’t load Claude Code accounts")).toBeInTheDocument();
		expect(screen.queryByText(/No Claude Code account yet/)).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(h.refetchAccounts).toHaveBeenCalled();
	});

	it("keeps Check again available when the first connector request fails", async () => {
		h.accounts = [claudeAccount({})];
		h.fetchConnectors.mockRejectedValueOnce(new Error("timed out"));
		renderTab();
		expect(await screen.findByText("Couldn’t load connectors")).toBeInTheDocument();
		h.fetchConnectors.mockResolvedValue({ accountId: "device-claude", connectors: [{ name: "Gmail", status: "connected" }] });
		await userEvent.click(screen.getByRole("button", { name: /Check again/ }));
		expect(await screen.findByText("Gmail")).toBeInTheDocument();
		expect(h.fetchConnectors).toHaveBeenLastCalledWith("device-claude", true, undefined);
	});

	it("lists a Codex account's connected ChatGPT apps, OpenAI's suggestions and its MCP servers", async () => {
		h.accounts = [codexAccount({}), claudeAccount({})];
		h.fetchConnectors.mockResolvedValue({
			accountId: "device-codex",
			checkedAt: "2026-11-30T10:00:00Z",
			connectors: [
				{ name: "Gmail", status: "connected", connectUrl: "https://chatgpt.com/apps/gmail/c1" },
				{ name: "Sites", status: "disabled" },
			],
			suggested: [{ name: "Google Calendar", status: "available", connectUrl: "https://chatgpt.com/apps/google-calendar/c2" }],
			mcpServers: [{ name: "blender", status: "connected", tools: 12 }, { name: "linear", status: "needs_auth", tools: 0 }],
		});
		renderTab(vi.fn(), "codex");
		expect(await screen.findByText("Gmail")).toBeInTheDocument();
		expect(screen.getByText("ChatGPT apps")).toBeInTheDocument();
		expect(screen.getByText("Turned off")).toBeInTheDocument();
		expect(screen.getByText("Suggested apps")).toBeInTheDocument();
		expect(screen.getByText("blender")).toBeInTheDocument();
		expect(screen.getByText("12 tools")).toBeInTheDocument();
		expect(screen.getByText("Needs sign-in")).toBeInTheDocument();
		expect(h.fetchConnectors).toHaveBeenCalledWith("device-codex", false, undefined);

		await userEvent.click(screen.getByRole("button", { name: /Connect/ }));
		expect(h.openWindow).toHaveBeenCalledWith("codex", "https://chatgpt.com/apps/google-calendar/c2");
		await userEvent.click(screen.getByRole("button", { name: /Browse apps/ }));
		expect(h.openWindow).toHaveBeenLastCalledWith("codex", undefined);
		act(() => { for (const listener of h.closedListeners) listener("codex"); });
	});

	it("reads Codex again only when the ChatGPT window closes", async () => {
		h.accounts = [codexAccount({})];
		h.fetchConnectors.mockResolvedValue({ accountId: "device-codex", connectors: [], suggested: [], mcpServers: [] });
		renderTab(vi.fn(), "codex");
		expect(await screen.findByText("No ChatGPT apps connected")).toBeInTheDocument();
		act(() => { for (const listener of h.closedListeners) listener("claude"); });
		expect(h.fetchConnectors).not.toHaveBeenCalledWith("device-codex", true, undefined);
		act(() => { for (const listener of h.closedListeners) listener("codex"); });
		await waitFor(() => expect(h.fetchConnectors).toHaveBeenCalledWith("device-codex", true, undefined));
	});

	it("keeps a Codex API-key account's MCP servers next to why it has no apps", async () => {
		h.accounts = [codexAccount({ id: "key", device: false, kind: "api_key" })];
		h.fetchConnectors.mockResolvedValue({
			accountId: "key", unavailable: "api_key", connectors: [], suggested: [],
			mcpServers: [{ name: "blender", status: "connected", tools: 1 }],
		});
		renderTab(vi.fn(), "codex");
		expect(await screen.findByText("Not available with an API key")).toBeInTheDocument();
		expect(screen.getByText(/no ChatGPT account behind it/)).toBeInTheDocument();
		expect(screen.getByText("1 tool")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Check again/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Browse apps/ })).not.toBeInTheDocument();
	});

	it("says which Codex read failed instead of calling the group empty", async () => {
		h.accounts = [codexAccount({})];
		h.fetchConnectors.mockResolvedValue({
			accountId: "device-codex", error: "app/list timed out", connectors: [], suggested: [],
			mcpServers: [{ name: "blender", status: "connected", tools: 1 }],
		});
		renderTab(vi.fn(), "codex");
		expect(await screen.findByText("Couldn’t check connectors")).toBeInTheDocument();
		expect(screen.getByText("app/list timed out")).toBeInTheDocument();
		expect(screen.queryByText("No ChatGPT apps connected")).not.toBeInTheDocument();
		expect(screen.getByText("1 tool")).toBeInTheDocument();
	});

	it("says the MCP server read failed when only the apps came back", async () => {
		h.accounts = [codexAccount({})];
		h.fetchConnectors.mockResolvedValue({
			accountId: "device-codex", error: "mcpServerStatus/list failed", connectors: [{ name: "Gmail", status: "connected" }],
			suggested: [], mcpServers: [],
		});
		renderTab(vi.fn(), "codex");
		expect(await screen.findByText("Gmail")).toBeInTheDocument();
		expect(screen.getByText("mcpServerStatus/list failed")).toBeInTheDocument();
		expect(screen.queryByText("No MCP servers")).not.toBeInTheDocument();
	});
});
