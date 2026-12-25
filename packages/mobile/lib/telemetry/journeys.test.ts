import { describe, expect, it } from "vitest";
import { createJourneys, inJourneySample, JOURNEY_DWELL_MS, JOURNEY_SAMPLE_PERCENT } from "./journeys";

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);

function setup() {
	let now = T0;
	const sent: Array<{ props: Record<string, unknown>; at: number }> = [];
	const journeys = createJourneys({ now: () => now, send: (props, at) => { sent.push({ props, at }); } });
	return {
		journeys,
		sent,
		advance: (ms: number) => { now += ms; },
		path: () => sent.map(({ props }) => [props.previous_screen ?? null, props.screen, props.step_number]),
	};
}

describe("journeys", () => {
	it("sends each screen in order, with the one before it, timed at its arrival", () => {
		const t = setup();
		t.journeys.show("board");
		t.advance(5_000);
		t.journeys.show("session");
		t.advance(200);
		t.journeys.show("orchestrator", "h|o1");
		t.advance(60_000);
		t.journeys.leave();
		expect(t.path()).toEqual([[null, "board", 1], ["board", "orchestrator", 2]]);
		// From the page coming up, not from the session loading or the person leaving.
		expect(t.sent.map(({ at }) => at)).toEqual([T0, T0 + 5_000]);
	});

	it("skips a screen passed through in under a second", () => {
		const t = setup();
		t.journeys.show("board");
		t.advance(JOURNEY_DWELL_MS - 1);
		t.journeys.show("worker", "h|w1");
		t.advance(5_000);
		t.journeys.show("board");
		t.advance(10);
		t.journeys.show("worker", "h|w1");
		t.advance(5_000);
		t.journeys.leave();
		expect(t.path()).toEqual([[null, "worker", 1]]);
	});

	it("tells one session from the next, and never sends which", () => {
		const t = setup();
		t.journeys.show("orchestrator", "h|o1");
		t.advance(2_000);
		t.journeys.show("worker", "h|w1");
		t.advance(2_000);
		t.journeys.show("worker", "h|w2");
		// The route reports itself again under the session it already shows.
		t.journeys.show("session");
		t.advance(2_000);
		t.journeys.leave();
		expect(t.path()).toEqual([[null, "orchestrator", 1], ["orchestrator", "worker", 2], ["worker", "worker", 3]]);
		expect(JSON.stringify(t.sent)).not.toMatch(/o1|w1|w2/);
	});

	it("names a session once its kind is known", () => {
		const t = setup();
		t.journeys.show("session", "cloud|s1");
		t.advance(3_000);
		t.journeys.show("orchestrator", "cloud|s1");
		t.advance(3_000);
		t.journeys.leave();
		expect(t.path()).toEqual([[null, "orchestrator", 1]]);
	});

	it("starts again at step 1 on each return to the app", () => {
		const t = setup();
		t.journeys.show("projects");
		t.advance(2_000);
		t.journeys.leave();
		t.advance(3_600_000);
		// A push opens a session before the app is active.
		t.journeys.show("worker", "h|w1");
		t.advance(5_000);
		t.journeys.enter();
		t.advance(2_000);
		t.journeys.leave();
		expect(t.path()).toEqual([[null, "projects", 1], [null, "worker", 1]]);
		expect(t.sent[1].at).toBe(T0 + 2_000 + 3_600_000 + 5_000);
	});

	it("drops the journey so far on reset", () => {
		const t = setup();
		t.journeys.show("board");
		t.advance(5_000);
		t.journeys.reset();
		t.advance(500);
		t.journeys.show("projects");
		t.advance(2_000);
		t.journeys.leave();
		expect(t.path()).toEqual([[null, "projects", 1]]);
	});
});

describe("inJourneySample", () => {
	it("picks about the sample's share of phones, always the same ones", () => {
		const ids = Array.from({ length: 20_000 }, (_, i) => `${(T0 + i * 977).toString(36)}-${(i * 7919).toString(36)}-${(i * 104729).toString(36)}`);
		const picked = ids.filter(inJourneySample);
		expect(Math.abs((picked.length / ids.length) * 100 - JOURNEY_SAMPLE_PERCENT)).toBeLessThan(2);
		expect(ids.filter(inJourneySample)).toEqual(picked);
	});

	it("leaves out a phone whose id is not read yet", () => {
		expect(inJourneySample(null)).toBe(false);
	});
});
