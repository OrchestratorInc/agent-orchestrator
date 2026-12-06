import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("../config", () => ({ machineIdentity: () => "host-a", isConfigured: () => true, DEFAULT_CONFIG: {} }));
vi.mock("./api", () => ({ CHAT_INITIAL_PAGE_SIZE: 50, streamGlobalConversationEvents: vi.fn() }));

import type { ServerConfig } from "../config";
import type { ConversationRowsStreamOptions, ConversationStreamOptions } from "./api";
import type { ConversationRowsFrame } from "./chatRows";
import { CHAT_ROWS_REOPEN_DEBOUNCE_MS, startConversationEventTransport } from "./conversationEvents";
import { CHAT_ROWS_FOLLOW_GRACE_MS, createConversationEventRegistry, type ConversationEventRegistry } from "./sse";

type OpenStream = {
	after: number;
	sessions: string[];
	rows: ConversationRowsStreamOptions;
	options: ConversationStreamOptions;
	aborted: boolean;
	end(): void;
};

describe("the conversation event transport", () => {
	let registry: ConversationEventRegistry;
	let streams: OpenStream[];
	let stop: () => void;
	const cfg = {} as ServerConfig;

	const start = async (storedCursor = "40") => {
		stop = startConversationEventTransport(cfg, {
			registry,
			readCursor: async () => storedCursor,
			writeCursor: () => {},
			stream: (_cfg, after, signal, _onEvent, _onReset, options) => new Promise<number>((resolve, reject) => {
				const open: OpenStream = { after, sessions: [...options!.chatRows!.sessions], rows: options!.chatRows!, options: options!, aborted: false, end: () => resolve(after) };
				signal.addEventListener("abort", () => {
					open.aborted = true;
					reject(new Error("aborted"));
				});
				streams.push(open);
			}),
		});
		await vi.advanceTimersByTimeAsync(0);
	};
	const frame = (fields: Partial<ConversationRowsFrame>): ConversationRowsFrame => ({ v: 1, sessionId: "s1", mode: "rows", from: 3, ...fields });

	beforeEach(() => {
		vi.useFakeTimers();
		registry = createConversationEventRegistry(() => Date.now());
		streams = [];
	});
	afterEach(() => {
		stop?.();
		vi.useRealTimers();
	});

	it("follows the open chats and asks for the live page size", async () => {
		registry.subscribe("host-a", "s1", () => {}, () => {});
		registry.subscribe("host-a", "review-worker", () => {});
		await start();
		expect(streams).toHaveLength(1);
		expect(streams[0]).toMatchObject({ after: 40, sessions: ["s1"], rows: { pageSize: 50 } });
	});

	it("reopens to follow a chat that opened, once settled, resuming after the last event", async () => {
		await start();
		streams[0]!.rows.onReady([]);
		streams[0]!.options.onCursorAdvance!(57);
		registry.subscribe("host-a", "s1", () => {}, () => {});
		registry.subscribe("host-a", "s2", () => {}, () => {});
		await vi.advanceTimersByTimeAsync(CHAT_ROWS_REOPEN_DEBOUNCE_MS - 1);
		expect(streams).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(streams[0]!.aborted).toBe(true);
		expect(streams).toHaveLength(2);
		expect(streams[1]).toMatchObject({ after: 57, sessions: ["s1", "s2"] });
	});

	it("keeps a closed chat followed for the grace, then reopens without it", async () => {
		const off = registry.subscribe("host-a", "s1", () => {}, () => {});
		await start();
		streams[0]!.rows.onReady(["s1"]);
		off();
		await vi.advanceTimersByTimeAsync(CHAT_ROWS_REOPEN_DEBOUNCE_MS);
		expect(streams).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(CHAT_ROWS_FOLLOW_GRACE_MS + CHAT_ROWS_REOPEN_DEBOUNCE_MS);
		expect(streams).toHaveLength(2);
		expect(streams[1]!.sessions).toEqual([]);
	});

	it("never reopens a stream whose daemon does not push rows", async () => {
		await start();
		registry.subscribe("host-a", "s1", () => {}, () => {});
		await vi.advanceTimersByTimeAsync(CHAT_ROWS_REOPEN_DEBOUNCE_MS * 4);
		expect(streams).toHaveLength(1);
		expect(registry.isPushed("host-a", "s1")).toBe(false);
	});

	it("hands each frame to the chat with the page fields before it, and records what the stream pushes", async () => {
		const received: Array<[string, unknown]> = [];
		registry.subscribe("host-a", "s1", () => {}, (next, prior) => received.push([next.mode, prior]));
		await start();
		streams[0]!.rows.onReady(["s1"]);
		expect(registry.isPushed("host-a", "s1")).toBe(true);
		streams[0]!.rows.onFrame(frame({ mode: "sync", set: { controller: "busy", title: "T" } }));
		streams[0]!.rows.onFrame(frame({ set: { controller: "ready" }, unset: ["title"] }));
		streams[0]!.rows.onFrame(frame({ mode: "error", code: "CONVERSATION_READ_FAILED" }));
		streams[0]!.rows.onFrame(frame({ mode: "sync", set: { controller: "busy" } }));
		expect(received).toEqual([
			["sync", undefined],
			["rows", { controller: "busy", title: "T" }],
			["error", { controller: "ready" }],
			["sync", undefined],
		]);
		expect(registry.isPushed("host-a", "s1")).toBe(false);
	});

	it("forgets what a stream pushed once it ends, and starts the next one over", async () => {
		const received: unknown[] = [];
		registry.subscribe("host-a", "s1", () => {}, (_next, prior) => received.push(prior));
		await start();
		streams[0]!.rows.onReady(["s1"]);
		streams[0]!.rows.onFrame(frame({ mode: "sync", set: { controller: "busy" } }));
		streams[0]!.end();
		await vi.advanceTimersByTimeAsync(0);
		expect(registry.isPushed("host-a", "s1")).toBe(false);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(streams).toHaveLength(2);
		streams[1]!.rows.onFrame(frame({}));
		expect(received).toEqual([undefined, undefined]);
	});
});
