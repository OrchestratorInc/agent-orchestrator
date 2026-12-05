import { createElement } from "react";
import type { LayoutChangeEvent } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The reaction runs on the UI thread in the app; here a test fires it by hand
// with the values the UI thread would have seen.
type Read = { value: number; measured: boolean };
const reaction = vi.hoisted(() => ({ prepare: undefined as undefined | (() => Read), react: undefined as undefined | ((next: Read, previous: Read | null) => void), last: null as Read | null }));
vi.mock("react-native-reanimated", () => ({
	useAnimatedReaction: (prepare: () => Read, react: (next: Read, previous: Read | null) => void) => {
		reaction.prepare = prepare;
		reaction.react = react;
	},
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) }));

import { composerOpening, type ComposerOpening } from "./composerOpening";
import { useComposerPadding } from "./useComposerPadding";

const SETTLE_MS = 120;
const deficit = { value: 0 };
const growth = { value: 0 };
const measured = { value: false };
const settles: [number, number, boolean][] = [];
let opening: ComposerOpening | undefined;
let onLayout: ((event: LayoutChangeEvent) => void) | undefined;
let tree: ReactTestRenderer | undefined;

function Probe() {
	// Wired as the screens are: every settle pads, only a measured one is remembered.
	onLayout = useComposerPadding(deficit as never, growth as never, measured as never, SETTLE_MS, (padding, drawn, wasMeasured) => {
		settles.push([padding, drawn, wasMeasured]);
		if (wasMeasured) opening?.settledAt(padding);
	});
	return null;
}

function runReaction() {
	const next = reaction.prepare!();
	reaction.react!(next, reaction.last);
	reaction.last = next;
}

function layout(height: number) {
	opening?.laidOut(height);
	onLayout!({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height } } } as LayoutChangeEvent);
}

beforeEach(() => {
	vi.useFakeTimers();
	deficit.value = 0;
	growth.value = 0;
	measured.value = false;
	opening = undefined;
	reaction.last = null;
	settles.length = 0;
	act(() => { tree = create(createElement(Probe)); });
	runReaction();
});

afterEach(() => {
	act(() => tree?.unmount());
	vi.useRealTimers();
});

describe("useComposerPadding", () => {
	it("pads for the pill open: its height plus the controls row it does not draw, less the lines typed", () => {
		deficit.value = 44;
		growth.value = 4;
		measured.value = true;
		runReaction();
		layout(144);
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[184, 144, true]]);
	});

	// On a busy first frame the UI thread worked the deficit out after the
	// composer's layout had settled; read once from JS, the padding stayed short
	// by the controls row and the jump to the newest message sat on the chips.
	it("settles again when the deficit lands after the composer's layout has settled", () => {
		layout(144);
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[144, 144, false]]);
		deficit.value = 44;
		measured.value = true;
		runReaction();
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[144, 144, false], [188, 144, true]]);
	});

	// Remembered, that short first settle opened every later conversation short
	// until it settled again, the jump to the newest message on the chips.
	it("remembers the padding for later openings only once the deficit is measured", () => {
		const scope = `race-${Math.random()}`;
		opening = composerOpening(scope);
		layout(144);
		vi.advanceTimersByTime(SETTLE_MS);
		deficit.value = 44;
		measured.value = true;
		runReaction();
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[144, 144, false], [188, 144, true]]);
		expect(composerOpening(scope).laidOut(144)).toBe(188);
	});

	it("settles again when the deficit is measured at the value it read before", () => {
		layout(144);
		vi.advanceTimersByTime(SETTLE_MS);
		measured.value = true;
		runReaction();
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[144, 144, false], [144, 144, true]]);
	});

	it("takes one settled value while the pill springs open, not one per frame", () => {
		layout(144);
		deficit.value = 44;
		measured.value = true;
		runReaction();
		for (let frame = 1; frame <= 10; frame++) {
			vi.advanceTimersByTime(16);
			deficit.value = 44 - frame * 4.4;
			runReaction();
			layout(144 + frame * 4.4);
		}
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[188, 188, true]]);
	});

	it("takes no correction that lands after the composer's screen has gone", () => {
		layout(144);
		vi.advanceTimersByTime(SETTLE_MS);
		act(() => tree?.unmount());
		tree = undefined;
		deficit.value = 44;
		measured.value = true;
		runReaction();
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[144, 144, false]]);
	});

	it("waits for a layout before settling", () => {
		deficit.value = 44;
		runReaction();
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([]);
	});
});
