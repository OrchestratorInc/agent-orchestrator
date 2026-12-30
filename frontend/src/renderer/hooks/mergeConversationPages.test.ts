import { describe, expect, it } from "vitest";
import { chatFixtureEmpty } from "../lib/chat-fixture";
import type { ConversationActivity, ConversationMessage, ConversationSnapshot } from "../types/conversation";
import { mergeConversationPages, mergeRemoteConversationTail } from "./useConversation";

describe("mergeConversationPages", () => {
	it("keeps every page's batched deliveries, the live page winning a repeat", () => {
		const live = { ...chatFixtureEmpty, batchedDeliveries: [{ turnId: "t2", deliveredWithTurnId: "lead-2" }, { turnId: "t1", deliveredWithTurnId: "lead-1", steerActivityId: "steer-new" }] };
		const older = { ...chatFixtureEmpty, batchedDeliveries: [{ turnId: "t0", deliveredWithTurnId: "lead-0" }, { turnId: "t1", deliveredWithTurnId: "lead-1" }] };
		const merged = mergeConversationPages([live, older]);
		expect(merged?.batchedDeliveries?.map((delivery) => delivery.turnId).sort()).toEqual(["t0", "t1", "t2"]);
		expect(merged?.batchedDeliveries?.find((delivery) => delivery.turnId === "t1")?.steerActivityId).toBe("steer-new");
	});

	it("updates a turn that spans two pages when it finishes after a text delta", () => {
		const turn = { id: "t", state: "running" as const, requestedAt: "2026-12-01T10:00:00Z" };
		const older = { ...chatFixtureEmpty, turns: [turn] };
		const live = { ...chatFixtureEmpty, turns: [turn] };
		const first = mergeConversationPages([live, older]);
		expect(mergeConversationPages([{ ...live }, older])?.turns).toBe(first?.turns);
		const completed = { ...turn, state: "completed" as const };
		expect(mergeConversationPages([{ ...live, turns: [completed] }, older])?.turns).toEqual([completed]);
	});

	it("preserves unchanged active-turn item and turn references in mergeRemoteConversationTail", () => {
		const settledUser: ConversationMessage = {
			kind: "message",
			id: "m-old",
			turnId: "t0",
			sequence: 1,
			revision: 1,
			role: "user",
			origin: "human",
			text: "older prompt",
			content: [],
			streaming: false,
			createdAt: "2026-12-01T10:00:00Z",
		};
		const liveStep: ConversationActivity = {
			kind: "activity",
			id: "a-live-1",
			turnId: "t1",
			sequence: 2,
			revision: 2,
			activityKind: "file_change",
			status: "completed",
			summary: "Edited app.ts",
			detail: {
				files: [{ path: "src/app.ts", status: "modified", additions: 4, deletions: 1 }],
			},
			createdAt: "2026-12-01T10:01:00Z",
		};
		const streamingReply: ConversationMessage = {
			kind: "message",
			id: "m-live",
			turnId: "t1",
			sequence: 3,
			revision: 1,
			role: "assistant",
			origin: "provider",
			text: "Hello",
			content: [],
			streaming: true,
			createdAt: "2026-12-01T10:01:05Z",
		};
		const t1 = {
			id: "t1",
			state: "running" as const,
			requestedAt: "2026-12-01T10:01:00Z",
			plan: { explanation: "step 1", steps: [{ text: "run tests", status: "in_progress" as const }] },
		};
		const prior: ConversationSnapshot = {
			...chatFixtureEmpty,
			turns: [{ id: "t0", state: "completed", requestedAt: "2026-12-01T10:00:00Z" }, t1],
			items: [settledUser, liveStep, streamingReply],
			oldestSequence: 1,
			latestSequence: 3,
			hasMoreBefore: false,
		};
		const tail: ConversationSnapshot = {
			...chatFixtureEmpty,
			turns: [{
				...t1,
				plan: { explanation: "step 1", steps: [{ text: "run tests", status: "in_progress" as const }] },
			}],
			items: [
				{
					...liveStep,
					detail: {
						files: [{ path: "src/app.ts", status: "modified", additions: 4, deletions: 1 }],
					},
				},
				{ ...streamingReply, revision: 2, text: "Hello world" },
			],
			oldestSequence: 2,
			latestSequence: 3,
			hasMoreBefore: false,
		};

		const merged = mergeRemoteConversationTail(prior, tail, 1);
		expect(merged).toBeDefined();
		expect(merged?.items[0]).toBe(settledUser);
		expect(merged?.items[1]).toBe(liveStep);
		expect(merged?.items[2]?.kind === "message" && merged.items[2].text).toBe("Hello world");
		expect(merged?.turns[1]).toBe(t1);
	});
});
