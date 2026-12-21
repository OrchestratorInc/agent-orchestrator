import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ platform: "android" as "android" | "ios" }));

vi.mock("react-native", () => ({
	Platform: { get OS() { return fixtures.platform; } },
	StyleSheet: { create: (styles: object) => styles },
	View: "View",
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 24, left: 0, right: 0 }) }));
vi.mock("react-native-svg", () => ({ default: "Svg", Defs: "Defs", LinearGradient: "LinearGradient", Rect: "Rect", Stop: "Stop" }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({ bgBase: "#bgBase" }) }));

import { BOARD_BAR_BOTTOM, BOARD_BAR_HEIGHT } from "./board-bar-layout";
import { BLUR_TAIL, blurFrostStops, Frost, FROST_BAR, FROST_EDGE, FROST_TAIL, frostStops, TAB_BAR_TAIL, tabBarFrostStops, useTabBarFrost } from "./frost";

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	fixtures.platform = "android";
});

describe("frostStops", () => {
	it("stays translucent through the bar and dissolves over the tail", () => {
		const stops = frostStops(104);
		const bar = 104 / (104 + FROST_TAIL);
		expect(stops[0]).toEqual([0, FROST_EDGE]);
		expect(stops.find(([offset]) => offset === bar)?.[1]).toBe(FROST_BAR);
		// The page stays faintly visible at the edge, and the bar's items stay legible over it.
		expect(FROST_EDGE).toBeLessThan(1);
		expect(FROST_BAR).toBeGreaterThanOrEqual(0.85);
		expect(stops.at(-1)).toEqual([1, 0]);
		// Never thickens on the way out, and never jumps back.
		for (let index = 1; index < stops.length; index++) {
			expect(stops[index][0]).toBeGreaterThan(stops[index - 1][0]);
			expect(stops[index][1]).toBeLessThanOrEqual(stops[index - 1][1]);
		}
	});
});

describe("blurFrostStops", () => {
	it("washes lighter than a frost with no blur behind it, and fades out without a step", () => {
		const stops = blurFrostStops(88);
		const bar = 88 / (88 + BLUR_TAIL);
		expect(stops.find(([offset]) => offset === bar)?.[1]).toBeLessThan(FROST_BAR);
		expect(stops.at(-1)).toEqual([1, 0]);
		for (let index = 1; index < stops.length; index++) {
			expect(stops[index][0]).toBeGreaterThan(stops[index - 1][0]);
			expect(stops[index][1]).toBeLessThan(stops[index - 1][1]);
		}
	});
});

describe("Frost", () => {
	it("takes no touches", () => {
		act(() => { renderer = create(<Frost from="bottom" stops={[[0, 1], [1, 0]]} />); });
		expect(renderer!.root.findByType("View" as never).props.pointerEvents).toBe("none");
	});
});

describe("tabBarFrostStops", () => {
	it("is a light wash, thinning across the bar, then easing out over a long tail", () => {
		const stops = tabBarFrostStops(92);
		const bar = 92 / (92 + TAB_BAR_TAIL);
		expect(stops[0]).toEqual([0, 0.95]);
		expect(stops[2]).toEqual([bar, 0.85]);
		expect(stops.at(-1)).toEqual([1, 0]);
		expect(stops.length).toBeGreaterThanOrEqual(12);
		// Ever thinner, and gentle at both ends of the fade (smoothstep).
		const fade = stops.slice(2);
		for (let i = 1; i < fade.length; i++) expect(fade[i][1]).toBeLessThan(fade[i - 1][1]);
		const steps = fade.slice(1).map(([, o], i) => fade[i][1] - o);
		expect(steps[0]).toBeLessThan(steps[Math.floor(steps.length / 2)]);
		expect(steps.at(-1)!).toBeLessThan(steps[Math.floor(steps.length / 2)]);
	});
});

describe("useTabBarFrost", () => {
	function renderHook() {
		const ref = { current: undefined as unknown as ReturnType<typeof useTabBarFrost> };
		function Probe() {
			ref.current = useTabBarFrost();
			return null;
		}
		act(() => { renderer = create(<Probe />); });
		return ref.current;
	}

	// The board bar floats just clear of the system navigation.
	it("clears Android's board bar and the system navigation under it, and frosts both", () => {
		const { inset, frost } = renderHook();
		expect(inset).toBe(BOARD_BAR_HEIGHT + BOARD_BAR_BOTTOM + 24);
		expect(frost).not.toBeNull();
	});

	it("leaves iOS to the system's glass", () => {
		fixtures.platform = "ios";
		expect(renderHook()).toEqual({ inset: 0, frost: null });
	});
});
