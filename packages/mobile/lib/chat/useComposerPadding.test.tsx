import { createElement } from "react";
import type { LayoutChangeEvent } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The reaction runs on the UI thread in the app; here a test fires it by hand
// with the values the UI thread would have seen.
const reaction = vi.hoisted(() => ({ prepare: undefined as undefined | (() => number), react: undefined as undefined | ((next: number, previous: number | null) => void), last: null as number | null }));
vi.mock("react-native-reanimated", () => ({
	useAnimatedReaction: (prepare: () => number, react: (next: number, previous: number | null) => void) => {
		reaction.prepare = prepare;
		reaction.react = react;
	},
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) }));

import { useComposerPadding } from "./useComposerPadding";

const SETTLE_MS = 120;
const deficit = { value: 0 };
const growth = { value: 0 };
const settles: [number, number][] = [];
let onLayout: ((event: LayoutChangeEvent) => void) | undefined;
let tree: ReactTestRenderer | undefined;

function Probe() {
	onLayout = useComposerPadding(deficit as never, growth as never, SETTLE_MS, (padding, drawn) => settles.push([padding, drawn]));
	return null;
}

function runReaction() {
	const next = reaction.prepare!();
	if (next !== reaction.last) reaction.react!(next, reaction.last);
	reaction.last = next;
}

function layout(height: number) {
	onLayout!({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height } } } as LayoutChangeEvent);
}

beforeEach(() => {
	vi.useFakeTimers();
	deficit.value = 0;
	growth.value = 0;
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
		runReaction();
		layout(144);
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[184, 144]]);
	});

	// On a busy first frame the UI thread worked the deficit out after the
	// composer's layout had settled; read once from JS, the padding stayed short
	// by the controls row and the jump to the newest message sat on the chips.
	it("settles again when the deficit lands after the composer's layout has settled", () => {
		layout(144);
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[144, 144]]);
		deficit.value = 44;
		runReaction();
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[144, 144], [188, 144]]);
	});

	it("takes one settled value while the pill springs open, not one per frame", () => {
		layout(144);
		deficit.value = 44;
		runReaction();
		for (let frame = 1; frame <= 10; frame++) {
			vi.advanceTimersByTime(16);
			deficit.value = 44 - frame * 4.4;
			runReaction();
			layout(144 + frame * 4.4);
		}
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([[188, 188]]);
	});

	it("waits for a layout before settling", () => {
		deficit.value = 44;
		runReaction();
		vi.advanceTimersByTime(SETTLE_MS);
		expect(settles).toEqual([]);
	});
});
