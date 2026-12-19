import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readBotSetup, resetBotSetupCache } from "../../lib/bot-setup";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";

const { state, navigate, create, createCloud, addRepos, prepare, upgrade } = vi.hoisted(() => ({
	state: {
		cloud: true,
		features: [] as string[],
		session: "authenticated" as string,
		signIn: vi.fn(),
		granted: [] as { url: string; fullName: string; owner: string; isPrivate: boolean }[],
		connected: true,
	},
	navigate: vi.fn(),
	create: vi.fn(),
	createCloud: vi.fn(),
	addRepos: vi.fn(),
	prepare: vi.fn(),
	upgrade: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: state.cloud, loading: false }) }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: [{ id: "web", name: "web-app", path: "/src/web", sessions: [], identity: { name: "Orchestrator 2", color: "blue" } }] }),
}));
vi.mock("../../hooks/useProjectBot", () => ({
	ORCHESTRATOR_OBJECTIVE_MAX_LENGTH: 16384,
	useCreateOrchestratorProject: () => ({ mutateAsync: create }),
	useCreateCloudOrchestrator: () => ({ mutateAsync: createCloud }),
	useAddNewOrchestratorRepos: () => addRepos,
}));
vi.mock("../../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ ready: true, org: { id: "org-1", displayName: "Acme" }, features: state.features }),
}));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: state.session, signIn: state.signIn }) }));
vi.mock("../../lib/cloud-upgrade", () => ({ openCloudUpgrade: upgrade }));
vi.mock("../../hooks/useRepoSetup", () => ({ checkRepo: async () => ({ ready: true }), isRepoFolderRefusal: () => false }));
vi.mock("../../hooks/usePreparedClone", () => ({
	usePreparedClone: () => ({
		checkDestination: async () => ({ path: "", exists: false, canUseExisting: false }),
		prepare,
		cleanup: async () => undefined,
	}),
}));
vi.mock("../bots/CloudRepoSources", () => ({
	cloudRepoAccount: () => undefined,
	useCloudRepoSources: ({ onRepo }: { onRepo: (url: string) => void }) => ({
		granted: state.granted,
		connected: state.connected,
		connecting: false,
		connect: () => onRepo("https://github.com/acme/api"),
		openFolder: () => undefined,
		busy: false,
		progress: undefined,
		asking: false,
		element: null,
	}),
}));
vi.mock("../bots/BotColorPicker", () => ({ BotColorPicker: () => <span>colours</span> }));

import { NewOrchestratorDialog, NewOrchestratorOnboarding, nextOrchestratorName, uniqueOrchestratorName } from "./NewOrchestratorOnboarding";

const QA_TEXT = "Test each pull request I open by running end-to-end checks on the affected flows.";
const renderOnboarding = () => render(<TooltipProvider><NewOrchestratorOnboarding /></TooltipProvider>);
const next = () => userEvent.click(screen.getByRole("button", { name: "Continue" }));

describe("NewOrchestratorOnboarding", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.localStorage.clear();
		resetBotSetupCache();
		state.cloud = true;
		state.features = [];
		state.session = "authenticated";
		state.granted = [];
		state.connected = true;
		create.mockResolvedValue("orchestrator-3");
		createCloud.mockResolvedValue("cloud-orchestrator");
	});

	it("asks the objective, then the character, then the repos, and makes it only at the last Continue", async () => {
		renderOnboarding();
		expect(screen.getByText("Step 1 of 3 · Objective")).toBeInTheDocument();
		const objectives = screen.getByRole("radiogroup", { name: "Objective" });
		expect(within(objectives).getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
			expect.stringContaining("PR Reviewer"),
			expect.stringContaining("QA Engineer"),
			expect.stringContaining("Security Engineer"),
			"Start from scratch",
		]);
		expect(within(objectives).getByRole("radio", { name: /PR Reviewer/ })).toHaveAttribute("aria-checked", "true");
		await userEvent.click(within(objectives).getByRole("radio", { name: /QA Engineer/ }));
		// The pick previews on the left: its title and the objective it saves.
		expect(screen.getByRole("heading", { name: "QA Engineer" })).toBeInTheDocument();
		expect(screen.getByText(new RegExp(QA_TEXT))).toBeInTheDocument();
		await next();

		expect(screen.getByText("Step 2 of 3 · Character")).toBeInTheDocument();
		// Named after the objective until the name is edited.
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("QA Engineer");
		expect(screen.getByText("Hi, I'm QA Engineer.")).toBeInTheDocument();
		await next();

		expect(screen.getByText("Step 3 of 3 · Repos")).toBeInTheDocument();
		expect(create).not.toHaveBeenCalled();
		expect(screen.getByRole("checkbox", { name: "web-app" })).toBeChecked();
		await next();
		expect(create).toHaveBeenCalledWith({ name: "QA Engineer", color: "green", objective: expect.stringContaining(QA_TEXT) });
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/src/web"]);
		expect(readBotSetup("orchestrator-3")).toEqual({ page: true, repos: { names: ["web-app"], paths: ["/src/web"] }, done: true });
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "orchestrator-3" } });
	});

	it("takes an objective written from scratch, and names it Orchestrator N", async () => {
		renderOnboarding();
		await userEvent.click(screen.getByRole("radio", { name: "Start from scratch" }));
		expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "Ship the docs site");
		await next();
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Orchestrator 3");
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Add later" }));
		expect(create).toHaveBeenCalledWith({ name: "Orchestrator 3", color: "green", objective: "Ship the docs site" });
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, []);
		expect(readBotSetup("orchestrator-3")).toEqual({ page: true, repos: { later: true }, done: true });
	});

	it("keeps an edited name, and the picked repos, through Back", async () => {
		renderOnboarding();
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
	});

	it("clones a link added with Add another in its row when Continue is pressed", async () => {
		prepare.mockResolvedValue({ path: "/Users/me/ao/projects/agent-orchestrator", remoteUrl: "" });
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("button", { name: "Add another" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Repository URL" }), "https://github.com/OrchestratorInc/agent-orchestrator.git");
		expect(screen.getByText("Repository will be created at ~/ao/projects/agent-orchestrator.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Clone" }));
		expect(screen.getByRole("checkbox", { name: "agent-orchestrator" })).toBeChecked();
		expect(prepare).not.toHaveBeenCalled();
		await next();
		expect(prepare).toHaveBeenCalledWith("https://github.com/OrchestratorInc/agent-orchestrator.git", "~/ao/projects", expect.any(Function));
		expect(addRepos).toHaveBeenCalledWith("orchestrator-3", false, ["/src/web", "/Users/me/ao/projects/agent-orchestrator"]);
	});

	it("asks a signed-out user to sign in on the repos step before Cloud can make it", async () => {
		state.session = "unauthenticated";
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("tab", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Sign in to Orchestrator Cloud" }));
		expect(state.signIn).toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
		expect(screen.getByRole("button", { name: "Add later" })).toBeDisabled();
	});

	it("offers an upgrade where the Cloud plan has no orchestrators", async () => {
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("tab", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Upgrade plan" }));
		expect(upgrade).toHaveBeenCalledWith("plan_refusal");
		expect(createCloud).not.toHaveBeenCalled();
	});

	it("makes it in Cloud with the repos picked from GitHub", async () => {
		state.features = ["orchestrators"];
		state.connected = false;
		renderOnboarding();
		await next();
		await next();
		await userEvent.click(screen.getByRole("tab", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
		expect(screen.getByRole("checkbox", { name: "api" })).toBeChecked();
		await next();
		expect(createCloud).toHaveBeenCalledWith({ name: "PR Reviewer", color: "green", objective: expect.stringContaining("Keep my PR review queue clear.") });
		expect(addRepos).toHaveBeenCalledWith("cloud-orchestrator", true, ["https://github.com/acme/api"]);
		expect(create).not.toHaveBeenCalled();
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

	it("names it after the first free number, or the objective with the first free number after it", () => {
		expect(nextOrchestratorName(["web-app", "Orchestrator 2"], (n) => `Orchestrator ${n}`)).toBe("Orchestrator 3");
		expect(nextOrchestratorName(["Orchestrator 3", "a"], (n) => `Orchestrator ${n}`)).toBe("Orchestrator 4");
		expect(uniqueOrchestratorName("QA Engineer", ["web-app"])).toBe("QA Engineer");
		expect(uniqueOrchestratorName("QA Engineer", ["qa engineer", "QA Engineer 2"])).toBe("QA Engineer 3");
	});
});
