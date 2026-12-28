// @vitest-environment node
import { describe, expect, it } from "vitest";
import { deviceRevealStep } from "./device-reveal";

describe("deviceRevealStep", () => {
	it("opens the tab for a lease an agent opened while the session is watched", () => {
		const first = deviceRevealStep(null, { sessionId: "b", key: "", answers: 20, cachedAnswers: 0 });
		expect(first).toEqual({ baseline: { sessionId: "b", key: "" }, reveal: false });
		expect(deviceRevealStep(first.baseline, { sessionId: "b", key: "D:1", answers: 30, cachedAnswers: 0 }).reveal).toBe(true);
	});

	it("does not take a baseline from an answer cached before the session was entered", () => {
		// Session B was last seen with no device; its agent opened one while the user was away.
		const cached = deviceRevealStep({ sessionId: "a", key: "" }, { sessionId: "b", key: "", answers: 5, cachedAnswers: 5 });
		expect(cached).toEqual({ baseline: { sessionId: "a", key: "" }, reveal: false });
		const fresh = deviceRevealStep(cached.baseline, { sessionId: "b", key: "D:1", answers: 12, cachedAnswers: 5 });
		expect(fresh).toEqual({ baseline: { sessionId: "b", key: "D:1" }, reveal: false });
	});

	it("stays quiet when a lease ends or nothing changed", () => {
		const held = { sessionId: "b", key: "D:1" };
		expect(deviceRevealStep(held, { sessionId: "b", key: "D:1", answers: 30, cachedAnswers: 0 }).reveal).toBe(false);
		expect(deviceRevealStep(held, { sessionId: "b", key: "", answers: 30, cachedAnswers: 0 })).toEqual({ baseline: { sessionId: "b", key: "" }, reveal: false });
	});
});
