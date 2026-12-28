import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const bridgeMocks = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("../../../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get, POST: apiMocks.post },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : fallback,
}));

vi.mock("../../../lib/bridge", () => ({ aoBridge: { app: bridgeMocks } }));

import { HarnessPluginsTab } from "./HarnessPluginsTab";

const plugin = (id: string, displayName: string, extra: Record<string, unknown> = {}) => ({
	id, name: id.split("@")[0], displayName, marketplace: id.split("@")[1], installed: false, enabled: false,
	installPolicy: "AVAILABLE", authPolicy: "ON_USE", availability: "AVAILABLE", ...extra,
});

const linear = plugin("linear@remote", "Linear", { installed: true, enabled: true, shortDescription: "Issue tracking" });
const github = plugin("github@remote", "GitHub", { developer: "GitHub", remoteId: "plugin_github" });
const gitlab = plugin("gitlab@remote", "GitLab");

function daemon() {
	apiMocks.get.mockImplementation(async (path: string, init?: { params?: { query?: { q?: string; cursor?: string } } }) => {
		if (path === "/api/v1/agents/codex/plugins") {
			return {
				data: {
					installed: [linear],
					marketplaces: [
						{ name: "team", displayName: "Team plugins", path: "/tmp/team.json", pluginCount: 2, installed: 1 },
					],
					loadErrors: [],
				},
			};
		}
		if (path === "/api/v1/agents/codex/plugins/search") {
			return { data: init?.params?.query?.cursor === "page2" ? { plugins: [gitlab] } : { plugins: [github, linear], nextCursor: "page2" } };
		}
		return { error: { message: `unexpected ${path}` } };
	});
}

function renderTab() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<HarnessPluginsTab />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	apiMocks.get.mockReset();
	apiMocks.post.mockReset();
	bridgeMocks.openExternal.mockReset();
	daemon();
});

describe("Codex › Plugins", () => {
	it("lists installed plugins and marketplaces without searching OpenAI's catalog", async () => {
		renderTab();

		// The loading state already carries the group title; wait for the data.
		expect(await screen.findByText("Team plugins")).toBeTruthy();
		expect(screen.getAllByText("Linear").length).toBeGreaterThan(0);
		expect(screen.getByText("2 plugins · 1 installed")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(1);
		expect(apiMocks.get.mock.calls.some(([path]) => path === "/api/v1/agents/codex/plugins/search")).toBe(false);
	});

	it("says plugins are Codex-only and marks a plugin an Orchestrator connector already covers", async () => {
		const plugins = apiMocks.get.getMockImplementation();
		apiMocks.get.mockImplementation(async (path: string, init?: unknown) => path === "/api/v1/connectors"
			? { data: { connectors: [{ id: "c1", key: "issues", name: "Issues", transport: "http", url: "https://mcp.linear.app/mcp" }] } }
			: plugins?.(path, init));
		renderTab();

		expect((await screen.findAllByText("Issue tracking · Also set up as an Orchestrator connector")).length).toBeGreaterThan(0);
		expect(screen.getByText("Plugins apply to Codex only. Orchestrator connectors work with every agent.")).toBeTruthy();
		await userEvent.type(await screen.findByRole("searchbox", { name: "Search plugins" }), "git");
		expect((await screen.findAllByText("GitHub")).length).toBeGreaterThan(0);
		expect(screen.queryByText(/GitHub · Also set up/)).toBeNull();
	});

	it("names the marketplace when two installed plugins share a name", async () => {
		const bundled = plugin("visualize@bundled", "Visualize", { installed: true, enabled: true, shortDescription: "Create visuals" });
		const remote = plugin("visualize@remote", "Visualize", { installed: true, enabled: true, shortDescription: "Create visuals" });
		apiMocks.get.mockImplementation(async (path: string) => path === "/api/v1/agents/codex/plugins"
			? { data: {
				installed: [linear, bundled, remote],
				marketplaces: [
					{ name: "remote", displayName: "OpenAI", pluginCount: 2, installed: 2 },
					{ name: "bundled", displayName: "OpenAI Bundled", pluginCount: 1, installed: 1 },
				],
				loadErrors: [],
			} }
			: { data: { plugins: [] } });
		renderTab();

		expect(await screen.findByText("Create visuals · OpenAI Bundled")).toBeTruthy();
		expect(screen.getByText("Create visuals · OpenAI")).toBeTruthy();
		expect(screen.getByText("Issue tracking")).toBeTruthy();
	});

	it("installs a plugin from search and offers to connect the apps it needs", async () => {
		apiMocks.post.mockImplementation(async (path: string) =>
			path === "/api/v1/agents/codex/plugins/install"
				? { data: { appsNeedingAuth: [{ name: "GitHub", installUrl: "https://example.test/github" }] } }
				: { error: { message: `unexpected ${path}` } });
		const user = userEvent.setup();
		renderTab();

		await user.type(await screen.findByRole("searchbox", { name: "Search plugins" }), "git");
		await waitFor(() => expect(screen.getAllByRole("button", { name: "Install" })).toHaveLength(1));
		await user.click(screen.getByRole("button", { name: "Install" }));

		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/agents/codex/plugins/install", { body: { id: "github@remote", marketplacePath: undefined, remoteId: "plugin_github" } });
		await user.click(await screen.findByRole("button", { name: "Connect GitHub" }));
		expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://example.test/github");
	});

	it("loads the next page of a search and marks what is already installed", async () => {
		const user = userEvent.setup();
		renderTab();

		await user.type(await screen.findByRole("searchbox", { name: "Search plugins" }), "git");
		await user.click(await screen.findByRole("button", { name: "Show more" }));

		expect(await screen.findByText("GitLab")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Install" })).toHaveLength(2);
		expect(screen.getByText("Installed")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
	});

	it("adds a marketplace from its source and shows Codex's refusal", async () => {
		apiMocks.post.mockResolvedValue({ error: { message: "marketplace source is not a git repository" } });
		const user = userEvent.setup();
		renderTab();

		await user.type(await screen.findByRole("textbox", { name: "Git URL, owner/repo or local folder" }), "acme/plugins");
		await user.click(screen.getByRole("button", { name: "Add marketplace" }));

		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/agents/codex/marketplaces", { body: { source: "acme/plugins" } });
		expect(await screen.findByText("marketplace source is not a git repository")).toBeTruthy();
	});
});
