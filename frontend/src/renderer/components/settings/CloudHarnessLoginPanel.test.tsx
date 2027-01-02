import { StrictMode } from "react";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudAgentAccountLimitsQueryKey, cloudAgentAccountsListKey, useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts } from "../../hooks/useCloudAgentAccounts";
import { providerConnectionsKey, useProviderConnections } from "../../hooks/useProviderConnections";
import { CloudHarnessContent } from "./harness/CloudHarnessContent";
import { TooltipProvider } from "../ui/tooltip";
import { appI18n } from "../../i18n";
import { CloudHarnessLoginPanel, type CloudHarness, type CloudHarnessLoginAccount } from "./CloudHarnessLoginPanel";

const bridgeMocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	providerAuthAvailable: vi.fn(),
	connectProviderAuth: vi.fn(),
	cancelProviderAuth: vi.fn(),
	openExternal: vi.fn(),
}));

const cloudMocks = vi.hoisted(() => ({
	putUserAgentConnection: vi.fn(),
	addAgentAccount: vi.fn(),
	replaceAgentAccountCredential: vi.fn(),
	listUserProviderConnections: vi.fn(),
	listAgentAccounts: vi.fn(),
	listAgentAccountLimits: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
	aoBridge: {
		app: { openExternal: bridgeMocks.openExternal },
		cloud: {
			getSession: bridgeMocks.getSession,
			providerAuthAvailable: bridgeMocks.providerAuthAvailable,
			connectProviderAuth: bridgeMocks.connectProviderAuth,
			cancelProviderAuth: bridgeMocks.cancelProviderAuth,
		},
	},
}));

vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org" } }) }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ agentAccounts: identity.accounts, features: [] }) }));

const identity = vi.hoisted(() => ({ userId: "user", baseUrl: "https://cloud.example.test", ready: true, accounts: false, unboundWrite: vi.fn() }));

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: (_enabled?: boolean, options?: { bindAccount: boolean }) => ({
		client: options?.bindAccount ? cloudMocks : {
			...cloudMocks,
			putUserAgentConnection: identity.unboundWrite,
			addAgentAccount: identity.unboundWrite,
			replaceAgentAccountCredential: identity.unboundWrite,
		},
		userId: identity.userId,
		ready: identity.ready,
		baseUrl: identity.baseUrl,
	}),
}));

// Mirror the main process: cancelling aborts the pending login, whose IPC call
// then rejects with the cancellation error.
function pendingLogin() {
	let reject: (err: Error) => void = () => {};
	bridgeMocks.connectProviderAuth.mockImplementation(
		() =>
			new Promise((_resolve, rej) => {
				reject = rej;
			}),
	);
	bridgeMocks.cancelProviderAuth.mockImplementation(async () => {
		reject(new Error("Error invoking remote method 'cloud:connectProviderAuth': Error: Login was cancelled."));
	});
}

const cloudAgentAccountsQueryKey = cloudAgentAccountsListKey("https://cloud.example.test", "user");
const providerConnectionsQueryKey = providerConnectionsKey("https://cloud.example.test", "user");
const limitsKey = cloudAgentAccountLimitsQueryKey("https://cloud.example.test", "user");
const saved = { id: "saved", agent: "codex", credentialType: "access_token", validationState: "valid", isDefault: true };
const replacement = { id: saved.id, credentialType: saved.credentialType };
const browserRow = { ...saved, id: "87aba89d-825c-431c-b615-97030dba8c84", credentialType: "auth_json" };
const concurrentRow = { ...browserRow, id: "f3a5db87-dd55-4771-ba14-0d7bc2dd82ea", isDefault: false };

function ObservedLogin({ agent, account, onClose }: { agent: CloudHarness; account?: CloudHarnessLoginAccount; onClose: () => void }) {
	useProviderConnections();
	useCloudAgentAccounts();
	useCloudAgentAccountLimits();
	return <CloudHarnessLoginPanel agent={agent} account={account} onClose={onClose} />;
}

function renderPanel(agent: CloudHarness = "claude-code", account?: CloudHarnessLoginAccount, initialAccounts: unknown[] = []) {
	const onClose = vi.fn();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(providerConnectionsQueryKey, []);
	client.setQueryData(cloudAgentAccountsQueryKey, initialAccounts);
	client.setQueryData(limitsKey, []);
	const view = render(
		<QueryClientProvider client={client}>
			<ObservedLogin agent={agent} account={account} onClose={onClose} />
		</QueryClientProvider>,
	);
	return { client, onClose, unmount: view.unmount };
}

describe("CloudHarnessLoginPanel", () => {
	beforeEach(async () => {
		identity.userId = "user";
		identity.baseUrl = "https://cloud.example.test";
		identity.ready = true;
		identity.accounts = false;
		identity.unboundWrite.mockReset();
		await appI18n.changeLanguage("en");
		bridgeMocks.getSession.mockReset().mockImplementation(async () => ({ user: { id: identity.userId } }));
		bridgeMocks.providerAuthAvailable.mockReset().mockResolvedValue(false);
		bridgeMocks.connectProviderAuth.mockReset();
		bridgeMocks.cancelProviderAuth.mockReset().mockResolvedValue(undefined);
		cloudMocks.putUserAgentConnection.mockReset();
		cloudMocks.addAgentAccount.mockReset();
		cloudMocks.replaceAgentAccountCredential.mockReset().mockResolvedValue({ agentAccount: saved });
		cloudMocks.listUserProviderConnections.mockReset().mockResolvedValue({
			providerConnections: ["codex", "claude-code", "cursor", "agy"].map((provider) => ({ provider, label: "default", validationState: "valid" })),
		});
		cloudMocks.listAgentAccounts.mockReset().mockResolvedValue({ agentAccounts: [saved] });
		cloudMocks.listAgentAccountLimits.mockReset().mockResolvedValue({ agentAccountLimits: [] });
		bridgeMocks.openExternal.mockReset();
	});

	it("does not offer Google login in an unconfigured build", async () => {
		renderPanel("agy");
		expect(await screen.findByText("Antigravity sign-in is not available in this build.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Log in with Google" })).toBeNull();
		expect(bridgeMocks.connectProviderAuth).not.toHaveBeenCalled();
	});

	it("lets a failed availability check recover without offering an unconfirmed login", async () => {
		bridgeMocks.providerAuthAvailable.mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(true);
		renderPanel("agy");
		expect(await screen.findByRole("alert")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Log in with Google" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByRole("button", { name: "Log in with Google" })).toBeEnabled();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("offers Google login only after main confirms configuration", async () => {
		bridgeMocks.providerAuthAvailable.mockResolvedValue(true);
		bridgeMocks.connectProviderAuth.mockResolvedValue(undefined);
		const user = userEvent.setup();
		const { onClose } = renderPanel("agy");
		// While the build is asked, the panel says it is checking instead of standing empty.
		expect(screen.getByRole("status")).toHaveTextContent("Checking…");
		expect(screen.queryByRole("button", { name: "Log in with Google" })).toBeNull();
		await user.click(await screen.findByRole("button", { name: "Log in with Google" }));
		expect(screen.queryByText("Checking…")).toBeNull();
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledWith({
			baseUrl: "https://cloud.example.test", provider: "agy", persistLocalClaudeToken: false,
		});
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	it("defaults Claude Code to logging in with Anthropic and offers the fallbacks", () => {
		renderPanel();
		expect(screen.getByRole("button", { name: "Log in with Anthropic" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Setup token" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Anthropic API key" })).toBeInTheDocument();
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("logs in through the browser as a personal credential that also covers local sessions", async () => {
		bridgeMocks.connectProviderAuth.mockResolvedValue(undefined);
		const user = userEvent.setup();
		const { onClose } = renderPanel();
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));

		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledWith({
			baseUrl: "https://cloud.example.test",
			provider: "claude-code",
			persistLocalClaudeToken: true,
		});
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	it("cancels a pending browser login without showing an error", async () => {
		pendingLogin();
		const user = userEvent.setup();
		const { onClose } = renderPanel();
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));
		expect(screen.getByRole("status")).toHaveTextContent("Waiting for browser…");
		expect(screen.queryByRole("button", { name: "Log in with Anthropic" })).toBeNull();

		await user.click(screen.getByRole("button", { name: "Cancel" }));

		expect(bridgeMocks.cancelProviderAuth).toHaveBeenCalledTimes(1);
		expect(await screen.findByRole("button", { name: "Log in with Anthropic" })).toBeEnabled();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(onClose).not.toHaveBeenCalled();
	});

	it("waits for the cancelled browser operation to settle before admitting a keyboard retry", async () => {
		let finishOld!: () => void;
		let finishRetry!: () => void;
		bridgeMocks.connectProviderAuth
			.mockImplementationOnce(() => new Promise<void>((_, reject) => { finishOld = () => reject(new Error("Cancelled")); }))
			.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRetry = resolve; }));
		bridgeMocks.cancelProviderAuth.mockResolvedValue(undefined);
		const onClose = vi.fn();
		const user = userEvent.setup();
		render(<StrictMode><QueryClientProvider client={new QueryClient()}>
			<ObservedLogin agent="codex" onClose={onClose} />
		</QueryClientProvider></StrictMode>);
		await user.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("button", { name: "Log in with ChatGPT" })).toBeNull();
		await user.keyboard("{Enter}");
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledTimes(1);
		await act(async () => finishOld());
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Log in with ChatGPT" })).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledTimes(2);
		expect(screen.getByRole("status")).toHaveTextContent("Waiting for browser");
		await act(async () => finishRetry());
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("confirms a browser credential saved before Cancel could stop it", async () => {
		const save = Promise.withResolvers<void>();
		bridgeMocks.connectProviderAuth.mockReturnValueOnce(save.promise);
		const { onClose } = renderPanel("codex");
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		await userEvent.keyboard("{Escape}");
		await act(async () => save.resolve());
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledTimes(1);
	});

	it.each(["key", "browser", "changed URL"])("refreshes the original user's waiting provider after leaving Settings (%s)", async (step) => {
		const save = Promise.withResolvers<unknown>();
		const { client, onClose, unmount } = renderPanel("codex");
		client.setQueryData(["settings"], { cloudControlPlaneUrl: identity.baseUrl });
		const waiting = renderHook(() => useProviderConnections(), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		if (step === "browser") {
			bridgeMocks.connectProviderAuth.mockReturnValueOnce(save.promise);
			await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		} else {
			cloudMocks.putUserAgentConnection.mockReturnValueOnce(save.promise);
			await userEvent.click(screen.getByRole("button", { name: "OpenAI API key" }));
			await userEvent.type(screen.getByLabelText("API key"), "synthetic{Enter}");
		}
		unmount();
		if (step === "changed URL") client.setQueryData(["settings"], { cloudControlPlaneUrl: "https://other.example.test" });
		await act(async () => save.resolve({ providerConnection: saved }));
		if (step === "changed URL") expect(cloudMocks.listUserProviderConnections).not.toHaveBeenCalled();
		else await waitFor(() => expect(waiting.result.current.data?.some((row) => row.provider === "codex")).toBe(true));
		expect(onClose).not.toHaveBeenCalled();
	});

	it("keeps a failed cancellation actionable and reports a later timeout", async () => {
		pendingLogin();
		bridgeMocks.cancelProviderAuth.mockRejectedValueOnce(new Error("Could not stop login"));
		const user = userEvent.setup();
		const { onClose } = renderPanel();
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.getByRole("alert")).toHaveTextContent("Could not stop login");
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("alert")).toBeNull();
		bridgeMocks.connectProviderAuth.mockRejectedValueOnce(new Error("Login timed out"));
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));
		expect(screen.getByRole("alert")).toHaveTextContent("Login timed out");
		expect(onClose).not.toHaveBeenCalled();
	});

	it("abandons a waiting browser login when the panel leaves the page, and closes nothing later", async () => {
		let resolve: () => void = () => {};
		bridgeMocks.connectProviderAuth.mockImplementation(() => new Promise<void>((res) => { resolve = res; }));
		const user = userEvent.setup();
		const { onClose, unmount } = renderPanel();
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));

		unmount();
		expect(bridgeMocks.cancelProviderAuth).toHaveBeenCalledTimes(1);
		// Should the login still finish, the panel that left closes nothing.
		resolve();
		await new Promise((done) => setTimeout(done, 0));
		expect(onClose).not.toHaveBeenCalled();
	});

	it("reports a waiting browser login and its end, so the page keeps its harness open meanwhile", async () => {
		pendingLogin();
		const onPendingChange = vi.fn();
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudHarnessLoginPanel agent="claude-code" onClose={vi.fn()} onPendingChange={onPendingChange} />
			</QueryClientProvider>,
		);
		expect(onPendingChange).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));
		expect(onPendingChange).toHaveBeenLastCalledWith(true);

		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
		expect(onPendingChange).toHaveBeenCalledTimes(2);
	});

	it("leaves nothing to cancel when the panel leaves before any browser login", () => {
		const { unmount } = renderPanel();
		unmount();
		expect(bridgeMocks.cancelProviderAuth).not.toHaveBeenCalled();
	});

	it("still shows a real login failure", async () => {
		bridgeMocks.connectProviderAuth.mockRejectedValue(new Error("Claude sign-in did not complete."));
		const user = userEvent.setup();
		renderPanel();
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Claude sign-in did not complete.");
	});

	it("takes a setup token as the local key form does, with the local hint for getting one", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(screen.getByRole("button", { name: "Setup token" }));

		expect(screen.getByLabelText("Setup token")).toHaveAttribute("placeholder", "sk-ant-oat01-…");
		expect(screen.getByText("Paste a token from claude setup-token.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Log in with Anthropic" })).toBeInTheDocument();
	});

	it("takes an API key as the local key form does, linking the page where the key is made", async () => {
		const user = userEvent.setup();
		renderPanel("codex");
		await user.click(screen.getByRole("button", { name: "OpenAI API key" }));
		expect(screen.getByLabelText("API key")).toHaveAttribute("placeholder", "sk-…");
		expect(screen.getByText(/then paste it here/)).toBeInTheDocument();
		expect(screen.queryByText(/billed per token/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "platform.openai.com" }));
		expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://platform.openai.com/api-keys");
	});

	it("warns that a Claude API key bills the API account", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(screen.getByRole("button", { name: "Anthropic API key" }));
		expect(screen.getByLabelText("API key")).toHaveAttribute("placeholder", "sk-ant-…");
		expect(screen.getByText(/billed per token to your API account/)).toBeInTheDocument();
	});

	it("lets OpenCode connect a key for any of its providers", async () => {
		cloudMocks.putUserAgentConnection.mockResolvedValue({ providerConnection: { validationState: "valid" } });
		const user = userEvent.setup();
		renderPanel("opencode");
		expect(screen.getByPlaceholderText("Paste your OpenCode API key")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "OpenRouter API key" }));
		await user.type(screen.getByPlaceholderText("Paste your OpenRouter API key"), "or-key");
		await user.click(screen.getByRole("button", { name: "Save and verify" }));

		expect(cloudMocks.putUserAgentConnection).toHaveBeenCalledWith("opencode", { credentialType: "openrouter_api_key", secret: "or-key" });
	});

	it("translates method names and placeholders whole, inserting only the provider brand", async () => {
		await appI18n.changeLanguage("de");
		renderPanel();
		expect(screen.getByRole("button", { name: "Setup-Token" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Anthropic-API-Schlüssel" })).toBeInTheDocument();
		// A key with no shape of its own keeps the translated, brand-only placeholder.
		cleanup();
		renderPanel("cursor");
		expect(screen.getByPlaceholderText("Füge deinen Cursor-API-Schlüssel ein")).toBeInTheDocument();
	});

	it("saves a pasted Cursor API key as the user's personal connection", async () => {
		cloudMocks.putUserAgentConnection.mockResolvedValue({ providerConnection: { validationState: "valid" } });
		const user = userEvent.setup();
		const { onClose } = renderPanel("cursor");
		expect(screen.queryByText("Or use")).toBeNull();
		await user.type(screen.getByPlaceholderText("Paste your Cursor API key"), " cursor-key ");
		await user.click(screen.getByRole("button", { name: "Save and verify" }));

		expect(cloudMocks.putUserAgentConnection).toHaveBeenCalledWith("cursor", { credentialType: "api_key", secret: "cursor-key" });
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	it("saves a login as another account, leaving the local login to the main process", async () => {
		bridgeMocks.connectProviderAuth.mockResolvedValue(undefined);
		const user = userEvent.setup();
		cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [{ ...saved, agent: "claude-code", credentialType: "oauth_token" }] });
		const { onClose } = renderPanel("claude-code", { id: "new" });
		await user.click(screen.getByRole("button", { name: "Log in with Anthropic" }));

		// The main process keeps it for local sessions only if the control plane
		// saved it as the default account.
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledWith({
			baseUrl: "https://cloud.example.test",
			provider: "claude-code",
			persistLocalClaudeToken: true,
			account: "new",
		});
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	it("adds a pasted key as an account, or signs an account in again with it", async () => {
		cloudMocks.addAgentAccount.mockResolvedValue({ agentAccount: { id: "saved", validationState: "valid" } });
		cloudMocks.replaceAgentAccountCredential.mockResolvedValue({ agentAccount: { validationState: "invalid" } });
		const user = userEvent.setup();
		cloudMocks.listAgentAccounts.mockResolvedValue({ agentAccounts: [{ ...saved, agent: "cursor", credentialType: "api_key" }] });
		const { onClose } = renderPanel("cursor", { id: "new" });
		await user.type(screen.getByPlaceholderText("Paste your Cursor API key"), "cursor-key{Enter}");
		expect(cloudMocks.addAgentAccount).toHaveBeenCalledWith({ agent: "cursor", credentialType: "api_key", secret: "cursor-key" });
		await waitFor(() => expect(onClose).toHaveBeenCalled());

		renderPanel("cursor", { id: "account-2" });
		await user.type(screen.getAllByPlaceholderText("Paste your Cursor API key").at(-1) as HTMLElement, "other-key{Enter}");
		expect(cloudMocks.replaceAgentAccountCredential).toHaveBeenCalledWith("account-2", { credentialType: "api_key", secret: "other-key" });
		expect(await screen.findByRole("alert")).toHaveTextContent("state: invalid");
		expect(cloudMocks.putUserAgentConnection).not.toHaveBeenCalled();
	});

	it("signs an account in again only with its own kind of login", async () => {
		renderPanel("claude-code", { id: "account-2", credentialType: "api_key" });
		// An API key account: no browser login or setup token, which the
		// control plane would refuse as another kind of login.
		expect(screen.getByPlaceholderText("sk-ant-…")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Log in with Anthropic" })).toBeNull();
		expect(screen.queryByText("Or use")).toBeNull();
	});

	it("waits for the validated provider but not an unrelated accounts observer in single-login mode", async () => {
		const list = Promise.withResolvers<unknown>();
		const provider = Promise.withResolvers<unknown>();
		cloudMocks.listAgentAccounts.mockReturnValueOnce(list.promise);
		cloudMocks.listUserProviderConnections.mockReturnValueOnce(provider.promise);
		const { client, onClose } = renderPanel("codex");
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(client.getQueryState(providerConnectionsQueryKey)?.fetchStatus).toBe("fetching");
		expect(onClose).not.toHaveBeenCalled();
		await act(async () => provider.resolve({ providerConnections: [{ provider: "codex", label: "default", validationState: "valid" }] }));
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(client.getQueryState(cloudAgentAccountsQueryKey)?.fetchStatus).toBe("fetching");
		await act(async () => list.resolve({ agentAccounts: [] }));
	});

	it.each([undefined, replacement])("does not confirm a default login with a missing provider (%j)", async (account) => {
		cloudMocks.listUserProviderConnections.mockResolvedValueOnce({ providerConnections: [] });
		const { onClose } = renderPanel("codex", account);
		if (account) await userEvent.type(screen.getByLabelText("Access token"), "synthetic{Enter}");
		else await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toBeVisible();
		await userEvent.keyboard("{Enter}");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it.each(["pending", "failed"])("confirms a non-default row while the default provider read is %s", async (state) => {
		const provider = Promise.withResolvers<unknown>();
		cloudMocks.listUserProviderConnections.mockReturnValueOnce(provider.promise);
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [{ ...saved, isDefault: false }] });
		const { onClose } = renderPanel("codex", replacement);
		await userEvent.type(screen.getByLabelText("Access token"), "synthetic{Enter}");
		if (state === "failed") await act(async () => provider.reject(new Error("Offline")));
		expect(onClose).toHaveBeenCalledTimes(1);
		if (state === "pending") await act(async () => provider.resolve({ providerConnections: [] }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("keeps the harness pinned through a failed account confirmation and retry", async () => {
		const pending = vi.fn();
		const onClose = vi.fn();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(cloudAgentAccountsQueryKey, []);
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [] })
			.mockResolvedValueOnce({ agentAccounts: [{ ...saved, credentialType: "auth_json", isDefault: false }] });
		render(<QueryClientProvider client={client}>
			<CloudHarnessLoginPanel agent="codex" account={{ id: "new" }} onClose={onClose} onPendingChange={pending} />
		</QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(pending.mock.calls).toEqual([[true]]);
		await userEvent.click(retry);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(pending.mock.calls).toEqual([[true], [false]]);
	});

	it.each(["login", "add", "replace", "retry", "browser", "browser add"])("isolates %s across a same-URL user switch", async (step) => {
		const pending = Promise.withResolvers<unknown>();
		const onClose = vi.fn();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const browser = step === "browser" || step === "browser add";
		const account = step === "replace" || step === "retry" ? replacement
			: step === "add" || step === "browser add" ? { id: "new" } : undefined;
		const panel = () => <QueryClientProvider client={client}>
			<ObservedLogin agent="codex" account={account} onClose={onClose} />
		</QueryClientProvider>;
		client.setQueryData(providerConnectionsQueryKey, []);
		client.setQueryData(cloudAgentAccountsQueryKey, []);
		const view = render(panel());
		if (browser) {
			bridgeMocks.connectProviderAuth.mockReturnValueOnce(pending.promise);
			await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		} else if (step === "login" || step === "add") {
			const action = step === "login" ? cloudMocks.putUserAgentConnection : cloudMocks.addAgentAccount;
			action.mockReturnValueOnce(pending.promise);
			await userEvent.click(screen.getByRole("button", { name: "OpenAI API key" }));
			await userEvent.type(screen.getByLabelText("API key"), "synthetic{Enter}");
			expect(action).toHaveBeenCalledTimes(1);
		} else {
			if (step === "retry") {
				cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [] }).mockReturnValueOnce(pending.promise);
			} else {
				cloudMocks.replaceAgentAccountCredential.mockReturnValueOnce(pending.promise);
			}
			await userEvent.type(screen.getByLabelText("Access token"), "synthetic{Enter}");
			expect(cloudMocks.replaceAgentAccountCredential).toHaveBeenCalledTimes(1);
			if (step === "retry") await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
		}
		identity.userId = "other";
		view.rerender(panel());
		if (browser) expect(bridgeMocks.cancelProviderAuth).toHaveBeenCalledTimes(1);
		const reads = cloudMocks.listUserProviderConnections.mock.calls.length;
		const result = browser ? (account ? { accountId: browserRow.id } : undefined)
			: { agentAccount: saved, providerConnection: saved, agentAccounts: [saved] };
		await act(async () => pending.resolve(result));
		expect(cloudMocks.listUserProviderConnections).toHaveBeenCalledTimes(reads);
		expect(identity.unboundWrite).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
		expect(screen.queryByDisplayValue("synthetic")).toBeNull();
		expect(onClose).not.toHaveBeenCalled();
	});

	it("does not submit a credential while the Cloud client is unavailable", async () => {
		identity.ready = false;
		renderPanel("codex", replacement);
		await userEvent.type(screen.getByLabelText("Access token"), "synthetic{Enter}");
		expect(identity.unboundWrite).not.toHaveBeenCalled();
		expect(cloudMocks.replaceAgentAccountCredential).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Save and verify" })).toBeDisabled();
	});

	it("leaves a new panel alone when an old Cloud refresh fails after switching views", async () => {
		const old = Promise.withResolvers<unknown>();
		cloudMocks.listUserProviderConnections.mockReturnValueOnce(old.promise);
		const previous = renderPanel("codex");
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		previous.unmount();
		const current = renderPanel("codex");
		await act(async () => old.reject(new Error("Offline")));
		expect(previous.onClose).not.toHaveBeenCalled();
		expect(current.onClose).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("button", { name: "Log in with ChatGPT" })).toBeEnabled();
	});

	it("waits for the initial accounts before starting a new browser login and checks a post-save read", async () => {
		const initial = Promise.withResolvers<unknown>();
		const old = [{ ...saved, id: "existing", credentialType: "auth_json" }];
		cloudMocks.listAgentAccounts.mockReturnValueOnce(initial.promise)
			.mockResolvedValueOnce({ agentAccounts: old })
			.mockResolvedValueOnce({ agentAccounts: [...old, { ...old[0], id: "new-id" }] });
		const onClose = vi.fn();
		render(<QueryClientProvider client={new QueryClient()}>
			<ObservedLogin agent="codex" account={{ id: "new" }} onClose={onClose} />
		</QueryClientProvider>);
		const browser = screen.getByRole("button", { name: "Log in with ChatGPT" });
		expect(browser).toBeDisabled();
		expect(screen.getByRole("button", { name: "OpenAI API key" })).toBeEnabled();
		await act(async () => initial.resolve({ agentAccounts: old }));
		await waitFor(() => expect(browser).toBeEnabled());
		await userEvent.click(browser);
		expect(cloudMocks.listAgentAccounts).toHaveBeenCalledTimes(2);
		expect(onClose).not.toHaveBeenCalled();
		await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledTimes(1);
	});

	it("keeps Retry and Cancel mounted when the replaced Cloud account disappears", async () => {
		identity.accounts = true;
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(providerConnectionsQueryKey, []);
		client.setQueryData(cloudAgentAccountsQueryKey, [{ ...saved, validationState: "invalid" }]);
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [] });
		render(<QueryClientProvider client={client}><TooltipProvider>
			<CloudHarnessContent focusAgentId="codex" search="" />
		</TooltipProvider></QueryClientProvider>);
		await userEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
		await userEvent.type(screen.getByLabelText("Access token"), "synthetic{Enter}");
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
		await userEvent.click(retry);
		await waitFor(() => expect(screen.queryByTestId("cloud-harness-login")).toBeNull());
		expect(screen.getByRole("button", { name: "Add account" })).toBeEnabled();
		expect(cloudMocks.replaceAgentAccountCredential).toHaveBeenCalledTimes(1);
	});

	it.each(["retry", "user", "url"])("handles a provider reset during confirmation followed by a %s change", async (change) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(providerConnectionsQueryKey, []);
		cloudMocks.putUserAgentConnection.mockResolvedValueOnce({ providerConnection: saved });
		const blocked = Promise.withResolvers<unknown>();
		cloudMocks.listUserProviderConnections.mockReturnValueOnce(blocked.promise);
		const page = () => <QueryClientProvider client={client}><TooltipProvider>
			<CloudHarnessContent focusAgentId="codex" search="" />
		</TooltipProvider></QueryClientProvider>;
		const view = render(page());
		await userEvent.click(await screen.findByRole("button", { name: "Login" }));
		await userEvent.click(screen.getByRole("button", { name: "OpenAI API key" }));
		const form = screen.getByTestId("cloud-harness-login");
		await userEvent.type(screen.getByLabelText("API key"), "synthetic{Enter}");
		expect(screen.queryByDisplayValue("synthetic")).toBeNull();
		cloudMocks.listUserProviderConnections.mockRejectedValueOnce(new Error("Offline"));
		await act(async () => { await client.resetQueries({ queryKey: providerConnectionsQueryKey, exact: true }); });
		await act(async () => blocked.resolve({ providerConnections: [] }));
		expect(await screen.findByText(/Offline/)).toBeVisible();
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(screen.getByTestId("cloud-harness-login")).toBe(form);
		if (change === "retry") {
			await userEvent.click(retry);
			expect(await screen.findByRole("button", { name: "Log in again" })).toBeVisible();
		} else {
			if (change === "user") identity.userId = "other";
			else identity.baseUrl = "https://other.example.test";
			view.rerender(page());
			expect(screen.queryByTestId("cloud-harness-login")).toBeNull();
			expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
			expect(screen.queryByDisplayValue("synthetic")).toBeNull();
		}
		expect(cloudMocks.putUserAgentConnection).toHaveBeenCalledTimes(1);
	});

	it("keeps the Cloud Settings form mounted for retry after a provider refetch error", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(providerConnectionsQueryKey, []);
		cloudMocks.listUserProviderConnections.mockRejectedValueOnce(new Error("Offline"));
		render(<QueryClientProvider client={client}><TooltipProvider>
			<CloudHarnessContent focusAgentId="codex" search="" />
		</TooltipProvider></QueryClientProvider>);
		await userEvent.click(await screen.findByRole("button", { name: "Login" }));
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(await screen.findByText(/Offline/)).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByRole("button", { name: "Log in again" })).toBeVisible();
		expect(screen.queryByText(/Offline/)).toBeNull();
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledTimes(1);
	});

	it("does not confirm a new browser login from another valid account", async () => {
		const old = [{ ...saved, id: "old", credentialType: "auth_json" }];
		const renamed = { ...old[0], updatedAt: "2026-10-10T00:00:00Z", name: "Renamed" };
		const added = { ...old[0], id: "added" };
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [renamed, { ...added, validationState: "pending" }] })
			.mockResolvedValueOnce({ agentAccounts: [renamed, added] });
		const { onClose } = renderPanel("codex", { id: "new" }, old);
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
		await userEvent.keyboard("{Enter}");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledTimes(1);
	});

	it.each(["accounts", "provider"])("checks the saved browser ID through late Cancel and concurrent additions (%s first)", async (first) => {
		const save = Promise.withResolvers<{ accountId: string }>();
		const list = Promise.withResolvers<unknown>();
		const provider = Promise.withResolvers<unknown>();
		bridgeMocks.connectProviderAuth.mockReturnValueOnce(save.promise);
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [concurrentRow] })
			.mockResolvedValueOnce({ agentAccounts: [concurrentRow, { ...browserRow, validationState: "pending" }] })
			.mockReturnValueOnce(list.promise);
		const { onClose } = renderPanel("codex", { id: "new" });
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		await userEvent.keyboard("{Escape}");
		await act(async () => save.resolve({ accountId: browserRow.id }));
		expect(onClose).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(onClose).not.toHaveBeenCalled();
		cloudMocks.listUserProviderConnections.mockReturnValueOnce(provider.promise);
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		const rows = first === "accounts" ? [browserRow, concurrentRow] : [concurrentRow, browserRow];
		const finishList = () => list.resolve({ agentAccounts: rows });
		const finishProvider = () => provider.resolve({ providerConnections: [{ provider: "codex", label: "default", validationState: "valid" }] });
		await act(async () => (first === "accounts" ? finishList() : finishProvider()));
		expect(onClose).not.toHaveBeenCalled();
		await act(async () => (first === "accounts" ? finishProvider() : finishList()));
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(bridgeMocks.connectProviderAuth).toHaveBeenCalledTimes(1);
	});

	it.each([browserRow.id, concurrentRow.id])("requires a browser replacement to confirm the requested ID (%s)", async (accountId) => {
		bridgeMocks.connectProviderAuth.mockResolvedValueOnce({ accountId });
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [browserRow, concurrentRow] });
		const { onClose } = renderPanel("codex", browserRow, [browserRow, concurrentRow]);
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(onClose).toHaveBeenCalledTimes(accountId === browserRow.id ? 1 : 0);
	});

	it("does not mistake a malformed browser result for a legacy addition", async () => {
		bridgeMocks.connectProviderAuth.mockResolvedValueOnce({ accountId: "new" });
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [concurrentRow] });
		const { onClose } = renderPanel("codex", { id: "new" });
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
	});

	it("keeps an ambiguous legacy browser addition unconfirmed even if one candidate disappears", async () => {
		bridgeMocks.connectProviderAuth.mockResolvedValueOnce(undefined);
		const added = { ...saved, id: "added", credentialType: "auth_json" };
		cloudMocks.listAgentAccounts.mockResolvedValueOnce({ agentAccounts: [added, { ...added, id: "other" }] })
			.mockResolvedValueOnce({ agentAccounts: [added] });
		const { onClose } = renderPanel("codex", { id: "new" });
		await userEvent.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(await screen.findByRole("button", { name: "Retry" })).toHaveFocus();
		await userEvent.keyboard("{Enter}");
		expect(onClose).not.toHaveBeenCalled();
	});

	it("retries a failed account refresh without resubmitting the credential or accepting a stale row", async () => {
		const old = [{ ...saved, validationState: "invalid" }];
		cloudMocks.listAgentAccounts.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ agentAccounts: old });
		const { onClose } = renderPanel("codex", replacement, old);
		await userEvent.type(screen.getByLabelText("Access token"), "synthetic{Enter}");
		for (let attempt = 0; attempt < 2; attempt++) {
			const retry = await screen.findByRole("button", { name: "Retry" });
			expect(screen.getByRole("alert")).toBeVisible();
			expect(onClose).not.toHaveBeenCalled();
			await userEvent.click(retry);
		}
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(cloudMocks.replaceAgentAccountCredential).toHaveBeenCalledTimes(1);
	});

	it.each(["accounts", "provider"])("verifies Codex access token replacement before closing (%s first) without waiting for limits", async (first) => {
		const limits = Promise.withResolvers<unknown>();
		const accounts = Promise.withResolvers<unknown>();
		const provider = Promise.withResolvers<unknown>();
		cloudMocks.listAgentAccountLimits.mockReturnValueOnce(limits.promise);
		cloudMocks.listAgentAccounts.mockReturnValueOnce(accounts.promise);
		cloudMocks.listUserProviderConnections.mockReturnValueOnce(provider.promise);
		const { client, onClose } = renderPanel("codex", replacement);
		const field = screen.getByLabelText("Access token");
		expect(field).toHaveAttribute("type", "password");
		expect(screen.queryByRole("button", { name: "OpenAI API key" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Log in with ChatGPT" })).toBeNull();
		await userEvent.type(field, " synthetic{Enter}");
		expect(cloudMocks.replaceAgentAccountCredential).toHaveBeenCalledWith("saved", { credentialType: "access_token", secret: "synthetic" });
		const finishAccounts = () => accounts.resolve({ agentAccounts: [saved] });
		const finishProvider = () => provider.resolve({ providerConnections: [{ provider: "codex", label: "default", validationState: "valid" }] });
		await act(async () => (first === "accounts" ? finishAccounts : finishProvider)());
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByRole("status")).toBeVisible();
		await act(async () => (first === "accounts" ? finishProvider : finishAccounts)());
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(client.getQueryState(limitsKey)?.fetchStatus).toBe("fetching");
		await act(async () => limits.resolve({ agentAccountLimits: [] }));
	});

	it("follows a manual Cloud limits refresh that supersedes a pending sign-in read", async () => {
		const old = Promise.withResolvers<unknown>();
		const latest = Promise.withResolvers<unknown>();
		cloudMocks.listAgentAccounts.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
		const { client, onClose } = renderPanel("codex", replacement);
		const actions = renderHook(() => useCloudAgentAccountActions(), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await userEvent.type(screen.getByLabelText("Access token"), "synthetic{Enter}");
		await act(async () => { void actions.result.current.refreshLimits(); });
		expect(cloudMocks.listAgentAccounts).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(onClose).not.toHaveBeenCalled();
		await act(async () => latest.resolve({ agentAccounts: [saved] }));
		expect(onClose).toHaveBeenCalledTimes(1);
		await act(async () => old.resolve({ agentAccounts: [] }));
		expect(client.getQueryData(cloudAgentAccountsQueryKey)).toEqual([saved]);
	});

	it("signs a subscription account in again with the browser login or its setup token", async () => {
		renderPanel("claude-code", { id: "account-3", credentialType: "oauth_token" });
		expect(screen.getByRole("button", { name: "Log in with Anthropic" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Anthropic API key" })).toBeNull();
	});
});
