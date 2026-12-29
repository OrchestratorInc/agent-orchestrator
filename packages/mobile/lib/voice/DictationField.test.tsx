import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("react-native", () => ({
	Text: "Text",
	View: "View",
	StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
}));
vi.mock("react-native-reanimated", () => ({
	default: { View: "AnimatedView" },
	useAnimatedStyle: (factory: () => object) => factory(),
	useDerivedValue: (factory: () => unknown) => ({ value: factory() }),
	useFrameCallback: () => ({ setActive: () => {} }),
	useSharedValue: (value: unknown) => ({ value }),
}));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => true }));
vi.mock("../ThemeProvider", async () => {
	const { lightTheme } = await import("../theme");
	return { useTheme: () => lightTheme, useThemedStyles: (factory: (t: typeof lightTheme) => unknown) => factory(lightTheme) };
});

import { DictationField, glideWaveform, sampleOfBar } from "./DictationField";

let renderer: ReactTestRenderer | undefined;
afterEach(() => { if (renderer) act(() => renderer!.unmount()); renderer = undefined; });

function render(props: Partial<Parameters<typeof DictationField>[0]> = {}) {
	const listeners: ((level: number) => void)[] = [];
	const subscribeLevel = vi.fn((listener: (level: number) => void) => {
		listeners.push(listener);
		return () => { listeners.splice(listeners.indexOf(listener), 1); };
	});
	act(() => { renderer = create(<DictationField state="recording" partial="" subscribeLevel={subscribeLevel} {...props} />); });
	return { listeners, subscribeLevel };
}

const label = () => renderer!.root.findByType("Text" as never);
const bars = () => renderer!.root.findAllByType("AnimatedView" as never);

// One label for the whole recording: the banner it replaced read "Keep
// holding…" for the warm-up and changed a moment later.
it("keeps one label through the warm-up and the recording", () => {
	render({ state: "starting" });
	expect(label().props.children).toBe("Listening…");
	expect(bars().length).toBeGreaterThan(1);
	act(() => renderer!.unmount());
	renderer = undefined;
	render({ state: "recording" });
	expect(label().props.children).toBe("Listening…");
});

it("shows the words heard so far, giving up the start of a long transcript", () => {
	render({ partial: "rename the helper and rerun the suite" });
	expect(label().props).toMatchObject({ children: "rename the helper and rerun the suite", numberOfLines: 1, ellipsizeMode: "head" });
});

it("listens to the level only while the mic captures, and lets go after", () => {
	const warming = render({ state: "starting" });
	expect(warming.subscribeLevel).not.toHaveBeenCalled();
	act(() => renderer!.unmount());
	renderer = undefined;
	const recording = render({ state: "recording" });
	expect(recording.listeners).toHaveLength(1);
	act(() => recording.listeners[0](0.5));
	act(() => renderer!.unmount());
	renderer = undefined;
	expect(recording.listeners).toHaveLength(0);
});

// A composer that hides all but the stop button gives the trace the whole field.
it("draws only the waveform across the field when asked, still naming what it hears", () => {
	render({ waveformOnly: true, partial: "rename the helper" });
	expect(renderer!.root.findAllByType("Text" as never)).toHaveLength(0);
	expect(renderer!.root.findByProps({ accessible: true }).props.accessibilityLabel).toBe("rename the helper");
	const row = renderer!.root.findByProps({ accessibilityElementsHidden: true });
	act(() => row.props.onLayout({ nativeEvent: { layout: { width: 300 } } }));
	// 3pt bars 2pt apart: 60 fit in 300, besides the strip that holds them.
	expect(bars().length).toBeGreaterThan(60);
});

it("changes one bar per level, reusing the one that left the strip", () => {
	const at = (newest: number) => Array.from({ length: 10 }, (_, index) => sampleOfBar(index, 10, newest));
	expect([...at(23)].sort((a, b) => a - b)).toEqual([14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
	expect(at(24).filter((sample, index) => sample !== at(23)[index])).toEqual([24]);
});

it("glides past levels that arrive unevenly without stopping, jumping back or overrunning", () => {
	let scroll = 0;
	let newest = 0;
	const steps: number[] = [];
	for (let frame = 0; frame < 240; frame++) {
		if (frame % 10 === 0 || frame % 10 === 3) newest++;
		const next = glideWaveform(scroll, newest, 1000 / 60);
		steps.push(next - scroll);
		scroll = next;
		expect(scroll).toBeLessThanOrEqual(newest);
	}
	const settled = steps.slice(60);
	expect(Math.min(...settled)).toBeGreaterThan(0.1);
	expect(Math.max(...settled)).toBeLessThan(0.35);
});
