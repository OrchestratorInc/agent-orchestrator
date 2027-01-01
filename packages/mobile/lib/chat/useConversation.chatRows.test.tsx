import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";
import type { ConversationRowsFrame } from "./chatRows";
import type { ConversationEvent, ConversationRowsListener } from "./sse";
import type { MobileConversation } from "./useConversation";

// A chat the stream follows gets its changed rows pushed down the stream and
// applies them to its pages, where it used to read the conversation again after
// every notice.
const fixture = vi.hoisted(() => ({
	request: vi.fn(),
	listener: undefined as ((event: ConversationEvent) => void) | undefined,
	onRows: undefined as ConversationRowsListener | undefined,
	subscribed: false,
	pushed: false,
}));
vi.mock("../api", () => ({ apiRequest: fixture.request, ApiError: class extends Error {}, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
vi.mock("../config", () => ({ machineIdentity: (cfg: { hostId?: string }) => `host.${cfg.hostId}`, authHeaders: () => ({}), httpBase: () => "http://qa-host" }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} } }));
vi.mock("./conversationEvents", () => ({
	subscribeConversationEvents: (_cfg: unknown, _sessionId: string, listener: (event: ConversationEvent) => void, onRows?: ConversationRowsListener) => {
		fixture.listener = listener;
		fixture.onRows = onRows;
		fixture.subscribed = true;
		return () => {
			fixture.listener = undefined;
			fixture.onRows = undefined;
		};
	},
	conversationRowsPushed: () => fixture.pushed,
}));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
vi.mock("./savedConversations", () => ({ conversationSaver: { schedule: () => {}, flush: async () => {} }, loadSavedConversation: vi.fn(async () => null) }));
import { useMobileConversation } from "./useConversation";
import { loadSavedConversation } from "./savedConversations";
import { toSnapshot, type WireSnapshot } from "./wire";

const cfg = { hostId: "a", host: "192.168.1.20" } as ServerConfig;
const envelope = {
	conversationId: "c1", sessionId: "s1", harness: "codex", mode: "chat", controller: "busy", latestSequence: 3, activeBranchId: "b1",
	nativeForkAvailableAfterSequence: 0, settings: {}, capabilities: [], hasMoreBefore: false, oldestSequence: 1,
};
const turn = (state: string) => ({ id: "t1", state, requestedAt: "2026-11-03T00:00:01Z" });
const message = (id: string, sequence: number, text: string, revision = 1, streaming = false) =>
	({ id, turnId: "t1", sequence, revision, role: id.startsWith("u") ? "user" : "assistant", origin: id.startsWith("u") ? "human" : "provider", text, streaming, createdAt: "" });
const page = { ...envelope, turns: [turn("running")], messages: [message("u1", 1, "hi"), message("r1", 2, "Hel", 1, true)], activities: [] };
// The sync a daemon sends for that page: the floor is 0, below the running turn.
const sync: ConversationRowsFrame = {
	v: 1, sessionId: "s1", mode: "sync", from: 0,
	set: { conversationId: "c1", sessionId: "s1", harness: "codex", mode: "chat", controller: "busy", latestSequence: 3, activeBranchId: "b1", nativeForkAvailableAfterSequence: 0, settings: {}, capabilities: [] },
	messages: page.messages as never, activities: [], turns: page.turns as never,
};

let renderer: ReactTestRenderer | undefined;
let shown: MobileConversation | undefined;
// Each test opens its own chat: the pages of one opened before stay cached in memory.
let sessionId = "";
let opened = 0;
function Harness({ reviewId }: { reviewId?: string }) {
	shown = useMobileConversation(cfg, "host.a", sessionId, reviewId ? { reviewId, eventSessionId: sessionId } : undefined);
	return null;
}
const reads = () => fixture.request.mock.calls.filter(([, path]) => /\/conversation(\?|$)/.test(String(path))).length;
// What the screen shows: a reply whose streaming text alone grew renders from liveReplies.
const text = (id: string) => {
	const item = shown?.snapshot?.items.find((candidate) => candidate.id === id);
	if (item?.kind !== "message") return undefined;
	const live = shown?.liveReplies.get(id);
	return live && live.revision > item.revision ? live.text : item.text;
};
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const push = (frame: ConversationRowsFrame, prior: Record<string, unknown> | undefined) => act(async () => { fixture.onRows?.(frame, prior); });

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	Object.assign(fixture, { listener: undefined, onRows: undefined, subscribed: false, pushed: false });
	sessionId = `s${++opened}`;
	fixture.request.mockReset().mockImplementation(async () => ({ json: async () => page }));
});
afterEach(async () => {
	if (renderer) await act(async () => renderer!.unmount());
	renderer = undefined;
	shown = undefined;
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function open() {
	await act(async () => { renderer = create(<Harness />); });
	await settle();
	expect(reads()).toBe(1);
	expect(text("r1")).toBe("Hel");
}

it("applies pushed rows to the chat without reading it again", async () => {
	await open();
	fixture.pushed = true;
	await push(sync, undefined);
	await push({ v: 1, sessionId: "s1", mode: "rows", from: 0, messages: [message("r1", 2, "Hello", 2, true)] as never, set: { latestSequence: 3 } }, sync.set);
	await push({
		v: 1, sessionId: "s1", mode: "rows", from: 0, messages: [message("r1", 2, "Hello there", 3)] as never, turns: [turn("completed")] as never, set: { controller: "ready" },
		rowsDigest: "2-" + "0".repeat(16),
	}, { ...sync.set, latestSequence: 3 });
	// The last frame's digest does not match the rows: it is applied, then read.
	expect(text("r1")).toBe("Hello there");
	expect(shown?.snapshot?.controller.state).toBe("ready");
	await act(async () => { vi.advanceTimersByTime(1_000); });
	await settle();
	expect(reads()).toBe(2);
});

it("reads nothing for a frame it applies, and reads for a notice only when the chat is not pushed", async () => {
	await open();
	fixture.pushed = true;
	await push(sync, undefined);
	await push({ v: 1, sessionId: "s1", mode: "rows", from: 0, messages: [message("r1", 2, "Hello", 2, true)] as never }, sync.set);
	await act(async () => { fixture.listener?.({ seq: 1, projectId: "p", sessionId: "s1", type: "session_updated", payload: { conversationId: "c1" }, createdAt: "" }); });
	await act(async () => { vi.advanceTimersByTime(1_000); });
	await settle();
	expect(text("r1")).toBe("Hello");
	expect(reads()).toBe(1);

	fixture.pushed = false;
	await act(async () => { fixture.listener?.({ seq: 2, projectId: "p", sessionId: "s1", type: "session_updated", payload: { conversationId: "c1" }, createdAt: "" }); });
	await act(async () => { vi.advanceTimersByTime(1_000); });
	await settle();
	expect(reads()).toBe(2);
});

it("holds a frame that arrives while a read runs, and applies it once the read lands", async () => {
	let land: (() => void) | undefined;
	fixture.request.mockImplementation(() => new Promise((resolve) => { land = () => resolve({ json: async () => page }); }));
	await act(async () => { renderer = create(<Harness />); });
	expect(fixture.subscribed).toBe(true);
	await push(sync, undefined);
	await push({ v: 1, sessionId: "s1", mode: "rows", from: 0, messages: [message("r1", 2, "Hello", 2, true)] as never }, sync.set);
	expect(shown?.snapshot).toBeUndefined();
	await act(async () => { land?.(); });
	await settle();
	expect(text("r1")).toBe("Hello");
	await act(async () => { vi.advanceTimersByTime(1_000); });
	expect(reads()).toBe(1);
});

it("reads the chat once the daemon stops following it, or for a frame it cannot build on", async () => {
	await open();
	await push({ v: 1, sessionId: "s1", mode: "error", code: "CONVERSATION_READ_FAILED" }, undefined);
	await act(async () => { vi.advanceTimersByTime(1_000); });
	await settle();
	expect(reads()).toBe(2);

	await push({ v: 1, sessionId: "s1", mode: "rows", from: 0, messages: [message("r1", 2, "Hello", 2, true)] as never }, undefined);
	await act(async () => { vi.advanceTimersByTime(1_000); });
	await settle();
	expect(reads()).toBe(3);
	expect(text("r1")).toBe("Hel");
});

it("does not take pushed rows for a review chat, which reads its own page", async () => {
	await act(async () => { renderer = create(<Harness reviewId="r-1" />); });
	await settle();
	expect(fixture.subscribed).toBe(true);
	expect(fixture.onRows).toBeUndefined();
});

it("reads the chat when a pushed frame finds nothing loaded after the first read failed", async () => {
	fixture.request.mockImplementation(async (_cfg: unknown, path: string) => {
		if (reads() === 1 && /\/conversation(\?|$)/.test(String(path))) throw new Error("unreachable");
		return { json: async () => page };
	});
	await act(async () => { renderer = create(<Harness />); });
	await settle();
	expect(shown?.snapshot).toBeUndefined();
	fixture.pushed = true;
	await push(sync, undefined);
	await act(async () => { vi.advanceTimersByTime(1_000); });
	await settle();
	expect(reads()).toBe(2);
	expect(text("r1")).toBe("Hel");
});

it("applies a frame pushed just after a read hands over the frames it held", async () => {
	let stuck = 0;
	for (let delay = 1; delay <= 12; delay++) {
		if (renderer) await act(async () => renderer!.unmount());
		renderer = undefined;
		sessionId = `gap${delay}-${++opened}`;
		fixture.request.mockReset().mockImplementation(async () => ({ json: async () => page }));
		await act(async () => { renderer = create(<Harness />); });
		await settle();
		fixture.pushed = true;
		await push(sync, undefined);
		let release!: () => void;
		fixture.request.mockImplementation(async () => {
			await new Promise<void>((resolve) => { release = resolve; });
			return { json: async () => page };
		});
		await push({ v: 1, sessionId: "s1", mode: "rows", from: 0, rowsDigest: "9-0000000000000000" }, sync.set);
		await act(async () => { vi.advanceTimersByTime(1_000); });
		await settle();
		await act(async () => {
			release();
			let chain = Promise.resolve();
			for (let i = 0; i < delay; i++) chain = chain.then(() => undefined);
			await chain.then(() => fixture.onRows?.({ v: 1, sessionId: "s1", mode: "rows", from: 0, messages: [message("r1", 2, "Hello there", 5)] as never }, sync.set));
			for (let i = 0; i < 20; i++) await Promise.resolve();
		});
		if (text("r1") !== "Hello there") stuck++;
	}
	expect(stuck).toBe(0);
});

it("applies pushed replies even if the saved read finishes after the live one", async () => {
	let finish!: () => void;
	vi.mocked(loadSavedConversation).mockImplementationOnce(() => new Promise((resolve) => {
		finish = () => resolve(toSnapshot({ ...page, controller: "ready", messages: [] } as unknown as WireSnapshot));
	}));
	await open();
	await act(async () => { finish(); });
	expect(shown?.saved).toBe(false);
	expect(text("r1")).toBe("Hel");
	await push(sync, undefined);
	await push({ v: 1, sessionId: "s1", mode: "rows", from: 0, messages: [message("r1", 2, "Hello", 2, true)] as never }, sync.set);
	expect(text("r1")).toBe("Hello");
	await act(async () => { vi.advanceTimersByTime(1_000); });
	expect(reads()).toBe(1);
});
