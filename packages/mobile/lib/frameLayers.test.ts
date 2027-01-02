import { describe, expect, it } from "vitest";
import { emptyFrameLayers, frameFailed, frameLoaded, frameReady, isLive, reconnected, withFrame, type FrameLayers } from "./frameLayers";

// A seeded property test: random interleavings of frames, Image loads and
// errors, and reconnects, as React Native can deliver them (a load can land
// late, for a frame its layer no longer holds, or after a reconnect).

function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

type Event =
	| { kind: "frame"; uri: string }
	| { kind: "load"; layer: 0 | 1; uri: string; bare?: boolean }
	| { kind: "error"; layer: 0 | 1; uri: string; bare?: boolean }
	| { kind: "reconnect" };

const URIS = ["A", "B", "C"];

function step(layers: FrameLayers, event: Event): FrameLayers {
	switch (event.kind) {
		case "frame": return withFrame(layers, event.uri);
		// The device viewer passes no uri; the browser pane does.
		case "load": return frameLoaded(layers, event.layer, event.bare ? undefined : event.uri);
		case "error": return frameFailed(layers, event.layer, event.bare ? undefined : event.uri);
		case "reconnect": return reconnected(layers);
	}
}

function check(seed: number, length: number) {
	const next = random(seed);
	const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)];
	let layers = emptyFrameLayers;
	let latest: string | null = null;
	let received = new Set<string>();
	let anyDecoded = false;
	const trace: Event[] = [];
	for (let i = 0; i < length; i++) {
		const roll = next();
		// A load or an error names a frame some layer holds or held (a late one may
		// no longer match): a real Image only completes what it was given.
		const held = layers.uris.filter((uri): uri is string => uri !== null);
		const event: Event = roll < 0.4 ? { kind: "frame", uri: pick(URIS) }
			: roll < 0.8 ? { kind: "load", layer: pick([0, 1] as const), uri: held.length && next() < 0.8 ? pick(held) : pick(URIS), bare: seed % 2 === 0 }
			: roll < 0.9 ? { kind: "error", layer: pick([0, 1] as const), uri: held.length && next() < 0.5 ? pick(held) : pick(URIS), bare: seed % 2 === 0 }
			: { kind: "reconnect" };
		trace.push(event);
		const before = layers;
		layers = step(layers, event);
		if (event.kind === "frame") { latest = event.uri; received.add(event.uri); }
		if (event.kind === "reconnect") { latest = null; received = new Set(); }
		if (event.kind === "load" && (event.bare ? before.uris[event.layer] !== null : before.uris[event.layer] === event.uri)) anyDecoded = true;
		const where = () => `seed ${seed}, step ${i}: ${JSON.stringify(trace.slice(-8))} -> ${JSON.stringify(layers)}`;
		// (a) Once this generation's newest frame has decoded in a layer, it is in front and live, with no further events.
		const newestDecoded = latest !== null && ([0, 1] as const).some((layer) => layers.uris[layer] === latest && layers.decoded[layer]);
		if (newestDecoded) {
			expect(layers.uris[layers.front], where()).toBe(latest);
			expect(isLive(layers), where()).toBe(true);
		}
		// (b) Live only while the front shows a frame received in this generation.
		if (isLive(layers)) {
			expect(layers.decoded[layers.front], where()).toBe(true);
			expect(received.has(layers.uris[layers.front]!), where()).toBe(true);
		}
		// (c) Once anything has decoded, the front never points at an undecoded layer.
		if (anyDecoded && layers.uris[layers.front] !== null) expect(layers.decoded[layers.front], where()).toBe(true);
		// (d) A new frame never cancels a decode in progress behind the front.
		const back = before.front === 0 ? 1 : 0;
		if (event.kind === "frame" && before.uris[back] !== null && !before.decoded[back] && before.uris[before.front] !== event.uri) {
			expect(layers.uris[back], where()).toBe(before.uris[back]);
		}
		// (e) With every load completing and no new frames, the newest frame reaches the front, live
		// (unless its decode failed and it was dropped: the next frame replaces it).
		if (latest !== null && (layers.uris.includes(latest) || layers.pending === latest)) {
			let settled = layers;
			for (let n = 0; n < 6; n++) {
				const loading = ([0, 1] as const).find((layer) => settled.uris[layer] !== null && !settled.decoded[layer]);
				if (loading === undefined) break;
				settled = frameLoaded(settled, loading, settled.uris[loading]!);
			}
			expect(settled.uris[settled.front], `${where()} settled -> ${JSON.stringify(settled)}`).toBe(latest);
			expect(isLive(settled), where()).toBe(true);
		}
	}
}

describe("frame layers under any order of frames, loads, errors and reconnects", () => {
	// About a second alone; well past vitest's 5 s default when the whole suite shares the machine.
	it("holds its invariants over 2000 seeded random interleavings", () => {
		for (let seed = 1; seed <= 2000; seed++) check(seed, 40);
	}, 30_000);

	it("says when a frame needs no load to be done, so a frame queue can release it (A, B, A)", () => {
		let layers = frameLoaded(withFrame(emptyFrameLayers, "A"), 0, "A");
		layers = withFrame(layers, "B");
		// B is new: its Image will load, and onLoad releases it.
		expect(frameReady(layers, "B")).toBe(false);
		layers = frameLoaded(layers, 1, "B");
		layers = withFrame(layers, "A");
		// A was already decoded: no onLoad will come, so the caller releases it now.
		expect(frameReady(layers, "A")).toBe(true);
	});

	// A burst faster than decoding used to replace the loading layer's source on
	// every frame, so no decode ever finished and the picture froze.
	it("a burst keeps the decode behind going, holds only the newest frame, and keeps moving", () => {
		let layers = frameLoaded(withFrame(emptyFrameLayers, "A"), 0, "A");
		layers = withFrame(layers, "B");
		layers = withFrame(layers, "C");
		layers = withFrame(layers, "D");
		expect(layers.uris).toEqual(["A", "B"]);
		expect(layers.pending).toBe("D");
		layers = frameLoaded(layers, 1, "B");
		expect(layers.uris[layers.front]).toBe("B");
		expect(layers.uris[0]).toBe("D");
		expect(layers.pending).toBeNull();
		layers = frameLoaded(layers, 0, "D");
		expect(layers.uris[layers.front]).toBe("D");
		expect(isLive(layers)).toBe(true);
	});

	it("A, B decoded, then A again comes forward with no new load", () => {
		let layers = frameLoaded(withFrame(emptyFrameLayers, "A"), 0, "A");
		layers = frameLoaded(withFrame(layers, "B"), 1, "B");
		layers = withFrame(layers, "A");
		expect(layers.uris[layers.front]).toBe("A");
		expect(isLive(layers)).toBe(true);
	});

	it("a load that lands after a reconnect is recorded, so the same frame on the new connection comes forward at once", () => {
		let layers = frameLoaded(withFrame(emptyFrameLayers, "A"), 0, "A");
		layers = withFrame(layers, "B");
		layers = reconnected(layers);
		layers = frameLoaded(layers, 1, "B");
		// Not live: B came from the old connection.
		expect(isLive(layers)).toBe(false);
		layers = withFrame(layers, "B");
		expect(layers.uris[layers.front]).toBe("B");
		expect(isLive(layers)).toBe(true);
	});
});
