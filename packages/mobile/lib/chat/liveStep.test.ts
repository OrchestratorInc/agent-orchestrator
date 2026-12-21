import { describe, expect, it } from "vitest";
import { LIVE_STEP_MIN_MS, newLiveStepMemory, pickLiveStep, waitsOnReader } from "./liveStep";
import type { ConversationActivity } from "./types";

function command(id: string, status: ConversationActivity["status"], extra: Partial<ConversationActivity> = {}): ConversationActivity {
	return { kind: "activity", id, sequence: Number(id.replace(/\D/g, "")) || 1, revision: 1, activityKind: "command", status, summary: id, detail: { command: `cat ${id}.ts` }, createdAt: "2026-12-21T00:00:00Z", ...extra };
}

describe("pickLiveStep", () => {
	it("names the newest step in progress", () => {
		const memory = newLiveStepMemory();
		const result = pickLiveStep([command("a1", "completed"), command("a2", "running")], { live: true, blocked: false }, memory, 1_000);
		expect(result.step?.id).toBe("a2");
	});

	it("hides a pending step queued behind one still running", () => {
		const memory = newLiveStepMemory();
		const result = pickLiveStep([command("a1", "running"), command("a2", "pending")], { live: true, blocked: false }, memory, 1_000);
		expect(result.step?.id).toBe("a1");
		expect([...result.waiting]).toEqual(["a2"]);
	});

	it("holds a finished step on the row for its moment, then lets it move up", () => {
		const memory = newLiveStepMemory();
		pickLiveStep([], { live: true, blocked: false }, memory, 0);
		expect(pickLiveStep([command("a1", "running")], { live: true, blocked: false }, memory, 1_000).step?.id).toBe("a1");
		const held = pickLiveStep([command("a1", "completed")], { live: true, blocked: false }, memory, 1_200);
		expect(held.step?.id).toBe("a1");
		expect(held.holdUntil).toBe(1_000 + LIVE_STEP_MIN_MS);
		expect(pickLiveStep([command("a1", "completed")], { live: true, blocked: false }, memory, 1_000 + LIVE_STEP_MIN_MS + 1).step).toBeUndefined();
	});

	it("sends a failed step straight to its row", () => {
		const memory = newLiveStepMemory();
		pickLiveStep([], { live: true, blocked: false }, memory, 0);
		pickLiveStep([command("a1", "running")], { live: true, blocked: false }, memory, 1_000);
		expect(pickLiveStep([command("a1", "failed")], { live: true, blocked: false }, memory, 1_100).step).toBeUndefined();
	});

	it("never brings back a step that was already done when the turn was opened", () => {
		const memory = newLiveStepMemory();
		expect(pickLiveStep([command("a1", "completed")], { live: true, blocked: false }, memory, 1_000).step).toBeUndefined();
	});

	it("does not name a pending step while the turn waits on the reader", () => {
		const memory = newLiveStepMemory();
		expect(pickLiveStep([command("a1", "pending")], { live: true, blocked: true }, memory, 1_000).step).toBeUndefined();
	});

	it("leaves a subagent's steps in their tree", () => {
		const memory = newLiveStepMemory();
		const parent = command("a1", "running", { providerItemId: "p1" });
		const child = command("a2", "running", { detail: { command: "ls", parentProviderItemId: "p1" } });
		expect(pickLiveStep([parent, child], { live: true, blocked: false }, memory, 1_000).step).toBeUndefined();
	});

	it("names nothing for a turn that is not live", () => {
		expect(pickLiveStep([command("a1", "running")], { live: false, blocked: false }, newLiveStepMemory(), 1_000).step).toBeUndefined();
	});
});

describe("waitsOnReader", () => {
	it("is true while an approval or a question is pending", () => {
		expect(waitsOnReader([{ ...command("a1", "pending"), activityKind: "approval" }])).toBe(true);
		expect(waitsOnReader([{ ...command("a1", "resolved"), activityKind: "approval" }])).toBe(false);
	});
});
