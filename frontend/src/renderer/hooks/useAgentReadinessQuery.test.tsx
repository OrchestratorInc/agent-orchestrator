import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveProjectDefaults } from "../lib/project-defaults";
import { agentReadiness } from "../test/agent-readiness-fixtures";

const { getMock, postMock } = vi.hoisted(() => ({
	getMock: vi.fn(),
	postMock: vi.fn(),
}));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, POST: postMock },
	apiErrorMessage: () => "request failed",
}));

vi.mock("../lib/host-clients", () => ({
	clientForHost: () => ({ POST: postMock }),
}));

import { useRefreshAfterEndpointChange } from "./useAgentEndpoint";
import {
	agentReadinessQueryOptions,
	agentReadinessQueryKeyForHost,
	agentReadinessQueryKey,
	cacheAgentReadiness,
	loadProjectAgentDefaults,
	mergeAgentReadiness,
	useAgentReadinessQuery,
	useEnsureAgentReadiness,
} from "./useAgentReadinessQuery";

function wrapper(queryClient: QueryClient) {
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}

beforeEach(() => {
	getMock.mockReset().mockResolvedValue({
		data: { agents: [agentReadiness("codex", "Codex")] },
		error: undefined,
	});
	postMock.mockReset().mockResolvedValue({
		data: { agents: [agentReadiness("codex", "Codex")] },
		error: undefined,
	});
});

describe("agent readiness query", () => {
	it("leaves freshness policy to the daemon", () => {
		expect(agentReadinessQueryOptions.staleTime).toBe(Number.POSITIVE_INFINITY);
		expect(agentReadinessQueryOptions.gcTime).toBe(Number.POSITIVE_INFINITY);
	});

	it("reads the cached daemon snapshot without invoking ensure", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useAgentReadinessQuery(), { wrapper: wrapper(queryClient) });

		await waitFor(() => expect(result.current.data?.agents[0]?.id).toBe("codex"));
		expect(getMock).toHaveBeenCalledWith("/api/v1/agents/readiness");
		expect(postMock).not.toHaveBeenCalled();
	});

	it("ensures normalized relevant harness ids and updates the display copy", async () => {
		const queryClient = new QueryClient();
		renderHook(
			() => useEnsureAgentReadiness({ agentIds: ["codex", "claude-code", "codex"] }),
			{ wrapper: wrapper(queryClient) },
		);

		await waitFor(() =>
			expect(postMock).toHaveBeenCalledWith("/api/v1/agents/readiness/ensure", {
				body: { agentIds: ["claude-code", "codex"], purpose: "display" },
			}),
		);
		expect(queryClient.getQueryData(agentReadinessQueryKey)).toEqual({
			agents: [agentReadiness("codex", "Codex")],
		});
	});

	it("merges targeted ensures without discarding other harness snapshots", () => {
		const claude = agentReadiness("claude-code", "Claude Code");
		const staleCodex = agentReadiness("codex", "Codex", { freshness: "stale" });
		const freshCodex = agentReadiness("codex", "Codex");

		expect(mergeAgentReadiness({ agents: [claude, staleCodex] }, { agents: [freshCodex] })).toEqual({
			agents: [claude, freshCodex],
		});
	});

	it.each([
		{ agent: "codex", host: undefined, superseded: true },
		{ agent: "claude-code", host: undefined, superseded: false },
		{ agent: "codex", host: "remote", superseded: false },
	])("orders overlapping endpoint refreshes by agent and host ($agent, $host)", async ({ agent, host, superseded }) => {
		const client = new QueryClient();
		const first = renderHook(() => useRefreshAfterEndpointChange(), { wrapper: wrapper(client) });
		const second = renderHook(() => useRefreshAfterEndpointChange(host), { wrapper: wrapper(client) });
		const delayed = Promise.withResolvers<{ data: unknown }>();
		const previous = agentReadiness("codex", "codex", { authentication: "unauthorized" });
		const latest = agentReadiness(agent);
		postMock.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce({ data: { agents: [latest] } });

		const pending = first.result.current("codex");
		await waitFor(() => expect(postMock).toHaveBeenCalledOnce());
		await second.result.current(agent);
		delayed.resolve({ data: { agents: [previous] } });
		await pending;

		expect(client.getQueryData(agentReadinessQueryKeyForHost(host))).toEqual({
			agents: expect.arrayContaining([latest]),
		});
		if (!superseded) {
			expect(client.getQueryData(agentReadinessQueryKey)).toEqual({ agents: expect.arrayContaining([previous]) });
		}
	});

	it("drops the old response even while the next endpoint refresh is still invalidating queries", async () => {
		const client = new QueryClient();
		const { result } = renderHook(() => useRefreshAfterEndpointChange(), { wrapper: wrapper(client) });
		const delayed = Promise.withResolvers<{ data: unknown }>();
		postMock.mockReturnValueOnce(delayed.promise);
		const first = result.current("codex");
		await waitFor(() => expect(postMock).toHaveBeenCalledOnce());

		const invalidation = Promise.withResolvers<void>();
		vi.spyOn(client, "invalidateQueries").mockReturnValueOnce(invalidation.promise);
		const second = result.current("codex");
		delayed.resolve({ data: { agents: [agentReadiness("codex", "Codex", { freshness: "stale" })] } });
		await first;
		expect(client.getQueryData(agentReadinessQueryKey)).toBeUndefined();

		invalidation.resolve();
		await second;
		expect(client.getQueryData(agentReadinessQueryKey)).toEqual({ agents: [agentReadiness("codex", "Codex")] });
	});

	it("does not let a previous enabled period complete a newer ensure", async () => {
		const resolvers: Array<(value: unknown) => void> = [];
		postMock.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
		const queryClient = new QueryClient();
		const { result, rerender, unmount } = renderHook(
			({ enabled }) => useEnsureAgentReadiness({ enabled }),
			{ initialProps: { enabled: true }, wrapper: wrapper(queryClient) },
		);
		expect(result.current).toBe(false);
		rerender({ enabled: false });
		rerender({ enabled: true });
		const response = { data: { agents: [agentReadiness("codex")] } };
		await act(async () => resolvers[0](response));
		expect(result.current).toBe(false);
		expect(queryClient.getQueryData(agentReadinessQueryKey)).toBeUndefined();
		await act(async () => resolvers[1](response));
		expect(result.current).toBe(true);
		rerender({ enabled: false });
		expect(result.current).toBe(false);
		unmount();
	});

	it("retries failed startup readiness without reporting completion early", async () => {
		vi.useFakeTimers();
		try {
			postMock.mockRejectedValueOnce(new Error("offline"));
			const { result, unmount } = renderHook(() => useEnsureAgentReadiness({ retryOnError: true }), { wrapper: wrapper(new QueryClient()) });
			await act(async () => { await Promise.resolve(); });
			expect(result.current).toBe(false);
			await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
			expect(postMock).toHaveBeenCalledTimes(2);
			expect(result.current).toBe(true);
			unmount();
		} finally { vi.useRealTimers(); }
	});

	it("keeps reading after a first check fails, until the daemon's retry answers", async () => {
		vi.useFakeTimers();
		try {
			const ready = agentReadiness("codex", "Codex");
			const failed = { ...ready, installation: { ...ready.installation, state: "unknown", checkedAt: null }, authentication: { ...ready.authentication, state: "unknown", attemptedAt: null, checkedAt: null } };
			getMock.mockResolvedValue({ data: { agents: [failed] } });
			const { result, unmount } = renderHook(() => useAgentReadinessQuery(true, undefined, { followFirstChecks: true }), { wrapper: wrapper(new QueryClient()) });
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			expect(result.current.data?.agents[0]?.installation.state).toBe("unknown");
			getMock.mockResolvedValue({ data: { agents: [ready] } });
			await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
			expect(getMock).toHaveBeenCalledTimes(1);
			await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
			expect(getMock).toHaveBeenCalledTimes(2);
			expect(result.current.data?.agents[0]?.installation.state).toBe("installed");
			const reads = getMock.mock.calls.length;
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			expect(getMock).toHaveBeenCalledTimes(reads);
			unmount();
		} finally { vi.useRealTimers(); }
	});
});

describe("project agent defaults", () => {
	it("checks the full host snapshot when a launch populated only one agent", async () => {
		const client = new QueryClient();
		const openCode = agentReadiness("opencode-v2", "OpenCode 2", { authentication: "unknown" });
		const snapshot = Promise.withResolvers<{ data: unknown }>();
		getMock.mockReturnValueOnce(snapshot.promise);
		renderHook(() => useAgentReadinessQuery(), { wrapper: wrapper(client) });
		cacheAgentReadiness(client, { agents: [openCode] });
		postMock.mockResolvedValueOnce({ data: { agents: [openCode, agentReadiness("codex")] } });

		const defaults = loadProjectAgentDefaults(client);
		snapshot.resolve({ data: { agents: [openCode, agentReadiness("codex", "Codex", { authentication: "unknown" })] } });
		await expect(defaults).resolves.toMatchObject({ workerAgent: "codex", orchestratorAgent: "codex" });
		expect(getMock).toHaveBeenCalledTimes(1);
		expect(postMock).toHaveBeenCalledWith("/api/v1/agents/readiness/ensure", {
			body: { agentIds: ["opencode-v2", "codex"], purpose: "display" },
		});
	});

	it("checks unconfirmed agents before assigning both project roles", async () => {
		const openCode = agentReadiness("opencode-v2", "OpenCode 2", { authentication: "unknown" });
		const aider = agentReadiness("aider", "Aider", { authentication: "configured" });
		getMock.mockResolvedValueOnce({ data: { agents: [openCode, aider] } });
		postMock.mockResolvedValueOnce({ data: { agents: [agentReadiness("opencode-v2"), aider] } });

		await expect(loadProjectAgentDefaults(new QueryClient())).resolves.toMatchObject({
			workerAgent: "opencode-v2", orchestratorAgent: "opencode-v2",
		});
		expect(postMock).toHaveBeenCalledWith("/api/v1/agents/readiness/ensure", {
			body: { agentIds: ["opencode-v2", "aider"], purpose: "display" },
		});
	});

	it("skips OpenCode checks when Codex wins and no saved role needs OpenCode", async () => {
		const openCode = agentReadiness("opencode-v2", "OpenCode 2", { freshness: "stale" });
		getMock.mockResolvedValueOnce({ data: { agents: [agentReadiness("codex"), openCode] } });
		await expect(loadProjectAgentDefaults(new QueryClient())).resolves.toMatchObject({
			workerAgent: "codex", orchestratorAgent: "codex",
		});
		expect(postMock).not.toHaveBeenCalled();
	});

	it.each([
		["authorized", "unknown", "codex"],
		["unknown", "authorized", "opencode-v2"],
	] as const)("rechecks saved OpenCode roles after a plugin changes from %s to %s", async (before, after, expected) => {
		const codex = agentReadiness("codex");
		const cached = agentReadiness("opencode-v2", "OpenCode 2", { authentication: before, freshness: "stale" });
		getMock.mockResolvedValueOnce({ data: { agents: [codex, cached] } });
		postMock.mockResolvedValueOnce({ data: { agents: [agentReadiness("opencode-v2", "OpenCode 2", { authentication: after })] } });

		saveProjectDefaults({ workerAgent: "opencode-v2", orchestratorAgent: "opencode-v2" });
		try {
			await expect(loadProjectAgentDefaults(new QueryClient())).resolves.toMatchObject({
				workerAgent: expected, orchestratorAgent: expected,
			});
		} finally {
			window.localStorage.clear();
		}
	});

	it("forces a daemon refresh before falling back when cached agents are not installed", async () => {
		const none = { data: { agents: [agentReadiness("codex", "Codex", { installation: "not_installed" })] }, error: undefined };
		getMock.mockResolvedValue(none);
		postMock.mockResolvedValue({ data: {}, error: undefined });

		await expect(loadProjectAgentDefaults(new QueryClient())).resolves.toMatchObject({ workerAgent: "claude-code", orchestratorAgent: "claude-code" });
		expect(postMock).toHaveBeenCalledWith("/api/v1/agents/refresh");
	});

	it("forces a daemon refresh on a cached not_installed snapshot and ranks a newly installed agent", async () => {
		getMock
			.mockResolvedValueOnce({ data: { agents: [agentReadiness("codex", "Codex", { installation: "not_installed" })] }, error: undefined })
			.mockResolvedValueOnce({ data: { agents: [agentReadiness("codex", "Codex")] }, error: undefined });
		postMock.mockResolvedValueOnce({ data: {}, error: undefined });

		await expect(loadProjectAgentDefaults(new QueryClient())).resolves.toMatchObject({ workerAgent: "codex", orchestratorAgent: "codex" });
		expect(postMock).toHaveBeenCalledWith("/api/v1/agents/refresh");
	});

	it("ranks the daemon's latest snapshot when the checks outlast the limit", async () => {
		vi.useFakeTimers();
		try {
			const unchecked = { installation: "unknown", authentication: "unknown" } as const;
			getMock
				.mockResolvedValueOnce({ data: { agents: [agentReadiness("claude-code", "Claude Code", unchecked), agentReadiness("codex", "Codex", unchecked)] }, error: undefined })
				.mockResolvedValue({ data: { agents: [agentReadiness("claude-code", "Claude Code", unchecked), agentReadiness("codex", "Codex", { authentication: "unknown" })] }, error: undefined });
			postMock.mockReturnValue(new Promise(() => {}));

			const defaults = loadProjectAgentDefaults(new QueryClient());
			await vi.advanceTimersByTimeAsync(5000);

			// Claude Code was never checked; the daemon found Codex installed by now.
			await expect(defaults).resolves.toMatchObject({ workerAgent: "codex", orchestratorAgent: "codex" });
		} finally {
			vi.useRealTimers();
		}
	});
});
