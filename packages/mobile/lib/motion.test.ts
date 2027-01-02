import { createElement, Fragment } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

import {
	BREATHE_MS,
	motionDurations,
	shouldAnimateLayout,
	shouldBreathe,
} from "./motion";
import { useReducedMotion } from "./useReducedMotion";

const nativeMotion = vi.hoisted(() => ({
	read: vi.fn<() => Promise<boolean>>(),
	listeners: new Set<(enabled: boolean) => void>(),
}));
vi.mock("react-native", () => ({
	AccessibilityInfo: {
		isReduceMotionEnabled: nativeMotion.read,
		addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
			nativeMotion.listeners.add(listener);
			return { remove: () => nativeMotion.listeners.delete(listener) };
		},
	},
}));

describe("motionDurations", () => {
	it("zeroes every duration under reduced motion", () => {
		expect(motionDurations(true)).toEqual({
			breathe: 0,
			layout: 0,
			banner: 0,
			crossfade: 0,
			tint: 0,
		});
	});

	it("keeps the dot's existing 1200ms pulse when motion is allowed", () => {
		expect(motionDurations(false).breathe).toBe(BREATHE_MS);
		expect(BREATHE_MS).toBe(1200);
	});

	it("keeps every animation short enough to read through", () => {
		const durations = motionDurations(false);
		for (const [name, ms] of Object.entries(durations)) {
			if (name === "breathe") continue; // a loop, not a transition
			expect(ms).toBeLessThanOrEqual(250);
			expect(ms).toBeGreaterThan(0);
		}
	});
});

describe("reduce-motion decisions", () => {
	it("stops layout transitions", () => {
		expect(shouldAnimateLayout(false)).toBe(true);
		expect(shouldAnimateLayout(true)).toBe(false);
	});

	// Regression: a zero-duration loop is a busy loop, so the breathing dot has to
	// be prevented from starting rather than sped up to nothing.
	it("never starts the breathing loop under reduced motion", () => {
		expect(shouldBreathe(false, true)).toBe(true);
		expect(shouldBreathe(true, true)).toBe(false);
		expect(shouldBreathe(false, false)).toBe(false);
		expect(shouldBreathe(true, false)).toBe(false);
	});
});

it("shares the live motion preference across recycled rows and ignores late reads", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let resolve!: (enabled: boolean) => void;
	nativeMotion.read.mockReturnValue(new Promise<boolean>((done) => { resolve = done; }));
	function Row() {
		return useReducedMotion() ? "still" : "animated";
	}
	const rows = (count: number) => createElement(Fragment, null, ...Array.from({ length: count }, (_, key) => createElement(Row, { key })));
	let renderer: ReactTestRenderer | undefined;
	try {
		act(() => { renderer = create(rows(2)); });
		expect(nativeMotion.listeners.size).toBe(1);
		act(() => { for (const listener of nativeMotion.listeners) listener(true); });
		act(() => renderer!.update(rows(1)));
		await act(async () => { resolve(false); });
		act(() => renderer!.update(rows(3)));
		expect(renderer!.toJSON()).toEqual(["still", "still", "still"]);
		expect(nativeMotion.read).toHaveBeenCalledOnce();
		act(() => { for (const listener of nativeMotion.listeners) listener(false); });
		expect(renderer!.toJSON()).toEqual(["animated", "animated", "animated"]);
	} finally {
		act(() => renderer?.unmount());
		vi.unstubAllGlobals();
	}
	expect(nativeMotion.listeners.size).toBe(0);
});
