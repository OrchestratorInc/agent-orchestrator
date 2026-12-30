import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attentionZone, workerSessions, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";

const h = vi.hoisted(() => ({
	setAttentionState: vi.fn(),
	navigate: vi.fn(),
	mode: "v1" as "v1" | "v2",
	workspaces: [] as WorkspaceSummary[],
	listener: null as null | ((target: { projectId: string; hostId?: string }) => void),
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceTraySessions: () => ({
		data: h.workspaces.flatMap((workspace) =>
			workerSessions(workspace.sessions).flatMap((session) => {
				const zone = attentionZone(session);
				if ((zone === "merge" && session.status === "merged") || (zone !== "action" && zone !== "merge")) return [];
				return [{ projectId: workspace.id, projectName: workspace.name, sessionId: session.id, title: session.title, zone }];
			}),
		),
	}),
	workspaceQueryKey: ["workspaces"],
	workspaceQueryKeyForHost: (hostId?: string) => ["workspaces", hostId],
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({ ...(await importOriginal<typeof import("@tanstack/react-router")>()), useNavigate: () => h.navigate }));
vi.mock("../hooks/useOrchestratorMode", () => ({ useOrchestratorMode: () => h.mode }));
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => undefined }));
vi.mock("../lib/tray-mascot-icon", () => ({
	trayMascotIcon: async (look: string) => ({ x1: `data:image/png;base64,1-${look}`, x2: `data:image/png;base64,2-${look}` }),
	trayStayAwakeIcons: async () => undefined,
}));

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		tray: {
			setAttentionState: h.setAttentionState,
			onOpenOrchestrator: (listener: (target: { projectId: string; hostId?: string }) => void) => {
				h.listener = listener;
				return () => {
					h.listener = null;
				};
			},
		},
	},
}));

import { TrayRuntime } from "./TrayRuntime";
import { useSidebarViewStore } from "../stores/sidebar-view-store";

function worker(overrides: Partial<WorkspaceSession> & { id: string }): WorkspaceSession {
	return {
		workspaceId: "proj-1",
		workspaceName: "note-tauri",
		title: overrides.id,
		provider: "codex",
		kind: "worker",
		branch: `feature/${overrides.id}`,
		status: "working",
		updatedAt: "2026-06-10T00:00:00Z",
		prs: [],
		...overrides,
	};
}

function botProject(id: string, color: string, hostId?: string): WorkspaceSummary {
	return { id, name: id, path: `/bots/${id}`, type: "main", sessions: [], hostId, identity: { name: id, color, nameSet: true, setUp: true } } as WorkspaceSummary;
}

function workspaces(): WorkspaceSummary[] {
	return [
		{
			id: "proj-1",
			name: "note-tauri",
			path: "/repos/note",
			type: "main",
			sessions: [
				worker({ id: "s-need", title: "needs it", status: "needs_input" }),
				worker({ id: "s-work", title: "working", status: "working" }),
				worker({ id: "s-merge", title: "merge me", status: "mergeable" }),
				worker({ id: "s-merged", title: "already merged", status: "merged" }),
				worker({ id: "orch", title: "orchestrator", kind: "orchestrator", status: "needs_input" }),
			],
		},
	];
}

afterEach(() => {
	h.setAttentionState.mockReset();
	h.navigate.mockReset();
	h.mode = "v1";
	h.listener = null;
});

describe("TrayRuntime", () => {
	it("pushes only attention-worthy worker sessions to the tray", () => {
		h.workspaces = workspaces();
		render(<TrayRuntime />);
		expect(h.setAttentionState).toHaveBeenLastCalledWith({
			sessions: [
				{ projectId: "proj-1", projectName: "note-tauri", sessionId: "s-need", title: "needs it", zone: "action" },
				{ projectId: "proj-1", projectName: "note-tauri", sessionId: "s-merge", title: "merge me", zone: "merge" },
			],
			orchestrators: [],
		});
	});

	it("pushes V2 orchestrators in sidebar order with their mascots and machine names", async () => {
		h.mode = "v2";
		h.workspaces = [];
		useSidebarViewStore.setState({ orchestratorSort: "name", orchestratorProjectIds: null, pinnedOrchestratorIds: [], placeOrder: [] });
		render(
			<TrayRuntime
				workspaces={[botProject("zeta", "violet.drummer"), botProject("alpha", "blue")]}
				remoteWorkspaces={[botProject("beta", "green", "h1")]}
				remoteHosts={[{ hostId: "h1", label: "MacBook" } as never]}
			/>,
		);
		await waitFor(() => expect(h.setAttentionState.mock.calls.at(-1)?.[0]?.orchestrators).toHaveLength(3));
		expect(h.setAttentionState.mock.calls.at(-1)?.[0]?.orchestrators).toEqual([
			{ projectId: "alpha", name: "alpha", icon: { x1: "data:image/png;base64,1-blue", x2: "data:image/png;base64,2-blue" } },
			{ projectId: "zeta", name: "zeta", icon: { x1: "data:image/png;base64,1-violet.drummer", x2: "data:image/png;base64,2-violet.drummer" } },
			{ projectId: "beta", hostId: "h1", name: "beta · MacBook", icon: { x1: "data:image/png;base64,1-green", x2: "data:image/png;base64,2-green" } },
		]);
	});

	it("opens the orchestrator's chat when main reports a tray click", () => {
		h.workspaces = workspaces();
		render(<TrayRuntime />);
		act(() => h.listener?.({ projectId: "proj-1", hostId: "h1" }));
		expect(h.navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "proj-1" }, search: { host: "h1" } });
	});

	it("excludes an already-merged session even though it shares the merge zone", () => {
		h.workspaces = workspaces();
		render(<TrayRuntime />);
		const pushed = h.setAttentionState.mock.calls.at(-1)?.[0]?.sessions ?? [];
		expect(pushed.some((entry: { sessionId: string }) => entry.sessionId === "s-merged")).toBe(false);
	});
});
