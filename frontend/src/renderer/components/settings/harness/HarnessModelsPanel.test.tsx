import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessModelsPanel } from "./HarnessModelsPanel";

const h = vi.hoisted(() => ({
	catalog: undefined as {
		models: Array<{ id: string; label: string; isDefault?: boolean; efforts?: string[] }>;
		allowCustom?: boolean;
		customModelEntry?: "direct" | "configured" | "none";
		source?: string;
	} | undefined,
	fail: undefined as string | undefined,
	disabled: undefined as string[] | undefined,
}));
afterEach(() => { h.catalog = undefined; h.fail = undefined; h.disabled = undefined; update.mockClear(); });

const update = vi.fn(async () => undefined);
vi.mock("../../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { harnessDefaults: h.disabled ? { agy: { disabledModels: h.disabled } } : {} } }),
	useUpdateHarnessDefault: () => ({ update, error: undefined }),
}));
const endpoint = vi.hoisted(() => ({
	set: vi.fn(async () => ({})),
	refresh: vi.fn(async () => undefined),
}));
vi.mock("../../../hooks/useAgentEndpoint", () => ({
	setAgentEndpoint: endpoint.set,
	useRefreshAfterEndpointChange: () => endpoint.refresh,
}));
vi.mock("../../../hooks/useAgentModelsQuery", () => ({
	agentModelsQueryOptions: () => ({
		queryKey: ["agent-models", "cursor"],
		queryFn: async () => {
			if (h.fail) throw new Error(h.fail);
			return h.catalog ?? ({
			models: [
				{ id: "claude-opus-4-8-high", label: "Claude Opus 4.8 High", isDefault: true },
				{ id: "claude-opus-4-8-thinking-high", label: "Claude Opus 4.8 High Thinking" },
				{ id: "gpt-5.5-high", label: "GPT-5.5 High" },
			],
		});
		},
	}),
}));

describe("HarnessModelsPanel", () => {
	it("clears a populated model filter on the first Escape and keeps focus", async () => {
		h.catalog = { models: Array.from({ length: 12 }, (_, i) => ({ id: `model-${i}`, label: `Model ${i}` })) };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId="codex" installed needsLogin={false} onOpenAccount={() => {}} />
			</QueryClientProvider>,
		);
		const filter = await screen.findByRole("searchbox");
		await userEvent.type(filter, "model-1");
		expect(filter).toHaveValue("model-1");
		fireEvent.keyDown(filter, { key: "Escape" });
		expect(filter).toHaveValue("");
		expect(filter).toHaveFocus();
		// A held key repeats keydown; the cleared press is still the filter's, not Settings'.
		expect(filter.dataset.escapeCleared).toBe("true");
		expect(fireEvent.keyDown(filter, { key: "Escape", repeat: true })).toBe(false);
		fireEvent.keyUp(filter, { key: "Escape" });
		expect(filter.dataset.escapeCleared).toBeUndefined();
		// The next ordinary Escape on the empty field is left for Settings.
		expect(fireEvent.keyDown(filter, { key: "Escape" })).toBe(true);
	});

	it("keeps the committed filter when Escape ends IME composition", async () => {
		h.catalog = { models: Array.from({ length: 12 }, (_, i) => ({ id: `model-${i}`, label: `Model ${i}` })) };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId="codex" installed needsLogin={false} onOpenAccount={() => {}} />
			</QueryClientProvider>,
		);
		const filter = await screen.findByRole("searchbox");
		await userEvent.type(filter, "model-1");
		fireEvent.keyDown(filter, { key: "Escape", isComposing: true });
		expect(filter).toHaveValue("model-1");
	});

	it("explains Mastra Code model-ID entry when its native catalog is freeform", async () => {
		h.catalog = { models: [], allowCustom: true, customModelEntry: "direct" };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId="mastra-code" installed needsLogin={false} onOpenAccount={() => {}} />
			</QueryClientProvider>,
		);
		expect(await screen.findByText(/Enter a model ID in New Task/)).toBeInTheDocument();
		expect(screen.queryByText("This harness reported no models.")).not.toBeInTheDocument();
	});

	it.each([
		["mastra-code", "configured"], ["mastra-code", "none"], ["codex", "direct"],
	] as const)("does not advertise model-ID entry for %s with a %s catalog", async (agentId, customModelEntry) => {
		h.catalog = { models: [], allowCustom: true, customModelEntry };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId={agentId} installed needsLogin={false} onOpenAccount={() => {}} />
			</QueryClientProvider>,
		);
		expect(await screen.findByText("This harness reported no models.")).toBeInTheDocument();
		expect(screen.queryByText(/Enter a model ID in New Task/)).not.toBeInTheDocument();
	});

	it("switches a Cursor model's variants together", async () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId="cursor" installed needsLogin={false} onOpenAccount={() => {}} />
			</QueryClientProvider>,
		);
		const opus = await screen.findByRole("switch", { name: /Claude Opus 4.8/ });
		expect(screen.getAllByRole("switch")).toHaveLength(2);
		await userEvent.click(opus);
		expect(update).toHaveBeenCalledWith({ agentId: "cursor", disabledModels: ["claude-opus-4-8-high", "claude-opus-4-8-thinking-high"] });
	});

	it("reads per-effort ids saved before agy's models were folded, and clears them when the model is switched back on", async () => {
		h.catalog = { models: [
			{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, efforts: ["low", "high"] },
			{ id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "high"] },
		] };
		h.disabled = ["gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-carbon-low"];
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId="agy" installed needsLogin={false} onOpenAccount={() => {}} />
			</QueryClientProvider>,
		);
		const neon = await screen.findByRole("switch", { name: /Gemini 4 Neon/ });
		expect(neon).not.toBeChecked();
		expect(screen.getByRole("switch", { name: /Gemini 4 Carbon/ })).toBeChecked();
		await userEvent.click(neon);
		expect(update).toHaveBeenCalledWith({ agentId: "agy", disabledModels: ["gemini-4-carbon-low"] });
	});

	it("makes an endpoint model the default by saving it with the endpoint", async () => {
		h.catalog = { models: [
			{ id: "gateway-large", label: "gateway-large", isDefault: true },
			{ id: "gateway-small", label: "gateway-small" },
		] };
		const customEndpoint = { configured: true, hasApiKey: true, baseUrl: "https://gateway.example.com", authStyles: ["bearer" as const], defaultAuthStyle: "bearer" as const, supportsModel: true };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId="codex" hostId="host-a" installed needsLogin={false} onOpenAccount={() => {}} customEndpoint={customEndpoint} />
			</QueryClientProvider>,
		);
		const makeSmall = await screen.findByRole("button", { name: "Make gateway-small the default model" });
		// The current default offers no action.
		expect(screen.getAllByRole("button", { name: /the default model$/ })).toHaveLength(1);
		await userEvent.click(makeSmall);
		await waitFor(() => expect(endpoint.refresh).toHaveBeenCalledWith("codex"));
		expect(endpoint.set).toHaveBeenCalledWith("codex", { baseUrl: "https://gateway.example.com", model: "gateway-small" }, "host-a");
	});

	it("offers no Make default without a usable endpoint", async () => {
		h.catalog = { models: [{ id: "gpt-5.5", label: "GPT-5.5", isDefault: true }, { id: "gpt-5.4", label: "GPT-5.4" }] };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<HarnessModelsPanel agentId="codex" installed needsLogin={false} onOpenAccount={() => {}} />
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("switch", { name: /GPT-5.4/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /the default model$/ })).not.toBeInTheDocument();
	});

	const unlistedEndpoint = (model?: string, models?: string[]) => ({ configured: true, hasApiKey: true, baseUrl: "https://gateway.example.com", authStyles: ["bearer" as const], defaultAuthStyle: "bearer" as const, supportsModel: true, model, models });
	const renderUnlisted = (customEndpoint: ReturnType<typeof unlistedEndpoint>) => render(
		<QueryClientProvider client={new QueryClient()}>
			<HarnessModelsPanel agentId="claude-code" hostId="host-a" installed needsLogin={false} onOpenAccount={() => {}} customEndpoint={customEndpoint} />
		</QueryClientProvider>,
	);

	it("adds a model ID to an endpoint that lists none, saving the whole list", async () => {
		h.catalog = { source: "configured", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }, { id: "gateway-small", label: "gateway-small" }] };
		endpoint.set.mockClear();
		renderUnlisted(unlistedEndpoint("gateway-large", ["gateway-small"]));
		expect(await screen.findByText("This endpoint doesn't list its models. Add the model IDs from your provider's docs.")).toBeInTheDocument();
		const field = screen.getByLabelText("Add a model ID");
		const add = screen.getByRole("button", { name: "Add" });
		expect(add).toBeDisabled();
		// Model IDs are one word: spaces and commas never reach the field.
		await userEvent.type(field, " gateway tiny, ");
		expect(field).toHaveValue("gatewaytiny");
		await userEvent.click(add);
		await waitFor(() => expect(endpoint.set).toHaveBeenCalledWith("claude-code",
			{ baseUrl: "https://gateway.example.com", models: ["gateway-large", "gateway-small", "gatewaytiny"] }, "host-a"));
	});

	it("does not add a model ID the endpoint already has", async () => {
		h.catalog = { source: "configured", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }] };
		renderUnlisted(unlistedEndpoint("gateway-large"));
		await userEvent.type(await screen.findByLabelText("Add a model ID"), "gateway-large");
		expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
	});

	it("removes an added model but never the default", async () => {
		h.catalog = { source: "configured", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }, { id: "gateway-small", label: "gateway-small" }] };
		endpoint.set.mockClear();
		renderUnlisted(unlistedEndpoint("gateway-large", ["gateway-small"]));
		const remove = await screen.findByRole("button", { name: "Remove gateway-small" });
		expect(screen.queryByRole("button", { name: "Remove gateway-large" })).not.toBeInTheDocument();
		await userEvent.click(remove);
		await waitFor(() => expect(endpoint.set).toHaveBeenCalledWith("claude-code",
			{ baseUrl: "https://gateway.example.com", models: ["gateway-large"] }, "host-a"));
	});

	it("keeps the previous default when another added model becomes the default", async () => {
		h.catalog = { source: "configured", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }, { id: "gateway-small", label: "gateway-small" }] };
		endpoint.set.mockClear();
		renderUnlisted(unlistedEndpoint("gateway-large", ["gateway-small"]));
		await userEvent.click(await screen.findByRole("button", { name: "Make gateway-small the default model" }));
		await waitFor(() => expect(endpoint.set).toHaveBeenCalledWith("claude-code",
			{ baseUrl: "https://gateway.example.com", model: "gateway-small", models: ["gateway-large", "gateway-small"] }, "host-a"));
	});

	it("asks for a model ID instead of reporting no models when the endpoint has none yet", async () => {
		h.catalog = { models: [] };
		renderUnlisted(unlistedEndpoint());
		expect(await screen.findByLabelText("Add a model ID")).toBeInTheDocument();
		expect(screen.queryByText("This harness reported no models.")).not.toBeInTheDocument();
	});

	it("builds the next change on the list the last save returned", async () => {
		h.catalog = { source: "configured", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }] };
		endpoint.set.mockClear();
		endpoint.set.mockResolvedValueOnce({ model: "gateway-large", models: ["gateway-small"] });
		renderUnlisted(unlistedEndpoint("gateway-large"));
		const field = await screen.findByLabelText("Add a model ID");
		await userEvent.type(field, "gateway-small");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() => expect(field).toHaveValue(""));
		// The mocked refresh changes nothing, as a failed one would.
		await userEvent.type(field, "gateway-tiny");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() => expect(endpoint.set).toHaveBeenLastCalledWith("claude-code",
			{ baseUrl: "https://gateway.example.com", models: ["gateway-large", "gateway-small", "gateway-tiny"] }, "host-a"));
	});

	it("lists a saved model ID the catalog does not show yet, to make it the default or remove it", async () => {
		h.catalog = { source: "configured", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }] };
		endpoint.set.mockClear();
		endpoint.set.mockResolvedValueOnce({ model: "gateway-large", models: ["gateway-small"] });
		renderUnlisted(unlistedEndpoint("gateway-large"));
		const field = await screen.findByLabelText("Add a model ID");
		await userEvent.type(field, "gateway-small");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		// The mocked refresh changes nothing, as a failed one would.
		expect(await screen.findByRole("button", { name: "Make gateway-small the default model" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove gateway-small" })).toBeInTheDocument();
	});

	it("shows a failed model lookup instead of reporting a missing listing", async () => {
		h.fail = "connection refused";
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<HarnessModelsPanel agentId="claude-code" hostId="host-a" installed needsLogin={false} onOpenAccount={() => {}} customEndpoint={unlistedEndpoint("gateway-large")} />
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("alert")).toHaveTextContent("connection refused");
		expect(screen.queryByText(/doesn't list its models/)).not.toBeInTheDocument();
		expect(screen.getByLabelText("Add a model ID")).toBeInTheDocument();
	});

	it("keeps an agent's pending save across a switch to another agent", async () => {
		h.catalog = { source: "configured", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }] };
		endpoint.set.mockClear();
		let finishFirst: (value: object) => void = () => {};
		endpoint.set.mockImplementationOnce(() => new Promise<object>((resolve) => { finishFirst = resolve; }));
		const client = new QueryClient();
		const customEndpoint = unlistedEndpoint("gateway-large");
		const panel = (agentId: "claude-code" | "codex") => <QueryClientProvider client={client}>
			<HarnessModelsPanel agentId={agentId} hostId="host-a" installed needsLogin={false} onOpenAccount={() => {}} customEndpoint={customEndpoint} />
		</QueryClientProvider>;
		const { rerender } = render(panel("claude-code"));
		const field = await screen.findByLabelText("Add a model ID");
		await userEvent.type(field, "claude-added");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		// Codex saves and finishes while Claude Code's save is still running.
		rerender(panel("codex"));
		await userEvent.type(screen.getByLabelText("Add a model ID"), "codex-added");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() => expect(endpoint.set).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.getByLabelText("Add a model ID")).toHaveValue(""));
		// Back on Claude Code, its own save still blocks the next edit.
		rerender(panel("claude-code"));
		expect(screen.getByLabelText("Add a model ID")).toBeDisabled();
		expect(screen.getByRole("button", { name: "Adding" })).toBeDisabled();
		finishFirst({});
		await waitFor(() => expect(screen.getByLabelText("Add a model ID")).toBeEnabled());
		await userEvent.type(screen.getByLabelText("Add a model ID"), "claude-next");
		expect(screen.getByRole("button", { name: "Add" })).toBeEnabled();
	});

	it("offers no model ID entry when the endpoint lists its models", async () => {
		h.catalog = { source: "provider", models: [{ id: "gateway-large", label: "gateway-large", isDefault: true }, { id: "gateway-small", label: "gateway-small" }] };
		renderUnlisted(unlistedEndpoint("gateway-large"));
		expect(await screen.findByRole("button", { name: "Make gateway-small the default model" })).toBeInTheDocument();
		expect(screen.queryByLabelText("Add a model ID")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
	});
});
