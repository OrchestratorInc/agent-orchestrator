// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpSideChatEventsOptions } from "./cloud-cp/client";
import type { CloudCpSideChat, CloudCpSideChatEvent } from "./cloud-cp/types";
import { CLOUD_SIDE_CHAT_MAX_ATTACHMENTS, cloudAttachmentIdOf, cloudSide, cloudSideChatBackend, foldSideChatEvents, type CloudSideChatClient, type CloudSideChatsHeld } from "./cloud-side-chats";

const sideChat: CloudCpSideChat = {
	id: "side-1", sessionId: "session-1", label: "Side chat 1", manualLabel: false, state: "ready", contextMode: "reconstructed",
	hasWork: false, createdAt: "2026-12-09T10:00:00Z", updatedAt: "2026-12-09T10:00:00Z",
};

let sequence = 0;
const event = (type: string, payload: Record<string, unknown>): CloudCpSideChatEvent => ({
	sessionId: "session-1", sequence: ++sequence, type, payload: { sideChatId: "side-1", ...payload }, createdAt: `2026-12-09T10:00:${String(sequence).padStart(2, "0")}Z`,
});

function client(overrides: Partial<CloudSideChatClient> = {}): CloudSideChatClient {
	return {
		listSideChats: vi.fn(async () => ({ sideChats: [sideChat] })),
		createSideChat: vi.fn(async () => ({ sideChat })),
		updateSideChat: vi.fn(async () => ({ sideChat })),
		closeSideChat: vi.fn(async () => undefined),
		listSideChatEvents: vi.fn(async () => ({ events: [], hasMore: false, nextAfter: 0 })),
		sendSideChatMessage: vi.fn(async () => ({ turn: { id: "turn-1", sideChatId: "side-1", clientMessageId: "client-1", state: "queued", createdAt: "2026-12-09T10:00:00Z" }, event: event("side_chat.user_message", {}) })),
		interruptSideChat: vi.fn(async () => undefined),
		cancelSideChatTurn: vi.fn(async () => undefined),
		decideSideChatApproval: vi.fn(async () => undefined),
		...overrides,
	};
}

describe("foldSideChatEvents", () => {
	it("folds a side chat's events into its turns, messages, steps and approvals", () => {
		sequence = 0;
		const snapshot = foldSideChatEvents(cloudSide(sideChat), [
			event("side_chat.user_message", { sideTurnId: "t1", text: "agent text with quotes", displayText: "What does this do?", clientMessageId: "c1",
				content: [{ type: "excerpt", text: "selected", comment: "this", annotationId: "a1", annotationOrder: 1, sourceMessageId: "m1", sourceRevision: 2 }] }),
			event("side_chat.turn_started", { sideTurnId: "t1" }),
			event("side_chat.assistant_delta", { sideTurnId: "t1", itemId: "i1", text: "It " }),
			event("side_chat.activity", { sideTurnId: "t1", activity: { id: "cmd", kind: "command", status: "running", summary: "ls", detail: { outputDelta: "a\n" } } }),
			event("side_chat.activity", { sideTurnId: "t1", activity: { id: "cmd", kind: "command", status: "completed", summary: "ls", detail: { outputDelta: "b\n" } } }),
			event("side_chat.activity", { sideTurnId: "t1", activity: { id: "u", kind: "usage", detail: {} } }),
			event("side_chat.approval_requested", { sideTurnId: "t1", requestId: "r1", summary: "Run tests?", toolKind: "switch_mode", input: { plan: "1. Run tests" }, decisions: [{ id: "allow", label: "Allow", kind: "allow_once" }] }),
			event("side_chat.assistant_delta", { sideTurnId: "t1", itemId: "i1", text: "lists files." }),
			event("side_chat.user_message", { sideTurnId: "t2", text: "And then?", clientMessageId: "c2" }),
		]);
		expect(snapshot.side.openingTurnId).toBe("t1");
		// The Timeline hides a queued opening message without it.
		expect(snapshot.side.openingStartedAt).toBe(snapshot.turns[0].createdAt);
		expect(snapshot.side.hasWork).toBe(true);
		expect(snapshot.turns.map((turn) => [turn.id, turn.state])).toEqual([["t1", "running"], ["t2", "queued"]]);
		expect(snapshot.turns[0].text).toBe("What does this do?");
		expect(snapshot.turns[0].references).toEqual([expect.objectContaining({ selection: "selected", comment: "this", id: "a1", order: 1, messageId: "m1", revision: 2 })]);
		const assistant = snapshot.messages.find((message) => message.role === "assistant");
		expect(assistant).toMatchObject({ text: "It lists files.", streaming: true, turnId: "t1" });
		const command = snapshot.activities.find((activity) => activity.kind === "command");
		expect(command).toMatchObject({ status: "completed", detail: expect.objectContaining({ output: "a\nb\n" }) });
		expect(snapshot.activities.some((activity) => activity.summary === "usage")).toBe(false);
		expect(snapshot.activities.find((activity) => activity.kind === "approval")).toMatchObject({ status: "pending", requestId: "r1", detail: { toolKind: "switch_mode", input: { plan: "1. Run tests" } }, decisions: [{ id: "allow", label: "Allow", kind: "allow_once" }] });
	});

	it.each(["draft", "opening"])("stops calling a side chat %s once its first turn starts", (state) => {
		sequence = 0;
		const listed = { ...cloudSide(sideChat), state };
		const sent = event("side_chat.user_message", { sideTurnId: "t1", text: "Hi", clientMessageId: "c1" });
		expect(foldSideChatEvents(listed, [sent]).side.state).toBe(state);
		expect(foldSideChatEvents(listed, [sent, event("side_chat.turn_started", { sideTurnId: "t1" })]).side.state).toBe("ready");
	});

	it("says which queued turn waits for another side chat, until it starts", () => {
		sequence = 0;
		const sent = [event("side_chat.user_message", { sideTurnId: "t1", text: "Why?" }), event("side_chat.turn_waiting", { sideTurnId: "t1", reason: "running_limit", limit: 3 })];
		expect(foldSideChatEvents(cloudSide(sideChat), sent).waitingTurnId).toBe("t1");
		expect(foldSideChatEvents(cloudSide(sideChat), [...sent, event("side_chat.turn_started", { sideTurnId: "t1" })]).waitingTurnId).toBeUndefined();
	});

	it("ends turns as completed, stopped, dropped or failed, and settles what they left open", () => {
		sequence = 0;
		const snapshot = foldSideChatEvents(cloudSide(sideChat), [
			event("side_chat.user_message", { sideTurnId: "t1", text: "one" }),
			event("side_chat.turn_started", { sideTurnId: "t1" }),
			event("side_chat.approval_requested", { sideTurnId: "t1", requestId: "r1", decisions: [] }),
			event("side_chat.assistant_delta", { sideTurnId: "t1", text: "partial" }),
			event("side_chat.turn_interrupted", { sideTurnId: "t1" }),
			event("side_chat.user_message", { sideTurnId: "t2", text: "two" }),
			event("side_chat.turn_interrupted", { sideTurnId: "t2", reason: "cancelled" }),
			event("side_chat.user_message", { sideTurnId: "t3", text: "three" }),
			event("side_chat.turn_started", { sideTurnId: "t3" }),
			event("side_chat.turn_aborted", { sideTurnId: "t3", error: "The worker stopped." }),
			event("side_chat.user_message", { sideTurnId: "t4", text: "four" }),
			event("side_chat.turn_started", { sideTurnId: "t4" }),
			event("side_chat.approval_requested", { sideTurnId: "t4", requestId: "r4", decisions: [] }),
			event("side_chat.approval_decided", { sideTurnId: "t4", requestId: "r4", decision: "allow" }),
			event("side_chat.turn_completed", { sideTurnId: "t4" }),
			event("side_chat.state", { state: "ready", contextMode: "reconstructed", rebuilt: true }),
		]);
		expect(snapshot.turns.map((turn) => turn.state)).toEqual(["interrupted", "cancelled", "failed", "completed"]);
		expect(snapshot.turns[2].errorMessage).toBe("The worker stopped.");
		expect(snapshot.side.hasWork).toBe(false);
		expect(snapshot.messages.find((message) => message.role === "assistant")?.streaming).toBe(false);
		expect(snapshot.activities.filter((activity) => activity.kind === "approval").map((activity) => activity.status)).toEqual(["completed", "completed"]);
	});
});

describe("cloudSideChatBackend", () => {
	const toMessage = vi.fn((request: { text: string }) => ({ text: `agent: ${request.text}` }));

	it("sends the Cloud message built from the side composer's request, keyed by its client message id", async () => {
		const cp = client();
		const backend = cloudSideChatBackend({ client: cp, orgId: "org", toMessage });
		const result = await backend.send("session-1", "side-1", { text: "hello", clientMessageId: "client-1" });
		expect(cp.sendSideChatMessage).toHaveBeenCalledWith("org", "session-1", "side-1", { text: "agent: hello" }, { idempotencyKey: "client-1" });
		expect(result.data?.turn).toMatchObject({ id: "turn-1", clientMessageId: "client-1" });
	});

	it("refuses a message carrying more files than the Cloud contract allows, before calling the control plane", async () => {
		const cp = client();
		const tooMany = Array.from({ length: CLOUD_SIDE_CHAT_MAX_ATTACHMENTS + 1 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
		const backend = cloudSideChatBackend({ client: cp, orgId: "org", toMessage: (request) => ({ text: request.text, attachmentIds: tooMany }) });
		expect(backend.maxAttachments).toBe(CLOUD_SIDE_CHAT_MAX_ATTACHMENTS);
		const result = await backend.send("session-1", "side-1", { text: "hello", clientMessageId: "client-1" });
		expect((result.error as Error).message).toBe("A side chat message can carry up to 10 files.");
		expect(cp.sendSideChatMessage).not.toHaveBeenCalled();
	});

	it("fails a durable draft save that only reached memory, and keeps ordinary saves for this launch", async () => {
		const full = { getItem: vi.fn(() => null), setItem: vi.fn(() => { throw new DOMException("full", "QuotaExceededError"); }), removeItem: vi.fn() };
		const backend = cloudSideChatBackend({ client: client(), orgId: "org", toMessage, storage: full });
		expect((await backend.saveDraft("session-1", "side-1", "draft")).error).toBeUndefined();
		expect((await backend.readDraft("session-1", "side-1")).data?.contentJson).toBe("draft");
		const receipt = await backend.saveDraft("session-1", "side-1", "receipt", undefined, true);
		expect((receipt.error as Error).message).toBe("Could not save this question on this device, so it was not sent. Try again.");
		const memoryOnly = cloudSideChatBackend({ client: client(), orgId: "org", toMessage });
		expect((await memoryOnly.saveDraft("session-1", "side-1", "receipt", undefined, true)).error).toBeDefined();
		const kept = cloudSideChatBackend({ client: client(), orgId: "org", toMessage, storage: { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() } });
		expect((await kept.saveDraft("session-1", "side-1", "receipt", undefined, true)).error).toBeUndefined();
	});

	it("reads only the events after the last one it holds", async () => {
		sequence = 0;
		const first = [event("side_chat.user_message", { sideTurnId: "t1", text: "one" })];
		const second = [event("side_chat.turn_started", { sideTurnId: "t1" })];
		const listSideChatEvents = vi.fn()
			.mockResolvedValueOnce({ events: first, hasMore: false, nextAfter: 1 })
			.mockResolvedValueOnce({ events: second, hasMore: false, nextAfter: 2 });
		const backend = cloudSideChatBackend({ client: client({ listSideChatEvents }), orgId: "org", toMessage });
		await backend.list("session-1");
		await backend.snapshot("session-1", "side-1");
		const { data } = await backend.snapshot("session-1", "side-1");
		expect(listSideChatEvents.mock.calls.map((call) => call[3])).toEqual([{ after: 0, limit: 500 }, { after: 1, limit: 500 }]);
		expect(data?.snapshot.turns[0].state).toBe("running");
		expect(data?.snapshot.side.label).toBe("Side chat 1");
	});

	it("keeps a session's side chats for the next backend, which reads only newer events, and drops closed ones", async () => {
		sequence = 0;
		const first = event("side_chat.user_message", { sideTurnId: "t1", text: "Hi", clientMessageId: "c1" });
		const second = { ...sideChat, id: "side-2" };
		const cp = client({
			listSideChats: vi.fn(async () => ({ sideChats: [sideChat, second] })),
			listSideChatEvents: vi.fn(async (_org, _session, sideId) => sideId === "side-1"
				? { events: [first], hasMore: false, nextAfter: 1 } : Promise.reject(new Error("offline"))),
		});
		const sessions = new Map<string, CloudSideChatsHeld>();
		const held = (id: string) => sessions.get(id) ?? sessions.set(id, { sides: [], events: new Map(), closed: new Set() }).get(id)!;
		const open = () => cloudSideChatBackend({ client: cp, orgId: "org-1", toMessage: () => ({ text: "" }), held });
		const backend = open();
		expect(backend.kept!("session-1")).toBeUndefined();
		const { data } = await backend.list("session-1");
		await backend.snapshot("session-1", "side-1");
		await backend.snapshot("session-1", "side-2");
		backend.keep!("session-1", data!.sides, "side-1");

		const next = open();
		const kept = next.kept!("session-1")!;
		expect(kept.sides.map((side) => side.id)).toEqual(["side-1", "side-2"]);
		expect(kept.activeId).toBe("side-1");
		expect(kept.snapshots.map((snapshot) => [snapshot.side.id, snapshot.messages.map((message) => message.text)])).toEqual([["side-1", ["Hi"]]]);
		expect(next.kept!("session-2")).toBeUndefined();
		await next.snapshot("session-1", "side-1");
		expect(cp.listSideChatEvents).toHaveBeenLastCalledWith("org-1", "session-1", "side-1", { after: 1, limit: 500 });

		await next.requestClose({ sessionId: "session-1", sideId: "side-1", requestId: "r1", epoch: "e", expectedVersion: 0 });
		next.keep!("session-1", kept.sides, "side-1");
		expect(open().kept!("session-1")!.sides.map((side) => side.id)).toEqual(["side-2"]);
		// Another view that restored it before the close was confirmed still lists it.
		backend.keep!("session-1", kept.sides, "side-1");
		expect(open().kept!("session-1")!.sides.map((side) => side.id)).toEqual(["side-2"]);
		expect(held("session-1").events.has("side-1")).toBe(false);
	});

	it("reports a close the control plane confirmed, or one already gone, as closed", async () => {
		for (const closeSideChat of [vi.fn(async () => undefined), vi.fn(async () => { throw new CloudCpError("gone", { status: 404 }); })]) {
			const backend = cloudSideChatBackend({ client: client({ closeSideChat }), orgId: "org", toMessage });
			const seen: string[] = [];
			backend.onCloseStateChanged((state) => seen.push(state.sides[0]?.status ?? ""));
			const before = await backend.closeState("session-1");
			const state = await backend.requestClose({ sessionId: "session-1", sideId: "side-1", requestId: "close-1", epoch: before.epoch, expectedVersion: 0 });
			expect(state.sides).toEqual([expect.objectContaining({ id: "side-1", status: "closed", operationId: "close-1", version: 2 })]);
			expect(seen).toEqual(["closing", "closed"]);
		}
	});

	it("keeps a side chat open when the control plane refuses to close it", async () => {
		const backend = cloudSideChatBackend({ client: client({ closeSideChat: vi.fn(async () => { throw new CloudCpError("busy", { status: 503, code: "WORKER_UNAVAILABLE" }); }) }), orgId: "org", toMessage });
		const state = await backend.requestClose({ sessionId: "session-1", sideId: "side-1", requestId: "close-1", epoch: "e", expectedVersion: 0 });
		expect(state.sides[0]).toMatchObject({ status: "rejected_open", error: { code: "WORKER_UNAVAILABLE" } });
	});

	it("keeps drafts in the given store and drops them when the side chat closes", async () => {
		const store = new Map<string, string>();
		const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value), removeItem: (key: string) => void store.delete(key) };
		const backend = cloudSideChatBackend({ client: client(), orgId: "org", toMessage, storage });
		await backend.saveDraft("session-1", "side-1", "{\"text\":\"hi\"}");
		const reopened = cloudSideChatBackend({ client: client(), orgId: "org", toMessage, storage });
		expect((await reopened.readDraft("session-1", "side-1")).data?.contentJson).toBe("{\"text\":\"hi\"}");
		await reopened.requestClose({ sessionId: "session-1", sideId: "side-1", requestId: "r", epoch: "e", expectedVersion: 0 });
		expect(store.size).toBe(0);
	});

	it("turns a refused request into the error and status the side chat UI reads", async () => {
		const backend = cloudSideChatBackend({ client: client({ createSideChat: vi.fn(async () => { throw new CloudCpError("limit", { status: 409, code: "SIDE_CHAT_LIMIT" }); }) }), orgId: "org", toMessage });
		const result = await backend.create("session-1", { idempotencyKey: "k", forceNew: true });
		expect(result.response?.status).toBe(409);
		expect(result.error).toBeInstanceOf(CloudCpError);
		expect((result.error as Error).message).toContain("Delete one you no longer need");
	});

	it("shows a pick at once, over a list read before it", async () => {
		const picked = { ...sideChat, model: "picked", effort: "high", updatedAt: "2026-12-09T10:05:00Z" };
		const backend = cloudSideChatBackend({ client: client({ updateSideChat: vi.fn(async () => ({ sideChat: picked })) }), orgId: "org", toMessage });
		await backend.list("session-1");
		await backend.settings("session-1", "side-1", "picked", "high");
		await backend.list("session-1");
		expect((await backend.snapshot("session-1", "side-1")).data?.snapshot.side).toMatchObject({ model: "picked", effort: "high" });
	});

	it("follows the side chat live: each pushed event shows without another read", async () => {
		sequence = 0;
		let stream!: CloudCpSideChatEventsOptions;
		const first = event("side_chat.user_message", { sideTurnId: "t1", text: "Why?" });
		const listSideChatEvents = vi.fn(async () => ({ events: [first], hasMore: false, nextAfter: 1 }));
		const subscribeSideChatEvents = vi.fn((_org: string, _session: string, _side: string, options: CloudCpSideChatEventsOptions) => { stream = options; options.onOpen?.(); return new Promise<void>(() => undefined); });
		const backend = cloudSideChatBackend({ client: client({ listSideChatEvents, subscribeSideChatEvents }), orgId: "org", toMessage });
		const onChange = vi.fn();
		const reading = backend.snapshot("session-1", "side-1");
		const watch = backend.watch("session-1", "side-1", undefined, onChange)!;
		await reading;
		await vi.waitFor(() => expect(subscribeSideChatEvents).toHaveBeenCalledOnce());
		expect(stream.after).toBe(1);
		expect(watch.live).toBe(true);
		stream.onEvent(event("side_chat.turn_started", { sideTurnId: "t1" }));
		stream.onEvent(event("side_chat.assistant_delta", { sideTurnId: "t1", text: "Because" }));
		await Promise.resolve();
		expect(onChange).toHaveBeenCalledOnce();
		const { data } = await backend.snapshot("session-1", "side-1");
		expect(data?.snapshot.messages.map((message) => message.text)).toEqual(["Why?", "Because"]);
		expect(listSideChatEvents).toHaveBeenCalledOnce();
		watch.close();
		expect(stream.signal?.aborted).toBe(true);
	});

	it("polls as before when the control plane cannot stream", async () => {
		vi.useFakeTimers();
		try {
			const subscribeSideChatEvents = vi.fn(async (_org: string, _session: string, _side: string, options: CloudCpSideChatEventsOptions) => options.onOpen?.());
			const backend = cloudSideChatBackend({ client: client({ subscribeSideChatEvents }), orgId: "org", toMessage });
			const watch = backend.watch("session-1", "side-1", undefined, vi.fn())!;
			await vi.advanceTimersByTimeAsync(0);
			expect(watch.live).toBe(false);
			expect(backend.pollMs(false)).toBe(1000);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(subscribeSideChatEvents.mock.calls.length).toBeLessThan(7);
			watch.close();
			expect(cloudSideChatBackend({ client: client(), orgId: "org", toMessage }).watch("session-1", "side-1", undefined, vi.fn())).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
});

it("reads the attachment id out of a staged Cloud file's reference", () => {
	expect(cloudAttachmentIdOf("ao-cloud-attachment:6f1c/report%20final.pdf")).toBe("6f1c");
	expect(cloudAttachmentIdOf("/tmp/local/file.png")).toBeUndefined();
});
