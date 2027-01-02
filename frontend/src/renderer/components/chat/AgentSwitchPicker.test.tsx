import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import claudeCodeLogo from "../../assets/agents/claude-code.svg";
import codexLogo from "../../assets/agents/codex.svg";
import type { AgentModelCatalog } from "../../hooks/useAgentModelsQuery";
import { forgetLastModels, rememberLastEffort, rememberLastModel } from "../../lib/last-models";
import { useUiStore } from "../../stores/ui-store";
import { agentReadiness, type AgentReadinessSnapshot } from "../../test/agent-readiness-fixtures";
import { AgentModelPicker, autoCompactKind, hasPendingEffortDiff, type AccountChoice, type PendingAgentSwitch, type PickerSource } from "./AgentSwitchPicker";
import { TurnSettingsBar } from "./TurnSettingsBar";

const unavailableGet = vi.hoisted(() => vi.fn());
const readiness = vi.hoisted(() => ({ agents: [] as unknown[] }));
vi.mock("../../lib/host-clients", () => ({ clientForSessionHost: () => ({ GET: unavailableGet }) }));
const ensureReadiness = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useAgentReadinessQuery", () => ({
	useAgentReadinessQuery: () => ({ data: { agents: readiness.agents } }),
	useEnsureAgentReadiness: (options: unknown) => { ensureReadiness(options); return true; },
}));
const hostSettings = vi.hoisted(() => ({ value: undefined as { chatHarnesses: string[] } | undefined }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: hostSettings.value }) }));
const cloudModels = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, baseUrl: "https://cp.test", userId: "user-1", client: { listUserAgentModels: cloudModels } }),
}));
vi.mock("../../hooks/useProviderConnections", () => ({ useProviderConnections: () => ({ data: [], isError: false }) }));
type CatalogFixture = Pick<AgentModelCatalog, "models" | "refreshState" | "warning">;
const catalogOverrides = vi.hoisted(() => new Map<string, () => CatalogFixture | Promise<CatalogFixture>>());
vi.mock("../../hooks/useAgentModelsQuery", async (importOriginal) => ({
	...await importOriginal<typeof import("../../hooks/useAgentModelsQuery")>(),
	agentModelsQueryOptions: (agent: string) => ({
		queryKey: ["agent-models", agent],
		queryFn: async () => catalogOverrides.get(agent)?.() ?? (agent === "droid" ? {
			models: [], refreshState: "error",
			refreshError: "droid failed to start: Cannot find module 'tree-sitter'\n    at Module._resolveFilename",
		} : ({
			models: agent === "codex"
				? [{ id: "gpt-x", label: "GPT X", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" }, { id: "gpt-y", label: "GPT Y", efforts: ["low", "high"], defaultEffort: "high" }]
				: agent === "cursor"
					? ["claude-opus-4-8-high", "claude-opus-4-8-thinking-high"].map((id) => ({ id, label: id }))
					: agent === "agy"
						? [
							{ id: "gemini-3-pro-high", label: "gemini-3-pro-high" },
							{ id: "gemini-3-pro-low", label: "gemini-3-pro-low", unavailableReason: "Needs a newer AGY" },
						]
					: agent === "opencode-v2"
						? [
							{ id: "fireworks/accounts/fireworks/models/kimi", label: "kimi" },
							{ id: "fireworks/accounts/team/models/kimi", label: "team/kimi" },
						]
						: agent === "claude-code"
						? [{ id: "opus", label: "Opus", isDefault: true, efforts: ["high", "xhigh", "max"], defaultEffort: "high" }]
						: [],
		})),
	}),
}));

function open(pending?: PendingAgentSwitch, terminal = false, harness = "claude-code", extra: Partial<PickerSource> = {}, loading = false, loadingModels = false, savedModel?: string, account?: AccountChoice) {
	const onPendingChange = vi.fn();
	const client = new QueryClient();
	const current: PickerSource = {
		models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }],
		modelId: "opus",
		modelLabel: "Opus",
		onPickModel: vi.fn(),
		efforts: [{ value: "high", label: "High" }, { value: "max", label: "Max" }],
		effort: "high",
		onPickEffort: vi.fn(),
		...extra,
	};
	render(
		<QueryClientProvider client={client}>
			<AgentModelPicker
				currentHarness={harness}
				current={current}
				terminal={terminal}
				loading={loading}
				loadingModels={loadingModels}
				savedModel={savedModel}
				agentSwitch={{ projectId: "p", pending, onPendingChange, account }}
			/>
		</QueryClientProvider>,
	);
	return { current, onPendingChange, client };
}

describe("AgentModelPicker", () => {
	beforeEach(() => {
		useUiStore.setState({ developerMode: false });
		unavailableGet.mockReset().mockResolvedValue({ data: { agents: [] }, error: undefined });
		ensureReadiness.mockReset();
		readiness.agents = [];
		catalogOverrides.clear();
		hostSettings.value = undefined;
		window.localStorage.clear();
		forgetLastModels();
	});

	it("lists the running agent's models under the agent rail, with its effort", async () => {
		const user = userEvent.setup();
		const { current } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const rail = screen.getByRole("radiogroup", { name: "Agents" });
		expect(within(rail).getByRole("radio", { name: "Claude Code" })).toHaveAttribute("aria-checked", "true");
		expect(within(rail).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "false");
		expect(screen.getByRole("menuitemradio", { name: /^Opus/ })).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("menuitemradio", { name: /^Sonnet/ })).toHaveAttribute("aria-checked", "false");
		// The agent is the rail's; there is no Agent or Model row to open.
		expect(screen.queryByRole("menuitem", { name: /^Agent/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /^Model/ })).not.toBeInTheDocument();
		// The effort is a row that opens its levels to the side; picking one closes only that side menu.
		await user.click(screen.getByRole("menuitem", { name: /Effort.*High/ }));
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Max" }));
		expect(current.onPickEffort).toHaveBeenCalledExactlyOnceWith("max");
		expect(screen.queryAllByRole("menu")).toHaveLength(1);
		expect(screen.queryByRole("menuitemradio", { name: "Max" })).not.toBeInTheDocument();
	});

	// A routed catalog offers one model through several providers. The New task
	// composer's menu lists the running agent's models, browsed and searched.
	it("names the provider of the running agent's models that share a name", async () => {
		const user = userEvent.setup();
		open(undefined, false, "crush", {
			models: [
				{ id: "deepseek/deepseek-v4-pro", label: "deepseek-v4-pro" },
				{ id: "fireworks/accounts/fireworks/models/deepseek-v4-pro", label: "deepseek-v4-pro" },
				{ id: "venice/only-here", label: "only-here" },
			],
			modelId: "deepseek/deepseek-v4-pro",
			modelLabel: "deepseek-v4-pro",
		});
		const button = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
		expect(button).toHaveTextContent("deepseek-v4-pro (deepseek)");
		await user.click(button);
		const names = () => screen.getAllByRole("menuitemradio").map((row) => row.textContent);
		expect(names()).toEqual([
			expect.stringContaining("deepseek-v4-pro (deepseek)"),
			expect.stringContaining("deepseek-v4-pro (fireworks)"),
			expect.stringMatching(/^only-here(?! \()/),
		]);
		await user.type(screen.getByPlaceholderText("Search agents and models"), "deepseek-v4-pro");
		expect(names()).toEqual([
			expect.stringContaining("deepseek-v4-pro (deepseek)"),
			expect.stringContaining("deepseek-v4-pro (fireworks)"),
		]);
	});

	it("shows the full ID where models that share a name share a provider too", async () => {
		const user = userEvent.setup();
		open(undefined, false, "crush", {
			models: [
				{ id: "fireworks/kimi", label: "kimi" },
				{ id: "fireworks/accounts/fireworks/models/kimi", label: "kimi" },
			],
			modelId: "fireworks/kimi",
			modelLabel: "kimi",
		});
		const button = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
		expect(button).toHaveTextContent("fireworks/kimi");
		await user.click(button);
		expect(screen.getAllByRole("menuitemradio").map((row) => row.textContent)).toEqual([
			expect.stringContaining("fireworks/kimi"),
			expect.stringContaining("fireworks/accounts/fireworks/models/kimi"),
		]);
	});

	// Another agent's names are cut to their last part, so an account's
	// deployment reads the same as the public model it is named after.
	it("tells another agent's deployment apart from the public model", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.type(screen.getByPlaceholderText("Search agents and models"), "kimi");
		expect(await screen.findByText("fireworks/accounts/team/models/kimi")).toBeInTheDocument();
		expect(screen.getByText("fireworks/accounts/fireworks/models/kimi")).toBeInTheDocument();
	});

	it("lists Claude's newest models first and keeps the older releases below them", async () => {
		const user = userEvent.setup();
		open(undefined, false, "claude-code", {
			models: [
				{ id: "claude-opus-4-5-20251101", label: "Opus 4.5" },
				{ id: "claude-opus-5-5", label: "Opus 5.5" },
				{ id: "claude-sonnet-4-5", label: "Sonnet 4.5" },
			],
			modelId: "claude-opus-5-5",
		});
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		// The newest of each family leads, then the release it superseded: the older one costs no
		// height under the row cap, and a scroll or a search still reaches it.
		const labels = screen.getAllByRole("menuitemradio").map((row) => row.textContent);
		expect(labels).toEqual([expect.stringContaining("Opus 5.5"), expect.stringContaining("Sonnet 4.5"), expect.stringContaining("Opus 4.5")]);
	});

	it.each(["Opus", "Sonnet"])("closes the menu after picking model %s", async (model) => {
		const user = userEvent.setup();
		const { current } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.click(screen.getByRole("menuitemradio", { name: new RegExp(`^${model}`) }));
		if (model === "Sonnet") expect(current.onPickModel).toHaveBeenCalledWith("sonnet");
		else expect(current.onPickModel).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryAllByRole("menu")).toHaveLength(0));
	});

	it.each(["local", "cloud"])("holds a deep %s terminal default in place when another row is picked", async (scope) => {
		const user = userEvent.setup();
		const models = Array.from({ length: 110 }, (_, i) => ({ id: `test-${i}`, label: `Model ${i}`, isDefault: i === 105 }));
		catalogOverrides.set("codex", () => ({ models }));
		cloudModels.mockResolvedValue({ source: "worker", models: models.map((m) => ({ id: m.id, displayName: m.label, default: m.isDefault })) });
		function TerminalPicker() {
			const [pending, onPendingChange] = useState<PendingAgentSwitch | undefined>({ harness: "codex" });
			return <AgentModelPicker currentHarness="claude-code" terminal current={{ models: [], modelLabel: "Claude Code", efforts: [] }}
				agentSwitch={{ projectId: "p", cloudOrgId: scope === "cloud" ? "org" : undefined, agents: [{ id: "codex", label: "Codex" }], pending, onPendingChange }} />;
		}
		render(<QueryClientProvider client={new QueryClient()}><TerminalPicker /></QueryClientProvider>);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		const first = await screen.findByRole("menuitemradio", { name: /^Model 105/ });
		expect(first).toHaveAttribute("aria-checked", "true");
		const early = screen.getByRole("menuitemradio", { name: /^Model 0/ });
		await user.click(early);
		expect(early).toHaveAttribute("aria-checked", "true");
		expect(screen.getAllByRole("menuitemradio")[0]).toBe(first);
		const search = screen.getByRole("searchbox");
		await user.type(search, "test-109");
		await user.click(screen.getByRole("menuitemradio", { name: /Model 109/ }));
		await user.clear(search);
		expect(screen.getAllByRole("menuitemradio")[0]).toHaveTextContent("Model 105");
		expect(screen.getByRole("menuitemradio", { name: /^Model 109/ })).toHaveAttribute("aria-checked", "true");
	});

	it("keeps a terminal's menu open after a model is picked for the switch, for its Switch button", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open({ harness: "codex" }, true);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		await user.click(await screen.findByRole("menuitemradio", { name: /^GPT Y/ }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex", model: "gpt-y" }));
		expect(screen.queryAllByRole("menu")).toHaveLength(1);
	});

	it.each([["menuitemcheckbox", "Fast mode"], ["switch", "Thinking"]] as const)("keeps the parent menu open after toggling a %s named %s", async (role, label) => {
		const user = userEvent.setup();
		const onToggle = vi.fn();
		open(undefined, false, "cursor", { fast: false, thinking: false, onToggleFast: onToggle, onToggleThinking: onToggle });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.click(screen.getByRole(role, { name: label }));
		expect(onToggle).toHaveBeenCalledExactlyOnceWith(true);
		expect(screen.queryAllByRole("menu")).toHaveLength(1);
	});

	it("keeps a running Cursor chat's own effort and thinking", async () => {
		const user = userEvent.setup();
		open(undefined, false, "cursor", { thinking: true, onToggleThinking: vi.fn() });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.getByRole("menuitem", { name: /Effort.*High/ })).toBeInTheDocument();
		expect(screen.getByText("Thinking")).toBeInTheDocument();
	});

	it("keeps the settings in place while the agent answers a change", async () => {
		const user = userEvent.setup();
		open(undefined, false, "cursor", { thinking: true, onToggleThinking: vi.fn() }, true);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.queryByText("Loading settings")).not.toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /Effort/ })).toBeInTheDocument();
		expect(screen.getByText("Thinking")).toBeInTheDocument();
	});

	it("shows the settings as loading while the agent has none to show yet", async () => {
		const user = userEvent.setup();
		open(undefined, false, "codex", { efforts: [] }, true);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.getByText("Loading settings")).toBeInTheDocument();
		expect(screen.queryByText("Thinking")).not.toBeInTheDocument();
	});

	it("offers Claude Code's auto-compact window on a chat switch to it", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open({ harness: "claude-code", model: "opus" }, false, "codex");
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.click(screen.getByRole("radio", { name: "1M" }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "claude-code", autoCompactWindow: "1m" }));
	});

	const empty: Partial<PickerSource> = { models: [], modelId: undefined, modelLabel: "Claude Code" };
	const pickerTrigger = () => screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
	const modelsLoading = () => screen.queryByRole("menuitem", { name: "Loading models…" });

	function openPendingCatalog(cloud: boolean, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
		const onPendingChange = vi.fn();
		const picker = (inCloud: boolean) => (
			<QueryClientProvider client={client}>
				<AgentModelPicker currentHarness="claude-code" current={{ models: [], modelLabel: "Claude Code", efforts: [] }}
					agentSwitch={{ projectId: "p", cloudOrgId: inCloud ? "org" : undefined, agents: [{ id: "codex", label: "Codex" }],
						pending: { harness: "codex" }, onPendingChange }} />
			</QueryClientProvider>
		);
		const { rerender } = render(picker(cloud));
		fireEvent.keyDown(pickerTrigger(), { key: "Enter" });
		return { onPendingChange, switchSource: () => rerender(picker(!cloud)) };
	}

	it.each(["local", "cloud"])("recovers a failed %s list without offering a false default during retry", async (scope) => {
		const user = userEvent.setup();
		const retry = Promise.withResolvers<unknown>();
		const cloud = scope === "cloud";
		const load = vi.fn().mockRejectedValueOnce(new Error("Transport failed")).mockReturnValue(retry.promise);
		if (cloud) cloudModels.mockImplementation(load);
		else catalogOverrides.set("codex", load);
		const { onPendingChange } = openPendingCatalog(cloud);
		expect(await screen.findByText("Could not load models.")).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
		await user.click(screen.getByRole("menuitem", { name: "Retry" }));
		expect(modelsLoading()).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
		await user.click(pickerTrigger());
		expect(pickerTrigger()).toHaveAttribute("aria-expanded", "false");
		await user.click(pickerTrigger());
		await waitFor(() => expect(modelsLoading()).toBeInTheDocument());
		expect(load).toHaveBeenCalledTimes(2);
		await act(async () => retry.resolve(cloud
			? { source: "worker", models: [{ id: "x", displayName: "Recovered", default: true }] }
			: { models: [{ id: "x", label: "Recovered", isDefault: true }] }));
		const row = await screen.findByRole("menuitemradio", { name: /Recovered/ });
		expect(row).toHaveAttribute("aria-checked", "true");
		expect(modelsLoading()).not.toBeInTheDocument();
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it.each(["local", "cloud"])("retries an empty failed %s catalog by keyboard, including during search", async (scope) => {
		const user = userEvent.setup();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const cloud = scope === "cloud";
		const failed = { models: [], refreshError: "Discovery failed" };
		const retry = Promise.withResolvers<unknown>();
		const load = vi.fn().mockImplementationOnce(async () => {
			if (cloud) throw new Error("Discovery failed");
			return failed;
		}).mockReturnValueOnce(retry.promise).mockResolvedValue(cloud
			? { source: "worker", models: [{ id: "x", displayName: "Recovered" }] }
			: { models: [{ id: "x", label: "Recovered" }] });
		if (cloud) {
			client.setQueryData(["cloud-agent-models", "https://cp.test", "user-1", "org", "codex", "", ""],
				{ source: "worker", models: [] }, { updatedAt: 1 });
			cloudModels.mockImplementation(load);
		} else catalogOverrides.set("codex", load);
		const { onPendingChange } = openPendingCatalog(cloud, client);
		const button = () => screen.getByRole("menuitem", { name: "Retry" });
		await waitFor(() => expect(button()).not.toHaveAttribute("aria-disabled", "true"));
		expect(screen.queryByRole("menuitemradio")).toBeNull();
		const input = screen.getByRole("searchbox");
		await user.click(input);
		await user.keyboard("{ArrowDown}{ArrowDown}");
		expect(button()).toHaveFocus();
		await user.keyboard("{Enter}");
		await waitFor(() => expect(button()).toHaveAttribute("aria-disabled", "true"));
		fireEvent.click(button());
		expect(load).toHaveBeenCalledTimes(2);
		await act(async () => retry.reject(new Error("Still unavailable")));
		await waitFor(() => expect(button()).not.toHaveAttribute("aria-disabled", "true"));
		await user.type(input, "recover");
		expect(screen.queryByText("No matching models.")).toBeNull();
		await user.keyboard("{ArrowDown}");
		expect(button()).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(await screen.findByRole("menuitemradio", { name: /Recovered/ })).toBeVisible();
		expect(screen.queryByText("Retry")).toBeNull();
		expect(load).toHaveBeenCalledTimes(3);
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it.each(["local", "cloud"])("ignores a late %s retry after switching catalog sources", async (scope) => {
		const user = userEvent.setup();
		const cloud = scope === "cloud";
		const old = Promise.withResolvers<unknown>();
		const load = vi.fn().mockRejectedValueOnce(new Error("Unavailable")).mockReturnValue(old.promise);
		if (cloud) cloudModels.mockImplementation(load);
		else {
			catalogOverrides.set("codex", load);
			cloudModels.mockResolvedValue({ source: "worker", models: [{ id: "new", displayName: "Cloud model" }] });
		}
		const { switchSource, onPendingChange } = openPendingCatalog(cloud);
		await user.click(await screen.findByRole("menuitem", { name: "Retry" }));
		expect(load).toHaveBeenCalledTimes(2);
		switchSource();
		const current = await screen.findByRole("menuitemradio", { name: cloud ? /GPT X/ : /Cloud model/ });
		await act(async () => old.resolve({ source: "worker", models: [{ id: "old", displayName: "Stale", label: "Stale" }] }));
		expect(current).toBeVisible();
		expect(screen.queryByText("Stale")).toBeNull();
		expect(screen.queryByText("Retry")).toBeNull();
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it("drops the open search and retained restart rows when changing environments with the same model ID", async () => {
		const user = userEvent.setup();
		const client = new QueryClient();
		const bar = (scope: string, loading = false) => (
			<QueryClientProvider client={client}>
				<TurnSettingsBar harness="codex" models={loading ? [] : [{ id: "shared", displayName: scope, default: true, efforts: [] }]}
					settings={{ model: "shared" }} permissionsFixed modelsLoading={loading} onChange={vi.fn()}
					agentSwitch={{ projectId: "", cloudOrgId: scope === "Cloud" ? "org" : undefined, agents: [], onPendingChange: vi.fn() }} />
			</QueryClientProvider>
		);
		const { rerender } = render(bar("Local"));
		for (const [from, to] of [["Local", "Cloud"], ["Cloud", "Local"]]) {
			await user.click(pickerTrigger());
			await user.type(screen.getByRole("searchbox"), from);
			rerender(bar(to, true));
			expect(screen.queryByRole("menu")).not.toBeInTheDocument();
			expect(pickerTrigger()).not.toHaveTextContent(from);
			rerender(bar(to));
			expect(pickerTrigger()).toHaveTextContent(to);
		}
	});

	it("shows a disabled model-loading row for an empty refreshing catalog", async () => {
		catalogOverrides.set("claude-code", () => ({ models: [], refreshState: "refreshing" }));
		const user = userEvent.setup();
		const { client } = open(undefined, false, "claude-code", empty);
		await user.click(pickerTrigger());
		await waitFor(() => expect(client.getQueryState(["agent-models", "claude-code"])?.status).toBe("success"));
		expect(modelsLoading()).toHaveAttribute("aria-disabled", "true");
	});

	it("keeps a queued empty catalog loading until the pending agent's models arrive", async () => {
		catalogOverrides.set("codex", () => ({ models: [], refreshState: "queued" }));
		const user = userEvent.setup();
		const { client } = open({ harness: "codex" });
		const queryKey = ["agent-models", "codex"];
		await user.click(pickerTrigger());
		await waitFor(() => expect(client.getQueryState(queryKey)?.status).toBe("success"));
		expect(modelsLoading()).toHaveAttribute("aria-disabled", "true");
		await act(async () => { await client.refetchQueries({ queryKey }); });
		expect(modelsLoading()).toHaveAttribute("aria-disabled", "true");
		catalogOverrides.set("codex", () => ({ models: [{ id: "gpt-x", label: "GPT X" }] }));
		await act(async () => { await client.refetchQueries({ queryKey }); });
		expect(await screen.findByRole("menuitemradio", { name: /^GPT X/ })).toBeInTheDocument();
		expect(modelsLoading()).not.toBeInTheDocument();
	});

	it("shows loading for a pending catalog until it settles empty", async () => {
		const { promise, resolve } = Promise.withResolvers<CatalogFixture>();
		catalogOverrides.set("claude-code", () => promise);
		const user = userEvent.setup();
		open(undefined, false, "claude-code", empty);
		await user.click(pickerTrigger());
		expect(modelsLoading()).toBeInTheDocument();
		await act(async () => { resolve({ models: [] }); });
		await waitFor(() => expect(modelsLoading()).not.toBeInTheDocument());
	});

	it("shows loading while the running agent restarts even after its catalog settles empty", async () => {
		catalogOverrides.set("claude-code", () => ({ models: [] }));
		const user = userEvent.setup();
		const { client } = open(undefined, false, "claude-code", empty, false, true);
		await user.click(pickerTrigger());
		await waitFor(() => expect(client.getQueryState(["agent-models", "claude-code"])?.status).toBe("success"));
		expect(modelsLoading()).toBeInTheDocument();
	});

	it("does not show the running agent's restart on a pending agent with a settled empty catalog", async () => {
		catalogOverrides.set("codex", () => ({ models: [] }));
		const user = userEvent.setup();
		const { client } = open({ harness: "codex" }, false, "claude-code", empty, false, true);
		await user.click(pickerTrigger());
		await waitFor(() => expect(client.getQueryState(["agent-models", "codex"])?.status).toBe("success"));
		await waitFor(() => expect(modelsLoading()).not.toBeInTheDocument());
	});

	it("shows only loading settings while both models and settings are loading", async () => {
		catalogOverrides.set("claude-code", () => ({ models: [], refreshState: "refreshing" }));
		const user = userEvent.setup();
		const { client } = open(undefined, false, "claude-code", { ...empty, efforts: [] }, true, true);
		await user.click(pickerTrigger());
		await waitFor(() => expect(client.getQueryState(["agent-models", "claude-code"])?.status).toBe("success"));
		expect(screen.getByText("Loading settings")).toBeInTheDocument();
		expect(modelsLoading()).not.toBeInTheDocument();
	});

	it("shows a catalog warning instead of loading while the catalog is refreshing", async () => {
		catalogOverrides.set("claude-code", () => ({ models: [], refreshState: "refreshing", warning: "Not configured" }));
		const user = userEvent.setup();
		open(undefined, false, "claude-code", empty);
		await user.click(pickerTrigger());
		expect(await screen.findByText(/Couldn't load Claude Code's models: Not configured/)).toBeInTheDocument();
		expect(modelsLoading()).not.toBeInTheDocument();
	});

	it("keeps listed models visible without a loading row on background refresh", async () => {
		catalogOverrides.set("claude-code", () => ({ models: [], refreshState: "refreshing" }));
		const user = userEvent.setup();
		const { client } = open();
		await user.click(pickerTrigger());
		await waitFor(() => expect(client.getQueryState(["agent-models", "claude-code"])?.status).toBe("success"));
		expect(screen.getByRole("menuitemradio", { name: /^Opus/ })).toBeInTheDocument();
		expect(modelsLoading()).not.toBeInTheDocument();
	});

	it("names no model while the agent starts again", () => {
		open(undefined, false, "claude-code", {}, false, true);
		expect(screen.getByRole("button", { name: /Agent, model and reasoning effort/ })).toHaveTextContent("Loading models…");
	});

	it("names the saved model instead of loading when the agent's list knows it", async () => {
		open(undefined, false, "codex", { modelLabel: "Codex" }, false, true, "gpt-x");
		const trigger = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
		expect(await screen.findByText("GPT X")).toBeInTheDocument();
		expect(trigger).not.toHaveTextContent("Loading models…");
	});

	it("names the agent's default model while loading a chat that saved none", async () => {
		open(undefined, false, "codex", { modelLabel: "Codex" }, false, true);
		expect(await screen.findByText("GPT X")).toBeInTheDocument();
	});

	it("names the saved model and effort while the chat is still being read", () => {
		const client = new QueryClient();
		client.setQueryData(["agent-models", "claude-code"], { models: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6" }] });
		render(
			<QueryClientProvider client={client}>
				<TurnSettingsBar harness="claude-code" models={[]} settings={{ model: "claude-opus-5-6", reasoningEffort: "high" }} disabled onChange={vi.fn()}
					agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }} />
			</QueryClientProvider>,
		);
		expect(pickerTrigger()).toHaveTextContent("Opus 5.6High");
	});

	it("lists the agent's models while it starts, checked on the saved one, until it reports its own", async () => {
		const user = userEvent.setup();
		const { current } = open(undefined, false, "codex", { models: [], modelId: undefined, modelLabel: "Codex" }, false, true, "gpt-x");
		await screen.findByText("GPT X");
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const row = await screen.findByRole("menuitemradio", { name: /GPT X/ });
		expect(row).toHaveAttribute("aria-checked", "true");
		expect(row).toHaveAttribute("aria-disabled", "true");
		expect(current.onPickModel).not.toHaveBeenCalled();
	});

	it("lists the chat's model first", async () => {
		const user = userEvent.setup();
		open(undefined, false, "claude-code", { modelId: "sonnet", modelLabel: "Sonnet" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const labels = screen.getAllByRole("menuitemradio").map((row) => row.textContent);
		expect(labels).toEqual([expect.stringContaining("Sonnet"), expect.stringContaining("Opus")]);
	});

	it("has no favourite stars", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.queryByRole("button", { name: /favourites/i })).not.toBeInTheDocument();
	});

	it("remembers a picked model for that agent in every chat", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		fireEvent.click(screen.getByRole("menuitemradio", { name: /^Sonnet/ }));
		expect(JSON.parse(window.localStorage.getItem("ao.chat.lastModels") ?? "{}")).toEqual({ "claude-code": "sonnet" });
	});

	it("remembers a picked effort for that agent in every chat", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.click(screen.getByRole("menuitem", { name: /Effort.*High/ }));
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Max" }));
		expect(JSON.parse(window.localStorage.getItem("ao.chat.lastEfforts") ?? "{}")).toEqual({ "claude-code": "max" });
	});

	it("starts a switch to another agent on the model and effort last picked for it", async () => {
		const user = userEvent.setup();
		rememberLastModel("codex", "gpt-y");
		rememberLastEffort("codex", "low");
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		// Codex's list is loaded once the search finds its models.
		const search = screen.getByPlaceholderText("Search agents and models");
		await user.type(search, "gpt");
		await screen.findByRole("menuitemradio", { name: /GPT Y.*Codex/ });
		await user.clear(search);
		await user.click(screen.getByRole("radio", { name: "Codex" }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex", model: "gpt-y", effort: "low" }));
	});

	it("keeps the effort last picked for the pending agent when another of its models is picked", async () => {
		const user = userEvent.setup();
		rememberLastEffort("codex", "low");
		const { onPendingChange } = open({ harness: "codex", model: "gpt-x", effort: "low", approvalMode: "bypass-permissions" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		fireEvent.click(await screen.findByRole("menuitemradio", { name: /^GPT Y/ }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({
			harness: "codex", model: "gpt-y", effort: "low", approvalMode: "bypass-permissions",
		}));
	});

	it("starts a switch to Cursor on the variant last picked by its own id", async () => {
		const user = userEvent.setup();
		// A running Cursor chat lists its variants as they are, so its pick is a variant id.
		rememberLastModel("cursor", "claude-opus-4-8-thinking-high");
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const search = screen.getByPlaceholderText("Search agents and models");
		await user.type(search, "opus");
		await screen.findByRole("menuitemradio", { name: /Cursor$/ });
		await user.clear(search);
		await user.click(screen.getByRole("radio", { name: "Cursor" }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "cursor", model: "claude-opus-4-8-thinking-high", thinking: true }));
	});

	it("offers DeepSeek Harness's JSON-array model IDs when switching to it", async () => {
		const user = userEvent.setup();
		catalogOverrides.set("deepseek-harness", () => ({
			models: [
				{ id: '["deepseek-official","deepseek-v4-flash"]', label: "DeepSeek V4 Flash", provider: "deepseek-official", isDefault: true },
				{ id: '["command-code-goat-openai","deepseek/deepseek-v4.1-flash-fast"]', label: "DeepSeek V4.1 Flash Fast", provider: "command-code-goat-openai" },
				{ id: '["deepseek-official","deepseek v4 spaced"]', label: "Spaced model name", provider: "deepseek-official" },
				{ id: '["deepseek-official", "deepseek-v4-flash"]', label: "Spaced JSON", provider: "deepseek-official" },
			],
		}));
		const { onPendingChange } = open({ harness: "deepseek-harness" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(await screen.findByRole("menuitemradio", { name: /DeepSeek V4 Flash/ })).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: /Spaced/ })).not.toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: /DeepSeek V4\.1 Flash Fast/ }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({
			harness: "deepseek-harness",
			model: '["command-code-goat-openai","deepseek/deepseek-v4.1-flash-fast"]',
			modelLabel: "DeepSeek V4.1 Flash Fast",
		}));
	});

	it("names DeepSeek Harness models shared across providers by their route", async () => {
		const user = userEvent.setup();
		catalogOverrides.set("deepseek-harness", () => ({
			models: [
				{ id: '["route-one","deepseek/deepseek-v4.1-flash-fast"]', label: "DeepSeek V4.1 Flash Fast", provider: "route-one" },
				{ id: '["route-two","deepseek/deepseek-v4.1-flash-fast"]', label: "DeepSeek V4.1 Flash Fast", provider: "route-two" },
				{ id: '["deepseek-account","deepseek-v4-pro"]', label: "DeepSeek-V4-Pro", provider: "deepseek-account" },
				{ id: '["deepseek-official","deepseek-v4-pro"]', label: "DeepSeek-V4-Pro", provider: "deepseek-official" },
			],
		}));
		const { onPendingChange } = open({ harness: "deepseek-harness" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(await screen.findByRole("menuitemradio", { name: "DeepSeek V4.1 Flash Fast (route-one)" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "DeepSeek V4.1 Flash Fast (route-two)" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "DeepSeek-V4-Pro (deepseek-account)" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "DeepSeek-V4-Pro (deepseek-official)" })).toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: "DeepSeek V4.1 Flash Fast (route-two)" }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({
			harness: "deepseek-harness",
			model: '["route-two","deepseek/deepseek-v4.1-flash-fast"]',
			modelLabel: "DeepSeek V4.1 Flash Fast (route-two)",
		}));
	});

	it("starts a switch on the agent's defaults when its remembered variant cannot run now", async () => {
		const user = userEvent.setup();
		rememberLastModel("agy", "gemini-3-pro-low");
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const search = screen.getByPlaceholderText("Search agents and models");
		await user.type(search, "gemini");
		await screen.findByRole("menuitemradio", { name: /AGY$/ });
		await user.clear(search);
		await user.click(screen.getByRole("radio", { name: "AGY" }));
		expect(onPendingChange).toHaveBeenCalledWith({ harness: "agy" });
	});

	it("starts a switch on the agent's defaults when its remembered model is no longer offered", async () => {
		const user = userEvent.setup();
		rememberLastModel("codex", "gpt-gone");
		// Codex's default model offers this effort, but it was picked with the model that is gone.
		rememberLastEffort("codex", "low");
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const search = screen.getByPlaceholderText("Search agents and models");
		await user.type(search, "gpt");
		await screen.findByRole("menuitemradio", { name: /GPT X.*Codex/ });
		await user.clear(search);
		await user.click(screen.getByRole("radio", { name: "Codex" }));
		expect(onPendingChange).toHaveBeenCalledWith({ harness: "codex" });
	});

	it("lists the model last picked for another agent first when it is picked on the rail", async () => {
		const user = userEvent.setup();
		rememberLastModel("codex", "gpt-y");
		open({ harness: "codex" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await screen.findByRole("menuitemradio", { name: /^GPT Y/ });
		expect(screen.getAllByRole("menuitemradio").map((row) => row.textContent)).toEqual([expect.stringContaining("GPT Y"), expect.stringContaining("GPT X")]);
	});

	it("puts the first model above the group headings and keeps the others' headings", async () => {
		const user = userEvent.setup();
		open(undefined, false, "opencode-v2", {
			models: [{ id: "a/one", label: "One", group: "Alpha" }, { id: "a/two", label: "Two", group: "Alpha" }, { id: "b/three", label: "Three", group: "Beta" }],
			modelId: "b/three",
			modelLabel: "Three",
		});
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const menu = screen.getAllByRole("menu")[0];
		// Model rows and group headings, in the order they are drawn.
		const order = [...menu.querySelectorAll("*")]
			.filter((node) => node.getAttribute("role") === "menuitemradio" || (node.children.length === 0 && ["Alpha", "Beta"].includes(node.textContent ?? "")))
			.map((node) => node.textContent?.trim().split(/\s/)[0]);
		expect(order).toEqual(["Three", "Alpha", "One", "Two"]);
	});

	it.each([
		{
			name: "does not split the lead model's group in a multi-vendor list",
			harness: "agy",
			current: {
				models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }, { id: "gemini-4-carbon", label: "Gemini 4 Carbon" }, { id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
				modelId: "gemini-4-neon", modelLabel: "Gemini 4 Neon", efforts: [{ value: "high", label: "High" }], effort: "high",
			},
			headings: ["Google", "Anthropic"],
			want: ["Gemini 4 Neon", "Gemini 4 Carbon", "Anthropic", "Claude Opus 5.5"],
		},
		{
			name: "omits the heading for a single-maker list with no lead model",
			harness: "agy",
			current: {
				models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }, { id: "gemini-helium", label: "Gemini Helium" }],
				modelId: undefined, modelLabel: "AGY", efforts: [{ value: "high", label: "High" }], effort: "high",
			},
			headings: ["Google"],
			want: ["Gemini 4 Hydrogen", "Gemini Helium"],
		},
		{
			name: "keeps the heading when grouped models follow ungrouped models",
			harness: "kimi",
			current: {
				models: [{ id: "kimi-native", label: "Kimi Native" }, { id: "moonshot/k2", label: "K2", group: "Moonshot" }],
				modelId: undefined, modelLabel: "Kimi",
			},
			headings: ["Moonshot"],
			want: ["Kimi Native", "Moonshot", "K2"],
		},
	])("$name", async ({ harness, current, headings, want }) => {
		const user = userEvent.setup();
		open(undefined, false, harness, current);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const menu = screen.getAllByRole("menu")[0];
		const order = [...menu.querySelectorAll("*")]
			.filter((node) => node.getAttribute("role") === "menuitemradio" || (node.children.length === 0 && headings.includes(node.textContent ?? "")))
			.map((node) => node.textContent?.trim());
		expect(order).toEqual(want);
	});

	it("holds another agent as pending when its logo is picked, keeping the menu open", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.click(screen.getByRole("radio", { name: "Codex" }));
		expect(onPendingChange).toHaveBeenCalledWith({ harness: "codex" });
		expect(screen.queryAllByRole("menu")).toHaveLength(1);
	});

	it("keeps the rail in one order whichever agent runs, so a pick never moves a logo", async () => {
		const user = userEvent.setup();
		open(undefined, false, "codex", { modelLabel: "Codex" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const names = within(screen.getByRole("radiogroup", { name: "Agents" })).getAllByRole("radio").map((radio) => radio.getAttribute("aria-label"));
		expect(names.slice(0, 2)).toEqual(["Claude Code", "Codex"]);
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
	});

	it("goes on from the rail to the settings rows when the agent lists no models", async () => {
		const user = userEvent.setup();
		open(undefined, false, "claude-code", { models: [], modelId: undefined });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		act(() => screen.getByRole("radio", { name: "Claude Code" }).focus());
		await user.keyboard("{ArrowDown}");
		expect(screen.getByRole("menuitem", { name: /Effort/ })).toHaveFocus();
		await user.keyboard("{ArrowUp}");
		expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveFocus();
		await user.keyboard("{ArrowDown}");
		await user.keyboard("{Shift>}{Tab}{/Shift}");
		expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveFocus();
	});

	it("skips an unavailable first model when going from the rail into the list", async () => {
		const user = userEvent.setup();
		// Codex keeps its list in the order given, so the unavailable model stays first.
		open(undefined, false, "codex", {
			models: [{ id: "old", label: "Old", unavailableReason: "Needs a newer Codex" }, { id: "sonnet", label: "Sonnet" }],
			modelId: undefined,
			modelLabel: "Codex",
		});
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		act(() => screen.getByRole("radio", { name: "Codex" }).focus());
		await user.keyboard("{ArrowDown}");
		expect(screen.getByRole("menuitemradio", { name: /^Sonnet/ })).toHaveFocus();
	});

	it("goes back to the running agent when its logo is picked", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open({ harness: "codex" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
		await user.click(screen.getByRole("radio", { name: "Claude Code" }));
		expect(onPendingChange).toHaveBeenCalledWith(undefined);
	});

	it("shows the agent's logo on a chat picker and on the rail (#8129)", async () => {
		const user = userEvent.setup();
		open();
		const trigger = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
		expect(trigger.querySelector('img[aria-hidden="true"]')).toBeInTheDocument();
		await user.click(trigger);
		const codex = screen.getByRole("radio", { name: "Codex" });
		expect(codex.querySelector("img")).toHaveAttribute("src", codexLogo);
		// A logo only; its name is the tooltip and the accessible name.
		expect(codex.textContent).toBe("");
	});

	it("moves along the rail with the arrow keys, choosing as it goes, then into and out of the models", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const claude = screen.getByRole("radio", { name: "Claude Code" });
		expect(claude).toHaveAttribute("tabindex", "0");
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("tabindex", "-1");
		act(() => claude.focus());
		await user.keyboard("{ArrowRight}");
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveFocus();
		expect(onPendingChange).toHaveBeenCalledWith({ harness: "codex" });
		await user.keyboard("{ArrowDown}");
		expect(screen.getByRole("menuitemradio", { name: /^Opus/ })).toHaveFocus();
		await user.keyboard("{ArrowUp}");
		expect(claude).toHaveFocus();
		await user.keyboard("{ArrowUp}");
		expect(screen.getByPlaceholderText("Search agents and models")).toHaveFocus();
		await user.keyboard("{ArrowDown}");
		expect(claude).toHaveFocus();
		await user.keyboard("{Tab}");
		expect(screen.getByRole("menuitemradio", { name: /^Opus/ })).toHaveFocus();
	});

	it("switches agents with Left and Right while focused on the model list, keeping focus in the list and wrapping without hitting the gear", async () => {
		const user = userEvent.setup();
		hostSettings.value = { chatHarnesses: ["claude-code", "codex", "agy"] };
		function StatefulPicker() {
			const [pending, setPending] = useState<PendingAgentSwitch | undefined>(undefined);
			return (
				<QueryClientProvider client={new QueryClient()}>
					<AgentModelPicker
						currentHarness="claude-code"
						current={{
							models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }],
							modelId: "opus",
							modelLabel: "Opus",
							onPickModel: vi.fn(),
							efforts: [{ value: "high", label: "High" }, { value: "max", label: "Max" }],
							effort: "high",
							onPickEffort: vi.fn(),
						}}
						agentSwitch={{ projectId: "p", pending, onPendingChange: setPending }}
					/>
				</QueryClientProvider>
			);
		}
		render(<StatefulPicker />);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		// Wait for other agents' catalogs to load so Codex and AGY list their models immediately.
		const opus = screen.getByRole("menuitemradio", { name: /^Opus/ });
		act(() => opus.focus());

		// Right from Claude Code's model list switches to Codex and focuses Codex's model list.
		await user.keyboard("{ArrowRight}");
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
		const gptX = await screen.findByRole("menuitemradio", { name: /^GPT X/ });
		expect(gptX).toHaveFocus();

		// Right again switches to AGY and focuses AGY's model list.
		await user.keyboard("{ArrowRight}");
		expect(screen.getByRole("radio", { name: "AGY" })).toHaveAttribute("aria-checked", "true");
		expect(await screen.findByRole("menuitemradio", { name: /Gemini 3 Pro/ })).toHaveFocus();

		// Right from the last agent wraps back to Claude Code (skipping the Manage agents gear).
		await user.keyboard("{ArrowRight}");
		expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("menuitemradio", { name: /^Opus/ })).toHaveFocus();

		// Left from the first agent wraps to the last agent (AGY).
		await user.keyboard("{ArrowLeft}");
		expect(screen.getByRole("radio", { name: "AGY" })).toHaveAttribute("aria-checked", "true");
		expect(await screen.findByRole("menuitemradio", { name: /Gemini 3 Pro/ })).toHaveFocus();
	});

	it("switches agents with Left and Right immediately after opening the picker and from an empty search box", async () => {
		const user = userEvent.setup();
		hostSettings.value = { chatHarnesses: ["claude-code", "codex", "agy"] };
		function StatefulPicker() {
			const [pending, setPending] = useState<PendingAgentSwitch | undefined>(undefined);
			return (
				<QueryClientProvider client={new QueryClient()}>
					<AgentModelPicker
						currentHarness="claude-code"
						current={{
							models: [{ id: "opus", label: "Opus" }],
							modelId: "opus",
							modelLabel: "Opus",
							onPickModel: vi.fn(),
							efforts: [],
							onPickEffort: vi.fn(),
						}}
						agentSwitch={{ projectId: "p", pending, onPendingChange: setPending }}
					/>
				</QueryClientProvider>
			);
		}
		render(<StatefulPicker />);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		// Right immediately after opening (without arrowing down first) switches from Claude Code to Codex.
		await user.keyboard("{ArrowRight}");
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
		await user.keyboard("{ArrowLeft}");
		expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveAttribute("aria-checked", "true");

		// When the search input is focused and empty, Right/Left also switches agents.
		const search = screen.getByPlaceholderText("Search agents and models");
		act(() => search.focus());
		await user.keyboard("{ArrowRight}");
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
		expect(search).toHaveFocus();

		// Once text is typed into search, Left/Right moves the caret instead of switching agents.
		await user.type(search, "gpt");
		await user.keyboard("{ArrowLeft}");
		await user.clear(search);
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
	});

	it("does not switch agents on Left/Right while searching or when focused on the footer's Effort submenu", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));

		// On the footer's Effort submenu trigger, ArrowRight opens the submenu instead of switching agents.
		const effort = screen.getByRole("menuitem", { name: /Effort.*High/ });
		act(() => effort.focus());
		await user.keyboard("{ArrowRight}");
		expect(await screen.findByRole("menuitemradio", { name: "Max" })).toBeInTheDocument();
		expect(onPendingChange).not.toHaveBeenCalled();

		// Close submenu with ArrowLeft, then search and focus a search result row.
		await user.keyboard("{ArrowLeft}");
		const search = screen.getByPlaceholderText("Search agents and models");
		await user.type(search, "opus");
		const match = screen.getByRole("menuitemradio", { name: /^Opus.*Claude Code/ });
		act(() => match.focus());
		await user.keyboard("{ArrowRight}");
		await user.keyboard("{ArrowLeft}");
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it("does not switch agents on Left/Right from the model list while switching is disabled", async () => {
		const user = userEvent.setup();
		const onPendingChange = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="claude-code"
					current={{ models: [{ id: "opus", label: "Opus" }], modelId: "opus", modelLabel: "Opus", onPickModel: vi.fn(), efforts: [], onPickEffort: vi.fn() }}
					agentSwitch={{ projectId: "p", disabled: true, onPendingChange }}
				/>
			</QueryClientProvider>,
		);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const opus = screen.getByRole("menuitemradio", { name: /^Opus/ });
		act(() => opus.focus());
		await user.keyboard("{ArrowRight}");
		expect(onPendingChange).not.toHaveBeenCalled();
		expect(opus).toHaveFocus();
	});

	it("falls back focus to the agent rail when stepping onto an agent with no selectable models", async () => {
		const user = userEvent.setup();
		function StatefulTerminalPicker() {
			const [pending, setPending] = useState<PendingAgentSwitch | undefined>({ harness: "codex" });
			return (
				<QueryClientProvider client={new QueryClient()}>
					<AgentModelPicker
						currentHarness="claude-code"
						terminal
						current={{ models: [], modelId: undefined, modelLabel: "Claude Code", onPickModel: undefined, efforts: [], onPickEffort: undefined }}
						agentSwitch={{ projectId: "p", pending, onPendingChange: setPending }}
					/>
				</QueryClientProvider>
			);
		}
		render(<StatefulTerminalPicker />);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		const gptX = await screen.findByRole("menuitemradio", { name: /^GPT X/ });
		act(() => gptX.focus());
		// Left from Codex goes to Claude Code (the running terminal agent, which lists no models).
		await user.keyboard("{ArrowLeft}");
		const claude = screen.getByRole("radio", { name: "Claude Code" });
		expect(claude).toHaveAttribute("aria-checked", "true");
		// Focus lands on Claude Code's rail button so Right can continue cycling.
		expect(claude).toHaveFocus();
		await user.keyboard("{ArrowRight}");
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
	});

	it("shows the pending agent's logo on the chat picker", () => {
		open({ harness: "codex" });
		const trigger = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
		expect(trigger.querySelector("img")).toHaveAttribute("src", codexLogo);
		expect(trigger.querySelector("img")).not.toHaveAttribute("src", claudeCodeLogo);
	});

	it("groups search matches under each agent's logo and name, the chosen agent first", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.type(screen.getByPlaceholderText("Search agents and models"), "o");
		await screen.findByRole("menuitemradio", { name: /^GPT X.*Codex/ });
		const row = screen.getByRole("menuitemradio", { name: /^Opus.*Claude Code/ });
		expect(row.querySelector("img")).not.toBeInTheDocument();
		const headings = screen.getAllByText(/^(Claude Code|Codex)$/);
		expect(headings.map((heading) => heading.textContent)).toEqual(["Claude Code", "Codex"]);
		expect(headings[1].querySelector("img")).toHaveAttribute("src", codexLogo);
		// Typing never changes the agent.
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it("hides the agent rail while searching, and brings it back once the search is cleared", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const search = screen.getByPlaceholderText("Search agents and models");
		await user.type(search, "gpt");
		expect(screen.queryByRole("radiogroup", { name: "Agents" })).not.toBeInTheDocument();
		await user.clear(search);
		expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveAttribute("aria-checked", "true");
	});

	it("hides a chat agent whose chat adapter is missing", async () => {
		unavailableGet.mockResolvedValue({ data: { agents: [{ agent: "pi", reason: "pi-acp is not installed" }] }, error: undefined });
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(unavailableGet).toHaveBeenCalledWith("/api/v1/agents/chat/unavailable", expect.anything());
		await vi.waitFor(() => expect(screen.queryByRole("radio", { name: /^Pi/ })).not.toBeInTheDocument());
	});

	it("offers Antigravity as a chat switch target, checking its chat adapter (#7640)", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(unavailableGet).toHaveBeenCalledWith("/api/v1/agents/chat/unavailable", {
			params: { query: { agents: expect.stringMatching(/(^|,)agy(,|$)/) } },
		});
		await user.click(within(screen.getByRole("radiogroup", { name: "Agents" })).getByRole("radio", { name: "AGY" }));
		expect(onPendingChange).toHaveBeenCalledWith({ harness: "agy" });
	});

	it("still offers Antigravity on a terminal switch", async () => {
		const user = userEvent.setup();
		open(undefined, true);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		const names = within(screen.getByRole("radiogroup", { name: "Agents" })).getAllByRole("radio").map((radio) => radio.getAttribute("aria-label"));
		expect(names.filter((name) => name === "AGY")).toHaveLength(1);
	});

	it("offers every agent the host has a Chat driver for, and checks each one's chat adapter", async () => {
		hostSettings.value = { chatHarnesses: ["claude-code", "codex", "grok", "agy", "hermes"] };
		unavailableGet.mockResolvedValue({ data: { agents: [{ agent: "hermes", reason: "hermes-acp is not installed" }] }, error: undefined });
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(unavailableGet).toHaveBeenCalledWith("/api/v1/agents/chat/unavailable", { params: { query: { agents: "claude-code,codex,agy,grok,hermes" } } });
		const rail = within(screen.getByRole("radiogroup", { name: "Agents" }));
		await vi.waitFor(() => expect(rail.queryByRole("radio", { name: /^Hermes/ })).not.toBeInTheDocument());
		expect(rail.getAllByRole("radio").map((radio) => radio.getAttribute("aria-label") ?? radio.textContent))
			.toEqual(["Claude Code", "Codex", "AGY", "Grok"]);
	});

	it("checks the agents it has not checked yet when the menu opens", async () => {
		hostSettings.value = { chatHarnesses: ["claude-code", "codex", "kimi"] };
		readiness.agents = [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("codex", "Codex"),
			agentReadiness("kimi", "Kimi", { authentication: "unknown" }),
		] satisfies AgentReadinessSnapshot[];
		const user = userEvent.setup();
		open();
		expect(ensureReadiness).toHaveBeenLastCalledWith(expect.objectContaining({ agentIds: ["kimi"], enabled: false }));
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(ensureReadiness).toHaveBeenLastCalledWith(expect.objectContaining({ agentIds: ["kimi"], enabled: true }));
	});

	it("hides agents that are not installed or signed in", async () => {
		readiness.agents = [
			agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
			agentReadiness("cursor", "Cursor", { installation: "not_installed" }),
			agentReadiness("kimi", "Kimi", { installation: "not_installed" }),
		] satisfies AgentReadinessSnapshot[];
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const rail = within(screen.getByRole("radiogroup", { name: "Agents" }));
		// Not there at all, under any name, rather than there without a reason.
		expect(rail.queryByRole("radio", { name: /^Codex/ })).not.toBeInTheDocument();
		expect(rail.queryByRole("radio", { name: /^Cursor/ })).not.toBeInTheDocument();
		expect(rail.getAllByRole("radio")[0]).toHaveAccessibleName("Claude Code");
		// Usable agents stay: only the unusable ones are left out.
		expect(rail.getByRole("radio", { name: "OpenCode" })).not.toHaveAttribute("aria-disabled");
		// Search still finds them by name, each with the step it is missing, and opens its setup.
		const original = useUiStore.getState().openGlobalSettings;
		const openGlobalSettings = vi.fn();
		useUiStore.setState({ openGlobalSettings });
		onTestFinished(() => useUiStore.setState({ openGlobalSettings: original }));
		const search = screen.getByPlaceholderText("Search agents and models");
		await user.type(search, "codex");
		expect(screen.getByRole("menuitem", { name: /^Codex.*Not signed in.*Sign in$/ })).toBeInTheDocument();
		expect(screen.queryByText("No matching models.")).not.toBeInTheDocument();
		await user.clear(search);
		// A query that is the agent's name puts it above the models other agents list under that name.
		await user.type(search, "kimi");
		const models = await screen.findAllByRole("menuitemradio", { name: /kimi/ });
		const named = screen.getByRole("menuitem", { name: /^Kimi.*Not installed.*Install$/ });
		expect(named.compareDocumentPosition(models[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		await user.clear(search);
		await user.type(search, "cursor");
		await user.click(screen.getByRole("menuitem", { name: /^Cursor.*Not installed.*Install$/ }));
		await waitFor(() => expect(openGlobalSettings).toHaveBeenCalledWith("harness", expect.objectContaining({ focusAgentId: "cursor" })));
	});

	it("keeps a pending agent that stops being usable on the rail, dimmed, with none of its models pickable", async () => {
		readiness.agents = [agentReadiness("codex", "Codex", { authentication: "unauthorized" })] satisfies AgentReadinessSnapshot[];
		const user = userEvent.setup();
		open({ harness: "codex" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const codex = screen.getByRole("radio", { name: "Codex · Not signed in" });
		expect(codex).toHaveAttribute("aria-checked", "true");
		expect(codex).toHaveAttribute("aria-disabled", "true");
		expect(await screen.findByRole("menuitemradio", { name: /^GPT X/ })).toHaveAttribute("data-disabled");
	});

	it("searches every agent's models and picks one with its agent", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.type(screen.getByPlaceholderText("Search agents and models"), "gpt");
		await user.click(await screen.findByRole("menuitemradio", { name: /GPT X.*Codex/ }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex", model: "gpt-x" }));
	});

	describe.each(["local", "cloud"])("%s exact model search", (scope) => {
		const composed = "synthetic/caf\u00e9-pro";
		const decomposed = "synthetic/cafe\u0301-pro";

		async function search(ids: string[], query: string, disabled: string[] = []) {
			const user = userEvent.setup();
			const onPickModel = vi.fn();
			const models = ids.map((id) => ({ id, label: "Twins", unavailableReason: disabled.includes(id) ? "Unavailable" : undefined }));
			if (scope === "cloud") cloudModels.mockResolvedValue({ source: "worker", models: models.map(({ id, label }) => ({ id, displayName: label })) });
			render(
				<QueryClientProvider client={new QueryClient()}>
					<AgentModelPicker currentHarness="codex" terminal={false}
						current={{ models, modelLabel: "Base", onPickModel, efforts: [] }}
						agentSwitch={{ projectId: "", cloudOrgId: scope === "cloud" ? "org" : undefined, agents: [], onPendingChange: vi.fn() }} />
				</QueryClientProvider>,
			);
			await user.click(pickerTrigger());
			const input = screen.getByRole("searchbox");
			await user.click(input);
			await user.paste(query);
			const rows = screen.getAllByRole("menuitemradio");
			expect(rows).toHaveLength(ids.length);
			rows.forEach((row, i) => expect(row).toHaveTextContent(ids[i]));
			return { user, onPickModel, input, rows };
		}

		it("keeps every agent offering the same raw ID selectable as catalogs load", async () => {
			const user = userEvent.setup();
			const onPendingChange = vi.fn();
			const onPickModel = vi.fn();
			const models = [{ id: "gpt-x", label: "GPT X" }];
			if (scope === "cloud") cloudModels.mockResolvedValue({ source: "worker", models: [{ id: "gpt-x", displayName: "GPT X" }] });
			render(
				<QueryClientProvider client={new QueryClient()}>
					<AgentModelPicker currentHarness="pi" terminal={false}
						current={{ models, modelLabel: "GPT X", onPickModel, efforts: [] }}
						agentSwitch={{ projectId: "p", cloudOrgId: scope === "cloud" ? "org" : undefined, agents: [{ id: "codex", label: "Codex" }], onPendingChange }} />
				</QueryClientProvider>,
			);
			await user.click(pickerTrigger());
			await user.type(screen.getByRole("searchbox"), "gpt-x");
			const codex = await screen.findByRole("menuitemradio", { name: /GPT X.*Codex/ });
			expect(screen.getByRole("menuitemradio", { name: /GPT X.*Pi/ })).toBeVisible();
			await user.click(codex);
			expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex", model: "gpt-x" }));
			expect(onPickModel).not.toHaveBeenCalled();
		});

		it.each([[composed, decomposed], [decomposed, composed]])("prefers the exact ID over an equivalent first result %s", async (first, exact) => {
			const { user, input, rows, onPickModel } = await search([first, exact], first);
			expect(input).toHaveAttribute("aria-activedescendant", rows[0].id);
			fireEvent.change(input, { target: { value: exact } });
			expect(input).toHaveAttribute("aria-activedescendant", rows[1].id);
			await user.keyboard("{Enter}");
			expect(onPickModel).toHaveBeenCalledExactlyOnceWith(exact);
		});

		it("honors explicit navigation to the other equivalent result", async () => {
			const { user, rows, onPickModel } = await search([composed, decomposed], decomposed);
			await user.keyboard("{ArrowDown}");
			expect(rows[0]).toHaveFocus();
			await user.keyboard("{Enter}");
			expect(onPickModel).toHaveBeenCalledExactlyOnceWith(composed);
		});

		it("skips a disabled exact ID and keeps the available equivalent selectable", async () => {
			const { user, input, rows, onPickModel } = await search([composed, decomposed], composed, [composed]);
			expect(input).toHaveAttribute("aria-activedescendant", rows[1].id);
			await user.keyboard("{Enter}");
			expect(onPickModel).toHaveBeenCalledExactlyOnceWith(decomposed);
		});
	});

	it("picks the running agent's searched model without a switch", async () => {
		const user = userEvent.setup();
		const { current, onPendingChange } = open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.type(screen.getByPlaceholderText("Search agents and models"), "sonn");
		await user.click(await screen.findByRole("menuitemradio", { name: /^Sonnet/ }));
		expect(current.onPickModel).toHaveBeenCalledWith("sonnet");
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it("lists Cloud's models for the account for a Cloud task, not this computer's", async () => {
		cloudModels.mockResolvedValue({ source: "worker", cliVersion: "0.165.0", models: [{ id: "gpt-cloud", displayName: "GPT Cloud", default: true }] });
		const onPendingChange = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="claude-code"
					current={{ models: [{ id: "opus", label: "Opus" }], modelId: "opus", modelLabel: "Opus", onPickModel: vi.fn(), efforts: [], onPickEffort: vi.fn() }}
					agentSwitch={{ projectId: "", cloudOrgId: "org-1", pending: { harness: "codex" }, onPendingChange }}
				/>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const row = await screen.findByRole("menuitemradio", { name: /GPT Cloud/ });
		expect(screen.queryByRole("menuitemradio", { name: /GPT X/ })).not.toBeInTheDocument();
		expect(cloudModels).toHaveBeenCalledWith("org-1", "codex", expect.anything());
		fireEvent.click(row);
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex", model: "gpt-cloud" }));
	});

	it("shows the models an Antigravity plan lacks with what they need, and never picks one", async () => {
		cloudModels.mockResolvedValue({
			source: "worker", cliVersion: "1.5.23",
			models: [
				{ id: "gemini-4-hydrogen-high", displayName: "Gemini 4 Hydrogen (High)", default: true },
				{ id: "gemini-4-carbon-low", displayName: "Gemini 4 Carbon (Low)", default: false },
			],
			unavailableModels: ["Neon (High)", "Neon (Low)", "Carbon (High)"].map((name) => ({
				id: `gemini-4-${name.toLowerCase().replace(/[()]/g, "").replace(" ", "-")}`, displayName: `Gemini 4 ${name}`, default: false, description: "Needs Google AI Pro or Ultra",
			})),
		});
		const onPendingChange = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="claude-code"
					current={{ models: [{ id: "opus", label: "Opus" }], modelId: "opus", modelLabel: "Opus", onPickModel: vi.fn(), efforts: [], onPickEffort: vi.fn() }}
					agentSwitch={{ projectId: "", cloudOrgId: "org-1", pending: { harness: "agy" }, onPendingChange }}
				/>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const locked = await screen.findByRole("menuitemradio", { name: /Gemini 4 Neon.*Needs Google AI Pro or Ultra/ });
		expect(locked).toHaveAttribute("aria-disabled", "true");
		fireEvent.click(locked);
		expect(onPendingChange).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("menuitemradio", { name: /Gemini 4 Carbon/ }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "agy", model: "gemini-4-carbon-low" }));
	});

	it("opens the Cloud harness settings from a Cloud task's gear, as a new chat in a Cloud project names no view", async () => {
		cloudModels.mockResolvedValue({ source: "worker", cliVersion: "0.165.0", models: [] });
		const original = useUiStore.getState().openGlobalSettings;
		const openGlobalSettings = vi.fn();
		useUiStore.setState({ openGlobalSettings });
		onTestFinished(() => useUiStore.setState({ openGlobalSettings: original }));
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="claude-code"
					current={{ models: [{ id: "opus", label: "Opus" }], modelId: "opus", modelLabel: "Opus", onPickModel: vi.fn(), efforts: [], onPickEffort: vi.fn() }}
					agentSwitch={{ projectId: "", cloudOrgId: "org-1", onPendingChange: vi.fn() }}
				/>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.click(screen.getByRole("button", { name: "Manage agents…" }));
		await waitFor(() => expect(openGlobalSettings).toHaveBeenCalledWith("harness", expect.objectContaining({ harnessView: "cloud" })));
	});

	it("shows the pending agent's own models and effort", async () => {
		const user = userEvent.setup();
		open({ harness: "codex" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("menuitem", { name: /Effort.*High/ })).toBeInTheDocument();
		expect(await screen.findByRole("menuitemradio", { name: /^GPT X/ })).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: /^Opus/ })).not.toBeInTheDocument();
	});

	it("says why the pending agent has no models", async () => {
		const user = userEvent.setup();
		open({ harness: "droid" });
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(await screen.findByText("Couldn't load Droid's models: droid failed to start: Cannot find module 'tree-sitter'")).toBeInTheDocument();
	});

	it("offers Cursor's thinking when a terminal switches to it", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open({ harness: "cursor", model: "claude-opus-4-8-high" }, true);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		await user.click(await screen.findByText("Thinking"));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "cursor", model: "claude-opus-4-8-thinking-high" }));
	});

	it("keeps Home, End and the wrap among the agents, reaching the gear only past the last one", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const radios = within(screen.getByRole("radiogroup", { name: "Agents" })).getAllByRole("radio");
		const gear = screen.getByRole("button", { name: "Manage agents…" });
		act(() => radios[0].focus());
		await user.keyboard("{End}");
		expect(radios[radios.length - 1]).toHaveFocus();
		await user.keyboard("{Home}");
		expect(radios[0]).toHaveFocus();
		await user.keyboard("{ArrowLeft}");
		expect(radios[radios.length - 1]).toHaveFocus();
		await user.keyboard("{ArrowRight}");
		expect(gear).toHaveFocus();
		await user.keyboard("{ArrowRight}");
		expect(radios[0]).toHaveFocus();
	});

	it("says why switching is refused while the agent is working", async () => {
		const user = userEvent.setup();
		const onPendingChange = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="claude-code"
					current={{ models: [{ id: "opus", label: "Opus" }], modelId: "opus", modelLabel: "Opus", onPickModel: vi.fn(), efforts: [], onPickEffort: vi.fn() }}
					agentSwitch={{ projectId: "p", disabled: true, onPendingChange }}
				/>
			</QueryClientProvider>,
		);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const codex = screen.getByRole("radio", { name: "Codex · The agent is working. Switch when it is idle." });
		expect(codex).toHaveAttribute("aria-disabled", "true");
		await user.click(codex);
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it("moves Tab from a terminal's rail to the search when nothing is listed below it", async () => {
		const user = userEvent.setup();
		open(undefined, true);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		act(() => screen.getByRole("radio", { name: "Claude Code" }).focus());
		await user.keyboard("{Tab}");
		expect(screen.getByPlaceholderText("Search agents and models")).toHaveFocus();
	});

	it("marks a terminal's running agent on the rail and lists no models until another is picked", async () => {
		const user = userEvent.setup();
		open(undefined, true);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("radio", { name: "Codex" })).toBeInTheDocument();
		expect(screen.queryAllByRole("menuitemradio")).toHaveLength(0);
		expect(screen.getByText("Switch to another agent")).toBeInTheDocument();
	});

	it("greys out DeepSeek for a terminal and says why", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open(undefined, true);
		await user.click(screen.getByRole("button", { name: "Agent running in this terminal" }));
		const deepseek = screen.getByRole("radio", { name: /^DeepSeek · .*exits in a terminal/ });
		expect(deepseek).toHaveAttribute("aria-disabled", "true");
		fireEvent.click(deepseek);
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it("offers other agents with Developer Mode off", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("radio", { name: "Codex" })).toBeInTheDocument();
		expect(await screen.findByRole("menuitemradio", { name: /^Opus/ })).toBeInTheDocument();
	});

	describe("Ultracode", () => {
		it("is a switch in the effort's side menu, under the levels, not one of them", async () => {
			const user = userEvent.setup();
			const onToggleUltracode = vi.fn();
			open(undefined, false, "claude-code", { fast: false, onToggleFast: vi.fn(), ultracode: false, onToggleUltracode });
			await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
			// No icon beside Fast mode any more.
			expect(screen.queryByRole("menuitemcheckbox", { name: "Ultracode" })).not.toBeInTheDocument();
			await user.click(screen.getByRole("menuitem", { name: /Effort/ }));
			expect(await screen.findByRole("menuitemradio", { name: "High" })).toBeInTheDocument();
			expect(screen.queryByRole("menuitemradio", { name: /Ultracode/ })).not.toBeInTheDocument();
			expect(screen.getByRole("switch", { name: "Ultracode" })).toHaveAttribute("aria-checked", "false");
			fireEvent.click(screen.getByRole("menuitem", { name: /Ultracode/ }));
			expect(onToggleUltracode).toHaveBeenCalledExactlyOnceWith(true);
			// Toggling it keeps the side menu open, beside the picker.
			expect(screen.queryAllByRole("menu")).toHaveLength(2);
		});

		it("says what it does, as Fast mode does on hover", async () => {
			const user = userEvent.setup();
			open(undefined, false, "claude-code", { fast: false, onToggleFast: vi.fn(), ultracode: false, onToggleUltracode: vi.fn() });
			await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
			expect(screen.getByRole("menuitemcheckbox", { name: "Fast mode" })).toHaveAccessibleDescription(/Faster replies from the same model/);
			await user.hover(screen.getByRole("menuitemcheckbox", { name: "Fast mode" }));
			expect(await screen.findByRole("tooltip")).toHaveTextContent("Faster replies from the same model");
			await user.click(screen.getByRole("menuitem", { name: /Effort/ }));
			expect((await screen.findByRole("menuitem", { name: /Ultracode/ })).getAttribute("title")).toMatch(/Claude Code's own workflows, at any effort level/);
		});

		it("is named on the trigger after the effort", () => {
			open(undefined, false, "claude-code", { ultracode: true, onToggleUltracode: vi.fn() });
			const trigger = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
			expect(trigger).toHaveTextContent(/High\s*Ultracode/);
		});

		it("is absent for an agent without it", async () => {
			const user = userEvent.setup();
			open(undefined, false, "codex", { fast: false, onToggleFast: vi.fn() });
			await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
			expect(screen.getByRole("menuitemcheckbox", { name: "Fast mode" })).toBeInTheDocument();
			await user.click(screen.getByRole("menuitem", { name: /Effort/ }));
			expect(screen.queryByRole("switch", { name: "Ultracode" })).not.toBeInTheDocument();
		});

		it("turns on for a switch to Claude Code without changing the effort", async () => {
			const user = userEvent.setup();
			const { onPendingChange } = open({ harness: "claude-code", effort: "high" }, false, "codex");
			await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
			await user.click(await screen.findByRole("menuitem", { name: /Effort/ }));
			fireEvent.click(await screen.findByRole("menuitem", { name: /Ultracode/ }));
			expect(onPendingChange).toHaveBeenLastCalledWith(expect.objectContaining({ harness: "claude-code", effort: "high", ultracode: true }));
			expect(screen.getByRole("menuitem", { name: /Effort.*High/ })).toBeInTheDocument();
		});

		it("stays on when a switch to Claude Code picks another level", async () => {
			const user = userEvent.setup();
			const { onPendingChange } = open({ harness: "claude-code", effort: "xhigh", ultracode: true }, false, "codex");
			await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
			await user.click(await screen.findByRole("menuitem", { name: /Effort/ }));
			expect(await screen.findByRole("switch", { name: "Ultracode" })).toHaveAttribute("aria-checked", "true");
			fireEvent.click(await screen.findByRole("menuitemradio", { name: "Max" }));
			expect(onPendingChange).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "max", ultracode: true }));
		});

		it("can still be switched while the agent's settings are locked", async () => {
			// It only changes the chat's next message, never the agent, so a starting agent does not lock it.
			const user = userEvent.setup();
			const onToggleUltracode = vi.fn();
			const onPickModel = vi.fn();
			render(
				<QueryClientProvider client={new QueryClient()}>
					<AgentModelPicker
						currentHarness="claude-code"
						current={{ models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }], modelId: "opus", modelLabel: "Opus", onPickModel, efforts: [], ultracode: false, onToggleUltracode }}
						disabled
						agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
					/>
				</QueryClientProvider>,
			);
			await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
			// With no levels to pick, the effort's side menu still opens, for Ultracode alone.
			await user.click(screen.getByRole("menuitem", { name: /Effort/ }));
			const ultracode = await screen.findByRole("menuitem", { name: /Ultracode/ });
			expect(ultracode).not.toHaveAttribute("aria-disabled", "true");
			fireEvent.click(ultracode);
			expect(onToggleUltracode).toHaveBeenCalledExactlyOnceWith(true);
			expect(onPickModel).not.toHaveBeenCalled();
		});

		it("keeps the permission mode picked for a switch", async () => {
			const user = userEvent.setup();
			const { onPendingChange } = open({ harness: "claude-code", effort: "high", approvalMode: "auto" }, false, "codex");
			await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
			await user.click(await screen.findByRole("menuitem", { name: /Effort/ }));
			fireEvent.click(await screen.findByRole("menuitem", { name: /Ultracode/ }));
			expect(onPendingChange).toHaveBeenLastCalledWith(expect.objectContaining({ ultracode: true, approvalMode: "auto" }));
		});
	});

	it("puts Fast mode and auto-compact in one row", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="claude-code"
					current={{ models: [{ id: "opus", label: "Opus" }], modelId: "opus", modelLabel: "Opus", onPickModel: vi.fn(), efforts: [], fast: false, onToggleFast: vi.fn() }}
					agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
					autoCompact={{ onChange, title: "When it compacts" }}
				/>
			</QueryClientProvider>,
		);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const compact = screen.getByRole("radiogroup", { name: "Auto-compact" });
		expect(compact.parentElement).toContainElement(screen.getByRole("menuitemcheckbox", { name: "Fast mode" }));
		expect(within(compact).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Auto", "200k", "500k", "1M"]);
		await user.click(within(compact).getByRole("radio", { name: "500k" }));
		expect(onChange).toHaveBeenLastCalledWith("500k");
		await user.click(within(compact).getByRole("radio", { name: "1M" }));
		expect(onChange).toHaveBeenLastCalledWith("1m");
	});

	it("hides Fast mode and keeps auto-compact in place, disabled, for an agent without them", async () => {
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="agy"
					current={{ models: [{ id: "flash", label: "Flash" }], modelId: "flash", modelLabel: "Flash", onPickModel: vi.fn(), efforts: [{ value: "low", label: "Low" }, { value: "high", label: "High" }], effort: "high", onPickEffort: vi.fn() }}
					agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
				/>
			</QueryClientProvider>,
		);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		expect(screen.queryByRole("menuitemcheckbox", { name: "Fast mode" })).not.toBeInTheDocument();
		const compact = screen.getByRole("radiogroup", { name: "Auto-compact" });
		expect(compact).toHaveAttribute("aria-disabled", "true");
		expect(within(compact).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Auto"]);
	});

	it("offers OpenCode's auto-compact on or off on a chat switch to it", async () => {
		const user = userEvent.setup();
		const { onPendingChange } = open({ harness: "opencode-v2" }, false, "claude-code");
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		const compact = screen.getByRole("radiogroup", { name: "Auto-compact" });
		expect(within(compact).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Auto", "Off"]);
		await user.click(within(compact).getByRole("radio", { name: "Off" }));
		expect(onPendingChange).toHaveBeenCalledWith(expect.objectContaining({ harness: "opencode-v2", autoCompactWindow: "off" }));
	});

	it("sets auto-compact only where the agent reads it", () => {
		expect(autoCompactKind("claude-code", "opus")).toBe("window");
		expect(autoCompactKind("claude-code", "claude-haiku-4-5")).toBeUndefined();
		expect(autoCompactKind("opencode-v2")).toBe("toggle");
		expect(autoCompactKind("opencode", "", true)).toBeUndefined();
		expect(autoCompactKind("agy")).toBeUndefined();
	});

	it("names the only account in the bottom row, with a way to add another", async () => {
		const user = userEvent.setup();
		const one = { options: [{ id: "a", label: "me@work", name: "Work", color: "blue" as const }], value: "a", onPick: vi.fn(), disabled: true };
		open(undefined, false, "claude-code", {}, false, false, undefined, one);
		const chip = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
		expect(within(chip).queryByRole("img", { name: "Work" })).not.toBeInTheDocument();
		await user.click(chip);
		await user.click(screen.getByRole("menuitem", { name: "Account: me@work" }));
		expect(await screen.findByRole("menuitemradio", { name: /me@work/ })).toHaveAttribute("aria-checked", "true");
		fireEvent.click(screen.getByRole("menuitem", { name: "Add account" }));
		await waitFor(() => expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "harness", focusAgentId: "claude-code" }));
	});

	it("keeps the account switch when the session's account is no longer listed", async () => {
		const user = userEvent.setup();
		const gone = { options: [{ id: "b", label: "me@home" }], value: "a", onPick: vi.fn(), disabled: false };
		open(undefined, false, "claude-code", {}, false, false, undefined, gone);
		await user.click(screen.getByRole("button", { name: /Agent, model and reasoning effort/ }));
		await user.click(screen.getByRole("menuitem", { name: "Account: Account unavailable" }));
		fireEvent.click(await screen.findByRole("menuitemradio", { name: /me@home/ }));
		expect(gone.onPick).toHaveBeenCalledWith("b");
	});

	it("marks the chip with the account's first letter and switches accounts from the bottom row", async () => {
		const user = userEvent.setup();
		const two = {
			options: [
				{ id: "a", label: "Work · me@work", name: "Work", email: "me@work", color: "blue" as const },
				{ id: "b", label: "me@home", email: "me@home" },
			],
			value: "a",
			onPick: vi.fn(),
		};
		open(undefined, false, "claude-code", {}, false, false, undefined, two);
		const chip = screen.getByRole("button", { name: /Agent, model and reasoning effort/ });
		expect(within(chip).getByRole("img", { name: "Work" })).toHaveTextContent("W");
		await user.click(chip);
		const switcher = screen.getByRole("menuitem", { name: "Account: Work · me@work" });
		expect(switcher).toHaveTextContent("WO");
		await user.click(switcher);
		expect(await screen.findByRole("menuitemradio", { name: /Work/ })).toHaveAttribute("aria-checked", "true");
		const home = screen.getByRole("menuitemradio", { name: /me@home/ });
		expect(home).toHaveTextContent("ME");
		// The label already holds the email, so neither the row nor the switcher's tooltip repeats it.
		expect(screen.getAllByText(/me@work/)).toHaveLength(1);
		expect(switcher).toHaveAttribute("title", "Work · me@work");
		fireEvent.click(home);
		expect(two.onPick).toHaveBeenCalledWith("b");
	});

	it("contrasts active running model and pending next model during active execution", async () => {
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AgentModelPicker
					currentHarness="claude-code"
					current={{
						models: [
							{ id: "sonnet", label: "Sonnet" },
							{ id: "opus", label: "Opus" },
						],
						modelId: "opus",
						modelLabel: "Opus",
						onPickModel: vi.fn(),
						efforts: [],
						onPickEffort: vi.fn(),
					}}
					agentSwitch={{
						projectId: "",
						activeTurn: { harness: "claude-code", modelId: "sonnet", modelLabel: "Sonnet" },
						onPendingChange: vi.fn(),
					}}
				/>
			</QueryClientProvider>,
		);
		const trigger = screen.getByRole("button", { name: "Running on Sonnet · Next: Opus" });
		expect(trigger).toHaveTextContent("Sonnet");
		expect(trigger).toHaveTextContent("Opus");
		expect(trigger).toHaveTextContent("Next");

		await user.click(trigger);
		const sonnetRow = await screen.findByRole("menuitemradio", { name: /Sonnet/ });
		const opusRow = await screen.findByRole("menuitemradio", { name: /Opus/ });
		expect(sonnetRow).toHaveTextContent("Running");
		expect(opusRow).toHaveTextContent("Next");
	});

	it("detects effort changes from an unset active effort without confusing unknown with default", () => {
		expect(hasPendingEffortDiff(undefined, "high")).toBe(false);
		expect(hasPendingEffortDiff("", "default")).toBe(false);
		expect(hasPendingEffortDiff("", undefined)).toBe(false);
		expect(hasPendingEffortDiff("", "high")).toBe(true);
		expect(hasPendingEffortDiff("high", "")).toBe(true);
		expect(hasPendingEffortDiff("low", "high")).toBe(true);
	});
});
