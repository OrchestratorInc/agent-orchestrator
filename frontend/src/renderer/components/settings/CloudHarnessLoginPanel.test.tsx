import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
		bridgeMocks.cancelProviderAuth.mockReset();
		cloudMocks.putUserAgentConnection.mockReset();
		cloudMocks.addAgentAccount.mockReset();
		cloudMocks.replaceAgentAccountCredential.mockReset();
		bridgeMocks.openExternal.mockReset();
	});

	it.each([false, true])("never requests hosted Google login with stored availability %s", available => {
		bridgeMocks.providerAuthAvailable.mockResolvedValue(available);
		renderPanel("agy");
		expect(screen.queryByRole("button", { name: "Log in with Google" })).toBeNull();
		expect(bridgeMocks.providerAuthAvailable).not.toHaveBeenCalled();
		expect(bridgeMocks.connectProviderAuth).not.toHaveBeenCalled();
	});

	it("defaults Claude Code to logging in with Anthropic and offers the fallbacks", () => {
		renderPanel();
		expect(screen.getByRole("button", { name: "Log in with Anthropic" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Setup token" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Anthropic API key" })).toBeInTheDocument();
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("refuses hosted authentication before opening a browser or supplying an account", async () => {
		const { onClose } = renderPanel();
		await userEvent.click(screen.getByRole("button", { name: "Log in with Anthropic" }));
		expect(await screen.findByRole("alert")).toBeInTheDocument();
		expect(bridgeMocks.connectProviderAuth).not.toHaveBeenCalled();
		expect(bridgeMocks.openExternal).not.toHaveBeenCalled();
		expect(cloudMocks.addAgentAccount).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});

	it("leaves nothing to cancel when the panel leaves before any browser login", () => {
		const { unmount } = renderPanel();
		unmount();
		expect(bridgeMocks.cancelProviderAuth).not.toHaveBeenCalled();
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

	it("signs a subscription account in again with the browser login or its setup token", async () => {
		renderPanel("claude-code", { id: "account-3", credentialType: "oauth_token" });
		expect(screen.getByRole("button", { name: "Log in with Anthropic" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Anthropic API key" })).toBeNull();
	});
});
