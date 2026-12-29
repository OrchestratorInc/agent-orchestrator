import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: (_target, key) => `#${String(key)}` }),
	tap: vi.fn(),
}));

vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (make: (theme: object) => object) => make(fixtures.theme) }));
vi.mock("./haptics", () => ({ haptics: { tap: fixtures.tap } }));
vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { Pressable: host("Pressable"), StyleSheet: { create: (styles: object) => styles }, View: host("View") };
});
vi.mock("react-native-svg", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { default: host("Svg"), Circle: host("Circle"), Defs: host("Defs"), Line: host("Line"), LinearGradient: host("LinearGradient"), Path: host("Path"), Stop: host("Stop") };
});

import { EffortGaugeButton, effortGaugeLabel, effortGaugeToggles } from "./effort-gauge";

const levels = (selected?: string) => ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1), selected: value === selected }));

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { fixtures.tap.mockClear(); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; });

const hostType = (node: ReactTestInstance): string => (typeof node.type === "string" ? node.type : "");
const hosts = (root: ReactTestInstance, type: string) => root.findAll((node) => hostType(node) === type);

describe("effort gauge", () => {
	it("names the level on its trigger and ticks on a tap", async () => {
		const onPress = vi.fn();
		await act(async () => { renderer = create(<EffortGaugeButton choices={levels("xhigh")} open={false} onPress={onPress} disabled={false} testID="gauge" />); });
		const button = hosts(renderer!.root, "Pressable")[0];
		expect(button.props.accessibilityLabel).toBe("Effort, Xhigh");
		await act(async () => button.props.onPress());
		expect(onPress).toHaveBeenCalledOnce();
		expect(fixtures.tap).toHaveBeenCalledOnce();
	});

	// Desktop's model pill shows Fast mode and Ultracode while they are on;
	// Ultracode changes every message, so the trigger must not hide it.
	it("names the switches that are on after the level", () => {
		expect(effortGaugeLabel(levels("high"), { ultracode: true, fast: false })).toBe("Effort, High, Ultracode on");
		expect(effortGaugeLabel(levels("high"), { ultracode: true, fast: true })).toBe("Effort, High, Ultracode on, Fast mode on");
		expect(effortGaugeLabel(levels("high"), { fast: false })).toBe("Effort, High");
		expect(effortGaugeLabel(levels())).toBe("Effort, choose a level");
	});

	// Claude Haiku takes no effort: the gauge opens a slider of switches only.
	it("is named after its switches on a model with no levels", () => {
		expect(effortGaugeLabel([], { ultracode: false, fast: false })).toBe("Ultracode and Fast mode");
		expect(effortGaugeLabel([], { ultracode: true })).toBe("Ultracode, Ultracode on");
		expect(effortGaugeLabel([], { fast: true })).toBe("Fast mode, Fast mode on");
	});

	it("carries the switches offered, and none where neither is", () => {
		const toggle = () => {};
		expect(effortGaugeToggles({ on: true, toggle }, undefined)).toEqual({ fast: true, ultracode: undefined });
		expect(effortGaugeToggles(undefined, { on: false, toggle })).toEqual({ fast: undefined, ultracode: false });
		expect(effortGaugeToggles(undefined, undefined)).toBeUndefined();
	});

	it("draws a bolt while Fast mode is on and lights Ultracode in its gradient", async () => {
		const gauge = (toggles?: { fast?: boolean; ultracode?: boolean }) => act(async () => {
			renderer?.unmount();
			renderer = create(<EffortGaugeButton choices={levels("medium")} toggles={toggles} open={false} onPress={() => {}} disabled={false} testID="gauge" />);
		});
		const filled = () => hosts(renderer!.root, "Path").filter((path) => path.props.fill !== "none");
		const lit = () => hosts(renderer!.root, "Path").filter((path) => path.props.fill === "none" && path.props.strokeOpacity === 1).map((path) => path.props.stroke);
		await gauge();
		expect(filled()).toHaveLength(0);
		expect(lit()).toEqual(["#accent", "#accent"]);
		expect(hosts(renderer!.root, "LinearGradient")).toHaveLength(0);
		await gauge({ fast: true, ultracode: false });
		expect(filled()).toHaveLength(1);
		expect(lit()).toEqual(["#accent", "#accent"]);
		await gauge({ fast: false, ultracode: true });
		expect(filled()).toHaveLength(0);
		expect(lit()).toEqual(["url(#effort-gauge-ultra)", "url(#effort-gauge-ultra)"]);
		expect(hosts(renderer!.root, "LinearGradient")).toHaveLength(1);
		expect(hosts(renderer!.root, "Pressable")[0].props.accessibilityLabel).toBe("Effort, Medium, Ultracode on");
	});

	// Waiting for the finger to lift read as lag on the slider opening.
	it("toggles as a finger lands, once per touch, and still on a screen reader's activation", async () => {
		const onPress = vi.fn();
		await act(async () => { renderer = create(<EffortGaugeButton choices={levels("high")} open={false} onPress={onPress} disabled={false} testID="gauge" />); });
		const button = () => hosts(renderer!.root, "Pressable")[0];
		await act(async () => button().props.onPressIn());
		expect(onPress).toHaveBeenCalledOnce();
		// The same touch's press, as the finger lifts, does nothing more.
		await act(async () => button().props.onPress());
		expect(onPress).toHaveBeenCalledOnce();
		// An activation with no touch before it (TalkBack, VoiceOver) toggles.
		await act(async () => button().props.onPress());
		expect(onPress).toHaveBeenCalledTimes(2);
	});

	// React Native fires onPressIn again when a held finger slides off and back on.
	it("toggles once when the same finger slides off and back on", async () => {
		const onPress = vi.fn();
		await act(async () => { renderer = create(<EffortGaugeButton choices={levels("high")} open={false} onPress={onPress} disabled={false} testID="gauge" />); });
		const button = () => hosts(renderer!.root, "Pressable")[0];
		await act(async () => button().props.onPressIn());
		await act(async () => button().props.onPressIn());
		expect(onPress).toHaveBeenCalledOnce();
	});

	// A finger let go outside the gauge gets no onPress to clear the touch.
	it("still toggles on a screen reader's activation after a touch released outside", async () => {
		vi.useFakeTimers();
		try {
			const onPress = vi.fn();
			await act(async () => { renderer = create(<EffortGaugeButton choices={levels("high")} open={false} onPress={onPress} disabled={false} testID="gauge" />); });
			const button = () => hosts(renderer!.root, "Pressable")[0];
			await act(async () => button().props.onPressIn());
			await act(async () => { button().props.onTouchEnd(); vi.runAllTimers(); });
			await act(async () => button().props.onPress());
			expect(onPress).toHaveBeenCalledTimes(2);
			// And the next touch toggles again.
			await act(async () => button().props.onPressIn());
			expect(onPress).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});

	// A finger let go outside gets no onPress, and the next finger can land
	// and lift before the first touch's deferred clear has run.
	it("toggles once for a touch that lands right after one released outside", async () => {
		vi.useFakeTimers();
		try {
			const onPress = vi.fn();
			await act(async () => { renderer = create(<EffortGaugeButton choices={levels("high")} open={false} onPress={onPress} disabled={false} testID="gauge" />); });
			const button = () => hosts(renderer!.root, "Pressable")[0];
			// Touch A, released outside the gauge.
			await act(async () => { button().props.onPressIn(); button().props.onTouchEnd(); });
			expect(onPress).toHaveBeenCalledOnce();
			// Touch B lands and lifts inside before A's clear runs.
			await act(async () => button().props.onPressIn());
			expect(onPress).toHaveBeenCalledTimes(2);
			await act(async () => { button().props.onPress(); button().props.onTouchEnd(); });
			expect(onPress).toHaveBeenCalledTimes(2);
			await act(async () => { vi.runAllTimers(); });
			// A screen reader's activation afterwards still toggles.
			await act(async () => button().props.onPress());
			expect(onPress).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});

	// The clear a touch's end schedules must not wipe a touch that lands
	// before it runs, or that touch's lift would toggle a second time.
	it("keeps a late clear from an earlier touch off the next one", async () => {
		vi.useFakeTimers();
		try {
			const onPress = vi.fn();
			await act(async () => { renderer = create(<EffortGaugeButton choices={levels("high")} open={false} onPress={onPress} disabled={false} testID="gauge" />); });
			const button = () => hosts(renderer!.root, "Pressable")[0];
			await act(async () => { button().props.onPressIn(); button().props.onTouchEnd(); button().props.onPress(); });
			expect(onPress).toHaveBeenCalledOnce();
			// The next touch lands before the first touch's clear has run.
			await act(async () => button().props.onPressIn());
			expect(onPress).toHaveBeenCalledTimes(2);
			await act(async () => { vi.runAllTimers(); });
			await act(async () => button().props.onPress());
			expect(onPress).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
