import type { ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { useUiStore } from "../stores/ui-store";
import { ReviewerSelect } from "./ReviewerSelect";
import { ReviewerPicker } from "./ReviewerPicker";
import type { AgentModelCatalog } from "../hooks/useAgentModelsQuery";

vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ ready: false, baseUrl: "https://cp.test", userId: "user", client: {} }),
}));

function renderPicker(harness: string, models: AgentModelCatalog["models"], props: Partial<ComponentProps<typeof ReviewerPicker>> = {}) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(["agent-models", harness, ""], { agentId: harness, selectionMode: "catalog", models });
	client.setQueryData(["settings"], {});
	if (props.cloudOrgId) client.setQueryData(["cloud-agent-models", "https://cp.test", "user", props.cloudOrgId, harness, "", ""], {
		source: "worker", models: models.map((item) => ({ id: item.id, displayName: item.label, default: item.isDefault })),
	});
	const onConfigChange = vi.fn();
	render(<QueryClientProvider client={client}><ReviewerPicker
		ariaLabel="Reviewer" value={harness} defaultHarness={harness} projectId="project"
		model="" mode="" effort="" onAgentChange={() => undefined} onConfigChange={onConfigChange}
		{...props}
	/></QueryClientProvider>);
	return onConfigChange;
}

describe("ReviewerPicker", () => {
	it("saves an agy effort as a catalog model ID", async () => {
		const onConfigChange = renderPicker("agy", [
			{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", isDefault: true },
			{ id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
		]);
		await userEvent.click(screen.getByRole("button", { name: /^Reviewer:/ }));
		await userEvent.click(screen.getByRole("menuitem", { name: /^Effort/ }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(onConfigChange).toHaveBeenCalledWith({ model: "gemini-4-neon-low" });
	});

	it("keeps every Cursor variant in the flat model list", async () => {
		const onConfigChange = renderPicker("cursor", [
			{ id: "gpt-5-high", label: "GPT 5 High", isDefault: true },
			{ id: "gpt-5-low", label: "GPT 5 Low" },
			{ id: "gpt-5-high-thinking-fast", label: "GPT 5 High Thinking Fast" },
			{ id: "gpt-5-low-thinking-fast", label: "GPT 5 Low Thinking Fast" },
		], { model: "gpt-5-high-thinking-fast" });
		expect(screen.getByRole("button", { name: /^Reviewer:/ })).toHaveTextContent("GPT 5 High Thinking Fast");
		await userEvent.click(screen.getByRole("button", { name: /^Reviewer:/ }));
		expect(screen.queryByRole("menuitem", { name: /^Effort/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: /^Model/ }));
		expect(screen.getAllByRole("menuitemradio").map((row) => row.textContent)).toEqual([
			"GPT 5 HighDefault", "GPT 5 Low", "GPT 5 High Thinking Fast", "GPT 5 Low Thinking Fast",
		]);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "GPT 5 Low Thinking Fast" }));
		expect(onConfigChange).toHaveBeenCalledWith({ model: "gpt-5-low-thinking-fast" });
	});

	it("uses an inherited agy variant from the Cloud catalog", async () => {
		const onConfigChange = renderPicker("agy", [
			{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
			{ id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
		], { inherited: { model: "gemini-4-neon-high" }, cloudOrgId: "org" });
		expect(screen.getByRole("button", { name: /^Reviewer:/ })).toHaveTextContent("Gemini 4 NeonHigh");
		await userEvent.click(screen.getByRole("button", { name: /^Reviewer:/ }));
		await userEvent.click(screen.getByRole("menuitem", { name: /^Effort/ }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(onConfigChange).toHaveBeenCalledWith({ model: "gemini-4-neon-low" });
	});

	it("searches folded model names and keeps the level when picking a family", async () => {
		const onConfigChange = renderPicker("agy", [
			{ id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
			{ id: "gemini-4-flash-high", label: "Gemini 4 Flash (High)", isDefault: true },
			{ id: "gemini-4-flash-low", label: "Gemini 4 Flash (Low)" },
		], { model: "gemini-4-neon-low" });
		await userEvent.click(screen.getByRole("button", { name: /^Reviewer:/ }));
		await userEvent.type(screen.getByRole("searchbox"), "Flash");
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		await userEvent.click(screen.getByRole("menuitemradio", { name: /Gemini 4 Flash/ }));
		expect(onConfigChange).toHaveBeenCalledWith({ model: "gemini-4-flash-low" });
	});

	it("keeps a removed reviewer ID visible and lets Use agent model clear it", async () => {
		const onConfigChange = renderPicker("agy", [], { model: "removed-model-low", effort: "high" });
		expect(screen.getByRole("button", { name: /^Reviewer:/ })).toHaveTextContent("removed-model-low");
		await userEvent.click(screen.getByRole("button", { name: /^Reviewer:/ }));
		expect(screen.queryByRole("menuitem", { name: /^Effort/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: /^Model/ }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Use agent model" }));
		expect(onConfigChange).toHaveBeenCalledWith({});
	});

	it("disables a locked family and offers only runnable levels of an unlocked family", async () => {
		const onConfigChange = renderPicker("agy", [
			{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", unavailableReason: "Needs an upgrade" },
			{ id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", isDefault: true },
			{ id: "gemini-4-flash-high", label: "Gemini 4 Flash (High)", unavailableReason: "Not supported" },
		]);
		await userEvent.click(screen.getByRole("button", { name: /^Reviewer:/ }));
		await userEvent.click(screen.getByRole("menuitem", { name: /^Model/ }));
		const locked = screen.getByRole("menuitemradio", { name: /Gemini 4 Flash.*Not supported/ });
		expect(locked).toHaveAttribute("data-disabled");
		await userEvent.click(locked);
		expect(onConfigChange).not.toHaveBeenCalled();
		expect(screen.getByRole("menuitemradio", { name: /Gemini 4 Neon/ })).not.toHaveAttribute("data-disabled");
		await userEvent.keyboard("{ArrowLeft}");
		await userEvent.click(screen.getByRole("menuitem", { name: /^Effort/ }));
		expect(screen.queryByRole("menuitemradio", { name: "High" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(onConfigChange).toHaveBeenCalledWith({ model: "gemini-4-neon-low" });
	});

	it.each(["claude-code", "codex"])("keeps %s effort separate from its model", async (harness) => {
		const onConfigChange = renderPicker(harness, [
			{ id: "model", label: "Model", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" },
		], { model: "model", effort: "high" });
		await userEvent.click(screen.getByRole("button", { name: /^Reviewer:/ }));
		await userEvent.click(screen.getByRole("menuitem", { name: /^Effort/ }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(onConfigChange).toHaveBeenCalledWith({ model: "model", effort: "low" });
	});
});

describe("ReviewerSelect", () => {
	it("hides unavailable reviewers and opens Harness from the menu while preserving its value", async () => {
		const onChange = vi.fn();
		useUiStore.setState({ settingsModal: null });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" defaultHarness="claude-code" onChange={onChange}
			agents={[agentReadiness("claude-code", "Claude Code"), agentReadiness("codex", "Codex", { authentication: "unauthorized" })]}
		/></QueryClientProvider>);
		const trigger = screen.getByRole("button", { name: "Reviewer" });
		expect(trigger).toHaveTextContent("Needs setup");
		await userEvent.click(trigger);
		expect(screen.getByRole("menuitem", { name: /Claude Code/ })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /Codex/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Manage agents…" }));
		await waitFor(() => expect(useUiStore.getState().settingsModal).toEqual({ scope: "global", section: "harness", focusAgentId: "codex" }));
		expect(onChange).not.toHaveBeenCalled();
	});
	it("opens Harness on the selected remote host", async () => {
		useUiStore.setState({ settingsModal: null });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" defaultHarness="claude-code" hostId="box-a" onChange={() => undefined}
			agents={[agentReadiness("codex", "Codex", { authentication: "unauthorized" })]}
		/></QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Reviewer" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Manage agents…" }));
		await waitFor(() => expect(useUiStore.getState().settingsModal).toEqual({ scope: "global", section: "harness", focusAgentId: "codex", hostId: "box-a" }));
	});
	it("shows the resolved reviewer while keeping the inherited selection", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="" defaultHarness="codex" onChange={() => undefined}
			agents={[agentReadiness("codex", "Codex", { authentication: "unauthorized" })]}
		/></QueryClientProvider>);
		const trigger = screen.getByRole("button", { name: "Reviewer" });
		expect(trigger).toHaveTextContent("Codex");
		expect(trigger).not.toHaveTextContent("default");
		await userEvent.click(trigger);
		expect(screen.getByRole("menuitem", { name: /Codex/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Manage agents…" })).toBeInTheDocument();
	});

	it("keeps fallback reviewers usable until a readiness snapshot arrives", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" defaultHarness="claude-code" onChange={() => undefined}
		/></QueryClientProvider>);

		const trigger = screen.getByRole("button", { name: "Reviewer" });
		expect(trigger).not.toHaveTextContent("Needs setup");
		await userEvent.click(trigger);
		expect(screen.getByRole("menuitem", { name: /Claude Code/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /Codex/ })).toBeInTheDocument();
	});

	it("shows the catalog's concrete model for an inherited reviewer", () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-models", "codex", ""], {
			agentId: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true },
			],
		});
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="" defaultHarness="codex" onChange={() => undefined}
		/></QueryClientProvider>);
		expect(screen.getByRole("button", { name: "Reviewer" })).toHaveTextContent("Codex · GPT Test");
	});

	it("selecting the reported reviewer model keeps following the agent", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-models", "codex", ""], {
			agentId: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true },
				{ id: "gpt-other", label: "GPT Other" },
			],
		});
		const onConfigChange = vi.fn();
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" model="gpt-other" defaultHarness="claude-code"
			onChange={() => undefined} onConfigChange={onConfigChange}
		/></QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Reviewer" }));
		await userEvent.click(screen.getByRole("menuitem", { name: /Codex/ }));
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT Test" }));
		expect(onConfigChange).toHaveBeenCalledWith("codex", {});
	});

	it("offers a keyboard-reachable agent default in a non-current harness submenu", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-models", "codex", ""], {
			agentId: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true },
				{ id: "gpt-other", label: "GPT Other" },
			],
		});
		const onConfigChange = vi.fn();
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="claude-code" defaultHarness="claude-code"
			agents={[agentReadiness("claude-code", "Claude Code"), agentReadiness("codex", "Codex")]}
			onChange={() => undefined} onConfigChange={onConfigChange}
		/></QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Reviewer" }));
		screen.getByRole("menuitem", { name: /Codex/ }).focus();
		await userEvent.keyboard("{ArrowRight}");
		const item = await screen.findByRole("menuitem", { name: "Use agent model" });
		item.focus();
		await userEvent.keyboard("{Enter}");
		expect(onConfigChange).toHaveBeenCalledWith("codex", {});
	});

	it("does not duplicate the agent default for the current harness, and marks the default model selected", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-models", "codex", ""], {
			agentId: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true },
				{ id: "gpt-other", label: "GPT Other" },
			],
		});
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" defaultHarness="claude-code"
			onChange={() => undefined} onConfigChange={() => undefined}
		/></QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Reviewer" }));
		await userEvent.click(screen.getByRole("menuitem", { name: /Codex/ }));
		expect(screen.queryByRole("menuitem", { name: "Use agent model" })).not.toBeInTheDocument();
		expect(screen.getByText("GPT Test").closest("[data-active]")).not.toBeNull();
		expect(screen.getByText("GPT Other").closest("[data-active]")).toBeNull();
	});

	it("offers a single agent default for the current harness while a non-default model is selected without a reported default", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-models", "codex", ""], {
			agentId: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test" }],
		});
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" model="gpt-test" defaultHarness="claude-code"
			onChange={() => undefined} onConfigChange={() => undefined}
		/></QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Reviewer" }));
		await userEvent.click(screen.getByRole("menuitem", { name: /Codex/ }));
		expect(screen.getAllByRole("menuitem", { name: "Use agent model" })).toHaveLength(1);
	});

	it("can clear a reviewer model override when no agent model is reported", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-models", "codex", ""], {
			agentId: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test" }],
		});
		const onConfigChange = vi.fn();
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" model="gpt-test" defaultHarness="claude-code"
			onChange={() => undefined} onConfigChange={onConfigChange}
		/></QueryClientProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Reviewer" }));
		await userEvent.click(screen.getByRole("menuitem", { name: /Codex/ }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Use agent model" }));
		expect(onConfigChange).toHaveBeenCalledWith("codex", {});
	});

	it("requires a concrete reviewer model when the catalog reports no default", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["agent-models", "codex", ""], {
			agentId: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test" }],
		});
		const onConfigChange = vi.fn();
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="codex" defaultHarness="claude-code" onChange={() => undefined} onConfigChange={onConfigChange}
		/></QueryClientProvider>);

		const trigger = screen.getByRole("button", { name: "Reviewer" });
		// The unidentified model is left off the trigger.
		expect(trigger).toHaveTextContent(/^Codex$/);
		await userEvent.click(trigger);
		await userEvent.click(screen.getByRole("menuitem", { name: /Codex/ }));
		expect(screen.queryByRole("menuitem", { name: "Agent choice" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT Test" }));
		expect(onConfigChange).toHaveBeenCalledWith("codex", { model: "gpt-test" });
	});

	it("marks a saved reviewer alias absent from the device provider catalog", () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		client.setQueryData(["agent-models", "claude-code", ""], {
			agentId: "claude-code", selectionMode: "catalog", source: "provider", stale: false,
			models: [{ id: "glm-5.3-flash", label: "GLM 5.3 Flash" }],
		});
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="claude-code" model="opus" defaultHarness="codex" onChange={() => undefined}
		/></QueryClientProvider>);
		expect(screen.getByRole("button", { name: "Reviewer" })).toHaveTextContent("opus");
		expect(screen.getByText("(not in device catalog)")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Reviewer" })).toHaveAccessibleDescription("opus: not in device catalog");
	});

	it("does not flag a matching saved reviewer model", () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		client.setQueryData(["agent-models", "claude-code", ""], {
			agentId: "claude-code", selectionMode: "catalog", source: "provider", stale: false,
			models: [{ id: "opus", label: "Opus" }],
		});
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="claude-code" model="opus" defaultHarness="codex" onChange={() => undefined}
		/></QueryClientProvider>);
		expect(screen.getByRole("button", { name: "Reviewer" })).toHaveTextContent("Claude Code · Opus");
		expect(screen.getByRole("button", { name: "Reviewer" })).not.toHaveTextContent("not in device catalog");
	});

	it("does not claim a pin is absent when the provider catalog is stale", () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		client.setQueryData(["agent-models", "claude-code", ""], {
			agentId: "claude-code", selectionMode: "catalog", source: "provider", stale: true,
			models: [{ id: "glm-5.3-flash", label: "GLM 5.3 Flash" }],
		});
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="claude-code" model="opus" defaultHarness="codex" onChange={() => undefined}
		/></QueryClientProvider>);
		expect(screen.getByRole("button", { name: "Reviewer" })).not.toHaveTextContent("not in device catalog");
	});

	it.each([
		{ name: "a native mode is selected", selectionMode: "mode", mode: "plan", refreshRecommended: false },
		{ name: "the catalog allows text entry", selectionMode: "text", mode: "", refreshRecommended: false },
		{ name: "catalog revalidation is pending", selectionMode: "catalog", mode: "", refreshRecommended: true },
	])("does not flag an inactive or unverified model when $name", ({ selectionMode, mode, refreshRecommended }) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		client.setQueryData(["agent-models", "claude-code", ""], {
			agentId: "claude-code", selectionMode, source: "provider", stale: false, refreshRecommended,
			models: [{ id: "glm-5.3-flash", label: "GLM 5.3 Flash" }],
		});
		render(<QueryClientProvider client={client}><ReviewerSelect
			ariaLabel="Reviewer" value="claude-code" model="opus" mode={mode} defaultHarness="codex" onChange={() => undefined}
		/></QueryClientProvider>);
		expect(screen.getByRole("button", { name: "Reviewer" })).not.toHaveAccessibleDescription("opus: not in device catalog");
	});

});
