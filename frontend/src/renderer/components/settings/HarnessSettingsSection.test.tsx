import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { connectHost, disconnectHost } from "../../lib/host-clients";
import { isAgentLoginPending, resetAgentLoginLifecycle } from "../../lib/agent-login-lifecycle";
import { appI18n } from "../../i18n";
import { cacheAgentReadiness, agentReadinessQueryKey, useAgentReadinessQuery, type AgentReadiness } from "../../hooks/useAgentReadinessQuery";
import { agentAccountsQueryKey, agentAccountsQueryKeyFor, useAgentAccountActions } from "../../hooks/useAgentAccounts";
import type { TerminalSessionState } from "../../hooks/useTerminalSession";
import { agentReadiness } from "../../test/agent-readiness-fixtures";
import { useUiStore } from "../../stores/ui-store";
import { harnessAutoUpdateStorageKey, useHarnessAutoUpdateStore } from "../../stores/harness-auto-update-store";
import { TooltipProvider } from "../ui/tooltip";
import { HarnessSettingsSection } from "./HarnessSettingsSection";

// Cloud sign-in state for the cloud login rows. Signed out by default, which
// leaves every row on its local-only controls.
const cloudMocks = vi.hoisted(() => ({
	cloudEnabled: false,
	org: undefined as { id: string } | undefined,
	connections: [] as Array<{ provider: string; label?: string; validationState: string }>,
}));

vi.mock("../../hooks/useCloudGate", () => ({
	useCloudGate: () => ({ cloudEnabled: cloudMocks.cloudEnabled, localEnabled: true, client: "" }),
}));

vi.mock("../../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({ org: cloudMocks.org, isLoading: false, error: null, ready: cloudMocks.org !== undefined }),
}));

vi.mock("../../hooks/useProviderConnections", async (importOriginal) => ({
	...await importOriginal<typeof import("../../hooks/useProviderConnections")>(),
	useProviderConnections: () => ({ data: cloudMocks.connections, isSuccess: true }),
}));

// A connected remote host, off by default; the remote diagnostics test turns it on.
const hostMocks = vi.hoisted(() => {
	const remoteGET = vi.fn();
	const remotePOST = vi.fn();
	// One object, like the real per-host client cache: a fresh one each call
	// would change the component's client every render.
	return { connected: [] as string[], remoteGET, remotePOST, remote: { GET: remoteGET, POST: remotePOST } };
});
vi.mock("../../hooks/useHostConnection", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useHostConnection")>()),
	useConnectedHosts: () => hostMocks.connected,
}));
vi.mock("../../lib/host-clients", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/host-clients")>();
	return {
		...actual,
		clientForHost: (hostId: string) => (hostId === "remote-1" ? (hostMocks.remote as never) : actual.clientForHost(hostId)),
		clientForSessionHost: (hostId?: string) => (hostId === "remote-1" ? (hostMocks.remote as never) : actual.clientForSessionHost(hostId)),
	};
});

// Claude Code and Codex list their subscription accounts on the Account tab.
// Most tests here use them as sample harnesses for the Account card every
// other harness shows, so no harness has accounts unless a test turns them on.
const accountMocks = vi.hoisted(() => ({ enabled: false }));
vi.mock("../../hooks/useAgentAccounts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useAgentAccounts")>();
	return { ...actual, agentAccountProviderFor: (harness: string | undefined) => (accountMocks.enabled ? actual.agentAccountProviderFor(harness) : null) };
});

const { terminalFocusRequested, terminalStateCallback, terminalMuxFactory } = vi.hoisted(() => ({
	terminalFocusRequested: { value: false },
	terminalMuxFactory: { value: undefined as undefined | (() => unknown) },
	terminalStateCallback: { value: undefined as ((state: TerminalSessionState) => void) | undefined },
}));

vi.mock("../TerminalPane", () => ({
	TerminalPane: ({ focusRequested, onTerminalStateChange, createMux }: { focusRequested?: boolean; onTerminalStateChange?: (state: TerminalSessionState) => void; createMux?: () => unknown }) => {
		terminalMuxFactory.value = createMux;
		terminalFocusRequested.value = focusRequested === true;
		terminalStateCallback.value = onTerminalStateChange;
		return (
			<div data-testid="inline-terminal-body">
				<button onClick={() => onTerminalStateChange?.("exited")}>Complete login terminal</button>
			</div>
		);
	},
}));

function catalogWithInstalled(...installed: string[]) {
	return {
		agents: [
			{ id: "claude-code", label: "Claude Code" },
			{ id: "codex", label: "Codex" },
			{ id: "cursor", label: "Cursor" },
			{ id: "goose", label: "Goose" },
			{ id: "codewhale", label: "Codewhale" },
		].map((agent) => ({
			...agent,
			installation: { state: installed.includes(agent.id) ? "installed" : "not_installed", freshness: "fresh", reason: "", reasonCode: "", attemptedAt: null, checkedAt: null },
			authentication: { state: "unknown", freshness: "fresh", reason: "", reasonCode: "", attemptedAt: null, checkedAt: null },
			effectiveReadiness: installed.includes(agent.id) ? "ready" : "not_ready",
			usageCount: 0,
		})),
	};
}

const catalog = catalogWithInstalled("claude-code");
// Login workflows require a confirmed logged-out observation, not "unknown".
catalog.agents[0].authentication.state = "unauthorized";
catalog.agents[0].effectiveReadiness = "not_ready";

const plans = {
	agents: [
		{
			agentId: "claude-code", available: true, automatic: true, method: "homebrew",
			command: "brew install --cask claude-code", documentationUrl: "https://code.claude.com/docs/en/installation",
			methods: [{ id: "homebrew", label: "Homebrew", available: true, recommended: true, command: "brew install --cask claude-code", reinstallAvailable: true, reinstallCommand: "brew reinstall --cask claude-code" }],
		},
		{
			agentId: "codex", available: true, automatic: true, method: "homebrew",
			command: "brew install --cask codex", documentationUrl: "https://github.com/openai/codex",
			methods: [
				{ id: "homebrew", label: "Homebrew", available: true, recommended: true, command: "brew install --cask codex", reinstallAvailable: true, reinstallCommand: "brew reinstall --cask codex" },
				{ id: "npm", label: "npm", available: true, recommended: false, command: "npm install -g @openai/codex", expectedDestination: "/Users/test/.npm/bin", reinstallAvailable: true, reinstallCommand: "npm install -g @openai/codex --force" },
			],
		},
		{
			agentId: "aider", available: true, automatic: true, method: "pipx",
			command: "pipx install aider-chat", documentationUrl: "https://aider.chat/docs/install.html",
			methods: [{ id: "pipx", label: "pipx", available: true, recommended: true, command: "pipx install aider-chat", reinstallAvailable: true, reinstallCommand: "pipx reinstall aider-chat" }],
		},
		{
			agentId: "cursor", available: true, automatic: true, method: "official-installer",
			command: "bash <downloaded from https://cursor.com/install>", documentationUrl: "https://cursor.com/cli",
			methods: [{ id: "official-installer", label: "Official installer", available: true, recommended: true, command: "bash <downloaded from https://cursor.com/install>", reinstallAvailable: false, reinstallReason: "No headless reinstall" }],
		},
		{
			agentId: "goose", available: true, automatic: true, method: "official-installer",
			command: "pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <downloaded from https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1>",
			documentationUrl: "https://goose-docs.ai/docs/getting-started/installation/",
			methods: [{ id: "official-installer", label: "Official installer", available: true, recommended: true, command: "pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <downloaded from https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1>", reinstallAvailable: false, reinstallReason: "No headless reinstall" }],
		},
		{
			agentId: "codewhale", available: false, automatic: false, method: "manual",
			reason: "AO does not automatically install Codewhale.", documentationUrl: "https://github.com/Hmbown/Codewhale",
			methods: [{ id: "manual", label: "Manual", available: false, recommended: true, reason: "AO does not automatically install Codewhale.", reinstallAvailable: false }],
		},
	],
};

function ReadinessSelector({ agentId }: { agentId: string }) {
	const readiness = useAgentReadinessQuery();
	return (
		<div data-testid="originating-selector">
			{readiness.data?.agents.find((agent) => agent.id === agentId)?.effectiveReadiness}
		</div>
	);
}

/** The list row for a harness. The first render shows bare labels before the rows mount; wait for the row itself. */
async function findListRow(agentId: string): Promise<HTMLElement> {
	return waitFor(() => {
		const row = document.querySelector<HTMLElement>(`button[data-agent="${agentId}"]`);
		if (!row) throw new Error(`harness row ${agentId} has not rendered`);
		return row;
	});
}

/** Opens a harness from the list (unless its page is already open) and returns its page. */
async function findAgentRow(agentId: string): Promise<HTMLElement> {
	const page = document.querySelector<HTMLElement>(`div[data-agent="${agentId}"]`);
	if (page) return page;
	if (document.querySelector("div[data-agent]")) backToList();
	fireEvent.click(await findListRow(agentId));
	return waitFor(() => {
		const detail = document.querySelector<HTMLElement>(`div[data-agent="${agentId}"]`);
		if (!detail) throw new Error(`harness page ${agentId} has not opened`);
		return detail;
	});
}

/** Returns from a harness page to the list. */
function backToList() {
	fireEvent.click(screen.getByRole("button", { name: "All harnesses" }));
}

function renderSection(focusAgentId?: string, selectorAgentId?: string, initialView?: "local" | "cloud", client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	const view = render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				{selectorAgentId ? <ReadinessSelector agentId={selectorAgentId} /> : null}
				<HarnessSettingsSection focusAgentId={focusAgentId} initialView={initialView} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return { ...view, client };
}

function readyCatalog() {
	const readiness = catalogWithInstalled("claude-code", "codex", "cursor");
	for (const agent of readiness.agents) agent.authentication.state = "authorized";
	return readiness;
}

function mockInstalledOperations(savedMethod?: string, readiness = readyCatalog(), codexInUse?: { liveSessions: number; sessionIds: string[]; level: "safe" | "warn" | "blocked" | "idle" }) {
	const managedPlans = { agents: plans.agents.map((plan) => ({
		...plan,
		methods: plan.methods.map((method) => ({
			...method,
			updateAvailable: method.id !== "official-installer",
			updateReason: method.id === "official-installer" ? "Vendor update is not supported." : "",
		})),
	})) };
	let operationJobs = savedMethod ? [{ target: "codex", method: savedMethod, status: "succeeded", startedAt: "2026-09-24T12:00:00Z" }] : [];
	vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
		if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
		if (path === "/api/v1/agents/installers") return { data: managedPlans } as never;
		if (path === "/api/v1/agents/install-jobs") return { data: { jobs: operationJobs } } as never;
		if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "codex", action: "login", launchMode: "terminal", available: true, logoutCommand: "codex logout" }] } } as never;
		if (path === "/api/v1/agents/{agent}/update-advisory") {
			const agentId = (options as { params: { path: { agent: string } } }).params.path.agent;
			return { data: { agentId, status: agentId === "codex" ? "behind_latest" : "current", currentVersion: "1.2.3", latestVersion: "1.3.0", binaryPath: "~/.local/bin/codex", maintenanceMethod: savedMethod, checkedAt: "2026-10-06T00:00:00Z", ...(agentId === "codex" && codexInUse ? { inUse: codexInUse } : {}) } } as never;
		}
		return { data: undefined } as never;
	});
	vi.mocked(apiClient.POST).mockImplementation(async (path, options) => {
		if (path === "/api/v1/agents/refresh" || path === "/api/v1/agents/readiness/ensure") return { data: readiness } as never;
		if (path === "/api/v1/agents/{agent}/probe") {
			const id = (options as { params: { path: { agent: string } } }).params.path.agent;
			const agent = readiness.agents.find((item) => item.id === id);
			return { data: { agent: { id, authStatus: agent?.authentication.state ?? "unknown" }, supported: true, installed: true } } as never;
		}
		if (path === "/api/v1/agents/{agent}/install") {
			const request = options as { params: { path: { agent: string } }; body: { method: string } };
			const job = { target: request.params.path.agent, method: request.body.method, status: "installing", startedAt: "2026-09-27T12:00:00Z" };
			operationJobs = [job];
			return { data: job } as never;
		}
		return { data: undefined } as never;
	});
}

describe("HarnessSettingsSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		terminalFocusRequested.value = false;
		terminalStateCallback.value = undefined;
		cloudMocks.cloudEnabled = false;
		cloudMocks.org = undefined;
		cloudMocks.connections = [];
		accountMocks.enabled = false;
		window.ao!.clipboard.writeText = vi.fn().mockResolvedValue(undefined);
		vi.spyOn(apiClient, "GET").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.spyOn(apiClient, "POST").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: catalog } as never;
			if (path === "/api/v1/agents/refresh") return { data: catalog } as never;
			if (path === "/api/v1/agents/{agent}/install") {
				return { data: { target: "codex", status: "failed", error: "npm failed" } } as never;
			}
			return { data: undefined } as never;
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps unknown authentication details on the harness page with a clear label", async () => {
		const readiness = readyCatalog();
		readiness.agents.find((agent) => agent.id === "codex")!.authentication.state = "unknown";
		mockInstalledOperations("npm", readiness);
		renderSection();

		const page = await findAgentRow("codex");
		expect(await within(page).findByText("Login status unavailable")).toBeInTheDocument();
	});

	it.each([false, true])("opens login inside the Account tab without a modal or terminal (shortcut: %s)", async (shortcut) => {
		const readiness = readyCatalog();
		readiness.agents.find((agent) => agent.id === "codex")!.authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		const jobs = Promise.withResolvers<void>();
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/install-jobs" && shortcut) await jobs.promise;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "codex", action: "login", available: true, launchMode: "terminal", methods: [{ id: "browser", label: "ChatGPT in browser", secret: false }, { id: "api_key", label: "OpenAI API key", secret: true }] }] } } as never;
			return get(path, options);
		});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider>
			<HarnessSettingsSection focusAgentId={shortcut ? "codex" : undefined} startLogin={shortcut} />
		</TooltipProvider></QueryClientProvider>);
		if (!shortcut) await userEvent.click(await findListRow("codex"));
		if (shortcut) {
			await findListRow("codex");
			await act(async () => jobs.resolve());
		}
		const page = await findAgentRow("codex");
		if (!shortcut) await userEvent.click(within(page).getByRole("button", { name: "Login" }));
		expect(await within(page).findByRole("region", { name: "Sign in to Codex" })).toBeVisible();
		expect(screen.getByRole("tabpanel", { name: "Account" })).toContainElement(screen.getByRole("region", { name: "Sign in to Codex" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.getByRole("button", { name: "ChatGPT in browser" })).toHaveFocus();
		expect(screen.queryByTestId("inline-terminal-body")).toBeNull();
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/auth", expect.anything());
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("region", { name: "Sign in to Codex" })).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Login" }));
		await userEvent.click(within(page).getByRole("tab", { name: "Health" }));
		await userEvent.click(within(page).getByRole("tab", { name: "Account" }));
		expect(screen.queryByRole("region", { name: "Sign in to Codex" })).toBeNull();
		expect(within(page).getByRole("button", { name: "Login" })).toBeEnabled();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	// A chat refused for its login opened this page: the inline sign-in that
	// takes sends the user back to that chat.
	it("returns to the chat waiting on this agent's login once an inline sign-in takes", async () => {
		act(() => useUiStore.setState({
			settingsModal: { scope: "global", section: "harness", focusAgentId: "codex" },
			loginReturn: { sessionId: "s1", agentId: "codex" },
		}));
		const readiness = readyCatalog();
		readiness.agents.find((agent) => agent.id === "codex")!.authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		const post = vi.mocked(apiClient.POST).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		const operation = { id: "inline-login", agentId: "codex", method: "browser", status: "succeeded", expiresAt: "2026-10-27T12:00:00Z" };
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/auth-plans"
			? { data: { plans: [{ agentId: "codex", action: "login", available: true, launchMode: "terminal", methods: [{ id: "browser", label: "ChatGPT in browser", secret: false }] }] } } as never
			: path === "/api/v1/agents/{agent}/auth/operations/{operationId}" ? { data: operation } as never : get(path, options));
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/auth/operations"
			? { data: operation } as never
			: path === "/api/v1/agents/{agent}/probe"
				? { data: { agent: { id: "codex", label: "Codex", authStatus: "authorized" }, supported: true, installed: true } } as never
				: post(path, options));
		try {
			renderSection();
			await userEvent.click(await findListRow("codex"));
			const page = await findAgentRow("codex");
			await userEvent.click(within(page).getByRole("button", { name: "Login" }));
			await userEvent.click(await within(page).findByRole("button", { name: "ChatGPT in browser" }));
			await waitFor(() => expect(useUiStore.getState().loginReturn?.loggedInAt).toBeDefined());
			expect(useUiStore.getState().settingsModal).toBeNull();
		} finally {
			act(() => useUiStore.setState({ loginReturn: null, settingsModal: null }));
		}
	});

	// The CLI's login is the computer's own account: a chat on another saved
	// account is not fixed by it, so it keeps waiting.
	it("keeps the chat waiting when the inline sign-in is not the session's account", async () => {
		act(() => useUiStore.setState({
			settingsModal: { scope: "global", section: "harness", focusAgentId: "codex" },
			loginReturn: { sessionId: "s1", agentId: "codex", accountId: "saved-codex" },
		}));
		const readiness = readyCatalog();
		readiness.agents.find((agent) => agent.id === "codex")!.authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		const post = vi.mocked(apiClient.POST).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		const operation = { id: "inline-login", agentId: "codex", method: "browser", status: "succeeded", expiresAt: "2026-10-27T12:00:00Z" };
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/auth-plans"
			? { data: { plans: [{ agentId: "codex", action: "login", available: true, launchMode: "terminal", methods: [{ id: "browser", label: "ChatGPT in browser", secret: false }] }] } } as never
			: path === "/api/v1/agents/accounts"
				? { data: { accounts: [{ id: "device-codex", provider: "codex", device: true, default: true, signedIn: true }] } } as never
				: path === "/api/v1/agents/{agent}/auth/operations/{operationId}" ? { data: operation } as never : get(path, options));
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/auth/operations"
			? { data: operation } as never
			: path === "/api/v1/agents/{agent}/probe"
				? { data: { agent: { id: "codex", label: "Codex", authStatus: "authorized" }, supported: true, installed: true } } as never
				: post(path, options));
		try {
			renderSection();
			await userEvent.click(await findListRow("codex"));
			const page = await findAgentRow("codex");
			await userEvent.click(within(page).getByRole("button", { name: "Login" }));
			await userEvent.click(await within(page).findByRole("button", { name: "ChatGPT in browser" }));
			expect(await within(page).findByText("Connected")).toBeInTheDocument();
			expect(useUiStore.getState().loginReturn?.loggedInAt).toBeUndefined();
			expect(useUiStore.getState().settingsModal).not.toBeNull();
		} finally {
			act(() => useUiStore.setState({ loginReturn: null, settingsModal: null }));
		}
	});

	// Gemini's Account has no env_ method, but its own key method saves
	// GEMINI_API_KEY in AO's store, so a fresh visit still loads saved keys.
	it("loads saved keys for Gemini's key method and reloads them after a save", async () => {
		const readiness = { agents: [agentReadiness("gemini", "Gemini CLI", { authentication: "unauthorized" })] };
		let keyLoads = 0;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "gemini", action: "login", available: true, launchMode: "terminal", methods: [
				{ id: "gemini_api_key", label: "Google AI Studio API key", secret: true },
				{ id: "native", label: "Other native sign-in", secret: false },
			] }] } } as never;
			if (path === "/api/v1/agents/provider-keys") {
				keyLoads += 1;
				return { data: { keys: [{ name: "GEMINI_API_KEY", label: "Gemini", agents: ["gemini", "opencode", "pi"], configured: keyLoads > 1, checkable: true, device: false, deviceAvailable: true }] } } as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure" || path === "/api/v1/agents/refresh") return { data: readiness } as never;
			if (path === "/api/v1/agents/{agent}/auth/operations") return { data: { id: "login-gemini", agentId: "gemini", method: "gemini_api_key", status: "succeeded", expiresAt: "2026-10-28T12:00:00Z" } } as never;
			if (path === "/api/v1/agents/{agent}/probe") return { data: { agent: { id: "gemini", authStatus: "configured" }, supported: true, installed: true } } as never;
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const page = await findAgentRow("gemini");
		await user.click(await within(page).findByRole("button", { name: "Login" }));
		expect(await within(page).findByText("AO also gives this key to OpenCode, Pi, which read GEMINI_API_KEY.")).toBeVisible();
		expect(keyLoads).toBe(1);

		await user.type(within(page).getByLabelText("API key"), "sk-gemini");
		await user.click(within(page).getByRole("button", { name: "Save and verify" }));
		await waitFor(() => expect(keyLoads).toBe(2));
	});

	// Without the harness there is no sign-in panel, so a key saved for it is
	// listed on its page, where it can still be removed.
	it("removes a key saved for a harness that is not installed", async () => {
		const readiness = { agents: [agentReadiness("codex", "Codex", { installation: "not_installed", authentication: "unknown" })] };
		let removed = false;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/provider-keys") return { data: { keys: [{ name: "OPENAI_API_KEY", label: "OpenAI API key", agents: ["codex", "goose"], configured: !removed, hint: removed ? undefined : "abcd", checkable: true, device: !removed, deviceAvailable: true }] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure" || path === "/api/v1/agents/refresh") return { data: readiness } as never;
			return { data: undefined } as never;
		});
		const remove = vi.spyOn(apiClient, "DELETE").mockImplementation(async () => {
			removed = true;
			return { data: { name: "OPENAI_API_KEY", label: "OpenAI API key", agents: ["codex", "goose"], configured: false, checkable: true, device: false, deviceAvailable: true } } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const page = await findAgentRow("codex");
		expect(await within(page).findByText("Saved, ending abcd · Also set outside AO")).toBeVisible();
		await user.click(within(page).getByRole("button", { name: "Remove" }));
		await user.click(within(page).getByRole("button", { name: "Confirm remove" }));
		expect(remove).toHaveBeenCalledWith("/api/v1/agents/provider-keys/{name}", { params: { path: { name: "OPENAI_API_KEY" } } });
		expect(await within(page).findByText("Removed. Copies an agent saved in its own settings stay there.")).toBeVisible();
		await waitFor(() => expect(within(page).queryByRole("button", { name: "Remove" })).toBeNull());
	});

	it("blocks updates during inline sign-in and releases the guard after cancellation", async () => {
		mockInstalledOperations("npm");
		const login = { id: "login-update-guard", agentId: "codex", method: "browser", status: "running", expiresAt: "2026-10-28T12:00:00Z", loginUrl: "https://auth.openai.com/authorize" };
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "codex", action: "login", available: true, launchMode: "terminal", methods: [{ id: "browser", label: "ChatGPT in browser", secret: false }] }] } } as never;
			if (path === "/api/v1/agents/{agent}/auth/operations/{operationId}") return { data: login } as never;
			return get(path, options);
		});
		const post = vi.mocked(apiClient.POST).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/auth/operations" ? { data: login } as never : post(path, options));
		let finishCancellation!: () => void;
		const cancellation = new Promise<never>((resolve) => { finishCancellation = () => resolve({} as never); });
		vi.spyOn(apiClient, "DELETE").mockReturnValue(cancellation);
		try {
			renderSection();
			const page = await findAgentRow("codex");
			const update = await within(page).findByRole("button", { name: "Update" });
			expect(update).toBeEnabled();
			// Also exercise the handler before React replaces the old Update control.
			act(() => {
				fireEvent.click(within(page).getByRole("button", { name: "Log in again" }));
				fireEvent.click(update);
			});
			const panel = await within(page).findByRole("region", { name: "Sign in to Codex" });
			await userEvent.click(within(panel).getByRole("button", { name: "ChatGPT in browser" }));
			expect(await within(panel).findByRole("button", { name: "Open sign-in page" })).toBeVisible();
			expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
			expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
			await userEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
			expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
			await act(async () => finishCancellation());
			const unlockedUpdate = await within(page).findByRole("button", { name: "Update" });
			expect(unlockedUpdate).toBeEnabled();
			await userEvent.click(unlockedUpdate);
			await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "codex" } }, body: { method: "npm", operation: "update", expectedVersion: "1.3.0" } }));
		} finally {
			finishCancellation();
		}
	});

	it("offers explicit login when authentication is unknown without showing logout", async () => {
		const readiness = readyCatalog();
		readiness.agents.find((agent) => agent.id === "codex")!.authentication.state = "unknown";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/auth-plans"
			? { data: { plans: [{ agentId: "codex", action: "login", available: true, launchMode: "terminal", logoutCommand: "codex logout", methods: [{ id: "browser", label: "ChatGPT in browser", secret: false }] }] } } as never
			: get(path, options));
		renderSection();
		await userEvent.click(await findListRow("codex"));
		const page = await findAgentRow("codex");
		expect(within(page).getByRole("button", { name: "Login" })).toBeEnabled();
		expect(within(page).queryByRole("button", { name: "Log out" })).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Login" }));
		expect(await within(page).findByRole("region", { name: "Sign in to Codex" })).toBeVisible();
	});

	it("turns automatic agent updates on and off from the toolbar, and remembers the choice", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: false });
		renderSection();
		const toggle = await screen.findByRole("switch", { name: "Update agents automatically" });
		expect(toggle.closest("label")?.parentElement).toContainElement(screen.getByRole("textbox", { name: "Search agents" }));
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		expect(toggle).toBeChecked();
		expect(useHarnessAutoUpdateStore.getState().enabled).toBe(true);
		expect(localStorage.getItem(harnessAutoUpdateStorageKey)).toBe("true");
		await userEvent.click(toggle);
		expect(useHarnessAutoUpdateStore.getState().enabled).toBe(false);
	});

	it("updates agents automatically until the user turns it off", async () => {
		localStorage.removeItem(harnessAutoUpdateStorageKey);
		vi.resetModules();
		expect((await import("../../stores/harness-auto-update-store")).useHarnessAutoUpdateStore.getState().enabled).toBe(true);
		localStorage.setItem(harnessAutoUpdateStorageKey, "false");
		vi.resetModules();
		expect((await import("../../stores/harness-auto-update-store")).useHarnessAutoUpdateStore.getState().enabled).toBe(false);
		localStorage.removeItem(harnessAutoUpdateStorageKey);
	});

	it("lists names with a status and update mark, then opens one harness page with its actions", async () => {
		mockInstalledOperations("npm");
		renderSection();
		const listRow = await findListRow("codex");
		expect(listRow).toHaveAccessibleName("Open Codex details");
		expect(await within(listRow).findByRole("img", { name: "v1.3.0 available" })).toBeInTheDocument();
		expect(listRow).toHaveAccessibleDescription("Connected");
		// Versions live on the harness page, not in the list.
		expect(within(listRow).queryByText("v1.2.3")).toBeNull();
		expect(within(listRow).queryByText("v1.3.0 available")).toBeNull();
		// The list only navigates; actions live on the harness page.
		expect(within(listRow).queryByRole("button")).toBeNull();
		listRow.focus();
		await userEvent.keyboard("{Enter}");
		const page = await findAgentRow("codex");
		expect(screen.queryByRole("textbox", { name: "Search agents" })).toBeNull();
		expect(within(page).getByRole("tab", { name: "Account" })).toHaveAttribute("aria-selected", "true");
		expect(within(page).getByRole("button", { name: "Update" })).toBeEnabled();
		expect(within(page).getByText("Installed version")).toBeInTheDocument();
		// A historical install/check date is not a verified update date.
		expect(within(page).queryByText("Last updated")).toBeNull();
		expect(within(page).queryByRole("combobox")).toBeNull();
		expect(within(page).queryByRole("button", { name: "Refresh login" })).toBeNull();
		backToList();
		expect(await findListRow("claude-code")).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Search agents" })).toBeInTheDocument();
	});

	it("lists model metadata without a manual refresh button", async () => {
		mockInstalledOperations("npm");
		const models = {
			agentId: "codex", lastSuccessAt: "2026-10-08T09:00:00Z",
			models: [
				{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", isDefault: true, efforts: ["low", "medium", "high"], contextWindow: 200000, inputs: ["text", "image"] },
				{ id: "gpt-5.3-mini", label: "gpt-5.3-mini", efforts: [] },
			],
		};
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models"
			? { data: models } as never : (get as (path: string, options: unknown) => Promise<never>)(path, options));
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models/refresh"
			? { data: models } as never : (post as (path: string, options: unknown) => Promise<never>)(path, options));
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		const list = await within(page).findByRole("list", { name: "Available models" });
		expect(within(list).getByText("GPT-5.3 Codex")).toBeInTheDocument();
		expect(within(list).queryByText("gpt-5.3-codex")).toBeNull();
		expect(within(list).getByText("Default")).toBeInTheDocument();
		expect(within(list).getByText("Effort: low · medium · high")).toBeInTheDocument();
		// A model without effort levels shows nothing in their place.
		expect(within(list).queryByText("No effort control")).toBeNull();
		// Context remains visible; duplicate IDs and input types are omitted.
		expect(within(list).getAllByText(/Context/)).toHaveLength(1);
		expect(within(list).queryByText(/Inputs/)).toBeNull();
		const unreported = within(list).getByText("gpt-5.3-mini").closest("li") as HTMLElement;
		expect(within(unreported).queryByText(/Context|Inputs|Unknown/)).toBeNull();
		expect(within(page).queryByText("Defaults for new sessions")).toBeNull();
		// The model new Codex sessions start on, when neither the task nor the project names one.
		expect(within(page).getByRole("button", { name: "Default model" })).toBeInTheDocument();
		expect(within(page).queryByRole("button", { name: "Save defaults" })).toBeNull();
		expect(within(list).getByText("Context (tokens): 200,000")).toBeInTheDocument();
		expect(within(page).queryByRole("button", { name: /Refresh/ })).toBeNull();
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/models/refresh", { params: { path: { agent: "codex" }, query: { projectId: undefined, revalidate: undefined, catalogOnly: true } } });
	});


	it.each([
		["memory", "success"], ["memory", "failure"], ["database", "success"], ["database", "failure"],
		["memory", "cancelled"], ["memory", "superseded"],
	])("renders %s cached models before background refresh completes (%s)", async (source, outcome) => {
		mockInstalledOperations("npm");
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["agent-models", "codex", "", "catalog"];
		const cached = { agentId: "codex", models: [{ id: "cached", label: "Cached model" }] };
		if (source === "memory") queryClient.setQueryData(key, cached);
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models"
			? { data: cached } as never : (get as (path: string, options: unknown) => Promise<never>)(path, options));
		let resolveRefresh!: (value: unknown) => void;
		let rejectRefresh!: (reason: Error) => void;
		const pending = new Promise((resolve, reject) => { resolveRefresh = resolve; rejectRefresh = reject; });
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models/refresh"
			? await pending as never : (post as (path: string, options: unknown) => Promise<never>)(path, options));
		renderSection(undefined, undefined, undefined, queryClient);
		const page = await findAgentRow("codex");
		const refreshCalls = () => vi.mocked(apiClient.POST).mock.calls.filter((call: readonly unknown[]) => call[0] === "/api/v1/agents/{agent}/models/refresh");
		await waitFor(() => expect(refreshCalls()).toHaveLength(1));
		// Opening Account already requests refresh; Models never waits for it.
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		expect(await within(page).findByText("Cached model")).toBeInTheDocument();
		if (source === "database") expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", {
			params: { path: { agent: "codex" }, query: { projectId: undefined, catalogOnly: true } },
		});
		expect(within(page).queryByText("Loading models…")).toBeNull();
		await act(async () => {
			if (outcome === "cancelled") await queryClient.cancelQueries({ queryKey: ["agent-model-revalidation"] });
			if (outcome === "superseded") queryClient.setQueryData(key, { agentId: "codex", models: [{ id: "new", label: "New login model" }] });
			if (outcome === "success" || outcome === "cancelled") resolveRefresh({ data: { agentId: "codex", models: [{ id: "fresh", label: "Fresh model" }] } });
			else rejectRefresh(new Error("Refresh unavailable"));
		});
		if (outcome === "failure") expect(await within(page).findByRole("alert")).toHaveTextContent("Refresh unavailable");
		else expect(within(page).queryByRole("alert")).toBeNull();
		const expected = outcome === "success" ? "Fresh model" : outcome === "superseded" ? "New login model" : "Cached model";
		expect(await within(page).findByText(expected)).toBeInTheDocument();
		if (outcome === "cancelled" || outcome === "superseded") expect(queryClient.getQueryData(key)).not.toHaveProperty("refreshError");
		backToList();
		await findAgentRow("codex");
		await waitFor(() => expect(refreshCalls()).toHaveLength(2));
	});

	it("shows cached models at once and picks up the background refresh", async () => {
		mockInstalledOperations("npm");
		let refreshed = false;
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path !== "/api/v1/agents/{agent}/models") return (get as (path: string, options: unknown) => Promise<never>)(path, options);
			// The daemon serves its cache while it refreshes, then the new catalog.
			return { data: !refreshed
				? { agentId: "codex", refreshState: "refreshing", models: [{ id: "gpt-cached", label: "GPT Cached", isDefault: true }] }
				: { agentId: "codex", models: [{ id: "gpt-fresh", label: "GPT Fresh", isDefault: true }] } } as never;
		});
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		const list = await within(page).findByRole("list", { name: "Available models" });
		expect(within(list).getByText("GPT Cached")).toBeInTheDocument();
		refreshed = true;
		expect(within(page).queryByText("Loading models…")).toBeNull();
		expect(await within(list).findByText("GPT Fresh", undefined, { timeout: 6_000 })).toBeInTheDocument();
		expect(within(list).queryByText("GPT Cached")).toBeNull();
	}, 15_000);

	it("pages Claude models in New Task order without folding", async () => {
		mockInstalledOperations();
		const models = { agentId: "claude-code", models: [
			{ id: "claude-opus-4-8", label: "Claude Opus 4.8" },
			...Array.from({ length: 6 }, (_, i) => ({ id: `claude-opus-4-${i}`, label: `Claude Opus 4.${i}` })),
			{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
			{ id: "claude-fable-5", label: "Claude Fable 5" },
			{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
			{ id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
			{ id: "claude-fable-5-1", label: "Claude Fable 5.1" },
		] };
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models"
			? { data: models } as never : (get as (path: string, options: unknown) => Promise<never>)(path, options));
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models/refresh"
			? { data: models } as never : (post as (path: string, options: unknown) => Promise<never>)(path, options));
		renderSection();
		const page = await findAgentRow("claude-code");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		const list = await within(page).findByRole("list", { name: "Available models" });
		const labels = () => within(list).getAllByRole("listitem").map((row) => row.textContent);
		expect(labels()).toEqual([
			"Fable 5.1", "Opus 5.5Default", "Sonnet 5.5", "Haiku 5.5", "Fable 5", "Opus 4.8",
			"Opus 4.5", "Opus 4.4", "Opus 4.3", "Opus 4.2",
		]);
		expect(within(page).queryByRole("button", { name: "Other models" })).toBeNull();
		expect(within(page).getByText("1–10 of 12")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Next models" }));
		expect(labels()).toEqual(["Opus 4.1", "Opus 4.0"]);
		expect(within(page).getByText("11–12 of 12")).toBeInTheDocument();
		expect(within(page).getByRole("button", { name: "Next models" })).toBeDisabled();
	});

	it("pages through more than ten models", async () => {
		mockInstalledOperations("npm");
		const models = { agentId: "codex", models: Array.from({ length: 12 }, (_, index) => ({ id: `model-${index + 1}`, label: `Model ${index + 1}`, efforts: [] })) };
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models"
			? { data: models } as never : (get as (path: string, options: unknown) => Promise<never>)(path, options));
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		const list = await within(page).findByRole("list", { name: "Available models" });
		expect(within(list).getAllByRole("listitem")).toHaveLength(10);
		expect(within(page).getByText("1–10 of 12")).toBeInTheDocument();
		expect(within(page).getByRole("button", { name: "Previous models" })).toBeDisabled();
		await userEvent.click(within(page).getByRole("button", { name: "Next models" }));
		expect(within(list).getAllByRole("listitem")).toHaveLength(2);
		expect(within(list).getByText("Model 11")).toBeInTheDocument();
		expect(within(page).getByText("11–12 of 12")).toBeInTheDocument();
		expect(within(page).getByRole("button", { name: "Next models" })).toBeDisabled();
	});

	function mockModelSwitches(disabledModels: string[], catalog: { id: string; label: string; isDefault?: boolean; provider?: string }[] = [
		{ id: "gpt-a", label: "GPT A", isDefault: true },
		{ id: "gpt-b", label: "GPT B" },
		{ id: "gpt-c", label: "GPT C" },
	]) {
		mockInstalledOperations("npm");
		const models = { agentId: "codex", models: catalog.map((model) => ({ ...model, efforts: [] })) };
		let saved = disabledModels;
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models" ? { data: models } as never
			: path === "/api/v1/settings" ? { data: { harnessDefaults: { codex: { disabledModels: saved } } } } as never
			: (get as (path: string, options: unknown) => Promise<never>)(path, options));
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models/refresh"
			? { data: models } as never : (post as (path: string, options: unknown) => Promise<never>)(path, options));
		const patch = vi.spyOn(apiClient, "PATCH").mockImplementation(async (_path, options) => {
			saved = (options as { body: { disabledModels: string[] } }).body.disabledModels;
			return { data: { harnessDefaults: { codex: { disabledModels: saved } } } } as never;
		});
		return patch;
	}

	async function openModels() {
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		await within(page).findByRole("list", { name: "Available models" });
		return page;
	}

	function mockDefaultModel(defaultModel: string, defaultEffort = "") {
		const patch = mockModelSwitches([]);
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/settings"
			? { data: { harnessDefaults: { codex: { defaultModel, defaultEffort } } } } as never
			: (get as (path: string, options: unknown) => Promise<never>)(path, options));
		return patch;
	}

	it("saves the model new sessions start on without touching the offered models", async () => {
		const patch = mockDefaultModel("");
		const page = await openModels();
		await userEvent.click(within(page).getByRole("button", { name: "Default model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /GPT B/ }));
		await waitFor(() => expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/harness-defaults/{agent}",
			{ params: { path: { agent: "codex" } }, body: { defaultModel: "gpt-b", defaultEffort: "" } }));
	});

	it("drops a saved effort the newly picked default model does not offer", async () => {
		const patch = mockDefaultModel("gpt-a", "xhigh");
		const page = await openModels();
		await userEvent.click(within(page).getByRole("button", { name: "Default model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /GPT B/ }));
		await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/harness-defaults/{agent}",
			{ params: { path: { agent: "codex" } }, body: { defaultModel: "gpt-b", defaultEffort: "" } }));
		expect(patch).not.toHaveBeenCalledWith("/api/v1/settings/harness-defaults/{agent}",
			{ params: { path: { agent: "codex" } }, body: { defaultModel: "gpt-b", defaultEffort: "xhigh" } });
	});

	it("marks a saved default model the catalog no longer lists", async () => {
		mockDefaultModel("gpt-gone");
		const page = await openModels();
		const trigger = within(page).getByRole("button", { name: "Default model" });
		await waitFor(() => expect(trigger).toHaveTextContent("gpt-gone"));
		await userEvent.click(trigger);
		expect(await screen.findByText("Codex doesn't list it · new sessions start on its default model")).toBeInTheDocument();
	});

	it("shows every model in pickers until one is switched off", async () => {
		const patch = mockModelSwitches([]);
		const page = await openModels();
		for (const label of ["GPT A", "GPT B", "GPT C"]) expect(within(page).getByRole("switch", { name: `Show ${label} in model pickers` })).toBeChecked();
		expect(within(page).getByText("3 of 3 shown in model pickers")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("switch", { name: "Show GPT B in model pickers" }));
		await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/harness-defaults/{agent}", { params: { path: { agent: "codex" } }, body: { disabledModels: ["gpt-b"] } }));
		expect(within(page).getByRole("switch", { name: "Show GPT B in model pickers" })).not.toBeChecked();
		expect(await within(page).findByText("2 of 3 shown in model pickers")).toBeInTheDocument();
	});

	it("ignores saved models the catalog no longer lists, and a list that switches off every model", async () => {
		for (const disabled of [["retired-model"], ["gpt-a", "gpt-b", "gpt-c"]]) {
			mockModelSwitches(disabled);
			const page = await openModels();
			expect(await within(page).findByText("3 of 3 shown in model pickers")).toBeInTheDocument();
			for (const label of ["GPT A", "GPT B", "GPT C"]) expect(within(page).getByRole("switch", { name: `Show ${label} in model pickers` })).toBeChecked();
			cleanup();
		}
	});

	it("saves Enable all as an empty list and keeps the default model on for Disable all", async () => {
		const patch = mockModelSwitches(["gpt-a", "gpt-c"]);
		const page = await openModels();
		expect(await within(page).findByText("1 of 3 shown in model pickers")).toBeInTheDocument();
		// The last model left on cannot be switched off.
		expect(within(page).getByRole("switch", { name: "Show GPT B in model pickers" })).toBeDisabled();
		await userEvent.click(within(page).getByRole("button", { name: "Enable all" }));
		await waitFor(() => expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/harness-defaults/{agent}", { params: { path: { agent: "codex" } }, body: { disabledModels: [] } }));
		expect(await within(page).findByText("3 of 3 shown in model pickers")).toBeInTheDocument();
		expect(within(page).getByRole("button", { name: "Enable all" })).toBeDisabled();
		await userEvent.click(within(page).getByRole("button", { name: "Disable all" }));
		await waitFor(() => expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/harness-defaults/{agent}", { params: { path: { agent: "codex" } }, body: { disabledModels: ["gpt-b", "gpt-c"] } }));
		expect(await within(page).findByText("1 of 3 shown in model pickers")).toBeInTheDocument();
		expect(within(page).getByRole("switch", { name: "Show GPT A in model pickers" })).toBeChecked();
		expect(within(page).getByRole("switch", { name: "Show GPT A in model pickers" })).toBeDisabled();
		expect(within(page).getByRole("button", { name: "Disable all" })).toBeDisabled();
	});

	it("switches off every provider's models with Disable all, keeping the one on in view", async () => {
		const patch = mockModelSwitches(["gpt-a"], [
			{ id: "gpt-a", label: "GPT A", isDefault: true, provider: "openai" },
			{ id: "gpt-b", label: "GPT B", provider: "openai" },
			{ id: "claude-x", label: "Claude X", provider: "anthropic" },
		]);
		const page = await openModels();
		expect(await within(page).findByText("2 of 3 shown in model pickers")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Disable all" }));
		await waitFor(() => expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/harness-defaults/{agent}", { params: { path: { agent: "codex" } }, body: { disabledModels: ["gpt-a", "claude-x"] } }));
		expect(await within(page).findByText("1 of 3 shown in model pickers")).toBeInTheDocument();
		expect(within(page).getByRole("switch", { name: "Show GPT B in model pickers" })).toBeChecked();
	});

	it("filters catalog by provider and resets pagination on provider change", async () => {
		mockInstalledOperations("npm");
		const models = {
			agentId: "codex", providers: ["alpha", "beta", "empty"], configuredProviders: ["alpha"], models: [
				...Array.from({ length: 12 }, (_, i) => ({ id: `alpha/model-${i}`, label: `Alpha ${i}`, provider: "alpha" })),
				{ id: "beta/org/model", label: "Beta model", provider: "beta" },
				{ id: "legacy/model", label: "Legacy model" },
			],
		};
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models"
			? { data: models } as never : (get as (path: string, options: unknown) => Promise<never>)(path, options));
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		const list = await within(page).findByRole("list", { name: "Available models" });
		expect(within(page).getByRole("button", { name: "Provider" })).toHaveTextContent("alpha · 12 · Configured");
		expect(within(list).queryByText("Beta model")).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Next models" }));
		expect(within(list).getByText("Alpha 10")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Provider" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "beta · 1" }));
		expect(within(list).getByText("Beta model")).toBeInTheDocument();
		expect(within(page).queryByRole("button", { name: "Next models" })).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Provider" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Other models · 1" }));
		expect(within(list).getByText("Legacy model")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Provider" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "alpha · 12 · Configured" }));
		expect(within(list).getByText("Alpha 0")).toBeInTheDocument();
		expect(within(page).getByText("1–10 of 12")).toBeInTheDocument();
		// A reported provider with no models has nothing to choose, so it is not offered.
		await userEvent.click(within(page).getByRole("button", { name: "Provider" }));
		expect(screen.queryByRole("menuitem", { name: "empty · 0" })).toBeNull();
	});

	it.each(["codewhale", "fx"] as const)("allows %s browsing while signed out", async (agentId) => {
		const readiness = catalogWithInstalled(agentId);
		if (!readiness.agents.some((agent) => agent.id === agentId)) {
			const [template] = catalogWithInstalled("codewhale").agents.filter((agent) => agent.id === "codewhale");
			readiness.agents.push({ ...template, id: agentId, label: "FX" });
		}
		readiness.agents.find((agent) => agent.id === agentId)!.authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models"
			? { data: { agentId, providers: ["available", "empty"], models: [{ id: "model", label: "Browse me", provider: "available" }] } } as never
			: path === "/api/v1/agents/auth-plans" ? { data: { plans: [{ agentId, action: "login", launchMode: "terminal", available: true }] } } as never
			: (get as (path: string, options: unknown) => Promise<never>)(path, options));
		renderSection(agentId);
		const page = await findAgentRow(agentId);
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		expect(await within(page).findByText("Browse me")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Provider" }));
		expect(screen.getByRole("menuitem", { name: "available · 1" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "empty · 0" })).toBeNull();
	});

	it("asks for login before refreshing models", async () => {
		const readiness = readyCatalog();
		readiness.agents[1].authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		// No saved list here, so readiness explains the empty panel. The saved list
		// may be read without readiness; refreshing it waits for login.
		expect(within(page).getByText("Log in to Codex to load its models.")).toBeInTheDocument();
		expect((vi.mocked(apiClient.POST).mock.calls as unknown[][]).some(([path]) => path === "/api/v1/agents/{agent}/models/refresh")).toBe(false);
		await userEvent.click(within(page).getByRole("button", { name: "Account" }));
		expect(within(page).getByRole("tab", { name: "Account" })).toHaveAttribute("aria-selected", "true");
	});

	it("shows read-only health, re-checks on request, and copies a health report", async () => {
		mockInstalledOperations("npm");
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Health" }));
		expect(await within(page).findByText("v1.2.3")).toBeInTheDocument();
		// One version row: the installed release with the newer one beside it.
		expect(within(page).getAllByText("v1.3.0 available").length).toBeGreaterThan(0);
		expect(within(page).queryByText("Latest version")).toBeNull();
		expect(within(page).getByText("npm")).toBeInTheDocument();
		expect(within(page).getByText("Authentication")).toBeInTheDocument();
		expect(within(page).getByText("Executable")).toBeInTheDocument();
		expect(within(page).getByText("~/.local/bin/codex")).toBeInTheDocument();
		// Health never changes the harness: no install, update or login here.
		for (const name of ["Install", "Update", "Login"]) expect(within(page).queryByRole("button", { name })).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Check again" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/probe", { params: { path: { agent: "codex" } } });
		await userEvent.click(within(page).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("Codex health\nHost: local\nInstallation: installed")));
		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("Latest version: 1.3.0"));
	});

	it("opens a failed update without a job of its own in the Account tab's update diagnostics", async () => {
		mockInstalledOperations("npm");
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<TooltipProvider>
					<HarnessSettingsSection focusAgentId="codex" showDiagnostics={{ error: "npm ERR! EACCES" }} />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		const page = await waitFor(() => {
			const detail = document.querySelector<HTMLElement>('div[data-agent="codex"]');
			if (!detail) throw new Error("harness page codex has not opened");
			return detail;
		});
		await waitFor(() => expect(within(page).getByRole("tab", { name: "Account" })).toHaveAttribute("aria-selected", "true"));
		const diagnostics = await waitFor(() => {
			const panel = page.querySelector<HTMLElement>("[data-harness-diagnostics]");
			if (!panel) throw new Error("update diagnostics are not open");
			return panel;
		});
		expect(within(diagnostics).getByText("npm ERR! EACCES")).toBeInTheDocument();
		expect(within(page).getByRole("button", { name: "Hide diagnostics" })).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(within(diagnostics).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("Codex update diagnostics\nError: npm ERR! EACCES")));
	});

	it("keeps auth attempt details in the report instead of the Health UI", async () => {
		const readiness = readyCatalog();
		Object.assign(readiness.agents[1].authentication, {
			state: "authorized", freshness: "stale", reasonCode: "auth_check_timeout",
			reason: "Authentication check timed out.",
			checkedAt: "2026-10-10T10:00:00Z", attemptedAt: "2026-10-10T11:00:00Z",
		});
		mockInstalledOperations("npm", readiness);
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Health" }));
		expect(within(page).getByText("Sign-in check timed out")).toBeInTheDocument();
		expect(within(page).getByText(/does not mean you are signed out/)).toBeInTheDocument();
		expect(within(page).getByText("Last attempted")).toBeInTheDocument();
		expect(within(page).queryByText("Authentication check timed out.")).toBeNull();
		expect(within(page).queryByText("Last completed auth check")).toBeNull();
		expect(within(page).queryByText("Latest auth attempt")).toBeNull();
		expect(within(page).queryByText("Update checked")).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalled());
		const report = vi.mocked(window.ao!.clipboard.writeText).mock.calls.at(-1)![0];
		expect(report).toContain("Authentication reason code: auth_check_timeout");
		expect(report).toContain("Authentication freshness: stale");
		expect(report).toContain("Authentication checked: 2026-10-10T10:00:00Z");
		expect(report).toContain("Authentication attempted: 2026-10-10T11:00:00Z");
	});

	it("shows a login the harness renews by itself as connected and copies its provider evidence", async () => {
		const readiness = readyCatalog();
		Object.assign(readiness.agents[1].authentication, {
			state: "configured", reason: "Credentials are configured but not verified.",
			diagnostics: [{ method: "provider_validation", code: "token_renewal_pending", source: "keychain", provider: "firstParty",
				reason: "The stored token needs renewal.", checkedAt: "2026-10-10T10:00:00Z", cached: false, durationMs: 0 }],
		});
		mockInstalledOperations("npm", readiness);
		renderSection();
		const page = await findAgentRow("codex");
		expect(within(page).getByText("Connected")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("tab", { name: "Health" }));
		expect(within(page).getByText("Connected · token renews on next run")).toBeInTheDocument();
		expect(within(page).queryByText("Credentials not verified")).toBeNull();
		expect(within(page).getByText("Detected credential")).toBeInTheDocument();
		expect(within(page).getByText("keychain")).toBeInTheDocument();
		expect(within(page).queryByText("The stored token needs renewal.")).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalled());
		const report = vi.mocked(window.ao!.clipboard.writeText).mock.calls.at(-1)![0];
		expect(report).toContain("Source: keychain");
		expect(report).toContain("Checks use Orchestrator's process environment on the selected host.");
		expect(within(page).queryByText(/An inconclusive check does not mean you are signed out/)).toBeNull();
		expect(report).toContain("Auth check: provider_validation (token_renewal_pending)");
		expect(report).not.toContain("Next step:");
	});

	it("shows the credential the readiness check selected when the provider rejects it", async () => {
		const readiness = readyCatalog();
		Object.assign(readiness.agents[1].authentication, {
			state: "unauthorized", account: undefined,
			diagnostics: [{ method: "selected_credential", code: "credential_present", source: "OPENAI_API_KEY",
				checkedAt: "2026-10-10T10:00:00Z", cached: false, durationMs: 0 }],
		});
		mockInstalledOperations("npm", readiness);
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Health" }));
		expect(within(page).getByText("Detected credential")).toBeInTheDocument();
		expect(within(page).getByText("OPENAI_API_KEY")).toBeInTheDocument();
	});

	it.each([
		{ kind: "file", source: "~/.pi/agent/auth.json", expected: "~/.pi/agent/auth.json" },
		{ kind: "environment", source: "OPENAI_API_KEY", expected: "OPENAI_API_KEY" },
		{ kind: "keychain", source: "", expected: "System keychain" },
		{ kind: "command", source: "codex login status", expected: undefined },
	])("shows only the detected credential for a $kind source", async ({ kind, source, expected }) => {
		const readiness = readyCatalog();
		Object.assign(readiness.agents[1].authentication, {
			account: { sourceKind: kind, source },
			diagnostics: [{ method: "credential_store", code: "credential_file_missing", source: "~/.missing/auth.json",
				reason: "No file at this location.", checkedAt: "2026-10-10T10:00:00Z", cached: false, durationMs: 0 }],
		});
		mockInstalledOperations("npm", readiness);
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Health" }));
		if (expected) expect(within(page).getByText(expected)).toBeInTheDocument();
		else expect(within(page).queryByText("Detected credential")).toBeNull();
		expect(within(page).queryByText("~/.missing/auth.json")).toBeNull();
		expect(within(page).queryByText("codex login status")).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("Source: ~/.missing/auth.json")));
	});

	it("retains a failed auth request's correlation facts without copying the server message", async () => {
		mockInstalledOperations("npm");
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Health" }));
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/probe"
			? { error: { code: "AGENT_CHECK_FAILED", requestId: "request-123", message: "secret-token" }, response: { status: 503 } } as never
			: (post as (path: string, options: unknown) => Promise<never>)(path, options));
		await userEvent.click(within(page).getByRole("button", { name: "Check again" }));
		expect(await within(page).findByRole("alert")).toHaveTextContent("Could not complete the check.");
		expect(within(page).queryByText(/AGENT_CHECK_FAILED/)).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalled());
		const report = vi.mocked(window.ao!.clipboard.writeText).mock.calls.at(-1)![0];
		expect(report).toContain("HTTP 503");
		expect(report).toContain("request request-123");
		expect(report).not.toContain("secret-token");
		expect(report).toContain("Authentication: authorized");
	});

	it.each(["unauthorized", "configured"])("confirms logout and rechecks readiness without assuming success: %s", async (authStatus) => {
		const readiness = readyCatalog();
		mockInstalledOperations("npm", readiness);
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/logout") return { data: { agentId: "codex", action: "logout", terminal: { handleId: "logout-codex", title: "Log out of Codex", createdAt: "2026-10-09T00:00:00Z", workingDir: "/tmp" } } } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				readiness.agents.find(agent => agent.id === "codex")!.authentication.state = authStatus;
				return { data: { agent: { id: "codex", authStatus } } } as never;
			}
			return (post as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: {} } as never);
		renderSection();
		const page = await findAgentRow("codex");
		await userEvent.click(within(page).getByRole("button", { name: "Log out" }));
		const dialog = screen.getByRole("dialog", { name: "Log out of Codex?" });
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/logout", expect.anything());
		await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/logout", expect.anything());
		await userEvent.click(within(page).getByRole("button", { name: "Log out" }));
		await userEvent.click(within(screen.getByRole("dialog", { name: "Log out of Codex?" })).getByRole("button", { name: "Log out" }));
		expect(await within(page).findByText("Log out of Codex")).toBeInTheDocument();
		// A short-lived logout must bypass the retained shell cache, which prunes
		// exited handles before the panel can attach and observe completion.
		expect(terminalMuxFactory.value).toBeTypeOf("function");
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/logout", { params: { path: { agent: "codex" } } });
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/auth", expect.anything());
		await userEvent.click(within(page).getByRole("button", { name: "Complete login terminal" }));
		if (authStatus === "configured") {
			await within(page).findByText("Logout could not be confirmed. The harness may still have another account or an API key configured.", {}, { timeout: 7000 });
			expect(within(page).queryByRole("button", { name: "Login" })).toBeNull();
			return;
		}
		await waitFor(() => expect(within(page).queryByTestId("harness-auth-terminal")).toBeNull());
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/probe", { params: { path: { agent: "codex" } } });
		expect(within(page).getByRole("button", { name: "Login" })).toBeEnabled();
	}, 10000);

	it.each([true, false])("asks before connecting Perplexity and closes the terminal only once connected: %s", async (connects) => {
		const perplexity = agentReadiness("perplexity", "Perplexity");
		const withDevice = (code?: string, freshness = "fresh") => ({ ...perplexity, authentication: { ...perplexity.authentication, freshness, diagnostics: code ? [{ code, method: "perplexity device status", reason: "", checkedAt: "2026-12-26T00:00:00Z" }] : [] } });
		const readiness = { agents: [...readyCatalog().agents, withDevice("perplexity_not_connected")] } as unknown as ReturnType<typeof readyCatalog>;
		mockInstalledOperations(undefined, readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "perplexity", action: "login", launchMode: "terminal", available: true, connectCommand: "perplexity connect" }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [{ agentId: "perplexity", available: true, automatic: true, method: "homebrew", documentationUrl: "", methods: [{ id: "homebrew", label: "Homebrew", available: true, recommended: true, updateAvailable: true }] }] } } as never;
			if (path === "/api/v1/agents/{agent}/update-advisory") return { data: { agentId: "perplexity", status: "behind_latest", currentVersion: "1.2.3", latestVersion: "1.3.0", maintenanceMethod: "homebrew", checkedAt: "2026-12-26T00:00:00Z" } } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		let checks = 0;
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/connect") return { data: { agentId: "perplexity", action: "connect", terminal: { handleId: "connect-perplexity", title: "perplexity connect", createdAt: "2026-12-26T00:00:00Z", workingDir: "/tmp" } } } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				checks += 1;
				return { data: { agent: { id: "perplexity", authStatus: "authorized" } } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure" && checks > 0) {
				return { data: { agents: [checks === 1 ? withDevice() : withDevice("perplexity_connected", connects && checks > 2 ? "fresh" : "stale")] } } as never;
			}
			return (post as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: {} } as never);
		renderSection();
		const page = await findAgentRow("perplexity");
		expect(within(page).queryByRole("button", { name: "Log in again" })).toBeNull();
		await userEvent.click(within(page).getByRole("button", { name: "Connect" }));
		const dialog = screen.getByRole("dialog", { name: "Connect this computer to Perplexity?" });
		expect(dialog).toHaveTextContent("run commands and read or change files on this computer");
		expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/connect", expect.anything());
		await userEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
		await userEvent.click(await within(page).findByRole("button", { name: "Complete login terminal" }));
		// A check without a device state, then a stale one, are no proof of a connection.
		if (connects) {
			await waitFor(() => expect(within(page).queryByTestId("harness-auth-terminal")).toBeNull(), { timeout: 8000 });
			expect(checks).toBe(3);
			expect(apiClient.DELETE).toHaveBeenCalledTimes(1);
			expect(within(page).queryByRole("button", { name: "Connect" })).toBeNull();
			return;
		}
		expect(await within(page).findByText("The connection could not be confirmed. Check the terminal output below.", {}, { timeout: 12000 })).toBeInTheDocument();
		expect(within(page).getByTestId("harness-auth-terminal")).toBeInTheDocument();
		expect(apiClient.DELETE).not.toHaveBeenCalled();
		await userEvent.click(within(page).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything()));
		await userEvent.click(within(page).getByRole("button", { name: "Close settings" }));
		await waitFor(() => expect(within(page).queryByTestId("harness-auth-terminal")).toBeNull());
	}, 15000);

	it("hides logout when the harness has no native logout command", async () => {
		mockInstalledOperations("npm");
		renderSection();
		expect(within(await findAgentRow("cursor")).queryByRole("button", { name: "Log out" })).toBeNull();
	});

	it("blocks updates during inline login and its cleanup after leaving the page", async () => {
		mockInstalledOperations("npm");
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		const operation = { id: "inline-login", agentId: "codex", method: "browser", status: "running", expiresAt: "2026-10-27T12:00:00Z" };
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "codex", action: "login", launchMode: "terminal", available: true, methods: [{ id: "browser", label: "ChatGPT in browser", secret: false }] }] } } as never;
			if (path === "/api/v1/agents/{agent}/auth/operations/{operationId}") return { data: operation } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/auth/operations" ? { data: operation } as never : (post as (path: string, options: unknown) => Promise<never>)(path, options));
		let finishStop!: () => void;
		const stopped = new Promise<never>((resolve) => { finishStop = () => resolve({} as never); });
		const remove = vi.spyOn(apiClient, "DELETE").mockReturnValue(stopped);
		try {
			renderSection();
			let page = await findAgentRow("codex");
			expect(await within(page).findByRole("button", { name: "Update" })).toBeEnabled();
			await userEvent.click(within(page).getByRole("button", { name: "Log in again" }));
			expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
			await userEvent.click(within(page).getByRole("button", { name: "ChatGPT in browser" }));
			await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/auth/operations", expect.anything()));
			expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
			expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
			backToList();
			await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
			page = await findAgentRow("codex");
			expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
			await act(async () => finishStop());
			await waitFor(() => expect(within(page).getByRole("button", { name: "Update" })).toBeEnabled());
			await userEvent.click(within(page).getByRole("button", { name: "Update" }));
			expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "codex" } }, body: { method: "npm", operation: "update", expectedVersion: "1.3.0" } });
		} finally {
			finishStop();
		}
	});

	it("blocks remote updates across disconnect until cancellation reaches the reconnected host", async () => {
		mockInstalledOperations("npm");
		const hostId = "remote-login-reconnect";
		const host = { hostId, label: "Remote login test", url: "https://remote-login.example", base: "http://remote-login.test" };
		const operation = { id: "remote-login", agentId: "codex", method: "device_code", status: "running", loginUrl: "https://auth.openai.com/codex/device", deviceCode: "ABCD-EFGH", expiresAt: "2026-11-02T12:00:00Z" };
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		const requests: Array<{ method: string; path: string; body?: unknown }> = [];
		let finishCancellation!: (response: Response) => void;
		const cancelled = new Promise<Response>((resolve) => { finishCancellation = resolve; });
		const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
		vi.spyOn(aoBridge.remotes, "connect").mockResolvedValue(host);
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = input instanceof Request ? input : new Request(input, init);
			const path = new URL(request.url).pathname;
			const body = request.method === "POST" ? await request.clone().json() : undefined;
			requests.push({ method: request.method, path, body });
			if (request.method === "DELETE") return cancelled;
			if (path === "/api/v1/agents/auth-plans") return json({ plans: [{ agentId: "codex", action: "login", launchMode: "terminal", available: true, methods: [{ id: "device_code", label: "Device code", secret: false }] }] });
			if (path.includes("/auth/operations")) return json(operation);
			const match = path.match(/^\/api\/v1\/agents\/(codex|claude-code|cursor|goose|codewhale)\/(.+)$/);
			const template = match ? `/api/v1/agents/{agent}/${match[2]}` : path;
			const call = request.method === "GET" ? get : post;
			const result = await (call as (path: string, options: unknown) => Promise<{ data?: unknown }>)(template, { params: { path: { agent: match?.[1] } }, body });
			return json(result.data ?? {});
		}));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const showRemote = () => render(<QueryClientProvider client={queryClient}><TooltipProvider><HarnessSettingsSection hostId={hostId} focusAgentId="codex" /></TooltipProvider></QueryClientProvider>);
		try {
			await connectHost(host.url, hostId);
			hostMocks.connected = [hostId];
			const first = showRemote();
			let page = await findAgentRow("codex");
			expect(await within(page).findByRole("button", { name: "Update" })).toBeEnabled();
			await userEvent.click(within(page).getByRole("button", { name: "Log in again" }));
			await userEvent.click(within(page).getByRole("button", { name: "Device code" }));
			await waitFor(() => expect(requests.some((request) => request.method === "POST" && request.path.endsWith("/auth/operations"))).toBe(true));
			expect(await within(page).findByRole("button", { name: "Open sign-in page" })).toBeVisible();
			await act(async () => {
				// disconnectHost removes the real client synchronously, before
				// the panel's cleanup attempts to resolve it and send DELETE.
				const disconnected = disconnectHost(hostId);
				first.unmount();
				await disconnected;
			});
			expect(requests.filter((request) => request.method === "DELETE")).toHaveLength(0);
			await connectHost(host.url, hostId);
			showRemote();
			page = await findAgentRow("codex");
			expect(within(page).queryByRole("button", { name: "Update" }), "Update must stay blocked until cancellation is acknowledged").toBeNull();
			expect(isAgentLoginPending("codex", hostId)).toBe(true);
			await waitFor(() => expect(requests.filter((request) => request.method === "DELETE")).toEqual([{ method: "DELETE", path: "/api/v1/agents/codex/auth/operations/remote-login", body: undefined }]), { timeout: 5_000 });
			expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
			expect(requests.some((request) => request.path.endsWith("/install"))).toBe(false);
			await act(async () => finishCancellation(json({})));
			const update = await within(page).findByRole("button", { name: "Update" });
			expect(update).toBeEnabled();
			await userEvent.click(update);
			await waitFor(() => expect(requests).toContainEqual({ method: "POST", path: "/api/v1/agents/codex/install", body: { method: "npm", operation: "update", expectedVersion: "1.3.0" } }));
		} finally {
			finishCancellation(json({}));
			await act(async () => cleanup());
			resetAgentLoginLifecycle();
			await disconnectHost(hostId);
			hostMocks.connected = [];
			queryClient.clear();
			vi.unstubAllGlobals();
		}
	});

	it("lists Codex accounts on the Account tab without developer mode and signs the CLI login in from its row", async () => {
		accountMocks.enabled = true;
		const readiness = readyCatalog();
		readiness.agents.find((agent) => agent.id === "codex")!.authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/accounts"
			? { data: { accounts: [{ id: "device-codex", provider: "codex", device: true, signedIn: false, default: true }] } } as never
			: get(path, options));
		const post = vi.mocked(apiClient.POST).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/auth" ? { data: {
			agentId: "codex", action: "login", terminal: { handleId: "auth-codex", workingDir: "/tmp", title: "Codex login", createdAt: "2026-10-07T00:00:00Z" },
		} } as never : post(path, options));
		renderSection();
		const page = await findAgentRow("codex");
		const row = await waitFor(() => {
			const account = page.querySelector<HTMLElement>('[data-agent-account="device-codex"]');
			if (!account) throw new Error("the CLI login row has not rendered");
			return account;
		});
		expect(within(row).getByText("Codex CLI login")).toBeInTheDocument();
		// The CLI's own login is a row of the accounts list, not a card of its own.
		expect(within(page).queryByRole("button", { name: "Login" })).toBeNull();
		await userEvent.click(within(row).getByRole("button", { name: "Sign in again" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/auth", { params: { path: { agent: "codex" } } });
		expect(await screen.findByRole("button", { name: "Complete login terminal" })).toBeInTheDocument();
	});

	it("refreshes Grok limits without delaying verified browser sign-in", async () => {
		const initial = { agents: [agentReadiness("grok", "Grok", { authentication: "unauthorized" })] };
		const method = { id: "browser", label: "Grok account in browser", secret: false };
		const limits = Promise.withResolvers<void>();
		const device = { provider: "grok", device: true, loggedIn: true, signedIn: true };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "grok", action: "login", available: true, launchMode: "terminal", methods: [method] }] } } as never;
			if (path === "/api/v1/agents/accounts") {
				await limits.promise;
				return { data: { accounts: [device] } } as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/auth/operations") return { data: { id: "", method: method.id, status: "succeeded" } } as never;
			if (path === "/api/v1/agents/{agent}/probe") return { data: { agent: { id: "grok", authStatus: "authorized" } } } as never;
			if (path === "/api/v1/agents/readiness/ensure") return { data: { agents: [agentReadiness("grok", "Grok")] } } as never;
			return { data: undefined } as never;
		});
		const { client } = renderSection("grok");
		await userEvent.click(await screen.findByRole("button", { name: "Login" }));
		const panel = await screen.findByRole("region", { name: "Sign in to Grok" });
		await userEvent.click(within(panel).getByRole("button", { name: method.label }));
		await waitFor(() => expect(panel).not.toBeInTheDocument());
		expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/accounts", expect.objectContaining({ params: { query: { refresh: true } } }));
		await act(async () => limits.resolve());
		expect(client.getQueryData(agentAccountsQueryKey)).toEqual([device]);
	});

	async function beginCliLogin(savedDefault = false, missingDevice = false, hostId?: string) {
		accountMocks.enabled = true;
		const initial = catalogWithInstalled("codex");
		const agent = initial.agents.find((item) => item.id === "codex")!;
		agent.authentication.state = savedDefault ? "authorized" : "unauthorized";
		agent.effectiveReadiness = savedDefault ? "ready" : "not_ready";
		if (savedDefault) Object.assign(agent.authentication, { diagnostics: [{ code: "saved_default_account", method: "provider_validation" }] });
		const display = Promise.withResolvers<void>();
		const probe = Promise.withResolvers<void>();
		const accounts = Promise.withResolvers<void>();
		const reads: string[] = [];
		const method = hostId ? { id: "device_code", label: "Device code" } : { id: "browser", label: "ChatGPT in browser" };
		const device = { id: "device", provider: "codex", device: true, signedIn: false, loggedIn: false, default: !savedDefault };
		const fresh = { ...device, loggedIn: true, signedIn: true };
		const manual = { ...device };
		mockInstalledOperations("npm", initial);
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "codex", action: "login", available: true, launchMode: "terminal", methods: [{ ...method, secret: false }] }] } } as never;
			if (path === "/api/v1/agents/accounts") {
				const refresh = Boolean((options as { params: { query: { refresh?: boolean } } }).params.query.refresh);
				if (refresh) {
					reads.push("accounts");
					await accounts.promise;
				}
				return { data: { accounts: refresh && missingDevice ? [] : [{ ...(refresh ? fresh : device) }] } } as never;
			}
			return get(path, options);
		});
		const post = vi.mocked(apiClient.POST).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/auth/operations") return { data: { id: "", method: method.id, status: "succeeded" } } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				reads.push("probe");
				await probe.promise;
				return { data: { agent: { id: "codex", authStatus: savedDefault ? "unauthorized" : "authorized" }, installed: true, supported: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure" && reads.length) {
				reads.push("display");
				await display.promise;
				return { data: { agents: [agentReadiness("codex", "Codex")] } } as never;
			}
			return post(path, options);
		});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryDefaults(agentAccountsQueryKeyFor(hostId), { staleTime: 10_000 });
		if (hostId) {
			hostMocks.connected = [hostId];
			hostMocks.remoteGET.mockImplementation((path: never, options: never) => apiClient.GET(path, options));
			hostMocks.remotePOST.mockImplementation((path: never, options: never) => apiClient.POST(path, options));
		}
		const { unmount } = render(<QueryClientProvider client={client}><TooltipProvider>
			<HarnessSettingsSection hostId={hostId} focusAgentId="codex" />
		</TooltipProvider></QueryClientProvider>);
		await userEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
		await userEvent.click(await screen.findByRole("button", { name: method.label }));
		await waitFor(() => expect([...reads].sort()).toEqual(["accounts", "probe"]));
		const panel = () => screen.queryByRole("region", { name: "Sign in to Codex" });
		return { client, panel, display, probe, accounts, fresh, manual, device, unmount };
	}

	it.each([
		{ first: "accounts", savedDefault: false },
		{ first: "probe", savedDefault: false },
		{ first: "probe", savedDefault: true },
	])("checks the CLI row and probe concurrently ($first first, saved default $savedDefault)", async ({ first, savedDefault }) => {
		const { client, panel, display, probe, accounts } = await beginCliLogin(savedDefault);
		await act(async () => (first === "probe" ? probe : accounts).resolve());
		expect(panel()).toBeVisible();
		expect(screen.getByText("Signed out")).toBeVisible();
		expect(screen.queryByText("Connected")).toBeNull();
		await act(async () => (first === "probe" ? accounts : probe).resolve());
		await waitFor(() => expect(panel()).toBeNull());
		expect(screen.queryByText("Signed out")).toBeNull();
		await act(async () => display.resolve());
		await waitFor(() => expect(client.getQueryData<AgentReadiness>(agentReadinessQueryKey)?.agents.find((item) => item.id === "codex")?.authentication.state).toBe("authorized"));
	});

	it.each(["none", "same agent", "another agent"])("updates a waiting selector after Settings closes with a concurrent write to %s", async (write) => {
		const superseded = write === "same agent";
		const { client, panel, display, probe, accounts, unmount } = await beginCliLogin();
		render(<QueryClientProvider client={client}><ReadinessSelector agentId="codex" /></QueryClientProvider>);
		await act(async () => { probe.resolve(); accounts.resolve(); });
		await waitFor(() => expect(panel()).toBeNull());
		unmount();
		if (superseded) {
			cacheAgentReadiness(client, { agents: [agentReadiness("codex", "Codex", { authentication: "unauthorized" })] });
		} else if (write === "another agent") {
			cacheAgentReadiness(client, { agents: [agentReadiness("gemini", "Gemini")] });
		}
		await act(async () => display.resolve());
		await waitFor(() => expect(screen.getByTestId("originating-selector")).toHaveTextContent(superseded ? "not_ready" : /^ready$/));
		const row = client.getQueryData<AgentReadiness>(agentReadinessQueryKey)?.agents.find((item) => item.id === "codex");
		expect(row?.authentication.state).toBe(superseded ? "unauthorized" : "authorized");
	});

	it.each([undefined, "remote-1"])("confirms the device row while the saved default's probe is delayed on %s", async (hostId) => {
		try {
			const { client, panel, display, probe, accounts, fresh } = await beginCliLogin(true, false, hostId);
			await act(async () => accounts.resolve());
			await waitFor(() => expect(panel()).toBeNull());
			expect(screen.queryByText("Signed out")).toBeNull();
			expect(client.getQueryData(agentAccountsQueryKeyFor(hostId))).toEqual([fresh]);
			if (hostId) expect(client.getQueryData(agentAccountsQueryKey)).toBeUndefined();
			await act(async () => { probe.resolve(); display.resolve(); });
		} finally {
			hostMocks.connected = [];
			hostMocks.remoteGET.mockReset();
			hostMocks.remotePOST.mockReset();
		}
	});

	it("does not confirm a missing device from the probe alone on a later retry", async () => {
		const { panel, display, probe, accounts } = await beginCliLogin(false, true);
		vi.useFakeTimers();
		try {
			await act(async () => { accounts.resolve(); probe.resolve(); });
			await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
			expect(panel()).toBeVisible();
			expect(screen.queryByText("Connected")).toBeNull();
		} finally {
			vi.useRealTimers();
			await act(async () => display.resolve());
		}
	});

	it("accepts matching device evidence without overwriting newer manual limits", async () => {
		const { client, panel, display, probe, accounts, fresh } = await beginCliLogin();
		const refreshed = { ...fresh, limits: { fetchedAt: "2026-10-10T00:00:00Z", windows: [] } };
		vi.mocked(apiClient.GET).mockResolvedValueOnce({ data: { accounts: [refreshed] } } as never);
		const actions = renderHook(() => useAgentAccountActions(), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await act(async () => { await actions.result.current.refresh(); });
		await act(async () => { accounts.resolve(); probe.resolve(); display.resolve(); });
		expect(panel()).toBeNull();
		expect(client.getQueryData(agentAccountsQueryKey)).toEqual([refreshed]);
	});

	it.each(["signed out", "manual refresh", "account change"])("rechecks CLI sign-in after a conflicting %s", async (reason) => {
		const { client, panel, display, probe, accounts, fresh, manual } = await beginCliLogin();
		if (reason === "signed out") Object.assign(fresh, manual);
		else {
			if (reason === "account change") Object.assign(manual, { name: "Updated" });
			vi.mocked(apiClient.GET).mockResolvedValueOnce({ data: { accounts: [manual] } } as never);
			const actions = renderHook(() => useAgentAccountActions(), {
				wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
			});
			await act(async () => { await actions.result.current.refresh(); });
			expect(client.getQueryData(agentAccountsQueryKey)).toEqual([manual]);
		}
		vi.useFakeTimers();
		try {
			await act(async () => { accounts.resolve(); probe.resolve(); });
			expect(client.getQueryData(agentAccountsQueryKey)).toEqual([manual]);
			expect(panel()).toBeVisible();
			expect(screen.queryByText("Connected")).toBeNull();
			Object.assign(fresh, manual, { signedIn: true, loggedIn: true });
			await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
		} finally {
			vi.useRealTimers();
		}
		await waitFor(() => expect(panel()).toBeNull());
		expect(client.getQueryData(agentAccountsQueryKey)).toEqual([fresh]);
		await act(async () => display.resolve());
	});

	it.each(["accounts", "probe"])("discards late %s in Cloud and reads the device again on return", async (late) => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = { id: "org-1" };
		const { client, display, probe, accounts, device } = await beginCliLogin();
		await act(async () => (late === "accounts" ? probe : accounts).resolve());
		backToList();
		await userEvent.click(screen.getByRole("button", { name: "Runs on" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Cloud" }));
		await act(async () => { accounts.resolve(); probe.resolve(); display.resolve(); });
		expect(client.getQueryData(agentAccountsQueryKey)).toMatchObject([{ id: "device", loggedIn: false }]);
		expect(screen.queryByText("Connected")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		Object.assign(device, { loggedIn: true, signedIn: true, name: "Current device" });
		backToList();
		await userEvent.click(screen.getByRole("button", { name: "Runs on" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "This computer" }));
		expect(await screen.findByText("Current device")).toBeVisible();
		expect(screen.queryByText("Signed out")).toBeNull();
	});

	// The CLI login does not depend on the accounts list: when it fails, the
	// panel says so and still offers the CLI's own login.
	it("shows a failed accounts list and keeps the CLI login on the Account tab", async () => {
		accountMocks.enabled = true;
		const readiness = readyCatalog();
		readiness.agents.find((agent) => agent.id === "codex")!.authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/accounts"
			? { error: { message: "accounts unavailable" } } as never
			: get(path, options));
		const post = vi.mocked(apiClient.POST).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/auth" ? { data: {
			agentId: "codex", action: "login", terminal: { handleId: "auth-codex", workingDir: "/tmp", title: "Codex login", createdAt: "2026-10-07T00:00:00Z" },
		} } as never : post(path, options));
		renderSection();
		const page = await findAgentRow("codex");
		expect(await within(page).findByText("accounts unavailable")).toBeInTheDocument();
		expect(within(page).getByText("Codex CLI login")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("button", { name: "Login" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/auth", { params: { path: { agent: "codex" } } });
		expect(await screen.findByRole("button", { name: "Complete login terminal" })).toBeInTheDocument();
	});

	it("offers to log in again for a signed-in harness", async () => {
		mockInstalledOperations("npm");
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/auth" ? { data: {
			agentId: "codex", action: "login", terminal: { handleId: "auth-codex", workingDir: "/tmp", title: "Codex login", createdAt: "2026-10-07T00:00:00Z" },
		} } as never : (post as (path: string, options: unknown) => Promise<never>)(path, options));
		renderSection();
		const page = await findAgentRow("codex");
		expect(await within(page).findByText("Connected")).toBeInTheDocument();
		await userEvent.click(await within(page).findByRole("button", { name: "Log in again" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/auth", { params: { path: { agent: "codex" } } });
		expect(await screen.findByRole("button", { name: "Complete login terminal" })).toBeInTheDocument();
	});

	it("shows the account a signed-in harness reports", async () => {
		const readiness = readyCatalog();
		const codex = readiness.agents.find((agent) => agent.id === "codex")!;
		Object.assign(codex.authentication, { account: { email: "dev@example.com", organization: "Acme", plan: "pro", method: "account" } });
		const cursor = readiness.agents.find((agent) => agent.id === "cursor")!;
		Object.assign(cursor.authentication, { account: { method: "api_key", provider: "zai", sourceKind: "environment", source: "CURSOR_API_KEY" } });
		mockInstalledOperations("npm", readiness);
		renderSection();
		expect(await within(await findAgentRow("codex")).findByText("Signed in as dev@example.com · Pro · Acme")).toBeInTheDocument();
		backToList();
		// The credential's source is never shown, only who and how.
		expect(await within(await findAgentRow("cursor")).findByText("Using an API key · zai")).toBeInTheDocument();
	});

	it("keeps the list beside the open harness when there is room", async () => {
		mockInstalledOperations("npm");
		const original = window.ResizeObserver;
		window.ResizeObserver = class {
			constructor(private readonly callback: ResizeObserverCallback) {}
			observe() { this.callback([{ contentRect: { width: 900 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
		try {
			renderSection();
			// The first harness in the sorted list opens without a click.
			const first = await findListRow("claude-code");
			await waitFor(() => expect(first).toHaveAttribute("aria-current", "true"));
			expect(document.querySelector('div[data-agent="claude-code"]')).not.toBeNull();
			expect(screen.queryByRole("button", { name: "All harnesses" })).toBeNull();
			expect(screen.getByRole("textbox", { name: "Search agents" })).toBeInTheDocument();
			await userEvent.click(await findListRow("codex"));
			const page = await waitFor(() => document.querySelector<HTMLElement>('div[data-agent="codex"]')!);
			expect(await within(page).findByRole("button", { name: "Update" })).toBeEnabled();
			expect(await findListRow("codex")).toHaveAttribute("aria-current", "true");
			expect(first).not.toHaveAttribute("aria-current");
			expect(await findListRow("cursor")).toBeInTheDocument();
		} finally {
			window.ResizeObserver = original;
		}
	});

	it("scrolls the side-by-side list on its own, never the Settings body, even with no harness open", async () => {
		mockInstalledOperations("npm");
		const original = window.ResizeObserver;
		window.ResizeObserver = class {
			constructor(private readonly callback: ResizeObserverCallback) {}
			observe() { this.callback([{ contentRect: { width: 900 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
		try {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<div className="settings-thin-scrollbar" data-testid="settings-body"><HarnessSettingsSection /></div>
					</TooltipProvider>
				</QueryClientProvider>,
			);
			const body = screen.getByTestId("settings-body");
			const row = await findListRow("codex");
			// A search that matches nothing leaves no harness open beside the list.
			await userEvent.type(screen.getByRole("textbox", { name: "Search agents" }), "no-such-harness");
			await waitFor(() => expect(screen.queryByRole("button", { name: /codex/i })).toBeNull());
			expect(document.querySelector("[data-harness-detail]")).not.toBeNull();
			expect(row.isConnected).toBe(false);
			body.scrollTop = 200;
			fireEvent.scroll(body);
			expect(body.scrollTop).toBe(0);
		} finally {
			window.ResizeObserver = original;
		}
	});

	it("checks updates from initial readiness without waiting for the page refresh", async () => {
		mockInstalledOperations("npm");
		let resolveRefresh!: (value: unknown) => void;
		const pendingRefresh = new Promise((resolve) => { resolveRefresh = resolve; });
		vi.mocked(apiClient.POST).mockReturnValueOnce(pendingRefresh as never);
		renderSection();
		const row = await findAgentRow("codex");
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/refresh"));
		expect(await within(row).findByRole("button", { name: "Update" })).toBeEnabled();
		expect((vi.mocked(apiClient.GET).mock.calls as unknown[][]).some(([path]) => path === "/api/v1/agents/{agent}/update-advisory")).toBe(true);
		await act(async () => resolveRefresh({ data: readyCatalog() }));
		expect(await within(row).findByRole("button", { name: "Update" })).toBeEnabled();
	});

	it.each(["current", "failed"])("shows cached Update immediately while revalidating, then handles a %s result", async (result) => {
		mockInstalledOperations("npm");
		let resolveRefresh!: (value: unknown) => void;
		let resolveAdvisory!: (value: unknown) => void;
		let rejectAdvisory!: (reason: Error) => void;
		const pendingRefresh = new Promise((resolve) => { resolveRefresh = resolve; });
		const pendingAdvisory = new Promise((resolve, reject) => { resolveAdvisory = resolve; rejectAdvisory = reject; });
		vi.mocked(apiClient.POST).mockReturnValueOnce(pendingRefresh as never);
		const original = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation((path, options) => {
			if (path === "/api/v1/agents/{agent}/update-advisory") return pendingAdvisory as never;
			return (original as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-readiness"], readyCatalog());
		client.setQueryData(["agent-update-advisory", "local", "codex"], {
			agentId: "codex", status: "behind_latest", currentVersion: "1.2.3", latestVersion: "1.3.0", maintenanceMethod: "npm",
		});
		const view = renderSection(undefined, undefined, undefined, client);
		const row = await findAgentRow("codex");
		expect(await within(row).findByRole("button", { name: "Update" })).toBeEnabled();
		expect(within(row).getByText("v1.3.0 available")).toBeInTheDocument();
		expect((vi.mocked(apiClient.GET).mock.calls as unknown[][]).some(([path, options]) => path === "/api/v1/agents/{agent}/update-advisory"
			&& (options as { params?: { path?: { agent?: string } } })?.params?.path?.agent === "codex")).toBe(false);
		await act(async () => resolveRefresh({ data: readyCatalog() }));
		await waitFor(() => expect((vi.mocked(apiClient.GET).mock.calls as unknown[][]).some(([path, options]) => path === "/api/v1/agents/{agent}/update-advisory"
			&& (options as { params?: { path?: { agent?: string } } })?.params?.path?.agent === "codex")).toBe(true));
		expect(within(row).getByRole("button", { name: "Update" })).toBeEnabled();
		if (result === "current") {
			await act(async () => resolveAdvisory({ data: { agentId: "codex", status: "current", currentVersion: "1.3.0", latestVersion: "1.3.0", maintenanceMethod: "npm" } }));
			await waitFor(() => expect(within(row).queryByRole("button", { name: "Update" })).toBeNull());
			expect(within(row).queryByText("v1.3.0 available")).toBeNull();
		} else {
			await act(async () => rejectAdvisory(new Error("offline")));
			await waitFor(() => expect(client.getQueryState(["agent-update-advisory", "local", "codex"])?.status).toBe("error"));
			expect(within(row).getByRole("button", { name: "Update" })).toBeEnabled();
			expect(within(row).getByText("v1.3.0 available")).toBeInTheDocument();
		}
		view.unmount();
	});

	it("keeps cached Login and Install usable while page readiness refreshes", async () => {
		mockInstalledOperations("npm");
		vi.mocked(apiClient.POST).mockReturnValueOnce(new Promise(() => {}) as never);
		const readiness = catalogWithInstalled("codex");
		readiness.agents[1].authentication.state = "unauthorized";
		const original = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation((path, options) => path === "/api/v1/agents/readiness"
			? Promise.resolve({ data: readiness }) as never : (original as (path: string, options: unknown) => Promise<never>)(path, options));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-readiness"], readiness);
		const view = renderSection(undefined, undefined, undefined, client);
		const codexRow = await findAgentRow("codex");
		expect(await within(codexRow).findByRole("button", { name: "Login" })).toBeEnabled();
		const claudeRow = await findAgentRow("claude-code");
		expect(await within(claudeRow).findByRole("button", { name: "Install" })).toBeEnabled();
		view.unmount();
	});

	it.each(["unknown", "configured"])("does not force Login before an update for %s auth", async (authentication) => {
		const readiness = readyCatalog();
		readiness.agents[1].authentication.state = authentication;
		mockInstalledOperations("npm", readiness);
		renderSection();
		const row = await findAgentRow("codex");
		expect(await within(row).findByRole("button", { name: "Update" })).toBeEnabled();
		if (authentication === "unknown") expect(within(row).getByRole("button", { name: "Login" })).toBeEnabled();
		else expect(within(row).queryByRole("button", { name: "Login" })).toBeNull();
		// Credential presence alone does not imply a failed provider check.
		if (authentication === "configured") expect(within(row).getByText("Installed")).toBeInTheDocument();
		else expect(within(row).queryByText("Connected")).toBeNull();
	});

	it("offers setup for unknown auth without blocking updates or the model catalog", async () => {
		const readiness = readyCatalog();
		readiness.agents[1].authentication.state = "unknown";
		mockInstalledOperations("npm", readiness);
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		const models = { agentId: "codex", models: [{ id: "example-model", label: "Example model" }] };
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "codex", action: "setup", launchMode: "terminal", available: true }] } } as never;
			if (path === "/api/v1/agents/{agent}/models") return { data: models } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		const post = vi.mocked(apiClient.POST).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => path === "/api/v1/agents/{agent}/models/refresh"
			? { data: models } as never : (post as (path: string, options: unknown) => Promise<never>)(path, options));
		const { client } = renderSection();
		const listRow = await findListRow("codex");
		await within(listRow).findByText("Setup status unavailable");
		const page = await findAgentRow("codex");
		expect(await within(page).findByRole("button", { name: "Update" })).toBeEnabled();
		expect(within(page).getByRole("button", { name: "Set up" })).toBeEnabled();
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		const list = await within(page).findByRole("list", { name: "Available models" });
		expect(within(list).getByText("Example model")).toBeInTheDocument();
		backToList();
		act(() => { client.setQueryData(["agent-update-advisory", "local", "codex"], { agentId: "codex", status: "current", currentVersion: "1.3.0" }); });
		const currentRow = await findListRow("codex");
		await waitFor(() => expect(within(currentRow).queryByRole("img")).toBeNull());
		expect(currentRow.querySelector(".bg-error")).toBeNull();
	});

	it.each(["future_status", ""])("keeps an observed version without claiming an update for status %s", async (status) => {
		mockInstalledOperations("npm");
		const { client } = renderSection();
		const listRow = await findListRow("codex");
		await within(listRow).findByRole("img", { name: "v1.3.0 available" });
		act(() => { client.setQueryData(["agent-update-advisory", "local", "codex"], {
			agentId: "codex", status, currentVersion: "2025.09.25", source: "npm", checkedAt: "2026-10-06T00:00:00Z",
		}); });
		await waitFor(() => expect(within(listRow).queryByRole("img")).toBeNull());
		const row = await findAgentRow("codex");
		expect(within(row).getByText("2025.09.25")).toBeInTheDocument();
		expect(within(row).queryByText(/available$/)).toBeNull();
		expect(within(row).queryByRole("button", { name: "Update" })).toBeNull();
		expect(within(row).getByText("Update availability could not be verified.")).toBeInTheDocument();
	});

	it("uses the detected manager rather than a stale saved method", async () => {
		mockInstalledOperations("unsupported-old-method");
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/update-advisory" && (options as { params?: { query?: { refresh?: boolean } } })?.params?.query?.refresh) return { data: { agentId: "codex", status: "behind_latest", currentVersion: "1.2.3", latestVersion: "1.3.0", source: "homebrew" } } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		const { client } = renderSection();
		await within(await findListRow("codex")).findByRole("img", { name: "v1.3.0 available" });
		act(() => { client.setQueryData(["agent-update-advisory", "local", "codex"], {
			agentId: "codex", status: "behind_latest", currentVersion: "1.2.3", latestVersion: "1.3.0", source: "homebrew",
		}); });
		const row = await findAgentRow("codex");
		await waitFor(() => expect(within(row).getByRole("button", { name: "Update" })).toBeEnabled());
		await userEvent.click(within(row).getByRole("button", { name: "Update" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "codex" } }, body: { method: "homebrew", operation: "update", expectedVersion: "1.3.0" } });
		expect(within(row).getByRole("status")).toHaveTextContent("Updating");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it.each(["already-current", "different-owner", "unknown"])("does not run an update when the click-time probe reports %s", async (state) => {
		mockInstalledOperations("npm");
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/update-advisory" && (options as { params?: { query?: { refresh?: boolean } } })?.params?.query?.refresh) return { data: {
				agentId: "codex", status: state === "already-current" ? "current" : state === "unknown" ? "unknown" : "behind_latest",
				currentVersion: state === "already-current" ? "1.3.0" : "1.2.3", latestVersion: "1.3.0", maintenanceMethod: state === "different-owner" ? "homebrew" : "npm",
			} } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		renderSection();
		await userEvent.click(await within(await findAgentRow("codex")).findByRole("button", { name: "Update" }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Updating", busy: true })).toBeNull());
		expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/update-advisory", { params: { path: { agent: "codex" }, query: { refresh: true } } });
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("installs the newer release the click-time check found through the same method", async () => {
		mockInstalledOperations("npm");
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/update-advisory" && (options as { params?: { query?: { refresh?: boolean } } })?.params?.query?.refresh) return { data: {
				agentId: "codex", status: "behind_latest", currentVersion: "1.2.3", latestVersion: "2.0.0", maintenanceMethod: "npm",
			} } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "codex" } }, body: { method: "npm", operation: "update", expectedVersion: "2.0.0" } }));
		expect(within(row).queryByText(/Select Update again/)).toBeNull();
	});

	it("does not let saved job history override missing current ownership evidence", async () => {
		mockInstalledOperations("npm");
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/update-advisory") return { data: { agentId: "codex", status: "behind_latest", currentVersion: "1.2.3", latestVersion: "1.3.0", source: "official-release" } } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		renderSection();
		const row = await findAgentRow("codex");
		expect(await within(row).findByRole("button", { name: "Update manually" })).toBeEnabled();
		expect(within(row).queryByRole("button", { name: "Update" })).toBeNull();
	});

	it("shows update progress on the page and in the list while it runs", async () => {
		mockInstalledOperations("npm");
		renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "codex" } }, body: { method: "npm", operation: "update", expectedVersion: "1.3.0" } });
		expect(within(row).getByRole("status")).toHaveTextContent("Updating");
		expect(within(row).getByRole("button", { name: "Updating", busy: true })).toBeDisabled();
		expect(within(row).queryByRole("button", { name: "Show diagnostics" })).toBeNull();
		backToList();
		expect(within(await findListRow("codex")).getByRole("status")).toHaveTextContent("Updating…");
	});

	it("explains a harness with no installable method instead of questioning its ownership", async () => {
		const reason = "Built into AO; update AO to update the harness.";
		const readiness = catalogWithInstalled("goose");
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [...plans.agents.filter((plan) => plan.agentId !== "goose"), {
				agentId: "goose", available: false, automatic: false, method: "manual", reason,
				methods: [{ id: "manual", label: "Manual", available: false, recommended: true, reason, reinstallAvailable: false, updateAvailable: false }],
			}] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/{agent}/update-advisory") {
				const agentId = (options as { params: { path: { agent: string } } }).params.path.agent;
				return { data: { agentId, status: "unknown", reason: "version_unparseable", checkedAt: "2026-10-08T00:00:00Z" } } as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockResolvedValue({ data: readiness } as never);
		renderSection();
		const row = await findAgentRow("goose");
		expect(within(row).getAllByText(reason).length).toBeGreaterThan(0);
		expect(within(row).queryByText("Installation method could not be verified. Manage this CLI using its original installer.")).toBeNull();
		expect(within(row).queryByText("Update availability could not be verified.")).toBeNull();
	});

	it("does not guess ownership or offer a method picker for a manual installation", async () => {
		mockInstalledOperations();
		renderSection();
		const row = await findAgentRow("codex");
		expect(within(row).queryByRole("button", { name: "Update" })).toBeNull();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		await userEvent.click(within(row).getByRole("button", { name: "Update manually" }));
		expect(openExternal).toHaveBeenCalledWith("https://github.com/openai/codex");
		expect(within(row).getByText("Installation method could not be verified. Manage this CLI using its original installer.")).toBeInTheDocument();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(within(row).queryByRole("combobox")).toBeNull();
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("never substitutes an available manager for an unsupported saved method", async () => {
		mockInstalledOperations("official-installer");
		renderSection();
		const row = await findAgentRow("codex");
		expect(within(row).queryByRole("button", { name: "Update" })).toBeNull();
		expect(within(row).getByRole("button", { name: "Update manually" })).toBeEnabled();
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("does not ask a harness with not-applicable authentication to log in before updating", async () => {
		const readiness = readyCatalog();
		readiness.agents[1].authentication.state = "not_applicable";
		mockInstalledOperations("npm", readiness);
		renderSection();
		const row = await findAgentRow("codex");
		expect(await within(row).findByRole("button", { name: "Update" })).toBeEnabled();
		expect(within(row).queryByRole("button", { name: "Login" })).toBeNull();
	});

	it("reopens details for a daemon rejection and retries the same update", async () => {
		mockInstalledOperations("npm");
		const post = vi.mocked(apiClient.POST);
		const previous = post.getMockImplementation()!;
		post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/install") return { error: { error: "HARNESS_ACTIVE", code: "HARNESS_ACTIVE", message: "End the active Codex session before updating.", requestId: "test-active-session" } } as never;
			return (previous as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		expect(await within(row).findByRole("alert")).toHaveTextContent("End the active Codex session before updating.");
		expect(within(row).getByRole("tab", { name: "Account" })).toHaveAttribute("aria-selected", "true");
		await userEvent.click(within(row).getByRole("button", { name: "Retry update" }));
		const requests = (vi.mocked(apiClient.POST).mock.calls as unknown[][]).filter(([path]) => path === "/api/v1/agents/{agent}/install");
		expect(requests).toHaveLength(2);
		for (const [, options] of requests) expect(options).toMatchObject({ body: { method: "npm", operation: "update" } });
	});

	it("updates without asking when the installer replaces the running release", async () => {
		mockInstalledOperations("npm", readyCatalog(), { liveSessions: 2, sessionIds: ["s1", "s2"], level: "warn" });
		renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "codex" } },
			body: { method: "npm", operation: "update", expectedVersion: "1.3.0" },
		}));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("updates without asking when the installer keeps the running release", async () => {
		mockInstalledOperations("npm", readyCatalog(), { liveSessions: 2, sessionIds: ["s1", "s2"], level: "safe" });
		renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "codex" } },
			body: { method: "npm", operation: "update", expectedVersion: "1.3.0" },
		}));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("turns Update into View sessions when the sessions must end first", async () => {
		mockInstalledOperations("npm", readyCatalog(), { liveSessions: 2, sessionIds: ["s1", "s2"], level: "blocked" });
		renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "View sessions (2)" }));
		expect(await screen.findByRole("dialog", { name: "Sessions using Codex" })).toHaveTextContent("2 open sessions are using Codex.");
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("lists the sessions instead of offering Retry when the daemon refuses for them", async () => {
		mockInstalledOperations("npm");
		const post = vi.mocked(apiClient.POST);
		const previous = post.getMockImplementation()!;
		post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/install") return { error: { error: "conflict", code: "HARNESS_ACTIVE", message: "end active sessions", requestId: "r1", details: { count: 1, sessionIds: ["s1"], reviewerSessionIds: [], level: "blocked", starting: false } } } as never;
			return (previous as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		expect(await screen.findByRole("dialog", { name: "Sessions using Codex" })).toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Retry update" })).toBeNull();
		expect(within(row).queryByRole("alert")).toBeNull();
	});

	it("opens a failed update once and does not reopen it while unrelated jobs are polled", async () => {
		mockInstalledOperations("npm");
		const { client } = renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		backToList();
		const failed = { target: "codex", method: "npm", status: "failed", startedAt: "2026-09-27T12:00:00Z", error: "Update failed" };
		act(() => { client.setQueryData(["agent-install-jobs"], [failed]); });
		await waitFor(() => expect(document.querySelector('div[data-agent="codex"]')).not.toBeNull());
		await findAgentRow("claude-code");
		act(() => { client.setQueryData(["agent-install-jobs"], [failed, { target: "goose", status: "installing", output: "Downloading" }]); });
		await waitFor(() => expect(document.querySelector('div[data-agent="claude-code"]')).not.toBeNull());
		expect(document.querySelector('div[data-agent="codex"]')).toBeNull();
		backToList();
		expect(await within(await findListRow("goose")).findByRole("status")).toHaveTextContent("Working…");
	});

	it("prioritizes login and never auto-updates", async () => {
		const readiness = catalogWithInstalled("codex");
		readiness.agents[1].authentication.state = "unauthorized";
		mockInstalledOperations("npm", readiness);
		let probed = false;
		let resolveClose!: (value: unknown) => void;
		const closing = new Promise((resolve) => { resolveClose = resolve; });
		const post = vi.mocked(apiClient.POST);
		const previous = post.getMockImplementation()!;
		post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "codex", action: "login", terminal: { handleId: "auth-codex", workingDir: "/tmp", title: "Codex login", createdAt: "2026-10-07T00:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				probed = true;
				return { data: { agent: { id: "codex", authStatus: "authorized" }, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure" && probed) return { data: {
				agents: [agentReadiness("codex", "Codex", { authentication: "authorized" })],
			} } as never;
			return (previous as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		vi.spyOn(apiClient, "DELETE").mockImplementation(async () => await closing as never);
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
		renderSection();
		const row = await findAgentRow("codex");
		expect(await within(row).findByText("v1.3.0 available")).toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Update" })).toBeNull();
		await userEvent.click(within(row).getByRole("button", { name: "Login" }));
		expect(within(row).getByRole("tab", { name: "Account" })).toHaveAttribute("aria-selected", "true");
		await userEvent.click(await screen.findByRole("button", { name: "Complete login terminal" }));
		await waitFor(() => expect(apiClient.DELETE).toHaveBeenCalled());
		expect(within(row).queryByRole("button", { name: "Update" })).toBeNull();
		await act(async () => { resolveClose({ data: undefined }); });
		await waitFor(() => expect(within(row).getByRole("button", { name: "Update" })).toBeEnabled());
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("records only a successful update observed here, not job or check timestamps", async () => {
		mockInstalledOperations("npm");
		const { client } = renderSection();
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Update" }));
		const completed = {
			target: "codex", method: "npm", status: "succeeded", startedAt: "2026-09-27T12:00:00Z",
			finishedAt: "2026-10-07T12:00:00Z", updatedAt: "2026-10-08T12:00:00Z", output: "Update completed",
		};
		const get = vi.mocked(apiClient.GET);
		const previous = get.getMockImplementation()!;
		get.mockImplementation(async (path, options) => path === "/api/v1/agents/install-jobs" ? { data: { jobs: [completed] } } as never : (previous as (path: string, options: unknown) => Promise<never>)(path, options));
		act(() => { client.setQueryData(["agent-install-jobs"], [completed]); });
		await waitFor(() => expect(row.querySelector("time")).toHaveAttribute("datetime", "2026-10-07T12:00:00Z"));
		expect(within(row).queryByRole("button", { name: "Show diagnostics" })).toBeNull();
	});

	it("keeps updates and displayed versions scoped to the selected host", async () => {
		mockInstalledOperations("npm");
		hostMocks.connected = ["remote-1"];
		const localGET = vi.mocked(apiClient.GET).getMockImplementation()!;
		hostMocks.remoteGET.mockImplementation(async (path: string, options: unknown) => {
			if (path === "/api/v1/agents/{agent}/update-advisory") return { data: {
				agentId: "codex", status: (options as { params: { path: { agent: string } } }).params.path.agent === "codex" ? "behind_latest" : "current", currentVersion: "9.4.0", latestVersion: "9.5.0", source: "homebrew",
			} };
			return (localGET as (path: string, options: unknown) => Promise<unknown>)(path, options);
		});
		hostMocks.remotePOST.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "codex", method: "homebrew", status: "installing", startedAt: "2026-10-07T00:00:00Z" } };
			return { data: readyCatalog() };
		});
		try {
			renderSection();
			await within(await findListRow("codex")).findByRole("img", { name: "v1.3.0 available" });
			await userEvent.click(screen.getByRole("button", { name: "Runs on" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "remote-1" }));
			await waitFor(() => expect(within(document.querySelector<HTMLElement>('button[data-agent="codex"]')!).getByRole("img", { name: "v9.5.0 available" })).toBeInTheDocument());
			const row = await findAgentRow("codex");
			expect(within(row).getByText("v9.4.0")).toBeInTheDocument();
			expect(within(row).queryByText("v1.2.3")).toBeNull();
			expect(within(row).getByText("v9.5.0 available")).toBeInTheDocument();
			await userEvent.click(within(row).getByRole("button", { name: "Update" }));
			await waitFor(() => expect(hostMocks.remotePOST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything()));
			expect(hostMocks.remotePOST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "codex" } }, body: { method: "homebrew", operation: "update", expectedVersion: "9.5.0" } });
			expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
		} finally {
			hostMocks.connected = [];
			hostMocks.remoteGET.mockReset();
			hostMocks.remotePOST.mockReset();
		}
	});

	it("keeps the local view free of cloud logins", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = { id: "org-1" };
		renderSection();

		const claudeRow = await findListRow("claude-code");
		expect(screen.getByRole("button", { name: "Runs on" })).toHaveTextContent("This computer");
		expect(screen.queryByRole("button", { name: "Login" })).toBeNull();
		expect(within(claudeRow).queryByText(/Cloud/)).toBeNull();
		expect(screen.getByText("Goose")).toBeInTheDocument();
	});

	it("logs cloud harnesses in from the cloud view", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = { id: "org-1" };
		cloudMocks.connections = [{ provider: "codex", label: "default", validationState: "valid" }];
		const user = userEvent.setup();
		renderSection();
		await screen.findByText("Goose");

		await user.click(screen.getByRole("button", { name: "Runs on" }));
		await user.click(screen.getByRole("menuitem", { name: "Cloud" }));
		// Only cloud-supported harnesses, listed like the local view.
		expect(screen.queryByText("Goose")).toBeNull();
		const claudeListRow = await findListRow("claude-code");
		expect(within(claudeListRow).getByText("Not connected")).toBeInTheDocument();
		expect(within(claudeListRow).queryByRole("button", { name: "Login" })).toBeNull();

		// Its page has only Account and Models tabs, and no local install controls.
		const claudePage = await findAgentRow("claude-code");
		expect(within(claudePage).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Account", "Models"]);
		expect(within(claudePage).queryByRole("button", { name: "Install" })).toBeNull();
		expect(within(claudePage).getByText("Not connected")).toBeInTheDocument();
		// The version sits in its own Installation card, as on the local Account tab.
		expect(within(claudePage).getByRole("heading", { name: "Installation" })).toBeInTheDocument();
		expect(within(claudePage).getByText("Installed version")).toBeInTheDocument();
		expect(within(claudePage).getByText("Version unavailable")).toBeInTheDocument();
		await user.click(within(claudePage).getByRole("button", { name: "Login" }));
		expect(within(claudePage).getByTestId("cloud-harness-login")).toBeInTheDocument();
		expect(within(claudePage).queryByRole("button", { name: "Login" })).toBeNull();
		await user.click(within(claudePage).getByRole("button", { name: "Cancel" }));
		expect(within(claudePage).queryByTestId("cloud-harness-login")).toBeNull();

		const codexPage = await findAgentRow("codex");
		expect(within(codexPage).getByText("Connected")).toBeInTheDocument();
		expect(within(codexPage).queryByRole("button", { name: "Login" })).toBeNull();
		await user.click(within(codexPage).getByRole("button", { name: "Log in again" }));
		expect(within(codexPage).getByRole("button", { name: "Log in with ChatGPT" })).toBeInTheDocument();
	});

	it("switches between this computer and Cloud from the one Runs on menu", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = { id: "org-1" };
		const onViewChange = vi.fn();
		const user = userEvent.setup();
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TooltipProvider><HarnessSettingsSection onViewChange={onViewChange} /></TooltipProvider></QueryClientProvider>);
		await screen.findByText("Goose");

		await user.click(screen.getByRole("button", { name: "Runs on" }));
		await user.click(screen.getByRole("menuitem", { name: "Cloud" }));
		await waitFor(() => expect(screen.queryByText("Goose")).toBeNull());
		expect(screen.getByRole("button", { name: "Runs on" })).toHaveTextContent("Cloud");

		await user.click(screen.getByRole("button", { name: "Runs on" }));
		await user.click(screen.getByRole("menuitem", { name: "This computer" }));
		expect(await screen.findByText("Goose")).toBeInTheDocument();
		expect(onViewChange.mock.calls).toEqual([["cloud"], ["local"]]);
	});

	it("reads a harness as connected only from its valid default connection", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = { id: "org-1" };
		// Several connections for one provider: whichever comes last must not decide.
		cloudMocks.connections = [
			{ provider: "codex", label: "default", validationState: "valid" },
			{ provider: "codex", label: "secondary", validationState: "invalid" },
			{ provider: "claude-code", label: "default", validationState: "invalid" },
			{ provider: "claude-code", label: "secondary", validationState: "valid" },
		];
		renderSection(undefined, undefined, "cloud");

		expect(within(await findListRow("codex")).getByText("Connected")).toBeInTheDocument();
		expect(within(await findListRow("claude-code")).getByText("Not connected")).toBeInTheDocument();
	});

	it("opens straight into the cloud view when asked", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = { id: "org-1" };
		renderSection(undefined, undefined, "cloud");

		expect(await screen.findByRole("button", { name: "Runs on" })).toHaveTextContent("Cloud");
		expect(await findListRow("claude-code")).toBeInTheDocument();
		expect(screen.queryByText("Goose")).toBeNull();
	});

	it("asks to sign in to AO Cloud in the cloud view when signed out", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = undefined;
		renderSection(undefined, undefined, "cloud");

		expect(await screen.findByText(/Sign in to Orchestrator Cloud/)).toBeInTheDocument();
		expect(screen.queryByText("Claude Code")).toBeNull();
	});

	it("offers no cloud view while the cloud feature is off", async () => {
		cloudMocks.cloudEnabled = false;
		cloudMocks.org = { id: "org-1" };
		cloudMocks.connections = [{ provider: "claude-code", label: "default", validationState: "valid" }];
		renderSection(undefined, undefined, "cloud");

		const claudeRow = await findListRow("claude-code");
		// With no Cloud and no remote machine there is nowhere else to pick.
		expect(screen.queryByRole("button", { name: "Runs on" })).toBeNull();
		expect(within(claudeRow).queryByRole("button", { name: "Login" })).toBeNull();
		expect(screen.getByText("Goose")).toBeInTheDocument();
	});

	it("refreshes local readiness in the background without a Refresh login button", async () => {
		const authorized = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "authorized" })] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: authorized } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockResolvedValue({ data: authorized } as never);
		renderSection();

		const row = await findAgentRow("claude-code");
		expect(await within(row).findByText("Connected")).toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Refresh login" })).toBeNull();
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/refresh");
		expect(within(row).queryByRole("button", { name: "Login" })).toBeNull();
		expect(within(row).queryByRole("button", { name: "Authorized" })).toBeNull();
	});

	it("offers native login when fx is installed but unauthorized", async () => {
		const fxCatalog = { agents: [{ ...catalogWithInstalled("claude-code").agents[0], id: "fx", label: "fx", authentication: { state: "unauthorized", freshness: "fresh", reason: "fx is not logged in.", reasonCode: "", attemptedAt: null, checkedAt: null } }] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: fxCatalog } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "fx", action: "login", launchMode: "terminal", available: true, displayCommand: "fx login", documentationUrl: "https://fx.sh/docs" }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [{ agentId: "fx", available: true, automatic: true, method: "official-installer", documentationUrl: "https://fx.sh/docs", methods: [] }] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockResolvedValue({ data: fxCatalog } as never);
		renderSection();
		const row = await findAgentRow("fx");
		expect(await within(row).findByRole("button", { name: "Login" })).toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Instructions" })).not.toBeInTheDocument();
	});

	it("keeps configured MiMo Code unverified and offers to log in again", async () => {
		const configured = { agents: [agentReadiness("mimo-code", "MiMo Code", { authentication: "configured" })] };
		configured.agents[0].authentication.diagnostics = [{ method: "provider_validation", code: "probe_timeout",
			reason: "Provider check timed out.", checkedAt: "2026-10-10T10:00:00Z", cached: false, durationMs: 0 }];
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: configured } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "mimo-code", action: "login", launchMode: "terminal", available: true }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		renderSection();
		const row = await findAgentRow("mimo-code");
		expect(await within(row).findByText("Credentials not verified")).toBeInTheDocument();
		expect(within(row).queryByText("Configured")).toBeNull();
		expect(within(row).queryByRole("button", { name: "Login" })).not.toBeInTheDocument();
		expect(within(row).getByRole("button", { name: "Log in again" })).toBeEnabled();
	});

	it("offers fx installation while readiness refreshes automatically", async () => {
		const fxCatalog = { agents: [{ ...catalogWithInstalled().agents[0], id: "fx", label: "fx" }] };
		const fxPlan = { agentId: "fx", available: true, automatic: true, method: "official-installer", command: "bash <downloaded from https://fx.sh/setup.sh>", documentationUrl: "https://fx.sh/docs", expectedDestination: "~/.local/bin/fx", methods: [{ id: "official-installer", label: "Official installer", available: true, recommended: true, command: "bash <downloaded from https://fx.sh/setup.sh>", reinstallAvailable: false }] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "fx", action: "login", launchMode: "terminal", available: true, displayCommand: "fx login", documentationUrl: "https://fx.sh/docs" }] } } as never;
			if (path === "/api/v1/agents/readiness") return { data: fxCatalog } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [fxPlan] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "fx", status: "installing", method: "official-installer" } } as never;
			return { data: fxCatalog } as never;
		});
		renderSection();
		const row = await findAgentRow("fx");
		expect(within(row).queryByRole("button", { name: "Instructions" })).not.toBeInTheDocument();
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/refresh"));
		await userEvent.click(await within(row).findByRole("button", { name: "Install" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "fx" } }, body: { method: "official-installer", operation: "install" } });
	});

	it("never lets the Settings body scroll on the harness page", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<TooltipProvider>
					<div className="settings-thin-scrollbar" data-testid="settings-body">
						<HarnessSettingsSection />
					</div>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		const body = screen.getByTestId("settings-body");
		// The list scrolls inside its own box, before and after a page opens.
		await findListRow("codex");
		expect(document.querySelector("[data-harness-detail]")).not.toBeNull();
		body.scrollTop = 300;
		fireEvent.scroll(body);
		expect(body.scrollTop).toBe(0);
		await findAgentRow("codex");
		// Focus or scrollIntoView can still move an overflow: hidden body.
		body.scrollTop = 120;
		fireEvent.scroll(body);
		expect(body.scrollTop).toBe(0);
	});

	it("opens a targeted harness page without scrolling the dialog, focuses Install, and highlights it for two seconds once", async () => {
		const scrollIntoView = vi.fn();
		const setTimeoutSpy = vi.spyOn(window, "setTimeout");
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
		const view = renderSection("codex");
		const row = await findAgentRow("codex");
		const install = await within(row).findByRole("button", { name: "Install" });

		await waitFor(() => expect(document.activeElement).toBe(install));
		// The dialog body does not scroll while a page is open; scrolling it shifted the page out of view.
		expect(scrollIntoView).not.toHaveBeenCalled();
		expect(row).toHaveAttribute("data-focus-highlighted");
		// The page replaces the list, so its search steps aside.
		expect(screen.queryByRole("textbox", { name: "Search agents" })).toBeNull();

		const highlightTimeout = setTimeoutSpy.mock.calls.find(([, delay]) => delay === 2_000)?.[0];
		expect(highlightTimeout).toBeTypeOf("function");
		act(() => highlightTimeout?.());
		expect(row).not.toHaveAttribute("data-focus-highlighted");

		view.rerender(
			<QueryClientProvider client={view.client}>
				<TooltipProvider>
					<HarnessSettingsSection focusAgentId="cursor" />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(scrollIntoView).not.toHaveBeenCalled();
	});

	it("focuses Login for an installed harness when authentication is required", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") {
				return { data: { plans: [{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true }] } } as never;
			}
			return { data: undefined } as never;
		});
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
		renderSection("claude-code");
		const row = await findAgentRow("claude-code");
		const login = await within(row).findByRole("button", { name: "Login" });

		await waitFor(() => expect(document.activeElement).toBe(login));
	});

	it("falls back to the Account tab when the targeted harness has no primary action", async () => {
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
		renderSection("claude-code");
		const row = await findAgentRow("claude-code");

		await waitFor(() => expect(document.activeElement).toBe(within(row).getByRole("tab", { name: "Account" })));
	});

	it("does not scroll, focus, or highlight for an unknown harness id", async () => {
		const scrollIntoView = vi.fn();
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
		renderSection("not-a-harness");
		await screen.findByText("Codex");
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/install-jobs"));

		expect(scrollIntoView).not.toHaveBeenCalled();
		expect(document.querySelector("[data-focus-highlighted]")).toBeNull();
		expect(document.activeElement).toBe(document.body);
	});

	it("shows installed harnesses and install actions without authentication UI", async () => {
		renderSection();
		// The list carries status as a tooltip; the harness page states it.
		await waitFor(async () => expect(await findListRow("claude-code")).toHaveAccessibleDescription("Installed"), { timeout: 10_000 });
		expect(await findListRow("codex")).toBeInTheDocument();
		const page = await findAgentRow("claude-code");
		expect(within(page).getAllByText("Installed").length).toBeGreaterThan(0);
		expect(screen.queryByText(/sign in/i)).not.toBeInTheDocument();
	});

	it("shows the authentication action for an installed agent and opens documentation", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") {
				return { data: { plans: [{ agentId: "claude-code", action: "login", launchMode: "documentation", available: true, documentationUrl: "https://example.test/login" }] } } as never;
			}
			return { data: undefined } as never;
		});
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderSection();
		const row = await findAgentRow("claude-code");
		const login = await within(row).findByRole("button", { name: "Login" });
		await userEvent.click(login);
		expect(openExternal).toHaveBeenCalledWith("https://example.test/login");
	});

	it("opens the installation guide for a manual-only harness", async () => {
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderSection();
		const row = await findAgentRow("codewhale");
		await userEvent.click(await within(row).findByRole("button", { name: "Open installation guide" }));

		expect(openExternal).toHaveBeenCalledWith("https://github.com/Hmbown/Codewhale");
	});

	it("classifies an unauthorized Unreal Agent as not configured and offers documentation", async () => {
		const unrealCatalog = { agents: [agentReadiness("unreal-agent", "Unreal Agent", { authentication: "unauthorized" })] };
		const documentationUrl = "https://github.com/Untrivial-ai/agent-orchestrator/blob/main/docs/harnesses/unreal-agent.md";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: unrealCatalog } as never;
			if (path === "/api/v1/agents/auth-plans") {
				return { data: { plans: [{ agentId: "unreal-agent", action: "setup", launchMode: "documentation", available: true, documentationUrl }] } } as never;
			}
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockResolvedValue({ data: unrealCatalog } as never);
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);

		renderSection();
		const row = await findAgentRow("unreal-agent");
		expect(await within(row).findByText("Not set up")).toBeInTheDocument();
		const documentation = within(row).getByRole("button", { name: "View documentation" });
		await userEvent.click(documentation);
		expect(openExternal).toHaveBeenCalledWith(documentationUrl);
	});

	it("keeps Unreal documentation available with a neutral configured status", async () => {
		const unrealCatalog = { agents: [agentReadiness("unreal-agent", "Unreal Agent", { authentication: "configured" })] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: unrealCatalog } as never;
			if (path === "/api/v1/agents/auth-plans") {
				return { data: { plans: [{ agentId: "unreal-agent", action: "setup", launchMode: "documentation", available: true, documentationUrl: "https://example.test/unreal" }] } } as never;
			}
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockResolvedValue({ data: unrealCatalog } as never);

		renderSection();
		const row = await findAgentRow("unreal-agent");
		expect(await within(row).findByText("Configured")).toBeInTheDocument();
		expect(within(row).getByRole("button", { name: "View documentation" })).toBeEnabled();
		await userEvent.click(within(row).getByRole("tab", { name: "Health" }));
		expect(within(row).getByText("Connection not checked")).toBeInTheDocument();
		expect(within(row).queryByText("Credentials not verified")).toBeNull();
	});

	it("shows Open Interpreter's local provider configuration as configured, not connected", async () => {
		const interpreterCatalog = { agents: [agentReadiness("open-interpreter", "Open Interpreter", { authentication: "configured" })] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: interpreterCatalog } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "open-interpreter", action: "setup", launchMode: "terminal", available: true }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockResolvedValue({ data: interpreterCatalog } as never);

		renderSection();
		const row = await findAgentRow("open-interpreter");
		expect(await within(row).findByText("Configured")).toBeInTheDocument();
		expect(within(row).queryByText("Connected")).toBeNull();
		expect(within(row).queryByRole("button", { name: "Set up" })).not.toBeInTheDocument();
	});

	it.each(["unknown", "configured", "unauthorized"] as const)("keeps Docker configuration guidance reachable with %s authentication", async (authentication) => {
		const dockerCatalog = { agents: [agentReadiness("docker-agent", "Docker Agent", { authentication })] };
		const documentationUrl = "https://example.test/docker-agent/setup";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: dockerCatalog } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "docker-agent", action: "setup", launchMode: "documentation", available: true, documentationUrl }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockResolvedValue({ data: dockerCatalog } as never);
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);

		renderSection();
		const row = await findAgentRow("docker-agent");
		expect(await within(row).findByText(authentication === "configured" ? "Configured" : authentication === "unauthorized" ? "Not set up" : "Setup status unavailable")).toBeInTheDocument();
		await userEvent.click(within(row).getByRole("button", { name: "View documentation" }));
		expect(openExternal).toHaveBeenCalledWith(documentationUrl);
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/auth", expect.anything());
		expect(within(row).queryByText("Connected")).toBeNull();
	});

	it("shows View documentation instead of Open terminal login for documentation-only plans with provider-key methods", async () => {
		const aiderCatalog = { agents: [agentReadiness("aider", "Aider", { authentication: "unknown" })] };
		const documentationUrl = "https://aider.chat/docs/config/api-keys.html";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: aiderCatalog } as never;
			if (path === "/api/v1/agents/auth-plans") return {
				data: {
					plans: [{
						agentId: "aider",
						action: "setup",
						launchMode: "documentation",
						available: true,
						documentationUrl,
						methods: [{ id: "env_OPENAI_API_KEY", label: "OpenAI API key", secret: true }],
					}],
				},
			} as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);

		renderSection();
		const row = await findAgentRow("aider");
		await userEvent.click(within(row).getByRole("button", { name: "Set up" }));
		expect(within(row).queryByRole("button", { name: "Open terminal login" })).toBeNull();
		await userEvent.click(within(row).getByRole("button", { name: "View documentation" }));
		expect(openExternal).toHaveBeenCalledWith(documentationUrl);
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/auth", expect.anything());
	});

	it("shows cached readiness while silently refreshing when the page opens", async () => {
		const refreshed = catalogWithInstalled("claude-code", "codex");
		let current = catalog;
		let resolveRefresh!: (value: { data: typeof refreshed }) => void;
		const pendingRefresh = new Promise<{ data: typeof refreshed }>((resolve) => { resolveRefresh = resolve; });
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: current } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/refresh") return await pendingRefresh as never;
			return { data: undefined } as never;
		});

		renderSection();
		const row = await findAgentRow("codex");

		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/refresh"));
		await within(row).findByRole("button", { name: "Install" });
		expect(screen.queryByRole("button", { name: "Refresh harness status" })).not.toBeInTheDocument();
		expect(screen.queryByText("Checking…")).not.toBeInTheDocument();
		await act(async () => {
			current = refreshed;
			resolveRefresh({ data: refreshed });
		});
		await waitFor(() => {
			expect(within(row).getByText("Installed")).toBeInTheDocument();
			expect(within(row).queryByRole("button", { name: "Install" })).toBeNull();
		});
	});

	it("runs a fresh authentication check after terminal completion", async () => {
		const authorized = catalogWithInstalled("claude-code");
		authorized.agents[0].authentication.state = "authorized";
		let probeCalls = 0;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true },
			] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/probe") {
				probeCalls += 1;
				return { data: { agent: { id: "claude-code", label: "Claude Code", authStatus: "authorized" }, supported: true, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: authorized } as never;
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "claude-code",
				action: "login",
				guidance: "Complete login in the terminal.",
				terminal: {
					handleId: "auth-terminal-1",
					title: "Claude Code login",
					workingDir: "/tmp",
					createdAt: "2026-09-15T00:00:00Z",
				},
			} } as never;
			return { data: undefined } as never;
		});
		const close = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		const user = userEvent.setup();

		renderSection();
		const row = await findAgentRow("claude-code");
		const login = await within(row).findByRole("button", { name: "Login" });
		await user.click(login);
		await within(row).findByTestId("inline-terminal-body");
		expect(terminalStateCallback.value).toBeDefined();
		expect(terminalFocusRequested.value).toBe(false);

		act(() => terminalStateCallback.value?.("attached"));
		await waitFor(() => expect(terminalFocusRequested.value).toBe(true));

		act(() => terminalStateCallback.value?.("exited"));
		await waitFor(() => expect(probeCalls).toBe(1));

		await waitFor(() => expect(close).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", {
			params: { path: { handleId: "auth-terminal-1" } },
		}));
		await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument());
	});

	function mockClaudeLogin({ probeStatus = "authorized", beforePlans }: { probeStatus?: string; beforePlans?: () => Promise<void> } = {}) {
		const authorized = catalogWithInstalled("claude-code");
		authorized.agents[0].authentication.state = "authorized";
		const calls = { auth: 0, probe: 0 };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") {
				await beforePlans?.();
				return { data: { plans: [
					{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true },
				] } } as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/probe") {
				calls.probe += 1;
				return { data: { agent: { id: "claude-code", label: "Claude Code", authStatus: probeStatus }, supported: true, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: calls.probe > 0 ? authorized : catalog } as never;
			if (path === "/api/v1/agents/refresh") return { data: catalog } as never;
			if (path === "/api/v1/agents/{agent}/auth") {
				calls.auth += 1;
				return { data: {
					agentId: "claude-code", action: "login", guidance: "",
					terminal: { handleId: "auth-terminal-1", title: "Claude Code login", workingDir: "/tmp", createdAt: "2026-09-15T00:00:00Z" },
				} } as never;
			}
			return { data: undefined } as never;
		});
		vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		return calls;
	}

	it.each(["configured", "conflict", "recovery"])("keeps the terminal result consistent with the fresh CLI row (%s)", async (outcome) => {
		accountMocks.enabled = true;
		const calls = mockClaudeLogin({ probeStatus: outcome === "configured" ? "configured" : "authorized" });
		const device = { provider: "claude", id: "device", default: true, device: true, loggedIn: false, signedIn: false };
		const get = vi.mocked(apiClient.GET).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.GET).mockImplementation(async (path, params) => {
			if (path !== "/api/v1/agents/accounts") return get(path, params);
			if (calls.probe && outcome === "recovery" && !device.loggedIn) throw new Error("Offline");
			return { data: { accounts: [{ ...device }] } } as never;
		});
		const post = vi.mocked(apiClient.POST).getMockImplementation()! as (path: string, options: unknown) => Promise<never>;
		vi.mocked(apiClient.POST).mockImplementation(async (path, params) => {
			if (path === "/api/v1/agents/readiness/ensure" && outcome === "recovery" && !device.loggedIn) return { data: catalog } as never;
			return post(path, params);
		});
		const { client } = renderSection("claude-code");
		await userEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
		await screen.findByTestId("inline-terminal-body");
		const signedIn = () => Object.assign(device, { loggedIn: true, signedIn: true });
		if (outcome === "configured") signedIn();
		vi.useFakeTimers();
		try {
			await act(async () => { terminalStateCallback.value?.("exited"); });
			await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		} finally {
			vi.useRealTimers();
		}
		if (outcome !== "configured") {
			expect(calls.probe).toBe(4);
			expect(screen.getByRole("button", { name: "Login" })).toBeVisible();
			expect(apiClient.DELETE).not.toHaveBeenCalled();
			if (outcome === "conflict") return;
			signedIn();
			act(() => cacheAgentReadiness(client, { agents: [agentReadiness("claude-code", "Claude Code")] }));
		}
		await waitFor(() => expect(client.getQueryData(agentAccountsQueryKey)).toEqual([device]));
		await waitFor(() => expect(apiClient.DELETE).toHaveBeenCalledTimes(1));
		expect(calls.auth).toBe(1);
	});

	it("does not start local login while Cloud is unavailable to a cloud shortcut", async () => {
		const calls = mockClaudeLogin();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider>
			<HarnessSettingsSection focusAgentId="claude-code" startLogin initialView="cloud" />
		</TooltipProvider></QueryClientProvider>);
		expect(await screen.findByRole("button", { name: "Login" })).toBeEnabled();
		expect(calls.auth).toBe(0);
	});

	it.each([true, false])("retries failed sign-in discovery in place (shortcut %s)", async (startLogin) => {
		const calls = mockClaudeLogin({ beforePlans: vi.fn().mockRejectedValueOnce(new Error("Offline")) });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider>
			<HarnessSettingsSection focusAgentId="claude-code" startLogin={startLogin} />
		</TooltipProvider></QueryClientProvider>);
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("Login status unavailable");
		await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
		if (startLogin) expect(await screen.findByTestId("inline-terminal-body")).toBeVisible();
		else expect(await screen.findByRole("button", { name: "Login" })).toBeEnabled();
		expect(calls.auth).toBe(startLogin ? 1 : 0);
	});

	it("drops a pending shortcut when discovery is retried from another harness", async () => {
		const calls = mockClaudeLogin({ beforePlans: vi.fn().mockRejectedValueOnce(new Error("Offline")) });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider>
			<HarnessSettingsSection focusAgentId="claude-code" startLogin />
		</TooltipProvider></QueryClientProvider>);
		await screen.findByRole("alert");
		await screen.findByRole("button", { name: "All harnesses" });
		await findAgentRow("codex");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
		expect(calls.auth).toBe(0);
	});

	it.each([
		{ initialView: "cloud", ready: false, starts: 0 },
		{ initialView: "local", ready: false, starts: 0 },
		{ initialView: "local", ready: true, starts: 1 },
	] as const)("consumes a $initialView login shortcut once in its original view (plans ready: $ready)", async ({ initialView, ready, starts }) => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.org = { id: "org-1" };
		const plans = Promise.withResolvers<void>();
		const calls = mockClaudeLogin({ beforePlans: () => plans.promise });
		if (ready) plans.resolve();
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider>
			<HarnessSettingsSection focusAgentId="claude-code" startLogin initialView={initialView} />
		</TooltipProvider></QueryClientProvider>);
		const switchTo = async (label: string) => {
			await user.click(await screen.findByRole("button", { name: "Runs on" }));
			await user.click(screen.getByRole("menuitem", { name: label }));
		};
		if (initialView === "local") {
			if (ready) {
				await screen.findByTestId("inline-terminal-body");
				expect(calls.auth).toBe(1);
				backToList();
			} else {
				await screen.findByText("Goose");
			}
			await switchTo("Cloud");
		}
		await screen.findByRole("button", { name: "All harnesses" });
		expect(screen.queryByTestId("inline-terminal-body")).toBeNull();
		backToList();
		await switchTo("This computer");
		if (!ready) {
			await screen.findByText("Goose");
			await act(async () => plans.resolve());
		}
		expect(await screen.findByRole("button", { name: "Login" })).toBeEnabled();
		expect(calls.auth).toBe(starts);
	});

	// A login fixed here must clear a stale model-discovery error in an open
	// task composer without the user pressing refresh.
	it("invalidates the harness's cached model catalogs after a login check", async () => {
		const calls = mockClaudeLogin();
		const user = userEvent.setup();
		const { client } = renderSection();
		const local = ["agent-models", "claude-code", ""] as const;
		const otherAgent = ["agent-models", "codex", ""] as const;
		client.setQueryData(local, { agentId: "claude-code", models: [], warning: "OAuth access token has expired." });
		client.setQueryData(otherAgent, { agentId: "codex", models: [] });
		const row = await findAgentRow("claude-code");
		await user.click(await within(row).findByRole("button", { name: "Login" }));
		await within(row).findByTestId("inline-terminal-body");
		expect(client.getQueryState(local)?.isInvalidated).toBe(false);

		act(() => terminalStateCallback.value?.("exited"));
		await waitFor(() => expect(calls.probe).toBeGreaterThan(0));
		await waitFor(() => expect(client.getQueryState(local)?.isInvalidated).toBe(true));
		expect(client.getQueryState(otherAgent)?.isInvalidated).toBe(false);
	});

	// The first check right after a login terminal exits can fail transiently;
	// the panel must not report a completed login as signed out.
	async function loginWithProbeResults(statuses: string[], readinessAfterProbes: number, terminalInput?: string) {
		const authorized = catalogWithInstalled("claude-code");
		authorized.agents[0].authentication.state = "authorized";
		let probeCalls = 0;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true },
			] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/probe") {
				const authStatus = statuses[Math.min(probeCalls, statuses.length - 1)];
				probeCalls += 1;
				return { data: { agent: { id: "claude-code", label: "Claude Code", authStatus }, supported: true, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: probeCalls >= readinessAfterProbes ? authorized : catalog } as never;
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "claude-code", action: "login", guidance: "Complete login in the terminal.", terminalInput,
				terminal: { handleId: "auth-terminal-1", title: "Claude Code login", workingDir: "/tmp", createdAt: "2026-09-15T00:00:00Z" },
			} } as never;
			return { data: undefined } as never;
		});
		const close = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("claude-code");
		await user.click(await within(row).findByRole("button", { name: "Login" }));
		await within(row).findByTestId("inline-terminal-body");
		return { row, close, probeCalls: () => probeCalls, exit: () => act(() => terminalStateCallback.value?.("exited")) };
	}

	it("shows login guidance only when it asks for an action outside the terminal", async () => {
		const { row, exit } = await loginWithProbeResults(["authorized"], Number.POSITIVE_INFINITY);
		expect(within(row).queryByText("Complete login in the terminal.")).toBeNull();
		exit();
		await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument());
		cleanup();

		const withAction = await loginWithProbeResults(["authorized"], Number.POSITIVE_INFINITY, "/login\r");
		expect(within(withAction.row).getByText("Complete login in the terminal.")).toBeInTheDocument();
	});

	// A chat turn refused for its login opened this page: the login that takes
	// sends the user back to that chat.
	it("returns to the chat turn waiting on this agent's login once it takes", async () => {
		act(() => useUiStore.setState({
			settingsModal: { scope: "global", section: "harness", focusAgentId: "claude-code", startLogin: true },
			loginReturn: { sessionId: "s1", agentId: "claude-code" },
		}));
		const { row, exit } = await loginWithProbeResults(["authorized"], Number.POSITIVE_INFINITY);
		expect(useUiStore.getState().loginReturn?.loggedInAt).toBeUndefined();
		exit();

		await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument());
		expect(useUiStore.getState().loginReturn?.loggedInAt).toBeDefined();
		expect(useUiStore.getState().settingsModal).toBeNull();
		act(() => useUiStore.setState({ loginReturn: null }));
	});

	it("re-checks a login whose first post-login check fails transiently", async () => {
		const { row, close, probeCalls, exit } = await loginWithProbeResults(["unauthorized", "authorized"], Number.POSITIVE_INFINITY);
		exit();

		await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument(), { timeout: 5_000 });
		expect(probeCalls()).toBe(2);
		expect(close).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", { params: { path: { handleId: "auth-terminal-1" } } });
	});

	it("closes a login panel it could not confirm once the harness reads as logged in", async () => {
		// Every post-login probe misses, but the daemon's readiness later reports
		// the harness logged in.
		const { row, probeCalls, exit } = await loginWithProbeResults(["unauthorized"], 4);
		exit();

		await waitFor(() => expect(probeCalls()).toBe(4), { timeout: 8_000 });
		await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument(), { timeout: 5_000 });
	}, 15_000);

	// `claude auth status` confirms the login, but AO's own provider check can be
	// inconclusive (offline, a proxy): nothing is left for the terminal to do.
	it("closes the Claude Code login terminal when the login reads as configured", async () => {
		const initial = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
		const configured = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "configured" })] };
		let probed = false;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "claude-code", action: "login", terminal: { handleId: "auth-claude", projectId: null, sessionId: null, workingDir: "/tmp", title: "Log in to Claude Code", createdAt: "2026-07-14T12:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				probed = true;
				return { data: { agent: { id: "claude-code", authStatus: "configured" }, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: probed ? configured : initial } as never;
			return { data: undefined } as never;
		});
		const close = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		renderSection();
		const row = await findAgentRow("claude-code");
		await userEvent.click(await within(row).findByRole("button", { name: "Login" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Complete login terminal" }));

		await waitFor(() => expect(close).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", {
			params: { path: { handleId: "auth-claude" } },
		}));
		await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument());
	});

	it.each([
		["mimo-code", "MiMo Code", "auth-mimo"],
		["freebuff", "Freebuff", "auth-freebuff"],
	])("completes %s login when credentials are configured locally", async (agentId, label, handleId) => {
		const initial = { agents: [agentReadiness(agentId, label, { authentication: "unauthorized" })] };
		const configured = { agents: [agentReadiness(agentId, label, { authentication: "configured" })] };
		let probed = false;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId, action: "login", launchMode: "terminal", available: true }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId, action: "login", terminal: { handleId, projectId: null, sessionId: null, workingDir: "/tmp", title: `${label} login`, createdAt: "2026-09-29T00:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				probed = true;
				return { data: { agent: { id: agentId, authStatus: "configured" }, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: probed ? configured : initial } as never;
			return { data: undefined } as never;
		});
		const close = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		renderSection();
		const row = await findAgentRow(agentId);
		await userEvent.click(await within(row).findByRole("button", { name: "Login" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Complete login terminal" }));

		await waitFor(() => expect(close).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", {
			params: { path: { handleId } },
		}));
		expect(await within(row).findByText("Installed")).toBeInTheDocument();
		expect(within(row).queryByText("Configured")).toBeNull();
		expect(within(row).queryByRole("button", { name: "Login" })).not.toBeInTheDocument();
		expect(within(row).getByRole("button", { name: "Log in again" })).toBeEnabled();
		await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument());
	});

	for (const tc of [
		{ name: "post-setup probe", probeStatus: "configured", readinessAfterProbes: 1 },
		{ name: "readiness recovery", probeStatus: "unauthorized", readinessAfterProbes: 4 },
	]) {
		it(`completes Gemini setup from ${tc.name} when credentials are configured`, async () => {
			const initial = { agents: [agentReadiness("gemini", "Gemini CLI", { authentication: "unknown" })] };
			const configured = { agents: [agentReadiness("gemini", "Gemini CLI", { authentication: "configured" })] };
			let probeCalls = 0;
			vi.mocked(apiClient.GET).mockImplementation(async (path) => {
				if (path === "/api/v1/agents/readiness") return { data: initial } as never;
				if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "gemini", action: "setup", launchMode: "terminal", available: true }] } } as never;
				if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
				if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
				return { data: undefined } as never;
			});
			vi.mocked(apiClient.POST).mockImplementation(async (path) => {
				if (path === "/api/v1/agents/{agent}/auth") return { data: {
					agentId: "gemini", action: "setup", terminal: { handleId: "auth-gemini", projectId: null, sessionId: null, workingDir: "/tmp", title: "Gemini setup", createdAt: "2026-10-11T00:00:00Z" },
				} } as never;
				if (path === "/api/v1/agents/{agent}/probe") {
					probeCalls += 1;
					return { data: { agent: { id: "gemini", authStatus: tc.probeStatus }, installed: true } } as never;
				}
				if (path === "/api/v1/agents/readiness/ensure") return { data: probeCalls >= tc.readinessAfterProbes ? configured : initial } as never;
				return { data: undefined } as never;
			});
			const close = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
			renderSection();
			const row = await findAgentRow("gemini");
			await userEvent.click(await within(row).findByRole("button", { name: "Set up" }));
			await userEvent.click(await within(row).findByRole("button", { name: "Complete login terminal" }));

			await waitFor(() => expect(close).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", {
				params: { path: { handleId: "auth-gemini" } },
			}), { timeout: 8_000 });
			if (tc.readinessAfterProbes > 1) expect(probeCalls).toBeGreaterThanOrEqual(4);
			expect(await within(row).findByText("Configured")).toBeInTheDocument();
			expect(within(row).queryByText("Connected")).not.toBeInTheDocument();
			expect(within(row).getByRole("button", { name: "Open setup" })).toBeEnabled();
			await waitFor(() => expect(within(row).queryByTestId("inline-terminal-body")).not.toBeInTheDocument());
		}, 15_000);
	}

	it("surfaces an active COMMAND_CODE_API_KEY override after terminal login and verifies once cleared", async () => {
		const initial = { agents: [agentReadiness("command-code", "Command Code", { authentication: "configured" })] };
		initial.agents[0].authentication.account = { sourceKind: "environment", source: "COMMAND_CODE_API_KEY", method: "api_key" };
		const authorized = { agents: [agentReadiness("command-code", "Command Code", { authentication: "authorized" })] };
		let keyCleared = false;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: keyCleared ? authorized : initial } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "command-code", action: "login", launchMode: "terminal", available: true, methods: [
					{ id: "env_COMMAND_CODE_API_KEY", label: "Command Code API key", secret: true },
					{ id: "native", label: "Native sign-in", secret: false },
				] },
			] } } as never;
			if (path === "/api/v1/agents/provider-keys") {
				return {
					data: {
						keys: [{
							name: "COMMAND_CODE_API_KEY",
							label: "Command Code API key",
							configured: !keyCleared,
							revision: keyCleared ? undefined : "rev-cc-1",
							device: false,
							deviceAvailable: true,
							checkable: false,
							agents: ["command-code"],
						}],
					},
				} as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "command-code", action: "login", terminal: { handleId: "auth-cc", projectId: null, sessionId: null, workingDir: "/tmp", title: "Command Code login", createdAt: "2026-10-11T00:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				return { data: { agent: { id: "command-code", authStatus: keyCleared ? "authorized" : "configured" }, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: keyCleared ? authorized : initial } as never;
			return { data: undefined } as never;
		});
		const del = vi.spyOn(apiClient, "DELETE").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/provider-keys/{name}") {
				keyCleared = true;
				return { data: {
					name: "COMMAND_CODE_API_KEY", label: "Command Code API key", configured: false,
					device: false, deviceAvailable: true, checkable: false, agents: ["command-code"],
				} } as never;
			}
			return { data: undefined } as never;
		});
		renderSection();
		const row = await findAgentRow("command-code");
		await userEvent.click(await within(row).findByRole("button", { name: "Log in again" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Open terminal login" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Complete login terminal" }));

		expect(await within(row).findByText("COMMAND_CODE_API_KEY is still set and overrides the stored login. Clear it to verify the account login.", {}, { timeout: 8_000 })).toBeInTheDocument();
		await userEvent.click(within(row).getByRole("button", { name: "Clear COMMAND_CODE_API_KEY and recheck" }));

		await waitFor(() => expect(del).toHaveBeenCalledWith("/api/v1/agents/provider-keys/{name}", {
			params: { path: { name: "COMMAND_CODE_API_KEY" }, query: { revision: "rev-cc-1" } },
		}));
		await waitFor(() => expect(del).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", {
			params: { path: { handleId: "auth-cc" } },
		}));
		await waitFor(() => expect(within(row).queryByTestId("harness-auth-terminal")).not.toBeInTheDocument());
	}, 15_000);

	const mockCommandCodeOverride = ({
		agents,
		withdrawFailed = false,
		readinessFailed = false,
		account = { sourceKind: "environment", source: "COMMAND_CODE_API_KEY", method: "api_key" },
	}: {
		agents: string[];
		withdrawFailed?: boolean;
		readinessFailed?: boolean;
		account?: AgentReadiness["agents"][number]["authentication"]["account"];
	}) => {
		const initial = { agents: [agentReadiness("command-code", "Command Code", { authentication: "configured" })] };
		initial.agents[0].authentication.account = account;
		const authorized = { agents: [agentReadiness("command-code", "Command Code", { authentication: "authorized" })] };
		let keyCleared = false;
		const key = () => ({
			name: "COMMAND_CODE_API_KEY", label: "Command Code API key", configured: !keyCleared,
			revision: keyCleared ? undefined : "rev-cc-1",
			device: !keyCleared, deviceAvailable: true, checkable: false, agents,
		});
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: keyCleared ? authorized : initial } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "command-code", action: "login", launchMode: "terminal", available: true, methods: [
					{ id: "env_COMMAND_CODE_API_KEY", label: "Command Code API key", secret: true },
					{ id: "native", label: "Native sign-in", secret: false },
				] },
			] } } as never;
			if (path === "/api/v1/agents/provider-keys") return { data: { keys: [key()] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "command-code", action: "login", terminal: { handleId: "auth-cc", projectId: null, sessionId: null, workingDir: "/tmp", title: "Command Code login", createdAt: "2026-10-11T00:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				return { data: { agent: { id: "command-code", authStatus: keyCleared ? "authorized" : "configured" }, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") {
				if (readinessFailed) throw new Error("Readiness unavailable");
				return { data: keyCleared ? authorized : initial } as never;
			}
			return { data: undefined } as never;
		});
		return vi.spyOn(apiClient, "DELETE").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/provider-keys/{name}") {
				keyCleared = true;
				return { data: { ...key(), withdrawFailed } } as never;
			}
			return { data: undefined } as never;
		});
	};

	const completeCommandCodeTerminalLogin = async () => {
		renderSection();
		const row = await findAgentRow("command-code");
		await userEvent.click(await within(row).findByRole("button", { name: "Log in again" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Open terminal login" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Complete login terminal" }));
		return row;
	};

	it("never offers to clear a provider key other harnesses share", async () => {
		const del = mockCommandCodeOverride({ agents: ["codex", "command-code"] });
		const row = await completeCommandCodeTerminalLogin();

		await waitFor(() => expect(within(within(row).getByTestId("harness-auth-terminal")).getByText("Login status unavailable")).toBeInTheDocument(), { timeout: 8_000 });
		expect(within(row).queryByRole("button", { name: "Clear COMMAND_CODE_API_KEY and recheck" })).not.toBeInTheDocument();
		expect(del).not.toHaveBeenCalledWith("/api/v1/agents/provider-keys/{name}", expect.anything());
	}, 15_000);

	it("does not offer to clear a cached override when terminal readiness fails", async () => {
		mockCommandCodeOverride({ agents: ["command-code"], readinessFailed: true });
		const row = await completeCommandCodeTerminalLogin();

		const terminal = within(row).getByTestId("harness-auth-terminal");
		expect(await within(terminal).findByText("Login status unavailable", {}, { timeout: 8_000 })).toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Clear COMMAND_CODE_API_KEY and recheck" })).not.toBeInTheDocument();
	}, 15_000);

	it("does not offer to clear an exclusive saved key when the probe lacks environment evidence", async () => {
		const initial = { agents: [agentReadiness("stakpak", "Stakpak", { authentication: "configured" })] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "stakpak", action: "login", launchMode: "terminal", available: true, methods: [
					{ id: "env_STAKPAK_API_KEY", label: "Stakpak API key", secret: true },
					{ id: "native", label: "Native sign-in", secret: false },
				] },
			] } } as never;
			if (path === "/api/v1/agents/provider-keys") {
				return { data: { keys: [{
					name: "STAKPAK_API_KEY", label: "Stakpak API key", configured: true, revision: "rev-sp-1",
					device: false, deviceAvailable: true, checkable: false, agents: ["stakpak"],
				}] } } as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "stakpak", action: "login", terminal: { handleId: "auth-sp", projectId: null, sessionId: null, workingDir: "/tmp", title: "Stakpak login", createdAt: "2026-10-11T00:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				return { data: { agent: { id: "stakpak", authStatus: "configured" }, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: initial } as never;
			return { data: undefined } as never;
		});
		const del = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);

		renderSection();
		const row = await findAgentRow("stakpak");
		await userEvent.click(await within(row).findByRole("button", { name: "Log in again" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Open terminal login" }));
		await userEvent.click(await within(row).findByRole("button", { name: "Complete login terminal" }));

		await waitFor(() => expect(within(within(row).getByTestId("harness-auth-terminal")).getByText("Login status unavailable")).toBeInTheDocument(), { timeout: 8_000 });
		expect(within(row).queryByRole("button", { name: "Clear STAKPAK_API_KEY and recheck" })).not.toBeInTheDocument();
		expect(del).not.toHaveBeenCalledWith("/api/v1/agents/provider-keys/{name}", expect.anything());
	}, 15_000);

	it("refreshes the override prompt when the saved key revision changes before clearing", async () => {
		const initial = { agents: [agentReadiness("command-code", "Command Code", { authentication: "configured" })] };
		initial.agents[0].authentication.account = { sourceKind: "environment", source: "COMMAND_CODE_API_KEY", method: "api_key" };
		const authorized = { agents: [agentReadiness("command-code", "Command Code", { authentication: "authorized" })] };
		let currentRevision: string | undefined = "rev-1";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: currentRevision ? initial : authorized } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "command-code", action: "login", launchMode: "terminal", available: true, methods: [
					{ id: "env_COMMAND_CODE_API_KEY", label: "Command Code API key", secret: true },
					{ id: "native", label: "Native sign-in", secret: false },
				] },
			] } } as never;
			if (path === "/api/v1/agents/provider-keys") {
				return { data: { keys: [{
					name: "COMMAND_CODE_API_KEY", label: "Command Code API key", configured: Boolean(currentRevision),
					revision: currentRevision, device: false, deviceAvailable: true, checkable: false, agents: ["command-code"],
				}] } } as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "command-code", action: "login", terminal: { handleId: "auth-cc", projectId: null, sessionId: null, workingDir: "/tmp", title: "Command Code login", createdAt: "2026-10-11T00:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				return { data: { agent: { id: "command-code", authStatus: currentRevision ? "configured" : "authorized" }, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: currentRevision ? initial : authorized } as never;
			return { data: undefined } as never;
		});
		const del = vi.spyOn(apiClient, "DELETE").mockImplementation(async (path, init) => {
			if (path === "/api/v1/agents/provider-keys/{name}") {
				const revision = (init as { params?: { query?: { revision?: string } } } | undefined)?.params?.query?.revision;
				if (revision !== currentRevision) {
					return { error: { code: "PROVIDER_KEY_CHANGED", message: "This provider key changed before it could be removed. Review the updated key and try again." } } as never;
				}
				currentRevision = undefined;
				return { data: {
					name: "COMMAND_CODE_API_KEY", label: "Command Code API key", configured: false,
					device: false, deviceAvailable: true, checkable: false, agents: ["command-code"],
				} } as never;
			}
			return { data: undefined } as never;
		});

		const row = await completeCommandCodeTerminalLogin();
		const clearButton = await within(row).findByRole("button", { name: "Clear COMMAND_CODE_API_KEY and recheck" }, { timeout: 8_000 });
		currentRevision = "rev-2";
		await userEvent.click(clearButton);

		expect(await within(row).findByText("This provider key changed before it could be removed. Review the updated key and try again.", {}, { timeout: 8_000 })).toBeInTheDocument();
		expect(del).toHaveBeenCalledWith("/api/v1/agents/provider-keys/{name}", {
			params: { path: { name: "COMMAND_CODE_API_KEY" }, query: { revision: "rev-1" } },
		});
		expect(within(row).getByTestId("harness-auth-terminal")).toBeInTheDocument();

		await userEvent.click(within(row).getByRole("button", { name: "Clear COMMAND_CODE_API_KEY and recheck" }));
		await waitFor(() => expect(del).toHaveBeenCalledWith("/api/v1/agents/provider-keys/{name}", {
			params: { path: { name: "COMMAND_CODE_API_KEY" }, query: { revision: "rev-2" } },
		}));
		await waitFor(() => expect(within(row).queryByTestId("harness-auth-terminal")).not.toBeInTheDocument());
	}, 15_000);

	it("keeps the withdraw warning after clearing an override key verifies the login", async () => {
		const del = mockCommandCodeOverride({ agents: ["command-code"], withdrawFailed: true });
		const row = await completeCommandCodeTerminalLogin();

		await userEvent.click(await within(row).findByRole("button", { name: "Clear COMMAND_CODE_API_KEY and recheck" }, { timeout: 8_000 }));
		await waitFor(() => expect(del).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", {
			params: { path: { handleId: "auth-cc" } },
		}));
		await waitFor(() => expect(within(row).queryByTestId("harness-auth-terminal")).not.toBeInTheDocument());
		expect(within(row).getByText("Removed, but apps outside AO can still see this key until you log out.")).toBeInTheDocument();
	}, 15_000);

	it("refreshes authentication when the user closes the login terminal", async () => {
		const authorized = catalogWithInstalled("claude-code");
		authorized.agents[0].authentication.state = "authorized";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true },
			] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/probe") {
				return { data: { agent: { id: "claude-code", label: "Claude Code", authStatus: "authorized" }, supported: true, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") return { data: authorized } as never;
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "claude-code",
				action: "login",
				guidance: "Complete login in the terminal.",
				terminal: {
					handleId: "auth-terminal-close",
					title: "Claude Code login",
					workingDir: "/tmp",
					createdAt: "2026-09-15T00:00:00Z",
				},
			} } as never;
			return { data: undefined } as never;
		});
		const closeTerminal = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		const user = userEvent.setup();

		renderSection();
		const row = await findAgentRow("claude-code");
		await user.click(await within(row).findByRole("button", { name: "Login" }));
		await user.click(await within(row).findByRole("button", { name: "Close settings" }));

		await waitFor(() => expect(closeTerminal).toHaveBeenCalledWith("/api/v1/shell-terminals/{handleId}", {
			params: { path: { handleId: "auth-terminal-close" } },
		}));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/probe", {
			params: { path: { agent: "claude-code" } },
		}));
		await within(row).findByText("Connected");
		expect(within(row).queryByRole("button", { name: "Authorized" })).toBeNull();
	});

	it.each(["configured", "authorized"])("offers Open setup for %s setup actions", async (authentication) => {
		const configured = catalogWithInstalled("codex");
		configured.agents[1].authentication.state = authentication;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: configured } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "codex", action: "setup", launchMode: "terminal", available: true },
			] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: configured } as never;
			if (path === "/api/v1/agents/{agent}/probe") return { data: { agent: { id: "codex", label: "Codex", authStatus: authentication }, supported: true, installed: true } } as never;
			return { data: undefined } as never;
		});

		renderSection();
		const row = await findAgentRow("codex");

		await within(row).findByText(authentication === "configured" ? "Configured" : "Connected");
		expect(within(row).queryByRole("button", { name: "Set up" })).not.toBeInTheDocument();
		expect(within(row).getByRole("button", { name: "Open setup" })).toBeInTheDocument();
	});

	it("does not expose manual readiness controls", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [
				{ agentId: "claude-code", action: "login", launchMode: "terminal", available: true },
			] } } as never;
			return { data: undefined } as never;
		});
		renderSection();
		const row = await findAgentRow("claude-code");
		expect(await within(row).findByRole("button", { name: "Login" })).toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Installed" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Refresh harness status" })).not.toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Check login" })).not.toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Check configuration" })).not.toBeInTheDocument();
	});

	it.each(["not_checked", "install_check_unsupported"])("shows a neutral unknown state without install controls for %s", async (reasonCode) => {
		const unknown = catalogWithInstalled();
		unknown.agents[1].installation.state = "unknown";
		unknown.agents[1].installation.reasonCode = reasonCode;
		unknown.agents[1].installation.reason = reasonCode === "not_checked"
			? "Installation has not been checked yet."
			: "Installation checks are not supported for this harness.";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: unknown } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [] } } as never;
			return { data: undefined } as never;
		});

		renderSection();
		const row = await findAgentRow("codex");
		expect(await within(row).findByText("Installation status unknown")).toBeInTheDocument();
		expect(within(row).queryByText("Installation checks are not supported for this harness.")).not.toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Install" })).not.toBeInTheDocument();
	});

	it("falls back to installer plans when readiness cannot be loaded", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { error: { message: "readiness unavailable" } } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [] } } as never;
			return { data: undefined } as never;
		});

		renderSection();
		const row = await findAgentRow("codex");
		// The readiness query retries once before surfacing its error.
		expect(await within(row).findByRole("button", { name: "Install" }, { timeout: 5_000 })).toBeInTheDocument();
		expect(within(row).queryByText("Installation status unknown")).not.toBeInTheDocument();
	});

	it("falls back to ensuring readiness when the page-open refresh fails", async () => {
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/refresh") return { error: { message: "refresh failed" } } as never;
			if (path === "/api/v1/agents/readiness/ensure") return { data: catalog } as never;
			return { data: undefined } as never;
		});

		renderSection();
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith(
			"/api/v1/agents/readiness/ensure",
			{ body: { agentIds: [], purpose: "display" } },
		));
	});

	it("re-fetches readiness when both the page-open refresh and ensure fail", async () => {
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/refresh") throw new Error("network down");
			if (path === "/api/v1/agents/readiness/ensure") throw new Error("network down");
			return { data: undefined } as never;
		});
		let readinessFetches = 0;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") {
				readinessFetches += 1;
				return { data: catalog } as never;
			}
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});

		renderSection();
		await screen.findByText("Codex");
		await waitFor(() => expect(readinessFetches).toBeGreaterThanOrEqual(2));
	});

	it("sorts harnesses by authentication state while preserving catalog order within each group", async () => {
		const readiness = catalogWithInstalled("claude-code", "codex", "cursor", "goose");
		readiness.agents[0].authentication.state = "unknown";
		readiness.agents[1].authentication.state = "authorized";
		readiness.agents[2].authentication.state = "unauthorized";
		readiness.agents[3].authentication.state = "not_applicable";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});

		renderSection();

		await waitFor(() => {
			const agentIds = Array.from(document.querySelectorAll<HTMLElement>("[data-agent]"))
				.map((row) => row.dataset.agent);
			expect(agentIds.slice(0, 4)).toEqual(["codex", "goose", "cursor", "claude-code"]);
		});
	});

	it("starts the fixed daemon install route and exposes retry after failure", async () => {
		const user = userEvent.setup();
		renderSection();
		const codexRow = await findAgentRow("codex");
		const install = await within(codexRow as HTMLElement).findByRole("button", { name: "Install" });
		// The first install is one click; a method picker appears only after a failure.
		expect(within(codexRow as HTMLElement).queryByRole("button", { name: "Installation method" })).toBeNull();
		await user.click(install);

		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "codex" } },
			body: { method: "homebrew", operation: "install" },
		}));
		await waitFor(() => expect(codexRow).toHaveTextContent("npm failed"));
		expect(codexRow).toHaveTextContent("Retry");
		await user.click(within(codexRow as HTMLElement).getByRole("button", { name: "Retry install" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenLastCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "codex" } },
			body: { method: "homebrew", operation: "install" },
		}));
	});

	it("lets a failed install retry through another available method", async () => {
		const user = userEvent.setup();
		renderSection();
		const codexRow = await findAgentRow("codex");
		await user.click(await within(codexRow).findByRole("button", { name: "Install" }));
		await waitFor(() => expect(codexRow).toHaveTextContent("npm failed"));
		await user.click(within(codexRow).getByRole("button", { name: "Installation method" }));
		await user.click(await screen.findByRole("menuitem", { name: "npm" }));
		await user.click(within(codexRow).getByRole("button", { name: "Retry install" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenLastCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "codex" } },
			body: { method: "npm", operation: "install" },
		}));
	});

	it("automatically uses the installer available on the user's machine", async () => {
		const npmOnlyPlans = {
			agents: plans.agents.map((plan) => plan.agentId === "codex" ? {
				...plan,
				method: "npm",
				methods: plan.methods.map((method) => ({
					...method,
					available: method.id === "npm",
					recommended: method.id === "npm",
				})),
			} : plan),
		};
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: npmOnlyPlans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("codex");

		await within(row).findByRole("button", { name: "Install" });
		expect(within(row).queryByRole("combobox", { name: "Installation method" })).not.toBeInTheDocument();
		await user.click(within(row).getByRole("button", { name: "Install" }));

		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "codex" } },
			body: { method: "npm", operation: "install" },
		}));
	});

	it("treats a separate OpenCode major as ordinarily not installed", async () => {
		const reason = 'OpenCode 2 requires OpenCode 2, but "/usr/local/bin/opencode" reports OpenCode 1 (1.18.33); select the matching harness or put OpenCode 2 on PATH';
		const mismatch = agentReadiness("opencode-v2", "OpenCode 2", {
			installation: "not_installed",
			authentication: "unknown",
		});
		mismatch.installation.reasonCode = "install_incompatible_version";
		mismatch.installation.reason = reason;
		const readiness = { agents: [mismatch] };
		const installerPlans = { agents: [{
			agentId: "opencode-v2",
			available: true,
			automatic: true,
			method: "npm",
			command: "npm install -g opencode-ai@latest",
			methods: [{ id: "npm", label: "npm", available: true, recommended: true, command: "npm install -g opencode-ai@latest", reinstallAvailable: true }],
		}] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: installerPlans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/install") {
				return { data: { target: "opencode-v2", status: "installing", method: "npm" } } as never;
			}
			return { data: readiness } as never;
		});

		renderSection();
		const row = await findAgentRow("opencode-v2");
		const install = await within(row).findByRole("button", { name: "Install" });
		expect(row).toHaveTextContent("Available via npm");
		expect(row).not.toHaveTextContent(reason);
		expect(row).not.toHaveTextContent("Installation status unknown");
		expect(install).toBeEnabled();

		await userEvent.click(install);
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "opencode-v2" } },
			body: { method: "npm", operation: "install" },
		}));
	});

	it("does not offer reinstall actions for installed harnesses", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalogWithInstalled("claude-code", "cursor") } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		renderSection();
		const claudeRow = await findAgentRow("claude-code");
		expect(claudeRow).toHaveTextContent("Installed");
		expect(within(claudeRow).queryByRole("button", { name: "Reinstall" })).not.toBeInTheDocument();
		const cursorRow = await findAgentRow("cursor");
		expect(within(cursorRow).queryByRole("button", { name: "Reinstall" })).not.toBeInTheDocument();
		expect(within(cursorRow).queryByRole("button", { name: "Instructions" })).not.toBeInTheDocument();
	});

	it("starts an official vendor installer with one click and no instructions dialog", async () => {
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/install") {
				return { data: { target: "cursor", status: "installing", method: "official-installer" } } as never;
			}
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("cursor");
		await within(row).findByRole("button", { name: "Install" });
		expect(within(row).queryByRole("button", { name: "Instructions" })).not.toBeInTheDocument();

		await user.click(within(row).getByRole("button", { name: "Install" }));

		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "cursor" } },
			body: { method: "official-installer", operation: "install" },
		}));
		expect(row).toHaveTextContent("Installing");
	});

	it("shows the official Goose installer", async () => {
		renderSection();
		const row = await findAgentRow("goose");
		await within(row).findByRole("button", { name: "Install" });
		expect(within(row).getByRole("button", { name: "Install" })).toBeInTheDocument();
	});

	it("does not treat a historical successful job as current installation inventory", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "codex", status: "succeeded", method: "npm", updatedAt: "2026-08-01T00:00:00Z" }] } } as never;
			return { data: undefined } as never;
		});
		renderSection();
		const row = await findAgentRow("codex");
		await within(row).findByRole("button", { name: "Install" });
		expect(within(row).getByRole("button", { name: "Install" })).toBeEnabled();
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/probe", expect.anything());
	});

	it("probes the installed harness after an observed install completes", async () => {
		let installed = false;
		let installerFetches = 0;
		let jobFetches = 0;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: installed ? catalogWithInstalled("claude-code", "codex") : catalog } as never;
			if (path === "/api/v1/agents/installers") {
				installerFetches += 1;
				return { data: plans } as never;
			}
			if (path === "/api/v1/agents/install-jobs") {
				jobFetches += 1;
				return { data: { jobs: [{
					target: "codex",
					status: jobFetches === 1 ? "installing" : "succeeded",
					method: "npm",
					updatedAt: "2026-08-31T00:00:00Z",
				}] } } as never;
			}
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/probe") {
				installed = true;
				return { data: { agent: { id: "codex", label: "Codex" }, supported: true, installed: true } } as never;
			}
			if (path === "/api/v1/agents/readiness/ensure") {
				return { data: installed ? catalogWithInstalled("claude-code", "codex") : catalog } as never;
			}
			return { data: undefined } as never;
		});
		renderSection();
		const row = await findAgentRow("codex");
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/probe", { params: { path: { agent: "codex" } } }), { timeout: 3_000 });
		await waitFor(() => expect(row).toHaveTextContent("Installed"));
		await waitFor(() => expect(installerFetches).toBe(2));
	});

	it.each(["authorized", "unauthorized"] as const)("updates a mounted readiness consumer after installation returns %s", async (authentication) => {
		const initial = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("codex", "Codex", { installation: "not_installed", authentication: "unknown" }),
		] };
		let probed = false;
		const updated = agentReadiness("codex", "Codex", { authentication });
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: probed ? { agents: [updated] } : initial } as never;
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "codex", status: "succeeded", method: "homebrew", updatedAt: "2026-09-19T00:00:00Z" } } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				probed = true;
				return { data: { agent: { id: "codex", authStatus: authentication }, installed: true } } as never;
			}
			return { data: undefined } as never;
		});
		const { client } = renderSection(undefined, "codex");
		const selector = screen.getByTestId("originating-selector");
		await waitFor(() => expect(selector).toHaveTextContent("not_ready"));
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Install" }));

		await waitFor(() => expect(row).toHaveTextContent(authentication === "authorized" ? "Connected" : "Installed"));
		await waitFor(() => expect(selector).toHaveTextContent(authentication === "authorized" ? /^ready$/ : /^not_ready$/));
		expect(client.getQueryData<AgentReadiness>(agentReadinessQueryKey)?.agents).toEqual([initial.agents[0], updated]);
		expect(screen.getByTestId("originating-selector")).toBe(selector);
	});

	it("keeps a succeeded install verifying until readiness confirms it, then shows Done", async () => {
		const initial = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("codex", "Codex", { installation: "not_installed", authentication: "unknown" }),
		] };
		const installed = { agents: [initial.agents[0], agentReadiness("codex", "Codex", { authentication: "unauthorized" })] };
		let probed = false;
		let releaseProbe = () => {};
		const probeHeld = new Promise<void>((resolve) => { releaseProbe = resolve; });
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: probed ? installed : initial } as never;
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "codex", status: "succeeded", method: "homebrew", startedAt: "2026-09-19T00:00:00Z", updatedAt: "2026-09-19T00:00:00Z" } } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				await probeHeld;
				probed = true;
				return { data: { agent: { id: "codex", authStatus: "unauthorized" }, installed: true } } as never;
			}
			return { data: undefined } as never;
		});
		renderSection(undefined, "codex");
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Install" }));

		// The job succeeded, but readiness has not answered yet: no Done beside Not installed.
		await waitFor(() => expect(within(row).getByRole("progressbar", { name: "Verifying…" })).toBeInTheDocument());
		expect(within(row).queryByText("Done")).not.toBeInTheDocument();
		expect(within(row).queryByRole("button", { name: "Install" })).not.toBeInTheDocument();

		act(() => releaseProbe());
		await waitFor(() => expect(within(row).getByRole("progressbar", { name: "Done" })).toBeInTheDocument());
		expect(within(row).queryByText("Not installed")).not.toBeInTheDocument();
	});

	it("says why a succeeded install still reads not installed and offers a retry", async () => {
		const notInstalled = agentReadiness("codex", "Codex", { installation: "not_installed", authentication: "unknown" });
		const initial = { agents: [agentReadiness("claude-code", "Claude Code"), notInstalled] };
		const timedOut = { agents: [{ ...notInstalled, installation: { ...notInstalled.installation, freshness: "stale" as const, reasonCode: "install_check_timeout", reason: "Installation check timed out." } }] };
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		let probed = false;
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: probed ? timedOut : initial } as never;
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "codex", status: "succeeded", method: "homebrew", startedAt: "2026-09-19T00:00:00Z" } } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				probed = true;
				return { data: { agent: { id: "codex", authStatus: "unknown" }, installed: false } } as never;
			}
			return { data: undefined } as never;
		});
		renderSection(undefined, "codex");
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Install" }));

		await waitFor(() => expect(within(row).getByRole("alert")).toHaveTextContent("Installation check timed out."));
		expect(within(row).getByRole("button", { name: "Retry install" })).toBeInTheDocument();
		expect(within(row).queryByRole("progressbar", { name: "Done" })).not.toBeInTheDocument();
	});

	it("updates a mounted readiness consumer when the Harness authentication terminal completes", async () => {
		const initial = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
		] };
		const authorized = agentReadiness("codex", "Codex");
		let probed = false;
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: initial } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "codex", action: "login", launchMode: "terminal", available: true, logoutCommand: "codex logout" }] } } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: probed ? { agents: [authorized] } : initial } as never;
			if (path === "/api/v1/agents/{agent}/auth") return { data: {
				agentId: "codex", action: "login", terminal: { handleId: "auth-codex", projectId: null, sessionId: null, workingDir: "/tmp", title: "Codex login", createdAt: "2026-09-19T00:00:00Z" },
			} } as never;
			if (path === "/api/v1/agents/{agent}/probe") {
				probed = true;
				return { data: { agent: { id: "codex", authStatus: "authorized" }, installed: true } } as never;
			}
			return { data: undefined } as never;
		});
		vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
		const { client } = renderSection(undefined, "codex");
		const selector = screen.getByTestId("originating-selector");
		await waitFor(() => expect(selector).toHaveTextContent("not_ready"));
		const row = await findAgentRow("codex");
		await userEvent.click(await within(row).findByRole("button", { name: "Login" }));
		await userEvent.click(await screen.findByRole("button", { name: "Complete login terminal" }));

		await waitFor(() => expect(selector).toHaveTextContent(/^ready$/));
		expect(client.getQueryData<AgentReadiness>(agentReadinessQueryKey)?.agents).toEqual([initial.agents[0], authorized]);
		expect(screen.getByTestId("originating-selector")).toBe(selector);
		await waitFor(() => expect(screen.queryByRole("button", { name: "Complete login terminal" })).not.toBeInTheDocument());
	});

	it("admits only one install request per harness while the first POST is pending", async () => {
		let resolveInstall!: (value: unknown) => void;
		let installCalls = 0;
		const pendingInstall = new Promise((resolve) => { resolveInstall = resolve; });
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/install") {
				installCalls += 1;
				return await pendingInstall as never;
			}
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("codex");
		const button = await within(row).findByRole("button", { name: "Install" });
		await user.dblClick(button);
		expect(installCalls).toBe(1);
		resolveInstall({ data: { target: "codex", status: "installing", method: "homebrew" } });
		await waitFor(() => expect(row).toHaveTextContent("Installing"));
	});

	it("keeps concurrent installs independent with only one spinner status per row", async () => {
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/install") {
				const agent = (options as { params: { path: { agent: string } } }).params.path.agent;
				return { data: { target: agent, status: "installing" } } as never;
			}
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const codexPage = await findAgentRow("codex");
		await waitFor(() => expect(within(codexPage).getByRole("button", { name: "Install" })).toBeEnabled());
		await user.click(within(codexPage).getByRole("button", { name: "Install" }));
		expect(await within(codexPage).findByRole("status")).toHaveTextContent(/^Installing$/);
		const aiderPage = await findAgentRow("aider");
		await user.click(within(aiderPage).getByRole("button", { name: "Install" }));
		expect(await within(aiderPage).findByRole("status")).toHaveTextContent(/^Installing$/);
		backToList();

		const codexRow = await findListRow("codex");
		const aiderRow = await findListRow("aider");
		const codexStatus = within(codexRow).getByRole("status");
		const aiderStatus = within(aiderRow).getByRole("status");
		expect(codexStatus.querySelector("svg.animate-spin")).not.toBeNull();
		expect(aiderStatus.querySelector("svg.animate-spin")).not.toBeNull();
		expect(within(codexRow).queryByRole("progressbar")).not.toBeInTheDocument();
		expect(within(aiderRow).queryByRole("progressbar")).not.toBeInTheDocument();
		expect(within(codexRow).getAllByText("Installing…")).toHaveLength(1);
		expect(within(aiderRow).getAllByText("Installing…")).toHaveLength(1);
	});

	it("shows the installer's percentage and latest line while an install runs", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") {
				return { data: { jobs: [{
					target: "codex", status: "installing", method: "npm", startedAt: new Date().toISOString(),
					progress: { phase: "downloading", percent: 45, detail: "Downloading codex (60.0MiB)" },
				}] } } as never;
			}
			return { data: undefined } as never;
		});
		renderSection();
		const page = await findAgentRow("codex");
		expect(await within(page).findByRole("status")).toHaveTextContent("Downloading 45%");
		expect(within(page).getByRole("progressbar", { name: "Downloading 45%" })).toHaveAttribute("aria-valuenow", "45");
		expect(within(page).getByText("Downloading codex (60.0MiB)")).toBeInTheDocument();
		backToList();
		const listStatus = within(await findListRow("codex")).getByRole("status");
		expect(listStatus).toHaveTextContent("Downloading 45%");
	});

	it("fills the bar from a percentage that names no phase and keeps the generic label", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") {
				return { data: { jobs: [{
					target: "codex", status: "installing", method: "official-installer", startedAt: new Date().toISOString(),
					progress: { percent: 45, detail: "############                45.0%" },
				}] } } as never;
			}
			return { data: undefined } as never;
		});
		renderSection();
		const page = await findAgentRow("codex");
		// No phase named, so the label stays the generic one for a job this page did not start.
		expect(await within(page).findByRole("status")).toHaveTextContent(/^Working$/);
		const bar = within(page).getByRole("progressbar", { name: "Working…" });
		expect(bar).toHaveAttribute("aria-valuenow", "45");
		expect(bar.firstElementChild).toHaveStyle({ width: "45%" });
	});

	it("hydrates interrupted jobs and offers verification", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "codex", status: "interrupted", method: "npm", error: "AO restarted", output: "partial output", expectedDestination: "/Users/test/.npm/bin/codex" }] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/verify") return { data: { target: "codex", status: "verifying" } } as never;
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "codex", status: "installing", method: "npm" } } as never;
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("codex");
		await waitFor(() => expect(row).toHaveTextContent("Interrupted"));
		await user.click(within(row).getByRole("button", { name: "Verify again" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/verify", { params: { path: { agent: "codex" } } });
		await waitFor(() => expect(row).toHaveTextContent("Verifying"));
	});

	it("does not show Done when readiness cannot be refreshed after a job succeeds", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: { agents: [agentReadiness("codex", "Codex", { authentication: "unauthorized" })] } } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "codex", status: "interrupted", method: "npm", error: "AO restarted", startedAt: "2026-09-19T00:00:00Z" }] } } as never;
			return { data: undefined } as never;
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/{agent}/verify") return { data: { target: "codex", status: "succeeded", method: "npm", startedAt: "2026-09-19T00:00:00Z" } } as never;
			if (path === "/api/v1/agents/{agent}/probe") return { error: { message: "probe failed" }, response: { status: 500 } } as never;
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("codex");
		await user.click(await within(row).findByRole("button", { name: "Verify again" }));

		// The earlier snapshot already reads installed; that is not a confirmation.
		await waitFor(() => expect(row).toHaveTextContent("Could not complete the check. Try again or copy diagnostics."));
		expect(within(row).queryByRole("progressbar", { name: "Done" })).not.toBeInTheDocument();
	});

	it("shows Autohand component repair after verified CLI success", async () => {
		const warning = "Computer control needs a separate repair: autohand computer install";
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: { agents: [agentReadiness("autohand", "Autohand")] } } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "autohand", status: "succeeded", method: "official-installer", output: `Installed to C:\\autohand\\autohand.exe\nAutohand CLI install will be verified. ${warning}\n0.9.8` }] } } as never;
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("autohand");
		expect(await within(row).findByRole("status")).toHaveTextContent(warning);
		expect(within(row).queryByRole("button", { name: "Verify again" })).not.toBeInTheDocument();
		await user.click(within(row).getByRole("button", { name: "Show diagnostics" }));
		expect(within(row).getByRole("button", { name: "Copy diagnostics" })).toBeInTheDocument();
		expect(row).toHaveTextContent("0.9.8");
	});

	it("shows and copies daemon diagnostics", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "codex", status: "failed", method: "npm", error: "exit status 1", output: "permission denied", expectedDestination: "/Users/test/.npm/bin/codex" }] } } as never;
			if (path === "/api/v1/usage/sessions/memory") {
				return { data: {
					sessions: [{ sessionId: "s1", rssBytes: 641_728_512, processCount: 3, cpuPercent: 0, sampledAt: "2026-09-22T00:00:00Z", processes: [] }],
					app: { rssBytes: 2 * 1024 ** 3, processCount: 20, cpuPercent: 12 },
					system: { totalBytes: 32 * 1024 ** 3, availableBytes: 4 * 1024 ** 3, swapTotalBytes: 0, swapUsedBytes: 0, swapBytesPerSec: 0, cpuCount: 8, load1: 1.25, cpuPercent: 30, pressureRaw: 5, pressureSource: "psi" },
				} } as never;
			}
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("codex");
		await user.click(await within(row).findByRole("button", { name: "Show diagnostics" }));
		expect(row).toHaveTextContent("permission denied");
		expect(row).toHaveTextContent("/Users/test/.npm/bin/codex");
		await user.click(within(row).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalled());
		const copied = vi.mocked(window.ao!.clipboard.writeText).mock.calls.at(-1)![0] as string;
		// The machine the install died on is part of the report.
		expect(copied).toContain("permission denied");
		expect(copied).toContain("Memory: Orchestrator 2.0 GB · available 4.0 GB of 32.0 GB");
		expect(copied).toContain("CPU: 30% of 8 cores · load 1.25");
		expect(copied).toContain("Live sessions: 1 · 612 MB");
		// The button confirms the copy, then goes back to its own label.
		expect(await within(row).findByRole("button", { name: "Copied" })).toBeInTheDocument();
		await waitFor(() => expect(within(row).getByRole("button", { name: "Copy diagnostics" })).toBeInTheDocument(), { timeout: 3_000 });
	});

	it("copies the remote host's machine numbers, not this computer's", async () => {
		hostMocks.connected = ["remote-1"];
		try {
			const memory = (availableGB: number, cores: number) => ({ data: {
				sessions: [],
				app: { rssBytes: 1024 ** 3, processCount: 4, cpuPercent: 2 },
				system: { totalBytes: 64 * 1024 ** 3, availableBytes: availableGB * 1024 ** 3, swapTotalBytes: 0, swapUsedBytes: 0, swapBytesPerSec: 0, cpuCount: cores, load1: 0.5, cpuPercent: 10, pressureRaw: 0, pressureSource: "psi" },
			} });
			hostMocks.remoteGET.mockImplementation(async (path: string) => {
				if (path === "/api/v1/agents/readiness") return { data: catalog };
				if (path === "/api/v1/agents/installers") return { data: plans };
				if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "codex", status: "failed", method: "npm", error: "exit status 1", output: "remote failure" }] } };
				if (path === "/api/v1/usage/sessions/memory") return memory(48, 32);
				return { data: undefined };
			});
			// Readiness refreshes and installs answer the same as this computer's.
			hostMocks.remotePOST.mockImplementation((path: never, init: never) => apiClient.POST(path, init));
			vi.mocked(apiClient.GET).mockImplementation(async (path) => {
				if (path === "/api/v1/usage/sessions/memory") return memory(3, 8) as never;
				return { data: undefined } as never;
			});
			const user = userEvent.setup();
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<HarnessSettingsSection hostId="remote-1" />
					</TooltipProvider>
				</QueryClientProvider>,
			);
			const row = await findAgentRow("codex");
			await user.click(await within(row).findByRole("button", { name: "Show diagnostics" }));
			await user.click(within(row).getByRole("button", { name: "Copy diagnostics" }));
			await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalled());
			const copied = vi.mocked(window.ao!.clipboard.writeText).mock.calls.at(-1)![0] as string;
			expect(copied).toContain("remote failure");
			expect(copied).toContain("available 48.0 GB of 64.0 GB");
			expect(copied).toContain("of 32 cores");
			expect(apiClient.GET).not.toHaveBeenCalledWith("/api/v1/usage/sessions/memory", expect.anything());
		} finally {
			hostMocks.connected = [];
			hostMocks.remoteGET.mockReset();
			hostMocks.remotePOST.mockReset();
		}
	});

	it("leaves load out of copied diagnostics on a platform with no load average", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "codex", status: "failed", method: "npm", error: "exit status 1", output: "permission denied", expectedDestination: "/Users/test/.npm/bin/codex" }] } } as never;
			if (path === "/api/v1/usage/sessions/memory") {
				return { data: {
					sessions: [],
					app: { rssBytes: 2 * 1024 ** 3, processCount: 20, cpuPercent: 12 },
					// Windows reports load1 = -1 to mean "no such concept here", not 0.
					system: { totalBytes: 32 * 1024 ** 3, availableBytes: 4 * 1024 ** 3, swapTotalBytes: 0, swapUsedBytes: 0, swapBytesPerSec: 0, cpuCount: 8, load1: -1, cpuPercent: 30, pressureRaw: 5, pressureSource: "available_pct" },
				} } as never;
			}
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("codex");
		await user.click(await within(row).findByRole("button", { name: "Show diagnostics" }));
		await user.click(within(row).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalled());
		const copied = vi.mocked(window.ao!.clipboard.writeText).mock.calls.at(-1)![0] as string;
		expect(copied).toContain("CPU: 30% of 8 cores");
		expect(copied).not.toContain("load");
	});

	it("still copies diagnostics when the host cannot be measured", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [{ target: "codex", status: "failed", method: "npm", error: "exit status 1", output: "permission denied" }] } } as never;
			if (path === "/api/v1/usage/sessions/memory") return { error: { code: "MEMORY_UNSUPPORTED" } } as never;
			return { data: undefined } as never;
		});
		const user = userEvent.setup();
		renderSection();
		const row = await findAgentRow("codex");
		await user.click(await within(row).findByRole("button", { name: "Show diagnostics" }));
		await user.click(within(row).getByRole("button", { name: "Copy diagnostics" }));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalled());
		const copied = vi.mocked(window.ao!.clipboard.writeText).mock.calls.at(-1)![0] as string;
		expect(copied).toContain("permission denied");
		expect(copied).not.toContain("Machine");
	});

	it("surfaces install job polling failures", async () => {
		vi.mocked(apiClient.GET).mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: catalog } as never;
			if (path === "/api/v1/agents/installers") return { data: plans } as never;
			if (path === "/api/v1/agents/install-jobs") return { error: { error: { message: "Could not poll installation status." } } } as never;
			return { data: undefined } as never;
		});
		renderSection();
		expect(await screen.findByText("Could not poll installation status.")).toBeInTheDocument();
	});
});
