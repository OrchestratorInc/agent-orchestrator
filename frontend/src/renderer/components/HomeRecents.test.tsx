import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STANDALONE_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { HomeRecents } from "./HomeRecents";

const h = vi.hoisted(() => ({ navigate: vi.fn(), workspaces: [] as WorkspaceSummary[], mode: "v1" as "v1" | "v2" }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => h.navigate }));
vi.mock("../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: h.workspaces }) }));
vi.mock("../hooks/useOrchestratorMode", () => ({ useOrchestratorMode: () => h.mode }));
vi.mock("./bots/BotMascot", () => ({ BotMascot: ({ color }: { color: string }) => <span data-testid="mascot" data-color={color} /> }));

const session = (id: string, kind: "worker" | "orchestrator", at: string): WorkspaceSession =>
	({ id, workspaceId: "p", title: id, provider: "claude-code", kind, status: "idle", createdAt: at, updatedAt: at, prs: [] }) as unknown as WorkspaceSession;

const project = (id: string, sessions: WorkspaceSession[], extra: Partial<WorkspaceSummary> = {}): WorkspaceSummary =>
	({ id, name: id, path: `/repo/${id}`, sessions, ...extra }) as WorkspaceSummary;

/** n projects, each with its orchestrator, newest first by index. */
const orchestratorProjects = (n: number) => Array.from({ length: n }, (_, i) =>
	project(`proj-${i}`, [session(`proj-${i}-orchestrator`, "orchestrator", new Date(Date.UTC(2026, 11, 20 - i)).toISOString())]));

beforeEach(() => {
	h.navigate.mockReset();
	h.workspaces = [];
	h.mode = "v1";
});

describe("HomeRecents", () => {
	it("lists orchestrators only: one per project, never worker-only projects, Scratchpad or standalone agents", () => {
		h.workspaces = [
			project("proj-orch", [session("w1", "worker", "2026-12-20T00:00:00Z"), session("proj-orch-orchestrator", "orchestrator", "2026-12-19T00:00:00Z")]),
			project("proj-workers", [session("w2", "worker", "2026-12-21T00:00:00Z")]),
			project(STANDALONE_WORKSPACE_ID, [session("s1", "worker", "2026-12-21T00:00:00Z")], { kind: STANDALONE_PROJECT_KIND }),
			project("agent-1", [session("agent-1-orchestrator", "orchestrator", "2026-12-21T00:00:00Z")], { standaloneAgent: true }),
		];
		render(<HomeRecents />);
		expect(screen.getAllByTestId("mascot")).toHaveLength(1);
		expect(screen.getByText("proj-orch")).toBeInTheDocument();
		expect(screen.queryByText("proj-workers")).not.toBeInTheDocument();
		expect(screen.queryByText("agent-1")).not.toBeInTheDocument();
	});

	it("shows the orchestrator's name and coloured mascot", () => {
		h.workspaces = [project("proj-0", [], { identity: { name: "Bot Ada", color: "violet" } } as Partial<WorkspaceSummary>)];
		render(<HomeRecents />);
		expect(screen.getByText("Bot Ada")).toBeInTheDocument();
		expect(screen.getByTestId("mascot")).toHaveAttribute("data-color", "violet");
	});

	it("shows 3 by default, and Show more expands in place to at most 10", () => {
		h.workspaces = orchestratorProjects(12);
		render(<HomeRecents />);
		expect(screen.getAllByTestId("mascot")).toHaveLength(3);
		for (const name of ["proj-0", "proj-1", "proj-2"]) expect(screen.getByText(name)).toBeInTheDocument();
		expect(screen.queryByText("proj-3")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Show more" }));
		expect(screen.getAllByTestId("mascot")).toHaveLength(10);
		expect(screen.queryByText("proj-10")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
	});

	it("offers no Show more with 3 or fewer, and renders nothing with none", () => {
		h.workspaces = orchestratorProjects(3);
		const { unmount } = render(<HomeRecents />);
		expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
		unmount();
		h.workspaces = [];
		render(<HomeRecents />);
		expect(screen.queryByTestId("home-recents")).not.toBeInTheDocument();
	});

	it("opens the project's orchestrator: its page in V1, its view in V2", () => {
		h.workspaces = orchestratorProjects(1);
		const { unmount } = render(<HomeRecents />);
		fireEvent.click(screen.getByText("proj-0"));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-0" } });
		unmount();
		h.mode = "v2";
		h.workspaces = [project("proj-0", [], { identity: { name: "Bot", color: "blue" } } as Partial<WorkspaceSummary>)];
		render(<HomeRecents />);
		fireEvent.click(screen.getByText("Bot"));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-0" }, search: {} });
	});
});
