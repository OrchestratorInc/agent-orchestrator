import { describe, expect, it } from "vitest";
import { idleWait, LOADED_GRACE_MS, OPENING_TIMEOUT_MS, openingStep, type OpeningEvent, type OpeningWait } from "./openingWait";

// A seeded property test: after Open URL on a blank tab, the host's messages
// (the url, the loading flag, frames, tab lists, the stream reconnecting) come
// in any order. An oracle tracks the facts on its own; the machine may stop
// waiting only for one of the reasons below.

function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

type World = { blank: boolean; loading: boolean; tab: string | undefined; frames: number; now: number };

function check(seed: number) {
	const next = random(seed);
	const world: World = { blank: true, loading: false, tab: next() < 0.3 ? undefined : "t1", frames: 3, now: 0 };
	let wait: OpeningWait = openingStep(idleWait, { kind: "open", tab: world.tab, frames: world.frames, now: 0 });
	// The oracle's facts since the Open URL.
	let leftBlankAt: number | null = null;
	let sawLoading = false;
	let loadedAt: number | null = null;
	const framesAtOpen = world.frames;
	let switched = false;
	const trace: string[] = [];
	for (let i = 0; i < 30 && wait.kind === "opening"; i++) {
		const roll = next();
		let event: OpeningEvent;
		if (roll < 0.2) {
			// The host navigates (once) or reports the same url again.
			world.blank = world.blank && next() < 0.3;
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else if (roll < 0.4) {
			world.loading = next() < 0.6;
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else if (roll < 0.65) {
			world.frames += 1;
			event = { kind: "frame", frames: world.frames };
		} else if (roll < 0.75) {
			// The tab list names the active tab late (Cloud starts with none).
			if (world.tab === undefined) world.tab = "t1";
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else if (roll < 0.8) {
			// A real switch to another tab.
			world.tab = "t2";
			switched = switched || wait.tab !== undefined;
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else {
			world.now += Math.floor(next() * 6000);
			event = { kind: "tick", now: world.now };
		}
		const before = wait;
		wait = openingStep(wait, event);
		trace.push(JSON.stringify(event));
		if (event.kind === "state" && !event.blank) {
			if (leftBlankAt === null) leftBlankAt = event.frames;
			if (event.loading) loadedAt = null;
			else if ((sawLoading || event.frames > framesAtOpen) && loadedAt === null) loadedAt = event.now;
			sawLoading ||= event.loading;
		}
		if (event.kind === "state" && event.blank) { leftBlankAt = null; sawLoading = false; loadedAt = null; }
		const where = `seed ${seed}: ${trace.slice(-8).join(" ")}`;
		if (wait.kind === "idle") {
			const newFrame = leftBlankAt !== null && world.frames > leftBlankAt && event.kind === "frame";
			// Loaded, then no frame through the grace.
			const loaded = event.kind === "tick" && loadedAt !== null && world.now >= loadedAt + LOADED_GRACE_MS;
			const gaveUp = event.kind === "tick" && world.now >= OPENING_TIMEOUT_MS && (leftBlankAt === null || !world.loading);
			// Stops only for: the new page's own frame, a load with no frame through the grace, the deadline (never over a still-loading page), or a real tab switch.
			expect(newFrame || loaded || gaveUp || switched, where).toBe(true);
			// Never shows the blank page's frame as the new page: a frame from before the url changed doesn't count.
			if (newFrame) expect(world.frames, where).toBeGreaterThan(leftBlankAt!);
		} else {
			// Never waits past a frame that arrived after the url left blank.
			if (event.kind === "frame" && leftBlankAt !== null) expect(world.frames <= leftBlankAt, where).toBe(true);
		}
	}
}

describe("the wait after Open URL, under any order of host messages", () => {
	it("stops only for the new page's frame, a frameless load past the grace, the deadline or a tab switch, over 3000 seeds", () => {
		for (let seed = 1; seed <= 3000; seed++) check(seed);
	}, 30_000);

	it("a frame in the same burst as the new url counts; one from before doesn't", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "frame", frames: 4 });
		expect(wait.kind).toBe("opening");
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 4, now: 0 });
		expect(wait.kind).toBe("opening");
		wait = openingStep(wait, { kind: "frame", frames: 5 });
		expect(wait.kind).toBe("idle");
	});

	it("a url reported not loading before its loading flag doesn't end the wait (Cloud sends them apart)", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: false, tab: "t1", frames: 3, now: 0 });
		expect(openingStep(wait, { kind: "tick", now: 5_000 }).kind).toBe("opening");
	});

	// On a Pixel 7 the host said loading, then loaded, then sent the page's first frame.
	it("a load ends the wait on the next frame, or with none after the grace", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 3, now: 100 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: false, tab: "t1", frames: 3, now: 200 });
		expect(wait.kind).toBe("opening");
		expect(openingStep(wait, { kind: "frame", frames: 4 }).kind).toBe("idle");
		expect(openingStep(wait, { kind: "tick", now: 200 + LOADED_GRACE_MS - 1 }).kind).toBe("opening");
		expect(openingStep(wait, { kind: "tick", now: 200 + LOADED_GRACE_MS }).kind).toBe("idle");
	});

	// Desktop: the frame comes before the state naming its URL, and a fast static page
	// may say loaded at once and send no second frame (identical JPEGs are dropped).
	it("a page whose frame came before its url, already loaded, ends after the grace, not the deadline", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "frame", frames: 4 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: false, tab: "t1", frames: 4, now: 300 });
		expect(wait.kind).toBe("opening");
		expect(openingStep(wait, { kind: "tick", now: 300 + LOADED_GRACE_MS }).kind).toBe("idle");
	});

	it("past the deadline a still-loading new page keeps waiting; a never-navigated tab gives up", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 3, now: 0 });
		expect(openingStep(wait, { kind: "tick", now: 20_000 }).kind).toBe("opening");
		expect(openingStep(openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 }), { kind: "tick", now: 15_000 }).kind).toBe("idle");
	});

	it("adopts a tab named late, and only a real switch cancels", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: undefined, frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: true, loading: false, tab: "t1", frames: 3, now: 0 });
		expect(wait).toMatchObject({ kind: "opening", tab: "t1" });
		expect(openingStep(wait, { kind: "state", blank: true, loading: false, tab: "t2", frames: 3, now: 0 }).kind).toBe("idle");
	});
});
