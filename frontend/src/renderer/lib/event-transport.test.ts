import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InfiniteQueryObserver, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { clearOptimisticSessionKill, trackOptimisticSessionKill } from "../hooks/optimistic-session-kills";
import { beginOptimisticPin, dropOptimisticPin } from "../hooks/optimistic-session-pins";
import { markSessionArchived, workspaceQueryKey, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import type { WorkspaceSummary } from "../types/workspace";
import { computeSseRetryDelayMs } from "./sse-backoff";

const {
	onStatusMock,
	removeStatusMock,
	getApiBaseUrlMock,
	hasTrustedApiBaseUrlMock,
	subscribeApiBaseUrlMock,
	unsubscribeBaseUrlMock,
	connectedHostsMock,
	baseUrlForHostMock,
	subscribeConnectedHostsMock,
	unsubscribeConnectedHostsMock,
	localGetMock,
	remoteGetMock,
} = vi.hoisted(() => ({
	onStatusMock: vi.fn(),
	removeStatusMock: vi.fn(),
	getApiBaseUrlMock: vi.fn(() => "http://127.0.0.1:3001"),
	hasTrustedApiBaseUrlMock: vi.fn(() => true),
	subscribeApiBaseUrlMock: vi.fn(),
	unsubscribeBaseUrlMock: vi.fn(),
	connectedHostsMock: vi.fn(() => [] as string[]),
	baseUrlForHostMock: vi.fn((_hostId: string): string | undefined => undefined),
	subscribeConnectedHostsMock: vi.fn(),
	unsubscribeConnectedHostsMock: vi.fn(),
	localGetMock: vi.fn(),
	remoteGetMock: vi.fn(),
}));

vi.mock("./bridge", () => ({
	aoBridge: {
		daemon: { onStatus: onStatusMock },
	},
}));

vi.mock("./api-client", () => ({
	apiClient: { GET: localGetMock },
	apiErrorCode: () => undefined,
	// Streams keep the daemon base URL here; api-client.test.ts covers the stream host.
	eventStreamBaseUrl: (baseUrl: string) => baseUrl.replace(/\/+$/, ""),
	getApiBaseUrl: getApiBaseUrlMock,
	getApiDaemonStatus: () => ({ state: "stopped" }),
	hasTrustedApiBaseUrl: hasTrustedApiBaseUrlMock,
	subscribeApiBaseUrl: subscribeApiBaseUrlMock,
}));
vi.mock("./host-clients", () => ({
	connectedHosts: connectedHostsMock,
	baseUrlForHost: baseUrlForHostMock,
	subscribeConnectedHosts: subscribeConnectedHostsMock,
	clientForSessionHost: () => ({ GET: remoteGetMock }),
}));

import { createEventTransport, EVENT_STREAM_STALL_MS } from "./event-transport";
import { interfaceTransitionRefetchInterval } from "../hooks/useSessionInterfaceTransition";
import { getEventsConnectionState, setEventsConnectionState } from "./events-connection";
import { conversationQueryOptions, useConversation } from "../hooks/useConversation";

class EventSourceStub {
	static instances: EventSourceStub[] = [];
	/** How many upcoming constructions throw, as a browser may for a refused URL. */
	static failNext = 0;
	url: string;
	closed = false;
	readyState = 0; // CONNECTING
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: (() => void) | null = null;
	listeners: string[] = [];
	handlers = new Map<string, (event: Event) => void>();
	constructor(url: string) {
		if (EventSourceStub.failNext > 0) {
			EventSourceStub.failNext -= 1;
			throw new Error("EventSource construction failed");
		}
		this.url = url;
		EventSourceStub.instances.push(this);
	}
	addEventListener(type: string, listener: (event: Event) => void) {
		this.listeners.push(type);
		this.handlers.set(type, listener);
	}
	emit(type: string, data: string, lastEventId = "") {
		this.handlers.get(type)?.({ type, data, lastEventId } as unknown as Event);
	}
	close() {
		this.closed = true;
		this.readyState = 2; // CLOSED
	}
}

/** openChats are the remote chats a view is showing: [hostId, sessionId]; openLocalChats the local ones. A test may change either later. */
function fakeQueryClient(openChats: Array<[string, string]> = [], openLocalChats: string[] = []) {
	const cacheListeners: Array<(event: unknown) => void> = [];
	const queries = () => [
		...openChats.map(([hostId, sessionId]) => ({ queryKey: ["remote-conversation", hostId, sessionId] as readonly unknown[] })),
		...openLocalChats.map((sessionId) => ({ queryKey: ["conversation", sessionId] as readonly unknown[] })),
	];
	const matches = (key: readonly unknown[], prefix: readonly unknown[]) => prefix.every((part, index) => key[index] === part);
	return {
		cacheListeners,
		invalidateQueries: vi.fn().mockResolvedValue(undefined),
		isFetching: vi.fn().mockReturnValue(0),
		isMutating: vi.fn().mockReturnValue(0),
		refetchQueries: vi.fn().mockResolvedValue(undefined),
		setQueryData: vi.fn(),
		getQueryData: vi.fn(),
		getQueryCache: () => ({
			find: ({ queryKey }: { queryKey: readonly unknown[] }) => queries().find((query) => query.queryKey.length === queryKey.length && matches(query.queryKey, queryKey)),
			findAll: ({ queryKey }: { queryKey: readonly unknown[] }) => queries().filter((query) => matches(query.queryKey, queryKey)),
			subscribe: (listener: (event: unknown) => void) => {
				cacheListeners.push(listener);
				return () => cacheListeners.splice(cacheListeners.indexOf(listener), 1);
			},
		}),
	} as unknown as Parameters<typeof createEventTransport>[0];
}

const remoteLivePage = (sessionId: string) => ({
	params: { path: { sessionId }, query: { beforeSequence: undefined, limit: 30, outputLimit: 512 } },
});

function cdcSources() {
	// The local stream has no path prefix; remote hosts are mounted under /<host>/.
	return EventSourceStub.instances.filter((source) => /^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/events\?after=latest(&|$)/.test(source.url));
}

beforeEach(() => {
	EventSourceStub.instances = [];
	EventSourceStub.failNext = 0;
	onStatusMock.mockReset().mockReturnValue(removeStatusMock);
	removeStatusMock.mockReset();
	getApiBaseUrlMock.mockReset().mockReturnValue("http://127.0.0.1:3001");
	hasTrustedApiBaseUrlMock.mockReset().mockReturnValue(true);
	subscribeApiBaseUrlMock.mockReset().mockReturnValue(unsubscribeBaseUrlMock);
	unsubscribeBaseUrlMock.mockReset();
	connectedHostsMock.mockReset().mockReturnValue([]);
	baseUrlForHostMock.mockReset().mockReturnValue(undefined);
	subscribeConnectedHostsMock.mockReset().mockReturnValue(unsubscribeConnectedHostsMock);
	unsubscribeConnectedHostsMock.mockReset();
	localGetMock.mockReset();
	remoteGetMock.mockReset().mockResolvedValue({ data: {
		conversationId: "remote-conversation", sessionId: "same", mode: "chat", controller: "idle",
		latestSequence: 0, messages: [], activities: [],
	} });
	setEventsConnectionState("idle");
	(globalThis as unknown as { EventSource: unknown }).EventSource = EventSourceStub;
});

afterEach(() => {
	delete (globalThis as unknown as { EventSource?: unknown }).EventSource;
});

describe("createEventTransport", () => {
	it("refreshes only the reconnected daemon's accounts and session bindings", async () => {
		connectedHostsMock.mockReturnValue(["box"]);
		baseUrlForHostMock.mockReturnValue("http://127.0.0.1:4000/box");
		const client = new QueryClient();
		const close = createEventTransport(client).connect();
		const local = cdcSources()[0];
		local.onopen?.();
		const list = ["agent-accounts"];
		const binding = [...list, "session", "same"];
		const remote = [...list, "host", "box"];
		const remoteBinding = [...remote, "session", "same"];
		const usage = [...list, "usage", 30];
		const cloud = ["cloud-agent-accounts", "list", "server", "user"];
		const keys = [list, binding, remote, remoteBinding, usage, cloud];
		const changed = () => keys.filter((queryKey) => client.getQueryState(queryKey)?.isInvalidated);
		try {
			for (const key of keys) client.setQueryData(key, []);
			local.onopen?.();
			await vi.waitFor(() => expect(changed()).toEqual([list, binding]));
			for (const key of keys) client.setQueryData(key, []);
			connectedHostsMock.mockReturnValue([]);
			subscribeConnectedHostsMock.mock.calls[0][0]();
			connectedHostsMock.mockReturnValue(["box"]);
			subscribeConnectedHostsMock.mock.calls[0][0]();
			await vi.waitFor(() => expect(changed()).toEqual([remote, remoteBinding]));
		} finally {
			close();
			client.clear();
		}
	});

	it("polls while probing every host, then stops after a delivered stream frame", async () => {
		vi.useFakeTimers();
		try {
			connectedHostsMock.mockReturnValue(["tunnel", "direct"]);
			baseUrlForHostMock.mockImplementation((hostId) => `http://127.0.0.1:4000/${hostId}`);
			const client = fakeQueryClient([["tunnel", "open-chat"]]);
			const disconnect = createEventTransport(client).connect();
			expect(EventSourceStub.instances.map((source) => source.url)).toContain("http://127.0.0.1:4000/tunnel/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512&chatSessions=open-chat");
			expect(EventSourceStub.instances.map((source) => source.url)).toContain("http://127.0.0.1:4000/direct/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512");
			vi.mocked(client.invalidateQueries).mockClear();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "tunnel"] }, { cancelRefetch: false });
			expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["reviewer-conversation", "tunnel"] }, { cancelRefetch: false });
			expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["remote-conversation", "tunnel"] }, { cancelRefetch: false });
			// Without a stream, the open chat's live page is part of the poll.
			expect(remoteGetMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", remoteLivePage("open-chat"));
			expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "direct"] }, { cancelRefetch: false });
			EventSourceStub.instances.find((source) => source.url.includes("/direct/"))!.emit("cursor", "0");
			vi.mocked(client.invalidateQueries).mockClear();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "direct"] }, { cancelRefetch: false });
			connectedHostsMock.mockReturnValue(["direct"]);
			(subscribeConnectedHostsMock.mock.calls[0][0] as () => void)();
			vi.mocked(client.invalidateQueries).mockClear();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "tunnel"] }, { cancelRefetch: false });
			disconnect();
		} finally { vi.useRealTimers(); }
	});

	it("streams each connected remote host and refreshes only its live conversation page", async () => {
		const client = fakeQueryClient([["box-a", "same"]]);
		connectedHostsMock.mockReturnValue(["box-a", "box-b"]);
		baseUrlForHostMock.mockImplementation((hostId) => `http://127.0.0.1:4000/${hostId}`);
		const disconnect = createEventTransport(client).connect();
		const remoteA = EventSourceStub.instances.find((source) => source.url.includes("/box-a/"))!;
		const remoteB = EventSourceStub.instances.find((source) => source.url.includes("/box-b/"))!;
		expect(remoteA.url).toBe("http://127.0.0.1:4000/box-a/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512&chatSessions=same");
		expect(remoteB.url).toBe("http://127.0.0.1:4000/box-b/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512");
		await Promise.resolve();
		// The first frame proves the stream is live, which refreshes everything once.
		remoteA.emit("cursor", "0");
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["remote-conversation", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["reviewer-conversation", "box-a"] }, { cancelRefetch: false });
		await Promise.resolve();
		vi.mocked(client.invalidateQueries).mockClear();

		remoteA.emit("session_updated", JSON.stringify({ sessionId: "same", payload: { conversationId: "remote-conversation" } }));
		remoteA.emit("session_updated", JSON.stringify({ sessionId: "closed", payload: { conversationId: "closed-conversation" } }));
		remoteA.emit("review_run_updated", JSON.stringify({ sessionId: "same", payload: { reviewId: "review-1", conversationId: "review-conversation" } }));
		remoteA.emit("session_updated", JSON.stringify({ sessionId: "same", type: "session_updated", payload: { id: "same", sessionId: "same", reviewId: "review-2", reviewSurface: true, reviewerHandleId: "" } }));
		remoteA.emit("session_updated", JSON.stringify({ projectId: "shop", type: "session_updated", payload: { sessionFolders: true } }));
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-folders", "box-a"] }, { cancelRefetch: false });
		// Conversation, folder and review-surface events refresh only their target caches, not the host's lists.
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["reviewer-conversation", "box-a", "review-1"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-reviews", "box-a", "same"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["reviewer-conversation", "box-a", "review-2"] }, { cancelRefetch: false });
		await vi.waitFor(() => expect(remoteGetMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", remoteLivePage("same")));
		expect(remoteGetMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", remoteLivePage("closed"));
		remoteA.emit("pr_updated", JSON.stringify({ sessionId: "same", payload: { id: "pr-1" } }));
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["project-config", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-usage", "detail", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-reviews", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-interface-transition", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "box-b"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["project-config", "box-b"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["session-usage", "detail", "box-b"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["session-reviews", "box-b"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["reviewer-conversation", "box-b", "review-1"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["session-interface-transition", "box-b"] }, { cancelRefetch: false });

		connectedHostsMock.mockReturnValue(["box-b"]);
		const hostsChanged = subscribeConnectedHostsMock.mock.calls[0][0] as () => void;
		hostsChanged();
		expect(remoteA.closed).toBe(true);
		expect(remoteB.closed).toBe(false);
		disconnect();
		expect(remoteB.closed).toBe(true);
		expect(unsubscribeConnectedHostsMock).toHaveBeenCalledOnce();
	});

	it("coalesces a burst of remote conversation events into one catch-up fetch", async () => {
		connectedHostsMock.mockReturnValue(["box-a"]);
		baseUrlForHostMock.mockReturnValue("http://127.0.0.1:4000/box-a");
		const replies: Array<(value: unknown) => void> = [];
		remoteGetMock.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
		const disconnect = createEventTransport(fakeQueryClient([["box-a", "same"]])).connect();
		const remote = EventSourceStub.instances.find((source) => source.url.includes("/box-a/"))!;
		const event = JSON.stringify({ sessionId: "same", payload: { conversationId: "remote-conversation" } });
		for (let i = 0; i < 10; i += 1) remote.emit("session_updated", event);
		expect(remoteGetMock).toHaveBeenCalledOnce();
		replies[0]({ data: { conversationId: "remote-conversation", sessionId: "same", mode: "chat", controller: "idle", latestSequence: 0, messages: [], activities: [] } });
		await vi.waitFor(() => expect(remoteGetMock).toHaveBeenCalledTimes(2));
		replies[1]({ data: { conversationId: "remote-conversation", sessionId: "same", mode: "chat", controller: "idle", latestSequence: 0, messages: [], activities: [] } });
		await vi.waitFor(() => expect(remoteGetMock).toHaveBeenCalledTimes(2));
		disconnect();
	});

	it("rate limits id-only remote session updates and refreshes a chat that is not ready", async () => {
		vi.useFakeTimers();
		try {
			connectedHostsMock.mockReturnValue(["box-a"]);
			baseUrlForHostMock.mockReturnValue("http://127.0.0.1:4000/box-a");
			const client = fakeQueryClient([["box-a", "waking"]]);
			const disconnect = createEventTransport(client).connect();
			const remote = EventSourceStub.instances.find((source) => source.url.includes("/box-a/"))!;
			remote.emit("cursor", "0");
			await vi.advanceTimersByTimeAsync(0);
			vi.mocked(client.invalidateQueries).mockClear();
			remoteGetMock.mockClear();
			const idOnly = JSON.stringify({ type: "session_updated", sessionId: "waking", payload: { id: "waking" } });
			remote.emit("session_updated", idOnly);
			remote.emit("session_updated", idOnly);
			// The stream opening refreshed the lists just now, so the id-only updates wait.
			expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "box-a"] }, { cancelRefetch: false });
			// The chat has no ready controller in the cache, so it reads its page.
			expect(remoteGetMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", remoteLivePage("waking"));
			await vi.advanceTimersByTimeAsync(5_000);
			const listRefreshes = vi.mocked(client.invalidateQueries).mock.calls.filter(([filters]) => JSON.stringify(filters) === JSON.stringify({ queryKey: ["remote-workspaces", "box-a"] }));
			expect(listRefreshes).toHaveLength(1);
			disconnect();
		} finally { vi.useRealTimers(); }
	});

	it("refetches only the affected host when its live stream drops", async () => {
		connectedHostsMock.mockReturnValue(["box-a", "box-b"]);
		baseUrlForHostMock.mockImplementation((hostId) => `http://127.0.0.1:4000/${hostId}`);
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		const remoteA = EventSourceStub.instances.find((source) => source.url.includes("/box-a/"))!;
		remoteA.onopen?.();
		await Promise.resolve();
		vi.mocked(client.invalidateQueries).mockClear();

		remoteA.onerror?.();
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "box-a"] }, { cancelRefetch: false });
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["remote-workspaces", "box-b"] }, { cancelRefetch: false });
		await Promise.resolve();
		vi.mocked(client.invalidateQueries).mockClear();
		remoteA.onerror?.();
		expect(client.invalidateQueries).not.toHaveBeenCalled();
		disconnect();
	});

	it("reopens a dropped host stream and stops polling once it delivers again", async () => {
		vi.useFakeTimers();
		try {
			connectedHostsMock.mockReturnValue(["box-a"]);
			baseUrlForHostMock.mockReturnValue("http://127.0.0.1:4000/box-a");
			const client = fakeQueryClient();
			const disconnect = createEventTransport(client).connect();
			const streams = () => EventSourceStub.instances.filter((source) => source.url.includes("/box-a/"));
			const listPolled = async () => {
				// A refresh still settling queues one catch-up; let it land first.
				await vi.advanceTimersByTimeAsync(0);
				vi.mocked(client.invalidateQueries).mockClear();
				await vi.advanceTimersByTimeAsync(2_000);
				return vi.mocked(client.invalidateQueries).mock.calls.some(([filters]) => JSON.stringify(filters) === JSON.stringify({ queryKey: ["remote-workspaces", "box-a"] }));
			};
			streams()[0].emit("cursor", "0");
			expect(await listPolled()).toBe(false);

			// The host stays connected, so nothing else would ever reopen the stream.
			streams()[0].onerror?.();
			expect(await listPolled()).toBe(true);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(streams()).toHaveLength(2);
			streams()[1].emit("cursor", "0");
			expect(await listPolled()).toBe(false);

			// A host that leaves cancels the pending reopen.
			streams()[1].onerror?.();
			connectedHostsMock.mockReturnValue([]);
			(subscribeConnectedHostsMock.mock.calls[0][0] as () => void)();
			await vi.advanceTimersByTimeAsync(120_000);
			expect(streams()).toHaveLength(2);
			disconnect();
		} finally { vi.useRealTimers(); }
	});

	it("clears an open chat's failed read when its host returns, with no event to prompt one", async () => {
		const refreshFailed = ["remote-conversation-refresh-error", "box-a", "same"];
		connectedHostsMock.mockReturnValue(["box-a"]);
		baseUrlForHostMock.mockReturnValue("http://127.0.0.1:4000/box-a");
		const client = fakeQueryClient([["box-a", "same"]]);
		const disconnect = createEventTransport(client).connect();
		const hostsChanged = subscribeConnectedHostsMock.mock.calls[0][0] as () => void;
		const stream = () => EventSourceStub.instances.filter((source) => source.url.includes("/box-a/")).at(-1)!;
		remoteGetMock.mockRejectedValueOnce(new Error("host away"));
		stream().emit("session_updated", JSON.stringify({ sessionId: "same", payload: { conversationId: "remote-conversation" } }));
		await vi.waitFor(() => expect(client.setQueryData).toHaveBeenCalledWith(refreshFailed, true));

		connectedHostsMock.mockReturnValue([]);
		hostsChanged();
		connectedHostsMock.mockReturnValue(["box-a"]);
		hostsChanged();
		vi.mocked(client.setQueryData).mockClear();
		// The stream answers at once, so the fallback poll never ticks.
		stream().emit("cursor", "0");
		await vi.waitFor(() => expect(client.setQueryData).toHaveBeenCalledWith(refreshFailed, false));
		disconnect();
	});

	it("rebinds a host stream when its reachable address changes", async () => {
		connectedHostsMock.mockReturnValue(["box-a"]);
		baseUrlForHostMock.mockReturnValue("http://127.0.0.1:4000/old");
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		const oldSource = EventSourceStub.instances.find((source) => source.url.includes("/old/"))!;

		baseUrlForHostMock.mockReturnValue("http://127.0.0.1:5000/new");
		const hostsChanged = subscribeConnectedHostsMock.mock.calls[0][0] as () => void;
		hostsChanged();
		const newSource = EventSourceStub.instances.find((source) => source.url.includes("/new/"))!;
		expect(oldSource.closed).toBe(true);
		expect(newSource.url).toBe("http://127.0.0.1:5000/new/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512");
		await Promise.resolve();
		vi.mocked(client.invalidateQueries).mockClear();

		oldSource.emit("review_run_updated", JSON.stringify({ payload: { reviewId: "old" } }));
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["reviewer-conversation", "box-a", "old"] }, { cancelRefetch: false });
		newSource.emit("review_run_updated", JSON.stringify({ payload: { reviewId: "new" } }));
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["reviewer-conversation", "box-a", "new"] }, { cancelRefetch: false });
		disconnect();
	});

	it("ignores every stream callback after disposal", async () => {
		vi.useFakeTimers();
		try {
			const client = fakeQueryClient();
			const disconnect = createEventTransport(client).connect();
			const cdc = cdcSources()[0];
			disconnect();
			cdc.onopen?.();
			cdc.onerror?.();
			onStatusMock.mock.calls[0][0]();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(client.invalidateQueries).not.toHaveBeenCalled();
			expect(client.refetchQueries).not.toHaveBeenCalled();
			expect(client.setQueryData).not.toHaveBeenCalled();
			expect(getEventsConnectionState()).toBe("idle");
			expect(EventSourceStub.instances).toHaveLength(1);
		} finally { vi.useRealTimers(); }
	});

	it("refreshes on a real daemon status change but not on repeated identical pushes", async () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			const pushStatus = onStatusMock.mock.calls[0][0] as (status: { state: string; port?: number; pid?: number }) => void;
			const conversationRefreshes = () =>
				(queryClient.invalidateQueries as ReturnType<typeof vi.fn>).mock.calls.filter(
					([filters]) => JSON.stringify(filters.queryKey) === JSON.stringify(["conversation"]),
				).length;

			pushStatus({ state: "ready", port: 3001, pid: 10 });
			await vi.advanceTimersByTimeAsync(200);
			const afterFirst = conversationRefreshes();
			expect(afterFirst).toBeGreaterThan(0);

			pushStatus({ state: "ready", port: 3001, pid: 10 });
			pushStatus({ state: "ready", port: 3001, pid: 10 });
			await vi.advanceTimersByTimeAsync(200);
			expect(conversationRefreshes()).toBe(afterFirst);

			pushStatus({ state: "ready", port: 3001, pid: 11 });
			await vi.advanceTimersByTimeAsync(200);
			expect(conversationRefreshes()).toBeGreaterThan(afterFirst);
		} finally {
			vi.useRealTimers();
		}
	});

	it("opens the CDC SSE connection on connect", () => {
		createEventTransport(fakeQueryClient()).connect();

		expect(EventSourceStub.instances).toHaveLength(1);
		expect(cdcSources()).toHaveLength(1);
		expect(cdcSources()[0].url).toBe("http://127.0.0.1:3001/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512&deltas=1");
		// All CDC event types plus onmessage are wired up.
		expect(cdcSources()[0].listeners).toContain("session_updated");
		expect(cdcSources()[0].listeners).toContain("review_run_created");
		expect(cdcSources()[0].listeners).toContain("review_run_updated");
		expect(cdcSources()[0].onmessage).toBeTypeOf("function");
	});

	it("does not reconnect when a daemon status keeps the same base URL", () => {
		createEventTransport(fakeQueryClient()).connect();
		const onStatusHandler = onStatusMock.mock.calls[0][0] as () => void;

		onStatusHandler();

		expect(EventSourceStub.instances).toHaveLength(1);
	});

	it("rebuilds a stream that stops delivering after heartbeats, and refreshes open chats", async () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			const first = cdcSources()[0];
			first.readyState = 1;
			first.onopen?.();
			first.emit("heartbeat", "{}");
			await vi.advanceTimersByTimeAsync(1_000);
			(queryClient.invalidateQueries as ReturnType<typeof vi.fn>).mockClear();

			// The browser still calls it open, but nothing arrives: no heartbeat, no event.
			await vi.advanceTimersByTimeAsync(EVENT_STREAM_STALL_MS + 5_000);

			expect(first.closed).toBe(true);
			expect(cdcSources()).toHaveLength(2);
			expect(getEventsConnectionState()).toBe("disconnected");
			const replacement = cdcSources()[1];
			replacement.readyState = 1;
			replacement.onopen?.();
			await vi.advanceTimersByTimeAsync(200);
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["conversation"] }, { cancelRefetch: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps a stream whose heartbeats keep arriving", async () => {
		vi.useFakeTimers();
		try {
			createEventTransport(fakeQueryClient()).connect();
			const source = cdcSources()[0];
			source.readyState = 1;
			source.onopen?.();
			for (let beat = 0; beat < 12; beat += 1) {
				source.emit("heartbeat", "{}");
				await vi.advanceTimersByTimeAsync(10_000);
			}
			expect(cdcSources()).toHaveLength(1);
			expect(source.closed).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves an idle stream alone when the daemon has sent no heartbeat", async () => {
		vi.useFakeTimers();
		try {
			createEventTransport(fakeQueryClient()).connect();
			const source = cdcSources()[0];
			source.readyState = 1;
			source.onopen?.();
			await vi.advanceTimersByTimeAsync(EVENT_STREAM_STALL_MS * 4);
			expect(cdcSources()).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rebuilds a replacement that never opens once the daemon is known to send heartbeats", async () => {
		vi.useFakeTimers();
		try {
			createEventTransport(fakeQueryClient()).connect();
			const first = cdcSources()[0];
			first.readyState = 1;
			first.onopen?.();
			first.emit("heartbeat", "{}");
			await vi.advanceTimersByTimeAsync(EVENT_STREAM_STALL_MS + 5_000);
			expect(cdcSources()).toHaveLength(2);

			// The replacement hangs in CONNECTING: it is rebuilt in turn.
			await vi.advanceTimersByTimeAsync(EVENT_STREAM_STALL_MS + 5_000);
			expect(cdcSources()).toHaveLength(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reopens a stream the browser closed without an error on the next status echo", () => {
		createEventTransport(fakeQueryClient()).connect();
		const pushStatus = onStatusMock.mock.calls[0][0] as (status: { state: string; port?: number; pid?: number }) => void;
		pushStatus({ state: "ready", port: 3001, pid: 10 });
		const source = cdcSources()[0];
		source.readyState = 1;
		source.onopen?.();

		// Closed with no error event: no retry was scheduled.
		source.readyState = 2;
		pushStatus({ state: "ready", port: 3001, pid: 10 });

		expect(cdcSources()).toHaveLength(2);
		expect(cdcSources()[1].url).toBe("http://127.0.0.1:3001/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512&deltas=1");
	});

	it("leaves a scheduled retry's backoff alone on a status echo", () => {
		vi.useFakeTimers();
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200 }));
		try {
			createEventTransport(fakeQueryClient()).connect();
			const pushStatus = onStatusMock.mock.calls[0][0] as (status: { state: string; port?: number; pid?: number }) => void;
			pushStatus({ state: "ready", port: 3001, pid: 10 });
			const source = cdcSources()[0];
			source.onopen?.();

			// Closed with an error: the retry owns the next attempt.
			source.readyState = 2;
			source.onerror?.();
			pushStatus({ state: "ready", port: 3001, pid: 10 });
			expect(cdcSources()).toHaveLength(1);

			vi.advanceTimersByTime(5_000);
			expect(cdcSources()).toHaveLength(2);
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	});

	it("retries a stream whose construction threw", async () => {
		vi.useFakeTimers();
		try {
			EventSourceStub.failNext = 1;
			createEventTransport(fakeQueryClient()).connect();
			expect(cdcSources()).toHaveLength(0);
			expect(getEventsConnectionState()).toBe("disconnected");

			// The first retry lands within the 5s initial backoff, whatever the jitter.
			await vi.advanceTimersByTimeAsync(5_000);
			expect(cdcSources()).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("closes the old connection and reconnects when the base URL changes", () => {
		createEventTransport(fakeQueryClient()).connect();
		const first = cdcSources()[0];
		const onStatusHandler = onStatusMock.mock.calls[0][0] as () => void;

		getApiBaseUrlMock.mockReturnValue("http://127.0.0.1:3099");
		onStatusHandler();

		expect(first.closed).toBe(true);
		expect(cdcSources()).toHaveLength(2);
		expect(cdcSources()[1].url).toBe("http://127.0.0.1:3099/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512&deltas=1");
	});

	it("does not make a new daemon port serve the dead port's backoff delay", () => {
		vi.useFakeTimers();
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		createEventTransport(fakeQueryClient()).connect();
		const onStatusHandler = onStatusMock.mock.calls[0][0] as () => void;

		// Fail the old port repeatedly so the delay grows well past the initial step.
		for (let failure = 1; failure <= 4; failure += 1) {
			const source = EventSourceStub.instances.at(-1)!;
			source.readyState = 2;
			source.onerror?.();
			vi.advanceTimersByTime(computeSseRetryDelayMs(failure, () => 0.5));
		}
		const beforeCdcMove = cdcSources().length;

		// The daemon comes back on a different port: a fresh target.
		getApiBaseUrlMock.mockReturnValue("http://127.0.0.1:3099");
		onStatusHandler();
		expect(cdcSources()).toHaveLength(beforeCdcMove + 1);

		const moved = cdcSources().at(-1)!;
		moved.readyState = 2;
		moved.onerror?.();
		const firstRetryMs = computeSseRetryDelayMs(1, () => 0.5);
		const beforeRetry = EventSourceStub.instances.length;
		vi.advanceTimersByTime(firstRetryMs - 1);
		expect(EventSourceStub.instances).toHaveLength(beforeRetry);
		vi.advanceTimersByTime(1);
		expect(EventSourceStub.instances).toHaveLength(beforeRetry + 1);
		vi.useRealTimers();
	});

	it("closes the source and skips reconnecting when the base URL is untrusted", () => {
		createEventTransport(fakeQueryClient()).connect();
		const first = cdcSources()[0];
		const onStatusHandler = onStatusMock.mock.calls[0][0] as () => void;

		hasTrustedApiBaseUrlMock.mockReturnValue(false);
		onStatusHandler();

		expect(first.closed).toBe(true);
		expect(EventSourceStub.instances).toHaveLength(1);
		expect(getEventsConnectionState()).toBe("disconnected");
	});

	it("flushes workspace and session invalidation immediately on the leading edge after a status change", () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			const onStatusHandler = onStatusMock.mock.calls[0][0] as () => void;

			onStatusHandler();
			// The first refresh after a quiet period does not wait out the window:
			// it flushes on the leading edge so a reconnect recovers immediately.
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["workspaces"] }, { cancelRefetch: false });
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-scm-summary"] }, { cancelRefetch: false });
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["session-usage"] }, { cancelRefetch: false });
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["editor-handoff"] }, { cancelRefetch: false });
		} finally {
			vi.useRealTimers();
		}
	});

	// A reconnect resumes via Last-Event-ID. When the event log has been truncated
	// or replaced, that cursor is ahead of head and the daemon starts the client at
	// head instead of replaying — correct, but it means no conversation CDC arrives
	// to invalidate an open chat. EventSource cannot read the response header that
	// reports the clamp, so reopening must refresh conversations unconditionally.
	it("refreshes open conversations on reopen, not just workspaces", () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			cdcSources()[0].onopen?.();

			vi.advanceTimersByTime(200);

			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["conversation"] }, { cancelRefetch: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes event-scoped caches on reopen because the stream starts at the newest event", () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			cdcSources()[0].onopen?.();

			vi.advanceTimersByTime(200);

			for (const queryKey of [["session-reviews"], ["session-interface-transition"], ["agent-models"]]) {
				expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey }, { cancelRefetch: false });
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("invalidates only the named conversation for conversation CDC", () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			cdcSources()[0].emit(
				"session_updated",
				JSON.stringify({
					seq: 42,
					projectId: "proj-1",
					sessionId: "chat-1",
					type: "session_updated",
					payload: {
						id: "chat-1",
						sessionId: "chat-1",
						conversationId: "conv-1",
						activity: "active",
						isTerminated: false,
					},
					createdAt: "2026-08-04T15:15:14Z",
				}),
			);

			vi.advanceTimersByTime(200);
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
				queryKey: ["conversation", "chat-1"],
			}, { cancelRefetch: false });
			expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["workspaces"] }, { cancelRefetch: false });
			expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
				queryKey: ["session-scm-summary"],
			});
			expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({
				queryKey: ["editor-handoff", "chat-1"],
			}, { cancelRefetch: false });
		} finally {
			vi.useRealTimers();
		}
	});

	// An agent can start a review with `ao review trigger`, and a reviewer can
	// finish one, without this window asking. The session's reviews must refresh
	// or the inspector keeps showing the previous verdict.
	it("refreshes the session's reviews when a review run starts or changes", () => {
		vi.useFakeTimers();
		try {
			for (const type of ["review_run_created", "review_run_updated"]) {
				const queryClient = fakeQueryClient();
				const disconnect = createEventTransport(queryClient).connect();
				cdcSources().at(-1)!.emit(
					type,
					JSON.stringify({
						seq: 7,
						projectId: "proj-1",
						sessionId: "worker-1",
						type,
						payload: { id: "run-1", reviewId: "review-1", sessionId: "worker-1", pr: "https://github.com/o/r/pull/1" },
						createdAt: "2026-10-05T06:10:36Z",
					}),
				);
				vi.advanceTimersByTime(1000);
				expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
					queryKey: ["session-reviews", "worker-1"],
				}, { cancelRefetch: false });
				disconnect();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes the session's reviews on review-surface and reviewer-config CDC", () => {
		vi.useFakeTimers();
		try {
			const surfaceClient = fakeQueryClient();
			const disconnectSurface = createEventTransport(surfaceClient).connect();
			cdcSources().at(-1)!.emit(
				"session_updated",
				JSON.stringify({
					seq: 8,
					projectId: "proj-1",
					sessionId: "worker-1",
					type: "session_updated",
					payload: {
						id: "worker-1",
						sessionId: "worker-1",
						reviewId: "review-1",
						reviewSurface: true,
						harness: "codex",
						reviewerHandleId: "",
						reviewerActivityState: "idle",
						interfaceMode: "tui",
						isArchived: false,
					},
					createdAt: "2026-12-20T21:55:00Z",
				}),
			);
			vi.advanceTimersByTime(200);
			expect(surfaceClient.invalidateQueries).toHaveBeenCalledWith({
				queryKey: ["session-reviews", "worker-1"],
			}, { cancelRefetch: false });
			expect(surfaceClient.invalidateQueries).toHaveBeenCalledWith({
				queryKey: ["reviewer-conversation", "review-1"],
			}, { cancelRefetch: false });
			expect(surfaceClient.invalidateQueries).not.toHaveBeenCalledWith({
				queryKey: ["workspaces"],
			}, { cancelRefetch: false });
			expect(surfaceClient.invalidateQueries).not.toHaveBeenCalledWith({
				queryKey: ["conversation", "worker-1"],
			}, { cancelRefetch: false });
			disconnectSurface();

			const configClient = fakeQueryClient();
			const disconnectConfig = createEventTransport(configClient).connect();
			cdcSources().at(-1)!.emit(
				"session_updated",
				JSON.stringify({
					seq: 9,
					projectId: "proj-1",
					sessionId: "worker-1",
					type: "session_updated",
					payload: {
						id: "worker-1",
						activity: "idle",
						isTerminated: false,
						autoReviewEnabled: true,
						reviewerHarness: "claude-code",
						reviewerConfigChanged: true,
					},
					createdAt: "2026-12-20T21:55:01Z",
				}),
			);
			vi.advanceTimersByTime(200);
			expect(configClient.invalidateQueries).toHaveBeenCalledWith({
				queryKey: ["session-reviews", "worker-1"],
			}, { cancelRefetch: false });
			expect(configClient.invalidateQueries).toHaveBeenCalledWith({
				queryKey: ["workspaces"],
			}, { cancelRefetch: false });
			disconnectConfig();
		} finally {
			vi.useRealTimers();
		}
	});

	it("invalidates editor-handoff readiness for a durable session update", () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			cdcSources()[0].emit(
				"session_updated",
				JSON.stringify({
					seq: 44,
					projectId: "proj-1",
					sessionId: "session-1",
					type: "session_updated",
					payload: { id: "session-1", activity: "idle", isTerminated: false },
					createdAt: "2026-08-27T02:31:38Z",
				}),
			);

			vi.advanceTimersByTime(200);
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
				queryKey: ["editor-handoff", "session-1"],
			}, { cancelRefetch: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes the agent's device-wide catalog views for catalog CDC naming a project", () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			cdcSources()[0].emit("session_updated", JSON.stringify({
				seq: 44,
				projectId: "proj-1",
				type: "session_updated",
				payload: { kind: "model_catalog", agentId: "codex", projectId: "proj-1" },
				createdAt: "2026-09-07T08:00:00Z",
			}));
			vi.advanceTimersByTime(200);
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["agent-models", "codex"] }, { cancelRefetch: false });
			expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["workspaces"] }, { cancelRefetch: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes Settings and project pickers when their shared global catalog changes", () => {
		vi.useFakeTimers();
		const queryClient = new QueryClient();
		let disconnect: (() => void) | undefined;
		try {
			const keys = [
				["agent-models", "codex", ""],
				["agent-models", "codex", "", "catalog"],
				["agent-models", "codex", "proj-1"],
				["agent-models", "claude-code", ""],
				["agent-models", "remote-box", "codex", ""],
			];
			for (const key of keys) queryClient.setQueryData(key, { models: [] });
			disconnect = createEventTransport(queryClient).connect();
			cdcSources()[0].emit("session_updated", JSON.stringify({
				seq: 45, projectId: "", type: "session_updated",
				payload: { kind: "model_catalog", agentId: "codex", projectId: "" },
				createdAt: "2026-09-07T08:00:00Z",
			}));
			vi.advanceTimersByTime(200);
			for (const key of keys.slice(0, 3)) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
			for (const key of keys.slice(3)) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
		} finally {
			disconnect?.();
			queryClient.clear();
			vi.useRealTimers();
		}
	});

	it("refetches cached unavailable state after the post-spawn session update", async () => {
		vi.useFakeTimers();
		let disconnect: (() => void) | undefined;
		let unsubscribe: (() => void) | undefined;
		try {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const queryKey = ["editor-handoff", "agent-orchestrator-260"] as const;
			const queryFn = vi
				.fn()
				.mockResolvedValueOnce({ workspaceAvailable: false })
				.mockResolvedValue({ workspaceAvailable: true });
			await queryClient.fetchQuery({ queryKey, queryFn, staleTime: 10_000 });
			const observer = new QueryObserver(queryClient, { queryKey, queryFn, staleTime: 10_000 });
			unsubscribe = observer.subscribe(() => {});
			disconnect = createEventTransport(queryClient).connect();

			expect(queryClient.getQueryData(queryKey)).toEqual({ workspaceAvailable: false });
			cdcSources()[0].emit(
				"session_updated",
				JSON.stringify({
					seq: 667762,
					projectId: "agent-orchestrator",
					sessionId: "agent-orchestrator-260",
					type: "session_updated",
					payload: { id: "agent-orchestrator-260" },
					createdAt: "2026-08-29T07:55:18.913484Z",
				}),
			);

			await vi.advanceTimersByTimeAsync(200);
			expect(queryFn).toHaveBeenCalledTimes(2);
			expect(queryClient.getQueryData(queryKey)).toEqual({ workspaceAvailable: true });
		} finally {
			unsubscribe?.();
			disconnect?.();
			vi.useRealTimers();
		}
	});

	it("refreshes spent switch readiness on session-row CDC without resuming unbounded polling", async () => {
		vi.useFakeTimers();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
		const queryKey = ["session-interface-transition", "slow-setup"] as const;
		const waiting = { supported: false, targetMode: "chat", reasonCode: "NATIVE_SESSION_MISSING" };
		const queryFn = vi.fn().mockResolvedValue(waiting);
		const observer = new QueryObserver(queryClient, {
			queryKey, queryFn, refetchInterval: interfaceTransitionRefetchInterval,
		});
		const unsubscribe = observer.subscribe(() => {});
		const disconnect = createEventTransport(queryClient).connect();
		try {
			await vi.advanceTimersByTimeAsync(30_000);
			expect(queryFn).toHaveBeenCalledTimes(11);
			const emit = (payload: object) => cdcSources()[0].emit("session_updated", JSON.stringify({
				type: "session_updated", sessionId: "slow-setup", payload,
			}));
			// Usage bookkeeping cannot reopen the spent readiness window.
			emit({ id: "slow-setup" });
			await vi.advanceTimersByTimeAsync(30_000);
			expect(queryFn).toHaveBeenCalledTimes(11);
			// A row update can still precede the native hook. It rechecks once,
			// but the unchanged reason does not replenish the polling budget.
			emit({ id: "slow-setup", activity: "active", provisionState: "ready" });
			await vi.advanceTimersByTimeAsync(30_000);
			expect(queryFn).toHaveBeenCalledTimes(12);
			expect(queryClient.getQueryData(queryKey)).toEqual(waiting);
			// Native identity changes emit the same row payload, even if activity
			// did not change. That event must clear the stale disabled switch.
			queryFn.mockResolvedValue({ supported: true, targetMode: "chat" });
			emit({ id: "slow-setup", activity: "active", provisionState: "ready" });
			await vi.advanceTimersByTimeAsync(200);
			expect(queryClient.getQueryData(queryKey)).toEqual({ supported: true, targetMode: "chat" });
			expect(queryFn).toHaveBeenCalledTimes(13);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(queryFn).toHaveBeenCalledTimes(13);
		} finally {
			unsubscribe();
			disconnect();
			queryClient.clear();
			vi.useRealTimers();
		}
	});

	it("invalidates the named interface transition status for transition CDC", () => {
		vi.useFakeTimers();
		try {
			const queryClient = fakeQueryClient();
			createEventTransport(queryClient).connect();
			cdcSources()[0].emit(
				"session_updated",
				JSON.stringify({
					seq: 43,
					projectId: "proj-1",
					sessionId: "session-1",
					type: "session_updated",
					payload: {
						id: "session-1",
						interfaceTransitionId: "transition-1",
						interfaceTransitionPhase: "recovery_required",
					},
					createdAt: "2026-08-13T08:00:00Z",
				}),
			);

			vi.advanceTimersByTime(200);
			expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
				queryKey: ["session-interface-transition", "session-1"],
			}, { cancelRefetch: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("tears down the source and the daemon listener on disconnect", () => {
		const disconnect = createEventTransport(fakeQueryClient()).connect();

		disconnect();

		expect(cdcSources()[0].closed).toBe(true);
		expect(removeStatusMock).toHaveBeenCalledTimes(1);
	});

	it("is a no-op when EventSource is unavailable", () => {
		delete (globalThis as unknown as { EventSource?: unknown }).EventSource;

		expect(() => createEventTransport(fakeQueryClient()).connect()).not.toThrow();
		expect(EventSourceStub.instances).toHaveLength(0);
	});

	it("marks the stream connected on open and disconnected on error", () => {
		createEventTransport(fakeQueryClient()).connect();
		const source = cdcSources()[0];

		source.readyState = 1; // OPEN
		source.onopen?.();
		expect(getEventsConnectionState()).toBe("connected");

		source.readyState = 0; // CONNECTING — browser is auto-retrying
		source.onerror?.();
		expect(getEventsConnectionState()).toBe("disconnected");

		source.readyState = 1;
		source.onopen?.();
		expect(getEventsConnectionState()).toBe("connected");
	});

	it("reports transport unhealthy only when the post-disconnect full refresh also fails", async () => {
		const queryClient = fakeQueryClient() as unknown as { refetchQueries: ReturnType<typeof vi.fn> };
		queryClient.refetchQueries = vi.fn().mockRejectedValue(new Error("refresh failed"));
		createEventTransport(queryClient as never).connect();
		const source = cdcSources()[0];
		source.onerror?.();
		await Promise.resolve(); await Promise.resolve();
	});

	it("heals transport when the post-disconnect full refresh succeeds", async () => {
		const queryClient = fakeQueryClient() as unknown as { refetchQueries: ReturnType<typeof vi.fn> };
		queryClient.refetchQueries = vi.fn().mockResolvedValue(undefined);
		createEventTransport(queryClient as never).connect();
		cdcSources()[0].onerror?.();
		await Promise.resolve(); await Promise.resolve();
	});

	it("ignores a stale failed refresh after the SSE source reconnects", async () => {
		let rejectRefresh: (error: Error) => void = () => undefined;
		const queryClient = fakeQueryClient() as unknown as { refetchQueries: ReturnType<typeof vi.fn> };
		queryClient.refetchQueries = vi.fn().mockReturnValue(new Promise<void>((_resolve, reject) => { rejectRefresh = reject; }));
		createEventTransport(queryClient as never).connect();
		const source = cdcSources()[0];
		source.onerror?.();
		source.onopen?.();
		rejectRefresh(new Error("late failure"));
		await Promise.resolve(); await Promise.resolve();
	});

	it("rebuilds a source the browser abandoned after the retry delay", () => {
		vi.useFakeTimers();
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200 }));
		try {
			createEventTransport(fakeQueryClient()).connect();
			const source = cdcSources()[0];

			source.readyState = 2; // CLOSED — EventSource gave up for good
			source.onerror?.();

			expect(cdcSources()).toHaveLength(1);
			vi.advanceTimersByTime(5_000);
			expect(cdcSources()).toHaveLength(2);
			expect(cdcSources()[1].url).toBe("http://127.0.0.1:3001/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512&deltas=1");
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	});

	it("drops the cursor for a daemon that rejects ?after=latest", async () => {
		vi.useFakeTimers();
		const fetchMock = vi.fn().mockResolvedValue({ status: 400 });
		vi.stubGlobal("fetch", fetchMock);
		try {
			createEventTransport(fakeQueryClient()).connect();
			const source = cdcSources()[0];

			// An older daemon answers 400, so the stream closes without ever opening.
			source.readyState = 2;
			source.onerror?.();
			expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/events?after=latest&deltas=1", expect.anything());

			await vi.advanceTimersByTimeAsync(5_000);
			const latest = EventSourceStub.instances.filter((s) => s.url.includes("/api/v1/events")).at(-1);
			expect(latest?.url).toBe("http://127.0.0.1:3001/api/v1/events?deltas=1");
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	});

	it("does not probe once the stream has opened", () => {
		vi.useFakeTimers();
		const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
		vi.stubGlobal("fetch", fetchMock);
		try {
			createEventTransport(fakeQueryClient()).connect();
			const source = cdcSources()[0];
			source.onopen?.();
			source.readyState = 2;
			source.onerror?.();
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	});

	it("reconnects when the API base URL changes out-of-band", () => {
		createEventTransport(fakeQueryClient()).connect();
		expect(subscribeApiBaseUrlMock).toHaveBeenCalledTimes(1);
		const onBaseUrlChange = subscribeApiBaseUrlMock.mock.calls[0][0] as () => void;
		const first = cdcSources()[0];
		first.readyState = 1;
		first.onopen?.();
		expect(getEventsConnectionState()).toBe("connected");

		getApiBaseUrlMock.mockReturnValue("http://127.0.0.1:4555");
		onBaseUrlChange();

		expect(first.closed).toBe(true);
		expect(cdcSources()).toHaveLength(2);
		expect(cdcSources()[1].url).toBe("http://127.0.0.1:4555/api/v1/events?after=latest&chatRows=1&chatPageSize=30&outputLimit=512&deltas=1");
		expect(getEventsConnectionState()).toBe("idle");

		cdcSources()[1].readyState = 1;
		cdcSources()[1].onopen?.();
		expect(getEventsConnectionState()).toBe("connected");
	});

	it("resets the connection state and unsubscribes on disconnect", () => {
		const disconnect = createEventTransport(fakeQueryClient()).connect();
		const source = cdcSources()[0];
		source.readyState = 1;
		source.onopen?.();
		expect(getEventsConnectionState()).toBe("connected");

		disconnect();

		expect(getEventsConnectionState()).toBe("idle");
		expect(unsubscribeBaseUrlMock).toHaveBeenCalledTimes(1);
	});
});


describe("turn settings changed elsewhere", () => {
	it("reads the open chat's agent options again, and only when flagged", async () => {
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "chat-1", payload: { conversationId: "conv-1" } }));
		await Promise.resolve();
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["conversation-config-options", "chat-1"] }, { cancelRefetch: false });
		vi.mocked(client.invalidateQueries).mockClear();
		await new Promise((resolve) => setTimeout(resolve, 200));
		cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "chat-1", payload: { conversationId: "conv-1", turnSettings: true } }));
		await vi.waitFor(() => expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["conversation-config-options", "chat-1"] }, { cancelRefetch: false }));
		disconnect();
	});

	it("reads nothing while a pick of the chat's options is being saved", async () => {
		const client = fakeQueryClient();
		vi.mocked(client.isMutating).mockImplementation((filters) => (JSON.stringify(filters?.mutationKey) === JSON.stringify(["conversation-config-options", "chat-1", "write"]) ? 1 : 0));
		const disconnect = createEventTransport(client).connect();
		cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "chat-1", payload: { conversationId: "conv-1", turnSettings: true } }));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(client.invalidateQueries).toHaveBeenCalled();
		expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["conversation-config-options", "chat-1"] }, { cancelRefetch: false });
		disconnect();
	});
});

describe("bounded live refresh", () => {
	const emit = (sessionId = "chat-1") => cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId, payload: { conversationId: "conv-1" } }));
	afterEach(() => vi.useRealTimers());

	it("refreshes throughout continuous 100ms events rather than waiting for silence", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		// The first event flushes immediately (leading edge); the rest are paced
		// to one flush per window, so a busy stream keeps updating throughout.
		emit();
		expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
		for (let elapsed = 100; elapsed < 2_000; elapsed += 100) {
			emit();
			await vi.advanceTimersByTimeAsync(100);
			expect(client.invalidateQueries).toHaveBeenCalled();
		}
		await vi.advanceTimersByTimeAsync(100);
		expect(client.invalidateQueries).toHaveBeenCalledTimes(14);
		disconnect();
	});

	it("deduplicates sessions within a window and discards pending work on disposal", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		emit("a"); // leading edge flushes immediately
		expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
		emit("a"); emit("b"); // coalesced into the trailing window
		await vi.advanceTimersByTimeAsync(150);
		// Within the window the repeated "a" and the new "b" flush once each.
		expect(client.invalidateQueries).toHaveBeenCalledTimes(3);
		emit("c");
		disconnect();
		emit("late");
		await vi.advanceTimersByTimeAsync(500);
		expect(client.invalidateQueries).toHaveBeenCalledTimes(3);
	});

	it("lets slow fetches finish and catches up once for events during the fetch", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		let finish!: () => void;
		vi.mocked(client.invalidateQueries).mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
		const disconnect = createEventTransport(client).connect();
		emit();
		await vi.advanceTimersByTimeAsync(150);
		for (let i = 0; i < 5; i++) { emit(); await vi.advanceTimersByTimeAsync(150); }
		expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["conversation", "chat-1"] }, { cancelRefetch: false });
		finish();
		await vi.advanceTimersByTimeAsync(0);
		expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
		disconnect();
	});

	it("catches up after a fetch started outside the transport without cancelling it", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		vi.mocked(client.isFetching).mockReturnValueOnce(1);
		const disconnect = createEventTransport(client).connect();
		emit();
		await vi.advanceTimersByTimeAsync(150);
		expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
		disconnect();
	});

	it("drops a queued catch-up when disposed during a fetch", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		let finish!: () => void;
		vi.mocked(client.invalidateQueries).mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
		const disconnect = createEventTransport(client).connect();
		emit(); await vi.advanceTimersByTimeAsync(150);
		emit(); await vi.advanceTimersByTimeAsync(150);
		disconnect(); finish(); await vi.advanceTimersByTimeAsync(0);
		expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
	});
});

describe("id-only session updates", () => {
	// Usage bookkeeping (and, rarely, agent switches, cleanup facts and reported
	// PRs) emits session_updated with nothing but the session id.
	const idOnly = (sessionId: string) =>
		cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId, type: "session_updated", payload: { id: sessionId } }));
	// The sessions-row trigger's payload, as backend migration 0191 builds it.
	const sessionRow = (sessionId: string, activity: string) =>
		cdcSources()[0].emit("session_updated", JSON.stringify({
			sessionId,
			type: "session_updated",
			payload: {
				id: sessionId, activity, isTerminated: false, terminateOnPrMerge: false, previewUrl: "", previewRevision: 0,
				isPinned: false, mode: "chat", autoInjectReview: true, autoInjectCI: true, autoReviewEnabled: false, provisionState: "ready",
			},
		}));
	const workspaceRefreshes = (client: ReturnType<typeof fakeQueryClient>) =>
		vi.mocked(client.invalidateQueries).mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["workspaces"]').length;
	afterEach(() => vi.useRealTimers());

	it("shares the cold read with stream open and catches up on a reconnect", async () => {
		vi.useFakeTimers();
		const client = new QueryClient();
		let version = 0;
		localGetMock.mockImplementation(async (path: string) => path === "/api/v1/projects"
			? { data: { projects: [{ id: "p", name: "Project" }] } }
			: { data: { sessions: [{ id: "a", projectId: "p", displayName: String(++version), status: "working", activity: { state: "active" } }] } });
		const observer = new QueryObserver(client, workspaceQueryOptions);
		const unsubscribe = observer.subscribe(() => undefined);
		const disconnect = createEventTransport(client).connect();
		try {
			const confirmation = client.fetchQuery({ ...workspaceQueryOptions, staleTime: 0 });
			expect(localGetMock).not.toHaveBeenCalled();
			cdcSources()[0].onopen?.();
			await confirmation;
			await vi.advanceTimersByTimeAsync(500);
			expect(observer.getCurrentResult().data?.[0].sessions[0].title).toBe("1");
			cdcSources()[0].onopen?.();
			await vi.advanceTimersByTimeAsync(200);
			expect(observer.getCurrentResult().data?.[0].sessions[0].title).toBe("2");
		} finally {
			unsubscribe();
			disconnect();
			client.clear();
		}
	});

	it("patches three distinct rows in place, keeps pending pins and kills and falls back for four", async () => {
		vi.useFakeTimers();
		const client = new QueryClient();
		const pin = { isPinned: true, pinnedAt: "2026-01-02T03:04:05Z" };
		const initial = [{ id: "p", name: "Project", sessions: [{ id: "a", ...pin }, { id: "unchanged" }] }];
		client.setQueryData(workspaceQueryKey, initial);
		const listReadAt = client.getQueryState(workspaceQueryKey)?.dataUpdatedAt;
		localGetMock.mockImplementation(async (_path, { params: { path: { sessionId: id } } }) => ({
			data: { session: { id, projectId: "p", status: "working", activity: { state: "active" } } },
		}));
		const disconnect = createEventTransport(client).connect();
		trackOptimisticSessionKill("b");
		beginOptimisticPin("a", { isPinned: false, pinnedAt: undefined }, pin);
		try {
			for (const id of ["a", "b", "c", "a"]) idOnly(id);
			await vi.advanceTimersByTimeAsync(200);
			expect(localGetMock).toHaveBeenCalledTimes(3);
			const rows = client.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.[0].sessions;
			expect(rows).toMatchObject([{ id: "a", status: "working", ...pin }, { id: "unchanged" }, { id: "b", status: "terminated" }, { id: "c", status: "working" }]);
			expect(client.getQueryState(workspaceQueryKey)?.isInvalidated).toBe(false);
			expect(client.getQueryState(workspaceQueryKey)?.dataUpdatedAt).toBe(listReadAt);
			for (const id of ["a", "b", "c", "d"]) idOnly(id);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(localGetMock).toHaveBeenCalledTimes(3);
			expect(client.getQueryState(workspaceQueryKey)?.isInvalidated).toBe(true);
		} finally {
			dropOptimisticPin("a");
			clearOptimisticSessionKill("b");
			disconnect();
			client.clear();
		}
	});

	it("keeps hidden detail rows out of the board and preserves list errors until a full retry", async () => {
		vi.useFakeTimers();
		const client = new QueryClient();
		const initial = [{ id: "p", name: "Project", sessions: [{ id: "a" }] }];
		client.setQueryData(workspaceQueryKey, initial);
		localGetMock.mockImplementation(async (_path, { params: { path: { sessionId: id } } }) => ({
			data: { session: { id, projectId: "p", kind: id === "child" ? "subagent" : "worker", requestedOutput: id === "task" ? "routine" : undefined } },
		}));
		const disconnect = createEventTransport(client).connect();
		try {
			idOnly("child");
			idOnly("task");
			await vi.advanceTimersByTimeAsync(200);
			expect(client.getQueryData(workspaceQueryKey)).toEqual(initial);
			const error = new Error("session list unavailable");
			await client.prefetchQuery({ queryKey: workspaceQueryKey, queryFn: () => Promise.reject(error), retry: false });
			idOnly("a");
			await vi.advanceTimersByTimeAsync(5_200);
			expect(client.getQueryState(workspaceQueryKey)).toMatchObject({ status: "error", error, isInvalidated: true, data: initial });
		} finally {
			disconnect();
			client.clear();
		}
	});

	it("reads the row after a list that predates the event completes", async () => {
		vi.useFakeTimers();
		const client = new QueryClient();
		const initial = [{ id: "p", name: "Project", sessions: [{ id: "a" }] }];
		client.setQueryData(workspaceQueryKey, initial);
		let finish!: () => void;
		const poll = client.fetchQuery({ queryKey: workspaceQueryKey, queryFn: () => new Promise((resolve) => {
			finish = () => resolve(initial);
		}) });
		localGetMock.mockResolvedValue({ data: { session: { id: "a", projectId: "p", displayName: "new" } } });
		const disconnect = createEventTransport(client).connect();
		try {
			idOnly("a");
			await vi.advanceTimersByTimeAsync(200);
			expect(localGetMock).not.toHaveBeenCalled();
			finish();
			await poll;
			await vi.advanceTimersByTimeAsync(0);
			expect(client.getQueryData(workspaceQueryKey)).toMatchObject([{ sessions: [{ id: "a", title: "new" }] }]);
		} finally {
			disconnect();
			client.clear();
		}
	});

	it("counts outstanding reads toward the limit across overlapping batches", async () => {
		vi.useFakeTimers();
		const client = new QueryClient();
		client.setQueryData(workspaceQueryKey, [{ id: "p", sessions: [] }]);
		localGetMock.mockImplementation(() => new Promise(() => {}));
		const disconnect = createEventTransport(client).connect();
		try {
			for (const id of ["a", "b", "c"]) idOnly(id);
			await vi.advanceTimersByTimeAsync(200);
			idOnly("d");
			await vi.advanceTimersByTimeAsync(5_200);
			expect(localGetMock).toHaveBeenCalledTimes(3);
			expect(client.getQueryState(workspaceQueryKey)?.isInvalidated).toBe(true);
		} finally {
			disconnect();
			client.clear();
		}
	});

	it.each(["daemon replacement", "failed poll", "status change", "kill rollback"])("discards the delayed row and retries the list after %s", async (reason) => {
		vi.useFakeTimers();
		const client = new QueryClient();
		const initial = [{ id: "p", sessions: [{ id: "a" }] }];
		let finish!: () => void;
		localGetMock.mockImplementation(() => new Promise((resolve) => {
			finish = () => resolve({ data: { session: { id: "a", projectId: "p", displayName: "obsolete" } } });
		}));
		const disconnect = createEventTransport(client).connect();
		try {
			const status = onStatusMock.mock.calls[0][0];
			status({ state: "ready", port: 3001, pid: 10 });
			await vi.advanceTimersByTimeAsync(5_100);
			client.setQueryData(workspaceQueryKey, initial);
			if (reason === "kill rollback") {
				trackOptimisticSessionKill("a");
				client.setQueryData(workspaceQueryKey, [{ id: "p", sessions: [{ id: "a", isTerminated: true }] }]);
			}
			const invalidate = vi.spyOn(client, "invalidateQueries");
			idOnly("a");
			await vi.advanceTimersByTimeAsync(160);
			if (reason === "daemon replacement") {
				status({ state: "ready", port: 3001, pid: 11 });
			} else if (reason === "status change") {
				sessionRow("a", "waiting_input");
			} else if (reason === "kill rollback") {
				clearOptimisticSessionKill("a");
				client.setQueryData(workspaceQueryKey, initial);
			} else {
				await client.prefetchQuery({ queryKey: workspaceQueryKey, queryFn: () => Promise.reject(new Error("poll failed")), retry: false });
			}
			finish();
			await vi.advanceTimersByTimeAsync(0);
			expect(client.getQueryData(workspaceQueryKey)).toEqual(initial);
			await vi.advanceTimersByTimeAsync(5_200);
			expect(client.getQueryState(workspaceQueryKey)?.isInvalidated).toBe(true);
			expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKey }, { cancelRefetch: false });
			if (reason === "failed poll") expect(client.getQueryState(workspaceQueryKey)?.status).toBe("error");
		} finally {
			clearOptimisticSessionKill("a");
			disconnect();
			client.clear();
		}
	});

	it.each(["failure", "cancellation", "cancelled fallback"])("retries a list covering a row update after %s", async (reason) => {
		vi.useFakeTimers();
		const client = new QueryClient();
		const initial = [{ id: "p", name: "Project", sessions: [{ id: "a" }, { id: "b" }] }];
		client.setQueryData(workspaceQueryKey, initial);
		const queryFn = vi.fn().mockResolvedValue([{ ...initial[0], sessions: [{ id: "b", isTerminated: true }] }]);
		if (reason === "failure") queryFn.mockRejectedValueOnce(new Error("list failed"));
		else queryFn.mockImplementationOnce(() => new Promise(() => {}));
		const observer = new QueryObserver(client, { queryKey: workspaceQueryKey, queryFn, retry: false, staleTime: Infinity });
		const unsubscribe = observer.subscribe(() => undefined);
		let finish!: () => void;
		localGetMock.mockImplementation(() => new Promise((resolve) => {
			finish = () => resolve({ data: { session: { id: "a", projectId: "p", displayName: "obsolete" } } });
		}));
		if (reason === "cancelled fallback") localGetMock.mockRejectedValueOnce(new Error("row unavailable"));
		const disconnect = createEventTransport(client).connect();
		try {
			idOnly("a");
			await vi.advanceTimersByTimeAsync(160);
			sessionRow("a", "waiting_input");
			if (reason === "failure") finish();
			await vi.advanceTimersByTimeAsync(200);
			expect(queryFn).toHaveBeenCalledTimes(1);
			if (reason !== "failure") {
				await markSessionArchived(client, "b");
				if (reason === "cancellation") finish();
				await vi.advanceTimersByTimeAsync(0);
			}
			expect(client.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.[0].sessions[0]).toEqual({ id: "a" });
			await vi.advanceTimersByTimeAsync(5_200);
			expect(queryFn).toHaveBeenCalledTimes(2);
			expect(observer.getCurrentResult().data).toMatchObject([{ sessions: [{ id: "b", isTerminated: true }] }]);
		} finally {
			unsubscribe();
			disconnect();
			client.clear();
		}
	});

	it("limits slow rows to one catch-up and respects newer lists and confirmed archives", async () => {
		vi.useFakeTimers();
		const client = new QueryClient();
		const snapshot = (title: string) => [{ id: "p", name: "Project", sessions: [{ id: "a", title }] }];
		client.setQueryData(workspaceQueryKey, snapshot("initial"));
		let finish!: (title: string) => void;
		localGetMock.mockImplementation(() => new Promise((resolve) => {
			finish = (displayName) => resolve({ data: { session: { id: "a", projectId: "p", displayName, status: "working", activity: { state: "active" } } } });
		}));
		const disconnect = createEventTransport(client).connect();
		try {
			for (let i = 0; i < 5; i++) {
				idOnly("a");
				await vi.advanceTimersByTimeAsync(200);
			}
			expect(localGetMock).toHaveBeenCalledTimes(1);
			finish("first");
			await vi.advanceTimersByTimeAsync(0);
			expect(localGetMock).toHaveBeenCalledTimes(2);
			await client.fetchQuery({ queryKey: workspaceQueryKey, queryFn: () => snapshot("newer") });
			finish("obsolete");
			await vi.advanceTimersByTimeAsync(500);
			expect(client.getQueryData(workspaceQueryKey)).toEqual(snapshot("newer"));
			expect(localGetMock).toHaveBeenCalledTimes(2);

			idOnly("a");
			await vi.advanceTimersByTimeAsync(200);
			expect(localGetMock).toHaveBeenCalledTimes(3);
			await markSessionArchived(client, "a");
			finish("live before archive");
			await vi.advanceTimersByTimeAsync(200);
			expect(client.getQueryData(workspaceQueryKey)).toMatchObject([{ sessions: [{ id: "a", isTerminated: true }] }]);
		} finally {
			disconnect();
			client.clear();
		}
	});

	it("throttles the list fallback when the workspace cache is missing", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		// Three running agents whose usage is recorded every 100 ms for 12 s.
		for (let elapsed = 0; elapsed < 12_000; elapsed += 100) {
			for (const sessionId of ["a", "b", "c"]) idOnly(sessionId);
			await vi.advanceTimersByTimeAsync(100);
		}
		expect(workspaceRefreshes(client)).toBe(3);
		// While the workspace waits, the editor handoff still refreshes at once.
		idOnly("d");
		await vi.advanceTimersByTimeAsync(150);
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["editor-handoff", "d"] }, { cancelRefetch: false });
		expect(workspaceRefreshes(client)).toBe(3);
		disconnect();
	});

	it("leaves a ready chat alone for id-only updates but not for sessions-row updates", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		let controller = "connecting";
		vi.mocked(client.getQueryData).mockImplementation((key) =>
			JSON.stringify(key) === '["conversation","a"]' ? { pages: [{ controller: { state: controller } }], pageParams: [undefined] } : undefined);
		const disconnect = createEventTransport(client).connect();
		const conversationRefreshes = () =>
			vi.mocked(client.invalidateQueries).mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["conversation","a"]').length;
		// Still starting up: any session update may be the one that says it is ready.
		idOnly("a");
		await vi.advanceTimersByTimeAsync(150);
		expect(conversationRefreshes()).toBe(1);

		controller = "ready";
		idOnly("a");
		await vi.advanceTimersByTimeAsync(150);
		expect(conversationRefreshes()).toBe(1);
		sessionRow("a", "active");
		await vi.advanceTimersByTimeAsync(150);
		expect(conversationRefreshes()).toBe(2);
		disconnect();
	});

	it("keeps status changes, sessions-row updates and new sessions prompt while id-only updates wait", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		const taskRefreshes = () => vi.mocked(client.invalidateQueries).mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["background-tasks"]').length;
		const initialTasks = taskRefreshes();
		cdcSources()[0].emit("background_tasks_changed", JSON.stringify("busy"));
		await vi.advanceTimersByTimeAsync(150);
		expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["background-tasks", "busy"] }, { cancelRefetch: false });
		expect(taskRefreshes()).toBe(initialTasks);
		idOnly("busy");
		await vi.advanceTimersByTimeAsync(1_000);
		idOnly("busy");
		await vi.advanceTimersByTimeAsync(150);
		expect(workspaceRefreshes(client)).toBe(1);

		sessionRow("a", "active");
		await vi.advanceTimersByTimeAsync(150);
		expect(workspaceRefreshes(client)).toBe(2);
		// The sessions-row trigger also fires for columns its payload omits (title,
		// start-up checklist, branch state), so carried fields that did not change
		// do not mean the board did not.
		sessionRow("a", "active");
		await vi.advanceTimersByTimeAsync(150);
		expect(workspaceRefreshes(client)).toBe(3);
		expect(taskRefreshes()).toBe(initialTasks);
		cdcSources()[0].emit("session_created", JSON.stringify({ sessionId: "new", type: "session_created", payload: { id: "new" } }));
		await vi.advanceTimersByTimeAsync(150);
		expect(workspaceRefreshes(client)).toBe(4);
		expect(taskRefreshes()).toBe(initialTasks + 1);
		// Those refreshes already covered the waiting id-only update.
		await vi.advanceTimersByTimeAsync(6_000);
		expect(workspaceRefreshes(client)).toBe(4);
		disconnect();
	});

	it("reads tasks again on a session update only while they could not be read", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		let availability = "unavailable";
		vi.mocked(client.getQueryData).mockImplementation((key) => JSON.stringify(key) === '["background-tasks","a"]' ? { availability } : undefined);
		const disconnect = createEventTransport(client).connect();
		const taskReads = () => vi.mocked(client.invalidateQueries).mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["background-tasks","a"]').length;
		sessionRow("a", "active");
		await vi.advanceTimersByTimeAsync(150);
		expect(taskReads()).toBe(1);
		availability = "ready";
		sessionRow("a", "idle");
		await vi.advanceTimersByTimeAsync(150);
		expect(taskReads()).toBe(1);
		disconnect();
	});

	it("waits a full interval after a newer workspace refresh before the id-only refresh", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		idOnly("a"); // 0 s: refreshes at once.
		await vi.advanceTimersByTimeAsync(1_000);
		idOnly("a"); // 1 s: waits until 5 s.
		await vi.advanceTimersByTimeAsync(1_000);
		sessionRow("b", "active"); // 2 s: refreshes at once, covering the 1 s update.
		await vi.advanceTimersByTimeAsync(1_000);
		idOnly("a"); // 3 s: now waits until 7 s, 5 s after the newer refresh.
		expect(workspaceRefreshes(client)).toBe(2);
		await vi.advanceTimersByTimeAsync(2_100);
		expect(workspaceRefreshes(client)).toBe(2);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(workspaceRefreshes(client)).toBe(3);
		await vi.advanceTimersByTimeAsync(6_000);
		expect(workspaceRefreshes(client)).toBe(3);
		disconnect();
	});

	it("drops a waiting id-only refresh on disconnect", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		idOnly("a");
		await vi.advanceTimersByTimeAsync(1_000);
		idOnly("a");
		disconnect();
		await vi.advanceTimersByTimeAsync(6_000);
		expect(workspaceRefreshes(client)).toBe(1);
	});
});

it("does not cancel an unrelated inactive workspace fetch on CDC", async () => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = ["workspaces"];
	let finish!: (value: number) => void;
	const disconnect = createEventTransport(client).connect();
	const pending = client.fetchQuery({
		queryKey: key,
		queryFn: () => new Promise<number>((resolve) => { finish = resolve; }),
	});
	const result = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
	try {
		cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "another-session", payload: {} }));
		finish(1);
		expect(await result).toEqual({ value: 1 });
	} finally { disconnect(); client.clear(); }
});

it("keeps a prefetched conversation stale when CDC arrives before its response", async () => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
	const key = ["conversation", "prefetched-chat"];
	let finishFirst!: (value: number) => void;
	let requests = 0;
	const options = {
		queryKey: key,
		initialPageParam: undefined,
		getNextPageParam: () => undefined,
		queryFn: () => {
			requests++;
			return requests === 1 ? new Promise<number>((resolve) => { finishFirst = resolve; }) : Promise.resolve(2);
		},
	};
	const disconnect = createEventTransport(client).connect();
	const pending = client.prefetchInfiniteQuery(options);
	try {
		cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "prefetched-chat", payload: { conversationId: "conv-1" } }));
		finishFirst(1);
		await pending;
		await vi.waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
		const observer = new InfiniteQueryObserver(client, options);
		const unsubscribe = observer.subscribe(() => undefined);
		try {
			await vi.waitFor(() => expect(client.getQueryData<{ pages: number[] }>(key)?.pages).toEqual([2]));
			expect(requests).toBe(2);
		} finally { unsubscribe(); }
	} finally { disconnect(); client.clear(); }
});


it("preserves real TanStack requests and fetches the newest snapshot after queued CDC", async () => {
	vi.useFakeTimers();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const finishes: Array<(value: number) => void> = [];
	let aborts = 0;
	const observer = new QueryObserver(client, {
		queryKey: ["conversation", "slow-chat"],
		initialData: 0,
		staleTime: Infinity,
		queryFn: ({ signal }) => {
			signal.addEventListener("abort", () => { aborts++; });
			return new Promise<number>((resolve) => finishes.push(resolve));
		},
	});
	const unsubscribe = observer.subscribe(() => undefined);
	const disconnect = createEventTransport(client).connect();
	const emit = () => cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "slow-chat", payload: { conversationId: "conv-1" } }));
	try {
		emit(); await vi.advanceTimersByTimeAsync(150);
		expect(finishes).toHaveLength(1);
		for (let i = 0; i < 5; i++) { emit(); await vi.advanceTimersByTimeAsync(150); }
		expect(finishes).toHaveLength(1);
		expect(aborts).toBe(0);
		finishes[0](1); await vi.advanceTimersByTimeAsync(0);
		expect(client.getQueryData(["conversation", "slow-chat"])).toBe(1);
		expect(finishes).toHaveLength(2);
		finishes[1](2); await vi.advanceTimersByTimeAsync(0);
		expect(client.getQueryData(["conversation", "slow-chat"])).toBe(2);
		expect(aborts).toBe(0);
	} finally {
		disconnect(); unsubscribe(); client.clear(); vi.useRealTimers();
	}
});

it("refreshes again when a root catch-up joins an older targeted conversation fetch", async () => {
	vi.useFakeTimers();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const finishes: Record<string, Array<(value: number) => void>> = { a: [], b: [] };
	let aborts = 0;
	const unsubscribes = ["a", "b"].map((sessionId) => new QueryObserver(client, {
		queryKey: ["conversation", sessionId],
		initialData: 0,
		staleTime: Infinity,
		queryFn: ({ signal }) => {
			signal.addEventListener("abort", () => { aborts++; });
			return new Promise<number>((resolve) => finishes[sessionId].push(resolve));
		},
	}).subscribe(() => undefined));
	const disconnect = createEventTransport(client).connect();
	try {
		cdcSources()[0].onopen?.();
		await vi.advanceTimersByTimeAsync(150);
		finishes.a[0](1);
		await vi.advanceTimersByTimeAsync(0);

		// A targeted fetch starts while B keeps the original root refresh open.
		cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "a", payload: { conversationId: "conv-a" } }));
		await vi.advanceTimersByTimeAsync(150);
		expect(finishes.a).toHaveLength(2);
		// A reconnect now requires a snapshot newer than that targeted fetch.
		cdcSources()[0].onopen?.();
		await vi.advanceTimersByTimeAsync(150);
		finishes.b[0](1);
		await vi.advanceTimersByTimeAsync(0);
		expect(finishes.b).toHaveLength(2);

		finishes.a[1](1);
		finishes.b[1](2);
		await vi.advanceTimersByTimeAsync(0);
		expect(finishes.a).toHaveLength(3);
		finishes.a[2](2);
		finishes.b[2](2);
		await vi.advanceTimersByTimeAsync(0);
		expect(client.getQueryData(["conversation", "a"])).toBe(2);
		expect(client.isFetching()).toBe(0);
		expect(finishes.a).toHaveLength(3);
		expect(finishes.b).toHaveLength(3);
		expect(aborts).toBe(0);
	} finally {
		disconnect();
		unsubscribes.forEach((unsubscribe) => unsubscribe());
		client.clear();
		vi.useRealTimers();
	}
});

describe("local chat tail refresh", () => {
	const wire = (extra: Record<string, unknown>) => ({
		data: { conversationId: "c1", sessionId: "local-chat", mode: "chat", controller: "busy", latestSequence: 4, activeBranchId: "b1", turns: [], messages: [], activities: [], ...extra },
	});
	const wireTurn = (id: string, state: string) => ({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z` });
	const wireMessage = (id: string, turnId: string, sequence: number, text = id) => ({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text, createdAt: "" });
	// t1 settled at 1-2, so the floor is 2; t2 is still running at 3-4.
	const wholePage = wire({ oldestSequence: 1, turns: [wireTurn("t1", "completed"), wireTurn("t2", "running")], messages: [wireMessage("m1", "t1", 1), wireMessage("r1", "t1", 2), wireMessage("m2", "t2", 3), wireMessage("r2", "t2", 4, "partial")] });
	const emit = () => cdcSources()[0].emit("session_updated", JSON.stringify({ sessionId: "local-chat", payload: { conversationId: "c1" } }));
	const queries = () => remoteGetMock.mock.calls.map((call) => call[1].params.query);

	it("catches up after an older-page read that overlapped a merged tail lands", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// t0 is on the older page at 1-2; the live page holds t1 (settled, 3-4) and t2 (running, 5-6), so its floor is 4.
		let liveText = "partial";
		const livePage = () => wire({
			latestSequence: 6, oldestSequence: 3, hasMoreBefore: true,
			turns: [wireTurn("t1", "completed"), wireTurn("t2", "running")],
			messages: [wireMessage("m1", "t1", 3), wireMessage("r1", "t1", 4), wireMessage("m2", "t2", 5), wireMessage("r2", "t2", 6, liveText)],
		});
		const olderPage = wire({ latestSequence: 2, oldestSequence: 1, turns: [wireTurn("t0", "completed")], messages: [wireMessage("m0", "t0", 1), wireMessage("r0", "t0", 2)] });
		let finishTail: ((value: unknown) => void) | undefined;
		let finishOlder: ((value: unknown) => void) | undefined;
		let olderReads = 0;
		let fullReads = 0;
		remoteGetMock.mockReset().mockImplementation((_path: string, init: { params: { query: { afterSequence?: number; beforeSequence?: number } } }) => {
			const { afterSequence, beforeSequence } = init.params.query;
			if (afterSequence) return new Promise((resolve) => { finishTail = resolve; });
			if (beforeSequence) {
				// The first older read is the user's scroll, held open past the tail.
				olderReads++;
				return olderReads === 1 ? new Promise((resolve) => { finishOlder = resolve; }) : Promise.resolve(olderPage);
			}
			fullReads++;
			return Promise.resolve(livePage());
		});
		const observer = new InfiniteQueryObserver(client, conversationQueryOptions("local-chat"));
		const unsubscribe = observer.subscribe(() => undefined);
		const disconnect = createEventTransport(client).connect();
		const data = () => client.getQueryData<{ pages: Array<{ items: Array<{ id: string; text?: string }> }> }>(["conversation", "local-chat"]);
		const text = (id: string) => data()?.pages[0].items.find((item) => item.id === id)?.text;
		try {
			await vi.waitFor(() => expect(text("r2")).toBe("partial"));
			emit();
			await vi.waitFor(() => expect(finishTail).toBeDefined());
			void observer.fetchNextPage();
			await vi.waitFor(() => expect(finishOlder).toBeDefined());

			// The tail lands first and merges.
			liveText = "partial and more";
			finishTail!(wire({ afterSequence: 4, latestSequence: 6, oldestSequence: 5, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 5), wireMessage("r2", "t2", 6, "partial and more")] }));
			await vi.waitFor(() => expect(text("r2")).toBe("partial and more"));
			const readsBeforeOlder = fullReads;

			// The older page lands last and writes back the live page it captured; a catch-up reads the chat again.
			finishOlder!(olderPage);
			await vi.waitFor(() => {
				expect(data()?.pages).toHaveLength(2);
				expect(text("r2")).toBe("partial and more");
				expect(fullReads).toBeGreaterThan(readsBeforeOlder);
			});
		} finally {
			disconnect();
			unsubscribe();
			client.clear();
		}
	});

	it("reads only an open chat's tail and refetches the whole chat only when the tail cannot be merged", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		remoteGetMock.mockReset().mockResolvedValueOnce(wholePage);
		const observer = new InfiniteQueryObserver(client, conversationQueryOptions("local-chat"));
		const unsubscribe = observer.subscribe(() => undefined);
		const disconnect = createEventTransport(client).connect();
		const text = (id: string) => client.getQueryData<{ pages: Array<{ items: Array<{ id: string; text?: string }> }> }>(["conversation", "local-chat"])
			?.pages[0].items.find((item) => item.id === id)?.text;
		try {
			await vi.waitFor(() => expect(text("r2")).toBe("partial"));

			remoteGetMock.mockResolvedValueOnce(wire({ afterSequence: 2, oldestSequence: 3, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 3), wireMessage("r2", "t2", 4, "partial and more")] }));
			emit();
			await vi.waitFor(() => expect(text("r2")).toBe("partial and more"));
			expect(queries()).toEqual([{ beforeSequence: undefined, limit: 30, outputLimit: 512 }, { afterSequence: 2, limit: 30, outputLimit: 512, settledThrough: 4, settledDigest: "2-52c58bb33ed4f4d7" }]);

			// The turn settles: the tail merges in one delta read without refetching the whole chat.
			remoteGetMock.mockResolvedValueOnce(wire({ afterSequence: 2, oldestSequence: 3, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 3), wireMessage("r2", "t2", 4, "done")] }));
			emit();
			await vi.waitFor(() => expect(text("r2")).toBe("done"));
			expect(queries().slice(2)).toEqual([{ afterSequence: 2, limit: 30, outputLimit: 512, settledThrough: 4, settledDigest: "2-52c58bb33ed4f4d7" }]);

			// A tail that cannot be merged (missing rows before it) falls back to reading the whole chat.
			remoteGetMock
				.mockResolvedValueOnce(wire({ afterSequence: 2, oldestSequence: 3, hasMoreBefore: true, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 3), wireMessage("r2", "t2", 4, "overflow")] }))
				.mockResolvedValueOnce(wire({ oldestSequence: 1, turns: [wireTurn("t1", "completed"), wireTurn("t2", "completed")], messages: [wireMessage("m1", "t1", 1), wireMessage("r1", "t1", 2), wireMessage("m2", "t2", 3), wireMessage("r2", "t2", 4, "overflow")] }));
			emit();
			await vi.waitFor(() => expect(text("r2")).toBe("overflow"));
			expect(queries().slice(3)).toEqual([{ afterSequence: 2, limit: 30, outputLimit: 512, settledThrough: 4, settledDigest: "2-52c58bb33ed4f4d7" }, { beforeSequence: undefined, limit: 30, outputLimit: 512 }]);
		} finally {
			disconnect();
			unsubscribe();
			client.clear();
		}
	});
});

describe("pushed chat rows", () => {
	const base = "http://127.0.0.1:4000/box-a";
	const streams = () => EventSourceStub.instances.filter((source) => source.url.startsWith(`${base}/`));
	const params = (source: EventSourceStub) => new URL(source.url).searchParams;
	const envelope = {
		conversationId: "c1", sessionId: "same", mode: "chat", controller: "busy", latestSequence: 2, activeBranchId: "b1",
		nativeForkAvailableAfterSequence: 0, branchedFromEarlierMessage: false, continueTurnId: "", settings: {},
	};
	const wireTurn = (id: string, state: string) => ({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z` });
	const wireMessage = (id: string, turnId: string, sequence: number, text = id, revision = 1) => ({ kind: "message", id, turnId, sequence, revision, role: "assistant", origin: "agent", text, createdAt: "" });
	// t1 settled at 1; t2 is running at 2, so the floor is 1.
	const livePage = { data: { ...envelope, oldestSequence: 1, hasMoreBefore: false, turns: [wireTurn("t1", "completed"), wireTurn("t2", "running")], messages: [wireMessage("m1", "t1", 1), wireMessage("r2", "t2", 2, "partial")], activities: [] } };
	const ready = (sessions: string[]) => JSON.stringify({ v: 1, sessions, pageSize: 30, outputLimit: 512 });
	const notice = (sessionId: string) => JSON.stringify({ type: "session_updated", sessionId, payload: { conversationId: "c1" } });
	const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

	beforeEach(() => {
		connectedHostsMock.mockReturnValue(["box-a"]);
		baseUrlForHostMock.mockReturnValue(base);
	});

	it("asks for the open chats' rows and applies pushed frames instead of re-reading the chat", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		remoteGetMock.mockResolvedValue(livePage);
		const observer = new InfiniteQueryObserver(client, conversationQueryOptions("same", "box-a"));
		const unsubscribe = observer.subscribe(() => undefined);
		const text = (id: string) => client.getQueryData<{ pages: Array<{ items: Array<{ id: string; text?: string }> }> }>(["remote-conversation", "box-a", "same"])
			?.pages[0].items.find((item) => item.id === id)?.text;
		await vi.waitFor(() => expect(text("r2")).toBe("partial"));
		const disconnect = createEventTransport(client).connect();
		try {
			const query = params(streams()[0]);
			expect(Object.fromEntries([...query].filter(([name]) => name !== "chatHave"))).toEqual({ after: "latest", chatRows: "1", chatPageSize: "30", outputLimit: "512", chatSessions: "same" });
			// The loaded chat says what it holds above its floor: one row.
			expect(query.get("chatHave")).toMatch(/^same~1~1-[0-9a-f]{16}$/);

			// Connecting the host reads its open chats once, before any stream frame.
			await settle();
			remoteGetMock.mockClear();
			// The ready frame proves the stream, which refreshes the host's lists. The
			// chat it pushes waits for its sync frame instead of being read again.
			streams()[0].emit("chat_rows_ready", ready(["same"]));
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();

			// Notices for the followed chat no longer read it.
			streams()[0].emit("session_updated", notice("same"), "6");
			streams()[0].emit("session_updated", JSON.stringify({ type: "session_updated", sessionId: "same", payload: { id: "same", provisionState: "ready" } }), "7");
			streams()[0].emit("chat_rows", JSON.stringify({
				v: 1, sessionId: "same", mode: "sync", from: 1, set: { ...envelope, latestSequence: 3 },
				messages: [wireMessage("r2", "t2", 2, "partial and more", 2), wireMessage("m3", "t2", 3)], turns: [wireTurn("t2", "running")],
			}), "8");
			expect(text("r2")).toBe("partial and more");
			expect(text("m3")).toBe("m3");
			// A frame for a chat the stream does not follow is ignored.
			streams()[0].emit("chat_rows", JSON.stringify({ v: 1, sessionId: "other", mode: "page", page: livePage.data }));
			expect(client.getQueryData(["remote-conversation", "box-a", "other"])).toBeUndefined();
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();

			// A chat the daemon stops following reads itself, and its notices read it again.
			streams()[0].emit("chat_rows", JSON.stringify({ v: 1, sessionId: "same", mode: "error", code: "CONVERSATION_READ_FAILED" }));
			await vi.waitFor(() => expect(remoteGetMock).toHaveBeenCalledOnce());
			await settle();
			remoteGetMock.mockClear();
			streams()[0].emit("session_updated", notice("same"), "9");
			await vi.waitFor(() => expect(remoteGetMock).toHaveBeenCalled());
		} finally {
			disconnect();
			unsubscribe();
			client.clear();
		}
	});

	it("keeps notice refreshes, and never reopens, when the stream's first frame is not a ready frame", async () => {
		vi.useFakeTimers();
		try {
			const open: Array<[string, string]> = [["box-a", "same"]];
			const client = fakeQueryClient(open);
			const disconnect = createEventTransport(client).connect();
			streams()[0].emit("cursor", "{}", "5");
			streams()[0].emit("chat_rows_ready", ready(["same"]));
			await vi.advanceTimersByTimeAsync(0);
			remoteGetMock.mockClear();
			streams()[0].emit("session_updated", notice("same"), "6");
			expect(remoteGetMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", remoteLivePage("same"));

			open.push(["box-a", "another"]);
			for (const listener of (client as unknown as { cacheListeners: Array<(event: unknown) => void> }).cacheListeners) {
				listener({ type: "observerAdded", query: { queryKey: ["remote-conversation", "box-a", "another"], isActive: () => true } });
			}
			await vi.advanceTimersByTimeAsync(1_000);
			expect(streams()).toHaveLength(1);
			disconnect();
		} finally { vi.useRealTimers(); }
	});

	it("reopens after the last event id when a chat opens, debounced, without refreshing everything", async () => {
		vi.useFakeTimers();
		try {
			const open: Array<[string, string]> = [];
			const client = fakeQueryClient(open);
			const cacheEvent = (type: string, sessionId: string, active: boolean) => {
				for (const listener of [...(client as unknown as { cacheListeners: Array<(event: unknown) => void> }).cacheListeners]) {
					listener({ type, query: { queryKey: ["remote-conversation", "box-a", sessionId], isActive: () => active } });
				}
			};
			const disconnect = createEventTransport(client).connect();
			expect(params(streams()[0]).get("chatSessions")).toBeNull();
			streams()[0].emit("chat_rows_ready", ready([]));
			streams()[0].emit("cursor", "{}", "41");
			streams()[0].emit("pr_updated", JSON.stringify({ sessionId: "x", payload: { id: "pr-1" } }), "42");
			await vi.advanceTimersByTimeAsync(0);
			vi.mocked(client.invalidateQueries).mockClear();
			remoteGetMock.mockClear();

			open.push(["box-a", "new-chat"]);
			cacheEvent("observerAdded", "new-chat", true);
			await vi.advanceTimersByTimeAsync(200);
			cacheEvent("observerAdded", "new-chat", true);
			await vi.advanceTimersByTimeAsync(99);
			expect(streams()).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(streams()).toHaveLength(2);
			expect(streams()[0].closed).toBe(true);
			expect(params(streams()[1]).get("after")).toBe("42");
			expect(params(streams()[1]).get("chatSessions")).toBe("new-chat");

			// A planned reopen resumed from the last event: nothing to refresh.
			streams()[1].emit("chat_rows_ready", ready(["new-chat"]));
			await vi.advanceTimersByTimeAsync(0);
			expect(client.invalidateQueries).not.toHaveBeenCalled();
			expect(remoteGetMock).not.toHaveBeenCalled();
			streams()[1].emit("session_updated", notice("new-chat"), "44");
			expect(remoteGetMock).not.toHaveBeenCalled();

			// A closed chat stays followed for the grace period, then the stream drops it.
			open.length = 0;
			cacheEvent("observerRemoved", "new-chat", false);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(streams()).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			expect(streams()).toHaveLength(3);
			expect(params(streams()[2]).get("chatSessions")).toBeNull();
			expect(params(streams()[2]).get("after")).toBe("44");
			disconnect();
		} finally { vi.useRealTimers(); }
	});

	describe("opening a followed chat", () => {
		const sync = (fields: Record<string, unknown> = {}) => JSON.stringify({
			v: 1, sessionId: "same", mode: "sync", from: 1, set: envelope, messages: [wireMessage("r2", "t2", 2, "partial")], turns: [wireTurn("t2", "running")], ...fields,
		});
		const rows = (fields: Record<string, unknown>) => JSON.stringify({ v: 1, sessionId: "same", mode: "rows", from: 1, ...fields });
		let client: QueryClient;
		let disconnect: () => void;
		const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
		// Mounting the chat runs its open; the returned function closes it again.
		const open = () => renderHook(() => useConversation("same", "box-a"), { wrapper }).unmount;
		const readOnce = async () => {
			await vi.waitFor(() => expect(remoteGetMock).toHaveBeenCalledOnce());
			await settle();
			remoteGetMock.mockClear();
		};

		beforeEach(async () => {
			client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			remoteGetMock.mockResolvedValue(livePage);
			const close = open();
			await vi.waitFor(() => expect(client.getQueryData(["remote-conversation", "box-a", "same"])).toBeDefined());
			// The chat is open while the stream starts, so the stream follows it.
			disconnect = createEventTransport(client).connect();
			await settle();
			streams()[0].emit("chat_rows_ready", ready(["same"]));
			streams()[0].emit("chat_rows", sync());
			close();
			await settle();
			remoteGetMock.mockClear();
		});
		afterEach(() => {
			disconnect();
			client.clear();
			vi.restoreAllMocks();
		});

		it("reads nothing while the stream keeps it current", async () => {
			open()();
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();
			// Frames keep it current while it is closed.
			streams()[0].emit("chat_rows", rows({ messages: [wireMessage("r2", "t2", 2, "partial and more", 2)] }));
			streams()[0].emit("heartbeat", "{}");
			open()();
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();
		});

		it("reads after a frame falls back, until a later frame applies cleanly", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			// The rows no longer match the host's digest, so the frame reads the chat.
			streams()[0].emit("chat_rows", rows({ rowsDigest: "9-0000000000000000" }));
			await readOnce();
			open()();
			await readOnce();

			// A frame that applies cleanly makes it current again.
			streams()[0].emit("chat_rows", rows({ set: { title: "Renamed" } }));
			open()();
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();

			// A sync for another history falls back too.
			streams()[0].emit("chat_rows", sync({ set: { ...envelope, conversationId: "c2" } }));
			await readOnce();
			open()();
			await readOnce();
		});

		it("reads once the daemon stops following it", async () => {
			streams()[0].emit("chat_rows", JSON.stringify({ v: 1, sessionId: "same", mode: "error", code: "CONVERSATION_READ_FAILED" }));
			await readOnce();
			open()();
			await readOnce();
			// Its frames are no longer applied.
			streams()[0].emit("chat_rows", rows({ set: { title: "Renamed" } }));
			open()();
			await readOnce();
		});

		it("reads while a failed read's alert is up, until a frame clears it", async () => {
			client.setQueryData(["remote-conversation-refresh-error", "box-a", "same"], true);
			remoteGetMock.mockRejectedValueOnce(new Error("host error"));
			open()();
			await readOnce();
			streams()[0].emit("chat_rows", rows({ set: { title: "Renamed" } }));
			open()();
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();
		});

		it("reads once its stream goes quiet past its heartbeats, or fails", async () => {
			const now = performance.now();
			const clock = vi.spyOn(performance, "now").mockReturnValue(now + 30_000);
			open()();
			await readOnce();
			// A heartbeat proves the stream again.
			streams()[0].emit("heartbeat", "{}");
			open()();
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();
			clock.mockRestore();

			streams()[0].onerror?.();
			open()();
			await readOnce();
		});
	});

	it("after a reconnect, reads again only the chats the new stream does not bring up to date", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		remoteGetMock.mockImplementation((_path: string, init: { params: { path: { sessionId: string } } }) =>
			Promise.resolve({ data: { ...livePage.data, sessionId: init.params.path.sessionId } }));
		const observers = ["same", "other"].map((sessionId) => new InfiniteQueryObserver(client, conversationQueryOptions(sessionId, "box-a")));
		const unsubscribes = observers.map((observer) => observer.subscribe(() => undefined));
		await vi.waitFor(() => expect(observers.every((observer) => observer.getCurrentResult().data)).toBe(true));
		const readsOf = (sessionId: string) => remoteGetMock.mock.calls.filter((call) => call[1].params.path.sessionId === sessionId).length;
		const sync = (sessionId: string, fields: Record<string, unknown> = {}) => JSON.stringify({
			v: 1, sessionId, mode: "sync", from: 1, set: { ...envelope, sessionId }, messages: [wireMessage("r2", "t2", 2, "partial")], turns: [wireTurn("t2", "running")], ...fields,
		});
		vi.useFakeTimers();
		const disconnect = createEventTransport(client).connect();
		const reconnect = async () => {
			streams().at(-1)!.onerror?.();
			// The stream reopens within the first retry delay; the poll reads open chats meanwhile.
			await vi.advanceTimersByTimeAsync(5_000);
			remoteGetMock.mockClear();
			return streams().at(-1)!;
		};
		try {
			expect(params(streams()[0]).get("chatSessions")).toBe("same,other");
			// Connecting the host reads its open chats once, before any stream frame.
			await vi.advanceTimersByTimeAsync(0);
			remoteGetMock.mockClear();
			streams()[0].emit("chat_rows_ready", ready(["same", "other"]));
			streams()[0].emit("chat_rows", sync("same"));
			streams()[0].emit("chat_rows", sync("other"));
			await vi.advanceTimersByTimeAsync(0);
			expect(remoteGetMock).not.toHaveBeenCalled();

			// The new stream follows only one chat: the other is read again at once.
			const second = await reconnect();
			expect(streams()).toHaveLength(2);
			second.emit("chat_rows_ready", ready(["same"]));
			await vi.advanceTimersByTimeAsync(0);
			expect(readsOf("other")).toBeGreaterThan(0);
			expect(readsOf("same")).toBe(0);
			// Its sync applies cleanly, so the followed chat is never read.
			second.emit("chat_rows", sync("same"));
			await vi.advanceTimersByTimeAsync(0);
			expect(readsOf("same")).toBe(0);

			// A sync that does not apply cleanly is read again, as before.
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const third = await reconnect();
			expect(streams()).toHaveLength(3);
			third.emit("chat_rows_ready", ready(["same", "other"]));
			await vi.advanceTimersByTimeAsync(0);
			expect(remoteGetMock).not.toHaveBeenCalled();
			third.emit("chat_rows", sync("same", { rowsDigest: "1-0000000000000000" }));
			third.emit("chat_rows", sync("other"));
			await vi.advanceTimersByTimeAsync(0);
			expect(readsOf("same")).toBeGreaterThan(0);
			expect(readsOf("other")).toBe(0);

			// A stream that stalls before a chat's sync reads it once the deadline passes.
			const fourth = await reconnect();
			expect(streams()).toHaveLength(4);
			fourth.emit("chat_rows_ready", ready(["same", "other"]));
			fourth.emit("chat_rows", sync("other"));
			await vi.advanceTimersByTimeAsync(9_000);
			expect(readsOf("same")).toBe(0);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(readsOf("same")).toBeGreaterThan(0);
			expect(readsOf("other")).toBe(0);
		} finally {
			disconnect();
			unsubscribes.forEach((unsubscribe) => unsubscribe());
			client.clear();
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});
});

describe("pushed local chat rows", () => {
	const local = () => cdcSources();
	const params = (source: EventSourceStub) => new URL(source.url).searchParams;
	const envelope = {
		conversationId: "c1", sessionId: "local-chat", mode: "chat", controller: "busy", latestSequence: 2, activeBranchId: "b1",
		nativeForkAvailableAfterSequence: 0, branchedFromEarlierMessage: false, continueTurnId: "", settings: {},
	};
	const wireTurn = (id: string, state: string) => ({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z` });
	const wireMessage = (id: string, turnId: string, sequence: number, text = id, revision = 1) => ({ kind: "message", id, turnId, sequence, revision, role: "assistant", origin: "agent", text, createdAt: "" });
	// t1 settled at 1; t2 is running at 2, so the floor is 1.
	const livePage = { data: { ...envelope, oldestSequence: 1, hasMoreBefore: false, turns: [wireTurn("t1", "completed"), wireTurn("t2", "running")], messages: [wireMessage("m1", "t1", 1), wireMessage("r2", "t2", 2, "partial")], activities: [] } };
	const ready = (sessions: string[]) => JSON.stringify({ v: 1, sessions, pageSize: 30 });
	const notice = (sessionId: string) => JSON.stringify({ type: "session_updated", sessionId, payload: { conversationId: "c1" } });
	const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
	const queries = () => remoteGetMock.mock.calls.map((call) => call[1].params.query);

	it("asks for the open local chats' rows and applies pushed frames instead of reading the tail", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		remoteGetMock.mockReset().mockResolvedValue(livePage);
		const observer = new InfiniteQueryObserver(client, conversationQueryOptions("local-chat"));
		const unsubscribe = observer.subscribe(() => undefined);
		const text = (id: string) => client.getQueryData<{ pages: Array<{ items: Array<{ id: string; text?: string }> }> }>(["conversation", "local-chat"])
			?.pages[0].items.find((item) => item.id === id)?.text;
		await vi.waitFor(() => expect(text("r2")).toBe("partial"));
		const disconnect = createEventTransport(client).connect();
		try {
			const query = params(local()[0]);
			// The local live page's shape: its page size and output cap.
			expect(Object.fromEntries([...query].filter(([name]) => name !== "chatHave"))).toEqual({ after: "latest", chatRows: "1", chatPageSize: "30", outputLimit: "512", deltas: "1", chatSessions: "local-chat" });
			expect(query.get("chatHave")).toMatch(/^local-chat~1~1-[0-9a-f]{16}$/);

			local()[0].emit("chat_rows_ready", ready(["local-chat"]), "5");
			remoteGetMock.mockClear();
			// Notices for the followed chat no longer read it.
			local()[0].emit("session_updated", notice("local-chat"), "6");
			local()[0].emit("session_updated", JSON.stringify({ type: "session_updated", sessionId: "local-chat", payload: { id: "local-chat", provisionState: "ready" } }), "7");
			local()[0].emit("chat_rows", JSON.stringify({
				v: 1, sessionId: "local-chat", mode: "sync", from: 1, set: { ...envelope, latestSequence: 3 },
				messages: [wireMessage("r2", "t2", 2, "partial and more", 2), wireMessage("m3", "t2", 3)], turns: [wireTurn("t2", "running")],
			}), "8");
			expect(text("r2")).toBe("partial and more");
			expect(text("m3")).toBe("m3");
			local()[0].emit("chat_rows", JSON.stringify({ v: 1, sessionId: "local-chat", mode: "rows", from: 1, messages: [wireMessage("m3", "t2", 3, "m3 grows", 2)] }));
			expect(text("m3")).toBe("m3 grows");
			// A frame for a chat the stream does not follow is ignored.
			local()[0].emit("chat_rows", JSON.stringify({ v: 1, sessionId: "other", mode: "page", page: livePage.data }));
			expect(client.getQueryData(["conversation", "other"])).toBeUndefined();
			await settle();
			expect(remoteGetMock).not.toHaveBeenCalled();

			// A chat the daemon stops following reads its own tail, and its notices read it again.
			remoteGetMock.mockResolvedValue({ data: { ...envelope, latestSequence: 3, afterSequence: 1, oldestSequence: 2, hasMoreBefore: false, turns: [wireTurn("t2", "running")], messages: [wireMessage("r2", "t2", 2, "partial and more", 2), wireMessage("m3", "t2", 3, "m3 grows", 2)], activities: [] } });
			local()[0].emit("chat_rows", JSON.stringify({ v: 1, sessionId: "local-chat", mode: "error", code: "CONVERSATION_READ_FAILED" }));
			await vi.waitFor(() => expect(queries()).toEqual([expect.objectContaining({ afterSequence: 1, limit: 30 })]));
			expect(queries()[0]).toHaveProperty("outputLimit", 512);
			await settle();
			remoteGetMock.mockClear();
			local()[0].emit("session_updated", notice("local-chat"), "9");
			await vi.waitFor(() => expect(remoteGetMock).toHaveBeenCalled());
		} finally {
			disconnect();
			unsubscribe();
			client.clear();
		}
	});

	it("keeps notice tail reads, and never reopens, when the daemon sends no ready frame first", async () => {
		vi.useFakeTimers();
		try {
			const openLocal = ["local-chat"];
			const client = fakeQueryClient([], openLocal);
			const disconnect = createEventTransport(client).connect();
			// An older daemon, or one with AO_CHAT_ROW_PUSH=0, starts with the cursor frame.
			local()[0].emit("cursor", "{}", "5");
			local()[0].emit("chat_rows_ready", ready(["local-chat"]));
			await vi.advanceTimersByTimeAsync(200);
			vi.mocked(client.invalidateQueries).mockClear();
			local()[0].emit("session_updated", notice("local-chat"), "6");
			await vi.advanceTimersByTimeAsync(200);
			expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["conversation", "local-chat"] }, { cancelRefetch: false });

			openLocal.push("another");
			for (const listener of [...(client as unknown as { cacheListeners: Array<(event: unknown) => void> }).cacheListeners]) {
				listener({ type: "observerAdded", query: { queryKey: ["conversation", "another"], isActive: () => true } });
			}
			await vi.advanceTimersByTimeAsync(1_000);
			expect(EventSourceStub.instances).toHaveLength(1);
			disconnect();
		} finally { vi.useRealTimers(); }
	});

	it("reopens after the last event id when a local chat opens, without refreshing everything, and starts over at head when that stream fails", async () => {
		vi.useFakeTimers();
		try {
			const openLocal: string[] = [];
			const client = fakeQueryClient([], openLocal);
			const cacheEvent = (type: string, sessionId: string, active: boolean) => {
				for (const listener of [...(client as unknown as { cacheListeners: Array<(event: unknown) => void> }).cacheListeners]) {
					listener({ type, query: { queryKey: ["conversation", sessionId], isActive: () => active } });
				}
			};
			const disconnect = createEventTransport(client).connect();
			expect(params(local()[0]).get("chatSessions")).toBeNull();
			local()[0].onopen?.();
			local()[0].emit("chat_rows_ready", ready([]), "41");
			local()[0].emit("pr_updated", JSON.stringify({ sessionId: "x", payload: { id: "pr-1" } }), "42");
			await vi.advanceTimersByTimeAsync(1_000);
			vi.mocked(client.invalidateQueries).mockClear();

			openLocal.push("new-chat");
			cacheEvent("observerAdded", "new-chat", true);
			await vi.advanceTimersByTimeAsync(299);
			expect(EventSourceStub.instances).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(EventSourceStub.instances).toHaveLength(2);
			expect(EventSourceStub.instances[0].closed).toBe(true);
			const planned = EventSourceStub.instances[1];
			expect(params(planned).get("after")).toBe("42");
			expect(params(planned).get("chatSessions")).toBe("new-chat");
			expect(params(planned).get("outputLimit")).toBe("512");

			// A planned reopen resumed from the last event: nothing to refresh.
			planned.onopen?.();
			planned.emit("chat_rows_ready", ready(["new-chat"]));
			await vi.advanceTimersByTimeAsync(200);
			expect(client.invalidateQueries).not.toHaveBeenCalled();
			planned.emit("session_updated", notice("new-chat"), "44");
			await vi.advanceTimersByTimeAsync(200);
			expect(client.invalidateQueries).not.toHaveBeenCalled();

			// A closed chat stays followed for the grace period, then the stream drops it.
			openLocal.length = 0;
			cacheEvent("observerRemoved", "new-chat", false);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(EventSourceStub.instances).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			expect(EventSourceStub.instances).toHaveLength(3);
			const dropped = EventSourceStub.instances[2];
			expect(params(dropped).get("chatSessions")).toBeNull();
			expect(params(dropped).get("after")).toBe("44");

			// The browser would retry it from after=44 for good; it starts over at head instead.
			dropped.onerror?.();
			expect(dropped.closed).toBe(true);
			// The retry delay is jittered: wait out its longest draw.
			await vi.advanceTimersByTimeAsync(computeSseRetryDelayMs(1, () => 1) + 1);
			expect(EventSourceStub.instances).toHaveLength(4);
			expect(params(EventSourceStub.instances[3]).get("after")).toBe("latest");
			disconnect();
		} finally { vi.useRealTimers(); }
	});
});

describe("board PR summaries and kept artifacts", () => {
	const scmCalls = (client: ReturnType<typeof fakeQueryClient>) =>
		vi.mocked(client.invalidateQueries).mock.calls
			.map(([filters]) => JSON.stringify(filters?.queryKey))
			.filter((key) => key?.startsWith('["session-scm-summary"'));
	const keptCalls = (client: ReturnType<typeof fakeQueryClient>) =>
		vi.mocked(client.invalidateQueries).mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["kept-artifacts"]').length;
	const emitLocal = (type: string, event: Record<string, unknown>) =>
		cdcSources()[0].emit(type, JSON.stringify({ seq: 1, type, createdAt: "2026-11-29T00:00:00Z", ...event }));

	// A PR check on one session used to refetch every board card's PR summary.
	it("refreshes only the PR summary of the session a PR event names", () => {
		vi.useFakeTimers();
		try {
			const client = fakeQueryClient();
			createEventTransport(client).connect();
			emitLocal("pr_check_recorded", { projectId: "proj-1", sessionId: "worker-1", payload: { pr: "https://github.com/o/r/pull/1", name: "ci", status: "in_progress" } });
			vi.advanceTimersByTime(200);
			expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["workspaces"] }, { cancelRefetch: false });
			expect(scmCalls(client)).toEqual(['["session-scm-summary","local","worker-1"]']);
			expect(keptCalls(client)).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes both sessions when a PR moves from one to another", () => {
		vi.useFakeTimers();
		try {
			const client = fakeQueryClient();
			createEventTransport(client).connect();
			emitLocal("pr_session_changed", { projectId: "proj-1", sessionId: "worker-2", payload: { url: "https://github.com/o/r/pull/1", fromSession: "worker-1", toSession: "worker-2" } });
			vi.advanceTimersByTime(200);
			expect(scmCalls(client).sort()).toEqual(['["session-scm-summary","local","worker-1"]', '["session-scm-summary","local","worker-2"]']);
		} finally {
			vi.useRealTimers();
		}
	});

	it("still refreshes every PR summary and what is kept for an event that names no session", () => {
		vi.useFakeTimers();
		try {
			const client = fakeQueryClient();
			createEventTransport(client).connect();
			emitLocal("pr_updated", { projectId: "proj-1", payload: { url: "https://github.com/o/r/pull/1" } });
			vi.advanceTimersByTime(200);
			expect(scmCalls(client)).toEqual(['["session-scm-summary"]']);
			expect(keptCalls(client)).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("still refreshes every PR summary and what is kept when the stream reopens", () => {
		vi.useFakeTimers();
		try {
			const client = fakeQueryClient();
			createEventTransport(client).connect();
			cdcSources()[0].onopen?.();
			vi.advanceTimersByTime(200);
			expect(scmCalls(client)).toEqual(['["session-scm-summary"]']);
			expect(keptCalls(client)).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes only the named summary on the workspace schedule for id-only PR reports", async () => {
		vi.useFakeTimers();
		const client = fakeQueryClient();
		const disconnect = createEventTransport(client).connect();
		try {
			const update = (id: string) => emitLocal("session_updated", { projectId: "proj-1", sessionId: id, payload: { id } });
			update("worker-1");
			await vi.advanceTimersByTimeAsync(200);
			update("worker-2");
			await vi.advanceTimersByTimeAsync(200);
			update("worker-2");
			await vi.advanceTimersByTimeAsync(200);
			expect(scmCalls(client)).toEqual(['["session-scm-summary","local","worker-1"]']);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(scmCalls(client)).toEqual(['["session-scm-summary","local","worker-1"]', '["session-scm-summary","local","worker-2"]']);
			expect(keptCalls(client)).toBe(0);
		} finally {
			disconnect();
			vi.useRealTimers();
		}
	});

	it("refreshes the PR summary of the session that reported a PR", () => {
		vi.useFakeTimers();
		try {
			const client = fakeQueryClient();
			createEventTransport(client).connect();
			emitLocal("session_updated", { projectId: "proj-1", sessionId: "worker-1", payload: { id: "worker-1", reportedPR: "https://github.com/o/r/pull/5" } });
			vi.advanceTimersByTime(200);
			expect(scmCalls(client)).toEqual(['["session-scm-summary","local","worker-1"]']);
			expect(keptCalls(client)).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refreshes what is kept when a session leaves the list or a project leaves or returns, and PR summaries when a project leaves", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const kept = () => invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["kept-artifacts"]').length;
		const allSummaries = () => invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["session-scm-summary"]').length;
		const list = (projects: Array<[string, string[]]>) => projects.map(([id, sessions]) => ({ id, name: id, sessions: sessions.map((sessionId) => ({ id: sessionId })) }));
		// A key gets one refresh in flight and one queued catch-up; let each settle.
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
		client.setQueryData(["workspaces"], list([["p1", ["a", "b"]], ["p2", ["c"]]]));
		const disconnect = createEventTransport(client).connect();
		try {
			client.setQueryData(["workspaces"], list([["p1", ["a", "b", "d"]], ["p2", ["c"]]]));
			await settle();
			expect(kept()).toBe(0);
			client.setQueryData(["workspaces"], list([["p1", ["a", "d"]], ["p2", ["c"]]]));
			await settle();
			expect(kept()).toBe(1);
			expect(allSummaries()).toBe(0);
			client.setQueryData(["workspaces"], list([["p1", ["a", "d"]]]));
			await settle();
			expect(kept()).toBe(2);
			expect(allSummaries()).toBe(1);
			client.setQueryData(["workspaces"], list([["p1", ["a", "d"]], ["p2", ["c"]]]));
			await settle();
			expect(kept()).toBe(3);
			expect(allSummaries()).toBe(1);
		} finally {
			disconnect();
			client.clear();
		}
	});

	it("patches active conversation cache at 0ms on chat_delta and decouples conversation flush from global lastFlushAt", () => {
		vi.useFakeTimers();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const key = ["conversation", "chat-1"] as const;
		client.setQueryData(key, {
			pages: [{
				conversationId: "conv-1",
				sessionId: "chat-1",
				harness: "claude-code",
				mode: "chat",
				controller: { state: "busy" },
				turns: [{ id: "t1", state: "running", requestedAt: "2026-12-18T12:00:00Z" }],
				items: [{ kind: "message", id: "u1", turnId: "t1", sequence: 1, revision: 0, role: "user", origin: "human", text: "hi", streaming: false, createdAt: "2026-12-18T12:00:00Z" }],
				latestSequence: 1,
				oldestSequence: 1,
				hasMoreBefore: false,
				settings: {},
				activeBranchId: "b1",
				nativeForkAvailableAfterSequence: 0,
			}],
			pageParams: [undefined],
		});
		const observer = new InfiniteQueryObserver(client, {
			queryKey: key,
			queryFn: async () => ({}),
			initialPageParam: undefined as number | undefined,
			getNextPageParam: () => undefined,
			staleTime: Infinity,
			refetchOnMount: false,
		});
		const unsub = observer.subscribe(() => {});
		const disconnect = createEventTransport(client).connect();
		try {
			emitLocal("session_created", { sessionId: "chat-1", payload: { id: "chat-1" } });
			vi.advanceTimersByTime(10);
			cdcSources()[0].emit("chat_delta", JSON.stringify({
				sessionId: "chat-1",
				conversationId: "conv-1",
				branchId: "b1",
				turnId: "t1",
				messageId: "a1",
				sequence: 2,
				revision: 0,
				delta: "Hello",
				streaming: true,
				createdAt: "2026-12-18T12:00:01Z",
			}));
			const pageAfterDelta = (client.getQueryData(key) as { pages: Array<{ items: Array<{ id: string; text?: string; revision: number }> }> }).pages[0];
			expect(pageAfterDelta.items.at(-1)).toMatchObject({ id: "a1", text: "Hello", revision: 0 });

			invalidate.mockClear();
			emitLocal("session_updated", { sessionId: "chat-2", payload: { conversationId: "conv-2" } });
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["conversation", "chat-2"] }, { cancelRefetch: false });
		} finally {
			unsub();
			disconnect();
			client.clear();
			vi.useRealTimers();
		}
	});

	it("catches a closed orchestrator chat up as its events land, so it reopens current", async () => {
		vi.useFakeTimers();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["conversation", "orch-chat"] as const;
		client.setQueryData(["workspaces"], [{ id: "ao", name: "ao", sessions: [{ id: "orch-chat", kind: "orchestrator", mode: "chat" }] }]);
		client.setQueryData(key, {
			pages: [{
				conversationId: "conv-orch",
				sessionId: "orch-chat",
				harness: "claude-code",
				mode: "chat",
				controller: { state: "idle" },
				turns: [],
				items: [],
				latestSequence: 1,
				oldestSequence: 1,
				hasMoreBefore: false,
				settings: {},
				activeBranchId: "b1",
				nativeForkAvailableAfterSequence: 0,
			}],
			pageParams: [undefined],
		});
		remoteGetMock.mockResolvedValue({ data: {
			conversationId: "conv-orch", sessionId: "orch-chat", mode: "chat", controller: "idle",
			latestSequence: 3, messages: [], activities: [],
		} });
		const disconnect = createEventTransport(client).connect();
		try {
			emitLocal("session_updated", { sessionId: "orch-chat", payload: { conversationId: "conv-orch" } });
			await vi.advanceTimersByTimeAsync(200);
			expect(remoteGetMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", expect.objectContaining({ params: expect.objectContaining({ path: { sessionId: "orch-chat" } }) }));
			expect(client.getQueryState(key)?.isInvalidated).toBe(false);
			expect((client.getQueryData(key) as { pages: Array<{ latestSequence: number }> }).pages[0].latestSequence).toBe(3);
		} finally {
			disconnect();
			client.clear();
			vi.useRealTimers();
		}
	});

	it("marks a closed cached conversation stale once instead of repeatedly invalidating on bursts", async () => {
		vi.useFakeTimers();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = ["conversation", "bg-chat"] as const;
		client.setQueryData(key, {
			pages: [{
				conversationId: "conv-bg",
				sessionId: "bg-chat",
				harness: "claude-code",
				mode: "chat",
				controller: { state: "busy" },
				turns: [],
				items: [],
				latestSequence: 1,
				oldestSequence: 1,
				hasMoreBefore: false,
				settings: {},
				activeBranchId: "b1",
				nativeForkAvailableAfterSequence: 0,
			}],
			pageParams: [undefined],
		});
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const disconnect = createEventTransport(client).connect();
		try {
			const emitBg = () => emitLocal("session_updated", { sessionId: "bg-chat", payload: { conversationId: "conv-bg" } });
			emitBg();
			await vi.advanceTimersByTimeAsync(200);
			expect(invalidate).toHaveBeenCalledTimes(1);
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);

			for (let i = 0; i < 6; i += 1) {
				emitBg();
				await vi.advanceTimersByTimeAsync(200);
			}
			expect(invalidate).toHaveBeenCalledTimes(1);
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		} finally {
			disconnect();
			client.clear();
			vi.useRealTimers();
		}
	});
});
