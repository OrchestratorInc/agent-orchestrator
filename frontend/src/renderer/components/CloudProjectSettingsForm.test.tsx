import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { startTransition } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpProject, type CloudCpProjectSettingsRequest } from "../lib/cloud-cp";
import { CloudProjectCoderSettings } from "./CloudProjectSettingsForm";
import { ProjectSettingsForm } from "./ProjectSettingsForm";
import { SettingsDialog } from "./SettingsPageTestHarness";
import { AutosaveTextField } from "./settings/AutosaveTextField";
import { useUiStore } from "../stores/ui-store";
import { TooltipProvider } from "./ui/tooltip";

const mocks = vi.hoisted(() => ({
	get: vi.fn(), patch: vi.fn(), identity: vi.fn(), workspaces: [] as unknown[], localGet: vi.fn(), connections: vi.fn(), me: vi.fn(), templateParameters: vi.fn(), models: vi.fn(), ready: true,
	templates: [] as Array<{ id: string; name: string; displayName: string }>,
	orgCoderConfig: null as { baseUrl: string; templateId?: string } | null,
}));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { getProject: mocks.get, updateProjectSettings: mocks.patch, setOrchestratorIdentity: mocks.identity, listUserProviderConnections: mocks.connections, me: mocks.me, getCoderTemplateParameters: mocks.templateParameters, listUserAgentModels: mocks.models, evaluateCoderTemplateParameters: (orgId: string, templateId: string, _values: unknown, options: unknown) => mocks.templateParameters(orgId, templateId, options) }, ready: mocks.ready, baseUrl: "https://cloud.test" }) }));
vi.mock("../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	workspaceQueryKey: ["workspaces"], cloudProjectsQueryKey: ["cloud-projects"], useWorkspaceQuery: () => ({ data: mocks.workspaces }),
	workspaceQueryOptions: { queryKey: ["workspaces"], queryFn: async () => [] },
	useCloudProjectsQuery: () => ({ data: undefined, isLoading: false, isError: false, refetch: vi.fn() }),
}));
vi.mock("../hooks/useCoderTemplates", () => ({ useCoderTemplates: () => ({ templates: mocks.templates, isLoading: false, isError: false }) }));
vi.mock("../hooks/useOrgCoderConfig", () => ({ useOrgCoderConfig: () => ({ data: mocks.orgCoderConfig, isLoading: false }) }));
vi.mock("../lib/api-client", () => ({ apiClient: { GET: mocks.localGet }, apiErrorMessage: (error: { message: string }) => error.message }));

vi.mock("./projectbots/OrchestratorReposSettings", () => ({ OrchestratorReposSettings: ({ target }: { target: { cloudOrgId: string } }) => <div data-testid="repositories">{target.cloudOrgId}</div> }));

let project: CloudCpProject;
let queryClient: QueryClient;

function mount(section: "general" | "agents" | "sandbox" | "pullRequests" = "agents", onSaveState = vi.fn(), asOrchestrator = false) {
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	return render(<QueryClientProvider client={queryClient}><TooltipProvider><ProjectSettingsForm projectId="project" cloudOrgId="org" section={section} onSaveState={onSaveState} asOrchestrator={asOrchestrator} /></TooltipProvider></QueryClientProvider>);
}

async function choose(label: string, choice: string) {
	await userEvent.click(screen.getByRole("button", { name: label }));
	await userEvent.click(await screen.findByRole("menuitem", { name: choice }));
}

beforeEach(() => {
	mocks.get.mockReset();
	mocks.patch.mockReset();
	mocks.identity.mockReset();
	mocks.workspaces = [];
	mocks.localGet.mockReset();
	// Cloud's list for the account names the same models these tests pick, so
	// they exercise the field through the list a Cloud project's settings use.
	mocks.models.mockReset();
	mocks.models.mockImplementation(async (_orgId: string, agent: string) => {
		const local = await mocks.localGet("/api/v1/agents/{agent}/models", { params: { path: { agent } } });
		const models = (local?.data?.models ?? []) as Array<{ id: string; label: string; isDefault?: boolean; efforts?: string[]; defaultEffort?: string }>;
		return { source: "release", cliVersion: "test", models: models.map((model) => ({
			id: model.id, displayName: model.label, default: Boolean(model.isDefault), efforts: model.efforts, defaultEffort: model.defaultEffort,
		})) };
	});
	mocks.connections.mockReset();
	mocks.connections.mockResolvedValue({ providerConnections: [] });
	mocks.templateParameters.mockReset();
	mocks.templateParameters.mockResolvedValue({ parameters: [] });
	mocks.me.mockReset();
	// A B2B org by default: its projects run on Coder.
	mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: { providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", features: [] } });
	mocks.localGet.mockImplementation(async (_path: string, options: { params: { path: { agent: string } } }) => ({ data: {
		agent: options.params.path.agent, selectionMode: "catalog", allowCustom: true,
		models: ["worker-model", "orchestrator-model", "reviewer-model", "review-codex"].map((id) => ({ id, label: id, efforts: ["low", "high", "max"] })),
	} }));
	mocks.ready = true;
	mocks.templates = [{ id: "tpl-1", name: "azure-linux", displayName: "Azure Linux" }];
	mocks.orgCoderConfig = null;
	useUiStore.setState({ settingsModal: null });
	project = {
		id: "project", orgId: "org", displayName: "Cloud project", repositoryUrl: "https://github.com/owner/repo", defaultBranch: "main", createdAt: "now", updatedAt: "now",
		config: {
			worker: { agent: "codex", agentConfig: { model: "worker-model", effort: "max" } },
			orchestrator: { agent: "claude-code", agentConfig: { model: "orchestrator-model" } },
			reviewers: [{ harness: "claude-code", agentConfig: { model: "reviewer-model", effort: "high", permissions: "auto" } }],
			coder: { templateId: "preserve" },
		},
	};
	mocks.get.mockImplementation(async () => ({ project }));
	mocks.patch.mockImplementation(async (_org: string, _id: string, patch: CloudCpProjectSettingsRequest) => {
		const mergeRole = (role: "worker" | "orchestrator") => {
			const previous = project.config[role];
			const update = patch.config?.[role];
			if (update === undefined) return previous;
			if (update === null) return undefined;
			const agent = update.agent ?? previous?.agent;
			if (!agent) throw new Error("Role agent is required");
			return { agent, agentConfig: { ...previous?.agentConfig, ...update.agentConfig } };
		};
		const coder = patch.config?.coder ? { ...(project.config.coder as object | undefined), ...patch.config.coder } : project.config.coder;
		project = { ...project, ...(patch.displayName ? { displayName: patch.displayName } : {}), ...(patch.defaultBranch ? { defaultBranch: patch.defaultBranch } : {}), config: { ...project.config, ...patch.config, coder, worker: mergeRole("worker"), orchestrator: mergeRole("orchestrator") } as CloudCpProject["config"] };
		if (project.config.coder === undefined) delete project.config.coder;
		for (const role of ["worker", "orchestrator"] as const) if (project.config[role] === undefined) delete project.config[role];
		return { project };
	});
});

describe("Cloud project settings", () => {
	it.each([
		["worker", "Worker", "codex"], ["worker", "Worker", "claude-code"],
		["orchestrator", "Orchestrator", "codex"], ["orchestrator", "Orchestrator", "claude-code"],
		["reviewer", "Reviewer", "codex"], ["reviewer", "Reviewer", "claude-code"],
	] as const)("edits the %s agent's model, effort and approval for %s with %s", async (role, label, agent) => {
		const agentConfig = { effort: "high" as const, permissions: "auto" as const };
		if (role === "reviewer") project.config.reviewers = [{ harness: agent, agentConfig }];
		else project.config[role] = { agent, agentConfig };
		mocks.localGet.mockResolvedValue({ data: { selectionMode: "catalog", allowCustom: true, models: [
			{ id: "local-default", label: "Local default", isDefault: true, efforts: ["low", "high", "max"], defaultEffort: "low" },
			{ id: "other-model", label: "Other model", efforts: ["low", "high", "max"] },
		] } });
		const view = mount();
		const approval = role === "orchestrator" ? "Orchestrator agent approval" : `${label} approval`;
		const effort = role === "orchestrator" ? "Orchestrator agent Effort" : `${label} Effort`;
		expect(await screen.findByRole("button", { name: `${label} agent` })).toBeEnabled();
		const model = await screen.findByRole("button", { name: `${label} model` });
		// An unset model names the agent's real default instead of a placeholder.
		await waitFor(() => expect(model).toHaveTextContent("Local default"));
		expect(model).not.toHaveTextContent("Agent default");
		expect(model).not.toHaveTextContent("High");
		expect(screen.getByRole("button", { name: effort })).toHaveTextContent("High");
		expect(model).toBeEnabled();
		expect(screen.getByRole("button", { name: approval })).toBeEnabled();
		const expectedPatch = (config: { model: string; effort: string; permissions: string }) => {
			const agentConfig = { ...config, mode: "" };
			return { config: role === "reviewer" ? { reviewers: [{ harness: agent, agentConfig }] } : { [role]: { agent, agentConfig } } };
		};
		await choose(approval, "Bypass permissions");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", expectedPatch({ model: "", effort: "high", permissions: "bypass-permissions" })));
		await choose(`${label} model`, "Other model");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", expectedPatch({ model: "other-model", effort: "high", permissions: "bypass-permissions" })));
		await userEvent.click(screen.getByRole("button", { name: effort }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "Low" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", expectedPatch({ model: "other-model", effort: "low", permissions: "bypass-permissions" })));
		view.unmount();
		mount();
		await waitFor(() => expect(screen.getByRole("button", { name: `${label} model` })).toHaveTextContent("Other model"));
		expect(screen.getByRole("button", { name: effort })).toHaveTextContent("Low");
		expect(screen.getByRole("button", { name: approval })).toHaveTextContent("Bypass permissions");
		expect(screen.getByRole("button", { name: `${label} agent` })).toHaveTextContent(agent === "codex" ? "Codex" : "Claude Code");
	});

	it("saves a Grok effort Codex and Claude Code do not have, and a rename beside it", async () => {
		mocks.me.mockResolvedValue({ organizations: [], offering: { providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", features: [], chatHarnesses: ["claude-code", "codex", "grok"] } });
		project.config.worker = { agent: "grok", agentConfig: { model: "gpt-6-luna", effort: "minimal" } };
		mocks.localGet.mockResolvedValue({ data: { selectionMode: "catalog", allowCustom: true, models: [
			{ id: "gpt-6-luna", label: "GPT 6 Luna", isDefault: true, efforts: ["none", "minimal", "low"], defaultEffort: "low" },
		] } });
		const general = mount("general");
		await userEvent.click(await screen.findByRole("button", { name: "Edit Project name" }));
		const name = screen.getByRole("textbox", { name: "Project name" });
		await userEvent.clear(name);
		await userEvent.type(name, "Renamed");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { displayName: "Renamed" }));
		general.unmount();
		mount();
		await waitFor(() => expect(screen.getByRole("button", { name: "Worker Effort" })).toHaveTextContent("Minimal"));
		await userEvent.click(screen.getByRole("button", { name: "Worker Effort" }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "None" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { worker: { agent: "grok", agentConfig: { model: "gpt-6-luna", effort: "none", permissions: "", mode: "" } } } }));
	});

	it("edits an agy reviewer's model and approval, its effort riding in the model id", async () => {
		project.config.reviewers = [{ harness: "agy", agentConfig: { permissions: "auto" } }];
		// agy's list names each effort as its own model id and reports no separate levels.
		mocks.localGet.mockResolvedValue({ data: { selectionMode: "catalog", allowCustom: true, models: [
			{ id: "gemini-3-pro-high", label: "Gemini 3 Pro (High)", isDefault: true },
			{ id: "gemini-3-pro-low", label: "Gemini 3 Pro (Low)" },
			{ id: "gemini-3-flash", label: "Gemini 3 Flash" },
		] } });
		const view = mount();
		expect(await screen.findByRole("button", { name: "Reviewer agent" })).toHaveTextContent("AGY");
		const model = await screen.findByRole("button", { name: "Reviewer model" });
		await waitFor(() => expect(model).toHaveTextContent("Gemini 3 Pro"));
		const expectedPatch = (agentConfig: { model: string; permissions: string }) => ({ config: { reviewers: [{ harness: "agy", agentConfig: { ...agentConfig, effort: "", mode: "" } }] } });
		await choose("Reviewer approval", "Bypass permissions");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", expectedPatch({ model: "", permissions: "bypass-permissions" })));
		await choose("Reviewer model", "Gemini 3 Flash");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", expectedPatch({ model: "gemini-3-flash", permissions: "bypass-permissions" })));
		view.unmount();
		mount();
		await waitFor(() => expect(screen.getByRole("button", { name: "Reviewer model" })).toHaveTextContent("Gemini 3 Flash"));
		expect(screen.getByRole("button", { name: "Reviewer approval" })).toHaveTextContent("Bypass permissions");
		expect(screen.getByRole("button", { name: "Reviewer agent" })).toHaveTextContent("AGY");
	});

	it("shows the agent each role runs with and lets each change, as local projects do", async () => {
		project.config = { worker: { agent: "opencode" }, orchestrator: { agent: "cursor" } };
		mount();
		expect(await screen.findByRole("button", { name: "Worker agent" })).toHaveTextContent("OpenCode");
		expect(screen.getByRole("button", { name: "Orchestrator agent" })).toHaveTextContent("Cursor");
		// Without a project reviewer, the worker agent's default reviewer runs:
		// OpenCode's is not one Cloud runs, so Claude Code reviews.
		expect(screen.getByRole("button", { name: "Reviewer agent" })).toHaveTextContent("Claude Code");
		for (const role of ["Worker", "Orchestrator", "Reviewer"]) {
			expect(screen.getByRole("button", { name: `${role} agent` })).toBeEnabled();
		}
		await screen.findByRole("button", { name: "Worker model" });
		expect(screen.queryByText("Agent default")).not.toBeInTheDocument();
		expect(mocks.patch).not.toHaveBeenCalled();
		await choose("Worker agent", "Codex");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", {
			config: { worker: { agent: "codex", agentConfig: { model: "", mode: "", effort: "", permissions: "" } } },
		}));
	});

	it("offers Cloud's models for the account, never this computer's", async () => {
		project.config = { worker: { agent: "claude-code" }, orchestrator: { agent: "claude-code" } };
		mocks.localGet.mockResolvedValue({ data: { selectionMode: "catalog", allowCustom: true, models: [
			{ id: "claude-opus-5-5", label: "Only On This Computer", isDefault: true },
		] } });
		mocks.models.mockResolvedValue({ source: "worker", cliVersion: "2.1.287", models: [
			{ id: "opus", displayName: "Opus", default: true },
			{ id: "claude-opus-5", displayName: "Claude Opus 5", default: false },
		] });
		mount();
		const model = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(model).toBeEnabled());
		await userEvent.click(model);
		expect(await screen.findByRole("menuitem", { name: /^Opus 5/ })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /Only On This Computer/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: /^Opus 5/ }));
		// Effort has its own picker beside the model, so picking a model just closes the menu.
		expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", {
			config: expect.objectContaining({ worker: { agent: "claude-code", agentConfig: expect.objectContaining({ model: "claude-opus-5" }) } }),
		}));
	});

	it("names the model and effort Cloud starts an unset role on, once Cloud applies one", async () => {
		project.config = { worker: { agent: "claude-code" }, orchestrator: { agent: "claude-code", agentConfig: { model: "sonnet" } } };
		mocks.models.mockResolvedValue({ source: "worker", cliVersion: "2.1.354", newSessionDefault: { model: "opus", reasoningEffort: "high" }, models: [
			{ id: "sonnet", displayName: "Sonnet", description: "Sonnet 5.6 · Everyday tasks", default: true, efforts: ["low", "medium", "high"] },
			{ id: "opus", displayName: "Opus", description: "Opus 5.6 · Complex work", default: false, efforts: ["low", "medium", "high"] },
		] });
		mount();
		await waitFor(() => expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("Opus 5.6"));
		expect(screen.getByRole("button", { name: "Worker Effort" })).toHaveTextContent("High");
		expect(screen.getByRole("button", { name: "Orchestrator model" })).toHaveTextContent("Sonnet 5.6");
		expect(mocks.patch).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("button", { name: "Worker Effort" }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "High" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenCalled());
		expect(JSON.stringify(mocks.patch.mock.calls.at(-1))).toContain('"effort":"high"');
	});

	it("says a saved model the account's own Cloud list lacks won't run", async () => {
		project.config = { worker: { agent: "claude-code", agentConfig: { model: "claude-opus-5-5" } }, orchestrator: { agent: "claude-code" } };
		mocks.models.mockResolvedValue({ source: "worker", cliVersion: "2.1.287", models: [{ id: "opus", displayName: "Opus", default: true }] });
		mount();
		// The worker's role, and the reviewer's, which runs the worker's model.
		const warnings = await screen.findAllByText("claude-opus-5-5 isn't available to your Claude Code account in the cloud, so tasks use the default. Pick another model.");
		expect(warnings.length).toBeGreaterThan(0);
		// It takes its own line under the agent and model pickers, which stay side by side.
		for (const warning of warnings) expect(warning).toHaveClass("basis-full");
	});

	it("lists nothing from this computer after a failed Cloud read", async () => {
		project.config = { worker: { agent: "claude-code" }, orchestrator: { agent: "claude-code" } };
		mocks.localGet.mockResolvedValue({ data: { selectionMode: "catalog", allowCustom: true, models: [
			{ id: "claude-opus-5-5", label: "Only On This Computer", isDefault: true },
		] } });
		mocks.models.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		mount();
		const model = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(mocks.models).toHaveBeenCalled());
		expect(model).not.toHaveTextContent("Only On This Computer");
		await userEvent.click(model);
		expect(screen.queryByRole("menuitem", { name: /Only On This Computer/ })).not.toBeInTheDocument();
	});

	it("says when Cloud's model list could not be read, and reads it again on Retry", async () => {
		project.config = { worker: { agent: "claude-code" }, orchestrator: { agent: "claude-code" } };
		mocks.localGet.mockResolvedValue({ data: { selectionMode: "catalog", allowCustom: true, models: [
			{ id: "claude-opus-5-5", label: "Only On This Computer", isDefault: true },
		] } });
		mocks.models.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		mount();
		const warnings = await screen.findAllByText("Couldn't load Orchestrator Cloud's model list for Claude Code.");
		expect(warnings.length).toBeGreaterThan(0);
		// A model ID can still be entered by hand.
		const model = screen.getByRole("button", { name: "Worker model" });
		await userEvent.click(model);
		await userEvent.type(screen.getByRole("searchbox"), "claude-typed-1");
		expect(screen.getByRole("menuitem", { name: /claude-typed-1/ })).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		// Retry reads Cloud's list again, not this computer's.
		const calls = mocks.models.mock.calls.length;
		mocks.models.mockResolvedValue({ source: "worker", cliVersion: "2.1.287", models: [{ id: "opus", displayName: "Opus", default: true }] });
		await userEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]);
		await waitFor(() => expect(mocks.models.mock.calls.length).toBeGreaterThan(calls));
		await waitFor(() => expect(screen.queryByText("Couldn't load Orchestrator Cloud's model list for Claude Code.")).not.toBeInTheDocument());
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(await screen.findByRole("menuitem", { name: /^Opus/ })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /Only On This Computer/ })).not.toBeInTheDocument();
	});

	it("says when Cloud has no model list for an agent, without falling back to this computer's", async () => {
		project.config = { worker: { agent: "opencode" }, orchestrator: { agent: "claude-code" } };
		mocks.localGet.mockResolvedValue({ data: { selectionMode: "catalog", allowCustom: true, models: [
			{ id: "local-only", label: "Only On This Computer", isDefault: true },
		] } });
		mocks.models.mockImplementation(async (_orgId: string, agent: string) => {
			if (agent === "opencode") throw new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" });
			return { source: "release", cliVersion: "test", models: [{ id: "opus", displayName: "Opus", default: true }] };
		});
		mount();
		expect(await screen.findByText("Orchestrator Cloud has no model list for OpenCode. Enter a model ID.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.queryByRole("menuitem", { name: /Only On This Computer/ })).not.toBeInTheDocument();
	});

	it("names Claude Code for a role without an agent and offers no empty choice for it", async () => {
		project.config = {};
		mount();
		expect(await screen.findByRole("button", { name: "Worker agent" })).toHaveTextContent("Claude Code");
		expect(screen.getByRole("button", { name: "Orchestrator agent" })).toHaveTextContent("Claude Code");
		await userEvent.click(screen.getByRole("button", { name: "Worker agent" }));
		expect(await screen.findByRole("menuitem", { name: "Codex" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Session selection" })).not.toBeInTheDocument();
		expect(mocks.patch).not.toHaveBeenCalled();
	});

	it("pins the inherited reviewer to the worker agent when its settings change", async () => {
		delete project.config.reviewers;
		mount();
		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		expect(reviewer).toHaveTextContent("Codex");
		await waitFor(() => expect(screen.getByRole("button", { name: "Reviewer model" })).toHaveTextContent("worker-model"));
		expect(screen.getByRole("button", { name: "Reviewer Effort" })).toHaveTextContent("Max");
		await choose("Reviewer approval", "Bypass permissions");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", {
			config: { reviewers: [{ harness: "codex", agentConfig: { model: "worker-model", mode: "", effort: "max", permissions: "bypass-permissions" } }] },
		}));
	});

	it("shows repository and edits session prefix without replacing other settings", async () => {
		project.config.sessionPrefix = "team";
		const view = mount("general");
		expect(await screen.findByRole("link", { name: "https://github.com/owner/repo" })).toHaveAttribute("href", project.repositoryUrl);
		await userEvent.click(screen.getByRole("button", { name: "Edit Worker prefix" }));
		const prefix = screen.getByRole("textbox", { name: "Worker prefix" });
		await userEvent.clear(prefix);
		await userEvent.type(prefix, "review");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { sessionPrefix: "review" } }));
		expect(project.config.coder).toEqual({ templateId: "preserve" });
		view.unmount();
		mount("general");
		expect(await screen.findByText("review")).toBeInTheDocument();
	});

	it("normalizes legacy roles and saves only changed identity fields", async () => {
		project.config = { workerAgent: "codex", orchestratorAgent: "claude-code", sessionPrefix: "legacy", trackerIntake: { enabled: true, assignee: "octo" } };
		const view = mount();
		expect(await screen.findByRole("button", { name: "Worker agent" })).toHaveTextContent("Codex");
		expect(screen.getByRole("button", { name: "Orchestrator agent" })).toHaveTextContent("Claude Code");
		view.unmount();
		mount("general");
		await userEvent.click(await screen.findByRole("button", { name: "Edit Project name" }));
		const name = screen.getByRole("textbox", { name: "Project name" });
		await userEvent.clear(name);
		await userEvent.type(name, "New name");
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith("org", "project", { displayName: "New name" }));
		// The control plane runs issue intake, so its rule shows as on local projects.
		expect(screen.getByRole("switch", { name: "Enable issue intake" })).toBeChecked();
		expect(screen.getByRole("button", { name: "Add label" })).toBeInTheDocument();
		expect(screen.getByText("legacy")).toBeInTheDocument();
	});

	it("says issue intake takes issues from the repository's owners, members and collaborators, and labelled ones agents opened", async () => {
		project.config = { trackerIntake: { enabled: true, assignee: "octo" } };
		mount("general");
		expect(await screen.findByText(/opened by the repository's owners, members and collaborators/)).toHaveTextContent(
			"or by Orchestrator agents when the issue carries the label. Issues from anyone else are skipped. These workers don't get the project's environment variables.",
		);
		expect(screen.queryByText("Auto-spawn workers from matching tracker issues.")).not.toBeInTheDocument();
	});

	it("refreshes the shared project list after a rename so the sidebar and board show the new name", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const listKey = ["cloud-projects", "https://cloud.test", "org"];
		client.setQueryData(listKey, [project]);
		render(<QueryClientProvider client={client}><TooltipProvider><ProjectSettingsForm projectId="project" cloudOrgId="org" section="general" onSaveState={vi.fn()} /></TooltipProvider></QueryClientProvider>);
		await userEvent.click(await screen.findByRole("button", { name: "Edit Project name" }));
		const name = screen.getByRole("textbox", { name: "Project name" });
		await userEvent.clear(name);
		await userEvent.type(name, "Renamed");
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith("org", "project", { displayName: "Renamed" }));
		await waitFor(() => expect(client.getQueryState(listKey)?.isInvalidated).toBe(true));
	});

	it("keeps auto review off until the project enables it, like local projects", async () => {
		const view = mount("general");
		const autoReview = await screen.findByRole("switch", { name: "Auto review PRs" });
		expect(autoReview).not.toBeChecked();
		await userEvent.click(autoReview);
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { autoReview: true } }));
		view.unmount();
		mount("general");
		expect(await screen.findByRole("switch", { name: "Auto review PRs" })).toBeChecked();
	});

	it("shows Cloud lookup errors without looking up a local project", async () => {
		mocks.get.mockRejectedValue(new Error("Cloud unavailable"));
		mount();
		expect(await screen.findByRole("alert")).toHaveTextContent("Cloud unavailable");
		expect(mocks.localGet).not.toHaveBeenCalled();
	});

	it("retries a failed Cloud load from the dialog without submitting settings or using the daemon", async () => {
		mocks.get.mockRejectedValueOnce(new Error("Cloud unavailable")).mockRejectedValueOnce(new Error("Still unavailable"));
		useUiStore.getState().openProjectSettings("project", { cloudOrgId: "org" });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><SettingsDialog /></TooltipProvider></QueryClientProvider>);
		await screen.findByRole("button", { name: "Retry" });
		expect(screen.queryByRole("button", { name: "Edit Project name" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.getAllByRole("alert")[0]).toHaveTextContent("Still unavailable"));
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByRole("button", { name: "Edit Project name" })).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(mocks.get).toHaveBeenCalledTimes(3);
		expect(mocks.patch).not.toHaveBeenCalled();
		expect(mocks.localGet).not.toHaveBeenCalled();
	});

	it("keeps local project lookup on the local daemon", async () => {
		mocks.localGet.mockResolvedValue({ error: { message: "Local lookup" } });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><ProjectSettingsForm projectId="local-project" /></QueryClientProvider>);
		await screen.findByText("Local lookup");
		expect(mocks.localGet).toHaveBeenCalledWith("/api/v1/projects/{id}", { params: { path: { id: "local-project" } } });
		expect(mocks.get).not.toHaveBeenCalled();
	});

	it("waits for a pending Cloud save before closing the dialog and keeps save errors visible", async () => {
		let reject!: (error: Error) => void;
		mocks.patch.mockReturnValue(new Promise((_resolve, fail) => { reject = fail; }));
		useUiStore.getState().openProjectSettings("project", { cloudOrgId: "org" });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><SettingsDialog /></TooltipProvider></QueryClientProvider>);
		await userEvent.click(await screen.findByRole("button", { name: "Edit Project name" }));
		const name = screen.getByRole("textbox", { name: "Project name" });
		await userEvent.clear(name);
		await userEvent.type(name, "Pending name");
		await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
		expect(useUiStore.getState().settingsModal).toEqual({ scope: "project", projectId: "project", cloudOrgId: "org" });
		expect(screen.getByRole("button", { name: "Edit Project name" })).toBeDisabled();
		await act(async () => reject(new Error("Could not write Cloud settings")));
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not write Cloud settings");
		expect(useUiStore.getState().settingsModal).not.toBeNull();
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 750)); });
		expect(mocks.patch).toHaveBeenCalledTimes(1);
		mocks.patch.mockResolvedValue({ project: { ...project, displayName: "Pending name" } });
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
		await waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());
		expect(mocks.localGet).not.toHaveBeenCalled();
	});

	it("offers a retry in place of an orchestrator's repositories when the project list lacks it", async () => {
		project.identity = { name: "Nova", color: "blue", objective: "" } as CloudCpProject["identity"];
		mocks.workspaces = [];
		mount("general", vi.fn(), true);
		expect(await screen.findByText("Couldn't load this orchestrator's repositories.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
		expect(screen.queryByTestId("repositories")).not.toBeInTheDocument();
	});

	it("shows a V2 project as its orchestrator, renamed without renaming the project", async () => {
		project.identity = { name: "Nova", color: "blue", objective: "" } as CloudCpProject["identity"];
		mocks.workspaces = [{ id: "project", cloudOrgId: "org" }];
		mocks.identity.mockImplementation(async (_org: string, _id: string, { name }: { name: string }) => {
			project = { ...project, identity: { ...project.identity!, name } };
			return { project };
		});
		mount("general", vi.fn(), true);
		expect(await screen.findByTestId("repositories")).toHaveTextContent("org");
		expect(screen.queryByRole("switch", { name: "Workers request a built-in review" })).not.toBeInTheDocument();
		expect(screen.getByText("Nova")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit Name" }));
		const name = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(name);
		await userEvent.type(name, "Vega{Enter}");
		await waitFor(() => expect(mocks.identity).toHaveBeenLastCalledWith("org", "project", { name: "Vega" }));
		expect(mocks.patch).not.toHaveBeenCalled();
		expect(await screen.findByText("Vega")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("switch", { name: "Show background updates" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { digest: { enabled: true } } }));
	});

	it("shows a V2 orchestrator's new name even when the rest of the save fails", async () => {
		project.identity = { name: "Nova", color: "blue", objective: "" } as CloudCpProject["identity"];
		mocks.identity.mockImplementation(async (_org: string, _id: string, { name }: { name: string }) => ({ project: { ...project, identity: { ...project.identity!, name } } }));
		mocks.patch.mockRejectedValue(new CloudCpError("offline", { status: 503 }));
		mount("general", vi.fn(), true);
		await userEvent.click(await screen.findByRole("button", { name: "Edit Name" }));
		const name = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(name);
		await userEvent.type(name, "Vega");
		await userEvent.click(screen.getByRole("switch", { name: "Show background updates" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenCalled());
		expect(queryClient.getQueriesData<CloudCpProject>({}).some(([, data]) => data?.identity?.name === "Vega")).toBe(true);
		expect(mocks.identity).toHaveBeenCalledTimes(1);
	});

	it("carries a V2 orchestrator's instructions over and patches only the edited one", async () => {
		project.identity = { name: "Nova", color: "blue", objective: "" } as CloudCpProject["identity"];
		project.config = { ...project.config, agentRules: "Run focused tests.", orchestratorRules: "Ask before a review." };
		const view = mount("general", vi.fn(), true);
		await userEvent.type(await screen.findByRole("textbox", { name: "Your instructions" }), " Be brief.");
		await userEvent.click(document.body);
		await waitFor(() => expect(mocks.patch.mock.calls).toEqual([["org", "project", { config: { orchestratorRules: "Ask before a review. Be brief." } }]]));
		view.unmount();
		mount("agents", vi.fn(), true);
		expect(await screen.findByRole("textbox", { name: "Instructions" })).toHaveValue("Run focused tests.");
	});

	it("stays open with the typed objective while its save fails, and closes once it is saved", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		mocks.identity.mockRejectedValue(new CloudCpError("offline", { status: 503 }));
		useUiStore.getState().openProjectSettings("project", { cloudOrgId: "org" });
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><TooltipProvider><SettingsDialog /></TooltipProvider></QueryClientProvider>);
		const objective = await screen.findByRole("textbox", { name: "Objective" });
		await userEvent.type(objective, " Always.");
		await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
		expect(await screen.findByText("offline")).toBeInTheDocument();
		expect(objective).toHaveValue("Keep CI green. Always.");
		expect(useUiStore.getState().settingsModal).not.toBeNull();

		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => ({ project: { ...project, identity: { ...project.identity!, objective } } }));
		await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
		await waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());
		expect(mocks.identity).toHaveBeenLastCalledWith("org", "project", { objective: "Keep CI green. Always." });
	});

	it("saves the last text when it is put back during a save and the page is left at once", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		let finish = () => {};
		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => {
			if (objective !== "Keep CI green.") await new Promise<void>((resolve) => { finish = resolve; });
			project = { ...project, identity: { ...project.identity!, objective } };
			return { project };
		});
		useUiStore.getState().openProjectSettings("project", { cloudOrgId: "org" });
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><TooltipProvider><SettingsDialog /></TooltipProvider></QueryClientProvider>);
		const objective = await screen.findByRole("textbox", { name: "Objective" });
		await userEvent.type(objective, "!");
		await userEvent.click(screen.getByText("Orchestrator settings"));
		await waitFor(() => expect(mocks.identity).toHaveBeenCalledTimes(1));
		await userEvent.type(objective, "{Backspace}");
		await userEvent.click(screen.getByRole("button", { name: "Agents" }));
		await act(async () => finish());
		await waitFor(() => expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-current", "page"));
		expect(project.identity!.objective).toBe("Keep CI green.");
	});

	it("forgets a page switch made during a save once clearing the objective is cancelled", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		let finish = () => {};
		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => {
			if (objective === "Keep CI green.!") await new Promise<void>((resolve) => { finish = resolve; });
			project = { ...project, identity: { ...project.identity!, objective } };
			return { project };
		});
		useUiStore.getState().openProjectSettings("project", { cloudOrgId: "org" });
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><TooltipProvider><SettingsDialog /></TooltipProvider></QueryClientProvider>);
		const objective = await screen.findByRole("textbox", { name: "Objective" });
		await userEvent.type(objective, "!");
		await userEvent.click(screen.getByText("Orchestrator settings"));
		await waitFor(() => expect(mocks.identity).toHaveBeenCalledTimes(1));
		await userEvent.click(screen.getByRole("button", { name: "Agents" }));
		await userEvent.clear(objective);
		await act(async () => finish());
		await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(objective).toHaveValue("Keep CI green.!"));
		await userEvent.type(objective, "!");
		await userEvent.click(screen.getByText("Orchestrator settings"));
		await waitFor(() => expect(project.identity!.objective).toBe("Keep CI green.!!"));
		await screen.findByText(/^Saved/);
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
	});

	it("forgets a page switch when the save it waited for fails on instructions that became read-only", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		const offering = { providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", features: [] };
		const signedInAs = (role: string) => ({ user: { id: "user", displayName: "Sam", email: "sam@example.com" }, organizations: [{ id: "org", displayName: "Org", role, offering }], offering });
		mocks.me.mockResolvedValue(signedInAs("owner"));
		let fail = () => {};
		mocks.patch.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new CloudCpError("forbidden", { status: 403 })); }));
		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => {
			project = { ...project, identity: { ...project.identity!, objective } };
			return { project };
		});
		useUiStore.getState().openProjectSettings("project", { cloudOrgId: "org" });
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><TooltipProvider><SettingsDialog /></TooltipProvider></QueryClientProvider>);
		const instructions = await screen.findByRole("textbox", { name: "Your instructions" });
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "!");
		await userEvent.click(screen.getByText("Orchestrator settings"));
		await screen.findByText(/^Saved/);
		await userEvent.type(instructions, "Be brief.");
		await userEvent.click(screen.getByRole("button", { name: "Agents" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
		mocks.me.mockResolvedValue(signedInAs("member"));
		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["cloud-org"] }); });
		await waitFor(() => expect(instructions).toBeDisabled());
		await act(async () => fail());
		await screen.findByText("forbidden");
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		expect(screen.getByRole("textbox", { name: "Objective" })).toBeDisabled();
		mocks.me.mockResolvedValue(signedInAs("owner"));
		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["cloud-org"] }); });
		await waitFor(() => expect(instructions).toBeEnabled());
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "!");
		await userEvent.click(screen.getByText("Orchestrator settings"));
		await waitFor(() => expect(project.identity!.objective).toBe("Keep CI green.!!"));
		await screen.findByText(/^Saved/);
		expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
	});

	it("lets a member edit their own private orchestrator, and only read a shared one", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		const offering = { providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", features: [] };
		mocks.me.mockResolvedValue({ user: { id: "user", displayName: "Sam", email: "sam@example.com" }, organizations: [{ id: "org", displayName: "Org", role: "member", offering }], offering });
		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => {
			project = { ...project, identity: { ...project.identity!, objective } };
			return { project };
		});
		mount("general", vi.fn(), true);
		const objective = await screen.findByRole("textbox", { name: "Objective" });
		const instructions = screen.getByRole("textbox", { name: "Your instructions" });
		await waitFor(() => expect(objective).toBeDisabled());
		expect(instructions).toBeDisabled();
		project = { ...project, privateOrchestrator: true };
		await act(async () => { await queryClient.invalidateQueries(); });
		await waitFor(() => expect(objective).toBeEnabled());
		await userEvent.type(objective, "!");
		await userEvent.type(instructions, "Be brief.");
		await userEvent.click(document.body);
		await waitFor(() => expect(mocks.identity).toHaveBeenCalledWith("org", "project", { objective: "Keep CI green.!" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith("org", "project", { config: { orchestratorRules: expect.stringContaining("Be brief.") } }));
	});

	it("keeps text put back during a save when settings are left without waiting", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		let finish = () => {};
		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => {
			await new Promise<void>((resolve) => { finish = resolve; });
			project = { ...project, identity: { ...project.identity!, objective } };
			return { project };
		});
		const view = mount("general", vi.fn(), true);
		const objective = await screen.findByRole("textbox", { name: "Objective" });
		await userEvent.type(objective, "!");
		await userEvent.click(document.body);
		await waitFor(() => expect(mocks.identity).toHaveBeenCalledTimes(1));
		await userEvent.type(objective, "{Backspace}");
		view.unmount();
		await act(async () => finish());
		expect(project.identity!.objective).toBe("Keep CI green.!");
		mount("general", vi.fn(), true);
		expect(await screen.findByRole("textbox", { name: "Objective" })).toHaveValue("Keep CI green.");
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
	});

	it.each([
		["put back", "{Backspace}", "Keep CI green."],
		["being saved", "", "Keep CI green.!"],
	])("shows the text %s when settings are reopened before the save ends", async (_, keys, kept) => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		let finish = () => {};
		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => {
			await new Promise<void>((resolve) => { finish = resolve; });
			project = { ...project, identity: { ...project.identity!, objective } };
			return { project };
		});
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const open = () => render(<QueryClientProvider client={queryClient}><TooltipProvider><ProjectSettingsForm projectId="project" cloudOrgId="org" section="general" asOrchestrator /></TooltipProvider></QueryClientProvider>);
		const view = open();
		const objective = await screen.findByRole("textbox", { name: "Objective" });
		await userEvent.type(objective, "!");
		await userEvent.click(document.body);
		await waitFor(() => expect(mocks.identity).toHaveBeenCalledTimes(1));
		if (keys) await userEvent.type(objective, keys);
		view.unmount();
		const again = open();
		expect(await screen.findByRole("textbox", { name: "Objective" })).toHaveValue(kept);
		again.unmount();
		open();
		const reopened = await screen.findByRole("textbox", { name: "Objective" });
		expect(reopened).toHaveValue(kept);
		await act(async () => finish());
		await waitFor(() => expect(screen.queryAllByRole("button", { name: "Discard" })).toHaveLength(keys ? 1 : 0));
		expect(reopened).toHaveValue(kept);
		if (keys) await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		expect(reopened).toHaveValue("Keep CI green.!");
	});

	it("waits for the save left running before sending an edit made after reopening", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		let finish = () => {};
		mocks.identity.mockImplementation(async (_org: string, _id: string, { objective }: { objective: string }) => {
			await new Promise<void>((resolve) => { finish = resolve; });
			project = { ...project, identity: { ...project.identity!, objective } };
			return { project };
		});
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const open = () => render(<QueryClientProvider client={queryClient}><TooltipProvider><ProjectSettingsForm projectId="project" cloudOrgId="org" section="general" asOrchestrator /></TooltipProvider></QueryClientProvider>);
		const view = open();
		await userEvent.type(await screen.findByRole("textbox", { name: "Objective" }), "!");
		await userEvent.click(document.body);
		await waitFor(() => expect(mocks.identity).toHaveBeenCalledTimes(1));
		view.unmount();
		open();
		const reopened = await screen.findByRole("textbox", { name: "Objective" });
		await userEvent.type(reopened, "?");
		await userEvent.click(document.body);
		await userEvent.click(screen.getByRole("switch", { name: "Show background updates" }));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 800)); });
		expect(mocks.identity).toHaveBeenCalledTimes(1);
		expect(mocks.patch).not.toHaveBeenCalled();
		await act(async () => finish());
		await waitFor(() => expect(mocks.identity).toHaveBeenCalledTimes(2));
		await act(async () => finish());
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
		expect(project.identity!.objective).toBe("Keep CI green.!?");
		expect(reopened).toHaveValue("Keep CI green.!?");
	});

	it("stops showing a save as running when it ends while settings are reopening", async () => {
		let finish = () => {};
		const save = (text: string) => new Promise<string>((resolve) => { finish = () => resolve(text); });
		const notes = <AutosaveTextField id="notes" draftKey="reopening" label="Notes" value="" normalize={(text) => text} save={save} />;
		const view = render(notes);
		await userEvent.type(screen.getByRole("textbox", { name: "Notes" }), "Hi");
		await userEvent.click(document.body);
		view.unmount();

		const EndsSaveMidRender = () => {
			finish();
			const end = performance.now() + 20;
			while (performance.now() < end);
			return null;
		};
		const container = document.body.appendChild(document.createElement("div"));
		const root = createRoot(container);
		const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
		environment.IS_REACT_ACT_ENVIRONMENT = false;
		try {
			startTransition(() => root.render(<>{notes}<EndsSaveMidRender /><span /></>));
			await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
			expect(screen.getByRole("textbox", { name: "Notes" })).toHaveValue("Hi");
		} finally {
			environment.IS_REACT_ACT_ENVIRONMENT = true;
			act(() => root.unmount());
			container.remove();
		}
	});

	it("keeps settings open when closing would clear the objective, until that is answered", async () => {
		project = { ...project, orchestratorMode: "v2", identity: { name: "Nova", color: "blue", objective: "Keep CI green.", setUp: true, nameSet: true } };
		useUiStore.getState().openProjectSettings("project", { cloudOrgId: "org" });
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={queryClient}><TooltipProvider><SettingsDialog /></TooltipProvider></QueryClientProvider>);
		const objective = await screen.findByRole("textbox", { name: "Objective" });
		await userEvent.clear(objective);
		await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
		await screen.findByText("Clear the objective?");
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(objective).toHaveValue("Keep CI green.");
		expect(useUiStore.getState().settingsModal).not.toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
		await waitFor(() => expect(useUiStore.getState().settingsModal).toBeNull());
		expect(mocks.identity).not.toHaveBeenCalled();
	});

	it("gives a V2 orchestrator's pull request settings their own page", async () => {
		mount("pullRequests", vi.fn(), true);
		await userEvent.click(await screen.findByRole("switch", { name: "Workers request a built-in review" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { workersRequestReview: true } }));
		expect(mocks.identity).not.toHaveBeenCalled();
	});

	it("turns on workers requesting review through the settings patch", async () => {
		mount("general");
		await userEvent.click(await screen.findByRole("switch", { name: "Workers request a built-in review" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { workersRequestReview: true } }));
	});

	it("turns off naming Orchestrator a commit co-author through the settings patch", async () => {
		mount("general");
		const toggle = await screen.findByRole("switch", { name: "Add Orchestrator as a commit co-author" });
		expect(toggle).toBeChecked();
		// The page is read by admins too, for every session's commits: it promises nothing about who "you" are.
		expect(screen.getByText("When enabled, commits the agents make in this project list the Orchestrator GitHub App as a co-author. The commit author does not change.")).toBeInTheDocument();
		await userEvent.click(toggle);
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { coAuthorCommits: false } }));
	});

	it("puts the co-author switch back on when the control plane does not support it yet", async () => {
		// A control plane from before the setting rejects it as unknown.
		mocks.patch.mockRejectedValueOnce(new CloudCpError("unsupported or null config.coAuthorCommits", { status: 422, code: "validation_error" }));
		useUiStore.setState({ globalToast: null, globalToasts: [] });
		mount("general");
		const toggle = await screen.findByRole("switch", { name: "Add Orchestrator as a commit co-author" });
		await userEvent.click(toggle);
		await waitFor(() => expect(useUiStore.getState().globalToast).toMatchObject({
			title: "This Orchestrator Cloud server does not support the co-author setting yet, so it stays on.", tone: "error",
		}));
		await waitFor(() => expect(toggle).toBeChecked());
		// Nothing else changed, so nothing else is sent, and the next edit does not resend the setting.
		expect(mocks.patch).toHaveBeenCalledTimes(1);
		await userEvent.click(screen.getByRole("switch", { name: "Workers request a built-in review" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { workersRequestReview: true } }));
	});

	describe("letting agents approve and merge pull requests", () => {
		const label = "Allow agents to approve and merge pull requests";
		const serve = (role: string, features: string[]) => mocks.me.mockResolvedValue({ organizations: [{ id: "org", name: "Org", role }], offering: { providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", features } });

		it.each([[], ["project.pullRequestApproval"]].map(features => ({ features })))("is hidden without the combined permission ($features)", async ({ features }) => {
			serve("owner", features);
			mount("general");
			await screen.findByRole("switch", { name: "Add Orchestrator as a commit co-author" });
			await waitFor(() => expect(mocks.me).toHaveBeenCalled());
			expect(screen.queryByRole("switch", { name: label })).not.toBeInTheDocument();
		});

		it("is off until an owner or admin turns it on, and can be turned off again", async () => {
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			mount("general");
			const toggle = await screen.findByRole("switch", { name: label });
			expect(toggle).not.toBeChecked();
			await userEvent.click(toggle);
			await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { allowPullRequestApprovalAndMerge: true } }));
			await userEvent.click(toggle);
			await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { allowPullRequestApprovalAndMerge: false } }));
		});

		it("goes back, saying why, and locks when the server refuses it, without holding back another edit", async () => {
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			const save = mocks.patch.getMockImplementation()!;
			mocks.patch.mockImplementation(async (org: string, id: string, patch: CloudCpProjectSettingsRequest) => {
				if (patch.config?.allowPullRequestApprovalAndMerge === undefined) return save(org, id, patch);
				serve("member", ["project.pullRequestApprovalAndMerge"]);
				throw new CloudCpError("You do not have permission to perform this action.", { status: 403, code: "forbidden" });
			});
			useUiStore.setState({ globalToast: null, globalToasts: [] });
			mount("general");
			const toggle = await screen.findByRole("switch", { name: label });
			const coAuthor = screen.getByRole("switch", { name: "Add Orchestrator as a commit co-author" });
			await userEvent.click(coAuthor);
			await userEvent.click(toggle);
			await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { coAuthorCommits: false } }));
			await waitFor(() => expect(toggle).toBeDisabled());
			expect(toggle).not.toBeChecked();
			expect(coAuthor).not.toBeChecked();
			expect(useUiStore.getState().globalToast).toMatchObject({
				title: "Only an organization owner or admin can allow agents to approve and merge pull requests. The setting was not changed.", tone: "error",
			});
		});

		it("shows what the server has when the answer to turning it on is lost", async () => {
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			const save = mocks.patch.getMockImplementation()!;
			mocks.patch.mockImplementationOnce(async (org: string, id: string, patch: CloudCpProjectSettingsRequest) => {
				await save(org, id, patch);
				throw new CloudCpError("network", { status: 0, code: "network" });
			});
			mount("general");
			const toggle = await screen.findByRole("switch", { name: label });
			await userEvent.click(toggle);
			await waitFor(() => expect(toggle).toBeEnabled());
			expect(toggle).toBeChecked();
			await userEvent.click(toggle);
			await waitFor(() => expect(project.config.allowPullRequestApprovalAndMerge).toBe(false));
		});

		it.each([false, true])("never claims off while the server cannot say so (was on: %s)", async (allowed) => {
			project.config = { ...project.config, allowPullRequestApprovalAndMerge: allowed };
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			useUiStore.setState({ globalToast: null, globalToasts: [] });
			mount("general");
			const toggle = await screen.findByRole("switch", { name: label });
			const offline = new CloudCpError("offline", { status: 0, code: "network" });
			mocks.patch.mockRejectedValueOnce(offline);
			mocks.get.mockRejectedValueOnce(offline);
			await userEvent.click(toggle);
			await waitFor(() => expect(toggle).toBeEnabled());
			expect(toggle).toBeChecked();
			expect(useUiStore.getState().globalToast?.title).toMatch(/^Could not confirm this change/);
			await userEvent.click(toggle);
			await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { allowPullRequestApprovalAndMerge: false } }));
			await waitFor(() => expect(toggle).not.toBeChecked());
		});

		it("keeps showing on while a failed change to off is being checked, for a limited time, and the form stays usable", async () => {
			project.config = { ...project.config, allowPullRequestApprovalAndMerge: true };
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			const deadline = new AbortController();
			const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
			try {
				mount("general");
				const toggle = await screen.findByRole("switch", { name: label });
				await waitFor(() => expect(toggle).toBeEnabled());
				mocks.patch.mockRejectedValueOnce(new CloudCpError("offline", { status: 0, code: "network" }));
				const reads = mocks.get.mock.calls.length;
				mocks.get.mockImplementationOnce((_org: string, _id: string, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				}));
				await userEvent.click(toggle);
				await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(reads + 1));
				await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
				expect(toggle).toBeChecked();
				expect(screen.getByRole("switch", { name: "Add Orchestrator as a commit co-author" })).toBeEnabled();
				act(() => deadline.abort());
				await waitFor(() => expect(toggle).toBeEnabled());
				expect(toggle).toBeChecked();
			} finally {
				timeout.mockRestore();
			}
		});

		const showSection = (view: ReturnType<typeof mount>, section: "general" | "agents") => view.rerender(<QueryClientProvider client={queryClient}><TooltipProvider><ProjectSettingsForm projectId="project" cloudOrgId="org" section={section} onSaveState={vi.fn()} /></TooltipProvider></QueryClientProvider>);

		it("stays on and locked until off is confirmed, also when the page is left and opened again", async () => {
			project.config = { ...project.config, allowPullRequestApprovalAndMerge: true };
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			const save = mocks.patch.getMockImplementation()!;
			let answer: (() => void) | undefined;
			mocks.patch.mockImplementationOnce((org: string, id: string, patch: CloudCpProjectSettingsRequest) => new Promise((resolve) => { answer = () => resolve(save(org, id, patch)); }));
			const view = mount("general");
			await waitFor(() => expect(screen.getByRole("switch", { name: label })).toBeEnabled());
			await userEvent.click(screen.getByRole("switch", { name: label }));
			await waitFor(() => expect(answer).toBeDefined());
			showSection(view, "agents");
			await waitFor(() => expect(screen.queryByRole("switch", { name: label })).not.toBeInTheDocument());
			showSection(view, "general");
			const toggle = await screen.findByRole("switch", { name: label });
			await waitFor(() => expect(queryClient.isFetching()).toBe(0));
			expect(toggle).toBeChecked();
			expect(toggle).toBeDisabled();
			await act(async () => answer?.());
			await waitFor(() => expect(toggle).toBeEnabled());
			expect(toggle).not.toBeChecked();
			showSection(view, "agents");
			await waitFor(() => expect(screen.queryByRole("switch", { name: label })).not.toBeInTheDocument());
			mocks.get.mockRejectedValueOnce(new CloudCpError("offline", { status: 0, code: "network" }));
			showSection(view, "general");
			await waitFor(() => expect(screen.getByRole("switch", { name: label })).toBeEnabled());
			expect(screen.getByRole("switch", { name: label })).not.toBeChecked();
		});

		it.each([
			{ wanted: true, applied: false, title: "Save failed" },
			{ wanted: false, applied: true, title: undefined },
		])("tells what the server answered when the page is left during the check (turned on: $wanted)", async ({ wanted, applied, title }) => {
			project.config = { ...project.config, allowPullRequestApprovalAndMerge: !wanted };
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			useUiStore.setState({ globalToast: null, globalToasts: [] });
			const view = mount("general");
			const toggle = await screen.findByRole("switch", { name: label });
			await waitFor(() => expect(toggle).toBeEnabled());
			const save = mocks.patch.getMockImplementation()!;
			mocks.patch.mockImplementationOnce(async (org: string, id: string, patch: CloudCpProjectSettingsRequest) => {
				if (applied) await save(org, id, patch);
				throw new CloudCpError("offline", { status: 0, code: "network" });
			});
			const read = mocks.get.getMockImplementation()!;
			let answer: (() => void) | undefined;
			mocks.get.mockImplementationOnce((...args: unknown[]) => new Promise((resolve) => { answer = () => resolve(read(...args)); }));
			await userEvent.click(toggle);
			await waitFor(() => expect(answer).toBeDefined());
			showSection(view, "agents");
			await waitFor(() => expect(screen.queryByRole("switch", { name: label })).not.toBeInTheDocument());
			await act(async () => answer?.());
			await waitFor(() => expect(queryClient.isFetching()).toBe(0));
			expect(useUiStore.getState().globalToast?.title).toBe(title);
		});

		it("shows on when its own read fails but the project says on", async () => {
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			const view = mount("general");
			await waitFor(() => expect(screen.getByRole("switch", { name: label })).toBeEnabled());
			expect(screen.getByRole("switch", { name: label })).not.toBeChecked();
			showSection(view, "agents");
			await waitFor(() => expect(screen.queryByRole("switch", { name: label })).not.toBeInTheDocument());
			project = { ...project, config: { ...project.config, allowPullRequestApprovalAndMerge: true } };
			await act(() => queryClient.refetchQueries({ queryKey: ["cloud-project-settings"] }));
			mocks.get.mockRejectedValue(new CloudCpError("offline", { status: 0, code: "network" }));
			showSection(view, "general");
			await waitFor(() => expect(screen.getByRole("switch", { name: label })).toBeEnabled());
			expect(screen.getByRole("switch", { name: label })).toBeChecked();
		});

		it("is not put back by a late answer to another save", async () => {
			serve("admin", ["project.pullRequestApprovalAndMerge"]);
			mocks.orgCoderConfig = { baseUrl: "https://coder.test", templateId: "tpl-1" };
			const save = mocks.patch.getMockImplementation()!;
			let answer: (() => void) | undefined;
			mocks.patch.mockImplementationOnce(async (org: string, id: string, patch: CloudCpProjectSettingsRequest) => {
				const response = await save(org, id, patch);
				return new Promise((resolve) => { answer = () => resolve(response); });
			});
			mount("general");
			await userEvent.click(await screen.findByRole("button", { name: "Edit Workspace name prefix" }));
			await userEvent.type(screen.getByRole("textbox", { name: "Workspace name prefix" }), "acme");
			await waitFor(() => expect(answer).toBeDefined());
			const toggle = screen.getByRole("switch", { name: label });
			await userEvent.click(toggle);
			await waitFor(() => expect(project.config.allowPullRequestApprovalAndMerge).toBe(true));
			await act(async () => answer?.());
			await waitFor(() => expect(queryClient.isMutating()).toBe(0));
			expect(toggle).toBeChecked();
		});

		it("goes by the role in the project's organization, not in the active one", async () => {
			const offering = { providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", features: ["project.pullRequestApprovalAndMerge"] };
			mocks.me.mockResolvedValue({ activeOrganizationId: "active", organizations: [{ id: "active", name: "Active", role: "owner", offering }, { id: "org", name: "Project's", role: "member", offering }] });
			mount("general");
			await screen.findByRole("switch", { name: label });
			await waitFor(() => expect(queryClient.isFetching()).toBe(0));
			expect(screen.getByRole("switch", { name: label })).toBeDisabled();
		});

		it("is locked for a member", async () => {
			serve("member", ["project.pullRequestApprovalAndMerge"]);
			mount("general");
			await screen.findByRole("switch", { name: label });
			await waitFor(() => expect(queryClient.isFetching()).toBe(0));
			expect(screen.getByRole("switch", { name: label })).toBeDisabled();
			expect(screen.getByRole("switch", { name: "Add Orchestrator as a commit co-author" })).toBeEnabled();
		});
	});

	it("puts issue intake back when the control plane does not support the label yet", async () => {
		project.config = { ...project.config, trackerIntake: { enabled: true, assignee: "octo" } };
		mocks.patch.mockRejectedValueOnce(new CloudCpError("unsupported or null trackerIntake.label", { status: 422, code: "validation_error" }));
		useUiStore.setState({ globalToast: null, globalToasts: [] });
		mount("general");
		await userEvent.click(await screen.findByRole("button", { name: "Add label" }));
		await userEvent.type(screen.getByLabelText("Label"), "self-merge-candidate");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(useUiStore.getState().globalToast).toMatchObject({
			title: "This Orchestrator Cloud server does not support an intake label yet, so issue intake stays as it was.", tone: "error",
		}));
		expect(mocks.patch).toHaveBeenCalledWith("org", "project", { config: { trackerIntake: { label: "self-merge-candidate" } } });
		expect(await screen.findByRole("button", { name: "Add label" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("switch", { name: "Enable issue intake" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { trackerIntake: { enabled: false } } }));
		expect(mocks.patch).toHaveBeenCalledTimes(2);
	});

	it.each([
		["a control plane without the label", "self-merge-candidate", "unsupported or null trackerIntake.label"],
		["a label the control plane refuses", "fix,me", "trackerIntake.label must be at most 200 characters without commas"],
	])("turns issue intake off in the same save as a label edit on %s", async (_name, label, refusal) => {
		project.config = { ...project.config, trackerIntake: { enabled: true, assignee: "octo" } };
		const merge = mocks.patch.getMockImplementation()!;
		mocks.patch.mockImplementation(async (orgId: string, projectId: string, patch: CloudCpProjectSettingsRequest) => {
			if (patch.config?.trackerIntake?.label !== undefined) throw new CloudCpError(refusal, { status: 422, code: "validation_error" });
			return merge(orgId, projectId, patch);
		});
		mount("general");
		await userEvent.click(await screen.findByRole("button", { name: "Add label" }));
		await userEvent.type(screen.getByLabelText("Label"), label);
		await userEvent.keyboard("{Enter}");
		await userEvent.click(screen.getByRole("switch", { name: "Enable issue intake" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith("org", "project", { config: { trackerIntake: { enabled: false } } }));
		await waitFor(() => expect(screen.getByRole("switch", { name: "Enable issue intake" })).not.toBeChecked());
		expect(mocks.patch).toHaveBeenCalledTimes(1);
	});

	// Only an older control plane's exact rejection of the unknown setting puts
	// the switch back; any other failure, even one naming the setting, is a
	// failure to save.
	it.each([
		["an outage", new CloudCpError("Cloud is unavailable", { status: 503, code: "unavailable" })],
		["an outage that names the setting", new CloudCpError("Failed to persist coAuthorCommits", { status: 503, code: "unavailable" })],
		["another validation error on the setting", new CloudCpError("coAuthorCommits must be a boolean", { status: 422, code: "validation_error" })],
		["the older rejection with another status", new CloudCpError("unsupported or null config.coAuthorCommits", { status: 400, code: "validation_error" })],
		["the older rejection with another code", new CloudCpError("unsupported or null config.coAuthorCommits", { status: 422, code: "invalid_request" })],
		["the older message without a control plane answer", new Error("unsupported or null config.coAuthorCommits")],
	])("still reports %s when saving the co-author setting", async (_name, failure) => {
		mocks.patch.mockRejectedValueOnce(failure);
		useUiStore.setState({ globalToast: null, globalToasts: [] });
		const onSaveState = vi.fn();
		mount("general", onSaveState);
		const toggle = await screen.findByRole("switch", { name: "Add Orchestrator as a commit co-author" });
		await userEvent.click(toggle);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: failure.message })));
		expect(toggle).not.toBeChecked();
		expect(mocks.patch).toHaveBeenCalledTimes(1);
		expect(useUiStore.getState().globalToast).toBeNull();
	});
});

describe("Cloud project Coder template", () => {
	const renderCoder = (config: CloudCpProject["config"] = {}) => render(<QueryClientProvider client={new QueryClient()}><CloudProjectCoderSettings project={{ ...project, config }} /></QueryClientProvider>);

	it("shows the project's Coder template and size", () => {
		renderCoder({ coder: { templateId: "tpl-1", size: "medium" } });
		expect(screen.getByText("Azure Linux")).toBeInTheDocument();
		// The id stays available, secondary to the name.
		expect(screen.getByTestId("coder-template-id")).toHaveTextContent("tpl-1");
		expect(screen.getByText("Azure Linux").parentElement).toHaveAttribute("title", "tpl-1");
		expect(screen.getByText("medium")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("falls back to the template id when the template list doesn't have it", () => {
		mocks.templates = [];
		renderCoder({ coder: { templateId: "4b1f0c3e-0000-4000-8000-000000000001" } });
		expect(screen.getByText("4b1f0c3e-0000-4000-8000-000000000001")).toBeInTheDocument();
		expect(screen.queryByTestId("coder-template-id")).not.toBeInTheDocument();
	});

	it("flags a template-less project when the org's own Coder has no default template", () => {
		mocks.orgCoderConfig = { baseUrl: "https://coder.acme.test" };
		renderCoder();
		expect(screen.getByRole("alert")).toHaveTextContent("No template. Workers can't start");
	});

	it("shows the inherited default when the org has no bring-your-own Coder", () => {
		renderCoder();
		expect(screen.getByText("Default template")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("shows the inherited default when the org's own Coder sets a default template", () => {
		mocks.orgCoderConfig = { baseUrl: "https://coder.acme.test", templateId: "tpl-1" };
		renderCoder();
		expect(screen.getByText("Default template")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("shows the template on the cloud project's General settings", async () => {
		mocks.templates = [{ id: "preserve", name: "preserve", displayName: "Preserved template" }];
		mount("general");
		expect(await screen.findByText("Preserved template")).toBeInTheDocument();
	});

	it("edits the workspace name prefix through the settings patch, only when it changes", async () => {
		mocks.orgCoderConfig = { baseUrl: "https://coder.acme.test" };
		project.config.coder = { templateId: "tpl-1" };
		mount("general");
		await userEvent.click(await screen.findByRole("button", { name: "Edit Workspace name prefix" }));
		expect(screen.getByText("Applies to new sessions. Workspaces are named <prefix>-o-<id> / <prefix>-w-<word>-<id>; empty uses the project name.")).toBeInTheDocument();
		const prefix = screen.getByRole("textbox", { name: "Workspace name prefix" });
		await userEvent.type(prefix, "acme");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { coder: { workspaceNamePrefix: "acme" } } }));
		expect(mocks.patch).toHaveBeenCalledTimes(1);
		expect(project.config.coder).toEqual({ templateId: "tpl-1", workspaceNamePrefix: "acme" });
	});

	it("clears the workspace name prefix back to the default", async () => {
		project.config.coder = { templateId: "tpl-1", workspaceNamePrefix: "team" };
		mount("general");
		await userEvent.click(await screen.findByRole("button", { name: "Edit Workspace name prefix" }));
		await userEvent.clear(screen.getByRole("textbox", { name: "Workspace name prefix" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { coder: { workspaceNamePrefix: "" } } }));
	});

	it("never sends an invalid workspace name prefix", async () => {
		mocks.orgCoderConfig = { baseUrl: "https://coder.acme.test" };
		project.config.coder = { templateId: "tpl-1" };
		mount("general");
		await userEvent.click(await screen.findByRole("button", { name: "Edit Workspace name prefix" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Workspace name prefix" }), "Team--");
		expect(await screen.findByRole("alert")).toHaveTextContent("Use up to 20 lowercase letters, numbers, or hyphens");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 800)); });
		expect(mocks.patch).not.toHaveBeenCalled();
	});

	it("shows no Coder settings at all to a B2C org", async () => {
		mocks.orgCoderConfig = { baseUrl: "https://coder.acme.test" };
		mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: { providers: ["freestyle"], defaultProvider: "freestyle", billingMode: "self_serve", kind: "b2c", features: [] } });
		project.config.coder = { templateId: "tpl-1", workspaceNamePrefix: "legacy" };
		mount("general");
		expect(await screen.findByRole("button", { name: "Edit Project name" })).toBeInTheDocument();
		await waitFor(() => expect(mocks.me).toHaveBeenCalled());
		expect(screen.queryByText("Coder template")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Edit Workspace name prefix" })).not.toBeInTheDocument();
	});

	it("shows Coder settings for a project set up on Coder before projects recorded their provider", async () => {
		mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: { providers: ["freestyle", "coder"], defaultProvider: "freestyle", billingMode: "contract", kind: "both", features: [] } });
		mount("general");
		expect(await screen.findByText("Coder template")).toBeInTheDocument();
	});

	it("shows Coder settings for a project stored on Coder when the org offers both", async () => {
		mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: { providers: ["freestyle", "coder"], defaultProvider: "freestyle", billingMode: "contract", kind: "both", features: [] } });
		project.config.sandboxProvider = "coder";
		mount("general");
		expect(await screen.findByText("Coder template")).toBeInTheDocument();
	});

	it("hides Coder settings for a project recorded on Freestyle when the org offers both", async () => {
		mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: { providers: ["freestyle", "coder"], defaultProvider: "freestyle", billingMode: "contract", kind: "both", features: [] } });
		project.config.sandboxProvider = "freestyle";
		mount("general");
		expect(await screen.findByRole("button", { name: "Edit Project name" })).toBeInTheDocument();
		await waitFor(() => expect(mocks.me).toHaveBeenCalled());
		expect(screen.queryByText("Coder template")).not.toBeInTheDocument();
	});

	it("falls back to /me sandboxProviders on an older control plane", async () => {
		mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], sandboxProviders: { available: ["coder"], default: "coder" } });
		mount("general");
		expect(await screen.findByText("Coder template")).toBeInTheDocument();
	});

	it("shows the workspace name prefix for a bring-your-own-Coder org", async () => {
		mocks.orgCoderConfig = { baseUrl: "https://coder.acme.test" };
		renderCoder();
		expect(await screen.findByRole("button", { name: "Edit Workspace name prefix" })).toBeInTheDocument();
	});

	it("hides the workspace name prefix for an org without its own Coder", async () => {
		project.config.coder = { templateId: "tpl-1" };
		mount("general");
		expect(await screen.findByText("Coder template")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Edit Workspace name prefix" })).not.toBeInTheDocument();
	});

	it("keeps an existing workspace name prefix editable so it can be cleared", async () => {
		project.config.coder = { templateId: "tpl-1", workspaceNamePrefix: "legacy" };
		mount("general");
		expect(await screen.findByRole("button", { name: "Edit Workspace name prefix" })).toBeInTheDocument();
	});
});

describe("Cloud project orchestrator placement", () => {
	// A B2B org that may run Coder as its own, on a control plane offering both.
	const withOrchestratorChoice = () => mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: {
		providers: ["coder", "freestyle"], defaultProvider: "coder", billingMode: "contract", kind: "both", features: ["orchestrator-on-coder"],
	} });

	it("is offered only when the org's offering lists orchestrator-on-coder", async () => {
		mount("general");
		expect(await screen.findByText("Coder template")).toBeInTheDocument();
		await waitFor(() => expect(mocks.me).toHaveBeenCalled());
		expect(screen.queryByRole("button", { name: "Orchestrator runs on" })).not.toBeInTheDocument();
	});

	it("defaults to the instant VM and keeps the orchestrator on Coder through the settings patch", async () => {
		withOrchestratorChoice();
		const view = mount("general");
		const placement = await screen.findByRole("button", { name: "Orchestrator runs on" });
		expect(placement).toHaveTextContent("Orchestrator VM (default)");
		expect(screen.getByText("Workers run on Coder either way. Applies to the next orchestrator you start.")).toBeInTheDocument();
		await choose("Orchestrator runs on", "Coder");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { orchestratorSandboxProvider: "coder" } }));
		expect(mocks.patch).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(screen.getByRole("button", { name: "Orchestrator runs on" })).toHaveTextContent("Coder"));
		expect(project.config.orchestratorSandboxProvider).toBe("coder");
		// The project's other settings are left alone.
		expect(project.config.coder).toEqual({ templateId: "preserve" });
		view.unmount();
		mount("general");
		expect(await screen.findByRole("button", { name: "Orchestrator runs on" })).toHaveTextContent("Coder");
	});

	it("moves a saved Coder orchestrator back to the instant VM, and sends nothing for the current choice", async () => {
		withOrchestratorChoice();
		project.config.orchestratorSandboxProvider = "coder";
		mount("general");
		expect(await screen.findByRole("button", { name: "Orchestrator runs on" })).toHaveTextContent("Coder");
		await choose("Orchestrator runs on", "Coder");
		expect(mocks.patch).not.toHaveBeenCalled();
		await choose("Orchestrator runs on", "Orchestrator VM (default)");
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { orchestratorSandboxProvider: "freestyle" } }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Orchestrator runs on" })).toHaveTextContent("Orchestrator VM (default)"));
	});

	it("keeps the saved choice and says why when the control plane refuses it", async () => {
		withOrchestratorChoice();
		mocks.patch.mockRejectedValueOnce(new CloudCpError("Your organization is not enabled to run orchestrators on Coder.", { status: 422, code: "provider_unavailable" }));
		mount("general");
		await screen.findByRole("button", { name: "Orchestrator runs on" });
		await choose("Orchestrator runs on", "Coder");
		expect(await screen.findByRole("alert")).toHaveTextContent("Your organization is not enabled to run orchestrators on Coder.");
		expect(screen.getByRole("button", { name: "Orchestrator runs on" })).toHaveTextContent("Orchestrator VM (default)");
		expect(project.config.orchestratorSandboxProvider).toBeUndefined();
	});

	it("is not offered for a project whose sessions run on the instant VM", async () => {
		withOrchestratorChoice();
		project.config.sandboxProvider = "freestyle";
		mount("general");
		expect(await screen.findByRole("button", { name: "Edit Project name" })).toBeInTheDocument();
		await waitFor(() => expect(mocks.me).toHaveBeenCalled());
		expect(screen.queryByText("Coder template")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Orchestrator runs on" })).not.toBeInTheDocument();
	});
});

describe("Cloud project Coder template options", () => {
	const templateParameters = [
		{ name: "region", displayName: "Region", type: "string", mutable: true, required: false, defaultValue: "eu" },
		{ name: "docker", displayName: "Docker", type: "bool", mutable: true, required: false, defaultValue: "false" },
	];
	// The shared cloud-client schema predates `coder.parameters`.
	const withSavedParameters = { templateId: "tpl-1", parameters: { region: "us" } } as CloudCpProject["config"]["coder"];

	it("edits saved template options, sending the whole map so saved values survive", async () => {
		mocks.templateParameters.mockResolvedValue({ parameters: templateParameters });
		project.config.coder = withSavedParameters;
		mount("general");
		expect(await screen.findByText("Template options")).toBeInTheDocument();
		expect(mocks.templateParameters).toHaveBeenCalledWith("org", "tpl-1", expect.anything());
		expect(screen.getByText("Changes apply to new sessions.")).toBeInTheDocument();
		// The saved override wins over the template default.
		expect(screen.getByRole("textbox", { name: "Region" })).toHaveValue("us");
		expect(mocks.patch).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("switch", { name: "Docker" }));
		// The endpoint replaces coder.parameters, so the saved region goes too.
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { coder: { parameters: { region: "us", docker: "true" } } } }));
		expect(mocks.patch).toHaveBeenCalledTimes(1);
	});

	it("resets a saved option to the template default", async () => {
		mocks.templateParameters.mockResolvedValue({ parameters: templateParameters });
		project.config.coder = withSavedParameters;
		mount("general");
		const region = await screen.findByRole("textbox", { name: "Region" });
		await userEvent.clear(region);
		await userEvent.type(region, "eu");
		// Back at the default, region is simply left out of the map.
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { coder: { parameters: {} } } }));
	});

	it("hides template options when the control plane has no parameters route", async () => {
		mocks.templateParameters.mockRejectedValue(new CloudCpError("Not found", { status: 404 }));
		project.config.coder = { templateId: "tpl-1" };
		mount("general");
		expect(await screen.findByText("Coder template")).toBeInTheDocument();
		await waitFor(() => expect(mocks.templateParameters).toHaveBeenCalled());
		expect(screen.queryByText("Template options")).not.toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("never asks for template options on a non-Coder project", async () => {
		mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: { providers: ["freestyle", "coder"], defaultProvider: "freestyle", billingMode: "contract", kind: "both", features: [] } });
		project.config.coder = { templateId: "tpl-1" };
		project.config.sandboxProvider = "freestyle";
		mount("general");
		expect(await screen.findByRole("button", { name: "Edit Project name" })).toBeInTheDocument();
		await waitFor(() => expect(mocks.me).toHaveBeenCalled());
		expect(mocks.templateParameters).not.toHaveBeenCalled();
		expect(screen.queryByText("Template options")).not.toBeInTheDocument();
	});
});

describe("Cloud project sandbox settings", () => {
	// A control plane with sandbox settings says whether the user may edit them.
	beforeEach(() => { project = { ...project, canEditSandbox: true }; });

	it("does not claim a value when the control plane has no sandbox settings", async () => {
		// A server from before them sends no canEditSandbox and no keys, and its
		// agents can in fact use sudo: an off switch would say otherwise.
		const { canEditSandbox: _absent, ...older } = project;
		project = older;
		mount("sandbox");
		expect(await screen.findByText("Agents can use sudo")).toBeInTheDocument();
		expect(await screen.findByText("Docker (Coder sandboxes)")).toBeInTheDocument();
		expect(screen.queryByRole("switch")).not.toBeInTheDocument();
		expect(screen.getAllByText("Not supported by this Orchestrator Cloud server yet.")).toHaveLength(2);
		expect(screen.getByText(/Saved logins are turned off in sandboxes where agents can use sudo/)).toBeInTheDocument();
		expect(mocks.patch).not.toHaveBeenCalled();
	});

	it("shows Docker on when the project has no sandboxDocker key, and sudo off", async () => {
		mount("sandbox");
		expect(await screen.findByRole("switch", { name: "Docker (Coder sandboxes)" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Agents can use sudo" })).not.toBeChecked();
		expect(screen.getByText(/Takes effect for new sandboxes/)).toBeInTheDocument();
		expect(screen.getByText(/Saved logins are turned off in sandboxes where agents can use sudo/)).toBeInTheDocument();
		expect(screen.getByText(/Applies to workers started after you change it/)).toBeInTheDocument();
	});

	it("shows Docker off when the project says false", async () => {
		project.config.sandboxDocker = false;
		mount("sandbox");
		expect(await screen.findByRole("switch", { name: "Docker (Coder sandboxes)" })).not.toBeChecked();
	});

	it("saves each switch with only its own key", async () => {
		mount("sandbox");
		await userEvent.click(await screen.findByRole("switch", { name: "Docker (Coder sandboxes)" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { sandboxDocker: false } }));
		await waitFor(() => expect(screen.getByRole("switch", { name: "Docker (Coder sandboxes)" })).not.toBeChecked());
		await userEvent.click(screen.getByRole("switch", { name: "Agents can use sudo" }));
		await waitFor(() => expect(mocks.patch).toHaveBeenLastCalledWith("org", "project", { config: { agentsCanUseSudo: true } }));
		await waitFor(() => expect(screen.getByRole("switch", { name: "Agents can use sudo" })).toBeChecked());
		expect(mocks.patch).toHaveBeenCalledTimes(2);
	});

	it("says so when the control plane does not know the key yet", async () => {
		mocks.patch.mockRejectedValueOnce(new CloudCpError("unsupported or null config.agentsCanUseSudo", { status: 422, code: "validation_error" }));
		mount("sandbox");
		const sudo = await screen.findByRole("switch", { name: "Agents can use sudo" });
		await userEvent.click(sudo);
		expect(await screen.findByText("Not supported by this Orchestrator Cloud server yet.")).toBeInTheDocument();
		expect(sudo).not.toBeChecked();
		expect(sudo).toBeDisabled();
		expect(screen.getByRole("switch", { name: "Docker (Coder sandboxes)" })).toBeEnabled();
	});

	it("shows the server's error inline and puts the switch back", async () => {
		mocks.patch.mockRejectedValueOnce(new CloudCpError("Only org admins can change sandbox settings", { status: 403, code: "forbidden" }));
		mount("sandbox");
		const docker = await screen.findByRole("switch", { name: "Docker (Coder sandboxes)" });
		await userEvent.click(docker);
		const alert = await screen.findByRole("alert");
		// The description stays; a translated line goes under it, the server's words in its tooltip.
		expect(alert).toHaveTextContent("Save failed");
		expect(alert).toHaveAttribute("title", "Only org admins can change sandbox settings");
		expect(screen.getByText(/Takes effect for new sandboxes/)).toBeInTheDocument();
		expect(docker).toBeChecked();
		expect(docker).toBeEnabled();
	});

	it("hides Docker but keeps sudo for a project that does not run on Coder", async () => {
		mocks.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [], offering: { providers: ["freestyle"], defaultProvider: "freestyle", billingMode: "self_serve", kind: "b2c", features: [] } });
		mount("sandbox");
		expect(await screen.findByRole("switch", { name: "Agents can use sudo" })).toBeInTheDocument();
		await waitFor(() => expect(mocks.me).toHaveBeenCalled());
		expect(screen.queryByRole("switch", { name: "Docker (Coder sandboxes)" })).not.toBeInTheDocument();
	});

	it("shows both switches read-only when the server says this user cannot edit them", async () => {
		project = { ...project, canEditSandbox: false };
		mount("sandbox");
		const docker = await screen.findByRole("switch", { name: "Docker (Coder sandboxes)" });
		const sudo = screen.getByRole("switch", { name: "Agents can use sudo" });
		expect(docker).toBeDisabled();
		expect(sudo).toBeDisabled();
		expect(screen.getAllByText("Only the project's creator or an org owner or admin can change this.")).toHaveLength(2);
		// The read-only line adds to each description instead of replacing it.
		expect(screen.getByText(/Saved logins are turned off in sandboxes where agents can use sudo/)).toBeInTheDocument();
		expect(screen.getByText(/Takes effect for new sandboxes/)).toBeInTheDocument();
	});

	it("shows another 403 inline and keeps the switch editable", async () => {
		mocks.patch.mockRejectedValueOnce(new CloudCpError("Forbidden by policy", { status: 403, code: "forbidden" }));
		mount("sandbox");
		const sudo = await screen.findByRole("switch", { name: "Agents can use sudo" });
		expect(sudo).toBeEnabled();
		await userEvent.click(sudo);
		const alert = await screen.findByRole("alert");
		// The description stays; a translated line goes under it, the server's words in its tooltip.
		expect(alert).toHaveTextContent("Save failed");
		expect(alert).toHaveAttribute("title", "Forbidden by policy");
		expect(screen.getByText(/Saved logins are turned off in sandboxes where agents can use sudo/)).toBeInTheDocument();
		expect(sudo).not.toBeChecked();
		expect(sudo).toBeEnabled();
	});

	it("goes read-only when a save is refused with sandbox_settings_forbidden", async () => {
		mocks.patch.mockRejectedValueOnce(new CloudCpError("only the project's creator or an organization owner or admin can change Docker or sudo", { status: 403, code: "sandbox_settings_forbidden" }));
		// The read after the refusal agrees: this user may not edit.
		let reads = 0;
		mocks.get.mockImplementation(async () => { reads += 1; return { project: reads > 1 ? { ...project, canEditSandbox: false } : project }; });
		mount("sandbox");
		const sudo = await screen.findByRole("switch", { name: "Agents can use sudo" });
		await userEvent.click(sudo);
		await waitFor(() => expect(sudo).toBeDisabled());
		expect(sudo).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Docker (Coder sandboxes)" })).toBeDisabled();
		expect(screen.getAllByText("Only the project's creator or an org owner or admin can change this.")).toHaveLength(2);
		expect(screen.queryByText(/only the project's creator or an organization owner/)).not.toBeInTheDocument();
	});

	it("goes read-only when a save answers that this user can no longer edit", async () => {
		mocks.patch.mockImplementationOnce(async (_org: string, _id: string, patch: CloudCpProjectSettingsRequest) => {
			project = { ...project, config: { ...project.config, ...patch.config } as CloudCpProject["config"], canEditSandbox: false };
			return { project };
		});
		mount("sandbox");
		await userEvent.click(await screen.findByRole("switch", { name: "Agents can use sudo" }));
		await waitFor(() => expect(screen.getByRole("switch", { name: "Docker (Coder sandboxes)" })).toBeDisabled());
		expect(screen.getByRole("switch", { name: "Agents can use sudo" })).toBeChecked();
	});

	it("keeps both switches disabled while either one saves, so saves cannot overlap", async () => {
		let finish: (() => void) | undefined;
		mocks.patch.mockImplementationOnce((_org: string, _id: string, patch: CloudCpProjectSettingsRequest) => new Promise((resolve) => {
			finish = () => { project = { ...project, config: { ...project.config, ...patch.config } as CloudCpProject["config"] }; resolve({ project }); };
		}));
		mount("sandbox");
		await userEvent.click(await screen.findByRole("switch", { name: "Docker (Coder sandboxes)" }));
		await waitFor(() => expect(screen.getByRole("switch", { name: "Agents can use sudo" })).toBeDisabled());
		act(() => finish?.());
		await waitFor(() => expect(screen.getByRole("switch", { name: "Agents can use sudo" })).toBeEnabled());
		expect(screen.getByRole("switch", { name: "Docker (Coder sandboxes)" })).not.toBeChecked();
		expect(mocks.patch).toHaveBeenCalledTimes(1);
	});

	it("turns editable again when a fresh read says the user can edit after a refused save", async () => {
		project = { ...project, canEditSandbox: true };
		mocks.patch.mockRejectedValueOnce(new CloudCpError("only the project's creator or an organization owner or admin can change Docker or sudo", { status: 403, code: "sandbox_settings_forbidden" }));
		// The read after the refusal answers that the role was restored.
		let reads = 0;
		mocks.get.mockImplementation(async () => { reads += 1; return { project: { ...project } }; });
		mount("sandbox");
		const sudo = await screen.findByRole("switch", { name: "Agents can use sudo" });
		await userEvent.click(sudo);
		await waitFor(() => expect(reads).toBeGreaterThan(1));
		await waitFor(() => expect(screen.getByRole("switch", { name: "Agents can use sudo" })).toBeEnabled());
		expect(screen.queryByText("Only the project's creator or an org owner or admin can change this.")).not.toBeInTheDocument();
	});

	it("stays read-only when the fresh read after a refused save says the user still cannot edit", async () => {
		mocks.patch.mockRejectedValueOnce(new CloudCpError("only the project's creator or an organization owner or admin can change Docker or sudo", { status: 403, code: "sandbox_settings_forbidden" }));
		let reads = 0;
		mocks.get.mockImplementation(async () => { reads += 1; return { project: reads > 1 ? { ...project, canEditSandbox: false } : project }; });
		mount("sandbox");
		await userEvent.click(await screen.findByRole("switch", { name: "Agents can use sudo" }));
		await waitFor(() => expect(reads).toBeGreaterThan(1));
		await waitFor(() => expect(screen.getAllByText("Only the project's creator or an org owner or admin can change this.")).toHaveLength(2));
		expect(screen.getByRole("switch", { name: "Agents can use sudo" })).toBeDisabled();
	});
});
