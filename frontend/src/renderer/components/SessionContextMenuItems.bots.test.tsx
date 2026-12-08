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

function entryIds(session: WorkspaceSession) {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useSessionMenuEntries(session), { wrapper });
	return result.current.map((entry) => entry.id);
}

describe("session menu Move to Orchestrator Cloud", () => {
	it("is offered for a live worker on this computer", () => {
		expect(entryIds(worker)).toContain("session-move-to-cloud");
	});

	it("is offered for a live worker on a remote host", () => {
		expect(entryIds({ ...worker, hostId: "host-2" } as WorkspaceSession)).toContain("session-move-to-cloud");
	});

	// A bot's sessions run in the bot's folders here and cannot move to AO Cloud.
	it.each([
		["a worker a bot started", { botId: "bot-1" }],
		["a worker of a deleted bot", { botWorker: true }],
		["a bot's home session", { botHome: true }],
	])("is not offered for %s", (_name, fields) => {
		expect(entryIds({ ...worker, workspaceId: "", ...fields } as WorkspaceSession)).not.toContain("session-move-to-cloud");
	});
});
