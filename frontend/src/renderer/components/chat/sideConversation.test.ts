// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { components } from "../../../api/schema";
import { sideConversationSnapshot, sideMainSettings, sideQueue } from "./sideConversation";

type SideSnapshot = components["schemas"]["SideSnapshot"];

const side = {
	id: "side-1",
	sessionId: "session",
	mainConversationId: "main",
	state: "ready",
	contextMode: "native",
	label: "Side chat",
	hasWork: false,
	model: "gpt",
	effort: "high",
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
} as SideSnapshot["side"];

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const turn = (id: string, state: string, second: number, extra: object = {}) =>
	({ id, sideId: side.id, clientMessageId: id, text: id, state, createdAt: at(second), ...extra }) as SideSnapshot["turns"][number];
const message = (id: string, turnId: string, role: string, text: string, second: number, sequence: number) =>
	({ id, sideId: side.id, turnId, role, text, revision: 1, sequence, streaming: false, createdAt: at(second), updatedAt: at(second) }) as SideSnapshot["messages"][number];

describe("sideConversationSnapshot", () => {
	it("keeps the opening question in the timeline and later queued questions in the dock", () => {
		const conversation = sideConversationSnapshot({ side: { ...side, state: "opening", openingTurnId: "first" }, hasMore: false,
			turns: [turn("first", "queued", 1), turn("next", "queued", 2)],
			messages: [message("first-user", "first", "user", "opening", 1, 1), message("next-user", "next", "user", "later", 2, 2)], activities: [] });
		expect(conversation.turns.map(turn => turn.id)).toEqual(["first"]);
		expect(conversation.items).toMatchObject([{ id: "first-user", clientMessageId: "first" }]);
		expect(conversation.controller.state).toBe("connecting");
	});
	it("leaves queued turns to the queue dock, like the main chat", () => {
		const conversation = sideConversationSnapshot({
			side,
			hasMore: false,
			turns: [turn("done", "running", 1), turn("waiting", "queued", 3)],
			messages: [
				message("done-user", "done", "user", "first", 1, 1),
				message("done-answer", "done", "assistant", "answer", 2, 2),
				message("waiting-user", "waiting", "user", "later", 3, 3),
			],
			activities: [],
		});
		expect(conversation.turns.map((entry) => entry.id)).toEqual(["done"]);
		expect(conversation.items.map((item) => item.id)).toEqual(["done-user", "done-answer"]);
	});

	it("shows a message sent to an idle side chat in the conversation, and queues only what waits behind it", () => {
		const idle = { side, hasMore: false, activities: [], turns: [turn("done", "completed", 1), turn("next", "queued", 3), turn("later", "queued", 4)],
			messages: [message("next-user", "next", "user", "now", 3, 2), message("later-user", "later", "user", "then", 4, 3)] } as SideSnapshot;
		const conversation = sideConversationSnapshot(idle);
		expect(conversation.items.map((item) => item.id)).toEqual(["next-user"]);
		expect(conversation.turns.at(-1)).toMatchObject({ id: "next", state: "running", unclaimed: true });
		expect(conversation.controller.state).toBe("busy");
	});

	it("keeps the queue behind a failed turn only where that turn can be retried", () => {
		const failed = { side, hasMore: false, activities: [], messages: [], turns: [turn("bad", "failed", 1, { errorMessage: "rate limited" }), turn("next", "queued", 2)] } as SideSnapshot;
		expect(sideQueue(failed, true)).toEqual({ next: undefined, busy: true });
		expect(sideQueue(failed, false).next?.id).toBe("next");
		const stopped = { ...failed, turns: [turn("bad", "failed", 1, { errorMessage: "Stopped." }), turn("next", "queued", 2)] } as SideSnapshot;
		expect(sideQueue(stopped, true).next?.id).toBe("next");
		expect(sideQueue({ ...failed, turns: [turn("done", "completed", 1)] }, true)).toEqual({ next: undefined, busy: false });
	});

	it("merges older pages in time order and keeps the newest copy of a message", () => {
		const older: SideSnapshot = {
			side,
			hasMore: false,
			turns: [turn("t1", "completed", 1)],
			messages: [message("m1", "t1", "assistant", "Answer 1", 1, 1)],
			activities: [],
		};
		const latest: SideSnapshot = {
			side,
			hasMore: true,
			turns: [turn("t2", "completed", 2)],
			messages: [message("m2", "t2", "assistant", "Updated answer 2", 2, 2)],
			activities: [{ id: "a2", sideId: side.id, turnId: "t2", kind: "command", status: "completed", summary: "ls", createdAt: at(2) }],
		};
		const conversation = sideConversationSnapshot(latest, [older]);
		// Same timestamp: the tool call sorts before the answer it led to.
		expect(conversation.items.map((item) => item.id)).toEqual(["m1", "a2", "m2"]);
		// Sequences increase in merged order, and same-millisecond entries stay distinct.
		const sequences = conversation.items.map((item) => item.sequence);
		expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
		expect(new Set(sequences).size).toBe(3);
		expect(conversation.hasMoreBefore).toBe(false);
		expect(conversation.items[2]).toMatchObject({ text: "Updated answer 2" });
	});

	it("shows a side command's streamed output without the stored detail's truncation mark", () => {
		const conversation = sideConversationSnapshot({
			side,
			hasMore: false,
			turns: [turn("t1", "completed", 1)],
			messages: [],
			activities: [{
				id: "a1", sideId: side.id, turnId: "t1", kind: "command", status: "completed", summary: "yes",
				text: "every line the command printed\n",
				detail: { command: "yes", output: "only the tail", outputTruncated: true },
				createdAt: at(1),
			}],
		});
		const activity = conversation.items.find((item) => item.id === "a1");
		expect(activity).toMatchObject({ detail: { command: "yes", output: "every line the command printed\n" } });
		expect(activity?.kind === "activity" && activity.detail?.outputTruncated).toBeFalsy();
	});

	it("keeps an item's sequence when older pages load, so turns do not remount", () => {
		const latest: SideSnapshot = {
			side,
			hasMore: true,
			turns: [turn("t2", "completed", 2)],
			messages: [message("m2", "t2", "assistant", "Answer 2", 2, 2)],
			activities: [],
		};
		const older: SideSnapshot = {
			side,
			hasMore: false,
			turns: [turn("t1", "completed", 1)],
			messages: [message("m1", "t1", "assistant", "Answer 1", 1, 1)],
			activities: [],
		};
		const before = sideConversationSnapshot(latest).items.find((item) => item.id === "m2")?.sequence;
		const after = sideConversationSnapshot(latest, [older]).items.find((item) => item.id === "m2")?.sequence;
		expect(after).toBe(before);
	});

	it("keeps a retried side turn retryable when its retry fails too", () => {
		// The side store re-runs the same turn and records itself as the source.
		const conversation = sideConversationSnapshot({
			side,
			hasMore: false,
			turns: [turn("again", "failed", 1, { retryOfTurnId: "again", errorMessage: "rate limited" })],
			messages: [],
			activities: [],
		});
		expect(conversation.turns[0]?.retryOfTurnId).toBeUndefined();
		expect(conversation.turns[0]?.providerTurnId).toBe("again");
	});

	it("keeps failed side turns retryable and reports a running side as busy", () => {
		const conversation = sideConversationSnapshot({
			side,
			hasMore: false,
			turns: [turn("stopped", "failed", 1, { errorMessage: "Stopped." }), turn("live", "running", 2)],
			messages: [],
			activities: [],
		});
		expect(conversation.turns[0]).toMatchObject({ state: "failed", errorMessage: "Stopped.", providerTurnId: "stopped" });
		expect(conversation.turns[1]?.providerTurnId).toBeUndefined();
		expect(conversation.controller.state).toBe("busy");
		expect(conversation.settings).toEqual({ model: "gpt", reasoningEffort: "high" });
	});

	it("carries a user turn's references as excerpt content", () => {
		const conversation = sideConversationSnapshot({
			side,
			hasMore: false,
			turns: [turn("t1", "completed", 1, { references: [{ conversationId: "main", messageId: "source", revision: 3, selection: "quoted" }] })],
			messages: [message("u1", "t1", "user", "why?", 1, 1)],
			activities: [],
		});
		expect(conversation.items[0]).toMatchObject({
			role: "user",
			content: [{ type: "excerpt", text: "quoted", sourceConversationId: "main", sourceMessageId: "source", sourceRevision: 3 }],
		});
	});
});

describe("sideMainSettings", () => {
	const option = (id: string, category: string, currentValue: string) => ({ id, name: id, category, type: "select" as const, currentValue, choices: [] });

	it("takes a pick the provider's options already hold over the saved settings", () => {
		const saved = { model: "old", reasoningEffort: "low" };
		expect(sideMainSettings(saved, [option("model", "model", "new"), option("effort", "thought_level", "high")])).toEqual({ model: "new", reasoningEffort: "high" });
		expect(sideMainSettings(saved, [option("model", "model", "new")])).toEqual({ model: "new", reasoningEffort: undefined });
		expect(sideMainSettings(saved, [option("mode", "mode", "plan")])).toBe(saved);
	});
});
