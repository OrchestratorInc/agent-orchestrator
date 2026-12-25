import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { MOVE_LOOSE_FILES, MoveError } from "../lib/move-session";
import type { WorkspaceSession } from "../types/workspace";
import { useMoveOrchestratorHere } from "./useMoveOrchestratorHere";

const mocks = vi.hoisted(() => ({ preview: vi.fn(), move: vi.fn() }));

vi.mock("./useCloudCp", () => {
	const client = { previewSessionMove: mocks.preview };
	return { useCloudCp: () => ({ client, baseUrl: "https://cp.test", userId: "user-1" }) };
});
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ artifacts: false }) }));
vi.mock("./useOrchestratorPlaces", () => ({ useLocalPlace: () => "local-project" }));
vi.mock("./useAgentReadinessQuery", () => ({ useAgentReadinessQuery: () => ({ data: { agents: [] } }) }));
vi.mock("./useWorkspaceQuery", async (original) => ({
	...await original<typeof import("./useWorkspaceQuery")>(),
	useCloudProjectsQuery: () => ({ isPending: false, data: [{ id: "cloud-project", displayName: "Shop", repositoryUrl: "https://github.com/acme/shop", config: {} }] }),
	useWorkspaceQuery: () => ({ data: [] }),
}));
vi.mock("../lib/move-session", async (original) => ({ ...await original<typeof import("../lib/move-session")>(), moveSessionHere: mocks.move }));

const session = { id: "orch-1", workspaceId: "cloud-project", workspaceName: "Shop", provider: "claude-code", kind: "orchestrator" } as unknown as WorkspaceSession;

function render() {
	const queryClient = new QueryClient();
	return renderHook(() => useMoveOrchestratorHere(session, "org-1"), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});
}

beforeEach(() => {
	window.localStorage.clear();
	mocks.preview.mockReset();
	mocks.move.mockReset().mockResolvedValue({ projectId: "local-project", sessionId: "here-1", warnings: [] });
});

it("moves with the leftover files the person was shown, and none when there are none", async () => {
	mocks.preview.mockResolvedValue({ changes: [], looseFiles: { id: "files-1", total: 1, paths: ["notes/"] } });
	const { result } = render();
	await waitFor(() => expect(result.current.ready).toBe(true));
	expect(mocks.preview).toHaveBeenCalledWith("org-1", "orch-1", { looseFiles: true });
	expect(result.current.looseFiles?.paths).toEqual(["notes/"]);
	await act(async () => { await result.current.start(); });
	expect(mocks.move.mock.calls[0][0]).toMatchObject({ looseFilesId: "files-1", orchestrator: { cloudProjectId: "cloud-project" } });

	mocks.preview.mockResolvedValue({ changes: [] });
	const none = render();
	await waitFor(() => expect(none.result.current.ready).toBe(true));
	await act(async () => { await none.result.current.start(); });
	expect(mocks.move.mock.calls[1][0]).not.toHaveProperty("looseFilesId");
});

it("shows the new list and asks again when the files changed", async () => {
	mocks.preview.mockResolvedValueOnce({ changes: [], looseFiles: { id: "files-1", total: 1, paths: ["notes/"] } })
		.mockResolvedValue({ changes: [], looseFiles: { id: "files-2", total: 2, paths: ["notes/", "todo.md"] } });
	mocks.move.mockRejectedValueOnce(new MoveError("changed", "export", MOVE_LOOSE_FILES, true));
	const { result } = render();
	await waitFor(() => expect(result.current.ready).toBe(true));
	await act(async () => { await result.current.start(); });
	await waitFor(() => expect(result.current.looseFiles?.id).toBe("files-2"));
	expect(result.current.step).toBeUndefined();
	expect(result.current.error).toBeDefined();
	await act(async () => { await result.current.start(); });
	expect(mocks.move.mock.calls[1][0]).toMatchObject({ looseFilesId: "files-2" });
	expect(result.current.result?.sessionId).toBe("here-1");
});
