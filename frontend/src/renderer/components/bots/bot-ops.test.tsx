import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../../types/workspace";

type Reply = { error?: unknown };
const { api } = vi.hoisted(() => ({
	api: {
		routines: [] as { id: string; paused: boolean }[],
		reads: 0,
		pauses: new Map<string, (reply: Reply) => void>(),
	},
}));

vi.mock("../../lib/host-clients", () => ({
	clientForSessionHost: () => ({
		GET: async () => {
			api.reads += 1;
			return { data: { routines: api.routines.map((routine) => ({ ...routine })) } };
		},
		POST: (_path: string, { params }: { params: { path: { routineId: string } } }) =>
			new Promise<Reply>((resolve) => api.pauses.set(params.path.routineId, resolve)),
	}),
}));
vi.mock("../../hooks/useProjectBot", () => ({
	projectReposQueryKey: () => ["repos"],
	useProjectRepos: () => ({ data: [] }),
	useSetOrchestratorIdentity: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: undefined }) }));
vi.mock("../../hooks/useCloudGitHubAppRepositories", () => ({ useCloudGitHubAppRepositories: () => ({ data: [] }) }));

import { useProjectBotOps } from "./bot-ops";

const workspace = { id: "proj", name: "Project", sessions: [] } as unknown as WorkspaceSummary;

function show() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	return renderHook(() => useProjectBotOps(workspace).routines!, { wrapper });
}

const paused = (routines: { data?: { id: string; paused?: boolean }[] }) => Object.fromEntries((routines.data ?? []).map((routine) => [routine.id, routine.paused]));

describe("useProjectBotOps: pausing routines", () => {
	beforeEach(() => {
		api.routines = [{ id: "a", paused: false }, { id: "b", paused: false }];
		api.reads = 0;
		api.pauses.clear();
	});

	it("puts back only the refused routine while another pause is still saving, then re-reads once", async () => {
		const { result } = show();
		await waitFor(() => expect(result.current.data).toHaveLength(2));
		const readsBefore = api.reads;

		act(() => result.current.setPaused!("a", true));
		await waitFor(() => expect(api.pauses.has("a")).toBe(true));
		act(() => result.current.setPaused!("b", true));
		await waitFor(() => expect(api.pauses.has("b")).toBe(true));
		expect(paused(result.current)).toEqual({ a: true, b: true });
		expect(result.current.pausing).toEqual(["a", "b"]);

		// A is refused while B saves: A goes back, B keeps its new value and stays disabled.
		await act(async () => api.pauses.get("a")!({ error: new Error("refused") }));
		await waitFor(() => expect(result.current.pausing).toEqual(["b"]));
		expect(paused(result.current)).toEqual({ a: false, b: true });
		expect(api.reads).toBe(readsBefore);

		// B lands: the list is read again.
		api.routines = [{ id: "a", paused: false }, { id: "b", paused: true }];
		await act(async () => api.pauses.get("b")!({}));
		await waitFor(() => expect(api.reads).toBe(readsBefore + 1));
		expect(result.current.pausing).toEqual([]);
		expect(paused(result.current)).toEqual({ a: false, b: true });
	});
});
