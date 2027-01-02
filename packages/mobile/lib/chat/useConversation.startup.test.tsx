import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";
import type { ConversationEvent } from "./sse";

// An orchestrator starts with no opening prompt, so no turn changes and no
// event names its conversation. The daemon's only news that the agent is up is
// the session row's own update (provisionState turning ready). A chat that
// waited for a conversation event stayed on "Starting the agent…" until it was
// left and reopened.
const fixture = vi.hoisted(() => ({
	request: vi.fn(),
	listener: undefined as ((event: ConversationEvent) => void) | undefined,
	controller: "connecting",
}));
vi.mock("../api", () => ({ apiRequest: fixture.request, ApiError: class extends Error {}, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
vi.mock("../config", () => ({ machineIdentity: (cfg: { hostId?: string }) => `host.${cfg.hostId}`, authHeaders: () => ({}), httpBase: () => "http://qa-host" }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async () => null,
	setItem: async () => {},
	removeItem: async () => {},
} }));
vi.mock("./conversationEvents", () => ({
	subscribeConversationEvents: (_cfg: unknown, _sessionId: string, listener: (event: ConversationEvent) => void) => {
		fixture.listener = listener;
		return () => { fixture.listener = undefined; };
	},
	// A daemon that pushes no rows: every chat reads itself.
	conversationRowsPushed: () => false,
}));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
vi.mock("./savedConversations", () => ({ conversationSaver: { schedule: () => {}, flush: async () => {} }, loadSavedConversation: async () => null }));
import { useMobileConversation, type MobileConversation } from "./useConversation";

const lan = { hostId: "a", host: "192.168.1.20" } as ServerConfig;
let renderer: ReactTestRenderer | undefined;
let latest: MobileConversation | undefined;
function Harness({ reviewId }: { reviewId?: string }) {
	latest = useMobileConversation(lan, "host.a", "orch-1", reviewId ? { reviewId, eventSessionId: "orch-1" } : undefined);
	return null;
}
const conversationRequests = () => fixture.request.mock.calls.filter(([, path]) => /\/conversation(\?|$)/.test(String(path))).length;
let seq = 0;
const emit = (payload: ConversationEvent["payload"], type = "session_updated") =>
	fixture.listener?.({ seq: ++seq, projectId: "p", sessionId: "orch-1", type, payload, createdAt: "" });
// What the daemon sends when provisioning finishes: the session row, no conversation.
const sessionRow = { id: "orch-1", activity: "idle", isTerminated: false, mode: "chat", provisionState: "ready" };

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const afterRefresh = async () => {
	await act(async () => { vi.advanceTimersByTime(1_000); });
	await settle();
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.listener = undefined;
	fixture.controller = "connecting";
	latest = undefined;
	seq = 0;
	fixture.request.mockReset().mockImplementation(async (_cfg: unknown, path: string) => ({
		json: async () => /reviews?\//.test(String(path))
			? ({ controller: fixture.controller, capabilities: [], messages: [], conversationId: "rc" })
			: ({ controller: fixture.controller, capabilities: [], messages: [], conversationId: "c" }),
	}));
});
afterEach(async () => {
	if (renderer) await act(async () => renderer!.unmount());
	renderer = undefined;
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("leaves \"connecting\" when the session reports the agent started", async () => {
	await act(async () => { renderer = create(<Harness />); });
	await settle();
	expect(latest?.snapshot?.controller.state).toBe("connecting");

	fixture.controller = "ready";
	await act(async () => { emit(sessionRow); });
	await afterRefresh();

	expect(latest?.snapshot?.controller.state).toBe("ready");
});

it("re-reads a starting chat on an id-only session update too", async () => {
	await act(async () => { renderer = create(<Harness />); });
	await settle();
	const opened = conversationRequests();

	fixture.controller = "ready";
	await act(async () => { emit({ id: "orch-1" }); });
	await afterRefresh();

	expect(conversationRequests()).toBe(opened + 1);
	expect(latest?.snapshot?.controller.state).toBe("ready");
});

it("does not re-read a ready chat for an id-only session update", async () => {
	fixture.controller = "ready";
	await act(async () => { renderer = create(<Harness />); });
	await settle();
	const opened = conversationRequests();

	await act(async () => { emit({ id: "orch-1" }); });
	await afterRefresh();

	expect(conversationRequests()).toBe(opened);
});

it("leaves session updates to the session's own chat, not its reviewer's", async () => {
	await act(async () => { renderer = create(<Harness reviewId="r1" />); });
	await settle();
	const opened = conversationRequests();

	await act(async () => { emit(sessionRow); });
	await afterRefresh();

	expect(conversationRequests()).toBe(opened);
});
