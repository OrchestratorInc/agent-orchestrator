import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { agentReadinessQueryKey } from "../hooks/useAgentReadinessQuery";
import { sessionUiKey } from "../lib/hosts";
import { botFaceKey, useBotFaceStore } from "../stores/bot-face-store";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { publishSavedRemoteHosts } from "../lib/saved-remote-hosts";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const { state, navigate, location } = vi.hoisted(() => ({ state: { mode: "v1" as "v1" | "v2" }, navigate: vi.fn(), location: { pathname: "/", search: {} as object } }));

vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));
vi.mock("motion/react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("motion/react")>();
	return { ...actual, AnimatePresence: ({ children }: { children: React.ReactNode }) => children };
});
vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return {
		...actual,
		useNavigate: () => navigate,
		useParams: () => ({}),
		useRouterState: ({ select }: { select: (state: { location: { pathname: string; search: object } }) => unknown }) =>
			select({ location }),
	};
});
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { orchestratorMode: state.mode }, isLoading: false, error: undefined }),
}));
vi.mock("../lib/api-client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { GET: vi.fn(() => new Promise(() => {})), POST: vi.fn() } };
});

import { Sidebar } from "./Sidebar";
import { SidebarV2 } from "./SidebarV2";
import { ProjectOrchestratorsRail } from "./projectbots/ProjectBotsSidebar";

const worker: WorkspaceSession = {
	id: "web-2",
	workspaceId: "web",
	workspaceName: "web-app",
	title: "Fix login redirect",
	provider: "claude-code",
	kind: "worker",
	status: "working",
	updatedAt: "2026-12-09T00:00:00Z",
	prs: [],
};

const project: WorkspaceSummary = {
	id: "web",
	name: "web-app",
	kind: "workspace",
	path: "/code/web-app",
	sessions: [worker],
	identity: { name: "Shipper", color: "amber.singer", nameSet: true, setUp: true },
};

function renderSidebar(workspaces: WorkspaceSummary[] = [project], { open = true, remote = [], Component = Sidebar }: { open?: boolean; remote?: WorkspaceSummary[]; Component?: typeof Sidebar | typeof SidebarV2 } = {}) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(agentReadinessQueryKey, { agents: [agentReadiness("claude-code", "Claude Code")] });
	const noop = vi.fn().mockResolvedValue(undefined);
	render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<SidebarProvider defaultOpen={open}>
					<Component
						workspaces={workspaces}
						remoteWorkspaces={remote}
						onCloneProject={noop}
						onCreateProject={noop}
						onInitializeProject={noop}
						onRemoveProject={noop}
						onCreateRemoteProject={noop}
						onInitializeRemoteProject={noop}
					/>
				</SidebarProvider>
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("Sidebar in Orchestrator V2", () => {
	beforeEach(() => {
		window.localStorage.clear();
		navigate.mockClear();
		location.pathname = "/";
		location.search = {};
	});

	it("lists each project as its orchestrator, with its sessions, and opens the orchestrator view", async () => {
		state.mode = "v2";
		renderSidebar();
		expect(screen.getByText("Orchestrators")).toBeInTheDocument();
		expect(screen.queryByText("Projects")).not.toBeInTheDocument();
		const label = document.querySelector("[data-project-label]")!;
		expect(label).toHaveTextContent("Shipper");
		expect(document.querySelector('svg[data-bot-color="amber"]')).not.toBeNull();
		await userEvent.click(label);
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "web" }, search: {} });
		expect(screen.getByText("Fix login redirect")).toBeInTheDocument();
	});

	it("names the row's menu for the orchestrator, not the project", async () => {
		state.mode = "v2";
		renderSidebar();
		await userEvent.click(screen.getByRole("button", { name: "Orchestrator actions for Shipper" }));
		expect(await screen.findByRole("menuitem", { name: /Orchestrator settings/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /Remove orchestrator/ })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /project/i })).not.toBeInTheDocument();
	});

	it("keeps a project whose orchestrator agent has no Chat as a project in V2", () => {
		state.mode = "v2";
		renderSidebar([{ ...project, identity: { ...project.identity!, chatUnsupported: true } }]);
		expect(document.querySelector("[data-project-label]")).toHaveTextContent("web-app");
		expect(document.querySelector('svg[data-bot-color="amber"]')).toBeNull();
		expect(screen.getByRole("button", { name: "Project actions for web-app" })).toBeInTheDocument();
	});

	it("offers the global all-projects orchestrator above the per-project rows", () => {
		state.mode = "v1";
		window.localStorage.setItem("ao.leftSidebarV2", "true");
		renderSidebar([project], { Component: SidebarV2 });
		expect(screen.getByRole("button", { name: "All projects" })).toBeInTheDocument();
		expect(document.querySelector("[data-global-orchestrator-row]")).not.toBeNull();
	});

	it("keeps V1's project list as it was", () => {
		state.mode = "v1";
		renderSidebar();
		expect(screen.getByText("Projects")).toBeInTheDocument();
		expect(document.querySelector("[data-project-label]")).toHaveTextContent("web-app");
		expect(document.querySelector('svg[data-bot-color="amber"]')).toBeNull();
		expect(screen.getByRole("button", { name: "Project actions for web-app" })).toBeInTheDocument();
	});
});

describe.each([["Sidebar", Sidebar], ["SidebarV2", SidebarV2]] as const)("%s's collapsed rail", (_name, Component) => {
	const hosted: WorkspaceSummary = { ...project, id: "api", name: "api", hostId: "box", sessions: [], identity: { name: "Builder", color: "teal.crash", nameSet: true, setUp: true } };
	const noChat: WorkspaceSummary = { ...project, id: "old", name: "old", sessions: [], identity: { name: "Old", color: "blue", nameSet: true, setUp: true, chatUnsupported: true } };
	const rail = () => document.querySelector<HTMLElement>("[data-sidebar-orchestrators-rail]");

	beforeEach(() => {
		window.localStorage.clear();
		const remoteKey = sessionUiKey(hosted.id, hosted.hostId);
		useSidebarViewStore.setState({
			orchestratorProjectIds: [project.id, noChat.id, remoteKey],
			orchestratorSort: "manual",
			orchestratorOrder: [remoteKey, project.id],
		});
		navigate.mockClear();
		location.pathname = "/";
		location.search = {};
		publishSavedRemoteHosts([{ hostId: "box", label: "Build box", status: "connected" }]);
	});

	afterEach(() => publishSavedRemoteHosts([]));

	it("keeps each orchestrator reachable as its face in V2, a remote machine's named with it", async () => {
		state.mode = "v2";
		renderSidebar([project, noChat], { open: false, remote: [hosted], Component });
		const faces = within(rail()!).getAllByRole("button");
		const labels = faces.map((face) => face.getAttribute("aria-label") ?? face.textContent);
		expect(labels).toEqual(["Shipper", "Builder · Build box"]);
		expect(rail()!.closest("[inert]")).toBeNull();
		expect(rail()!.querySelector('svg[data-bot-color="amber"]')).not.toBeNull();

		await userEvent.click(within(rail()!).getByRole("button", { name: "Shipper" }));
		expect(navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "web" }, search: {} });
		await userEvent.click(within(rail()!).getByRole("button", { name: "Builder · Build box" }));
		expect(navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "api" }, search: { host: "box" } });
	});

	it("marks the orchestrator whose view is showing", () => {
		state.mode = "v2";
		location.pathname = "/orchestrators/api";
		location.search = { host: "box" };
		renderSidebar([project], { open: false, remote: [hosted], Component });
		const shipper = within(rail()!).getByRole("button", { name: "Shipper" });
		const builder = within(rail()!).getByRole("button", { name: "Builder · Build box" });
		expect(builder).toHaveAttribute("aria-current", "page");
		expect(shipper).not.toHaveAttribute("aria-current");
	});

	it("shows no faces in V1, or while the sidebar is open", () => {
		state.mode = "v1";
		renderSidebar([project], { open: false, Component });
		expect(within(rail()!).queryAllByRole("button")).toEqual([]);
		cleanup();
		state.mode = "v2";
		renderSidebar([project], { Component });
		expect(rail()).toBeNull();
	});
});

it("tells the rail an orchestrator works only while its open chat types, not from its session", () => {
	state.mode = "v2";
	const orchestrator: WorkspaceSession = { ...worker, id: "web-1", kind: "orchestrator", activity: { state: "active", lastActivityAt: "2026-12-09T00:00:00Z" } };
	const remote: WorkspaceSummary = { ...project, hostId: "box", identity: { ...project.identity!, name: "Builder" }, sessions: [orchestrator] };
	render(
		<ProjectOrchestratorsRail
			workspaces={[project]}
			remoteWorkspaces={[remote]}
			renderOrchestrator={({ orchestrator: face, working }) => <p key={face.id}>{`${face.name}: ${working ? "working" : "idle"}`}</p>}
		/>,
	);
	expect(screen.getByText("Shipper: idle")).toBeInTheDocument();
	expect(screen.getByText("Builder: idle")).toBeInTheDocument();
	act(() => useBotFaceStore.setState({ faces: { [botFaceKey("box", "web-1")]: { 1: "working" } } }));
	expect(screen.getByText("Builder: working")).toBeInTheDocument();
	act(() => useBotFaceStore.setState({ faces: {} }));
	expect(screen.getByText("Builder: idle")).toBeInTheDocument();
});
