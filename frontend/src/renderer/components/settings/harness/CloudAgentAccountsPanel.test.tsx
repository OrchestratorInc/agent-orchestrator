import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../../i18n";
import type { CloudCpAgentAccount } from "../../../lib/cloud-cp";
import { TooltipProvider } from "../../ui/tooltip";
import { CloudAgentAccountsPanel } from "./CloudAgentAccountsPanel";
import { renderLoadingAccounts } from "./HarnessAccounts.test-utils";

const cloud = vi.hoisted(() => ({
	listAgentAccounts: vi.fn(),
	replaceAgentAccountCredential: vi.fn(),
	getAgentAccountTokenUsage: vi.fn(),
	makeAgentAccountDefault: vi.fn(),
	removeAgentAccount: vi.fn(),
	updateAgentAccount: vi.fn(),
	listUserProviderConnections: vi.fn(),
	listAgentAccountLimits: vi.fn(),
}));

vi.mock("../../../lib/bridge", () => ({
	aoBridge: { app: { openExternal: vi.fn() }, cloud: { connectProviderAuth: vi.fn(), cancelProviderAuth: vi.fn() } },
}));

vi.mock("../../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: cloud, ready: true, baseUrl: "https://cloud.example.test" }),
}));

const account = (overrides: Partial<CloudCpAgentAccount>): CloudCpAgentAccount => ({
	id: "a-1", agent: "codex", name: "", credentialType: "auth_json", isDefault: false, validationState: "valid",
	createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...overrides,
});

function renderPanel(addFirst = false, agent: "codex" | "claude-code" | "agy" = "codex") {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<TooltipProvider><CloudAgentAccountsPanel agent={agent} addFirst={addFirst} /></TooltipProvider>
		</QueryClientProvider>,
	);
	return client;
}

const row = (id: string) => document.querySelector(`[data-agent-account="${id}"]`) as HTMLElement;

describe("CloudAgentAccountsPanel", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(cloud)) mock.mockReset();
		cloud.getAgentAccountTokenUsage.mockResolvedValue({ agentAccountTokenUsage: [] });
		cloud.listUserProviderConnections.mockResolvedValue({ providerConnections: [] });
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [{
			accountId: "a-1", agent: "codex", status: "allowed", source: "usage_endpoint", observedAt: "2026-11-30T11:55:00Z",
			windows: [{ id: "codex:Weekly", label: "Weekly", usedPercent: 21, durationMinutes: 10080, resetsAt: "2099-12-03T09:00:00Z" }],
		}] });
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [
			account({ id: "a-1", email: "work@example.com", plan: "pro", isDefault: true }),
			account({ id: "a-2", name: "Personal", email: "me@example.com" }),
			account({ id: "a-3", credentialType: "api_key" }),
			account({ id: "a-4", email: "old@example.com", validationState: "invalid", invalidReason: "The login was revoked." }),
			account({ id: "c-1", agent: "claude-code", email: "claude@example.com" }),
		] });
	});

	it("announces initial Cloud account loading once and stays quiet on background reads", async () => {
		const initial = Promise.withResolvers<unknown>();
		const poll = Promise.withResolvers<unknown>();
		cloud.listAgentAccounts.mockReturnValueOnce(initial.promise).mockReturnValueOnce(poll.promise);
		const client = renderLoadingAccounts(<CloudAgentAccountsPanel agent="codex" />);

		const result = { agentAccounts: [account({ email: "work@example.test" })] };
		initial.resolve(result);
		await screen.findByText("work@example.test");
		expect(screen.queryByRole("status")).toBeNull();
		const background = client.refetchQueries();
		await waitFor(() => expect(cloud.listAgentAccounts).toHaveBeenCalledTimes(2));
		expect(screen.queryByRole("status")).toBeNull();
		expect(screen.queryByText("Loading accounts…")).toBeNull();
		poll.resolve(result);
		await background;
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("heads the card Accounts, with refresh and add, and offers signing in again only where it applies", async () => {
		const user = userEvent.setup();
		renderPanel();
		await screen.findByText("work@example.com");
		expect(screen.getByRole("heading", { name: "Accounts" })).toBeInTheDocument();
		// A subscription login can be redone in the browser; a working key has nothing to sign in again.
		expect(within(row("a-1")).getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
		expect(within(row("a-3")).queryByRole("button", { name: "Sign in again" })).toBeNull();
		// Each subscription login shows its plan usage, as the local Accounts card does.
		expect(await within(row("a-1")).findByRole("progressbar", { name: "Weekly, 21% used" })).toBeInTheDocument();
		expect(within(row("a-2")).queryByRole("progressbar")).toBeNull();
		// A reading from days ago says so, as Usage → Cloud does.
		expect(within(row("a-1")).getByText(/Last account report .* · May be out of date/)).toHaveClass("text-warning");
		// Refresh asks the vendors for fresh readings and plans, then reloads the accounts.
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(cloud.listAgentAccountLimits).toHaveBeenCalledWith({ refresh: true }, expect.objectContaining({ signal: expect.any(AbortSignal) })));
		await waitFor(() => expect(cloud.listAgentAccounts.mock.calls.length).toBeGreaterThanOrEqual(2));
	});

	it("reloads Claude session readings per login, distinguishes unchanged and recovered limits, and keeps auth independent", async () => {
		const user = userEvent.setup();
		const agent = "claude-code";
		const login = { agent, credentialType: "oauth_token" } as const;
		const time = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [
			account({ ...login, isDefault: true, name: "Work", email: "work@example.test" }),
			account({ ...login, id: "a-2" }),
			account({ ...login, id: "a-3", validatedAt: time(1) }),
		] });
		cloud.getAgentAccountTokenUsage.mockResolvedValue({ agentAccountTokenUsage: [
			{ agent, accountId: "a-1", total: { requests: 2, totalTokens: 3000 } },
			{ agent: "codex", accountId: "a-2", total: { requests: 1, totalTokens: 500 } },
		] });
		const current = { agent, accountId: "a-1", observedAt: time(16), windows: [{ id: "week", label: "Weekly", usedPercent: 0 }] };
		const old = { agent, accountId: "a-2", observedAt: time(480), windows: [{ id: "session", label: "5-hour", usedPercent: 81, resetsAt: time(200) }] };
		const initial = { agentAccountLimits: [old, current, { ...current, accountId: "a-3" }] };
		cloud.listAgentAccountLimits.mockResolvedValue(initial);
		renderPanel(false, agent);
		await screen.findByText("Work · work@example.test");
		expect(row("a-1")).toHaveAccessibleName("WO · Work · work@example.test");
		expect(await within(row("a-1")).findByText(/^3K tokens/)).toBeInTheDocument();
		expect(within(row("a-1")).getAllByText(/work@example\.test/)).toHaveLength(1);
		expect(within(row("a-1")).getByText("Last account report 16 minutes ago")).toHaveClass("text-muted-foreground");
		expect(within(row("a-1")).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
		expect(row("a-2")).toHaveTextContent("Email unavailable");
		expect(within(row("a-2")).getByText("Last account report 8 hours ago · May be out of date")).toHaveClass("text-warning");
		expect(row("a-2")).toHaveTextContent("Reset since this reading");
		expect(row("a-2")).not.toHaveTextContent(/Signed out|tokens/);
		expect(within(row("a-2")).queryByRole("progressbar")).toBeNull();
		expect(row("a-3")).toHaveTextContent("No usage reported yet");
		const pending = Promise.withResolvers<typeof initial>();
		cloud.listAgentAccountLimits.mockReturnValueOnce(pending.promise);
		const refresh = screen.getByRole("button", { name: "Refresh" });
		await user.click(refresh);
		expect(refresh).toBeDisabled();
		expect(screen.getByRole("status")).toHaveTextContent("Refreshing");
		expect(cloud.listAgentAccountLimits).toHaveBeenLastCalledWith(undefined, expect.anything());
		pending.resolve(initial);
		expect(await screen.findByText("No newer usage readings.")).toHaveAttribute("role", "status");
		cloud.listAgentAccountLimits.mockRejectedValueOnce(new Error("offline"));
		await user.click(refresh);
		expect(await screen.findByRole("alert")).toHaveTextContent("offline");
		const observedAt = time(0);
		cloud.listAgentAccountLimits.mockResolvedValueOnce({ agentAccountLimits: [current, { ...old, observedAt, windows: [{ ...old.windows[0], observedAt, usedPercent: 7, resetsAt: time(-200) }] }] });
		await user.click(refresh);
		expect(await screen.findByText("New usage readings received.")).toHaveAttribute("role", "status");
		expect(within(row("a-2")).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "7");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("distinguishes partial, unchanged and late measurements even with the same report time", async () => {
		const user = userEvent.setup();
		const agent = "claude-code";
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [account({ agent, credentialType: "oauth_token" })] });
		const now = Date.now();
		const t0 = new Date(now - 482 * 60000).toISOString();
		const t1 = new Date(now - 2 * 60000).toISOString();
		const model = { id: "model:test", label: "Weekly · Fable", usedPercent: 89, observedAt: t0, resetsAt: new Date(now + 3600000).toISOString() };
		const weekly = { id: "seven_day", label: "Weekly", usedPercent: 20, observedAt: t1 };
		const result = (observedAt: string, windows: typeof weekly[]) => ({ agentAccountLimits: [
			{ agent, accountId: "a-1", source: "response_headers", observedAt, windows },
		] });
		const partial = result(t1, [weekly, model]);
		cloud.listAgentAccountLimits.mockResolvedValueOnce(result(t0, [model])).mockResolvedValueOnce(partial)
			.mockResolvedValueOnce(partial).mockResolvedValueOnce(result(t1, [weekly])).mockResolvedValueOnce(partial);
		renderPanel(false, agent);
		await screen.findByText(/Last account report 8 hours ago/);
		const refresh = () => user.click(screen.getByRole("button", { name: "Refresh" }));
		await refresh();
		expect(await screen.findByText(/Saved limits updated/)).toHaveAttribute("role", "status");
		expect(screen.getByRole("progressbar", { name: "Weekly · Fable, 89% used" })).toHaveAccessibleDescription(/8 hours ago/);
		await refresh();
		expect(await screen.findByText("No newer usage readings.")).toBeInTheDocument();
		await refresh();
		await waitFor(() => expect(screen.queryByText(/Fable/)).toBeNull());
		await refresh();
		expect(await screen.findByText(/Saved limits updated/)).toHaveAttribute("role", "status");
	});

	it("shows an email once and keeps each Claude login's own fallback when identity is missing", async () => {
		const login = { agent: "claude-code", credentialType: "oauth_token" } as const;
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [
			account({ ...login, id: "equal", name: "same@example.test", email: "same@example.test" }),
			account({ ...login, id: "email", email: "only@example.test" }),
			account({ ...login, id: "named", name: "Studio" }),
			account({ ...login, id: "unknown" }),
		] });
		renderPanel(false, login.agent);
		await screen.findByText("only@example.test");
		expect(within(row("equal")).getByText("same@example.test")).toBeInTheDocument();
		expect(within(row("named")).getByText("Studio")).toBeInTheDocument();
		expect(within(row("unknown")).getByText("Claude Code login")).toBeInTheDocument();
		for (const id of ["named", "unknown"]) {
			expect(row(id)).toHaveTextContent("Email unavailable");
			expect(row(id)).not.toHaveTextContent("@");
		}
	});

	it("keeps measured Codex zeroes across token renewal even without a duration or reset", async () => {
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [account({ validatedAt: new Date().toISOString() })] });
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [{
			accountId: "a-1", agent: "codex", observedAt: new Date(Date.now() - 60_000).toISOString(), windows: [
				{ id: "codex:Limit", label: "Limit", usedPercent: 0 },
				{ id: "codex:Weekly", label: "Weekly", durationMinutes: 10080, usedPercent: 0 },
			],
		}] });
		renderPanel();
		expect(await screen.findByRole("progressbar", { name: "Weekly, 0% used" })).toHaveAttribute("aria-valuenow", "0");
		expect(screen.getByRole("progressbar", { name: "Limit, 0% used" })).toHaveAttribute("aria-valuenow", "0");
		expect(within(row("a-1")).getAllByText("Reset time unknown")).toHaveLength(2);
	});

	it("keeps AGY model names and treats expired or invalid reset dates as unavailable", async () => {
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [account({ agent: "agy", credentialType: "google_oauth" })] });
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [{
			accountId: "a-1", agent: "agy", observedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(), windows: [
				{ id: "a", label: "Model A", usedPercent: 64, durationMinutes: 300, resetsAt: new Date(Date.now() - 1000).toISOString() },
				{ id: "b", label: "Model B", usedPercent: 0, resetsAt: "invalid" },
			],
		}] });
		renderPanel(false, "agy");
		expect(await screen.findByText("Model A")).toBeInTheDocument();
		expect(row("a-1")).toHaveTextContent(/4 days ago.*Model A.*Reset since this reading.*Model B.*Unknown/);
		expect(screen.queryByRole("progressbar")).toBeNull();
	});

	it("shows no plan usage on a signed-out login, whatever its last reading", async () => {
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [
			{ accountId: "a-1", agent: "codex", status: "allowed", source: "usage_endpoint", observedAt: "2026-11-30T11:55:00Z",
				windows: [{ id: "codex:Weekly", label: "Weekly", usedPercent: 21, durationMinutes: 10080 }] },
			{ accountId: "a-4", agent: "codex", status: "allowed", source: "usage_endpoint", observedAt: "2026-11-30T11:55:00Z",
				windows: [{ id: "codex:Weekly", label: "Weekly", usedPercent: 64, durationMinutes: 10080 }] },
		] });
		renderPanel();
		await screen.findByText("work@example.com");
		expect(await within(row("a-1")).findByRole("progressbar", { name: "Weekly, 21% used" })).toBeInTheDocument();
		expect(within(row("a-4")).queryByRole("progressbar")).toBeNull();
	});

	describe("a refresh that never answers", () => {
		afterEach(() => vi.useRealTimers());

		it("gives up after 30 seconds, says so, and frees the panel", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			cloud.listAgentAccountLimits.mockImplementation((params?: { refresh?: boolean }, options?: { signal?: AbortSignal }) => params?.refresh
				? new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)))
				: Promise.resolve({ agentAccountLimits: [] }));
			const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
			renderPanel();
			await screen.findByText("work@example.com");
			const refresh = screen.getByRole("button", { name: "Refresh" });
			await user.click(refresh);
			await waitFor(() => expect(refresh).toBeDisabled());
			await vi.advanceTimersByTimeAsync(30_000);
			expect(await screen.findByRole("alert")).toHaveTextContent("AO Cloud took too long to report its limits. Try refreshing again.");
			await waitFor(() => expect(refresh).toBeEnabled());
		});
	});

	it("keeps a pending Claude sign-in and its input on the right row when accounts reorder", async () => {
		const user = userEvent.setup();
		const login = { agent: "claude-code", credentialType: "oauth_token" } as const;
		const first = account({ ...login, id: "a", name: "First" });
		const second = account({ ...login, id: "b", name: "Second" });
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [first, second] });
		const save = Promise.withResolvers<never>();
		cloud.replaceAgentAccountCredential.mockReturnValueOnce(save.promise);
		const errors = vi.spyOn(console, "error");
		try {
			const client = renderPanel(false, "claude-code");
			await screen.findByText("First");
			const order = () => Array.from(document.querySelectorAll<HTMLElement>("[data-agent-account]"), (node) => node.dataset.agentAccount);
			expect(order()).toEqual(["a", "b"]);
			await user.click(within(row("a")).getByRole("button", { name: "Sign in again" }));
			const panel = await screen.findByTestId("cloud-harness-login");
			await user.click(within(panel).getByRole("button", { name: "Setup token" }));
			const input = within(panel).getByLabelText("Setup token");
			await user.type(input, "synthetic-token{Enter}");
			expect(cloud.replaceAgentAccountCredential).toHaveBeenCalledWith("a", { credentialType: "oauth_token", secret: "synthetic-token" });
			expect(input).toBeDisabled();

			cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [second, first] });
			await client.refetchQueries();
			await waitFor(() => expect(order()).toEqual(["b", "a"]));
			expect(screen.getByTestId("cloud-harness-login")).toBe(panel);
			expect(row("a").nextElementSibling).toBe(panel);
			expect(input).toHaveValue("synthetic-token");
			expect(input).toBeDisabled();
			save.reject(new Error("Please retry"));
			expect(await within(panel).findByRole("alert")).toHaveTextContent("Please retry");
			expect(input).toBeEnabled();
			expect(cloud.replaceAgentAccountCredential).toHaveBeenCalledTimes(1);
			expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key/i);
		} finally {
			errors.mockRestore();
		}
	});

	it("leaves the login closed when the agent already has an account", async () => {
		renderPanel(true);
		await screen.findByText("work@example.com");
		expect(screen.queryByTestId("cloud-harness-login")).toBeNull();
	});

	it("lists the agent's accounts as the local Account tab does", async () => {
		renderPanel();
		await screen.findByText("work@example.com");
		expect(within(row("a-1")).getByText("Pro plan")).toBeInTheDocument();
		expect(within(row("a-1")).getByText("Default for new tasks")).toBeInTheDocument();
		expect(within(row("a-2")).getByText("Personal · me@example.com")).toBeInTheDocument();
		expect(row("a-2")).toHaveAccessibleName("PE · Personal · me@example.com");
		expect(within(row("a-3")).getByText("Codex API key")).toBeInTheDocument();
		expect(within(row("a-3")).getByText("Logged in without a subscription")).toBeInTheDocument();
		expect(within(row("a-4")).getByText("The login was revoked.")).toBeInTheDocument();
		expect(within(row("a-4")).getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
		expect(within(row("a-4")).queryByRole("button", { name: "Make default" })).toBeNull();
		expect(screen.queryByText("claude@example.com")).toBeNull();
	});

	it("makes an account the default and removes one after asking", async () => {
		cloud.makeAgentAccountDefault.mockResolvedValue({ agentAccount: account({ id: "a-2", isDefault: true }) });
		cloud.removeAgentAccount.mockRejectedValueOnce(new Error("A live session runs on this account."));
		const user = userEvent.setup();
		renderPanel();
		await screen.findByText("work@example.com");

		await user.click(within(row("a-2")).getByRole("button", { name: "Make default" }));
		expect(cloud.makeAgentAccountDefault).toHaveBeenCalledWith("a-2");
		await waitFor(() => expect(cloud.listAgentAccounts).toHaveBeenCalledTimes(2));

		await user.click(within(row("a-3")).getByRole("button", { name: "Remove account" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Remove account" }));
		expect(cloud.removeAgentAccount).toHaveBeenCalledWith("a-3");
		expect(await within(dialog).findByText("A live session runs on this account.")).toBeInTheDocument();
	});

	it("edits an account's name and color, sends its color only when it changed, and only its name on a control plane without colors", async () => {
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [
			account({ id: "a-1", email: "work@example.com", color: "blue", isDefault: true }),
			account({ id: "a-2", name: "Personal", email: "me@example.com", color: "" }),
			account({ id: "a-3", credentialType: "api_key" }),
		] });
		cloud.updateAgentAccount.mockResolvedValue({ agentAccount: account({ id: "a-2" }) });
		const user = userEvent.setup();
		renderPanel();
		await screen.findByText("work@example.com");

		await user.click(within(row("a-2")).getByRole("button", { name: "Edit" }));
		let dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByRole("radio", { name: /Blue, used by/ })).toBeDisabled();
		await user.clear(within(dialog).getByRole("textbox", { name: "Name" }));
		await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Home");
		await user.click(within(dialog).getByRole("radio", { name: "Green" }));
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(cloud.updateAgentAccount).toHaveBeenCalledWith("a-2", { name: "Home", color: "green" });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

		await user.click(within(row("a-1")).getByRole("button", { name: "Edit" }));
		dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Work");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(cloud.updateAgentAccount).toHaveBeenLastCalledWith("a-1", { name: "Work" });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

		await user.click(within(row("a-3")).getByRole("button", { name: "Edit" }));
		dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByRole("radiogroup")).toBeNull();
		await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Key");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(cloud.updateAgentAccount).toHaveBeenLastCalledWith("a-3", { name: "Key" });
	});

	it("closes an open login when Cloud withdraws the agent and keeps saved accounts removable", async () => {
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const panel = (withdrawn: boolean) => (
			<QueryClientProvider client={client}>
				<TooltipProvider><CloudAgentAccountsPanel agent="codex" addFirst withdrawn={withdrawn} /></TooltipProvider>
			</QueryClientProvider>
		);
		const { rerender } = render(panel(false));
		await screen.findByText("work@example.com");
		expect(screen.getByRole("button", { name: "Add account" })).toBeEnabled();
		await user.click(within(row("a-1")).getByRole("button", { name: "Sign in again" }));
		expect(screen.getByTestId("cloud-harness-login")).toBeVisible();

		rerender(panel(true));
		expect(screen.getByText(/no longer offers Codex/)).toBeVisible();
		expect(screen.queryByTestId("cloud-harness-login")).toBeNull();
		expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
		expect(screen.queryAllByRole("button", { name: "Sign in again" })).toHaveLength(0);
		expect(within(row("a-1")).getByRole("button", { name: "Remove account" })).toBeEnabled();
		expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
	});

	it("opens on adding an account while the agent has none", async () => {
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [] });
		renderPanel(true);
		expect(await screen.findByTestId("cloud-harness-login")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Log in with ChatGPT" })).toBeInTheDocument();
	});
});
