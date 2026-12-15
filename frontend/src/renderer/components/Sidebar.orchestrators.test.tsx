import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { agentReadinessQueryKey } from "../hooks/useAgentReadinessQuery";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const { state, navigate } = vi.hoisted(() => ({ state: { mode: "v1" as "v1" | "v2" }, navigate: vi.fn() }));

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
			select({ location: { pathname: "/", search: {} } }),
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

function renderSidebar(workspaces: WorkspaceSummary[] = [project]) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(agentReadinessQueryKey, { agents: [agentReadiness("claude-code", "Claude Code")] });
	const noop = vi.fn().mockResolvedValue(undefined);
	render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<SidebarProvider defaultOpen>
					<Sidebar
						workspaces={workspaces}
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

	it("keeps V1's project list as it was", () => {
		state.mode = "v1";
		renderSidebar();
		expect(screen.getByText("Projects")).toBeInTheDocument();
		expect(document.querySelector("[data-project-label]")).toHaveTextContent("web-app");
		expect(document.querySelector('svg[data-bot-color="amber"]')).toBeNull();
		expect(screen.getByRole("button", { name: "Project actions for web-app" })).toBeInTheDocument();
	});
});
