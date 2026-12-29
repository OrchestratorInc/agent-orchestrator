import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { readBotSetup, resetBotSetupCache } from "../../lib/bot-setup";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";

const { state, navigate, create, createCloud, addRepos, prepare, upgrade, machine, check, plan, apply, chooseDirectories } = vi.hoisted(() => ({
	state: {
		cloud: true,
		features: [] as string[],
		offeringLoading: false,
		session: "authenticated" as string,
		agents: ["codex"] as string[],
		agentsLoaded: true,
		signIn: vi.fn(),
		granted: [] as { url: string; fullName: string; owner: string; isPrivate: boolean }[],
		connected: true,
		authorizationRequired: false,
		anotherAccountWorks: false,
		orchestratorFolders: [] as { path: string; name: string }[],
		remote: [] as { id: string; hostId: string; name: string; path: string; sessions: never[] }[],
		workspaces: [{ id: "web", name: "web-app", path: "/src/web", sessions: [], identity: { name: "Orchestrator 2", color: "blue" } }] as { id: string; name: string; path: string; sessions: never[]; rootManaged?: boolean; identity?: { name: string; color: string } }[],
		readiness: {} as Record<string, object[] | "pending" | undefined>,
		settings: {} as Record<string, object | "pending" | undefined>,
		permissionModes: undefined as { modes: Map<string, string[]>; unavailable: Map<string, string> } | undefined,
	},
	navigate: vi.fn(),
	create: vi.fn(),
	createCloud: vi.fn(),
	addRepos: vi.fn(),
	prepare: vi.fn(),
	upgrade: vi.fn(),
	machine: vi.fn(),
	check: vi.fn(),
	plan: vi.fn(),
	apply: vi.fn(),
	chooseDirectories: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: state.cloud, loading: false }) }));
vi.mock("../../hooks/useProjectAvatars", () => ({ useProjectAvatars: () => new Map(), projectAvatarKey: (project: { id: string }) => project.id }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: state.workspaces }),
	useRemoteWorkspaces: () => ({ data: state.remote }),
	useRemoteHostWorkspacesQuery: (hostId: string) => ({ data: hostId ? state.remote.filter((item) => item.hostId === hostId) : undefined, isLoading: false }),
}));
vi.mock("../../hooks/useProjectBot", () => ({
	ORCHESTRATOR_OBJECTIVE_MAX_LENGTH: 16384,
	// `machine` records which machine each call goes to.
	useCreateOrchestratorProject: (hostId?: string) => ({ mutateAsync: (input: object) => (machine("create", hostId), create(input)) }),
	useCreateCloudOrchestrator: () => ({ mutateAsync: createCloud }),
	useOrchestratorRepoFolders: () => state.orchestratorFolders,
	useAddNewOrchestratorRepos: (_org?: string, hostId?: string) => (...args: unknown[]) => (machine("repos", hostId), addRepos(...args)),
}));
vi.mock("../../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ ready: true, isLoading: state.offeringLoading, org: { id: "org-1", displayName: "Acme" }, features: state.features, chatHarnesses: [] }),
}));
vi.mock("../../hooks/useAgentReadinessQuery", () => ({
	useAgentReadinessQuery: (_enabled: boolean, hostId?: string) => {
		const agents = state.readiness[hostId ?? "local"];
		return { data: Array.isArray(agents) ? { agents } : undefined, isError: agents === undefined };
	},
}));
vi.mock("../../hooks/useSettings", () => ({
	useSettings: (hostId?: string) => {
		const settings = state.settings[hostId ?? "local"];
		return { settings: settings === "pending" ? undefined : settings, error: settings === undefined ? "unavailable" : undefined };
	},
}));
vi.mock("../../hooks/useChatPermissionModes", () => ({ useChatPermissionModesQuery: () => ({ data: state.permissionModes, isPending: false }) }));
// The composer's picker, reduced to what the pop-up hands it and gets back.
vi.mock("../settings/ProjectAgentRoleControls", () => ({
	AgentModelField: ({ agentId, model, effort, hostId, cloudOrgId, onModelChange, onModeChange, onEffortChange, agentSwitch }: { agentId: string; model: string; effort: string; hostId?: string; cloudOrgId?: string; onModelChange: (value: string) => void; onModeChange: (value: string) => void; onEffortChange: (value: string) => void; agentSwitch: { harnessView?: string; agents: { id: string; label: string; unavailable?: string }[]; onPendingChange: (next: { harness: string; model?: string; effort?: string }) => void } }) => (
		<div role="group" aria-label="Agent picker" data-agent={agentId} data-model={model} data-effort={effort} data-host={hostId ?? ""} data-org={cloudOrgId ?? ""} data-view={agentSwitch.harnessView}>
			{agentSwitch.agents.map((agent) => (
				<button key={agent.id} type="button" aria-disabled={agent.unavailable ? true : undefined} onClick={() => agent.unavailable || agentSwitch.onPendingChange({ harness: agent.id, model: `${agent.id}-model`, effort: "high" })}>
					{agent.unavailable ? `${agent.label} · ${agent.unavailable}` : agent.label}
				</button>
			))}
			<button type="button" onClick={() => onEffortChange("low")}>Low effort</button>
			<button type="button" onClick={() => { onModelChange("model-b"); onModeChange(""); onEffortChange("max"); }}>Model B</button>
		</div>
	),
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" }, isLoading: false, error: undefined, refetch: async () => ({}) }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: state.session, signIn: state.signIn }) }));
vi.mock("../../hooks/useProviderConnections", () => ({
	providerConnectionsQueryKey: ["cloud-provider-connections"],
	useProviderConnections: () => ({ isSuccess: state.agentsLoaded, isLoading: false, data: state.agents.map((provider) => ({ id: provider, provider, label: "default", validationState: "valid" })) }),
}));
vi.mock("../../lib/cloud-upgrade", () => ({ openCloudUpgrade: upgrade }));
vi.mock("../../lib/host-clients", () => ({
	clientForSessionHost: (hostId?: string) => ({
		POST: async (route: string, { body }: { body: { path: string } }) => {
			if (route === "/api/v1/repo-setup/check") return { data: { check: (await check(body.path, hostId)) ?? { ready: true } } };
			if (route === "/api/v1/repo-setup/plan") return { data: { plan: plan(body, hostId) } };
			if (route === "/api/v1/repo-setup/apply/stream") return { response: { status: 404 } };
			if (route === "/api/v1/repo-setup/apply") return { data: { result: await apply(body, hostId) } };
			throw new Error(route);
		},
	}),
}));
vi.mock("../../lib/bridge", async (importOriginal) => {
	const { aoBridge } = await importOriginal<typeof import("../../lib/bridge")>();
	return { aoBridge: { ...aoBridge, app: { ...aoBridge.app, chooseDirectories } } };
});
vi.mock("../../hooks/usePreparedClone", () => ({
	usePreparedClone: (hostId?: string) => ({
		checkDestination: async () => ({ path: "", exists: false, canUseExisting: false }),
		prepare: (...args: unknown[]) => (machine("clone", hostId), prepare(...args)),
		cleanup: async () => undefined,
		matches: () => false,
		current: () => null,
	}),
}));
vi.mock("../bots/CloudRepoSources", async (importOriginal) => ({
	cloudReposProblem: (await importOriginal<typeof import("../bots/CloudRepoSources")>()).cloudReposProblem,
	useCloudRepoSources: ({ onRepos }: { onRepos: (urls: string[]) => void }) => ({
		granted: state.granted,
		connected: state.connected,
		connecting: false,
		connect: () => onRepos(["https://github.com/acme/api"]),
		openFolder: () => undefined,
		busy: false,
		progress: undefined,
		asking: false,
		authorization: state.authorizationRequired ? <button type="button">Authorize GitHub</button> : null,
		needsAuthorization: state.authorizationRequired && !state.anotherAccountWorks,
		element: null,
	}),
}));
vi.mock("../RemoteDirectoryPicker", () => ({
	RemoteDirectoryPicker: ({ hostId, onChoose }: { hostId: string; onChoose: (path: string) => void }) => <button type="button" onClick={() => onChoose("/srv/picked")}>{`browse ${hostId}`}</button>,
}));
vi.mock("../bots/BotColorPicker", () => ({ BotColorPicker: () => <span>colours</span> }));

import { NewOrchestratorDialog, NewOrchestratorOnboarding, uniqueOrchestratorName, useNewOrchestratorEntry } from "./NewOrchestratorOnboarding";
import { ORCHESTRATOR_NAMES, freeOrchestratorName, shuffledOrchestratorNames } from "../../../../../packages/shared/orchestrator/names";

const QA_TEXT = "Test every PR I open end to end, record the run, and report what passed or failed.";
const renderOnboarding = () => render(<TooltipProvider><NewOrchestratorOnboarding /></TooltipProvider>);
const next = () => userEvent.click(screen.getByRole("button", { name: "Continue" }));
/** Opens it and picks PR Reviewer, which brings the violet Listener. */
const start = async () => {
	const view = renderOnboarding();
	await userEvent.click(screen.getByRole("radio", { name: /PR Reviewer/ }));
	return view;
};

describe("NewOrchestratorOnboarding", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		check.mockReset();
		window.localStorage.clear();
		resetBotSetupCache();
		useUiStore.setState({ newOrchestratorOpen: false, newOrchestratorHostId: undefined });
		state.cloud = true;
		state.features = [];
		state.offeringLoading = false;
		state.session = "authenticated";
		state.agents = ["codex"];
		state.agentsLoaded = true;
		state.granted = [];
		state.connected = true;
		state.authorizationRequired = false;
		state.anotherAccountWorks = false;
		state.remote = [];
		state.orchestratorFolders = [];
		state.readiness = {};
		state.settings = {};
		state.permissionModes = undefined;
		publishSavedRemoteHosts([]);
		state.workspaces = [{ id: "web", name: "web-app", path: "/src/web", sessions: [], identity: { name: "Disco Cello", color: "blue" } }];
		create.mockResolvedValue("orchestrator-3");
		createCloud.mockResolvedValue("cloud-orchestrator");
	});

	it("asks the objective, then the character, then the repos, and makes it only at the last Continue", async () => {
		renderOnboarding();
		expect(screen.getByRole("heading", { name: "What should this orchestrator work toward?" })).toBeInTheDocument();
		const objectives = screen.getByRole("radiogroup", { name: "Objective" });
		expect(within(objectives).getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
			expect.stringContaining("Start from scratch"),
			expect.stringContaining("PR Reviewer"),
			expect.stringContaining("QA Engineer"),
			expect.stringContaining("Security Engineer"),
			expect.stringContaining("Latency Optimizer"),
			expect.stringContaining("Cost Cutter"),
			expect.stringContaining("Metric Optimizer"),
			expect.stringContaining("iOS Engineer"),
			expect.stringContaining("Android Engineer"),
		]);
		// It starts from scratch; the objective is written, or a template's edited, on the next step.
		expect(within(objectives).getAllByRole("radio").map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", ...Array(8).fill("false")]);
		expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
		await userEvent.click(within(objectives).getByRole("radio", { name: /QA Engineer/ }));
		// The pick previews on the left by name.
		expect(screen.getByRole("heading", { name: "QA Engineer" })).toBeInTheDocument();
		await next();

		expect(screen.getByRole("heading", { name: "Meet your orchestrator" })).toBeInTheDocument();
		// Named after the template until the name is edited, with its objective ready to edit.
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("QA Engineer");
		expect(screen.getByRole("textbox", { name: "Objective" })).toHaveValue(QA_TEXT);
		await next();

		expect(screen.getByRole("heading", { name: "Which repos should I coordinate?" })).toBeInTheDocument();
		expect(create).not.toHaveBeenCalled();
		expect(screen.getByRole("checkbox", { name: "web-app" })).toBeChecked();
		await next();
		expect(create).toHaveBeenCalledWith({ name: "QA Engineer", color: "teal.tuner", objective: expect.stringContaining(QA_TEXT), objectiveTemplate: "qa-engineer" });
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/src/web"]);
		expect(readBotSetup("orchestrator-3")).toEqual({ page: true, repos: { names: ["web-app"], paths: ["/src/web"] }, done: true, starting: true });
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "orchestrator-3" } });
	});

	it("suggests the repos of the orchestrators already made, whose own folders are never offered", async () => {
		state.workspaces = [{ id: "first", name: "First", path: "/home/.ao/data/projects/first", rootManaged: true, sessions: [], identity: { name: "First", color: "blue" } }];
		state.orchestratorFolders = [{ path: "/src/my-app", name: "my-app" }];
		await start();
		await next();
		await next();
		expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual(["my-app"]);
		await next();
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/src/my-app"]);
	});

	it("starts from scratch, takes an objective written on the next step, and suggests a free name from the list, held through Back", async () => {
		renderOnboarding();
		expect(screen.getByText("Start from scratch", { selector: "[data-onboarding-preview] h3" })).toBeInTheDocument();
		await next();
		const suggested = screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value;
		expect(ORCHESTRATOR_NAMES.slice(1)).toContain(suggested);
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		await next();
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(suggested);
		expect(screen.getByRole("textbox", { name: "Objective" })).toHaveValue("");
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "Ship the docs site");
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith({ name: suggested, color: "green", objective: "Ship the docs site" });
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, []);
		expect(readBotSetup("orchestrator-3")).toEqual({ page: true, repos: { later: true }, done: true, starting: true });
	});

	it("fills the objective from a template, keeps an edit through Back, and starts over on another template", async () => {
		await start();
		await next();
		const objective = () => screen.getByRole("textbox", { name: "Objective" });
		expect(objective()).toHaveValue("Keep my PR review queue clear and tell me which reviews need me.");
		await userEvent.clear(objective());
		await userEvent.type(objective(), "Review only the API PRs");
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		await next();
		expect(objective()).toHaveValue("Review only the API PRs");
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		await userEvent.click(screen.getByRole("radio", { name: /QA Engineer/ }));
		await next();
		expect(objective()).toHaveValue(QA_TEXT);
		await userEvent.clear(objective());
		await userEvent.type(objective(), "Test the checkout flow");
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith({ name: "QA Engineer", color: "teal.tuner", objective: "Test the checkout flow", objectiveTemplate: "qa-engineer" });
	});

	it("makes one from scratch with no objective when the box is left empty", async () => {
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith({ name: expect.any(String), color: "green", objective: "" });
	});

	it("keeps an edited name, and the picked repos, through Back", async () => {
		await start();
		await next();
		await userEvent.clear(screen.getByRole("textbox", { name: "Name" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Kiki");
		await next();
		await userEvent.click(screen.getByRole("checkbox", { name: "web-app" }));
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		await userEvent.click(screen.getByRole("radio", { name: /Security Engineer/ }));
		await next();
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Kiki");
		await next();
		expect(screen.getByRole("checkbox", { name: "web-app" })).not.toBeChecked();
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: "Kiki" }));
	});

	it("picks a character from the grid and makes it in that look", async () => {
		await start();
		await next();
		const characters = screen.getByRole("radiogroup", { name: "Character" });
		expect(within(characters).getAllByRole("radio")).toHaveLength(10);
		await userEvent.click(within(characters).getByRole("radio", { name: "Drummer" }));
		expect(within(characters).getByRole("radio", { name: "Drummer" })).toHaveAttribute("aria-checked", "true");
		await next();
		await next();
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ color: "violet.drummer" }));
	});

	it("filters a long list of repos and keeps the picks of rows it hides", async () => {
		state.workspaces = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta"].map((name) => ({ id: name, name, path: `/src/${name}`, sessions: [] }));
		await start();
		await next();
		await next();
		expect(screen.getByText("1 selected")).toBeInTheDocument();
		await userEvent.type(screen.getByRole("textbox", { name: "Filter repos" }), "ta");
		expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual(["beta", "delta", "zeta", "eta"]);
		await userEvent.click(screen.getByRole("checkbox", { name: "zeta" }));
		await userEvent.clear(screen.getByRole("textbox", { name: "Filter repos" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Filter repos" }), "nothing");
		expect(screen.getByText("No repos match “nothing”.")).toBeInTheDocument();
		await next();
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/src/alpha", "/src/zeta"]);
	});

	it("clones a link added with Clone from URL in its row when Continue is pressed", async () => {
		prepare.mockResolvedValue({ path: "/Users/me/ao/projects/agent-orchestrator", remoteUrl: "" });
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Clone from URL" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://github.com/OrchestratorInc/agent-orchestrator.git");
		// Where it will be cloned shows in its own row, with a button to change the folder.
		expect(screen.getByText("~/ao/projects/agent-orchestrator")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Change folder" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Clone" }));
		expect(screen.getByRole("checkbox", { name: "agent-orchestrator" })).toBeChecked();
		expect(prepare).not.toHaveBeenCalled();
		await next();
		expect(prepare).toHaveBeenCalledWith("https://github.com/OrchestratorInc/agent-orchestrator.git", "~/ao/projects", expect.any(Function));
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/src/web", "/Users/me/ao/projects/agent-orchestrator"]);
	});

	it("asks a signed-out user to sign in on the repos step before Cloud can make it", async () => {
		state.session = "unauthenticated";
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Sign in to Orchestrator Cloud" }));
		expect(state.signIn).toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
	});

	it("offers an upgrade where the Cloud plan has no orchestrators", async () => {
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Upgrade plan" }));
		expect(upgrade).toHaveBeenCalledWith("plan_refusal");
		expect(createCloud).not.toHaveBeenCalled();
	});

	it("waits for the Cloud plan to load before offering an upgrade", async () => {
		state.offeringLoading = true;
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(screen.queryByRole("button", { name: "Upgrade plan" })).toBeNull();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
	});

	it("asks for a coding agent before Cloud can make one that has none to run on", async () => {
		state.features = ["orchestrators"];
		state.agents = [];
		const view = await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Go to Agents settings" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "harness", harnessView: "cloud" });
		expect(screen.queryByRole("dialog")).toBeNull();
		state.agentsLoaded = false;
		view.rerender(<TooltipProvider><NewOrchestratorOnboarding /></TooltipProvider>);
		act(() => useUiStore.getState().closeSettings());
		expect(await screen.findByRole("radio", { name: "Cloud" })).toBeChecked();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
		expect(createCloud).not.toHaveBeenCalled();
	});

	it("makes it in Cloud with the repos picked from GitHub", async () => {
		state.features = ["orchestrators"];
		state.connected = false;
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
		expect(screen.getByRole("checkbox", { name: "api" })).toBeChecked();
		await next();
		expect(createCloud).toHaveBeenCalledWith({ name: "PR Reviewer", color: "violet.listener", objective: expect.stringContaining("Keep my PR review queue clear"), objectiveTemplate: "pr-reviewer", agent: { harness: "codex", model: "", mode: "", effort: "" } });
		expect(addRepos).toHaveBeenCalledWith("cloud-orchestrator", true, ["https://github.com/acme/api"]);
		expect(create).not.toHaveBeenCalled();
	});

	it("picks several GitHub repos from one dropdown with the keyboard, and lists them under the ways to add", async () => {
		state.features = ["orchestrators"];
		state.granted = ["acme/api", "acme/docs", "acme/web", "other/site"].map((fullName) => ({ url: `https://github.com/${fullName}`, fullName, owner: fullName.split("/")[0]!, isPrivate: false }));
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Add repositories" }));
		// api, then web past docs, then other/site from another GitHub account.
		await userEvent.keyboard("{Enter}{ArrowDown}{ArrowDown}{Enter}{ArrowDown}{Enter}");
		expect(screen.getAllByRole("option", { selected: true }).map((option) => option.getAttribute("aria-label"))).toEqual(["acme/api", "acme/web", "other/site"]);
		expect(screen.getByRole("button", { name: "Connect more repositories" })).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		const add = screen.getByRole("button", { name: "Add a local folder" });
		expect(add.compareDocumentPosition(screen.getByRole("checkbox", { name: "api" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		await next();
		expect(addRepos).toHaveBeenCalledWith("cloud-orchestrator", true, ["https://github.com/acme/api", "https://github.com/acme/web", "https://github.com/other/site"]);
	});

	it("holds Continue while two picked GitHub repos would check out into the same folder", async () => {
		state.features = ["orchestrators"];
		state.granted = ["acme/api", "globex/api"].map((fullName) => ({ url: `https://github.com/${fullName}`, fullName, owner: fullName.split("/")[0]!, isPrivate: false }));
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Add repositories" }));
		await userEvent.keyboard("{Enter}{ArrowDown}{Enter}{Escape}");
		expect(screen.getByText("globex/api would check out into the same folder as another repository (api).")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
		expect(addRepos).not.toHaveBeenCalled();
	});

	it("adds several folders at once, keeps the good ones, and says which can't join", async () => {
		chooseDirectories.mockResolvedValue(["/src/web", "/a/api", "/b/api", "/src/nested", "/src/gone", "/a/api"]);
		check.mockImplementation(async (path: string) => {
			if (path === "/src/nested") throw { code: "REPO_FOLDER_NESTED_REPOS", message: "It holds other repos." };
			if (path === "/src/gone") throw { code: "REPO_FOLDER_NESTED_REPOS", message: "It holds more repos." };
		});
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Add a local folder" }));
		expect(await screen.findByRole("img", { name: "It holds other repos." })).toBeInTheDocument();
		expect(await screen.findByRole("img", { name: "It holds more repos." })).toBeInTheDocument();
		// Said aloud once, never shown a second time under the list.
		expect(screen.getByRole("alert")).toHaveClass("sr-only");
		expect(screen.getByRole("alert")).toHaveTextContent("It holds other repos.");
		expect(screen.getAllByRole("checkbox", { checked: true }).map((box) => box.getAttribute("aria-label"))).toEqual(["api", "api", "web-app"]);
		expect(screen.queryByRole("checkbox", { name: "nested" })).toBeNull();
		await userEvent.click(screen.getByRole("checkbox", { name: "web-app" }));
		check.mockRejectedValue({ code: "REPO_FOLDER_NESTED_REPOS", message: "It holds other repos." });
		await userEvent.click(screen.getByRole("checkbox", { name: "web-app" }));
		await waitFor(() => expect(screen.queryByRole("checkbox", { name: "web-app" })).toBeNull());
		check.mockResolvedValue(undefined);
		// Cancelling the folder dialog changes nothing.
		chooseDirectories.mockResolvedValue([]);
		await userEvent.click(screen.getByRole("button", { name: "Add a local folder" }));
		await next();
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/a/api", "/b/api"]);
	});

	it("asks to authorize GitHub in place of Add repositories, only for Cloud", async () => {
		state.features = ["orchestrators"];
		state.authorizationRequired = true;
		await start();
		await next();
		await next();
		expect(screen.queryByRole("button", { name: "Authorize GitHub" })).toBeNull();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(screen.queryByRole("button", { name: "Add repositories" })).toBeNull();
		expect(screen.getByRole("button", { name: "Authorize GitHub" })).toBeInTheDocument();
	});

	it("keeps Add repositories beside Authorize GitHub while another account works", async () => {
		state.features = ["orchestrators"];
		state.authorizationRequired = true;
		state.anotherAccountWorks = true;
		await start();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(screen.getByRole("button", { name: "Add repositories" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Authorize GitHub" })).toBeInTheDocument();
	});

	const toReposOn = async (label: string) => {
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("combobox", { name: "Machine" }));
		await userEvent.click(screen.getByRole("option", { name: label }));
	};
	const boxes = () => {
		state.remote = [{ id: "api", hostId: "box-b", name: "api", path: "/srv/api", sessions: [] }];
		publishSavedRemoteHosts([
			{ hostId: "box-b", label: "Box B", status: "connected" },
			{ hostId: "box-c", label: "Box C", status: "offline" },
		]);
	};

	it("makes it on the self-hosted machine picked, from that machine's repos, and opens it there", async () => {
		boxes();
		prepare.mockResolvedValue({ path: "/home/me/ao/projects/docs", remoteUrl: "" });
		await toReposOn("Box B");
		// This computer's projects give way to the machine's.
		expect(screen.queryByRole("checkbox", { name: "web-app" })).toBeNull();
		expect(screen.getByRole("checkbox", { name: "api" })).toBeChecked();
		await userEvent.click(screen.getByRole("button", { name: "Add a folder on Box B" }));
		await userEvent.click(screen.getByRole("button", { name: "browse box-b" }));
		expect(check).toHaveBeenCalledWith("/srv/picked", "box-b");
		await userEvent.click(screen.getByRole("button", { name: "Clone from URL" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://github.com/acme/docs.git{Enter}");
		await next();
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/srv/api", "/srv/picked", "/home/me/ao/projects/docs"]);
		expect(machine.mock.calls).toEqual([["clone", "box-b"], ["create", "box-b"], ["repos", "box-b"]]);
		expect(window.localStorage.getItem("ao.clone.lastDestinationParent.box-b")).toBe("~/ao/projects");
		expect(readBotSetup("box-b:orchestrator-3")).toMatchObject({ done: true });
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "orchestrator-3" }, search: { host: "box-b" } });
	});

	it("reviews and commits an empty clone on the chosen host before creating the orchestrator", async () => {
		boxes();
		const path = "/srv/docs";
		prepare.mockResolvedValue({ path, remoteUrl: "" });
		check.mockImplementation(async (folder: string) => folder === path ? {
			path, name: "docs", ready: false,
			gaps: [{ id: "no_commit", options: [{ id: "first_commit" }, { id: "pick_other" }] }],
		} : { ready: true });
		plan.mockReturnValue({ newCommit: true, steps: ["first_commit"], branch: "trunk", confirmation: "reviewed" });
		apply.mockResolvedValue({ steps: [{ id: "first_commit" }], check: { path, name: "docs", ready: true } });
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><NewOrchestratorOnboarding /></TooltipProvider></QueryClientProvider>);
		await next();
		await next();
		await userEvent.click(screen.getByRole("combobox", { name: "Machine" }));
		await userEvent.click(screen.getByRole("option", { name: "Box B" }));
		await userEvent.click(screen.getByRole("button", { name: "Clone from URL" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://github.com/acme/docs.git{Enter}");
		await next();
		expect(check).toHaveBeenCalledWith(path, "box-b");
		expect(screen.queryByText(/Create a GitHub repo/)).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: /Review the first commit/ }));
		expect(plan).toHaveBeenCalledWith({ path, option: "first_commit" }, "box-b");
		expect(screen.queryByText("Owner")).toBeNull();
		expect(await screen.findByText(/empty commit on trunk/)).toBeInTheDocument();
		expect(apply).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Create empty commit" }));
		expect(apply).toHaveBeenCalledWith({ path, option: "first_commit", confirmation: "reviewed" }, "box-b");
		await waitFor(() => expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/srv/api", path]));
		expect(machine.mock.calls).toEqual([["clone", "box-b"], ["create", "box-b"], ["repos", "box-b"]]);
	});

	it("starts over from this computer's repos when the machine is switched back", async () => {
		boxes();
		await toReposOn("Box B");
		await userEvent.click(screen.getByRole("combobox", { name: "Machine" }));
		expect(screen.getByRole("option", { name: "Box C · Offline" })).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(screen.getByRole("option", { name: "This computer" }));
		expect(screen.queryByRole("checkbox", { name: "api" })).toBeNull();
		await next();
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/src/web"]);
		expect(machine).toHaveBeenCalledWith("create", undefined);
	});

	it("waits while the machine picked is offline", async () => {
		boxes();
		await toReposOn("Box B");
		act(() => publishSavedRemoteHosts([{ hostId: "box-b", label: "Box B", status: "offline" }]));
		expect(screen.getByRole("alert")).toHaveTextContent("Can't reach this host. Check that it is on and that its address is right.");
		expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
	});

	it("opens on the machine Create new asked for, from that machine's repos, and makes it there", async () => {
		boxes();
		const Entry = () => {
			useNewOrchestratorEntry(true);
			return <NewOrchestratorDialog />;
		};
		render(<TooltipProvider><Entry /></TooltipProvider>);
		act(() => useUiStore.getState().requestCreateProjectOn("box-b"));
		await next();
		await next();
		expect(screen.getByRole("combobox", { name: "Machine" })).toHaveTextContent("Box B");
		expect(screen.getByRole("checkbox", { name: "api" })).toBeChecked();
		await next();
		expect(machine).toHaveBeenCalledWith("create", "box-b");
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/srv/api"]);
	});

	const readyAgent = (id: string, label: string) => ({ id, label, installation: { state: "installed", freshness: "fresh" }, authentication: { state: "authorized", freshness: "fresh" }, effectiveReadiness: "ready", usageCount: 0 });
	const signedOutAgent = (id: string, label: string) => ({ ...readyAgent(id, label), authentication: { state: "unauthorized", freshness: "fresh" }, effectiveReadiness: "not_ready" });
	const picker = () => screen.getByRole("group", { name: "Agent picker" });

	it("offers this computer's ready agents beside the machine choice, starts on the Settings default, and makes it on the one picked", async () => {
		state.readiness.local = [readyAgent("claude-code", "Claude Code"), readyAgent("codex", "Codex"), signedOutAgent("cursor", "Cursor"), readyAgent("pi", "Pi"), readyAgent("gemini", "Gemini")];
		state.settings.local = { chatHarnesses: ["claude-code", "codex", "cursor", "pi", "gemini"], standaloneDefault: { agent: "codex", model: "gpt-5.5", effort: "medium" } };
		state.permissionModes = { modes: new Map([["claude-code", ["default", "auto"]], ["codex", ["auto"]], ["pi", ["bypass-permissions"]]]), unavailable: new Map([["gemini", "no adapter"]]) };
		renderOnboarding();
		await next();
		await next();
		const modelRow = picker().closest("[data-new-orchestrator-model-row]");
		expect(modelRow).toHaveTextContent(/^Model/);
		expect(screen.getByRole("radiogroup", { name: "Where should its agents work?" }).compareDocumentPosition(modelRow as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(picker()).toHaveAttribute("data-agent", "codex");
		expect(picker()).toHaveAttribute("data-model", "gpt-5.5");
		expect(picker()).toHaveAttribute("data-view", "local");
		expect(within(picker()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Claude Code", "Codex", "Gemini · Chat not set up", "Pi · Can't run an orchestrator", "Cursor · Not signed in", "Low effort", "Model B"]);
		await userEvent.click(within(picker()).getByRole("button", { name: "Claude Code" }));
		await userEvent.click(within(picker()).getByRole("button", { name: "Low effort" }));
		expect(picker()).toHaveAttribute("data-agent", "claude-code");
		await next();
		expect(create).toHaveBeenCalledWith({ name: expect.any(String), color: "green", objective: "", agent: { harness: "claude-code", model: "claude-code-model", mode: "", effort: "low" } });
	});

	it("holds Continue and Add later until it knows the agent, then makes it on the Settings default that arrived", async () => {
		state.readiness.local = "pending";
		state.settings.local = { chatHarnesses: ["claude-code", "codex"], standaloneDefault: { agent: "codex", model: "gpt-5.5", effort: "high" } };
		const view = renderOnboarding();
		await next();
		await next();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
		expect(screen.queryByRole("group", { name: "Agent picker" })).toBeNull();
		state.readiness.local = [readyAgent("claude-code", "Claude Code"), readyAgent("codex", "Codex")];
		view.rerender(<TooltipProvider><NewOrchestratorOnboarding /></TooltipProvider>);
		expect(picker()).toHaveAttribute("data-agent", "codex");
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ agent: { harness: "codex", model: "gpt-5.5", mode: "", effort: "high" } }));
	});

	it("still makes it, on the machine's own default agent, when its agents can't be read", async () => {
		state.readiness.local = "pending";
		state.settings.local = { chatHarnesses: ["codex"], standaloneDefault: { agent: "codex" } };
		const view = renderOnboarding();
		await next();
		await next();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
		state.readiness.local = undefined;
		view.rerender(<TooltipProvider><NewOrchestratorOnboarding /></TooltipProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith(expect.not.objectContaining({ agent: expect.anything() }));
	});

	it("keeps a model picked with its effort, as the picker sets them one after the other", async () => {
		state.readiness.local = [readyAgent("claude-code", "Claude Code")];
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(within(picker()).getByRole("button", { name: "Model B" }));
		expect(picker()).toHaveAttribute("data-model", "model-b");
		expect(picker()).toHaveAttribute("data-effort", "max");
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ agent: { harness: "claude-code", model: "model-b", mode: "", effort: "max" } }));
	});

	it("locks the agent, model and effort once it is made, as a retry keeps the agent it was made with", async () => {
		state.readiness.local = [readyAgent("claude-code", "Claude Code")];
		addRepos.mockRejectedValueOnce(new Error("repo failed"));
		renderOnboarding();
		await next();
		await next();
		expect(picker().parentElement).not.toHaveAttribute("inert");
		await next();
		expect(await screen.findByText("repo failed")).toBeInTheDocument();
		expect(picker().parentElement).toHaveAttribute("inert");
	});

	it("locks the agent while Continue prepares the repos, so it makes it with the agent shown", async () => {
		state.readiness.local = [readyAgent("claude-code", "Claude Code"), readyAgent("codex", "Codex")];
		let cloned: (value: { path: string; remoteUrl: string }) => void = () => undefined;
		prepare.mockReturnValue(new Promise((resolve) => { cloned = resolve; }));
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Clone from URL" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://github.com/acme/docs.git{Enter}");
		await next();
		expect(prepare).toHaveBeenCalled();
		expect(picker().closest("[inert]")).not.toBeNull();
		await act(async () => cloned({ path: "/Users/me/ao/projects/docs", remoteUrl: "" }));
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ agent: { harness: "claude-code", model: "", mode: "", effort: "" } }));
	});

	it("lists the agents of the machine picked, keeps each machine's pick, and makes it there with that agent", async () => {
		boxes();
		state.readiness.local = [readyAgent("claude-code", "Claude Code")];
		state.readiness["box-b"] = [readyAgent("codex", "Codex"), readyAgent("opencode", "OpenCode")];
		renderOnboarding();
		await next();
		await next();
		expect(picker()).toHaveAttribute("data-agent", "claude-code");
		await userEvent.click(screen.getByRole("combobox", { name: "Machine" }));
		await userEvent.click(screen.getByRole("option", { name: "Box B" }));
		expect(picker()).toHaveAttribute("data-agent", "codex");
		expect(picker()).toHaveAttribute("data-host", "box-b");
		expect(within(picker()).queryByRole("button", { name: "Claude Code" })).toBeNull();
		await userEvent.click(within(picker()).getByRole("button", { name: "OpenCode" }));
		await userEvent.click(screen.getByRole("combobox", { name: "Machine" }));
		await userEvent.click(screen.getByRole("option", { name: "This computer" }));
		expect(picker()).toHaveAttribute("data-agent", "claude-code");
		await userEvent.click(screen.getByRole("combobox", { name: "Machine" }));
		await userEvent.click(screen.getByRole("option", { name: "Box B" }));
		expect(picker()).toHaveAttribute("data-agent", "opencode");
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(machine).toHaveBeenCalledWith("create", "box-b");
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ agent: { harness: "opencode", model: "opencode-model", mode: "", effort: "high" } }));
	});

	it("offers the agents connected in Cloud, marks the others to connect, and makes it in Cloud on the one picked", async () => {
		state.features = ["orchestrators"];
		state.readiness.local = [readyAgent("claude-code", "Claude Code")];
		state.agents = ["codex"];
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(picker()).toHaveAttribute("data-agent", "codex");
		expect(picker()).toHaveAttribute("data-org", "org-1");
		expect(picker()).toHaveAttribute("data-view", "cloud");
		expect(within(picker()).getByRole("button", { name: "Claude Code · Not connected" })).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(within(picker()).getByRole("button", { name: "Low effort" }));
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(createCloud).toHaveBeenCalledWith(expect.objectContaining({ agent: { harness: "codex", model: "", mode: "", effort: "low" } }));
		expect(create).not.toHaveBeenCalled();
	});

	it("opens Agents settings in place of the picker when no agent is ready here", async () => {
		state.readiness.local = [signedOutAgent("claude-code", "Claude Code")];
		renderOnboarding();
		await next();
		await next();
		expect(screen.queryByRole("group", { name: "Agent picker" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Go to Agents settings" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global" });
		useUiStore.getState().closeSettings();
	});

	it("opens over the page from the store, and ✕ closes it without making one", async () => {
		useUiStore.getState().openNewOrchestrator();
		render(<TooltipProvider><NewOrchestratorDialog /></TooltipProvider>);
		expect(screen.getByRole("dialog", { name: "New orchestrator" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(useUiStore.getState().newOrchestratorOpen).toBe(false);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(create).not.toHaveBeenCalled();
	});

	it("names one from scratch with a free name, then numbers them once all are taken", () => {
		expect([...shuffledOrchestratorNames()].sort()).toEqual([...ORCHESTRATOR_NAMES].sort());
		expect(shuffledOrchestratorNames(() => 0)[0]).not.toBe(ORCHESTRATOR_NAMES[0]);
		const taken: string[] = ["disco cello ", "web-app"];
		while (taken.length < 26) taken.push(freeOrchestratorName(ORCHESTRATOR_NAMES, taken));
		expect(new Set(taken.map((name) => name.trim().toLowerCase())).size).toBe(26);
		expect(taken[2]).toBe("Velvet Viola");
		expect(taken[13]).toBe("Disco Cello 2");
		expect(taken[25]).toBe("Disco Cello 3");
	});

	it("numbers a template's name once it is taken", () => {
		expect(uniqueOrchestratorName("QA Engineer", ["web-app"])).toBe("QA Engineer");
		expect(uniqueOrchestratorName("QA Engineer", ["qa engineer", "QA Engineer 2"])).toBe("QA Engineer 3");
	});
});
