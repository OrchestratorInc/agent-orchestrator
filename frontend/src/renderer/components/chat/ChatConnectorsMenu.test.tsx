import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../../lib/api-client";
import * as hostClients from "../../lib/host-clients";
import { aoBridge } from "../../lib/bridge";
import { useUiStore } from "../../stores/ui-store";
import { ChatConnectorsMenu, connectorRowState } from "./ChatConnectorsMenu";
import type { McpServer } from "../../types/conversation";

function renderMenu(servers: Parameters<typeof ChatConnectorsMenu>[0]["servers"] = []) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<ChatConnectorsMenu sessionId="mer-1" agentName="Claude Code" servers={servers} />
		</QueryClientProvider>,
	);
}

const three = {
	data: {
		connectors: [
			{ key: "linear", name: "Linear", transport: "http", status: "connected", enabled: true, calls: 4, lastTool: "create_issue" },
			{ key: "sentry", name: "Sentry", transport: "http", auth: "header", status: "needs_signin", enabled: true, calls: 0 },
			{ key: "files", name: "files", transport: "stdio", status: "connected", enabled: true, calls: 0 },
		],
	},
};

it("does not offer this computer's connector settings in a chat on another machine", async () => {
	const remote = { GET: vi.fn(async () => ({ data: { connectors: [{ key: "linear", name: "Linear", transport: "http", status: "needs_signin", enabled: true, calls: 0 }] } })) };
	vi.spyOn(hostClients, "clientForSessionHost").mockReturnValue(remote as never);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<ChatConnectorsMenu sessionId="mer-1" hostId="air" agentName="Claude Code" servers={[]} />
		</QueryClientProvider>,
	);
	await userEvent.setup().click(await screen.findByRole("button"));
	expect(await screen.findByText("Linear")).toBeInTheDocument();
	expect(screen.queryByRole("button", { name: "Manage connectors" })).not.toBeInTheDocument();
	vi.restoreAllMocks();
});

describe("ChatConnectorsMenu", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		useUiStore.setState({ settingsModal: null });
	});

	it("shows nothing for a chat without connectors", async () => {
		const get = vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		const { container } = renderMenu();
		await vi.waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/connectors", { params: { path: { sessionId: "mer-1" } } }));
		expect(container).toBeEmptyDOMElement();
	});

	it("shows nothing before it knows which servers are Orchestrator's connectors", async () => {
		let answer: (value: unknown) => void = () => undefined;
		vi.spyOn(apiClient, "GET").mockReturnValue(new Promise((resolve) => { answer = resolve; }) as never);
		const { container } = renderMenu([{ name: "sentry", status: "needs-auth" }, { name: "github", status: "ready" }]);
		expect(container).toBeEmptyDOMElement();
		answer({ data: { connectors: [three.data.connectors[1]] } });
		const chip = await screen.findByRole("button", { name: "2 connectors in this chat" });
		await userEvent.setup().click(chip);
		expect(within(screen.getByRole("list", { name: "From Orchestrator" })).getByRole("listitem")).toHaveTextContent("Sentry");
		expect(within(screen.getByRole("list", { name: "Claude Code · Your servers" })).getByRole("listitem")).toHaveTextContent("GitHubConnected");
	});

	it("tells apart same-named servers and lets one that is still starting be turned off", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" agentName="Claude Code" ownToggle servers={[{ name: "plugin:foo:docs", status: "ready" }, { name: "plugin:bar:docs", status: "starting" }]} />
			</QueryClientProvider>,
		);
		await user.click(await screen.findByRole("button", { name: "2 connectors in this chat" }));
		expect(screen.getByRole("switch", { name: "Use Docs (foo) in this project" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Use Docs (bar) in this project" })).toBeChecked();
	});

	it("releases the Quick Details slot for a chat without connectors", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const slot = document.body.appendChild(document.createElement("div"));
		const view = render(
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu quickDetailsContainer={slot} sessionId="mer-1" agentName="Claude Code" servers={[]} />
			</QueryClientProvider>,
		);
		await vi.waitFor(() => expect(slot).not.toBeEmptyDOMElement());
		view.unmount();
		slot.remove();
	});

	it("counts connections in Quick Details only once the agent reports them", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue(three as never);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const sidebar = document.body.appendChild(document.createElement("div"));
		const menu = (servers: McpServer[]) => (
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu quickDetailsContainer={sidebar} sessionId="mer-1" agentName="Claude Code" servers={servers} />
			</QueryClientProvider>
		);
		const view = render(menu([]));
		expect(await within(sidebar).findByRole("button")).toHaveTextContent("3 connectors in this chat");
		view.rerender(menu([{ name: "linear", status: "ready" }]));
		expect(within(sidebar).getByRole("button")).toHaveTextContent("1 connected");
		view.unmount();
		sidebar.remove();
	});

	it("lists each connector with its calls and its state, and opens Settings", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue(three as never);
		const user = userEvent.setup();
		renderMenu([{ name: "linear", status: "ready" }, { name: "files", status: "failed", error: "spawn npx ENOENT" }, { name: "ao", status: "ready" }]);
		const chip = await screen.findByRole("button", { name: "3 connectors in this chat" });
		expect(chip).toHaveTextContent("3");
		chip.focus();
		await user.keyboard("{Enter}");
		const rows = screen.getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		expect(rows[0]).toHaveTextContent("Linear4 calls · create_issueLoaded");
		expect(rows[1]).toHaveTextContent("SentryNo calls yetNeeds sign-in");
		expect(rows[2]).toHaveTextContent("filesLocal commandCommand not found");
		expect(screen.getByRole("button", { name: "Command not found" })).toHaveAttribute("title", "spawn npx ENOENT");
		await user.tab();
		expect(screen.getByRole("button", { name: "Manage connectors" })).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "connectors" });
	});

	it("groups the agent's own servers by source the way Settings does", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: three.data.connectors.slice(0, 2) } } as never);
		const user = userEvent.setup();
		renderMenu([
			{ name: "ao", status: "ready" },
			{ name: "linear", status: "ready" },
			{ name: "github", status: "ready" },
			{ name: "claude.ai Notion", status: "needs-auth" },
			{ name: "plugin:docs:docs", status: "failed", error: "spawn docs ENOENT" },
			{ name: "paused", status: "disabled" },
		]);
		const chip = await screen.findByRole("button", { name: "5 connectors in this chat" });
		expect(chip).toHaveTextContent("5");
		await user.click(chip);
		const ours = within(screen.getByRole("list", { name: "From Orchestrator" })).getAllByRole("listitem");
		expect(ours.map((row) => row.textContent)).toEqual(["Linear4 calls · create_issueLoaded", "SentryNo calls yetNeeds sign-in"]);
		const own = (group: string) => within(screen.getByRole("list", { name: `Claude Code · ${group}` })).getByRole("listitem");
		expect(own("Your servers")).toHaveTextContent("GitHubConnected");
		expect(own("From plugins")).toHaveTextContent("DocsCommand not found");
		expect(own("From claude.ai")).toHaveTextContent("NotionNeeds sign-in");
		expect(screen.getByRole("button", { name: "Command not found" })).toHaveAttribute("title", "spawn docs ENOENT");
		expect(screen.getByText("Orchestrator").parentElement).toHaveTextContent("Orchestrator2");
		expect(screen.getByText("Claude Code · From plugins").parentElement).toHaveTextContent("Claude Code · From plugins1");
	});

	it("shows the agent's own servers in a chat with no connector from Orchestrator", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		const user = userEvent.setup();
		renderMenu([{ name: "ao", status: "ready" }, { name: "github", status: "starting" }]);
		await user.click(await screen.findByRole("button", { name: "1 connector in this chat" }));
		expect(screen.queryByText("Orchestrator")).not.toBeInTheDocument();
		expect(screen.queryByText("Claude Code · Your servers")).not.toBeInTheDocument();
		expect(within(screen.getByRole("list", { name: "Claude Code · Your servers" })).getByRole("listitem")).toHaveTextContent("GitHubStarting");
	});

	it("signs in to a connector from the chat, on the machine that runs the chat", async () => {
		const local = vi.spyOn(apiClient, "POST");
		const remote = {
			GET: vi.fn(async () => ({ data: { connectors: [{ key: "sentry", name: "Sentry", transport: "http", auth: "oauth", status: "needs_signin", enabled: true, calls: 0 }] } })),
			POST: vi.fn(async () => ({ data: { authorizationUrl: "https://sentry.example/authorize", callbackUrl: "http://127.0.0.1:3011/oauth/mcp/callback", connector: {} } })),
		};
		vi.spyOn(hostClients, "clientForSessionHost").mockReturnValue(remote as never);
		vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const signedIn = vi.fn();
		render(
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" hostId="air" agentName="Codex" servers={[{ name: "sentry", status: "failed" }]} onSignedIn={signedIn} />
			</QueryClientProvider>,
		);
		await user.click(await screen.findByRole("button", { name: "1 connector in this chat" }));
		await user.click(screen.getByRole("button", { name: "Sign in to Sentry" }));
		expect(await screen.findByRole("heading", { name: "Sign in to Sentry" })).toBeInTheDocument();
		await vi.waitFor(() => expect(remote.POST).toHaveBeenCalledWith("/api/v1/connectors/{connectorId}/connect", { params: { path: { connectorId: "sentry" } } }));
		await user.type(await screen.findByLabelText("Page did not load after you approved? Paste its address."), "http://127.0.0.1:3011/oauth/mcp/callback?code=1");
		await user.click(screen.getByRole("button", { name: "Finish" }));
		expect(signedIn).not.toHaveBeenCalled();
		expect(await screen.findByText("Signed in.")).toBeInTheDocument();
		await user.click(await screen.findByRole("button", { name: "Done" }));
		expect(signedIn).toHaveBeenCalledWith({ key: "sentry", name: "Sentry" });
		expect(local).not.toHaveBeenCalled();
	});

	it("signs in to one of Codex's own servers through the agent, and reads the result from what the agent reports", async () => {
		const post = vi.fn(async (path: string) => (path.endsWith("/finish")
			? { data: undefined }
			: { data: { authorizationUrl: "https://tracker.example/authorize", callbackUrl: "http://127.0.0.1:52136/callback" } }));
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		vi.spyOn(apiClient, "POST").mockImplementation(post as never);
		const open = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const signedIn = vi.fn();
		const menu = (status: string, ownSignIn: boolean) => (
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" agentName="Codex" servers={[{ name: "tracker", status }, { name: "notes", status: "failed" }]} ownSignIn={ownSignIn} onSignedIn={signedIn} />
			</QueryClientProvider>
		);
		const view = render(menu("needs-auth", false));
		await user.click(await screen.findByRole("button", { name: "2 connectors in this chat" }));
		expect(screen.queryByRole("button", { name: "Sign in to Tracker" })).not.toBeInTheDocument();
		const rows = within(screen.getByRole("list", { name: "Codex · Your servers" })).getAllByRole("listitem");
		expect(rows[0]).toHaveTextContent("TrackerNeeds sign-in");
		expect(rows[1]).toHaveTextContent("NotesNot connected");
		await user.keyboard("{Escape}");
		expect(screen.getByRole("button", { name: "2 connectors in this chat" }).querySelector("svg")).not.toHaveClass("text-warning");
		view.rerender(menu("needs-auth", true));
		expect(screen.getByRole("button", { name: "2 connectors in this chat" }).querySelector("svg")).toHaveClass("text-warning");
		await user.click(screen.getByRole("button", { name: "2 connectors in this chat" }));
		expect(screen.queryByRole("button", { name: "Sign in to Notes" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Sign in to Tracker" }));
		expect(await screen.findByRole("heading", { name: "Sign in to Tracker" })).toBeInTheDocument();
		await vi.waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation/mcp/sign-in", { params: { path: { sessionId: "mer-1" } }, body: { server: "tracker" } }));
		await vi.waitFor(() => expect(open).toHaveBeenCalledWith("https://tracker.example/authorize"));
		const address = await screen.findByLabelText("Page did not load after you approved? Paste its address.");
		expect(address).toHaveAttribute("placeholder", "http://127.0.0.1:52136/callback");
		expect(screen.queryByText("Signed in.")).not.toBeInTheDocument();
		view.rerender(
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" agentName="Codex" servers={[{ name: "tracker", status: "needs-auth", error: "timed out waiting for OAuth callback", failureReason: "signInFailed" }]} ownSignIn />
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("alert")).toHaveTextContent("timed out waiting for OAuth callback");
		await user.click(screen.getByRole("button", { name: "Start again" }));
		await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
		view.rerender(menu("needs-auth", true));
		expect(await screen.findByLabelText("Page did not load after you approved? Paste its address.")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		view.rerender(menu("ready", true));
		expect(await screen.findByText("Signed in.")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(signedIn).not.toHaveBeenCalled();
	});

	it("shows a failed own server as a refused sign-in", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		vi.spyOn(apiClient, "POST").mockResolvedValue({ data: { authorizationUrl: "https://tracker.example/authorize", callbackUrl: "http://localhost:57592/callback" } } as never);
		vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const menu = (server: McpServer) => (
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" agentName="Claude Code" servers={[server]} ownSignIn />
			</QueryClientProvider>
		);
		const view = render(menu({ name: "tracker", status: "needs-auth" }));
		await user.click(await screen.findByRole("button", { name: "1 connector in this chat" }));
		await user.click(screen.getByRole("button", { name: "Sign in to Tracker" }));
		expect(await screen.findByLabelText("Page did not load after you approved? Paste its address.")).toBeInTheDocument();
		view.rerender(menu({ name: "tracker", status: "failed", error: "token exchange failed" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("token exchange failed");
		await user.click(screen.getByRole("button", { name: "Start again" }));
		expect(await screen.findByLabelText("Page did not load after you approved? Paste its address.")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		view.rerender(menu({ name: "tracker", status: "failed", error: "invalid_grant" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("invalid_grant");
		await user.click(screen.getByRole("button", { name: "Start again" }));
		view.rerender(menu({ name: "tracker", status: "starting" }));
		expect(await screen.findByLabelText("Page did not load after you approved? Paste its address.")).toBeInTheDocument();
		view.rerender(menu({ name: "tracker", status: "failed", error: "invalid_grant" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("invalid_grant");
	});

	it("groups Codex's servers by what its inventory on the chat's machine says", async () => {
		let answer: (value: unknown) => void = () => undefined;
		const get = vi.fn((path: string) => (path.endsWith("/mcp-servers")
			? new Promise((resolve) => { answer = resolve; })
			: Promise.resolve({ data: { connectors: [] } })));
		const forHost = vi.spyOn(hostClients, "clientForSessionHost").mockReturnValue({ GET: get } as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const menu = (agentId: string, agentName: string) => (
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" hostId="air" agentId={agentId} agentName={agentName} servers={[{ name: "repl", status: "failed" }, { name: "tracker", status: "ready" }]} />
			</QueryClientProvider>
		);
		const view = render(menu("codex", "Codex"));
		const chip = await screen.findByRole("button", { name: "2 connectors in this chat" });
		expect(chip).toBeDisabled();
		view.rerender(menu("claude-code", "Claude Code"));
		expect(chip).toBeEnabled();
		view.rerender(menu("codex", "Codex"));
		expect(chip).toBeDisabled();
		await user.click(chip);
		answer({ data: { servers: [{ name: "repl", source: "plugin", status: "on" }, { name: "tracker", source: "user", status: "on" }] } });
		await vi.waitFor(() => expect(chip).toBeEnabled());
		expect(screen.queryByRole("list")).not.toBeInTheDocument();
		await user.click(chip);
		expect(within(screen.getByRole("list", { name: "Codex · From plugins" })).getByRole("listitem")).toHaveTextContent("ReplNot connected");
		expect(within(screen.getByRole("list", { name: "Codex · Your servers" })).getByRole("listitem")).toHaveTextContent("TrackerConnected");
		expect(get).toHaveBeenCalledWith("/api/v1/agents/{agent}/mcp-servers", { params: { path: { agent: "codex" } } });
		expect(forHost).toHaveBeenLastCalledWith("air");
	});

	it("still opens when Codex's inventory cannot be read", async () => {
		vi.spyOn(hostClients, "clientForSessionHost").mockReturnValue({
			GET: vi.fn(async (path: string) => (path.endsWith("/mcp-servers") ? { error: { message: "codex did not start" } } : { data: { connectors: [] } })),
		} as never);
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatConnectorsMenu sessionId="mer-1" hostId="air" agentId="codex" agentName="Codex" servers={[{ name: "repl", status: "ready" }]} />
			</QueryClientProvider>,
		);
		const chip = await screen.findByRole("button", { name: "1 connector in this chat" });
		await vi.waitFor(() => expect(chip).toBeEnabled());
		await user.click(chip);
		expect(within(screen.getByRole("list", { name: "Codex · Your servers" })).getByRole("listitem")).toHaveTextContent("ReplConnected");
	});

	it("turns one of Claude's own servers off and back on for this project", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		const post = vi.spyOn(apiClient, "POST").mockResolvedValue({ data: undefined } as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" agentName="Claude Code" servers={[{ name: "tracker", status: "ready" }, { name: "notes", status: "disabled" }]} ownSignIn ownToggle />
			</QueryClientProvider>,
		);
		await user.click(await screen.findByRole("button", { name: "2 connectors in this chat" }));
		expect(screen.getByRole("switch", { name: "Use Notes in this project" })).not.toBeChecked();
		expect(screen.getByText("Off")).toBeInTheDocument();
		await user.click(screen.getByRole("switch", { name: "Use Tracker in this project" }));
		expect(post).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation/mcp/enabled", { params: { path: { sessionId: "mer-1" } }, body: { server: "tracker", enabled: false } });
	});

	it("directs Claude-managed sign-in to Claude instead of the local dialog", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [] } } as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" agentName="Claude Code" servers={[{ name: "claude.ai Slack", status: "needs-auth", failureReason: "signInElsewhere" }]} ownSignIn />
			</QueryClientProvider>,
		);
		const trigger = await screen.findByRole("button", { name: "1 connector in this chat" });
		expect(trigger.querySelector("svg")).not.toHaveClass("text-warning");
		await user.click(trigger);
		expect(screen.getByRole("button", { name: "Connect on claude.ai" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Sign in to Slack" })).not.toBeInTheDocument();
	});

	it("finishes a sign-in to one of Codex's own servers from a pasted address", async () => {
		const post = vi.fn(async (path: string) => (path.endsWith("/finish") ? { data: undefined } : { data: { authorizationUrl: "https://tracker.example/authorize" } }));
		const remote = { GET: vi.fn(async () => ({ data: { connectors: [] } })), POST: post };
		vi.spyOn(hostClients, "clientForSessionHost").mockReturnValue(remote as never);
		vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ChatConnectorsMenu sessionId="mer-1" hostId="air" agentName="Codex" servers={[{ name: "tracker", status: "needs-auth" }]} ownSignIn />
			</QueryClientProvider>,
		);
		await user.click(await screen.findByRole("button", { name: "1 connector in this chat" }));
		await user.click(screen.getByRole("button", { name: "Sign in to Tracker" }));
		await user.type(await screen.findByLabelText("Page did not load after you approved? Paste its address."), "http://127.0.0.1:52136/callback?code=c1");
		await user.click(screen.getByRole("button", { name: "Finish" }));
		await vi.waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation/mcp/sign-in/finish", {
			params: { path: { sessionId: "mer-1" } },
			body: { server: "tracker", callbackUrl: "http://127.0.0.1:52136/callback?code=c1" },
		}));
		expect(await screen.findByText("Signed in.")).toBeInTheDocument();
	});

	it("says Signed in, not that no sign-in is needed, when the stored sign-in still works", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { connectors: [{ key: "sentry", name: "Sentry", transport: "http", auth: "oauth", status: "needs_signin", enabled: true, calls: 0 }] } } as never);
		vi.spyOn(apiClient, "POST").mockResolvedValue({ data: { connector: { signedIn: true } } } as never);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "1 connector in this chat" }));
		await user.click(screen.getByRole("button", { name: "Sign in to Sentry" }));
		expect(await screen.findByText("Signed in.")).toBeInTheDocument();
		expect(screen.queryByText("This server needs no sign-in.")).not.toBeInTheDocument();
	});

	it("does not claim an agent loaded a server it has not reported", () => {
		const on = { enabled: true, status: "connected" as const };
		expect(connectorRowState(on)).toBe("added");
		expect(connectorRowState(on, { status: "ready" })).toBe("loaded");
		expect(connectorRowState(on, { status: "starting" })).toBe("starting");
		expect(connectorRowState(on, { status: "cancelled" })).toBe("failed");
		expect(connectorRowState({ enabled: true, status: "needs_signin" }, { status: "ready" })).toBe("needsSignIn");
		expect(connectorRowState({ enabled: false, status: "connected" }, { status: "ready" })).toBe("off");
	});
});
