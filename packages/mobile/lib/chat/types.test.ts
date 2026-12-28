import { describe, expect, it } from "vitest";
import { queueHeldByFailure, type ControllerState, type ConversationSnapshot, type ConversationTurn, type TurnState } from "./types";

const turn = (id: string, state: TurnState, patch: Partial<ConversationTurn> = {}): ConversationTurn => ({ id, state, requestedAt: "2026-12-05T10:00:00Z", ...patch });
const snapshot = (turns: ConversationTurn[], controller: ControllerState = "ready") =>
	({ controller: { state: controller }, turns }) as unknown as ConversationSnapshot;

describe("queueHeldByFailure", () => {
	it("holds when messages wait behind a failed turn with nothing running", () => {
		expect(queueHeldByFailure(snapshot([turn("t1", "completed"), turn("t2", "failed"), turn("t3", "queued")]))).toBe(true);
		expect(queueHeldByFailure(snapshot([turn("t1", "failed"), turn("t2", "queued")], "stopped"))).toBe(true);
	});

	it("looks past cancelled and rolled-back turns to the latest settled one", () => {
		const turns = [turn("t1", "failed"), turn("t2", "cancelled"), turn("t3", "completed", { rolledBack: true }), turn("t4", "queued")];
		expect(queueHeldByFailure(snapshot(turns))).toBe(true);
	});

	it("does not hold when the queue waits on work under way", () => {
		expect(queueHeldByFailure(snapshot([turn("t1", "failed"), turn("t2", "running"), turn("t3", "queued")]))).toBe(false);
		expect(queueHeldByFailure(snapshot([turn("t1", "failed"), turn("t2", "queued")], "busy"))).toBe(false);
	});

	it("does not hold when the latest settled turn did not fail", () => {
		expect(queueHeldByFailure(snapshot([turn("t1", "failed"), turn("t2", "completed"), turn("t3", "queued")]))).toBe(false);
		expect(queueHeldByFailure(snapshot([turn("t1", "interrupted"), turn("t2", "queued")]))).toBe(false);
		expect(queueHeldByFailure(snapshot([turn("t1", "queued")]))).toBe(false);
	});

	it("does not hold a failed turn that was rolled back", () => {
		expect(queueHeldByFailure(snapshot([turn("t1", "completed"), turn("t2", "failed", { rolledBack: true }), turn("t3", "queued")]))).toBe(false);
	});

	it("does not hold without queued messages or a snapshot", () => {
		expect(queueHeldByFailure(snapshot([turn("t1", "failed")]))).toBe(false);
		expect(queueHeldByFailure(undefined)).toBe(false);
	});
});
