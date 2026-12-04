import { describe, expect, it, vi } from "vitest";

import { mergedParams, screencastHub, type ScreencastDebugger } from "./browser-screencast-hub";

type Listener = (event: unknown, method: string, params: Record<string, unknown>) => void;

function fakeDebugger() {
	const listeners = new Set<Listener>();
	const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
	const debug: ScreencastDebugger = {
		on: (_event, listener) => listeners.add(listener),
		removeListener: (_event, listener) => listeners.delete(listener),
		isAttached: () => true,
		sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
			commands.push({ method, params });
			return undefined;
		}),
	};
	const frame = (sessionId: number, data = "frame") => {
		for (const listener of [...listeners]) listener({}, "Page.screencastFrame", { sessionId, data, metadata: {} });
	};
	const starts = () => commands.filter(({ method }) => method === "Page.startScreencast").map(({ params }) => params);
	const stops = () => commands.filter(({ method }) => method === "Page.stopScreencast").length;
	const acks = () => commands.filter(({ method }) => method === "Page.screencastFrameAck").length;
	return { debug, frame, starts, stops, acks, listeners };
}

const keepalive = { format: "jpeg" as const, quality: 1, maxWidth: 32, maxHeight: 32, everyNthFrame: 60 };
const live = { format: "jpeg" as const, quality: 70, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 };
const recorder = { format: "jpeg" as const, quality: 70, maxWidth: 960, maxHeight: 720 };

describe("screencastHub", () => {
	it("runs a lone holder's screencast exactly as asked and stops it on release", async () => {
		const fake = fakeDebugger();
		const lease = screencastHub(fake.debug).acquire(keepalive);
		await lease.ready;
		expect(fake.starts()).toEqual([keepalive]);
		await lease.release();
		expect(fake.stops()).toBe(1);
		expect(fake.listeners.size).toBe(0);
	});

	it("shares one screencast, so releasing one holder never stops another's", async () => {
		const fake = fakeDebugger();
		const hub = screencastHub(fake.debug);
		const keep = hub.acquire(keepalive);
		const frames: string[] = [];
		const rec = hub.acquire(recorder, (frame) => frames.push(frame.data));
		await Promise.all([keep.ready, rec.ready]);
		// The recorder's size wins; the keepalive's sparse rate does not slow it.
		expect(fake.starts().at(-1)).toEqual({ format: "jpeg", quality: 70, maxWidth: 960, maxHeight: 720, everyNthFrame: 1 });

		await keep.release();
		expect(fake.stops()).toBe(0);
		fake.frame(1, "a");
		expect(frames).toEqual(["a"]);

		await rec.release();
		expect(fake.stops()).toBe(1);
	});

	it("acks each frame once and hands it to every holder that wants frames", async () => {
		const fake = fakeDebugger();
		const hub = screencastHub(fake.debug);
		const seen: string[] = [];
		const a = hub.acquire(live, (frame) => seen.push(`live:${frame.data}`));
		const b = hub.acquire(recorder, (frame) => seen.push(`rec:${frame.data}`));
		const c = hub.acquire(keepalive);
		await Promise.all([a.ready, b.ready, c.ready]);
		fake.frame(3, "x");
		expect(seen).toEqual(["live:x", "rec:x"]);
		await vi.waitFor(() => expect(fake.acks()).toBe(1));
	});

	it("narrows back to the remaining holder's settings", async () => {
		const fake = fakeDebugger();
		const hub = screencastHub(fake.debug);
		const keep = hub.acquire(keepalive);
		const rec = hub.acquire(recorder);
		await Promise.all([keep.ready, rec.ready]);
		await rec.release();
		expect(fake.starts().at(-1)).toEqual(keepalive);
	});

	it("keeps delivering to other holders when one throws", async () => {
		const fake = fakeDebugger();
		const hub = screencastHub(fake.debug);
		const seen: string[] = [];
		const bad = hub.acquire(live, () => {
			throw new Error("boom");
		});
		const good = hub.acquire(recorder, (frame) => seen.push(frame.data));
		await Promise.all([bad.ready, good.ready]);
		fake.frame(4, "y");
		expect(seen).toEqual(["y"]);
	});

	it("releases twice safely", async () => {
		const fake = fakeDebugger();
		const lease = screencastHub(fake.debug).acquire(live);
		await lease.ready;
		await lease.release();
		await lease.release();
		expect(fake.stops()).toBe(1);
	});
});

describe("mergedParams", () => {
	it("is undefined without holders", () => {
		expect(mergedParams([])).toBeUndefined();
	});
});

// Generated interleavings of acquire, release and CDP replies. Whatever the
// order, the hub must never have two start/stop commands in flight, never
// send a stop while anyone holds a lease, and once everything settles run the
// screencast exactly when someone holds a lease, with their merged settings.
describe("screencastHub interleavings", () => {
	function prng(seed: number) {
		let state = seed >>> 0;
		return () => {
			state = (state * 1664525 + 1013904223) >>> 0;
			return state / 2 ** 32;
		};
	}
	const choices = [keepalive, live, recorder];

	it("keeps its invariants across generated runs", async () => {
		for (let seed = 1; seed <= 300; seed++) {
			const random = prng(seed);
			const pending: Array<() => void> = [];
			let inFlight = 0;
			let running: Record<string, unknown> | undefined;
			const holders = new Map<number, (typeof choices)[number]>();
			const violations: string[] = [];
			const debug: ScreencastDebugger = {
				on: () => undefined,
				removeListener: () => undefined,
				isAttached: () => true,
				sendCommand: (method, params) => {
					if (method === "Page.screencastFrameAck") return Promise.resolve();
					inFlight++;
					if (inFlight > 1) violations.push(`seed ${seed}: two commands in flight`);
					if (method === "Page.stopScreencast" && holders.size > 0) violations.push(`seed ${seed}: stop with holders`);
					return new Promise<undefined>((resolve) =>
						pending.push(() => {
							inFlight--;
							running = method === "Page.startScreencast" ? params : undefined;
							resolve(undefined);
						}),
					);
				},
			};
			const hub = screencastHub(debug);
			const leases = new Map<number, { release(): Promise<void> }>();
			let next = 0;
			for (let step = 0; step < 40; step++) {
				const roll = random();
				if (roll < 0.35) {
					const id = next++;
					const params = choices[Math.floor(random() * choices.length)];
					holders.set(id, params);
					const lease = hub.acquire(params);
					lease.ready.catch(() => undefined);
					leases.set(id, lease);
				} else if (roll < 0.6 && leases.size) {
					const ids = [...leases.keys()];
					const id = ids[Math.floor(random() * ids.length)];
					holders.delete(id);
					void leases.get(id)!.release();
					leases.delete(id);
				} else if (pending.length) {
					pending.shift()!();
				}
				await Promise.resolve();
				await Promise.resolve();
			}
			// Settle: answer every command, letting queued changes run.
			for (let guard = 0; guard < 200; guard++) {
				pending.shift()?.();
				await new Promise((resolve) => setTimeout(resolve, 0));
				if (!pending.length && !inFlight) break;
			}
			expect(violations).toEqual([]);
			const expected = mergedParams([...holders.values()]);
			expect({ seed, running }).toEqual({ seed, running: expected });
		}
	});
});
