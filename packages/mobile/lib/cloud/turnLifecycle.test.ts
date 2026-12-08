import { describe, expect, it } from "vitest";
import { cloudDelivery, cloudFollowUpTimeline, cloudNextTurnId, cloudTurnLifecycle } from "./turnLifecycle";
import type { CloudSession } from "./types";

const session = (overrides: Partial<CloudSession> = {}): CloudSession => ({
	id: "s1", orgId: "o", projectId: "p", kind: "worker", harness: "claude-code", displayName: "Task", branch: "ao/task",
	mode: "trusted", interfaceMode: "chat", activityState: "idle", status: "idle", runtimeConnected: true,
	desiredState: "running", observedState: "running", isTerminated: false,
	createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...overrides,
});
const createFailed = { code: "workspace_create_failed", message: "AO couldn't create this session's workspace. Try again shortly.", at: "2026-11-29T20:20:00Z" };
type Turn = { id: string; state: "queued" | "running" | "completed" | "interrupted" | "failed" | "cancelled" };
const turns = (...list: Turn[]) => list;

describe("cloud delivery", () => {
	it("is open only while a worker is connected and the start did not fail", () => {
		expect(cloudDelivery(session())).toEqual({ state: "open" });
		expect(cloudDelivery(session({ runtimeConnected: false, observedState: "terminated", runtimeState: "terminated", startupError: createFailed }))).toEqual({ state: "held", reason: "start_failed" });
		expect(cloudDelivery(session({ startupError: { ...createFailed, code: "agent_start_failed" } }))).toEqual({ state: "held", reason: "start_failed" });
		expect(cloudDelivery(session({ runtimeConnected: false, desiredState: "paused", observedState: "stopped" }))).toEqual({ state: "held", reason: "paused" });
		expect(cloudDelivery(session({ runtimeConnected: false, desiredState: "running", observedState: "stopped" }))).toEqual({ state: "held", reason: "waking" });
		expect(cloudDelivery(session({ runtimeConnected: false, observedState: "provisioning" }))).toEqual({ state: "held", reason: "starting" });
		expect(cloudDelivery(session({ runtimeConnected: false, observedState: "running" }))).toEqual({ state: "held", reason: "starting" });
		expect(cloudDelivery(session({ isTerminated: true }))).toEqual({ state: "held", reason: "archived" });
		// Nothing says where its sandbox is: not delivering, whatever the cause.
		expect(cloudDelivery(session({ runtimeConnected: false, observedState: undefined, desiredState: undefined }))).toEqual({ state: "held", reason: "unknown" });
	});
});

describe("cloud turn lifecycle", () => {
	it("lets Stop act only on the turn a worker took", () => {
		expect(cloudTurnLifecycle(session(), turns({ id: "t1", state: "running" }, { id: "t2", state: "queued" }))).toEqual({
			delivery: { state: "open" }, runningTurnId: "t1", nextTurnId: undefined,
		});
	});

	it("names the message a connected worker takes next, which no one can stop yet", () => {
		expect(cloudTurnLifecycle(session(), turns({ id: "t1", state: "completed" }, { id: "t2", state: "queued" }, { id: "t3", state: "queued" }))).toEqual({
			delivery: { state: "open" }, runningTurnId: undefined, nextTurnId: "t2",
		});
	});

	it("leaves a parked session's saved message waiting, never running or next", () => {
		const parked = session({ runtimeConnected: false, observedState: "terminated", runtimeState: "terminated", startupError: createFailed });
		expect(cloudTurnLifecycle(parked, turns({ id: "t1", state: "completed" }, { id: "t2", state: "queued" }))).toEqual({
			delivery: { state: "held", reason: "start_failed" }, runningTurnId: undefined, nextTurnId: undefined,
		});
	});

	it("reads the next message from the queue alone, for a conversation with no queue beside its composer", () => {
		expect(cloudNextTurnId(turns({ id: "t1", state: "completed" }, { id: "t2", state: "queued" }))).toBe("t2");
		expect(cloudNextTurnId(turns({ id: "t1", state: "running" }, { id: "t2", state: "queued" }))).toBeUndefined();
		expect(cloudNextTurnId(turns({ id: "t1", state: "completed" }))).toBeUndefined();
	});
});

// The reviewer chat has no queue beside its composer, so its follow-up stays in
// the conversation: as sent while the session takes messages, as queued while
// delivery is held (no worker will take it).
describe("a follow-up in a chat without a queue", () => {
	const followUp = {
		turns: [{ id: "t1", state: "completed" as const }, { id: "t2", state: "queued" as const }],
		items: [{ kind: "message" as const, id: "m2", role: "user" as const, origin: "human" as const, turnId: "t2", text: "And the tests?", sequence: 5, revision: 1 }],
	};

	it("reads as sent while the session takes messages", () => {
		const shown = cloudFollowUpTimeline(session({ observedState: "running", runtimeConnected: true }), followUp as never);
		expect(shown.nextTurnId).toBe("t2");
		expect((shown.snapshot as typeof followUp).items[0]).not.toHaveProperty("delivery");
	});

	it("shows as queued, not sent, while delivery is held", () => {
		const parked = session({ observedState: "terminated", runtimeState: "terminated", runtimeConnected: false, startupError: { code: "worker_never_started", message: "Never started.", at: "" } });
		const shown = cloudFollowUpTimeline(parked, followUp as never);
		expect(shown.nextTurnId).toBe("t2");
		expect((shown.snapshot as typeof followUp).items[0]).toMatchObject({ turnId: "t2", delivery: "queued" });
		expect((cloudFollowUpTimeline(session({ desiredState: "paused", observedState: "stopped" }), followUp as never).snapshot as typeof followUp).items[0]).toMatchObject({ delivery: "queued" });
	});
});
