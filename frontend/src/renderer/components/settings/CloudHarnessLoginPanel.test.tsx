import { StrictMode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudAgentAccountsQueryKey, cloudAgentAccountLimitsQueryKey } from "../../hooks/useCloudAgentAccounts";
import { appI18n } from "../../i18n";
import { CloudHarnessLoginPanel, type CloudHarness, type CloudHarnessLoginAccount } from "./CloudHarnessLoginPanel";

const bridgeMocks = vi.hoisted(() => ({
	providerAuthAvailable: vi.fn(),
	connectProviderAuth: vi.fn(),
	cancelProviderAuth: vi.fn(),
	openExternal: vi.fn(),
}));

const cloudMocks = vi.hoisted(() => ({
	putUserAgentConnection: vi.fn(),
	addAgentAccount: vi.fn(),
	replaceAgentAccountCredential: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
	aoBridge: {
		app: { openExternal: bridgeMocks.openExternal },
		cloud: {
			providerAuthAvailable: bridgeMocks.providerAuthAvailable,
			connectProviderAuth: bridgeMocks.connectProviderAuth,
			cancelProviderAuth: bridgeMocks.cancelProviderAuth,
		},
	},
}));

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: {
			putUserAgentConnection: cloudMocks.putUserAgentConnection,
			addAgentAccount: cloudMocks.addAgentAccount,
			replaceAgentAccountCredential: cloudMocks.replaceAgentAccountCredential,
		},
		ready: true,
		baseUrl: "https://cloud.example.test",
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

function renderPanel(agent: CloudHarness = "claude-code", account?: CloudHarnessLoginAccount) {
	const onClose = vi.fn();
	const view = render(
		<QueryClientProvider client={new QueryClient()}>
			<CloudHarnessLoginPanel agent={agent} account={account} onClose={onClose} />
		</QueryClientProvider>,
	);
	return { onClose, unmount: view.unmount };
}

describe("CloudHarnessLoginPanel", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		bridgeMocks.providerAuthAvailable.mockReset().mockResolvedValue(false);
		bridgeMocks.connectProviderAuth.mockReset();
		bridgeMocks.cancelProviderAuth.mockReset().mockResolvedValue(undefined);
		cloudMocks.putUserAgentConnection.mockReset();
		cloudMocks.addAgentAccount.mockReset();
		cloudMocks.replaceAgentAccountCredential.mockReset();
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

	it("ignores a cancelled attempt that finishes during a retry and closes only after the current login refreshes", async () => {
		let finishOld!: () => void;
		let finishRetry!: () => void;
		bridgeMocks.connectProviderAuth
			.mockImplementationOnce(() => new Promise<void>((resolve) => { finishOld = resolve; }))
			.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRetry = resolve; }));
		bridgeMocks.cancelProviderAuth.mockResolvedValue(undefined);
		const onClose = vi.fn();
		const user = userEvent.setup();
		render(<StrictMode><QueryClientProvider client={new QueryClient()}>
			<CloudHarnessLoginPanel agent="codex" onClose={onClose} />
		</QueryClientProvider></StrictMode>);
		await user.click(screen.getByRole("button", { name: "Log in with ChatGPT" }));
		expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
		await user.keyboard("{Escape}");
		expect(screen.getByRole("button", { name: "Log in with ChatGPT" })).toHaveFocus();
		await user.keyboard("{Enter}");
		await act(async () => finishOld());
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByRole("status")).toHaveTextContent("Waiting for browser");
		await act(async () => finishRetry());
		expect(onClose).toHaveBeenCalledTimes(1);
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
		cloudMocks.addAgentAccount.mockResolvedValue({ agentAccount: { validationState: "valid" } });
		cloudMocks.replaceAgentAccountCredential.mockResolvedValue({ agentAccount: { validationState: "invalid" } });
		const user = userEvent.setup();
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

	it("replaces a Codex access token with the same credential type and lets limits refresh in the background", async () => {
		const client = new QueryClient();
		let finishLimits!: () => void;
		let finishAccounts!: () => void;
		const accounts = new QueryObserver(client, {
			queryKey: cloudAgentAccountsQueryKey, initialData: "old", staleTime: Infinity,
			queryFn: () => new Promise<string>((resolve) => { finishAccounts = () => resolve("updated"); }),
		});
		const limits = new QueryObserver(client, {
			queryKey: cloudAgentAccountLimitsQueryKey("https://cloud.example.test", "user"), initialData: [], staleTime: Infinity,
			queryFn: () => new Promise<never[]>((resolve) => { finishLimits = () => resolve([]); }),
		});
		const unsubscribeAccounts = accounts.subscribe(() => {});
		const unsubscribeLimits = limits.subscribe(() => {});
		const onClose = vi.fn();
		cloudMocks.replaceAgentAccountCredential.mockResolvedValue({ agentAccount: { validationState: "valid" } });
		try {
			render(<QueryClientProvider client={client}>
				<CloudHarnessLoginPanel agent="codex" account={{ id: "saved", credentialType: "access_token" }} onClose={onClose} />
			</QueryClientProvider>);
			const field = screen.getByLabelText("Access token");
			expect(field).toHaveAttribute("type", "password");
			expect(screen.queryByRole("button", { name: "OpenAI API key" })).toBeNull();
			expect(screen.queryByRole("button", { name: "Log in with ChatGPT" })).toBeNull();
			await userEvent.type(field, " synthetic{Enter}");
			expect(cloudMocks.replaceAgentAccountCredential).toHaveBeenCalledWith("saved", { credentialType: "access_token", secret: "synthetic" });
			expect(onClose).not.toHaveBeenCalled();
			await act(async () => finishAccounts());
			expect(onClose).toHaveBeenCalledTimes(1);
			expect(limits.getCurrentResult().isFetching).toBe(true);
		} finally {
			finishLimits?.();
			unsubscribeAccounts();
			unsubscribeLimits();
		}
	});

	it("signs a subscription account in again with the browser login or its setup token", async () => {
		renderPanel("claude-code", { id: "account-3", credentialType: "oauth_token" });
		expect(screen.getByRole("button", { name: "Log in with Anthropic" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Anthropic API key" })).toBeNull();
	});
});
