import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../../types/conversation";
import { daemonTurnIds, shownWakeItems, userTurnIds } from "./background-turns";

const lead = (turnId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage => ({
	kind: "message", id: `${turnId}-lead`, turnId, sequence: 1, revision: 0, role: "user", origin: "automation",
	streaming: false, createdAt: "2026-12-20T00:00:00Z", text: "Check in on the workers.", ...extra,
});

describe("daemonTurnIds", () => {
	it("counts a turn the app opened, but not a new orchestrator's kickoff, whose replies are its hello", () => {
		const turns = daemonTurnIds([lead("wake"), lead("hello", { clientMessageId: "orchestrator-greeting:qa-engineer-2" })]);
		expect(turns.has("wake")).toBe(true);
		expect(turns.has("hello")).toBe(false);
	});
});

describe("shownWakeItems", () => {
	it("keeps a wake turn whole once the user's own annotation is steered into it", () => {
		const steer = {
			kind: "activity" as const, id: "steer", turnId: "wake", sequence: 2, revision: 0, activityKind: "system" as const, status: "completed" as const, summary: "Steered", createdAt: "2026-12-20T00:01:00Z",
			detail: { event: "steer" as const, text: "Make this button blue.", origin: "automation", authoredByUser: true },
		};
		const items = [lead("wake"), steer];
		expect(shownWakeItems(items, undefined, daemonTurnIds(items))).toBe(items);
		const sent = [lead("sent"), { ...steer, turnId: "sent", detail: { ...steer.detail, senderSessionId: "worker-1" } }];
		expect(shownWakeItems(sent, undefined, daemonTurnIds(sent))).toBe(sent);
	});
});

describe("userTurnIds", () => {
	it("counts a turn whose prompt is on an older page as the user's, from the daemon's record", () => {
		expect([...userTurnIds([], [{ id: "long", hasHumanPrompt: true }, { id: "wake", hasHumanPrompt: false }])]).toEqual(["long"]);
	});
});
