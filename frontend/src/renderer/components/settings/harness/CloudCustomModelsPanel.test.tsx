import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../../i18n";
import type { CloudCpCustomModelConnection } from "../../../lib/cloud-cp";
import { TooltipProvider } from "../../ui/tooltip";
import { CloudCustomModelsPanel } from "./CloudCustomModelsPanel";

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

const connection = (overrides: Partial<CloudCpCustomModelConnection> = {}): CloudCpCustomModelConnection => ({
	id: "c-1", name: "Kimi", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic", authStyle: "auto", hasApiKey: true,
	listStatus: "unsupported", listError: "The endpoint has no model list. Add model IDs by hand.",
	models: [], manualModels: [], harnesses: ["opencode", "claude-code"], capabilities: { responses: null },
	createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...overrides,
});

function renderPanel() {
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<TooltipProvider><CloudCustomModelsPanel orgId="org-1" /></TooltipProvider>
		</QueryClientProvider>,
	);
}

const card = () => document.querySelector('[data-custom-model-connection="c-1"]') as HTMLElement;
const loadedCard = async () => { await screen.findByText("Kimi"); return card(); };
const modelRow = (id: string) => document.querySelector(`[data-custom-model="${id}"]`) as HTMLElement;

describe("CloudCustomModelsPanel", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(cloud)) mock.mockReset();
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection()], harnessDefaults: [] });
	});

	it("explains an endpoint that lists no models and offers the model ID field", async () => {
		renderPanel();
		await screen.findByText("Kimi");
		expect(within(card()).getByText("No model list")).toBeInTheDocument();
		expect(within(card()).getByText(/This endpoint lists no models/)).toBeInTheDocument();
		expect(within(card()).getByLabelText("Add a model ID")).toBeInTheDocument();
	});

	it("adds a typed model ID as the default when there is none, then checks it", async () => {
		const added = connection({ defaultModelId: "kimi-k3", manualModels: [{ id: "kimi-k3", displayName: "kimi-k3", check: "unchecked" }] });
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: added });
		cloud.verifyCustomModel.mockResolvedValue({
			connection: { ...added, manualModels: [{ id: "kimi-k3", displayName: "kimi-k3", check: "ok", checkedAt: "2026-12-01T00:01:00Z" }] },
			result: { check: "ok" },
		});
		renderPanel();
		const field = await within(await loadedCard()).findByLabelText("Add a model ID");
		// Spaces and commas never reach the field.
		await userEvent.type(field, " kimi-k3, {Enter}");
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { manualModels: [{ id: "kimi-k3" }], defaultModelId: "kimi-k3" }));
		await waitFor(() => expect(cloud.verifyCustomModel).toHaveBeenCalledWith("org-1", "c-1", { modelId: "kimi-k3", probe: "chat" }));
		await waitFor(() => expect(within(modelRow("kimi-k3")).getByText("Works")).toBeInTheDocument());
		expect(within(modelRow("kimi-k3")).getByText("Default")).toBeInTheDocument();
		expect(field).toHaveValue("");
	});

	it("saves the whole list, keeping the default, when another ID is added", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection({
			defaultModelId: "kimi-k3.1-pro", manualModels: [{ id: "kimi-k3.1-pro", displayName: "kimi-k3.1-pro", check: "ok" }],
		})], harnessDefaults: [] });
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: connection({ defaultModelId: "kimi-k3.1-pro", manualModels: [
			{ id: "kimi-k3.1-pro", displayName: "kimi-k3.1-pro", check: "ok" }, { id: "nope", displayName: "nope", check: "unchecked" },
		] }) });
		cloud.verifyCustomModel.mockResolvedValue({ connection: connection({ defaultModelId: "kimi-k3.1-pro", manualModels: [
			{ id: "kimi-k3.1-pro", displayName: "kimi-k3.1-pro", check: "ok" }, { id: "nope", displayName: "nope", check: "failed", checkError: "The endpoint does not serve this model." },
		] }), result: { check: "failed" } });
		renderPanel();
		await userEvent.type(await within(await loadedCard()).findByLabelText("Add a model ID"), "nope{Enter}");
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { manualModels: [{ id: "kimi-k3.1-pro" }, { id: "nope" }] }));
		await waitFor(() => expect(within(modelRow("nope")).getByText("The endpoint does not serve this model.")).toBeInTheDocument());
	});

	it("refuses an ID already offered and never removes the default", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection({
			defaultModelId: "a", manualModels: [{ id: "a", displayName: "a", check: "unchecked" }, { id: "b", displayName: "b", check: "unchecked" }],
		})], harnessDefaults: [] });
		renderPanel();
		const field = await within(await loadedCard()).findByLabelText("Add a model ID");
		await userEvent.type(field, "a");
		expect(within(card()).getByRole("button", { name: "Add" })).toBeDisabled();
		expect(within(modelRow("a")).queryByRole("button", { name: "Remove a" })).toBeNull();
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: connection({ defaultModelId: "a", manualModels: [{ id: "a", displayName: "a", check: "unchecked" }] }) });
		await userEvent.click(within(modelRow("b")).getByRole("button", { name: "Remove b" }));
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { manualModels: [{ id: "a" }] }));
	});

	it("makes a listed model the default and adds no field note for a listing endpoint", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [connection({
			baseUrl: "https://api.moonshot.ai", protocol: "openai", listStatus: "ok", listError: undefined,
			models: [{ id: "kimi-k3", displayName: "kimi-k3", check: "unchecked" }, { id: "kimi-k3.1-pro", displayName: "kimi-k3.1-pro", check: "unchecked" }],
		})], harnessDefaults: [] });
		cloud.updateCustomModelConnection.mockResolvedValue({ connection: connection({ listStatus: "ok", defaultModelId: "kimi-k3" }) });
		renderPanel();
		await screen.findByText("Models listed: 2");
		expect(within(card()).queryByText(/This endpoint lists no models/)).toBeNull();
		await userEvent.click(within(modelRow("kimi-k3")).getByRole("button", { name: "Make default" }));
		await waitFor(() => expect(cloud.updateCustomModelConnection).toHaveBeenCalledWith("org-1", "c-1", { defaultModelId: "kimi-k3" }));
	});

	it("saves a new endpoint with the chosen API and an optional key", async () => {
		cloud.listCustomModelConnections.mockResolvedValue({ connections: [], harnessDefaults: [] });
		cloud.createCustomModelConnection.mockResolvedValue({ connection: connection() });
		renderPanel();
		await screen.findByText("No endpoints yet.");
		await userEvent.click(screen.getByRole("button", { name: "Add endpoint" }));
		await userEvent.type(screen.getByLabelText("Name"), "Kimi");
		await userEvent.type(screen.getByLabelText("Base URL"), "https://api.moonshot.ai/anthropic");
		await userEvent.click(screen.getByRole("radio", { name: "Anthropic (Messages)" }));
		await userEvent.type(screen.getByLabelText("API key"), "sk-test");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(cloud.createCustomModelConnection).toHaveBeenCalledWith("org-1", {
			name: "Kimi", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic", authStyle: "auto", apiKey: "sk-test",
		}));
		await screen.findByText("No model list");
	});

	it("shows the control plane's message when a save fails", async () => {
		cloud.updateCustomModelConnection.mockRejectedValue(new Error("rate limited"));
		renderPanel();
		await userEvent.type(await within(await loadedCard()).findByLabelText("Add a model ID"), "kimi-k3{Enter}");
		expect(await within(card()).findByRole("alert")).toHaveTextContent("rate limited");
		expect(cloud.verifyCustomModel).not.toHaveBeenCalled();
	});
});
