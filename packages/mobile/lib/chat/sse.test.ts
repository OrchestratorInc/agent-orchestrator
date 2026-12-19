import { afterEach, describe, expect, it, vi } from "vitest";
import * as sse from "./sse";

const { parseSseFrame, takeSseFrames, createConversationEventRegistry, LISTENER_GRACE_MS } = sse;

describe("mobile conversation SSE", () => {
	it("keeps an incomplete tail while reading multiple LF frames", () => {
		const result = takeSseFrames("id: 1\ndata: {\"seq\":1}\n\nid: 2\ndata: {\"seq\":2}\n\nid: 3\nda");
		expect(result.frames).toHaveLength(2);
		expect(result.remainder).toBe("id: 3\nda");
	});

	it("accepts CRLF boundaries from proxies", () => {
		const result = takeSseFrames("id: 4\r\ndata: {\"seq\":4}\r\n\r\n");
		expect(result.frames).toEqual(["id: 4\r\ndata: {\"seq\":4}"]);
		expect(parseSseFrame(result.frames[0])?.seq).toBe(4);
	});

	it("uses the SSE id when old daemons omit seq and ignores malformed data", () => {
		expect(parseSseFrame('id: 9\ndata: {"projectId":"p","type":"session_updated"}')?.seq).toBe(9);
		expect(parseSseFrame("id: 10\ndata: nope")).toBeUndefined();
	});

	// The cursor only needs the `id:` line. Skipping JSON.parse for frames nobody is
	// subscribed to is what keeps a 200k-event replay off the JS thread's critical path.
	it("reads a frame's sequence without parsing its payload", () => {
		expect(sse.readSseFrameHead('id: 42\ndata: {"seq":42,"projectId":"p"}')).toEqual({ seq: 42 });
		expect(sse.readSseFrameHead("id: 43\r\ndata: nonsense-that-is-never-parsed").seq).toBe(43);
		expect(sse.readSseFrameHead("data: {}").seq).toBeUndefined();
	});

	it("reads a frame's event name, and an id that comes with no data", () => {
		expect(sse.readSseFrameHead('id: 7\r\nevent: chat_rows\r\ndata: {"v":1}')).toEqual({ seq: 7, event: "chat_rows" });
		expect(sse.readSseFrameHead('event: chat_rows_ready\ndata: {"v":1,"sessions":[]}')).toEqual({ event: "chat_rows_ready" });
		expect(sse.readSseFrameHead("id: 12")).toEqual({ seq: 12 });
		expect(sse.readSseFrameData('event: chat_rows\ndata: {"v":1}')).toEqual({ v: 1 });
		expect(sse.readSseFrameData("id: 12")).toBeUndefined();
		expect(sse.readSseFrameData("data: nope")).toBeUndefined();
	});
});

describe("conversation cursor persistence", () => {
	afterEach(() => vi.useRealTimers());

	it("persists only the newest cursor once per event burst", () => {
		vi.useFakeTimers();
		const persisted: number[] = [];
		const createPersister = (
			sse as unknown as {
				createCursorPersister?: (persist: (cursor: number) => void) => {
					update(cursor: number): void;
				};
			}
		).createCursorPersister;
		const persister = createPersister?.((cursor) => persisted.push(cursor));

		persister?.update(1);
		persister?.update(3);
		persister?.update(2);
		expect(persisted).toEqual([]);
		vi.advanceTimersByTime(500);
		expect(persisted).toEqual([3]);
	});

	it("flushes the newest pending cursor during cleanup", () => {
		vi.useFakeTimers();
		const persisted: number[] = [];
		const createPersister = (
			sse as unknown as {
				createCursorPersister?: (persist: (cursor: number) => void) => {
					update(cursor: number): void;
					flush(): void;
				};
			}
		).createCursorPersister;
		const persister = createPersister?.((cursor) => persisted.push(cursor));

		persister?.update(7);
		persister?.flush();
		vi.runAllTimers();
		expect(persisted).toEqual([7]);
	});

	// A large cold-start replay saturates the JS thread, and the 500ms debounce is a
	// macrotask — the very thing a saturated thread never gets to. Progress therefore
	// has to commit on event count too, or a replay that is interrupted (or crashes the
	// app) resumes from zero on the next launch and repeats forever.
	it("persists progress by event count while timers are starved", () => {
		vi.useFakeTimers();
		const persisted: number[] = [];
		const persister = sse.createCursorPersister((cursor) => { persisted.push(cursor); });

		for (let seq = 1; seq <= sse.CURSOR_PERSIST_EVENTS; seq++) persister.update(seq);

		// No timer has been advanced: the count alone must have committed.
		expect(persisted).toEqual([sse.CURSOR_PERSIST_EVENTS]);
	});

	it("replaces a higher persisted cursor when the daemon reports a reset", () => {
		vi.useFakeTimers();
		const persisted: number[] = [];
		const persister = sse.createCursorPersister((cursor) => { persisted.push(cursor); });

		persister.update(100);
		vi.advanceTimersByTime(500);
		persister.replace(0);
		persister.update(1);
		vi.advanceTimersByTime(500);

		expect(persisted).toEqual([100, 0, 1]);
	});
});

describe("conversation event subscriptions", () => {
	it("does not wake the same session ID on another host", () => {
		const registry = createConversationEventRegistry();
		const received: string[] = [];
		registry.subscribe("host-a", "same-session", () => received.push("a"));
		registry.subscribe("host-b", "same-session", () => received.push("b"));

		registry.publish("host-a", event("same-session", 1));
		expect(received).toEqual(["a"]);
		registry.publish("host-b", event("same-session", 2));
		expect(received).toEqual(["a", "b"]);
	});

	it("publishes an event only to listeners for its session", () => {
		const registry = createConversationEventRegistry();
		const received: string[] = [];
		registry.subscribe("host-a", "session-1", () => received.push("session-1"));
		registry.subscribe("host-a", "session-2", () => received.push("session-2"));

		registry.publish("host-a", event("session-2", 4));

		expect(received).toEqual(["session-2"]);
	});

	it("reports whether anything is listening, so the stream can skip parsing", () => {
		let now = 1_000_000;
		const registry = sse.createConversationEventRegistry(() => now);
		expect(registry.hasListeners("host-a")).toBe(false);

		const unsubscribe = registry.subscribe("host-a", "session-1", () => {});
		expect(registry.hasListeners("host-a")).toBe(true);
		expect(registry.hasListeners("host-b")).toBe(false);

		// Unsubscribing no longer flips this straight to false. A skipped payload
		// is unrecoverable, and a chat screen re-subscribing across a network
		// change would otherwise drop the events that arrive in the gap. It goes
		// false once the grace has passed with nothing listening.
		unsubscribe();
		expect(registry.hasListeners("host-a")).toBe(true);
		expect(registry.hasListeners("host-b")).toBe(false);

		now += sse.LISTENER_GRACE_MS + 1;
		expect(registry.hasListeners("host-a")).toBe(false);
	});

	it("stops publishing after a listener unsubscribes", () => {
		const registry = createConversationEventRegistry();
		const received: number[] = [];
		const unsubscribe = registry.subscribe("host-a", "session-1", (next) => received.push(next.seq));
		unsubscribe();

		registry.publish("host-a", event("session-1", 5));

		expect(received).toEqual([]);
	});
});

function event(sessionId: string, seq: number): sse.ConversationEvent {
	return {
		seq,
		projectId: "project-1",
		sessionId,
		type: "session_updated",
		payload: { conversationId: `conversation-${sessionId}` },
		createdAt: "2026-08-11T00:00:00Z",
	};
}

describe("registry listener grace", () => {
	// A payload skipped because nothing was listening is gone for good: the
	// cursor moves past it and the stream never resends it. That is fine for a
	// cold start with no chat open, but a chat screen re-subscribing — which is
	// exactly what a network change causes, as the config changes and effects
	// re-run — leaves a window where live events are dropped. The symptom is a
	// reply that never arrives until the screen is closed and reopened.
	it("still wants payloads briefly after the last listener goes", () => {
		let now = 1_000_000;
		const registry = createConversationEventRegistry(() => now);
		const off = registry.subscribe("host-a", "s1", () => {});
		off();

		expect(registry.hasListeners("host-a")).toBe(true);
	});

	it("stops wanting payloads once nothing has listened for a while", () => {
		let now = 1_000_000;
		const registry = createConversationEventRegistry(() => now);
		const off = registry.subscribe("host-a", "s1", () => {});
		off();
		now += LISTENER_GRACE_MS + 1;

		expect(registry.hasListeners("host-a")).toBe(false);
	});

	// A cold start where no chat has ever been opened must still skip the
	// backlog, which is what the optimisation is for.
	it("does not want payloads when nothing has ever subscribed", () => {
		const registry = createConversationEventRegistry(() => 1_000_000);
		expect(registry.hasListeners("host-a")).toBe(false);
	});

	it("wants payloads while a listener is active", () => {
		const registry = createConversationEventRegistry(() => 1_000_000);
		registry.subscribe("host-a", "s1", () => {});
		expect(registry.hasListeners("host-a")).toBe(true);
	});
});

describe("chats the stream follows", () => {
	const rowsFrame = (sessionId: string) => ({ v: 1, sessionId, mode: "rows" as const, from: 3 });

	it("follows open chats that take rows, and hands their frames only to those", () => {
		const registry = createConversationEventRegistry(() => 1_000_000);
		const frames: string[] = [];
		registry.subscribe("host-a", "s1", () => {}, (frame, prior) => frames.push(`s1:${frame.from}:${JSON.stringify(prior)}`));
		registry.subscribe("host-a", "s2", () => {});
		registry.subscribe("host-b", "s3", () => {}, () => frames.push("s3"));

		expect(registry.followed("host-a")).toEqual(["s1"]);
		expect(registry.followed("host-b")).toEqual(["s3"]);
		registry.publishRows("host-a", rowsFrame("s1"), { controller: "busy" });
		registry.publishRows("host-a", rowsFrame("s2"), undefined);
		expect(frames).toEqual(['s1:3:{"controller":"busy"}']);
	});

	// A review chat reads its worker's notices, which a followed chat goes without.
	it("leaves a session on notices while any of its listeners takes no rows", () => {
		const registry = createConversationEventRegistry(() => 1_000_000);
		registry.subscribe("host-a", "worker", () => {}, () => {});
		const offReview = registry.subscribe("host-a", "worker", () => {});
		expect(registry.followed("host-a")).toEqual([]);
		offReview();
		expect(registry.followed("host-a")).toEqual(["worker"]);
	});

	it("keeps a closed chat followed for the grace, then lets it go", () => {
		let now = 1_000_000;
		const registry = createConversationEventRegistry(() => now);
		const off = registry.subscribe("host-a", "s1", () => {}, () => {});
		registry.subscribe("host-a", "s2", () => {}, () => {});
		off();
		expect(registry.followed("host-a")).toEqual(["s2", "s1"]);
		now += sse.CHAT_ROWS_FOLLOW_GRACE_MS;
		expect(registry.followed("host-a")).toEqual(["s2"]);
	});

	it("follows no more chats than the daemon does", () => {
		const registry = createConversationEventRegistry(() => 1_000_000);
		for (let index = 0; index < sse.CHAT_ROWS_MAX_SESSIONS + 2; index++) registry.subscribe("host-a", `s${index}`, () => {}, () => {});
		expect(registry.followed("host-a")).toHaveLength(sse.CHAT_ROWS_MAX_SESSIONS);
	});

	it("tells a watcher when a host's listeners change", () => {
		const registry = createConversationEventRegistry(() => 1_000_000);
		let changes = 0;
		const unwatch = registry.watch("host-a", () => changes++);
		const off = registry.subscribe("host-a", "s1", () => {}, () => {});
		registry.subscribe("host-b", "s1", () => {});
		off();
		off();
		expect(changes).toBe(2);
		unwatch();
		registry.subscribe("host-a", "s2", () => {});
		expect(changes).toBe(2);
	});

	it("records which chats the current stream pushes", () => {
		const registry = createConversationEventRegistry(() => 1_000_000);
		expect(registry.isPushed("host-a", "s1")).toBe(false);
		registry.setPushed("host-a", new Set(["s1"]));
		expect(registry.isPushed("host-a", "s1")).toBe(true);
		expect(registry.isPushed("host-a", "s2")).toBe(false);
		expect(registry.isPushed("host-b", "s1")).toBe(false);
		registry.setPushed("host-a", undefined);
		expect(registry.isPushed("host-a", "s1")).toBe(false);
	});
});
