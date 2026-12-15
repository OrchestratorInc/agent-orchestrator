import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { aoBridge } from "../../../lib/bridge";
import * as hostClients from "../../../lib/host-clients";
import type { AgentMcpServer } from "../../../hooks/useAgentMcpServers";
import { HarnessConnectorsPanel } from "./HarnessConnectorsPanel";

const server = (over: Partial<AgentMcpServer>): AgentMcpServer => ({
	name: "", source: "user", transport: "http", target: "", status: "connected",
	canSignIn: false, canSignOut: false, canRemove: false, canToggle: false, ...over,
});

function mount(agentId: "claude-code" | "codex", servers: AgentMcpServer[], hostId?: string) {
	const post = vi.fn(async () => ({ data: undefined }));
	const client = { GET: vi.fn(async () => ({ data: { servers } })), POST: post, DELETE: vi.fn() };
	const forHost = vi.spyOn(hostClients, "clientForSessionHost").mockReturnValue(client as never);
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<HarnessConnectorsPanel agentId={agentId} hostId={hostId} />
		</QueryClientProvider>,
	);
	return { post, client, forHost };
}

afterEach(() => vi.restoreAllMocks());

it("groups Claude Code's servers by where they come from and offers what each allows", async () => {
	const { post, client, forHost } = mount("claude-code", [
		server({ name: "linear", target: "https://mcp.linear.app/mcp", canSignOut: true, canRemove: true }),
		server({ name: "plugin:context7:context7", source: "plugin", plugin: "context7", status: "needs-auth", canSignIn: true }),
		server({ name: "claude.ai Slack", source: "claude.ai", status: "needs-auth" }),
	], "air");
	const user = userEvent.setup();
	await screen.findByText("linear");
	const yours = screen.getByRole("heading", { name: "Your servers" }).closest("section")!;
	expect(within(yours).getByText("linear")).toBeInTheDocument();
	expect(within(yours).getByText("Connected")).toBeInTheDocument();
	const plugins = screen.getByRole("heading", { name: "From plugins" }).closest("section")!;
	expect(within(plugins).getByText("context7")).toBeInTheDocument();
	expect(within(plugins).getByRole("button", { name: "Sign in" })).toBeInTheDocument();
	const claudeAi = screen.getByRole("heading", { name: "From claude.ai" }).closest("section")!;
	expect(within(claudeAi).getByText("Slack")).toBeInTheDocument();
	expect(within(claudeAi).getByRole("button", { name: "Connect on claude.ai" })).toBeInTheDocument();
	expect(within(claudeAi).queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
	expect(forHost).toHaveBeenCalledWith("air");

	await user.click(within(yours).getByRole("button", { name: "Actions for linear" }));
	await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
	await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
	expect(post).toHaveBeenCalledWith("/api/v1/agents/{agent}/mcp-servers/remove", { params: { path: { agent: "claude-code" } }, body: { name: "linear" } });
	await vi.waitFor(() => expect(client.GET).toHaveBeenCalledTimes(2));
});

it("draws Ruto in Your servers when the agent has none of its own", async () => {
	mount("claude-code", [server({ name: "plugin:context7:context7", source: "plugin", plugin: "context7" })]);
	await screen.findByText("context7");
	const yours = screen.getByRole("heading", { name: "Your servers" }).closest("section")!;
	expect(within(yours).getByText("No servers yet")).toBeInTheDocument();
	expect(yours.querySelector('[data-ruto-scene="agentServers"]')).toBeInTheDocument();
	expect(document.querySelectorAll("[data-ruto-scene]")).toHaveLength(1);
});

it("says Signed in once the agent finishes a sign-in the browser completed", async () => {
	vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
	const { client } = mount("claude-code", [
		server({ name: "plugin:context7:context7", source: "plugin", plugin: "context7", status: "needs-auth", canSignIn: true }),
	]);
	client.POST.mockResolvedValue({ data: { id: "s1", authorizationUrl: "https://context7.example/authorize?redirect_uri=x", needsAddress: true } } as never);
	let finished = false;
	client.GET.mockImplementation((async (path: string) => (path.endsWith("{signInId}")
		? { data: { id: "s1", authorizationUrl: "", needsAddress: !finished, output: finished ? "Authentication successful." : undefined } }
		: { data: { servers: [] } })) as never);
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Sign in" }));
	await vi.waitFor(() => expect(client.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}", { params: { path: { agent: "claude-code", signInId: "s1" } } }));
	expect(screen.queryByText("Signed in.")).not.toBeInTheDocument();
	finished = true;
	expect(await screen.findByText("Signed in.", undefined, { timeout: 4000 })).toBeInTheDocument();
});

it("keeps waiting after a pasted address until the agent reports how the sign-in ended", async () => {
	vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
	const { client } = mount("codex", [
		server({ name: "tracker", status: "needs-auth", canSignIn: true }),
	]);
	client.POST.mockImplementation((async (path: string) => ({ data: { id: "s1", authorizationUrl: path.endsWith("/finish") ? "" : "https://tracker.example/authorize", needsAddress: true } })) as never);
	let ended = false;
	client.GET.mockImplementation((async (path: string) => (path.endsWith("{signInId}")
		? { data: { id: "s1", authorizationUrl: "", needsAddress: !ended, error: ended ? "The sign-in did not finish. Start again." : undefined } }
		: { data: { servers: [] } })) as never);
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Sign in" }));
	await user.type(await screen.findByLabelText("Page did not load after you approved? Paste its address."), "http://127.0.0.1:9/cb?code=1");
	await user.click(screen.getByRole("button", { name: "Finish" }));
	await vi.waitFor(() => expect(client.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}/finish", expect.anything()));
	expect(screen.queryByText("Signed in.")).not.toBeInTheDocument();
	ended = true;
	expect(await screen.findByRole("alert", undefined, { timeout: 4000 })).toHaveTextContent("The sign-in did not finish.");
	expect(screen.queryByText("Signed in.")).not.toBeInTheDocument();
});

it("turns a Codex server off with its switch and adds one from a URL", async () => {
	const nodeRepl = server({ name: "node_repl", transport: "stdio", target: "node repl", status: "on", enabled: true, canToggle: true, canRemove: true });
	const servers = [nodeRepl, server({ name: "codex_app", source: "plugin", transport: "stdio", status: "off", enabled: false })];
	const { post } = mount("codex", servers);
	post.mockImplementation(async () => {
		servers[0] = { ...nodeRepl, status: "off", enabled: false };
		return { data: undefined };
	});
	const user = userEvent.setup();
	const toggle = await screen.findByRole("switch", { name: "Use node_repl" });
	expect(toggle).toBeChecked();
	await user.click(toggle);
	expect(post).toHaveBeenCalledWith("/api/v1/agents/{agent}/mcp-servers/enabled", { params: { path: { agent: "codex" } }, body: { name: "node_repl", enabled: false } });
	await vi.waitFor(() => expect(screen.getByRole("switch", { name: "Use node_repl" })).not.toBeChecked());
	expect(screen.queryByRole("switch", { name: "Use codex_app" })).not.toBeInTheDocument();

	await user.click(screen.getByRole("button", { name: "Add server" }));
	const dialog = await screen.findByRole("dialog");
	await user.type(within(dialog).getByLabelText("Name"), "linear");
	await user.type(within(dialog).getByLabelText("URL or command"), "https://mcp.linear.app/mcp");
	await user.click(within(dialog).getByRole("button", { name: "Add" }));
	expect(post).toHaveBeenCalledWith("/api/v1/agents/{agent}/mcp-servers", { params: { path: { agent: "codex" } }, body: { name: "linear", target: "https://mcp.linear.app/mcp" } });
	await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});
