import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { useSessionMenuEntries } from "./SessionContextMenuItems";

vi.mock("../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: [] }) }));
vi.mock("../hooks/useCloudAgentSwitch", () => ({ useIsCloudSessionCreator: () => false }));
vi.mock("../hooks/useCanResumeAgent", () => ({ useCanResumeAgent: () => false, resumeAgentOnOpen: vi.fn() }));
vi.mock("../hooks/usePinSession", () => ({ usePinSession: () => ({ mutate: vi.fn() }), useUnpinSession: () => ({ mutate: vi.fn() }) }));
vi.mock("../hooks/useEditorHandoff", () => ({
	useEditorHandoffState: () => ({ data: undefined }),
	useOpenSessionTarget: () => ({ mutate: vi.fn() }),
	editorHandoffErrorMessage: () => "",
}));
vi.mock("./SessionForkControls", () => ({ useForkSessionFromMenu: () => vi.fn(), useSessionForkOptions: () => ({ data: undefined }) }));

const worker = {
	id: "sess-1",
	workspaceId: "proj-1",
	workspaceName: "my-app",
	title: "Scratch session",
	provider: "codex",
	kind: "worker",
	status: "working",
	updatedAt: "2026-12-05T00:00:00Z",
	prs: [],
} as unknown as WorkspaceSession;

function moveDestinations(session: WorkspaceSession) {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useSessionMenuEntries(session), { wrapper });
	const menu = result.current.find((entry) => entry.id === "session-move");
	return menu?.kind === "submenu" ? menu.items.map((item) => item.id) : [];
}

describe("session menu Move to Orchestrator Cloud", () => {
	it("is offered for a live worker on this computer", () => {
		expect(moveDestinations(worker)).toEqual(["session-move-to-cloud"]);
	});

	it("does not send a remote session through the local Cloud workflow", () => {
		expect(moveDestinations({ ...worker, hostId: "other" })).toEqual([]);
	});

	// A bot's sessions run in the bot's folders here and cannot move to AO Cloud.
	it.each([
		["a worker a bot started", { botId: "bot-1" }],
		["a worker of a deleted bot", { botWorker: true }],
		["a bot's home session", { botHome: true }],
	])("is not offered for %s", (_name, fields) => {
		expect(moveDestinations({ ...worker, workspaceId: "", ...fields } as WorkspaceSession)).not.toContain("session-move-to-cloud");
	});
});
