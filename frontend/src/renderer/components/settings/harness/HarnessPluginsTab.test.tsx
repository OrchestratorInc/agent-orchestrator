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
	installPolicy: "AVAILABLE", authPolicy: "ON_USE", availability: "AVAILABLE", keywords: [], ...extra,
});

const linear = plugin("linear@remote", "Linear", { installed: true, enabled: true, shortDescription: "Issue tracking" });
const github = plugin("github@remote", "GitHub", { developer: "GitHub" });

function daemon() {
	apiMocks.get.mockImplementation(async (path: string, init?: { params?: { query?: { q?: string } } }) => {
		if (path === "/api/v1/agents/codex/plugins") {
			return {
				data: {
					installed: [linear],
					marketplaces: [
						{ name: "remote", displayName: "OpenAI", remote: true, pluginCount: 2, installed: 1 },
						{ name: "team", displayName: "Team plugins", path: "/tmp/team.json", remote: false, pluginCount: 0, installed: 0 },
					],
					loadErrors: [],
				},
			};
		}
		if (path === "/api/v1/agents/codex/plugins/search") {
			const q = init?.params?.query?.q ?? "";
			const plugins = [github, linear].filter((p) => p.displayName.toLowerCase().includes(q.toLowerCase()));
			return { data: { plugins, total: plugins.length } };
		}
		return { error: { message: `unexpected ${path}` } };
	});
}

function renderTab(retry: number | false = false) {
	const client = new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 0 } } });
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
	it("shows a catalog error before retrying and lets the user try again", async () => {
		const get = apiMocks.get.getMockImplementation();
		let fail = true;
		apiMocks.get.mockImplementation(async (path: string, init?: unknown) =>
			path === "/api/v1/agents/codex/plugins" && fail
				? { error: { message: "Catalog request timed out" } }
				: get?.(path, init));
		const user = userEvent.setup();
		renderTab(3);

		expect(await screen.findByRole("alert")).toHaveTextContent("Catalog request timed out");
		expect(apiMocks.get.mock.calls.filter(([path]) => path.startsWith("/api/v1/agents/codex/plugins"))).toHaveLength(1);
		fail = false;
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText("OpenAI")).toBeTruthy();
	});

	it("lists installed plugins and marketplaces, and only added marketplaces can be removed", async () => {
		renderTab();

		// The loading state already carries the group title; wait for the data.
		expect(await screen.findByText("OpenAI")).toBeTruthy();
		expect(screen.getAllByText("Linear").length).toBeGreaterThan(0);
		expect(screen.getByText("2 plugins · 1 installed")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(1);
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
					{ name: "remote", displayName: "OpenAI", remote: true, pluginCount: 2, installed: 2 },
					{ name: "bundled", displayName: "OpenAI Bundled", remote: false, pluginCount: 1, installed: 1 },
				],
				loadErrors: [],
			} }
			: { data: { plugins: [], total: 0 } });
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

		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/agents/codex/plugins/install", { body: { id: "github@remote" } });
		await user.click(await screen.findByRole("button", { name: "Connect GitHub" }));
		expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://example.test/github");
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
