import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../../i18n";
import type { CloudCpAgentAccount } from "../../../lib/cloud-cp";
import { TooltipProvider } from "../../ui/tooltip";
import { CloudAgentAccountsPanel } from "./CloudAgentAccountsPanel";

const cloud = vi.hoisted(() => ({
	listAgentAccounts: vi.fn(),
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

function renderPanel(addFirst = false) {
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<TooltipProvider><CloudAgentAccountsPanel agent="codex" addFirst={addFirst} /></TooltipProvider>
		</QueryClientProvider>,
	);
}

const row = (id: string) => document.querySelector(`[data-agent-account="${id}"]`) as HTMLElement;

describe("CloudAgentAccountsPanel", () => {
	it.each(["existing_only", "off"] as const)("distinguishes adding a Claude account from renewing one under %s", async (policy) => {
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [account({ agent: "claude-code", credentialType: "oauth_token", validationState: "invalid" })] });
		const client = new QueryClient();
		const panel = (setting: "allowed" | "existing_only" | "off") => <QueryClientProvider client={client}><TooltipProvider>
			<CloudAgentAccountsPanel agent="claude-code" claudePlanLogin={setting} />
		</TooltipProvider></QueryClientProvider>;
		const { rerender } = render(panel(policy));
		const action = policy === "off" ? "Add API key" : "Sign in again";
		await userEvent.click(await screen.findByRole("button", { name: action }));
		if (policy === "existing_only") {
			expect(screen.getByText("Log in with Anthropic")).toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
			await userEvent.click(screen.getByRole("button", { name: "Add account" }));
		}
		expect(screen.getByLabelText("API key")).toBeInTheDocument();
		expect(screen.queryByText("Log in with Anthropic")).toBeNull();
		expect(screen.queryByText("Setup token")).toBeNull();
		if (policy === "off") {
			await userEvent.type(screen.getByLabelText("API key"), "example");
			for (const setting of ["existing_only", "allowed"] as const) {
				rerender(panel(setting));
				expect(screen.getByLabelText("API key")).toHaveValue("example");
			}
		}
	});

	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(cloud)) mock.mockReset();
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
		expect(within(row("a-1")).getByText(/Checked .* · May be out of date/)).toHaveClass("text-warning");
		// Refresh asks the vendors for fresh readings and plans, then reloads the accounts.
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(cloud.listAgentAccountLimits).toHaveBeenCalledWith({ refresh: true }, expect.objectContaining({ signal: expect.any(AbortSignal) })));
		await waitFor(() => expect(cloud.listAgentAccounts.mock.calls.length).toBeGreaterThanOrEqual(2));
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
		expect(within(row("a-2")).getByText("Personal")).toBeInTheDocument();
		expect(within(row("a-2")).getByText("me@example.com")).toBeInTheDocument();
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

	it("opens on adding an account while the agent has none", async () => {
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [] });
		renderPanel(true);
		expect(await screen.findByTestId("cloud-harness-login")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Log in with ChatGPT" })).toBeInTheDocument();
	});
});
