import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api", () => ({ apiRequest: vi.fn(), ApiError: class extends Error { status = 0; }, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
vi.mock("../config", () => ({ authHeaders: () => ({}), httpBase: () => "http://host" }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
import { fetch as expoFetch } from "expo/fetch";
import { streamGlobalConversationEvents, type ConversationRowsStreamOptions } from "./api";
import type { ConversationRowsFrame } from "./chatRows";
import type { ConversationEvent } from "./sse";
import type { ServerConfig } from "../config";

const config = {} as ServerConfig;

function stream(...frames: string[]) {
	vi.mocked(expoFetch).mockResolvedValue(new Response(frames.join("")) as unknown as Awaited<ReturnType<typeof expoFetch>>);
}
const notice = (seq: number, sessionId: string) =>
	`id: ${seq}\nevent: session_updated\ndata: {"seq":${seq},"projectId":"p","sessionId":"${sessionId}","type":"session_updated","payload":{"conversationId":"c-${sessionId}"},"createdAt":""}\n\n`;
const ready = (sessions: string[]) => `event: chat_rows_ready\ndata: ${JSON.stringify({ v: 1, sessions, pageSize: 50 })}\n\n`;
const rows = (frame: Partial<ConversationRowsFrame>, id?: number) =>
	`${id ? `id: ${id}\n` : ""}event: chat_rows\ndata: ${JSON.stringify({ v: 1, mode: "rows", from: 3, ...frame })}\n\n`;

function collect(sessions: string[] = ["s1"]) {
	const events: ConversationEvent[] = [];
	const frames: ConversationRowsFrame[] = [];
	const readies: string[][] = [];
	const advanced: number[] = [];
	const chatRows: ConversationRowsStreamOptions = { sessions, pageSize: 50, onReady: (accepted) => readies.push(accepted), onFrame: (frame) => frames.push(frame) };
	const run = () => streamGlobalConversationEvents(config, 10, new AbortController().signal, (event) => events.push(event), undefined, {
		chatRows,
		onCursorAdvance: (seq) => advanced.push(seq),
	});
	return { events, frames, readies, advanced, run };
}

describe("a stream that asks for pushed chat rows", () => {
	beforeEach(() => vi.mocked(expoFetch).mockReset());

	it("asks for the chats it follows, with the app's live page size and no output limit", async () => {
		stream();
		await collect(["s1", "s2"]).run();
		const url = new URL(String(vi.mocked(expoFetch).mock.calls[0]![0]));
		expect(url.pathname).toBe("/api/v1/events");
		expect(Object.fromEntries(url.searchParams)).toEqual({ after: "10", chatRows: "1", chatPageSize: "50", chatSessions: "s1,s2" });
	});

	it("opts in even with no chat open, and asks as before when not opting in", async () => {
		stream();
		await collect([]).run();
		expect(String(vi.mocked(expoFetch).mock.calls[0]![0])).toBe("http://host/api/v1/events?after=10&chatRows=1&chatPageSize=50");
		await streamGlobalConversationEvents(config, 10, new AbortController().signal, () => {});
		expect(String(vi.mocked(expoFetch).mock.calls[1]![0])).toBe("http://host/api/v1/events?after=10");
	});

	it("delivers the frames of the chats the ready frame accepted, and moves the cursor by their ids", async () => {
		stream(ready(["s1"]), rows({ sessionId: "s1" }), rows({ sessionId: "s2" }), rows({ sessionId: "s1", set: { controller: "ready" } }, 14), notice(15, "s3"));
		const result = collect(["s1", "s2"]);
		const cursor = await result.run();
		expect(result.readies).toEqual([["s1"]]);
		expect(result.frames.map((frame) => frame.sessionId)).toEqual(["s1", "s1"]);
		expect(result.frames[1]!.set).toEqual({ controller: "ready" });
		expect(result.events.map((event) => event.seq)).toEqual([15]);
		expect(result.advanced).toEqual([14]);
		expect(cursor).toBe(15);
	});

	it("takes a ready frame only as the stream's first", async () => {
		stream(notice(11, "s1"), ready(["s1"]), rows({ sessionId: "s1" }));
		const result = collect();
		await result.run();
		expect(result.readies).toEqual([]);
		expect(result.frames).toEqual([]);
		expect(result.events.map((event) => event.seq)).toEqual([11]);
	});

	it("never delivers frames on a stream from a daemon that does not push rows", async () => {
		stream(notice(11, "s1"), rows({ sessionId: "s1" }), notice(12, "s1"));
		const result = collect();
		const cursor = await result.run();
		expect(result.frames).toEqual([]);
		expect(result.events.map((event) => event.seq)).toEqual([11, 12]);
		expect(cursor).toBe(12);
	});

	it("puts a chat back on notices after an error frame", async () => {
		stream(ready(["s1"]), rows({ sessionId: "s1", mode: "error", code: "CONVERSATION_READ_FAILED" }), rows({ sessionId: "s1" }));
		const result = collect();
		await result.run();
		expect(result.frames.map((frame) => frame.mode)).toEqual(["error"]);
	});

	it("moves the cursor on an id that comes with no data", async () => {
		stream(ready(["s1"]), "id: 13\n\n");
		const result = collect();
		const cursor = await result.run();
		expect(result.events).toEqual([]);
		expect(result.advanced).toEqual([13]);
		expect(cursor).toBe(13);
	});

	it("handles the stream's own frames even while nothing reads notices", async () => {
		stream(ready(["s1"]), rows({ sessionId: "s1" }, 12), notice(13, "s1"));
		const result = collect();
		const frames: string[] = [];
		const cursor = await streamGlobalConversationEvents(config, 10, new AbortController().signal, () => { throw new Error("parsed"); }, undefined, {
			wantsPayload: () => false,
			chatRows: { sessions: ["s1"], pageSize: 50, onReady: () => frames.push("ready"), onFrame: (frame) => frames.push(frame.sessionId) },
			onCursorAdvance: (seq) => result.advanced.push(seq),
		});
		expect(frames).toEqual(["ready", "s1"]);
		expect(result.advanced).toEqual([12, 13]);
		expect(cursor).toBe(13);
	});
});
