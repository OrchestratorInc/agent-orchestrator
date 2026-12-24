import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../../types/conversation";
import { daemonTurnIds } from "./background-turns";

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
