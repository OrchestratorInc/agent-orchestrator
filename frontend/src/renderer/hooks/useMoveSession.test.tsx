import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { MoveError, type MoveResult } from "../lib/host-move";
import { runMove, useMoveStore } from "../lib/move-runner";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { useMoveProject, useMoveSession } from "./useMoveSession";

const clients = vi.hoisted(() => ({}) as Record<string, unknown>);

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/host-clients")>(),
	// No client for an offline host.
	clientForSessionHost: (hostId?: string) => {
		const client = clients[hostId ?? "local"];
		if (!client) throw new Error(`Host ${hostId} is not connected`);
		return client;
	},
}));
vi.mock("../lib/move-runner", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/move-runner")>(),
	runMove: vi.fn(),
}));

afterEach(() => {
	useMoveStore.setState({ moves: {}, shown: {} });
	for (const host of Object.keys(clients)) delete clients[host];
	vi.mocked(runMove).mockReset();
});

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

it("says an offline destination is not reachable and leaves an unfinished move as it was", () => {
	clients.local = {};
	const showGlobalToast = vi.fn();
	useUiStore.setState({ showGlobalToast });
	const failed = { phase: "failed" as const, targetHostId: "host-b", targetProjectId: "web", targetLabel: "MacBook B", error: new MoveError("MacBook B is not reachable", "receive", false, "RECEIVE_UNCONFIRMED", "tr1") };
	useMoveStore.setState({ moves: { "local:web-3": failed }, shown: {} });
	const session = { id: "web-3", title: "Osprey notes", workspaceId: "web" } as WorkspaceSession;
	const { result } = renderHook(() => useMoveSession(session), { wrapper });

	result.current?.retry();

	expect(showGlobalToast).toHaveBeenCalledWith("Couldn't move Osprey notes", "MacBook B is not reachable", "error");
	expect(useMoveStore.getState().moves["local:web-3"]).toEqual(failed);
});

const project = (id: string, enabled: boolean, puts: unknown[]) => ({
	GET: async () => ({ data: { status: "ok", project: { id, name: "Web", config: { trackerIntake: { enabled, labels: ["ao"] } } } } }),
	PUT: async (_path: string, init: { body: unknown }) => {
		puts.push(init.body);
		return {};
	},
});

const web = {
	id: "web",
	name: "Web",
	sessions: [
		{ id: "web-1", title: "Heron", workspaceId: "web" },
		{ id: "web-orchestrator", title: "Orchestrator", workspaceId: "web", kind: "orchestrator" },
		{ id: "web-2", title: "Kestrel", workspaceId: "web" },
		{ id: "web-0", title: "Finished", workspaceId: "web", isTerminated: true },
	],
} as WorkspaceSummary;
const target = { hostId: "host-b", projectId: "web-b", label: "MacBook B" };

it("moves the orchestrator first and stops at the first session that does not move", async () => {
	const puts: unknown[] = [];
	clients.local = project("web", true, puts);
	clients["host-b"] = project("web-b", false, puts);
	const showGlobalToast = vi.fn();
	useUiStore.setState({ showGlobalToast });
	const moved: string[] = [];
	vi.mocked(runMove).mockImplementation(async (_key, input, options) => {
		moved.push(input.source.sessionId);
		if (input.source.sessionId === "web-1") options?.onFail?.(new MoveError("Claude isn't signed in on MacBook B.", "prepare", true));
		else options?.onDone?.({ committed: true } as MoveResult);
	});
	const { result } = renderHook(() => useMoveProject(), { wrapper });

	await result.current(web, target);

	expect(moved).toEqual(["web-orchestrator", "web-1"]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved 1 of 3, then stopped", "\"Heron\" did not move: Claude isn't signed in on MacBook B.", expect.objectContaining({ tone: "error" }));
	expect(puts).toEqual([]);
});

it("turns issue intake off here and on at the destination once every session moved", async () => {
	const puts: unknown[] = [];
	clients.local = project("web", true, puts);
	clients["host-b"] = project("web-b", false, puts);
	const showGlobalToast = vi.fn();
	useUiStore.setState({ showGlobalToast });
	vi.mocked(runMove).mockImplementation(async (_key, _input, options) => options?.onDone?.({ committed: true } as MoveResult));
	const { result } = renderHook(() => useMoveProject(), { wrapper });

	await result.current(web, target);

	expect(vi.mocked(runMove)).toHaveBeenCalledTimes(3);
	expect(puts).toEqual([
		{ displayName: "Web", config: { trackerIntake: { enabled: false, labels: ["ao"] } } },
		{ displayName: "Web", config: { trackerIntake: { enabled: true, labels: ["ao"] } } },
	]);
	expect(showGlobalToast).toHaveBeenCalledWith("Moved Web to MacBook B", "Issue intake now runs on MacBook B.", "success");
});
