// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpSideChat, CloudCpSideChatEvent, CloudCpSubagent } from "./cloud-cp/types";
import { CLOUD_SIDE_CHAT_MAX_ATTACHMENTS, cloudAttachmentIdOf, cloudSide, cloudSideChatBackend, cloudSubagentSession, cloudSubagentSide, foldSideChatEvents, type CloudSideChatClient } from "./cloud-side-chats";
import { unloadedSubagents } from "../components/chat/subagent-team";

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
			event("side_chat.approval_requested", { sideTurnId: "t1", requestId: "r1", summary: "Run tests?", decisions: [{ id: "allow", label: "Allow", kind: "allow_once" }] }),
			event("side_chat.assistant_delta", { sideTurnId: "t1", itemId: "i1", text: "lists files." }),
			event("side_chat.user_message", { sideTurnId: "t2", text: "And then?", clientMessageId: "c2" }),
		]);
		expect(snapshot.side.openingTurnId).toBe("t1");
		expect(snapshot.side.hasWork).toBe(true);
		expect(snapshot.turns.map((turn) => [turn.id, turn.state])).toEqual([["t1", "running"], ["t2", "queued"]]);
		expect(snapshot.turns[0].text).toBe("What does this do?");
		expect(snapshot.turns[0].references).toEqual([expect.objectContaining({ selection: "selected", comment: "this", id: "a1", order: 1, messageId: "m1", revision: 2 })]);
		const assistant = snapshot.messages.find((message) => message.role === "assistant");
		expect(assistant).toMatchObject({ text: "It lists files.", streaming: true, turnId: "t1" });
		const command = snapshot.activities.find((activity) => activity.kind === "command");
		expect(command).toMatchObject({ status: "completed", detail: expect.objectContaining({ output: "a\nb\n" }) });
		expect(snapshot.activities.some((activity) => activity.summary === "usage")).toBe(false);
		expect(snapshot.activities.find((activity) => activity.kind === "approval")).toMatchObject({ status: "pending", requestId: "r1", decisions: [{ id: "allow", label: "Allow", kind: "allow_once" }] });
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

	it("lists a session's subagents where a backend is given them, and reads one by its own id", async () => {
		const subagent: CloudCpSubagent = {
			id: "sub-1", sessionId: "session-1", name: "Audit", agent: "codex", model: "gpt-5.5", state: "working",
			startedByAgent: true, createdAt: "2026-12-09T10:00:00Z", updatedAt: "2026-12-09T10:01:00Z",
		};
		const cp = client();
		const backend = cloudSideChatBackend({ client: cp, orgId: "org", toMessage, listSides: async () => [cloudSubagentSide(subagent)] });
		expect((await backend.list("session-1")).data?.sides).toEqual([expect.objectContaining({ id: "sub-1", label: "Audit", state: "ready", hasWork: true })]);
		expect(cp.listSideChats).not.toHaveBeenCalled();
		expect((await backend.snapshot("session-1", "sub-1")).data?.snapshot.side.label).toBe("Audit");
		expect(cloudSubagentSide({ ...subagent, ended: true }).state).toBe("closed");

		const states = (["working", "needs_input", "done", "stopped", "failed", "paused"] as CloudCpSubagent["state"][]).map((state) => {
			const [ref] = unloadedSubagents([], new Map(), new Map([["sub-1", cloudSubagentSession({ ...subagent, state })]]));
			return ref.launch.status === "cancelled" ? "stopped" : ref.steps.find((step) => step.id.endsWith(":run"))?.status;
		});
		expect(states).toEqual(["running", "pending", "completed", "stopped", "stopped", "stopped"]);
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
	});
});

it("reads the attachment id out of a staged Cloud file's reference", () => {
	expect(cloudAttachmentIdOf("ao-cloud-attachment:6f1c/report%20final.pdf")).toBe("6f1c");
	expect(cloudAttachmentIdOf("/tmp/local/file.png")).toBeUndefined();
});
