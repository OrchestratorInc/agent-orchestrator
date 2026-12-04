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
