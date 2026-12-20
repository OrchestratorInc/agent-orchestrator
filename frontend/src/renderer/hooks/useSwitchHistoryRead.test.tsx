import { infiniteQueryOptions, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { conversationQueryKey } from "./useConversation";
import { useHistoryReadHold, useSwitchHistoryRead } from "./useSwitchHistoryRead";
import { workspaceQueryKey } from "./useWorkspaceQuery";

const { reads, refreshes } = vi.hoisted(() => ({
	reads: new Map<string, (page: unknown) => void>(),
	refreshes: new Map<string, () => void>(),
}));

vi.mock("../lib/api-client", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/api-client")>(),
	hasTrustedApiBaseUrl: () => true,
}));

vi.mock("./useConversation", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./useConversation")>();
	const activeRefreshes = new Set<string>();
	const listeners = new Set<() => void>();
	const notify = () => {
		for (const listener of [...listeners]) listener();
	};
	return {
		...actual,
		conversationQueryOptions: (sessionId: string) => infiniteQueryOptions({
			queryKey: actual.conversationQueryKey(sessionId),
			initialPageParam: undefined as number | undefined,
			queryFn: () => new Promise((resolve) => reads.set(sessionId, resolve)),
			getNextPageParam: () => undefined,
			retry: false,
		}),
		refreshLocalConversationOnce: (queryClient: QueryClient, sessionId: string) => {
			if (activeRefreshes.has(sessionId)) return;
			// As the real read does, it takes the stale mark off as it starts.
			queryClient.getQueryCache().find({ queryKey: actual.conversationQueryKey(sessionId), exact: true })?.setState({ isInvalidated: false });
			activeRefreshes.add(sessionId);
			notify();
			refreshes.set(sessionId, () => {
				activeRefreshes.delete(sessionId);
				refreshes.delete(sessionId);
				notify();
			});
		},
		isLocalConversationRefreshing: (_queryClient: QueryClient, sessionId: string) => activeRefreshes.has(sessionId),
		subscribeLocalConversationRefresh: (_queryClient: QueryClient, onChange: () => void) => {
			listeners.add(onChange);
			return () => {
				listeners.delete(onChange);
			};
		},
	};
});

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

beforeEach(() => {
	reads.clear();
	for (const finish of [...refreshes.values()]) finish();
	refreshes.clear();
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(workspaceQueryKey, [{
		id: "p1",
		name: "Project",
		sessions: [
			{ id: "chat", mode: "chat" },
			{ id: "terminal", mode: "tui" },
			{ id: "cloud", mode: "chat", cloud: { orgId: "o1" } },
			{ id: "imported", mode: "chat", needsResume: true },
		],
	}]);
});

describe("useSwitchHistoryRead", () => {
	it("starts reading an uncached local chat as the switch begins, and reports it until it lands", async () => {
		const hook = renderHook(({ sessionId }) => useSwitchHistoryRead(sessionId), { initialProps: { sessionId: "chat" }, wrapper });

		expect(reads.has("chat")).toBe(true);
		expect(hook.result.current).toBe(true);

		await act(async () => reads.get("chat")?.({ items: [] }));

		expect(hook.result.current).toBe(false);
		expect(queryClient.getQueryData(conversationQueryKey("chat"))).toBeDefined();
	});

	it("reads nothing for a terminal, Cloud or imported session, or a chat already cached", () => {
		queryClient.setQueryData(conversationQueryKey("cached"), { pages: [{}], pageParams: [undefined] });
		for (const sessionId of ["terminal", "cloud", "imported", "cached"]) {
			const hook = renderHook(() => useSwitchHistoryRead(sessionId), { wrapper });
			expect(hook.result.current).toBe(false);
			hook.unmount();
		}
		expect(reads.size).toBe(0);
	});

	it("reports a first read someone else started, such as the sidebar's hover prefetch", () => {
		queryClient.setQueryData(workspaceQueryKey, []);
		void queryClient.prefetchInfiniteQuery({
			queryKey: conversationQueryKey("elsewhere"),
			initialPageParam: undefined,
			queryFn: () => new Promise(() => {}),
			getNextPageParam: () => undefined,
		});

		expect(renderHook(() => useSwitchHistoryRead("elsewhere"), { wrapper }).result.current).toBe(true);
	});

	it("catches up an invalidated cached local chat on switch and reports it until it lands", async () => {
		queryClient.setQueryData(conversationQueryKey("chat"), { pages: [{}], pageParams: [undefined] });
		await queryClient.invalidateQueries({ queryKey: conversationQueryKey("chat"), refetchType: "none" });

		const hook = renderHook(({ sessionId }) => useSwitchHistoryRead(sessionId), { initialProps: { sessionId: "chat" }, wrapper });
		expect(refreshes.has("chat")).toBe(true);
		expect(hook.result.current).toBe(true);

		act(() => refreshes.get("chat")?.());
		expect(hook.result.current).toBe(false);
	});
});

describe("useHistoryReadHold", () => {
	async function staleCachedChat(sessionId: string) {
		queryClient.setQueryData(conversationQueryKey(sessionId), { pages: [{}], pageParams: [undefined] });
		await queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId), refetchType: "none" });
	}

	it("holds a chat that changed while closed until its catch-up lands, so its first frame is final", async () => {
		await staleCachedChat("bot-home");

		const hook = renderHook(() => useHistoryReadHold("bot-home", 500), { wrapper });
		expect(refreshes.has("bot-home")).toBe(true);
		expect(hook.result.current).toBe("blank");

		act(() => refreshes.get("bot-home")?.());
		expect(hook.result.current).toBe("none");
	});

	it("shows the loading state past the limit, and still waits for the read", async () => {
		vi.useFakeTimers();
		try {
			await staleCachedChat("bot-home");
			const hook = renderHook(() => useHistoryReadHold("bot-home", 500), { wrapper });
			act(() => vi.advanceTimersByTime(500));
			expect(hook.result.current).toBe("loading");

			act(() => refreshes.get("bot-home")?.());
			expect(hook.result.current).toBe("none");
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not hold a chat whose cached copy is current", () => {
		queryClient.setQueryData(conversationQueryKey("bot-home"), { pages: [{}], pageParams: [undefined] });

		expect(renderHook(() => useHistoryReadHold("bot-home", 500), { wrapper }).result.current).toBe("none");
		expect(refreshes.size).toBe(0);
	});

	it("never takes a shown chat off screen for a later read, but holds again after a switch away and back", async () => {
		await staleCachedChat("bot-home");
		const hook = renderHook(({ sessionId }) => useHistoryReadHold(sessionId, 500), { initialProps: { sessionId: "bot-home" as string | undefined }, wrapper });
		act(() => refreshes.get("bot-home")?.());
		expect(hook.result.current).toBe("none");

		await act(async () => staleCachedChat("bot-home"));
		hook.rerender({ sessionId: "bot-home" });
		expect(hook.result.current).toBe("none");

		queryClient.setQueryData(conversationQueryKey("other"), { pages: [{}], pageParams: [undefined] });
		hook.rerender({ sessionId: "other" });
		expect(hook.result.current).toBe("none");
		await act(async () => staleCachedChat("bot-home"));
		hook.rerender({ sessionId: "bot-home" });
		expect(hook.result.current).toBe("blank");
	});

	it("catches up once more when an event lands during the held read, and only once", async () => {
		await staleCachedChat("bot-home");
		const hook = renderHook(() => useHistoryReadHold("bot-home", 500), { wrapper });
		const missEvent = () => queryClient.invalidateQueries({ queryKey: conversationQueryKey("bot-home"), refetchType: "none" });

		await act(missEvent);
		act(() => refreshes.get("bot-home")?.());
		expect(hook.result.current).toBe("blank");
		expect(refreshes.has("bot-home")).toBe(true);

		await act(missEvent);
		act(() => refreshes.get("bot-home")?.());
		expect(hook.result.current).toBe("none");
		expect(refreshes.has("bot-home")).toBe(false);
	});

	it("holds nothing without a readable chat", () => {
		expect(renderHook(() => useHistoryReadHold(undefined, 500), { wrapper }).result.current).toBe("none");
	});
});
