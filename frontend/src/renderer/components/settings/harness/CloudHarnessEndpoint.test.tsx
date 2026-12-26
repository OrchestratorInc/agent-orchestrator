import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../../i18n";
import type { CloudCpCustomModelConnection } from "../../../lib/cloud-cp";
import { TooltipProvider } from "../../ui/tooltip";
import type { AgentId } from "../../../lib/agent-options";
import { CloudEndpointMethod, CloudEndpointModels, CloudEndpointSavedRow } from "./CloudHarnessEndpoint";

const cloud = vi.hoisted(() => ({
	listCustomModelConnections: vi.fn(),
	createCustomModelConnection: vi.fn(),
	updateCustomModelConnection: vi.fn(),
	deleteCustomModelConnection: vi.fn(),
	refreshCustomModelConnection: vi.fn(),
	verifyCustomModel: vi.fn(),
}));

vi.mock("../../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: cloud, ready: true, baseUrl: "https://cloud.example.test" }),
}));

// The organization's offering: sessions run on endpoints unless a test says otherwise.
const offering = vi.hoisted(() => ({ features: ["custom-model-endpoints", "custom-model-sessions"] as string[] }));
vi.mock("../../../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: offering.features }) }));

// Claude Code's endpoint: the connection named after the harness, speaking its API.
const connection = (overrides: Partial<CloudCpCustomModelConnection> = {}): CloudCpCustomModelConnection => ({
	id: "c-1", name: "claude-code", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic", authStyle: "auto", hasApiKey: true,
	listStatus: "unsupported", listError: "The endpoint has no model list.",
	models: [], manualModels: [], harnesses: ["claude-code"], capabilities: { responses: null },
	createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...overrides,
});

function renderWith(ui: ReactNode) {
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<TooltipProvider>{ui}</TooltipProvider>
		</QueryClientProvider>,
	);
}

// The Account tab's two parts: the saved row (Edit) and the sign-in options' row.
function EndpointHarness({ agentId }: { agentId: AgentId }) {
	const [open, setOpen] = useState(false);
	return <>
		<CloudEndpointSavedRow agentId={agentId} orgId="org-1" disabled={false} onEdit={() => setOpen(true)} />
		<CloudEndpointMethod agentId={agentId} orgId="org-1" open={open} onToggle={() => setOpen((value) => !value)} onChanged={() => setOpen(false)} />
	</>;
}

const modelRow = (id: string) => document.querySelector(`[data-endpoint-model="${id}"]`) as HTMLElement;

describe("Cloud custom base URL in the Account tab", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(cloud)) mock.mockReset();
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [], harnessDefaults: [] });
		offering.features = ["custom-model-endpoints", "custom-model-sessions"];
	});

	it("does not say sessions use the endpoint where the organization runs none on it", async () => {
		offering.features = ["custom-model-endpoints"];
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection()], harnessDefaults: [] });
		renderWith(<EndpointHarness agentId="claude-code" />);
		expect(await screen.findByText("Saved. Cloud sessions in this organization don't run on custom endpoints yet.")).toBeInTheDocument();
		expect(screen.queryByText("Every Claude Code session uses this endpoint.")).not.toBeInTheDocument();
	});

	it("saves a first endpoint without a key, which AO Cloud allows", async () => {
		cloud.createCustomModelConnection.mockResolvedValue({ connection: connection({ hasApiKey: false }) });
		renderWith(<EndpointHarness agentId="claude-code" />);
		await userEvent.click(await screen.findByRole("button", { name: "Custom base URL" }));
		await userEvent.type(screen.getByLabelText("Base URL"), "https://gateway.example.test");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(cloud.createCustomModelConnection).toHaveBeenCalledWith("org-1", {
			name: "claude-code", baseUrl: "https://gateway.example.test", protocol: "anthropic", authStyle: "auto",
		}));
	});

	it("shows the local Custom base URL row and saves the first endpoint with the harness's API", async () => {
		cloud.createCustomModelConnection.mockResolvedValue({ connection: connection() });
		renderWith(<EndpointHarness agentId="claude-code" />);
		const row = await screen.findByRole("button", { name: "Custom base URL" });
		expect(screen.getByText("Not set")).toBeInTheDocument();
		await userEvent.click(row);
		expect(screen.getByText(/Stored encrypted in AO Cloud/)).toBeInTheDocument();
		await userEvent.type(screen.getByLabelText("Base URL"), "https://api.moonshot.ai/anthropic");
		await userEvent.type(screen.getByLabelText("API key"), "sk-kimi");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(cloud.createCustomModelConnection).toHaveBeenCalledWith("org-1", {
			name: "claude-code", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic", authStyle: "auto", apiKey: "sk-kimi",
		}));
		expect(await screen.findByText("Using api.moonshot.ai")).toBeInTheDocument();
	});

	it("keeps the saved key when only the path changes, and removes the endpoint", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection()], harnessDefaults: [] });
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: connection({ baseUrl: "https://api.moonshot.ai/anthropic/v2" }) });
		cloud.deleteCustomModelConnection.mockResolvedValue(undefined);
		renderWith(<EndpointHarness agentId="claude-code" />);
		await userEvent.click(await screen.findByRole("button", { name: "Custom base URL" }));
		const url = screen.getByLabelText("Base URL");
		expect(url).toHaveValue("https://api.moonshot.ai/anthropic");
		await userEvent.type(url, "/v2");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { baseUrl: "https://api.moonshot.ai/anthropic/v2" }));
		await userEvent.click(screen.getByRole("button", { name: "Custom base URL" }));
		await userEvent.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(cloud.deleteCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1"));
	});

	it("drops a removed endpoint when the list read after the delete fails", async () => {
		cloud.listCustomModelConnections.mockResolvedValueOnce({ connections: [connection()], harnessDefaults: [{ agent: "claude-code", connectionId: "c-1" }] });
		cloud.listCustomModelConnections.mockRejectedValue(new Error("network down"));
		cloud.deleteCustomModelConnection.mockResolvedValue(undefined);
		renderWith(<EndpointHarness agentId="claude-code" />);
		expect(await screen.findByText("Every Claude Code session uses this endpoint.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit" }));
		await userEvent.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(cloud.deleteCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1"));
		await waitFor(() => expect(cloud.listCustomModelConnections).toHaveBeenCalledTimes(2));
		expect(screen.queryByText("Every Claude Code session uses this endpoint.")).not.toBeInTheDocument();
	});

	it("leads the account card with the saved endpoint, and Edit opens it", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection()], harnessDefaults: [] });
		renderWith(<EndpointHarness agentId="claude-code" />);
		expect(await screen.findByText("Every Claude Code session uses this endpoint.")).toBeInTheDocument();
		expect(screen.queryByLabelText("Base URL")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit" }));
		expect(screen.getByLabelText("Base URL")).toHaveValue("https://api.moonshot.ai/anthropic");
		expect(screen.getByLabelText("API key")).toHaveAttribute("placeholder", "Leave blank to keep the saved key");
	});

	it("asks for a new key when the endpoint refused the saved one", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection({ listStatus: "auth_failed", listError: "401 Unauthorized" })], harnessDefaults: [] });
		renderWith(<EndpointHarness agentId="claude-code" />);
		expect(await screen.findByText("Saved endpoint can't be used")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Custom base URL" }));
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
	});

	it("gives Codex its own OpenAI endpoint, never Claude Code's", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection()], harnessDefaults: [] });
		cloud.createCustomModelConnection.mockResolvedValue({ connection: connection({ id: "c-2", name: "codex", protocol: "openai", baseUrl: "https://api.example.test/v1" }) });
		renderWith(<EndpointHarness agentId="codex" />);
		await userEvent.click(await screen.findByRole("button", { name: "Custom base URL" }));
		expect(screen.getByText("Not set")).toBeInTheDocument();
		await userEvent.type(screen.getByLabelText("Base URL"), "https://api.example.test/v1");
		await userEvent.type(screen.getByLabelText("API key"), "sk-test");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(cloud.createCustomModelConnection).toHaveBeenCalledWith("org-1", expect.objectContaining({ name: "codex", protocol: "openai" })));
	});

	it("shows nothing for a harness that takes no custom base URL", async () => {
		renderWith(<EndpointHarness agentId="cursor" />);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(screen.queryByRole("button", { name: "Custom base URL" })).not.toBeInTheDocument();
		expect(cloud.listCustomModelConnections).not.toHaveBeenCalled();
	});
});

describe("CloudEndpointModels", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(cloud)) mock.mockReset();
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection()], harnessDefaults: [] });
	});

	it("explains an endpoint that lists no models and offers the local Add a model ID field", async () => {
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={null} />);
		expect(await screen.findByText("This endpoint doesn't list its models. Add the model IDs from your provider's docs.")).toBeInTheDocument();
		expect(screen.getByText("Using api.moonshot.ai")).toBeInTheDocument();
		expect(screen.getByLabelText("Add a model ID")).toBeInTheDocument();
	});

	it("adds a typed model ID as the default when there is none, without checking it", async () => {
		const added = connection({ defaultModelId: "kimi-k3", manualModels: [{ id: "kimi-k3", displayName: "kimi-k3", check: "unchecked" }] });
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: added });
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={null} />);
		const field = await screen.findByLabelText("Add a model ID");
		// Spaces and commas never reach the field.
		await userEvent.type(field, " kimi-k3, {Enter}");
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { manualModels: [{ id: "kimi-k3" }], defaultModelId: "kimi-k3" }));
		await waitFor(() => expect(within(modelRow("kimi-k3")).getByText("Default")).toBeInTheDocument());
		expect(field).toHaveValue("");
		// The ID is the user's word: nothing is sent to the endpoint, and there is no Check.
		expect(cloud.verifyCustomModel).not.toHaveBeenCalled();
		expect(within(modelRow("kimi-k3")).queryByRole("button", { name: "Check" })).not.toBeInTheDocument();
	});

	it("adds a model for Codex without asking the endpoint anything", async () => {
		const codex = connection({
			id: "c-2", name: "codex", baseUrl: "https://api.minimax.io", protocol: "openai", harnesses: ["opencode", "codex"],
			listStatus: "ok", listError: undefined,
			models: [{ id: "MiniMax-M3", displayName: "MiniMax-M3", check: "unchecked" }],
		});
		const added = { ...codex, defaultModelId: "MiniMax-M3", manualModels: [{ id: "MiniMax-M3", displayName: "MiniMax-M3", check: "unchecked" as const }] };
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [codex], harnessDefaults: [] });
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: added });
		renderWith(<CloudEndpointModels agentId="codex" orgId="org-1" fallback={null} />);
		await userEvent.type(await screen.findByLabelText("Add a model ID"), "MiniMax-M3{Enter}");
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-2", { manualModels: [{ id: "MiniMax-M3" }], defaultModelId: "MiniMax-M3" }));
		await waitFor(() => expect(within(modelRow("MiniMax-M3")).getByText("Default")).toBeInTheDocument());
		expect(cloud.verifyCustomModel).not.toHaveBeenCalled();
	});

	it("makes another model the default and removes an added ID, never the default", async () => {
		const both = connection({
			defaultModelId: "kimi-k3",
			manualModels: [{ id: "kimi-k3", displayName: "kimi-k3", check: "ok" }, { id: "kimi-k3.1-pro", displayName: "kimi-k3.1-pro", check: "unchecked" }],
		});
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [both], harnessDefaults: [] });
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: both });
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={null} />);
		await screen.findByText("kimi-k3.1-pro");
		expect(within(modelRow("kimi-k3")).queryByRole("button", { name: "Remove kimi-k3" })).not.toBeInTheDocument();
		await userEvent.click(within(modelRow("kimi-k3.1-pro")).getByRole("button", { name: "Make kimi-k3.1-pro the default model" }));
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { defaultModelId: "kimi-k3.1-pro" }));
		await userEvent.click(within(modelRow("kimi-k3.1-pro")).getByRole("button", { name: "Remove kimi-k3.1-pro" }));
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { manualModels: [{ id: "kimi-k3" }] }));
	});

	it("suggests a listing endpoint's models in the add field instead of offering them all", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection({
			listStatus: "ok", listError: undefined, defaultModelId: "MiniMax-M3",
			models: [{ id: "MiniMax-M3", displayName: "MiniMax-M3", check: "unchecked" }, { id: "MiniMax-M3-fast", displayName: "MiniMax M3 Fast", check: "unchecked" }],
			manualModels: [{ id: "MiniMax-M3", displayName: "MiniMax-M3", check: "ok" }],
		})], harnessDefaults: [] });
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={null} />);
		const field = await screen.findByLabelText("Add a model ID");
		expect(screen.getByText("Add the model IDs your sessions use. The endpoint's own model list is suggested as you type.")).toBeInTheDocument();
		// Only the added ID is a model; the listed one not added yet is a suggestion.
		expect(within(modelRow("MiniMax-M3")).getByText("Default")).toBeInTheDocument();
		expect(modelRow("MiniMax-M3-fast")).toBeNull();
		expect(screen.queryByText(/doesn't list its models/)).not.toBeInTheDocument();
		// Nothing is suggested until something is typed, then the listed IDs that match.
		expect(screen.queryByRole("list", { name: "Model IDs the endpoint lists" })).not.toBeInTheDocument();
		await userEvent.type(field, "fast");
		const suggested = screen.getByRole("list", { name: "Model IDs the endpoint lists" });
		expect(within(suggested).getAllByRole("button").map((button) => button.textContent)).toEqual(["MiniMax M3 Fast (MiniMax-M3-fast)"]);
	});

	it("adds a suggested ID with a click, and the typed one with Enter", async () => {
		const listing = connection({
			listStatus: "ok", listError: undefined,
			models: [{ id: "MiniMax-M3", displayName: "MiniMax-M3", check: "unchecked" }, { id: "MiniMax-M3-fast", displayName: "MiniMax-M3-fast", check: "unchecked" }],
		});
		// The saved connection, as each call leaves it.
		let current = listing;
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [listing], harnessDefaults: [] });
		cloud.updateCustomModelConnection.mockImplementation(async (_org: string, _id: string, change: { manualModels: { id: string }[]; defaultModelId?: string }) => {
			current = {
				...current, defaultModelId: change.defaultModelId ?? current.defaultModelId,
				manualModels: change.manualModels.map((model) => ({ id: model.id, displayName: model.id, check: "unchecked" as const })),
			};
			return { connection: current };
		});
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={null} />);
		const field = await screen.findByLabelText("Add a model ID");
		await userEvent.type(field, "m3-f");
		await userEvent.click(within(screen.getByRole("list", { name: "Model IDs the endpoint lists" })).getByRole("button", { name: "MiniMax-M3-fast" }));
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { manualModels: [{ id: "MiniMax-M3-fast" }], defaultModelId: "MiniMax-M3-fast" }));
		await waitFor(() => expect(field).toHaveValue(""));
		// Enter adds what is typed, even while it matches a suggestion.
		await userEvent.type(field, "MiniMax-M3{Enter}");
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenLastCalledWith("org-1", "c-1", { manualModels: [{ id: "MiniMax-M3-fast" }, { id: "MiniMax-M3" }] }));
		expect(cloud.verifyCustomModel).not.toHaveBeenCalled();
	});

	it("replaces Cloud's list and its login prompt once an endpoint is saved", async () => {
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={<p>Log in to Claude Code to load its models.</p>} />);
		await screen.findByLabelText("Add a model ID");
		expect(screen.queryByText("Log in to Claude Code to load its models.")).not.toBeInTheDocument();
	});

	it("shows Cloud's list when the harness has no endpoint", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection({ name: "Kimi" })], harnessDefaults: [] });
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={<p>Log in to Claude Code to load its models.</p>} />);
		expect(await screen.findByText("Log in to Claude Code to load its models.")).toBeInTheDocument();
		expect(document.querySelector("[data-cloud-endpoint-models]")).toBeNull();
	});

	it("says why listing failed, without calling the endpoint unlisted", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection({ listStatus: "unreachable", listError: "timed out" })], harnessDefaults: [] });
		renderWith(<CloudEndpointModels agentId="claude-code" orgId="org-1" fallback={null} />);
		expect(await screen.findByRole("alert")).toHaveTextContent("Unreachable: timed out");
		expect(screen.queryByText(appI18n.t("settings.harness.models.endpointUnlisted"))).not.toBeInTheDocument();
	});
});
