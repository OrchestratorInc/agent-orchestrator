import { useState, type ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { TooltipProvider } from "./ui/tooltip";

function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

const { getMock, putMock, patchMock, postMock, navigateMock, closeSettingsMock, openGlobalSettingsMock, setOrchestratorReplacementErrorMock, captureOrchestratorReplacementFailureMock, ensureAgentReadinessMock, trackerIntakeGate, commitAttributionGate, modelVisibilityGate, defaultPermissionsGate, applySelectionMock } = vi.hoisted(() => ({
	applySelectionMock: vi.fn(),
	getMock: vi.fn(),
	putMock: vi.fn(),
	patchMock: vi.fn(),
	postMock: vi.fn(),
	navigateMock: vi.fn(),
	closeSettingsMock: vi.fn(),
	openGlobalSettingsMock: vi.fn(),
	setOrchestratorReplacementErrorMock: vi.fn(),
	captureOrchestratorReplacementFailureMock: vi.fn(),
	ensureAgentReadinessMock: vi.fn(),
	trackerIntakeGate: { enabled: true },
	commitAttributionGate: { enabled: false },
	modelVisibilityGate: { disabledModels: [] as string[] },
	defaultPermissionsGate: { claude: undefined as string | undefined },
}));

vi.mock("../lib/apply-orchestrator-selection", async (importOriginal) => ({ ...await importOriginal<typeof import("../lib/apply-orchestrator-selection")>(), applyOrchestratorSelection: applySelectionMock }));

vi.mock("../hooks/useAgentReadinessQuery", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useAgentReadinessQuery")>();
	return { ...actual, useEnsureAgentReadiness: ensureAgentReadinessMock };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return {
		...actual,
		useNavigate: () => navigateMock,
	};
});

vi.mock("../stores/ui-store", () => ({
	useUiStore: (selector: (state: Record<string, unknown>) => unknown) =>
		selector({
			closeSettings: closeSettingsMock,
			openGlobalSettings: openGlobalSettingsMock,
			setOrchestratorReplacementError: setOrchestratorReplacementErrorMock,
		}),
}));

vi.mock("../lib/orchestrator-replacement-telemetry", () => ({
	captureOrchestratorReplacementFailure: captureOrchestratorReplacementFailureMock,
}));

vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { trackerIntakeEnabled: trackerIntakeGate.enabled, commitAttribution: commitAttributionGate.enabled, harnessDefaults: { codex: { disabledModels: modelVisibilityGate.disabledModels }, "claude-code": { permissions: defaultPermissionsGate.claude } } }, isLoading: false, error: undefined }),
}));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		GET: getMock,
		PUT: putMock,
		PATCH: patchMock,
		POST: postMock,
	},
	hasTrustedApiBaseUrl: () => false,
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && "code" in error
			? String((error as { code: unknown }).code)
			: undefined,
	apiErrorRequestId: (error: unknown) =>
		typeof error === "object" && error !== null && "requestId" in error
			? String((error as { requestId: unknown }).requestId)
			: undefined,
	apiErrorDetails: (error: unknown) =>
		typeof error === "object" && error !== null && "details" in error
			? (error as { details: Record<string, unknown> }).details
			: undefined,
	apiErrorMessage: (error: unknown) => {
		if (error instanceof Error) return error.message;
		if (typeof error === "object" && error !== null && "message" in error) {
			return String((error as { message: unknown }).message);
		}
		return "Request failed";
	},
}));

import { ProjectSettingsForm, type ProjectSettingsSaveState, type ProjectSettingsSection } from "./ProjectSettingsForm";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import type { WorkspaceSummary } from "../types/workspace";
import { OrchestratorBusyError } from "../lib/apply-orchestrator-selection";

async function beginEdit(label: string) {
	await userEvent.click(await screen.findByRole("button", { name: `Edit ${label}` }));
	return screen.getByLabelText(label);
}

function TestProjectSettings({
	projectId,
	section,
	asOrchestrator,
}: {
	projectId: string;
	section?: ProjectSettingsSection;
	asOrchestrator?: boolean;
}) {
	const [saveState, setSaveState] = useState<ProjectSettingsSaveState>({
		phase: "idle",
	});
	return (
		<>
			<ProjectSettingsForm projectId={projectId} section={section} onSaveState={setSaveState} asOrchestrator={asOrchestrator} />
			{saveState.error && <span>{saveState.error}</span>}
			{saveState.phase === "saved" && <span>{"Saved"}</span>}
			{saveState.replacementError && <span>{`Orchestrator restart failed: ${saveState.replacementError}`}</span>}
		</>
	);
}

function renderSettings(projectId = "proj-1", workspaces?: WorkspaceSummary[], section?: ProjectSettingsSection, asOrchestrator?: boolean) {
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	queryClient.setQueryData(workspaceQueryKey, workspaces ?? []);
	render(
		<QueryClientProvider client={queryClient}>
			<TestProjectSettings projectId={projectId} section={section} asOrchestrator={asOrchestrator} />
		</QueryClientProvider>,
	);
	return queryClient;
}

async function chooseOption(trigger: HTMLElement, optionName: string) {
	await userEvent.click(trigger);
	const escaped = optionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	await userEvent.click(await screen.findByRole("menuitem", { name: new RegExp(`^${escaped}$`, "i") }));
}

async function chooseCustomModel(label: string, model: string) {
	await userEvent.click(screen.getByRole("button", { name: label }));
	await userEvent.type(screen.getByRole("searchbox", { name: `Search ${label.toLowerCase()}` }), model);
	await userEvent.click(screen.getByRole("menuitem", { name: `Use “${model}” as a custom model` }));
}

function submitSettings() {
	fireEvent.submit(document.getElementById("project-settings-form")!);
}


const agentCatalogResponse = {
	data: {
		agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("codex", "Codex"),
			agentReadiness("copilot", "GitHub Copilot"),
			agentReadiness("cursor", "Cursor"),
			agentReadiness("goose", "Goose"),
			agentReadiness("kilocode", "Kilo Code"),
			agentReadiness("kiro", "Kiro", { authentication: "unknown" }),
			agentReadiness("opencode", "OpenCode"),
			agentReadiness("pi", "Pi"),
		],
	},
	error: undefined,
};

function mockProject(project: Record<string, unknown>, agentResponse = agentCatalogResponse) {
	getMock.mockImplementation(async (path: string) => {
		if (path === "/api/v1/agents/readiness") return agentResponse;
		if (path === "/api/v1/agents/{agent}/models") {
			return {
				data: {
					agentId: "test-agent",
					selectionMode: "text",
					models: [],
					allowCustom: true,
					source: "manual",
					fetchedAt: "2026-07-31T00:00:00Z",
					stale: false,
				},
				error: undefined,
			};
		}
		return {
			data: {
				status: "ok",
				project,
			},
			error: undefined,
		};
	});
}

beforeEach(() => {
	getMock.mockReset();
	applySelectionMock.mockReset().mockImplementation(async (_session, selection) => selection.model);
	putMock.mockReset();
	postMock.mockReset();
	navigateMock.mockReset();
	closeSettingsMock.mockReset();
	openGlobalSettingsMock.mockReset();
	setOrchestratorReplacementErrorMock.mockReset();
	captureOrchestratorReplacementFailureMock.mockReset();
	ensureAgentReadinessMock.mockReset();
	trackerIntakeGate.enabled = true;
	commitAttributionGate.enabled = false;
	modelVisibilityGate.disabledModels = [];
	defaultPermissionsGate.claude = undefined;
	putMock.mockResolvedValue({ data: { project: {} }, error: undefined });
	postMock.mockResolvedValue({
		data: { orchestrator: { id: "proj-1-orch-2" } },
		error: undefined,
		response: { status: 200 },
	});
});

describe("ProjectSettingsForm", () => {
	it("saves a changed project setting without a submit action", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
				autoReview: false,
			},
		});

		renderSettings();
		await userEvent.click(await screen.findByRole("switch", { name: "Auto review PRs" }));
		await waitFor(() => expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", expect.objectContaining({
			body: expect.objectContaining({ config: expect.objectContaining({ autoReview: true }) }),
		})));
	});

	it("shows a model changed outside the page, and does not put the old one back on the next save", async () => {
		const project = {
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex", agentConfig: { model: "old-model" } }, orchestrator: { agent: "claude-code" }, autoReview: false },
		};
		mockProject(project);
		renderSettings("proj-1", undefined, "agents");
		expect(await screen.findByRole("button", { name: "Worker model" })).toHaveTextContent("old-model");
		mockProject({ ...project, config: { ...project.config, worker: { agent: "codex", agentConfig: { model: "orchestrator-pick" } } } });
		await waitFor(() => expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("orchestrator-pick"), { timeout: 4_500 });
		expect(putMock).not.toHaveBeenCalled();
		await chooseOption(screen.getByRole("button", { name: "Worker approval" }), "Bypass permissions");
		await waitFor(() => expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", expect.objectContaining({
			body: expect.objectContaining({ config: expect.objectContaining({ worker: { agent: "codex", agentConfig: { model: "orchestrator-pick", permissions: "bypass-permissions" } } }) }),
		})));
	}, 10_000);

	it("shows a model changed outside just after its own save was stored, though it read it before the save returned", async () => {
		const project = {
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex", agentConfig: { model: "old-model" } }, orchestrator: { agent: "claude-code" }, autoReview: false },
		};
		mockProject(project);
		let finish!: (result: object) => void;
		putMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
		renderSettings("proj-1", undefined, "agents");
		await chooseOption(await screen.findByRole("button", { name: "Worker approval" }), "Bypass permissions");
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const worker = { agent: "codex", agentConfig: { model: "orchestrator-pick", permissions: "bypass-permissions" } };
		const reads = () => getMock.mock.calls.filter(([path]) => path === "/api/v1/projects/{id}").length;
		const before = reads();
		mockProject({ ...project, config: { ...project.config, worker } });
		await waitFor(() => expect(reads()).toBeGreaterThan(before), { timeout: 4_500 });
		await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
		await act(async () => finish({ data: {} }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("orchestrator-pick"));
		await chooseOption(screen.getByRole("button", { name: "Worker approval" }), "Auto");
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(2));
		expect(putMock.mock.calls[1][1].body.config.worker.agentConfig).toEqual({ model: "orchestrator-pick", permissions: "auto" });
	}, 15_000);

	it.each([
		{ field: "Worker agent", selectedAgent: "codex", selectedLabel: "Codex" },
		{ field: "Orchestrator agent", selectedAgent: "claude-code", selectedLabel: "Claude Code" },
	])("shows the New Task agent list and opens management from $field", async ({ field, selectedAgent, selectedLabel }) => {
		const project = {
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
				reviewers: [{ harness: "codex" }],
			},
		};
		mockProject(project, {
			data: {
				agents: [
					agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" }),
					agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
					agentReadiness("cursor", "Cursor"),
					agentReadiness("opencode", "OpenCode"),
				],
			},
			error: undefined,
		});

		renderSettings("proj-1", undefined, "agents");
		const trigger = await screen.findByRole("button", { name: field });
		await userEvent.click(trigger);
		expect((await screen.findAllByRole("menuitem")).map((option) => option.textContent)).toEqual([
			"Cursor",
			"OpenCode",
			"Manage agents…",
		]);
		await userEvent.click(screen.getByRole("menuitem", { name: "Manage agents…" }));
		await waitFor(() => expect(openGlobalSettingsMock).toHaveBeenCalled());

		expect(openGlobalSettingsMock).toHaveBeenCalledWith("harness", { focusAgentId: selectedAgent, harnessView: "local", preserveProject: true });
		expect(trigger).toHaveTextContent(selectedLabel);
	});

	it("ensures agent readiness in the background without manual refresh buttons", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");

		await waitFor(() =>
			expect(ensureAgentReadinessMock).toHaveBeenCalledWith(
				expect.objectContaining({
					agentIds: ["codex", "claude-code", ""],
					enabled: true,
				}),
			),
		);
		expect(ensureAgentReadinessMock).toHaveBeenCalledWith({ hostId: undefined });
		expect(screen.getByRole("button", { name: "Worker approval" })).toHaveTextContent("Auto");
		expect(screen.queryByRole("button", { name: "Refresh agents" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Refresh worker model list" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Refresh orchestrator model list" })).not.toBeInTheDocument();
	});

	it("does not have its own close button (dialog handles closing)", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings();
		await screen.findByRole("button", { name: "Edit Project name" });

		// Close button is now in SettingsDialog, not in the form itself
		expect(screen.queryByRole("button", { name: "Close settings" })).not.toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("shows the project name as text with a pencil until edit is clicked", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings();

		expect(await screen.findByRole("button", { name: "Edit Project name" })).toHaveTextContent("Project One");
		expect(screen.queryByRole("textbox", { name: "Project name" })).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Edit Project name" }));
		expect(screen.getByRole("textbox", { name: "Project name" })).toHaveValue("Project One");
		expect(screen.queryByRole("button", { name: "Edit Project name" })).not.toBeInTheDocument();

		await userEvent.keyboard("{Escape}");
		expect(await screen.findByRole("button", { name: "Edit Project name" })).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Project name" })).not.toBeInTheDocument();
	});

	it("does not navigate on Escape (dialog handles closing)", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings();
		await screen.findByRole("button", { name: "Edit Project name" });

		await userEvent.keyboard("{Escape}");

		// Escape is handled by the Radix Dialog in SettingsDialog, not the form
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("atomically saves the project display name and config without changing its stable ID", async () => {
		const project = {
			id: "tg_content_factory_5863f66be3",
			name: "tg_content_factory_5863f66be3",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		};
		mockProject(project);

		renderSettings("tg_content_factory_5863f66be3");

		const projectName = await beginEdit("Project name");
		await userEvent.clear(projectName);
		await userEvent.type(projectName, "TG Content Factory");
		putMock.mockImplementationOnce(async () => {
			mockProject({ ...project, name: "TG Content Factory" });
			return { data: {}, error: undefined };
		});
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", {
			params: { path: { id: "tg_content_factory_5863f66be3" } },
			body: expect.objectContaining({ displayName: "TG Content Factory" }),
		});
		expect(screen.getByLabelText("Project name")).toHaveValue("TG Content Factory");
	});

	it("in Orchestrator V2 renames the orchestrator itself, not the project", async () => {
		patchMock.mockResolvedValue({ data: { project: {} }, error: undefined });
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
			identity: { name: "Release Bot", nameSet: true, color: "violet", setUp: true },
		} as unknown as Parameters<typeof mockProject>[0]);

		renderSettings("shop", undefined, undefined, true);

		const name = await beginEdit("Name");
		expect(name).toHaveValue("Release Bot");
		await userEvent.clear(name);
		await userEvent.type(name, "Ops Bot");
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(patchMock).toHaveBeenCalledWith("/api/v1/projects/{id}/identity", { params: { path: { id: "shop" } }, body: { name: "Ops Bot" } });
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", {
			params: { path: { id: "shop" } },
			body: expect.objectContaining({ displayName: "shop-web" }),
		});
	});

	describe("the text fields of an Orchestrator V2 page", () => {
		let stored: { identity: Record<string, unknown>; config: Record<string, unknown> } & Record<string, unknown>;
		beforeEach(() => {
			stored = {
				id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
				config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" }, agentRules: "Run focused tests.", orchestratorRules: "Ask before a review." },
				identity: { name: "Release Bot", nameSet: true, color: "violet", setUp: true, objective: "Keep CI green.", objectiveRules: "- Fix red builds first" },
			};
			mockProject(stored);
			const readProject = getMock.getMockImplementation()!;
			getMock.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}" ? { data: { status: "ok", project: stored }, error: undefined } : readProject(path));
			patchMock.mockImplementation(async (path: string, { body }: { body: Record<string, string> }) => {
				stored = path.endsWith("/identity") ? { ...stored, identity: { ...stored.identity, ...body } } : { ...stored, config: { ...stored.config, ...body } };
				return { data: { project: stored }, error: undefined };
			});
			putMock.mockResolvedValue({ data: { project: {} }, error: undefined });
		});
		const objectiveSaves = () => patchMock.mock.calls.filter(([path]) => path === "/api/v1/projects/{id}/identity").map(([, init]) => init.body);

		it("saves the objective on click-away, undoes the save, and takes an unsaved edit back on Escape", async () => {
			renderSettings("shop", undefined, undefined, true);
			const objective = await screen.findByRole("textbox", { name: "Objective" });
			expect(screen.queryByText("- Fix red builds first")).toBeNull();
			await userEvent.type(objective, " Always.");
			expect(screen.getByText("Saves when you click away · Esc to undo")).toBeInTheDocument();
			expect(objectiveSaves()).toEqual([]);
			await userEvent.click(document.body);
			await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
			await waitFor(() => expect(objective).toHaveValue("Keep CI green."));
			expect(objectiveSaves()).toEqual([{ objective: "Keep CI green. Always." }, { objective: "Keep CI green." }]);

			await userEvent.type(objective, " Never mind.{Escape}");
			expect(objective).toHaveValue("Keep CI green.");
			await userEvent.click(document.body);
			expect(objectiveSaves()).toHaveLength(2);
			expect(putMock).not.toHaveBeenCalled();
		});

		it("keeps text whose save failed, also when the page is closed and opened again", async () => {
			const saved = patchMock.getMockImplementation()!;
			patchMock.mockResolvedValue({ data: undefined, error: { message: "The daemon is not running" } });
			const { unmount } = render(<QueryClientProvider client={new QueryClient()}><ProjectSettingsForm projectId="shop" asOrchestrator /></QueryClientProvider>);
			await userEvent.type(await screen.findByRole("textbox", { name: "Objective" }), " Always.");
			await userEvent.click(document.body);
			expect(await screen.findByText("The daemon is not running")).toBeInTheDocument();
			expect(screen.getByRole("textbox", { name: "Objective" })).toHaveValue("Keep CI green. Always.");
			unmount();

			patchMock.mockImplementation(saved);
			renderSettings("shop", undefined, undefined, true);
			const reopened = await screen.findByRole("textbox", { name: "Objective" });
			expect(reopened).toHaveValue("Keep CI green. Always.");
			const sent = objectiveSaves().length;
			await userEvent.click(reopened);
			await userEvent.click(document.body);
			submitSettings();
			expect(objectiveSaves()).toHaveLength(sent);
			await userEvent.click(screen.getByRole("button", { name: "Try again" }));
			await waitFor(() => expect(stored.identity.objective).toBe("Keep CI green. Always."));
		});

		it("undoes to a change someone else made while the text was being edited", async () => {
			const queryClient = renderSettings("shop", undefined, undefined, true);
			const objective = await screen.findByRole("textbox", { name: "Objective" });
			await userEvent.type(objective, " Always.");
			stored = { ...stored, identity: { ...stored.identity, objective: "Ship weekly." } };
			await act(async () => { await queryClient.invalidateQueries(); });
			expect(objective).toHaveValue("Keep CI green. Always.");
			await userEvent.click(document.body);
			await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
			await waitFor(() => expect(stored.identity.objective).toBe("Ship weekly."));
		});

		it("clears the objective only once that is confirmed", async () => {
			renderSettings("shop", undefined, undefined, true);
			const objective = await screen.findByRole("textbox", { name: "Objective" });
			await userEvent.clear(objective);
			await userEvent.tab();
			await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
			expect(objective).toHaveValue("Keep CI green.");
			expect(objectiveSaves()).toEqual([]);

			await userEvent.clear(objective);
			await userEvent.tab();
			await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Clear objective" }));
			await waitFor(() => expect(objectiveSaves()).toEqual([{ objective: "" }]));
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
			expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
		});

		it("carries the stored instructions over, and a later settings save keeps an edit to them", async () => {
			const queryClient = renderSettings("shop", undefined, undefined, true);
			const instructions = await screen.findByRole("textbox", { name: "Your instructions" });
			expect(instructions).toHaveValue("Ask before a review.");
			await userEvent.type(instructions, " Keep updates short.");
			await userEvent.click(screen.getByRole("switch", { name: "Show background updates" }));
			await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
			expect(patchMock).toHaveBeenCalledWith("/api/v1/projects/{id}/instructions", { params: { path: { id: "shop" } }, body: { orchestratorRules: "Ask before a review. Keep updates short." } });
			expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", expect.objectContaining({
				body: expect.objectContaining({ config: expect.objectContaining({ agentRules: "Run focused tests.", orchestratorRules: "Ask before a review. Keep updates short." }) }),
			}));
			queryClient.clear();
		});

		it("edits the workers' instructions in the Worker card on Agents", async () => {
			renderSettings("shop", undefined, "agents", true);
			const instructions = await screen.findByRole("textbox", { name: "Instructions" });
			expect(instructions).toHaveValue("Run focused tests.");
			await userEvent.type(instructions, " Use pnpm.");
			await userEvent.click(document.body);
			await waitFor(() => expect(patchMock).toHaveBeenCalledWith("/api/v1/projects/{id}/instructions", { params: { path: { id: "shop" } }, body: { agentRules: "Run focused tests. Use pnpm." } }));
		});
	});

	it("in Orchestrator V2 turns on background updates, off by default", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);

		renderSettings("shop", undefined, undefined, true);

		const summary = await screen.findByRole("switch", { name: "Show background updates" });
		expect(summary).not.toBeChecked();
		await userEvent.click(summary);
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", {
			params: { path: { id: "shop" } },
			body: expect.objectContaining({ config: expect.objectContaining({ digest: { enabled: true } }) }),
		});
	});

	it("in Orchestrator V2 names the orchestrator and leaves project-only rows off General", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "git@github.com:acme/shop.git", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);

		renderSettings("shop", undefined, "general", true);

		await screen.findByRole("button", { name: "Edit Name" });
		expect(screen.getByRole("region", { name: "Orchestrator" })).toBeInTheDocument();
		for (const gone of ["Project details", "Project name", "Folder", "Project folder", "Default branch", "Worker prefix", "Pull requests", "Workers start in"]) {
			expect(screen.queryByText(gone)).not.toBeInTheDocument();
		}
		expect(screen.queryByRole("switch", { name: "Auto review PRs" })).not.toBeInTheDocument();
	});

	it("in Orchestrator V2 settles a look save after leaving General, and stops waiting when the page unmounts during one", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
			identity: { name: "Release Bot", nameSet: true, color: "violet.drummer", setUp: true },
		} as unknown as Parameters<typeof mockProject>[0]);
		let finish = () => {};
		patchMock.mockReturnValueOnce(new Promise((resolve) => {
			finish = () => resolve({ data: { project: { identity: { name: "Release Bot", color: "teal.drummer", setUp: true, nameSet: true } } }, error: undefined });
		}));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		const onSaveState = vi.fn();
		const page = (section: ProjectSettingsSection) => <QueryClientProvider client={queryClient}>
			<ProjectSettingsForm projectId="shop" section={section} onSaveState={onSaveState} asOrchestrator />
		</QueryClientProvider>;
		const view = render(page("general"));
		await userEvent.click(await screen.findByRole("radio", { name: "Teal" }));
		view.rerender(<TooltipProvider>{page("pullRequests")}</TooltipProvider>);
		await waitFor(() => expect(screen.queryByRole("radio", { name: "Teal" })).not.toBeInTheDocument());
		await act(async () => finish());
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", requestPending: false })));

		patchMock.mockReturnValueOnce(new Promise(() => {}));
		view.rerender(<TooltipProvider>{page("general")}</TooltipProvider>);
		await userEvent.click(await screen.findByRole("radio", { name: "Pink" }));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ requestPending: true })));
		view.unmount();
		expect(onSaveState).toHaveBeenLastCalledWith({ phase: "idle" });
	});

	it("in Orchestrator V2 changes the orchestrator's look at once, and puts it back when the save fails", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
			identity: { name: "Release Bot", nameSet: true, color: "violet.drummer", setUp: true },
		} as unknown as Parameters<typeof mockProject>[0]);
		patchMock.mockResolvedValueOnce({ data: { project: { identity: { name: "Release Bot", color: "teal.drummer", setUp: true, nameSet: true } } }, error: undefined })
			.mockResolvedValueOnce({ data: undefined, error: { error: "internal", code: "BOOM", message: "The machine is busy" } });

		renderSettings("shop", undefined, "general", true);

		await userEvent.click(await screen.findByRole("radio", { name: "Teal" }));
		await waitFor(() => expect(patchMock).toHaveBeenCalledWith("/api/v1/projects/{id}/identity", { params: { path: { id: "shop" } }, body: { color: "teal.drummer" } }));
		await waitFor(() => expect(screen.getByRole("radio", { name: "Teal" })).toBeChecked());
		await userEvent.click(screen.getByRole("radio", { name: "Pink" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The machine is busy"));
		expect(screen.getByRole("radio", { name: "Teal" })).toBeChecked();
		expect(putMock).not.toHaveBeenCalled();
	});

	it("in Orchestrator V2 lists the orchestrator's repositories on General", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);
		const projectGet = getMock.getMockImplementation()!;
		getMock.mockImplementation(async (path: string, init?: unknown) => path === "/api/v1/projects/{id}/repos"
			? { data: { repos: [{ name: "shop", relativePath: ".", repo: "", gitStatus: "ready", sourcePath: "/repo/shop", origin: "project" }] }, error: undefined }
			: projectGet(path, init));

		renderSettings("shop", [{ id: "shop", name: "shop-web", path: "/repo/shop", sessions: [] } as unknown as WorkspaceSummary], "general", true);

		expect(await screen.findByText("Repositories")).toBeInTheDocument();
		expect(await screen.findByText("shop")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Add repo" })).toBeInTheDocument();
	});

	it("in Orchestrator V2 keeps the orchestrator's own repository and removes only added ones", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);
		const projectGet = getMock.getMockImplementation()!;
		const repo = { relativePath: ".", repo: "", gitStatus: "ready" };
		getMock.mockImplementation(async (path: string, init?: unknown) => path === "/api/v1/projects/{id}/repos"
			? { data: { repos: [{ ...repo, name: "shop", sourcePath: "/repo/shop", origin: "project" }, { ...repo, name: "api", sourcePath: "/repo/api", origin: "added" }] }, error: undefined }
			: projectGet(path, init));

		renderSettings("shop", [{ id: "shop", name: "shop-web", path: "/repo/shop", sessions: [] } as unknown as WorkspaceSummary], "general", true);

		expect(await screen.findByRole("button", { name: "Remove shop" })).toBeDisabled();
		const remove = screen.getByRole("button", { name: "Remove api" });
		expect(remove).toBeEnabled();
		await userEvent.click(remove);
		expect(putMock).not.toHaveBeenCalled();
	});

	it("in Orchestrator V2 submits the clone dialog without saving the settings behind it", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);
		const projectGet = getMock.getMockImplementation()!;
		getMock.mockImplementation(async (path: string, init?: unknown) => path === "/api/v1/projects/{id}/repos"
			? { data: { repos: [] }, error: undefined }
			: projectGet(path, init));

		renderSettings("shop", [{ id: "shop", name: "shop-web", path: "/repo/shop", sessions: [] } as unknown as WorkspaceSummary], "general", true);

		await userEvent.click(await screen.findByRole("button", { name: "Add repo" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /clone/i }));
		const url = within(await screen.findByRole("dialog")).getAllByRole("textbox")[0]!;
		expect(fireEvent.keyDown(url, { key: "Enter" })).toBe(true);
		fireEvent.submit(url.closest("form")!);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
		expect(putMock).not.toHaveBeenCalled();
	});

	it("in Orchestrator V2 offers a retry when the repositories cannot be read", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);
		const projectGet = getMock.getMockImplementation()!;
		let fail = true;
		getMock.mockImplementation(async (path: string, init?: unknown) => {
			if (path !== "/api/v1/projects/{id}/repos") return projectGet(path, init);
			return fail
				? { data: undefined, error: { message: "unreadable" } }
				: { data: { repos: [{ name: "shop", relativePath: ".", repo: "", gitStatus: "ready", sourcePath: "/repo/shop", origin: "project" }] }, error: undefined };
		});

		renderSettings("shop", [{ id: "shop", name: "shop-web", path: "/repo/shop", sessions: [] } as unknown as WorkspaceSummary], "general", true);

		const retry = await screen.findByRole("button", { name: "Retry" }, { timeout: 5000 });
		expect(screen.queryByRole("button", { name: "Add repo" })).not.toBeInTheDocument();
		fail = false;
		await userEvent.click(retry);
		expect(await screen.findByRole("button", { name: "Add repo" })).toBeInTheDocument();
	});

	it("in Orchestrator V2 saves pull request settings from their own page", async () => {
		mockProject({
			id: "shop", name: "shop-web", kind: "single_repo", path: "/repo/shop", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);

		renderSettings("shop", undefined, "pullRequests", true);

		await userEvent.click(await screen.findByRole("switch", { name: "Auto review PRs" }));
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0]?.[1]?.body.config.autoReview).toBe(true);
	});

	it("in Orchestrator V2 says an orchestrator with no repository has no pull request settings", async () => {
		mockProject({
			id: "notes", name: "notes", kind: "scratch", path: "/scratch/notes", repo: "",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		} as unknown as Parameters<typeof mockProject>[0]);

		renderSettings("notes", undefined, "pullRequests", true);

		expect(await screen.findByText("Add a repository on General to set up pull requests.")).toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Auto review PRs" })).not.toBeInTheDocument();
	});

	it("does not show the summary switch in project settings", async () => {
		mockProject({
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", repo: "", defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		});

		renderSettings();

		await screen.findByText("Project One");
		expect(screen.queryByRole("switch", { name: "Show background updates" })).not.toBeInTheDocument();
	});

	it("renders git scp-style remotes as clickable https links", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings();

		const repoLink = await screen.findByRole("link", { name: "git@github.com:acme/project-one.git" });
		expect(repoLink).toHaveAttribute("href", "https://github.com/acme/project-one");
	});

	it("renders self-managed GitLab nested-group remotes with host and full namespace", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@gitlab.company.com:eng/platform/agent-ops.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings();

		const repoLink = await screen.findByRole("link", {
			name: "git@gitlab.company.com:eng/platform/agent-ops.git",
		});
		expect(repoLink).toHaveAttribute("href", "https://gitlab.company.com/eng/platform/agent-ops");
	});

	it("renders ssh remotes as clickable https links", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "ssh://git@github.com/acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings();

		const repoLink = await screen.findByRole("link", { name: "ssh://git@github.com/acme/project-one.git" });
		expect(repoLink).toHaveAttribute("href", "https://github.com/acme/project-one");
	});

	it("saves Codex effort from the effort chip beside the model picker", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"] }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig: { model: "gpt-test", effort: "high" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("GPT Test"));
		expect(picker).not.toHaveTextContent("High");
		const effort = screen.getByRole("button", { name: "Worker Effort" });
		expect(effort).toHaveTextContent("High");
		await userEvent.click(effort);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig).toEqual(
			expect.objectContaining({ model: "gpt-test", effort: "low" }),
		);
	});

	// #8008: re-picking what the agent uses by default pins it, so the role keeps
	// it when the agent's default changes, and "Use agent model" unpins it.
	function mockCodexDefaults(agentConfig: Record<string, unknown>) {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				models: [
					{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" },
					{ id: "gpt-6.1-mini", label: "GPT-6.1-Mini", efforts: ["low", "high"] },
				],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
	}

	it("pins the agent's default model and effort when they are picked explicitly", async () => {
		mockCodexDefaults({ permissions: "auto" });
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("GPT-6.1-Sol"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT-6.1-Sol" }));
		const effort = screen.getByRole("button", { name: "Worker Effort" });
		await userEvent.click(effort);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig).toEqual(
			expect.objectContaining({ model: "gpt-6.1-sol", effort: "low" }),
		);
	});

	it("unpins a pinned default with Use agent model", async () => {
		mockCodexDefaults({ model: "gpt-6.1-sol", effort: "low", permissions: "auto" });
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("GPT-6.1-Sol"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: "Use agent model" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const saved = putMock.mock.calls[0][1].body.config.worker.agentConfig;
		expect(saved).not.toHaveProperty("model");
		expect(saved).not.toHaveProperty("effort");
	});

	it("leaves effort unpinned after Use agent model when the default model reports no default effort", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				// No defaultEffort: AO would otherwise fill in its own middle level.
				models: [{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol", isDefault: true, efforts: ["low", "medium", "high"] }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig: { model: "gpt-6.1-sol", effort: "high", permissions: "auto" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("GPT-6.1-Sol"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: "Use agent model" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const saved = putMock.mock.calls[0][1].body.config.worker.agentConfig;
		expect(saved).not.toHaveProperty("model");
		expect(saved).not.toHaveProperty("effort");
	});

	it.each([
		["GPT-6.1-Sol", "gpt-6.1-sol"],
		["GPT-6.1-Mini", "gpt-6.1-mini"],
	])("reapplies AO's fallback effort when %s is picked again after Use agent model", async (label, model) => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				models: [
					{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol", isDefault: true, efforts: ["low", "medium", "high"] },
					{ id: "gpt-6.1-mini", label: "GPT-6.1-Mini", efforts: ["low", "medium", "high"] },
				],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig: { permissions: "auto" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("GPT-6.1-Sol"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: label }));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: "Use agent model" }));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: label }));
		const effort = screen.getByRole("button", { name: "Worker Effort" });
		expect(effort).toHaveTextContent("Medium");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig).toEqual(
			expect.objectContaining({ model, effort: "medium" }),
		);
	});

	// #5679: a saved model the account's list lacks stays a noted row.
	it("keeps a saved model the account's catalog lacks as a noted row", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "gpt-5.1", label: "GPT-5.1", isDefault: true }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig: { model: "gpt-5.4-mini" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("gpt-5.4-mini"));
		await userEvent.click(picker);
		const pinned = screen.getByRole("menuitem", { name: /gpt-5\.4-mini/ });
		expect(pinned).toHaveTextContent("Set for this project · Codex doesn't list it for this account");
		expect(pinned).not.toHaveAttribute("aria-disabled", "true");
		await userEvent.click(pinned);
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig).toEqual(expect.objectContaining({ model: "gpt-5.4-mini" }));
	});

	it("still offers the saved unlisted model after a replacement fails to save", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "gpt-5.1", label: "GPT-5.1", isDefault: true }, { id: "gpt-5.2", label: "GPT-5.2" }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig: { model: "gpt-5.4-mini" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		putMock.mockResolvedValue({ data: undefined, error: { message: "settings rejected" } });
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("gpt-5.4-mini"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: /GPT-5\.2/ }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(picker).toHaveTextContent("GPT-5.2"));
		await userEvent.click(picker);
		const pinned = screen.getByRole("menuitem", { name: /gpt-5\.4-mini/ });
		expect(pinned).toHaveTextContent("Set for this project · Codex doesn't list it for this account");
		await userEvent.click(pinned);
		await waitFor(() => expect(picker).toHaveTextContent("gpt-5.4-mini"));
	});

	it("keeps a saved switched-off catalog model labelled as listed after a failed save", async () => {
		modelVisibilityGate.disabledModels = ["gpt-5.4-mini"];
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "gpt-5.1", label: "GPT-5.1", isDefault: true }, { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig: { model: "gpt-5.4-mini" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		putMock.mockResolvedValue({ data: undefined, error: { message: "settings rejected" } });
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("GPT-5.4 Mini"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT-5.1" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		await userEvent.click(picker);
		const saved = screen.getByRole("menuitem", { name: "GPT-5.4 Mini" });
		expect(saved).not.toHaveTextContent("doesn't list it for this account");
		expect(saved).not.toHaveAttribute("aria-disabled", "true");
	});

	it("still offers an inherited reviewer's unlisted model after a replacement fails to save", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "codex", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "gpt-5.1", label: "GPT-5.1", isDefault: true }, { id: "gpt-5.2", label: "GPT-5.2" }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "codex", agentConfig: { model: "gpt-5.4-mini" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		putMock.mockResolvedValue({ data: undefined, error: { message: "settings rejected" } });
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Reviewer model" });
		await waitFor(() => expect(picker).toHaveTextContent("gpt-5.4-mini"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: /GPT-5\.2/ }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.reviewers).toEqual([expect.objectContaining({ harness: "codex" })]);
		await waitFor(() => expect(picker).toHaveTextContent("GPT-5.2"));
		await userEvent.click(picker);
		const pinned = screen.getByRole("menuitem", { name: /gpt-5\.4-mini/ });
		expect(pinned).toHaveTextContent("Set for this project · Codex doesn't list it for this account");
		await userEvent.click(pinned);
		await waitFor(() => expect(picker).toHaveTextContent("gpt-5.4-mini"));
	});

	it("saves Claude effort from the effort chip beside the model picker", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "claude-code", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "claude-opus", label: "Claude Opus", isDefault: true, efforts: ["medium", "high"] }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "claude-code", agentConfig: { model: "claude-opus" } },
					orchestrator: { agent: "codex" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus"));
		expect(picker).not.toHaveTextContent("Claude");
		expect(picker).not.toHaveTextContent("Medium");
		await userEvent.click(picker);
		expect(screen.getByRole("menuitem", { name: "Opus" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /Reasoning effort/ })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		const effort = screen.getByRole("button", { name: "Worker Effort" });
		expect(effort).toHaveTextContent("Medium");
		await userEvent.click(effort);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig).toEqual(
			expect.objectContaining({ model: "claude-opus", effort: "high" }),
		);
	});

	it("keeps a saved effort the model no longer lists visible and clearable", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "claude-code", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "claude-haiku", label: "Claude Haiku", isDefault: true, efforts: [] }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "claude-code", agentConfig: { model: "claude-haiku", effort: "max" } },
					orchestrator: { agent: "codex" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		await screen.findByText(/Worker model tuning is no longer supported/);
		const effort = screen.getByRole("button", { name: "Worker Effort" });
		expect(effort).toHaveTextContent("Max");
		await userEvent.click(effort);
		expect(screen.getByRole("menuitem", { name: "Max (unavailable)" })).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(screen.getByRole("menuitem", { name: "Clear effort" }));
		await waitFor(() => expect(screen.queryByText(/Worker model tuning is no longer supported/)).not.toBeInTheDocument());
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig?.effort).toBeUndefined();
	});

	it("keeps a saved effort as current when the listed model reports no efforts", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "claude-code", selectionMode: "catalog", allowCustom: false,
				models: [{ id: "claude-haiku", label: "Claude Haiku", isDefault: true }],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "claude-code", agentConfig: { model: "claude-haiku", effort: "max" } },
					orchestrator: { agent: "codex" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		await waitFor(() => expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("Haiku"));
		expect(screen.queryByText(/Worker model tuning is no longer supported/)).not.toBeInTheDocument();
		const effort = screen.getByRole("button", { name: "Worker Effort" });
		expect(effort).toHaveTextContent("Max");
		await userEvent.click(effort);
		expect(screen.getByRole("menuitem", { name: "Current effort: Max" })).toHaveAttribute("aria-disabled", "true");
		expect(screen.queryByRole("menuitem", { name: "Max (unavailable)" })).not.toBeInTheDocument();
	});

	it("shows Claude's permission setting and preserves saved permission modes", async () => {
		mockProject({
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
			repo: "", defaultBranch: "main", config: {
				worker: { agent: "codex", agentConfig: { permissions: "default" } },
				orchestrator: { agent: "claude-code", agentConfig: { permissions: "default" } },
			},
		});
		renderSettings("proj-1", undefined, "agents");
		const worker = await screen.findByRole("button", { name: "Worker approval" });
		const orchestrator = screen.getByRole("button", { name: "Orchestrator agent approval" });
		expect(worker).toHaveTextContent("Bypass permissions");
		expect(orchestrator).toHaveTextContent("Use Claude permissions");
		await userEvent.click(worker);
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
			"Auto", "Accept edits", "Bypass permissions",
		]);
		await userEvent.keyboard("{Escape}");
		await userEvent.click(orchestrator);
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
			"Use Claude permissions", "Auto", "Accept edits", "Bypass permissions",
		]);
		await userEvent.keyboard("{Escape}");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const config = putMock.mock.calls[0][1].body.config;
		expect(config.worker.agentConfig.permissions).toBe("default");
		expect(config.orchestrator.agentConfig.permissions).toBe("default");
	});

	it("can switch back to Claude's own permission setting", async () => {
		mockProject({
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
			repo: "", defaultBranch: "main", config: {
				worker: { agent: "claude-code", agentConfig: { permissions: "accept-edits" } },
				orchestrator: { agent: "claude-code" },
			},
		});
		renderSettings("proj-1", undefined, "agents");
		const worker = await screen.findByRole("button", { name: "Worker approval" });
		expect(worker).toHaveTextContent("Accept edits");
		await userEvent.click(worker);
		await userEvent.click(screen.getByRole("menuitem", { name: "Use Claude permissions" }));
		expect(worker).toHaveTextContent("Use Claude permissions");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig.permissions).toBe("default");
	});

	it("shows the app-wide permissions for unset Claude Code roles without saving an override", async () => {
		defaultPermissionsGate.claude = "bypass-permissions";
		mockProject({
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
			repo: "", defaultBranch: "main", config: {
				worker: { agent: "claude-code" },
				orchestrator: { agent: "claude-code", agentConfig: { permissions: "accept-edits" } },
			},
		});
		renderSettings("proj-1", undefined, "agents");
		expect(await screen.findByRole("button", { name: "Worker approval" })).toHaveTextContent("Bypass permissions");
		expect(screen.getByRole("button", { name: "Orchestrator agent approval" })).toHaveTextContent("Accept edits");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig?.permissions).toBeUndefined();
	});

	it("shows Auto for unset permissions without saving an override", async () => {
		mockProject({
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
			repo: "", defaultBranch: "main", config: {
				worker: { agent: "claude-code" },
				orchestrator: { agent: "claude-code" },
			},
		});
		renderSettings("proj-1", undefined, "agents");
		expect(await screen.findByRole("button", { name: "Worker approval" })).toHaveTextContent("Auto");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig?.permissions).toBeUndefined();
	});

	it("resolves a legacy mode value to the catalog's marked mode", async () => {
		const project = {
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
			repo: "", defaultBranch: "main", config: {
				worker: { agent: "amp", agentConfig: { mode: "default" } },
				orchestrator: { agent: "claude-code" },
			},
		};
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agentId: "amp", selectionMode: "mode", models: [
					{ id: "low", label: "Low", isDefault: true },
					{ id: "high", label: "High" },
				],
			} };
			return { data: { status: "ok", project } };
		});
		renderSettings("proj-1", undefined, "agents");
		expect(await screen.findByRole("button", { name: "Worker mode" })).toHaveTextContent("Low");
	});

	function mockAmpWorker(agentConfig: Record<string, string>, models: Array<{ id: string; label: string; isDefault?: boolean }>) {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents" || path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: { agentId: "amp", selectionMode: "mode", models } };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "amp", agentConfig },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
	}

	it("shows Amp's model as Auto and saves its marked mode as unset", async () => {
		mockAmpWorker({ mode: "high", model: "stale-model" }, [
			{ id: "low", label: "Low", isDefault: true },
			{ id: "high", label: "High" },
		]);
		renderSettings("proj-1", undefined, "agents");
		const mode = await screen.findByRole("button", { name: "Worker mode" });
		expect(mode).toHaveTextContent("High");
		expect(mode.parentElement).toHaveTextContent(/^Auto/);
		await userEvent.click(mode);
		expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Low", "High"]);
		expect(screen.queryByRole("menuitem", { name: "Use agent mode" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const saved = putMock.mock.calls[0][1].body.config.worker.agentConfig;
		expect(saved?.mode).toBeUndefined();
		expect(saved?.model).toBeUndefined();
	});

	it("names Amp's own default when no mode is marked and can return to it", async () => {
		mockAmpWorker({ mode: "high" }, [
			{ id: "low", label: "Low" },
			{ id: "high", label: "High" },
		]);
		renderSettings("proj-1", undefined, "agents");
		const mode = await screen.findByRole("button", { name: "Worker mode" });
		expect(mode).toHaveTextContent("High");
		await userEvent.click(mode);
		await userEvent.click(screen.getByRole("menuitem", { name: "Use agent mode" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Worker mode" })).toHaveTextContent("Agent default"));
		await userEvent.click(screen.getByRole("button", { name: "Worker mode" }));
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toHaveAttribute("aria-checked", "false");
		expect(screen.getByRole("menuitemradio", { name: "High" })).toHaveAttribute("aria-checked", "false");
		expect(screen.queryByRole("menuitem", { name: "Use agent mode" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker.agentConfig?.mode).toBeUndefined();
	});

	it("keeps a Cursor model's effort inside the model menu", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents" || path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: {
				agent: "cursor", selectionMode: "catalog", allowCustom: false,
				models: [
					{ id: "claude-opus-4-8-high", label: "Claude Opus 4.8 High", isDefault: true },
					{ id: "claude-opus-4-8-low", label: "Claude Opus 4.8 Low" },
				],
			} };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", defaultBranch: "main", config: {
					worker: { agent: "cursor", agentConfig: { model: "claude-opus-4-8-high" } },
					orchestrator: { agent: "claude-code" },
				},
			} } };
		});
		renderSettings("proj-1", undefined, "agents");
		const picker = await screen.findByRole("button", { name: "Worker model" });
		await waitFor(() => expect(picker).toBeEnabled());
		expect(screen.queryByRole("button", { name: "Worker Effort" })).not.toBeInTheDocument();
		await userEvent.click(picker);
		expect(screen.getByRole("menuitem", { name: /Reasoning effort/ })).toBeInTheDocument();
	});


	it("displays an explicit orchestrator provider default without inheriting the shared model", async () => {
		mockProject({
			id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", repo: "", defaultBranch: "main",
			config: { agentConfig: { model: "legacy-shared-model" }, worker: { agent: "codex" }, orchestrator: { agent: "claude-code", agentConfig: { model: "" } } },
		});
		renderSettings("proj-1", undefined, "agents");
		expect(await screen.findByRole("button", { name: "Worker model" })).toHaveTextContent("legacy-shared-model");
		expect(screen.getByRole("button", { name: "Orchestrator model" })).not.toHaveTextContent("legacy-shared-model");
	});

	it("loads agents fields and saves without dropping hidden workflow config", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				canonicalRepoURL: "https://github.com/upstream/project-one",
				defaultBranch: "develop",
				sessionPrefix: "po",
				env: { FOO: "bar" },
				symlinks: [".env"],
				postCreate: ["npm install"],
				worker: {
					agent: "codex",
					agentConfig: { model: "worker-model" },
				},
				orchestrator: { agent: "claude-code" },
				agentConfig: {
					model: "claude-opus-4-5",
					permissions: "auto",
				},
				reviewers: [{ harness: "claude-code" }],
			},
		});

		renderSettings("proj-1", undefined, "agents");

		expect(screen.queryByLabelText("Default branch")).not.toBeInTheDocument();
		expect(await screen.findByRole("button", { name: "Worker model" })).toHaveTextContent("worker-model");
		expect(screen.getByRole("button", { name: "Orchestrator model" })).toHaveTextContent("claude-opus-4-5");

		const workerAgent = screen.getByRole("button", { name: "Worker agent" });
		const orchestratorAgent = screen.getByRole("button", { name: "Orchestrator agent" });
		const permissionMode = screen.getByRole("button", { name: "Worker approval" });
		// The trigger shows the raw harness id until the agent catalog resolves,
		// then its label ("codex" -> "Codex"). Both prove the configured value;
		// exactly which one is on screen depends on unrelated query timing.
		expect(workerAgent).toHaveTextContent(/^codex$/i);
		expect(orchestratorAgent).toHaveTextContent(/^claude[- ]code$/i);
		expect(permissionMode).toHaveTextContent("Auto");

		await chooseOption(workerAgent, "OpenCode");
		await chooseOption(orchestratorAgent, "Goose");
		await chooseCustomModel("Worker model", "openai/gpt-5.4");
		await chooseCustomModel("Orchestrator model", "anthropic/claude-sonnet");

		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalled());
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", {
			params: { path: { id: "proj-1" } },
			body: {
				displayName: "Project One",
				config: expect.objectContaining({
					// Hidden workflow config is preserved
					canonicalRepoURL: "https://github.com/upstream/project-one",
					defaultBranch: "develop",
					sessionPrefix: "po",
					env: { FOO: "bar" },
					reviewers: [{ harness: "claude-code", agentConfig: { model: "claude-opus-4-5", permissions: "auto" } }],
					// Agents changes applied
					worker: {
						agent: "opencode",
						agentConfig: { model: "openai/gpt-5.4", permissions: "auto" },
					},
					orchestrator: {
						agent: "goose",
						agentConfig: { model: "anthropic/claude-sonnet", permissions: "auto" },
					},
					agentConfig: undefined,
				}),
			},
		});
		expect(postMock).not.toHaveBeenCalled();
		expect(await screen.findByText("Saved")).toBeInTheDocument();
	}, 20_000);

	it("loads workflow fields correctly", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				defaultBranch: "develop",
				sessionPrefix: "po",
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
				reviewers: [{ harness: "claude-code" }],
			},
		});

		renderSettings("proj-1", undefined, "general");

		expect(await beginEdit("Default branch")).toHaveValue("develop");
		await userEvent.keyboard("{Escape}");
		expect(await beginEdit("Worker prefix")).toHaveValue("po");
	});

	it("shows orchestrator as the session prefix new sessions get when none is set", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "agent-a" },
				orchestrator: { agent: "agent-b" },
			},
		});

		renderSettings("proj-1", undefined, "general");

		const input = await beginEdit("Worker prefix");
		expect(input).toHaveValue("");
		expect(input).toHaveAttribute("placeholder", "orchestrator");
	});

	it("loads and saves the project auto review setting", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
				autoReview: true,
			},
		});

		renderSettings("proj-1", undefined, "general");

		const toggle = await screen.findByRole("switch", { name: "Auto review PRs" });
		expect(toggle).toBeChecked();

		await userEvent.click(toggle);
		expect(toggle).not.toBeChecked();

		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const request = putMock.mock.calls[0]?.[1];
		expect(request?.body.config.autoReview).toBe(false);
	});

	it("loads and saves whether sessions always use a temporary browser profile", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "general");

		const startIn = await screen.findByRole("button", { name: "Workers start in" });
		expect(startIn).toHaveTextContent("Default profile");
		await chooseOption(startIn, "Temporary browser");
		expect(startIn).toHaveTextContent("Temporary browser");
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0]?.[1]?.body.config.browserTemporary).toBe(true);
	});

	it("autosaves the sessions-start-in choice through PUT /api/v1/projects/{id} without a submit, even while the window is hidden", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
		try {
			renderSettings("proj-1", undefined, "general");
			await chooseOption(await screen.findByRole("button", { name: "Workers start in" }), "Temporary browser");

			await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1), { timeout: 3_000 });
			expect(putMock.mock.calls[0]?.[0]).toBe("/api/v1/projects/{id}");
			expect(putMock.mock.calls[0]?.[1]?.body.config.browserTemporary).toBe(true);
		} finally {
			visibility.mockRestore();
			focus.mockRestore();
		}
	});

	it("loads and saves whether workers request an AO review", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "general");

		const toggle = await screen.findByRole("switch", { name: "Workers request a built-in review" });
		expect(toggle).not.toBeChecked();

		await userEvent.click(toggle);
		expect(toggle).toBeChecked();

		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const request = putMock.mock.calls[0]?.[1];
		expect(request?.body.config.workersRequestReview).toBe(true);
		expect(request?.body.config.reviewers).toBeUndefined();
	});

	it("hides the attribution switches while the beta is off", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: { worker: { agent: "agent-a" }, orchestrator: { agent: "agent-b" } },
		});
		renderSettings("proj-1", undefined, "general");
		await screen.findByRole("switch", { name: "Workers request a built-in review" });
		expect(screen.queryByRole("switch", { name: "Credit Orchestrator on commits" })).toBeNull();
		expect(screen.queryByRole("switch", { name: "Sign PRs" })).toBeNull();
	});

	it("shows attribution on by default and saves only the parts turned off", async () => {
		commitAttributionGate.enabled = true;
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: { worker: { agent: "agent-a" }, orchestrator: { agent: "agent-b" } },
		});
		renderSettings("proj-1", undefined, "general");
		const trailer = await screen.findByRole("switch", { name: "Credit Orchestrator on commits" });
		const footer = screen.getByRole("switch", { name: "Sign PRs" });
		expect(trailer).toBeChecked();
		expect(footer).toBeChecked();

		await userEvent.click(trailer);
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0]?.[1]?.body.config.attribution).toEqual({ disableCommitTrailer: true });
	});

	it("loads a turned-off PR footer and clears the opt-out when turned back on", async () => {
		commitAttributionGate.enabled = true;
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: { worker: { agent: "agent-a" }, orchestrator: { agent: "agent-b" }, attribution: { disablePRFooter: true } },
		});
		renderSettings("proj-1", undefined, "general");
		const footer = await screen.findByRole("switch", { name: "Sign PRs" });
		expect(footer).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Credit Orchestrator on commits" })).toBeChecked();

		await userEvent.click(footer);
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0]?.[1]?.body.config.attribution).toBeUndefined();
	});

	// With no reviewer configured the daemon reviews with the default worker
	// agent and its model, so the reviewer row must show that model.
	it("shows the default worker model as the inherited reviewer model", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex", agentConfig: { model: "worker-model" } },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");

		expect(await screen.findByRole("button", { name: "Reviewer agent" })).toHaveTextContent("Codex");
		expect(await screen.findByRole("button", { name: "Reviewer model" })).toHaveTextContent("worker-model");
	});

	it("keeps the automatic default branch unpinned when saving other settings", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "trunk",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "general");

		expect(await beginEdit("Default branch")).toHaveValue("auto");
		await userEvent.keyboard("{Escape}");
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const request = putMock.mock.calls[0]?.[1];
		expect(request?.body.config.defaultBranch).toBeUndefined();
	});

	it("shows the full model catalog again after selecting a model", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") {
				return {
					data: {
						agentId: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", isDefault: true },
							{ id: "gpt-5.5", label: "GPT-5.5" },
							{ id: "gpt-5.4", label: "GPT-5.4" },
						],
						allowCustom: true,
						source: "official-catalog",
						fetchedAt: "2026-07-31T00:00:00Z",
						stale: false,
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "codex" },
						},
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");

		const workerModel = await screen.findByRole("button", { name: "Worker model" });
		await userEvent.click(workerModel);
		expect(screen.getByRole("searchbox", { name: "Search worker model" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Enter model ID…" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: /GPT-5\.4/ }));
		expect(workerModel).toHaveTextContent("GPT-5.4");

		await userEvent.click(workerModel);
		expect(await screen.findByRole("menuitem", { name: /GPT-5\.6 Sol/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /GPT-5\.5/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /GPT-5\.4/ })).toBeInTheDocument();
		expect(screen.getByRole("searchbox", { name: "Search worker model" })).toBeInTheDocument();
	});

	it("does not allow arbitrary model text for configured-only agents", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") {
				return {
					data: {
						agentId: "opencode",
						selectionMode: "catalog",
						models: [],
						customModelEntry: "configured",
						allowCustom: false,
						source: "manual",
						fetchedAt: "2026-08-29T00:00:00Z",
						stale: false,
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: { worker: { agent: "opencode" }, orchestrator: { agent: "opencode" } },
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");

		const workerModel = await screen.findByRole("button", { name: "Worker model" });
		expect(screen.queryByRole("textbox", { name: "Worker model" })).not.toBeInTheDocument();
		await userEvent.click(workerModel);
		expect(screen.getByText("Configure the model in opencode, then refresh.")).toBeInTheDocument();
	});


	it("preserves existing reviewer-only config fields when saving project settings", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "claude-code" },
							reviewers: [
								{ harness: "codex", agentConfig: { model: "gpt-5", permissions: "bypass-permissions" } },
							],
						},
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1");
		await screen.findByRole("button", { name: "Edit Project name" });
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", {
			params: { path: { id: "proj-1" } },
			body: expect.objectContaining({
				config: expect.objectContaining({
					reviewers: [
						expect.objectContaining({
							harness: "codex",
							agentConfig: expect.objectContaining({
								model: "gpt-5",
								permissions: "bypass-permissions",
							}),
						}),
					],
				}),
			}),
		});
	});

	it("clears the saved reviewer model and reviewer-only config when switching the project reviewer harness", async () => {
		getMock.mockImplementation(async (path: string, init?: { params?: { path?: { agent?: string } } }) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") {
				const agent = init?.params?.path?.agent;
				if (agent === "codex") {
					return {
						data: {
							agentId: "codex",
							selectionMode: "catalog",
							models: [
								{ id: "gpt-5", label: "GPT-5", isDefault: true },
								{ id: "gpt-5-mini", label: "GPT-5 Mini" },
							],
							allowCustom: true,
							source: "official-catalog",
							fetchedAt: "2026-08-30T00:00:00Z",
							stale: false,
						},
						error: undefined,
					};
				}
				return {
					data: {
						agentId: agent ?? "unknown",
						selectionMode: "text",
						models: [],
						allowCustom: true,
						source: "manual",
						fetchedAt: "2026-08-30T00:00:00Z",
						stale: false,
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "claude-code" },
							reviewers: [
								{ harness: "codex", agentConfig: { permissions: "bypass-permissions" } },
							],
						},
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");

		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		await userEvent.click(reviewer);
		const codexOption = (await screen.findAllByRole("menuitem")).find((option) => option.textContent?.includes("Codex"));
		expect(codexOption).toBeTruthy();
		await userEvent.click(codexOption!);
		await userEvent.click(await screen.findByRole("button", { name: "Reviewer model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /GPT-5 Mini/i }));
		expect(reviewer).toHaveTextContent("Codex");
		expect(screen.getByRole("button", { name: "Reviewer model" })).toHaveTextContent("GPT-5 Mini");

		await chooseOption(reviewer, "OpenCode");
		expect(reviewer).toHaveTextContent("OpenCode");

		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", {
			params: { path: { id: "proj-1" } },
			body: expect.objectContaining({
				config: expect.objectContaining({
					reviewers: [
						expect.objectContaining({
							harness: "opencode",
							agentConfig: undefined,
						}),
					],
				}),
			}),
		});
	});

	it("shows a warning when background model revalidation fails", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") {
				return {
					data: {
						agentId: "codex",
						selectionMode: "catalog",
						models: [{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol" }],
						allowCustom: true,
						source: "official-catalog",
						fetchedAt: "2026-07-31T00:00:00Z",
						validatedAt: "2026-07-31T00:00:00Z",
						refreshRecommended: true,
						stale: false,
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "codex" },
						},
					},
				},
				error: undefined,
			};
		});
		postMock.mockResolvedValue({ data: undefined, error: { message: "model refresh unavailable" } });

		renderSettings("proj-1", undefined, "agents");

		expect(await screen.findAllByText("model refresh unavailable")).toHaveLength(3);
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("Select model");
	});

	it("shows cached models immediately and deduplicates background revalidation", async () => {
		const cachedCatalog = {
			agentId: "codex",
			selectionMode: "catalog" as const,
			models: [{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol" }],
			allowCustom: true,
			source: "official-catalog",
			fetchedAt: "2026-07-31T00:00:00Z",
			validatedAt: "2026-07-31T00:00:00Z",
			refreshRecommended: true,
			stale: false,
		};
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: cachedCatalog, error: undefined };
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "codex" },
						},
					},
				},
				error: undefined,
			};
		});
		postMock.mockResolvedValue({
			data: { ...cachedCatalog, refreshRecommended: false, validatedAt: "2026-08-03T00:00:00Z" },
			error: undefined,
		});

		renderSettings("proj-1", undefined, "agents");

		expect(await screen.findByRole("button", { name: "Worker model" })).toHaveTextContent("Select model");
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		expect(postMock).toHaveBeenCalledWith("/api/v1/agents/{agent}/models/refresh", {
			params: {
				path: { agent: "codex" },
				query: { projectId: undefined, revalidate: true },
			},
		});
	});

	it("shows the daemon validation message when the atomic settings save fails", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});
		putMock.mockResolvedValue({
			data: undefined,
			error: { message: "invalid permissions" },
		});

		renderSettings();

		const projectName = await beginEdit("Project name");
		await userEvent.clear(projectName);
		await userEvent.type(projectName, "Updated Project");
		submitSettings();

		expect(await screen.findByText("invalid permissions")).toBeInTheDocument();
		expect(screen.queryByText("Saved")).not.toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("rejects a blank project name before sending the settings update", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings();

		const projectName = await beginEdit("Project name");
		await userEvent.clear(projectName);
		await userEvent.type(projectName, "   ");
		submitSettings();

		expect(await screen.findByText("Project name is required.")).toBeInTheDocument();
		expect(putMock).not.toHaveBeenCalled();
	});

	it("requires worker and orchestrator agents for existing projects missing role config", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {},
		});

		renderSettings("proj-1", undefined, "agents");

		expect(await screen.findByText("Worker and orchestrator agents are required.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Worker agent" })).toHaveTextContent("Select worker agent");
		expect(screen.getByRole("button", { name: "Orchestrator agent" })).toHaveTextContent(
			"Select orchestrator agent",
		);

		submitSettings();

		expect(await screen.findAllByText("Worker and orchestrator agents are required.")).toHaveLength(2);
		expect(putMock).not.toHaveBeenCalled();
	});

	it("shows the resolved reviewer agent without an inherited placeholder", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");

		const reviewerAgent = await screen.findByRole("button", { name: "Reviewer agent" });
		expect(reviewerAgent).toHaveTextContent("Codex");
		expect(reviewerAgent).not.toHaveTextContent("default");

		await userEvent.click(reviewerAgent);
		expect(await screen.findByRole("menuitem", { name: /Codex/ })).toBeInTheDocument();
	});

	it("disables agent selectors while the initial agent catalog is loading", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") {
				return new Promise(() => {});
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "claude-code" },
						},
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");

		expect(await screen.findByRole("button", { name: "Worker agent" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Orchestrator agent" })).toBeDisabled();
	});

	it("offers ready Pi reviewers and hides Kiro until authorized", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");
		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		await userEvent.click(reviewer);
		const labels = (await screen.findAllByRole("menuitem")).map((option) => option.textContent);
		expect(labels).not.toContain("Kiro");
		expect(labels).toContain("Pi");
	});

	it("offers Muse Code as a reviewer", async () => {
		const muse = agentReadiness("muse", "Muse Code");
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "muse" },
				orchestrator: { agent: "claude-code" },
			},
		});
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") {
				return {
					data: {
						agents: [...agentCatalogResponse.data.agents, muse],
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "muse" },
							orchestrator: { agent: "claude-code" },
						},
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");

		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		await userEvent.click(reviewer);

		expect(await screen.findByRole("menuitem", { name: /Muse Code/ })).toBeInTheDocument();
	});

	it("orders reviewers using the default agent priority", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");

		await userEvent.click(await screen.findByRole("button", { name: "Reviewer agent" }));
		const reviewerLabels = (await screen.findAllByRole("menuitem"))
			.map((option) => option.textContent)
			.filter((label) => label !== "Enter model ID…");

		expect(reviewerLabels).toEqual([
			"Codex",
			"Claude Code",
			"Cursor",
			"OpenCode",
			"GitHub Copilot",
			"Kilo Code",
			"Pi",
			"Manage agents…",
		]);
	});

	it("offers the experimental host-trusted reviewer set", async () => {
		const project = {
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
		};
		const devin = agentReadiness("devin", "Devin");
		const droid = agentReadiness("droid", "Droid");
		const kimi = agentReadiness("kimi", "Kimi");
		const aider = agentReadiness("aider", "Aider");
		const amp = agentReadiness("amp", "Amp");
		const experimental = [
			agentReadiness("agy", "Agy"),
			agentReadiness("auggie", "Auggie"),
			agentReadiness("autohand", "Autohand"),
			agentReadiness("cline", "Cline"),
			agentReadiness("crush", "Crush"),
			agentReadiness("grok", "Grok"),
		];
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") {
				return {
					data: {
						agents: [...agentCatalogResponse.data.agents, devin, droid, kimi, aider, amp, ...experimental],
					},
					error: undefined,
				};
			}
			return { data: { status: "ok", project }, error: undefined };
		});

		renderSettings("proj-1", undefined, "agents");

		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		await userEvent.click(reviewer);
		const options = await screen.findAllByRole("menuitem");
		const labels = options.map((option) => option.textContent);
		expect(labels).toContain("Agy");
		expect(labels).toContain("Devin");
		expect(labels).toContain("Droid");
		expect(labels).toContain("Kimi");
		expect(labels).toContain("Aider");
		expect(labels).toContain("Amp");
		expect(labels).toContain("Auggie");
		expect(labels).toContain("Autohand");
		expect(labels).toContain("Cline");
		expect(labels).toContain("Crush");
		expect(labels).toContain("Grok");
	});

	it("warns when an experimental reviewer is selected", async () => {
		const kimchi = agentReadiness("kimchi", "Kimchi");
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") {
				return {
					data: {
						agents: [...agentCatalogResponse.data.agents, kimchi],
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");
		await chooseOption(await screen.findByRole("button", { name: "Reviewer agent" }), "Kimchi");
		expect(screen.getByRole("status")).toHaveTextContent("Experimental host-trusted reviewer");
	});

	it("offers unknown-auth agents and management in project settings", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");

		const workerAgent = await screen.findByRole("button", { name: "Worker agent" });
		await userEvent.click(workerAgent);
		const options = await screen.findAllByRole("menuitem");
		expect(options.map((option) => option.textContent)).toEqual([
			"Claude Code",
			"Codex",
			"Cursor",
			"OpenCode",
			"GitHub Copilot",
			"Goose",
			"Kilo Code",
			"Pi",
			"Kiro",
			"Manage agents…",
		]);
		expect(options[8]).not.toHaveAttribute("aria-disabled", "true");
	});

	it("shows Copilot as a reviewer option and saves it in the reviewers payload", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");

		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		await userEvent.click(reviewer);
		const copilot = await screen.findByRole("menuitem", { name: "GitHub Copilot" });
		expect(copilot).not.toHaveAttribute("aria-disabled", "true");
		await userEvent.click(copilot);
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock).toHaveBeenCalledWith(
			"/api/v1/projects/{id}",
			expect.objectContaining({
				body: expect.objectContaining({
					config: expect.objectContaining({ reviewers: [{ harness: "copilot" }] }),
				}),
			}),
		);
	});

	it("saves a concrete model selected from the inherited reviewer", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") {
				return {
					data: {
						agentId: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-5", label: "GPT-5", isDefault: true },
							{ id: "gpt-5-mini", label: "GPT-5 Mini" },
						],
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");
		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		const reviewerModel = await screen.findByRole("button", { name: "Reviewer model" });
		await userEvent.click(reviewerModel);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5 Mini" }));
		expect(reviewer).toHaveTextContent("Codex");
		expect(reviewerModel).toHaveTextContent("GPT-5 Mini");

		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock).toHaveBeenCalledWith(
			"/api/v1/projects/{id}",
			expect.objectContaining({
				body: expect.objectContaining({
					config: expect.objectContaining({
						reviewers: [{ harness: "codex", agentConfig: { model: "gpt-5-mini" } }],
					}),
				}),
			}),
		);
	});

	it("does not offer a reviewer approval for local projects", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") return agentCatalogResponse;
			if (path === "/api/v1/agents/{agent}/models") return { data: { agentId: "codex", selectionMode: "text", models: [] } };
			return { data: { status: "ok", project: {
				id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one",
				repo: "", config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" }, reviewers: [{ harness: "agy" }] },
			} } };
		});

		renderSettings("proj-1", undefined, "agents");
		expect(await screen.findByRole("button", { name: "Worker approval" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Reviewer approval" })).not.toBeInTheDocument();
	});

	it("hides the Copilot reviewer when its binary is missing", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") {
				return {
					data: {
						agents: [agentReadiness("copilot", "GitHub Copilot", { installation: "not_installed", authentication: "unknown" })],
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "claude-code" },
						},
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");

		await userEvent.click(await screen.findByRole("button", { name: "Reviewer agent" }));
		const copilot = (await screen.findAllByRole("menuitem")).find((option) =>
			option.textContent?.includes("GitHub Copilot"),
		);
		expect(copilot).toBeUndefined();
		expect(screen.getByRole("menuitem", { name: "Manage agents…" })).toBeInTheDocument();
	});

	it("hides an installed Copilot reviewer until authorization is known", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") {
				return {
					data: {
						agents: [agentReadiness("copilot", "GitHub Copilot", { authentication: "unknown" })],
					},
					error: undefined,
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						id: "proj-1",
						name: "Project One",
						kind: "single_repo",
						path: "/repo/project-one",
						repo: "",
						defaultBranch: "main",
						config: {
							worker: { agent: "codex" },
							orchestrator: { agent: "claude-code" },
						},
					},
				},
				error: undefined,
			};
		});

		renderSettings("proj-1", undefined, "agents");

		await userEvent.click(await screen.findByRole("button", { name: "Reviewer agent" }));
		const copilot = (await screen.findAllByRole("menuitem")).find((option) =>
			option.textContent?.includes("GitHub Copilot"),
		);
		expect(copilot).toBeUndefined();
		expect(screen.getByRole("menuitem", { name: "Manage agents…" })).toBeInTheDocument();
	});

	it("offers Kilo Code as a configured reviewer", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
			},
		});

		renderSettings("proj-1", undefined, "agents");

		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		await userEvent.click(reviewer);
		expect(await screen.findByRole("menuitem", { name: "Kilo Code" })).toBeEnabled();
	});

	it("offers the experimental Agy reviewer", async () => {
		const project = {
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "",
			defaultBranch: "main",
			config: { worker: { agent: "agy" }, orchestrator: { agent: "claude-code" } },
		};
		const agy = agentReadiness("agy", "Agy");
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness") {
				return {
					data: {
						agents: [...agentCatalogResponse.data.agents, agy],
					},
					error: undefined,
				};
			}
			return { data: { status: "ok", project }, error: undefined };
		});

		renderSettings("proj-1", undefined, "agents");

		const reviewerAgent = await screen.findByRole("button", { name: "Reviewer agent" });
		await userEvent.click(reviewerAgent);
		const options = await screen.findAllByRole("menuitem");
		expect(options.map((option) => option.textContent)).toContain("Agy");
	});

	it("shows scratch identity and saves only scratch-supported settings", async () => {
		mockProject({
			id: "scratch",
			name: "Scratch",
			kind: "scratch",
			path: "/home/me/.ao/scratch/default",
			repo: "",
			defaultBranch: "",
			config: {
				defaultBranch: "main",
				sessionPrefix: "ao",
				env: { FOO: "bar" },
				symlinks: [".env"],
				postCreate: ["npm install"],
				agentRules: "keep work small",
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
				agentConfig: {
					model: "gpt-5-codex",
					permissions: "auto",
				},
				reviewers: [{ harness: "codex" }],
				autoReview: { enabled: true },
				trackerIntake: { enabled: true, provider: "github", assignee: "octocat" },
			},
		});

		renderSettings("scratch");

		expect(await screen.findByText("Project details")).toBeInTheDocument();
		expect(screen.queryByLabelText("Default branch")).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Worker prefix")).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Auto-review pull requests")).not.toBeInTheDocument();
		expect(screen.queryByText("Reviewers")).not.toBeInTheDocument();
		expect(screen.queryByText("Tracker intake")).not.toBeInTheDocument();

		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock).toHaveBeenCalledWith("/api/v1/projects/{id}", {
			params: { path: { id: "scratch" } },
			body: {
				displayName: "Scratch",
				config: {
					env: { FOO: "bar" },
					sessionPrefix: "ao",
					symlinks: [".env"],
					postCreate: ["npm install"],
					agentRules: "keep work small",
					worker: { agent: "codex", agentConfig: { model: "gpt-5-codex", permissions: "auto" } },
					orchestrator: { agent: "claude-code", agentConfig: { model: "gpt-5-codex", permissions: "auto" } },
					agentConfig: undefined,
				},
			},
		});
		expect(postMock).not.toHaveBeenCalled();
	});

	it("saves GitHub tracker intake settings, deriving the repo from the project's git origin", async () => {
		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "proj-1",
					name: "Project One",
					kind: "single_repo",
					path: "/repo/project-one",
					repo: "git@github.com:acme/project-one.git",
					defaultBranch: "main",
					config: {
						worker: { agent: "codex" },
						orchestrator: { agent: "claude-code" },
					},
				},
			},
			error: undefined,
		});

		renderSettings("proj-1", undefined, "general");

		await userEvent.click(await screen.findByLabelText("Enable issue intake"));

		// Repository is display-only, derived from the project's own git origin — no input to
		// fill. Assignee is the only eligibility rule in v1.
		expect(screen.getByRole("link", { name: "acme/project-one" })).toHaveAttribute(
			"href",
			"https://github.com/acme/project-one",
		);
		await userEvent.click(await screen.findByRole("button", { name: "Add assignee" }));
		await userEvent.type(screen.getByLabelText("Assignee"), "octocat");
		await userEvent.click(screen.getByRole("button", { name: "Add label" }));
		await userEvent.type(screen.getByLabelText("Label"), "self-merge-candidate");
		fireEvent.keyDown(screen.getByLabelText("Label"), { key: "Enter", isComposing: true });
		expect(screen.getByRole("textbox", { name: "Label" })).toBeInTheDocument();
		await userEvent.keyboard("{Enter}");
		expect(screen.queryByRole("textbox", { name: "Label" })).not.toBeInTheDocument();

		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const body = putMock.mock.calls[0]?.[1]?.body;
		expect(body.config.trackerIntake).toEqual({
			enabled: true,
			assignee: "octocat",
			label: "self-merge-candidate",
		});
	});

	it("saves an intake label only when editing finishes, and Escape discards the edit", async () => {
		mockProject({
			id: "proj-1",
			name: "Project One",
			kind: "single_repo",
			path: "/repo/project-one",
			repo: "git@github.com:acme/project-one.git",
			defaultBranch: "main",
			config: {
				worker: { agent: "codex" },
				orchestrator: { agent: "claude-code" },
				trackerIntake: { enabled: true, assignee: "*", label: "ready" },
			},
		});

		renderSettings("proj-1", undefined, "general");

		await userEvent.click(await screen.findByRole("button", { name: "Edit Label" }));
		await userEvent.clear(screen.getByRole("textbox", { name: "Label" }));
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(putMock).not.toHaveBeenCalled();
		await userEvent.keyboard("{Escape}");
		expect(screen.getByText("ready")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Edit Label" }));
		await userEvent.clear(screen.getByRole("textbox", { name: "Label" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Label" }), "self-merge-candidate{Enter}");

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1), { timeout: 3_000 });
		expect(putMock.mock.calls[0]?.[1]?.body.config.trackerIntake).toEqual({
			enabled: true,
			assignee: "*",
			label: "self-merge-candidate",
		});
	});

	it("hides the intake section entirely when the daemon gate is off", async () => {
		trackerIntakeGate.enabled = false;
		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "proj-1",
					name: "Project One",
					kind: "single_repo",
					path: "/repo/project-one",
					repo: "git@github.com:acme/project-one.git",
					defaultBranch: "main",
					config: { worker: { agent: "codex" }, orchestrator: { agent: "claude-code" } },
				},
			},
			error: undefined,
		});

		renderSettings("proj-1", undefined, "general");

		expect(await screen.findByText("Pull requests")).toBeInTheDocument();
		expect(screen.queryByText("Issues")).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Enable issue intake")).not.toBeInTheDocument();
	});

	it("still saves other settings when the gate is off and stored intake lacks an assignee", async () => {
		trackerIntakeGate.enabled = false;
		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "proj-1",
					name: "Project One",
					kind: "single_repo",
					path: "/repo/project-one",
					repo: "git@github.com:acme/project-one.git",
					defaultBranch: "main",
					config: {
						worker: { agent: "codex" },
						orchestrator: { agent: "claude-code" },
						trackerIntake: { enabled: true },
					},
				},
			},
			error: undefined,
		});

		renderSettings("proj-1", undefined, "general");
		expect(await screen.findByText("Pull requests")).toBeInTheDocument();

		const prefix = await beginEdit("Worker prefix");
		await userEvent.clear(prefix);
		await userEvent.type(prefix, "gated");
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0]?.[1]?.body.config.trackerIntake).toEqual({ enabled: true });
	});

	it("preserves explicit provider and unmodeled tracker intake fields on save", async () => {
		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "proj-1",
					name: "Project One",
					kind: "single_repo",
					path: "/repo/project-one",
					repo: "git@gitlab.example.com:acme/project-one.git",
					defaultBranch: "main",
					config: {
						worker: { agent: "codex" },
						orchestrator: { agent: "claude-code" },
						trackerIntake: {
							enabled: true,
							provider: "gitlab",
							repo: "acme/project-one",
							assignee: "octocat",
							labels: ["agent-ready"],
						},
					},
				},
			},
			error: undefined,
		});

		renderSettings("proj-1", undefined, "general");
		await screen.findByRole("button", { name: "Edit Project name" });
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const body = putMock.mock.calls[0]?.[1]?.body;
		expect(body.config.trackerIntake).toEqual({
			enabled: true,
			provider: "gitlab",
			repo: "acme/project-one",
			assignee: "octocat",
			labels: ["agent-ready"],
		});
	});

	it("does not save or show a save error when intake is enabled with no assignee yet", async () => {
		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "proj-1",
					name: "Project One",
					kind: "single_repo",
					path: "/repo/project-one",
					repo: "git@github.com:acme/project-one.git",
					defaultBranch: "main",
					config: {
						worker: { agent: "codex" },
						orchestrator: { agent: "claude-code" },
					},
				},
			},
			error: undefined,
		});

		renderSettings("proj-1", undefined, "general");

		await userEvent.click(await screen.findByLabelText("Enable issue intake"));
		submitSettings();

		expect(screen.queryByText("Enabling intake requires an assignee.")).not.toBeInTheDocument();
		expect(putMock).not.toHaveBeenCalled();
	});

	it("keeps a running orchestrator on another agent when the orchestrator agent setting is unchanged", async () => {
		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "proj-1",
					name: "Project One",
					kind: "single_repo",
					path: "/repo/project-one",
					repo: "",
					defaultBranch: "main",
					config: {
						worker: { agent: "codex" },
						orchestrator: { agent: "goose" },
					},
				},
			},
			error: undefined,
		});

		renderSettings("proj-1", [
			{
				id: "proj-1",
				name: "Project One",
				path: "/repo/project-one",
				orchestratorAgent: "goose",
				sessions: [
					{
						id: "proj-1-orchestrator",
						workspaceId: "proj-1",
						workspaceName: "Project One",
						title: "Orchestrator",
						provider: "claude-code",
						kind: "orchestrator",
						branch: "ao/proj-1-orchestrator",
						status: "working",
						createdAt: "2026-07-03T00:00:00Z",
						updatedAt: "2026-07-03T00:00:00Z",
						prs: [],
					},
				],
			},
		], "agents");

		const orchestratorAgent = await screen.findByRole("button", { name: "Orchestrator agent" });
		expect(orchestratorAgent).toHaveTextContent("Goose");

		// The orchestrator was switched to Claude Code on purpose: saving the
		// project's settings must not replace it with a Goose one.
		submitSettings();

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).not.toHaveBeenCalled();
	});


	it("saves future defaults without spawning when there is no running orchestrator", async () => {
		mockProject(projectForSync());
		renderSettings("proj-1", undefined, "agents");
		await chooseOption(await screen.findByRole("button", { name: "Orchestrator agent" }), "Goose");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(applySelectionMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
	});


	it.each(["agent", "model"] as const)("saves a future orchestrator %s default while its terminal session keeps running", async (field) => {
		mockProject(projectForSync());
		const workspaces = runningWorkspace();
		workspaces[0].sessions[0].mode = "tui";
		renderSettings("proj-1", workspaces, "agents");
		const picker = await screen.findByRole("button", { name: "Orchestrator agent" });
		if (field === "agent") await chooseOption(picker, "Goose");
		else await chooseCustomModel("Orchestrator model", "future-model");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const config = putMock.mock.calls[0][1].body.config;
		expect(config.orchestrator.agent).toBe(field === "agent" ? "goose" : "claude-code");
		if (field === "model") expect(config.orchestrator.agentConfig.model).toBe("future-model");
		expect(config.worker).toMatchObject({ agent: "codex", agentConfig: { model: "worker-model" } });
		expect(applySelectionMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("waits for the existing orchestrator handoff before saving project settings", async () => {
		mockProject(projectForSync());
		let finish!: (model: string) => void;
		applySelectionMock.mockReturnValue(new Promise<string>((resolve) => { finish = resolve; }));
		renderSettings("proj-1", runningWorkspace(), "agents");
		await chooseOption(await screen.findByRole("button", { name: "Orchestrator agent" }), "Goose");
		submitSettings();
		await waitFor(() => expect(applySelectionMock).toHaveBeenCalledWith(expect.objectContaining({ id: "proj-1-orchestrator" }), { agent: "goose", model: "" }, undefined));
		expect(putMock).not.toHaveBeenCalled();
		finish("actual-target-model");
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const config = putMock.mock.calls[0][1].body.config;
		expect(config.orchestrator).toMatchObject({ agent: "goose", agentConfig: { model: "actual-target-model" } });
		expect(config.worker).toMatchObject({ agent: "codex", agentConfig: { model: "worker-model" } });
		expect(postMock).not.toHaveBeenCalled();
		expect(navigateMock).not.toHaveBeenCalled();
	});


	it("keeps what a review card saved while settings were open", async () => {
		mockProject(projectForSync());
		const queryClient = renderSettings("proj-1", [], "pullRequests", true);
		const question = await screen.findByRole("switch", { name: "Ask about reviewing PRs" });
		expect(question).toBeChecked();
		const project = projectForSync();
		const reviewers = [{ harness: "codex", agentConfig: { model: "gpt-6.3-astra" } }];
		mockProject({ ...project, config: { ...(project.config as object), reviewQuestionOff: true, autoReview: true, reviewers } });
		await queryClient.invalidateQueries();
		await waitFor(() => expect(question).not.toBeChecked());
		await userEvent.click(screen.getByRole("switch", { name: "Workers request a built-in review" }));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalled());
		expect(putMock.mock.calls[0][1].body.config).toMatchObject({ reviewQuestionOff: true, autoReview: true, reviewers, workersRequestReview: true });
	});

	it("keeps a reviewer picked in settings apart from one a review card saves meanwhile", async () => {
		mockProject(projectForSync());
		const queryClient = renderSettings("proj-1", [], "agents");
		const reviewer = await screen.findByRole("button", { name: "Reviewer agent" });
		await chooseOption(reviewer, "OpenCode");
		const project = projectForSync();
		mockProject({ ...project, config: { ...project.config, reviewers: [{ harness: "codex", agentConfig: { model: "gpt-6.3-astra" } }] } });
		await queryClient.invalidateQueries();
		await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalled());
		expect(putMock.mock.lastCall![1].body.config.reviewers).toEqual([{ harness: "opencode", agentConfig: undefined }]);
	});

	it("takes a review card's reviewer whole after settings saved another agent and model", async () => {
		mockProject(projectForSync());
		const queryClient = renderSettings("proj-1", [], "agents", true);
		await chooseOption(await screen.findByRole("button", { name: "Reviewer agent" }), "OpenCode");
		await chooseCustomModel("Reviewer model", "opencode-model");
		submitSettings();
		await waitFor(() => expect(putMock.mock.lastCall?.[1].body.config.reviewers).toEqual([{ harness: "opencode", agentConfig: { model: "opencode-model" } }]));
		await screen.findByText("Saved");
		const project = projectForSync();
		mockProject({ ...project, config: { ...project.config, reviewers: [{ harness: "codex" }] } });
		await queryClient.invalidateQueries();
		await waitFor(() => expect(screen.getByRole("button", { name: "Reviewer agent" })).toHaveTextContent("Codex"));
		await chooseCustomModel("Worker model", "other-worker-model");
		submitSettings();
		await waitFor(() => expect(putMock.mock.lastCall![1].body.config.worker.agentConfig.model).toBe("other-worker-model"));
		expect(putMock.mock.lastCall![1].body.config.reviewers).toEqual([{ harness: "codex", agentConfig: undefined }]);
	});

	it("keeps a reviewer a review card saves while an older settings save is finishing", async () => {
		mockProject(projectForSync());
		const queryClient = renderSettings("proj-1", [], "pullRequests", true);
		const workers = await screen.findByRole("switch", { name: "Workers request a built-in review" });
		let finish = () => {};
		putMock.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ data: {} }); }));
		await userEvent.click(workers);
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		const project = projectForSync();
		const reviewers = [{ harness: "codex", agentConfig: { model: "gpt-6.3-astra" } }];
		mockProject({ ...project, config: { ...(project.config as object), workersRequestReview: true, reviewQuestionOff: true, autoReview: true, reviewers } });
		await queryClient.invalidateQueries();
		await act(async () => finish());
		await waitFor(() => expect(screen.getByRole("switch", { name: "Ask about reviewing PRs" })).not.toBeChecked());
		await act(() => new Promise((resolve) => setTimeout(resolve, 1000)));
		expect(putMock).toHaveBeenCalledTimes(1);
		await userEvent.click(workers);
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(2));
		expect(putMock.mock.lastCall![1].body.config).toMatchObject({ reviewQuestionOff: true, autoReview: true, reviewers });
	});

	it("does not repeat a completed switch while project and workspace queries remain stale", async () => {
		mockProject(projectForSync());
		applySelectionMock.mockResolvedValue("target-model");
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, runningWorkspace());
		vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
		const page = (section: ProjectSettingsSection) => <QueryClientProvider client={queryClient}>
			<TestProjectSettings projectId="proj-1" section={section} />
		</QueryClientProvider>;
		const view = render(page("agents"));
		await chooseOption(await screen.findByRole("button", { name: "Orchestrator agent" }), "Goose");
		submitSettings();
		await screen.findByText("Saved");
		expect(applySelectionMock).toHaveBeenCalledTimes(1);
		expect(putMock).toHaveBeenCalledTimes(1);
		view.rerender(<TooltipProvider>{page("general")}</TooltipProvider>);
		const name = await beginEdit("Project name");
		fireEvent.change(name, { target: { value: "Renamed after switch" } });
		await userEvent.keyboard("{Enter}");
		submitSettings();
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(2));
		expect(applySelectionMock).toHaveBeenCalledTimes(1);
		expect(putMock.mock.calls[1][1].body).toMatchObject({ displayName: "Renamed after switch", config: { orchestrator: { agent: "goose", agentConfig: { model: "target-model" } } } });
	});

	it("applies a model-only choice to the running Chat without changing worker defaults", async () => {
		mockProject(projectForSync());
		renderSettings("proj-1", runningWorkspace(), "agents");
		await screen.findByRole("button", { name: "Orchestrator agent" });
		await chooseCustomModel("Orchestrator model", "picked-model");
		submitSettings();
		await waitFor(() => expect(applySelectionMock).toHaveBeenCalledWith(expect.objectContaining({ id: "proj-1-orchestrator" }), { agent: "claude-code", model: "picked-model" }, undefined));
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(putMock.mock.calls[0][1].body.config.worker).toMatchObject({ agent: "codex", agentConfig: { model: "worker-model" } });
		expect(postMock).not.toHaveBeenCalled();
	});

	it("stops the busy orchestrator and switches when asked to", async () => {
		mockProject(projectForSync());
		applySelectionMock.mockRejectedValueOnce(new OrchestratorBusyError(new Error("the provider is still working"))).mockResolvedValueOnce("target-model");
		renderSettings("proj-1", runningWorkspace(), "agents");
		await chooseOption(await screen.findByRole("button", { name: "Orchestrator agent" }), "Goose");
		submitSettings();
		await userEvent.click(await screen.findByRole("button", { name: "Stop and switch" }));
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(applySelectionMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "proj-1-orchestrator" }), { agent: "goose", model: "" }, undefined, true);
		expect(putMock.mock.calls[0][1].body.config.orchestrator).toMatchObject({ agent: "goose", agentConfig: { model: "target-model" } });
	});

	it("saves the other changes and keeps the agent when the busy orchestrator keeps working", async () => {
		const project = projectForSync();
		mockProject({ ...project, config: { ...project.config, orchestrator: { agent: "claude-code", agentConfig: { effort: "max" } } } });
		applySelectionMock.mockRejectedValue(new OrchestratorBusyError(new Error("the provider is still working")));
		renderSettings("proj-1", runningWorkspace(), "agents");
		await chooseOption(await screen.findByRole("button", { name: "Orchestrator agent" }), "Goose");
		submitSettings();
		await userEvent.click(await screen.findByRole("button", { name: "Keep working" }));
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(applySelectionMock).toHaveBeenCalledTimes(1);
		expect(putMock.mock.calls[0][1].body.config.orchestrator).toMatchObject({ agent: "claude-code", agentConfig: { effort: "max" } });
		await screen.findByText("Saved");
		expect(applySelectionMock).toHaveBeenCalledTimes(1);
	});

	it("keeps a failed switch visible and does not save requested defaults", async () => {
		mockProject(projectForSync());
		applySelectionMock.mockRejectedValue(new Error("target failed to start"));
		const queryClient = renderSettings("proj-1", runningWorkspace(), "agents");
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		await chooseOption(await screen.findByRole("button", { name: "Orchestrator agent" }), "Goose");
		submitSettings();
		expect((await screen.findAllByText(/target failed to start/)).length).toBeGreaterThan(0);
		expect(putMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["project", "proj-1"] });
	});

	it("leaves the Chat alone on an unrelated save once the project names the choice it did not take", async () => {
		const project = projectForSync();
		mockProject(project);
		applySelectionMock.mockRejectedValueOnce(new Error("target failed to start"));
		const queryClient = renderSettings("proj-1", runningWorkspace(), "agents");
		await chooseOption(await screen.findByRole("button", { name: "Orchestrator agent" }), "Goose");
		submitSettings();
		expect((await screen.findAllByText(/target failed to start/)).length).toBeGreaterThan(0);
		const orchestrator = { agent: "goose", agentConfig: { permissions: "auto" } };
		mockProject({ ...project, config: { ...project.config, orchestrator } });
		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["project", "proj-1"] }); });
		act(() => { queryClient.setQueryData(workspaceQueryKey, runningWorkspace()); });
		await chooseOption(screen.getByRole("button", { name: "Worker approval" }), "Bypass permissions");
		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(applySelectionMock).toHaveBeenCalledTimes(1);
		expect(putMock.mock.calls[0][1].body.config).toMatchObject({ worker: { agentConfig: { permissions: "bypass-permissions" } }, orchestrator });
	});
});

function projectForSync() {
	return { id: "proj-1", name: "Project One", kind: "single_repo", path: "/repo/project-one", repo: "", defaultBranch: "main",
		config: { worker: { agent: "codex", agentConfig: { model: "worker-model" } }, orchestrator: { agent: "claude-code" } } };
}

function runningWorkspace(): WorkspaceSummary[] {
	return [{ id: "proj-1", name: "Project One", path: "/repo/project-one", sessions: [{
		id: "proj-1-orchestrator", workspaceId: "proj-1", workspaceName: "Project One", title: "Orchestrator", provider: "claude-code", kind: "orchestrator", mode: "chat", branch: "ao/proj-1-orchestrator", status: "working", createdAt: "2026-07-03T00:00:00Z", updatedAt: "2026-07-03T00:00:00Z", prs: [],
	}] }];
}
