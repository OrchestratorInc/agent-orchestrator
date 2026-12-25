import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STANDALONE_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { getProjectLastOpenedAt } from "../lib/project-history";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { appShortcutBus } from "../test/app-shortcut-bus";
import { HomeRecents, useOpenOrchestratorShortcut } from "./HomeRecents";

const h = vi.hoisted(() => ({ navigate: vi.fn(), workspaces: [] as WorkspaceSummary[], mode: "v1" as "v1" | "v2" }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => h.navigate }));
vi.mock("../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: h.workspaces }), useRemoteWorkspaces: () => ({ data: [] }) }));
vi.mock("../hooks/useOrchestratorMode", () => ({ useOrchestratorMode: () => h.mode }));
vi.mock("../hooks/useOrchestratorPlaces", async () => {
	const { joinOrchestratorPlaces } = await import("../lib/orchestrator-places");
	return { useOrchestratorPlaces: (projects: WorkspaceSummary[]) => joinOrchestratorPlaces(projects, { cloudUserId: "me" }) };
});
vi.mock("../hooks/useProjectAvatars", () => ({ useProjectAvatars: () => new Map(), projectAvatarKey: (p: { id: string }) => p.id }));
vi.mock("./bots/BotMascot", () => ({ BotMascot: ({ color }: { color: string }) => <span data-testid="row-icon" data-kind="mascot" data-color={color} /> }));
vi.mock("./ProjectIcon", () => ({ ProjectIcon: () => <span data-testid="row-icon" data-kind="project" /> }));

const session = (id: string, kind: "worker" | "orchestrator", at: string): WorkspaceSession =>
	({ id, workspaceId: "p", title: id, provider: "claude-code", kind, status: "idle", createdAt: at, updatedAt: at, prs: [] }) as unknown as WorkspaceSession;

const project = (id: string, sessions: WorkspaceSession[], extra: Partial<WorkspaceSummary> = {}): WorkspaceSummary =>
	({ id, name: id, path: `/repo/${id}`, sessions, ...extra }) as WorkspaceSummary;

const bot = (id: string, name: string, color: string) => project(id, [], { identity: { name, color } } as Partial<WorkspaceSummary>);
const kinds = () => screen.getAllByTestId("row-icon").map((icon) => icon.getAttribute("data-kind"));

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
		expect(screen.getAllByTestId("row-icon")).toHaveLength(1);
		expect(screen.getByText("proj-orch")).toBeInTheDocument();
		expect(screen.queryByText("proj-workers")).not.toBeInTheDocument();
		expect(screen.queryByText("agent-1")).not.toBeInTheDocument();
	});

	it("V2: a bot shows its name and coloured mascot", () => {
		h.mode = "v2";
		h.workspaces = [bot("proj-0", "Bot Ada", "violet")];
		render(<HomeRecents />);
		expect(screen.getByText("Bot Ada")).toBeInTheDocument();
		expect(screen.getByTestId("row-icon")).toHaveAttribute("data-kind", "mascot");
		expect(screen.getByTestId("row-icon")).toHaveAttribute("data-color", "violet");
	});

	it("V1: no mascots; the project's avatar and name, and only projects with an orchestrator session", () => {
		h.workspaces = [
			{ ...orchestratorProjects(1)[0], identity: { name: "Bot Ada", color: "violet" } } as WorkspaceSummary,
			bot("bot-only", "Bot Bee", "blue"),
		];
		render(<HomeRecents />);
		expect(kinds()).toEqual(["project"]);
		expect(screen.getByText("proj-0")).toBeInTheDocument();
		expect(screen.queryByText("Bot Ada")).not.toBeInTheDocument();
		expect(screen.queryByText("bot-only")).not.toBeInTheDocument();
	});

	it("orders and times rows by orchestrator activity: a newer worker never moves a row", () => {
		h.workspaces = [
			project("older", [session("older-orchestrator", "orchestrator", "2026-12-01T00:00:00Z"), session("w", "worker", "2026-12-21T00:00:00Z")]),
			project("newer", [session("newer-orchestrator", "orchestrator", "2026-12-10T00:00:00Z")]),
		];
		render(<HomeRecents />);
		const rows = screen.getAllByRole("button").map((row) => row.textContent ?? "");
		expect(rows[0]).toContain("newer");
		expect(rows[1]).toContain("older");
	});

	it("shows 3 by default, and Show more expands in place to at most 10", () => {
		h.workspaces = orchestratorProjects(12);
		render(<HomeRecents />);
		expect(screen.getAllByTestId("row-icon")).toHaveLength(3);
		for (const name of ["proj-0", "proj-1", "proj-2"]) expect(screen.getByText(name)).toBeInTheDocument();
		expect(screen.queryByText("proj-3")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Show more" }));
		expect(screen.getAllByTestId("row-icon")).toHaveLength(10);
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
		h.workspaces = [bot("proj-0", "Bot", "blue")];
		render(<HomeRecents />);
		fireEvent.click(screen.getByText("Bot"));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-0" }, search: {} });
		// The shell records visits only on project routes, so the orchestrator view records its own.
		expect(getProjectLastOpenedAt("proj-0")).toBeTruthy();
	});

	it("V2: shows an orchestrator with places on this computer and in Cloud once, and opens the one that runs it", () => {
		h.mode = "v2";
		const identity = { name: "Checkout", color: "blue", orchestratorId: "orc_1" };
		h.workspaces = [
			project("here", [{ ...session("l1", "orchestrator", "2026-12-20T00:00:00Z"), isTerminated: true }], { identity } as Partial<WorkspaceSummary>),
			project("there", [session("c1", "orchestrator", "2026-12-10T00:00:00Z")], { identity, kind: "cloud", cloudOrgId: "org", cloudCreatedByUserId: "me" } as Partial<WorkspaceSummary>),
			project("other", [session("o1", "orchestrator", "2026-12-15T00:00:00Z")], { identity: { name: "Other", color: "red" } } as Partial<WorkspaceSummary>),
		];
		render(<HomeRecents />);
		// What was used last in any of its places counts.
		expect(screen.getAllByRole("button").map((row) => row.textContent?.replace(/\d.*/, ""))).toEqual(["Checkout", "Other"]);
		fireEvent.click(screen.getByText("Checkout"));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "there" }, search: {} });
		render(<OpenOrchestratorShortcut projectId="here" />);
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "there" }, search: {} });
	});
});

function OpenOrchestratorShortcut({ projectId }: { projectId: string }) {
	useOpenOrchestratorShortcut(projectId);
	return null;
}

describe("useOpenOrchestratorShortcut", () => {
	it("⌘⇧O on the new session page opens the most recent orchestrator, or the picked project's, at once", () => {
		h.mode = "v2";
		h.workspaces = [
			project("older", [session("older-orchestrator", "orchestrator", "2026-12-01T00:00:00Z")], { identity: { name: "Older", color: "blue" } } as Partial<WorkspaceSummary>),
			project("newer", [session("newer-orchestrator", "orchestrator", "2026-12-10T00:00:00Z")], { identity: { name: "Newer", color: "blue" } } as Partial<WorkspaceSummary>),
		];
		const { rerender } = render(<OpenOrchestratorShortcut projectId={STANDALONE_WORKSPACE_ID} />);
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "newer" }, search: {} });
		rerender(<OpenOrchestratorShortcut projectId="older" />);
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(h.navigate).toHaveBeenLastCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "older" }, search: {} });
		h.mode = "v1";
		rerender(<OpenOrchestratorShortcut projectId="newer" />);
		act(() => appShortcutBus.emit({ id: "open-orchestrator" }));
		expect(h.navigate).toHaveBeenLastCalledWith(sessionNavigateTarget("newer", "newer-orchestrator"));
		expect(h.navigate).toHaveBeenCalledTimes(3);
	});
});
