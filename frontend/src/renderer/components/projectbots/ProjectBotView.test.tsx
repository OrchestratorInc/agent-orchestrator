import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, navigate, setBot, refetch } = vi.hoisted(() => ({
	state: {
		workspace: undefined as object | undefined,
		ensure: { data: undefined as object | undefined, error: null as object | null },
		home: undefined as object | undefined,
		hosts: [] as object[],
		repos: [{ name: "web" }] as object[],
	},
	navigate: vi.fn(),
	setBot: vi.fn(),
	refetch: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useRemoteHosts", () => ({ useRemoteHosts: () => ({ hosts: state.hosts }) }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: state.workspace ? [state.workspace] : [], isLoading: false }),
	useRemoteHostWorkspacesQuery: () => ({ data: state.workspace ? [state.workspace] : [], isLoading: false }),
	useWorkspaceSession: (id: string) => ({ data: id ? state.home : undefined }),
}));
vi.mock("../../hooks/useProjectBot", () => ({
	useEnsureChatOrchestrator: () => ({ ...state.ensure, refetch }),
	useSetOrchestratorIdentity: () => ({ mutate: setBot, isPending: false, error: null }),
	useProjectRepos: () => ({ isSuccess: true, data: state.repos }),
}));
vi.mock("../bots/BotCharacterPicker", () => ({ BotCharacterPicker: () => <span>characters</span> }));
vi.mock("../bots/BotColorPicker", () => ({ BotColorPicker: () => <span>colours</span> }));
vi.mock("../chat/SessionChatSurface", () => ({
	SessionChatSurface: (props: { session: { id: string } }) => <div data-testid="chat">{props.session.id}</div>,
}));
vi.mock("../PageTopbar", () => ({
	noDragStyle: undefined,
	PageTopbar: ({ lead, actions }: { lead: React.ReactNode; actions: React.ReactNode }) => <header>{lead}{actions}</header>,
}));
vi.mock("../SessionInspectorRail", async (importOriginal) => ({
	...(await importOriginal<typeof import("../SessionInspectorRail")>()),
	SessionInspectorRail: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => (isOpen ? <div data-testid="rail">{children}</div> : null),
}));
vi.mock("../bots/BotLookPopover", () => ({ BotLookPopover: () => <span>look</span> }));
vi.mock("./ProjectBotPanel", () => ({
	ProjectBotPanel: () => <div data-testid="panel" />,
	ProjectRepoTray: () => <span>tray</span>,
	ProjectRepoSetupCard: ({ onLater }: { onLater: () => void }) => <button type="button" onClick={onLater}>repo setup</button>,
}));

import { ProjectBotView } from "./ProjectBotView";

const bot = { name: "Ops", color: "blue", objective: "", setUp: true, nameSet: false };

function show() {
	return render(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
}

describe("ProjectBotView", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [], identity: bot };
		state.ensure = { data: undefined, error: null };
		state.home = undefined;
		state.hosts = [];
		state.repos = [{ name: "web" }];
	});

	it("shows the switch to Chat until the orchestrator is ready, then its chat", () => {
		state.ensure.data = { state: "switching" };
		const { rerender } = show();
		expect(screen.getByRole("status")).toHaveTextContent("Switching the orchestrator to Chat");
		expect(screen.queryByTestId("chat")).toBeNull();

		state.ensure.data = { state: "ready", session: { id: "ao-orchestrator-1" } };
		state.home = { id: "ao-orchestrator-1" };
		rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.getByTestId("chat")).toHaveTextContent("ao-orchestrator-1");
	});

	it("shows why the switch failed with a retry, never a terminal", async () => {
		state.ensure.data = { state: "failed", reasonCode: "CHAT_AUTH_REQUIRED", reason: "Sign in to Claude Code on this computer." };
		show();
		expect(screen.getByRole("alert")).toHaveTextContent("Sign in to Claude Code on this computer.");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(refetch).toHaveBeenCalled();
	});

	it("sets up the orchestrator on first open, and Skip marks it set up", async () => {
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [], identity: { ...bot, setUp: false } };
		state.ensure.data = { state: "switching" };
		show();
		expect(screen.getByRole("dialog", { name: "Set up your orchestrator" })).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Bot name" })).toHaveValue("Ops");
		await userEvent.click(screen.getByRole("button", { name: "Skip" }));
		expect(setBot).toHaveBeenCalledWith({ setUp: true });

		await userEvent.clear(screen.getByRole("textbox", { name: "Bot name" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Bot name" }), "Release");
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "Ship it");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(setBot).toHaveBeenLastCalledWith({ name: "Release", color: undefined, objective: "Ship it", setUp: true });
	});

	it("asks which code to work on while the project has no repos, until Later", async () => {
		state.repos = [];
		state.ensure.data = { state: "switching" };
		show();
		await userEvent.click(screen.getByRole("button", { name: "repo setup" }));
		expect(screen.queryByRole("button", { name: "repo setup" })).toBeNull();
	});

	it("tells the user to update a host whose daemon predates V2", () => {
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [] };
		state.hosts = [{ hostId: "h1", label: "Studio", status: "connected" }];
		render(<ProjectBotView projectId="ao" hostId="h1" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.getByRole("alert")).toHaveTextContent("Update Studio to use Orchestrator V2");
	});
});

describe("ProjectBotView after ready", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.hosts = [];
		state.repos = [{ name: "web" }];
		state.ensure = { data: { state: "ready", session: { id: "ao-1" } }, error: null };
		state.home = { id: "ao-1" };
	});

	it("asks again when another window ends the orchestrator it shows", () => {
		const orchestrator = { id: "ao-1", kind: "orchestrator", mode: "chat", isTerminated: false };
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [orchestrator], identity: bot };
		const { rerender } = show();
		expect(refetch).not.toHaveBeenCalled();
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [{ ...orchestrator, isTerminated: true }], identity: bot };
		rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(refetch).toHaveBeenCalledTimes(1);
	});
});
