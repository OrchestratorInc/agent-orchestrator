import { useEffect, useRef, type ReactNode } from "react";
import { GestureDetector } from "react-native-gesture-handler";
import Animated from "react-native-reanimated";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { HostedProjectRow } from "./hostedRows";
import { OrchestratorStrip } from "./orchestrator-strip";
import { WorkingOrchestratorFace } from "./orchestrator/WorkingOrchestratorFace";

vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("react-native", () => ({
	Platform: { OS: "android", select: (values: { android: unknown }) => values.android },
	I18nManager: { isRTL: false },
	View: "View", Text: "Text", StyleSheet: { create: Object },
	useWindowDimensions: () => ({ width: 384 }),
	Pressable: ({ children }: { children: (state: { pressed: boolean }) => ReactNode }) => children({ pressed: false }),
}));
vi.mock("react-native-gesture-handler", () => ({
	GestureDetector: "Detector",
	Gesture: {
		Pan: () => ({
			activateAfterLongPress() { return this; },
			onStart(start: unknown) { return Object.assign(this, { start }); },
			onUpdate() { return this; },
			onFinalize(end: unknown) { return Object.assign(this, { end }); },
		}),
	},
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) }));
vi.mock("react-native-reanimated", () => ({
	default: { ScrollView: "ScrollView", View: "AnimatedView" },
	Easing: { bezierFn: () => (x: number) => x },
	FadeIn: { duration: vi.fn() },
	useAnimatedRef: () => useRef(null),
	useAnimatedScrollHandler: Object,
	useAnimatedStyle: (read: () => unknown) => read(),
	useDerivedValue: (read: () => unknown) => ({ get value() { return read(); } }),
	useFrameCallback: () => useRef({ setActive: vi.fn() }).current,
	useReducedMotion: () => false,
	useSharedValue: (value: unknown) => useRef({ value }).current,
	withSpring: (value: number) => value,
	// Run the UI reaction on mount and after each test render, preserving its last input.
	useAnimatedReaction(read: () => unknown, react: (value: unknown, previous: unknown) => void) {
		const previous = useRef<unknown>(null);
		useEffect(() => {
			const value = read();
			react(value, previous.current);
			previous.current = value;
		});
	},
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => {} } }));
vi.mock("./ThemeProvider", async () => {
	const { darkTheme } = await import("./theme");
	return { useTheme: () => darkTheme, useThemedStyles: (styles: (t: typeof darkTheme) => unknown) => styles(darkTheme) };
});
vi.mock("./ui", () => ({ Dot: "Dot" }));
vi.mock("./haptics", () => ({ haptics: { press: vi.fn() } }));
vi.mock("./experiments/store", () => ({ useExperiment: () => true }));
vi.mock("./orchestratorMode", () => ({ useOrchestratorMode: () => "v2", useOrchestratorModes: () => () => "v2" }));
vi.mock("./orchestrator/useLatestMessages", () => ({ useLatestMessage: () => null }));
vi.mock("./orchestrator/WorkingOrchestratorFace", () => ({ WorkingOrchestratorFace: "Face" }));
vi.mock("./useForeground", () => ({ useForeground: () => true }));
vi.mock("./useProjectAvatars", () => ({ useProjectAvatars: () => new Map() }));
vi.mock("react-native-svg", () => ({ default: "Svg", Path: "Path" }));

const projects = Array.from({ length: 20 }, (_, i): HostedProjectRow => {
	const name = String(i).padStart(2, "0");
	const identity = { name, nameSet: true, color: "teal.tuner", setUp: true, chatUnsupported: false };
	return {
		project: { id: name, hostId: "local", hostName: "Local", name, identity },
		link: { id: name, projectId: name, projectName: name, status: "working", mode: "chat" },
		workers: [], action: "open", section: "coordinating", detail: "", activityAt: null, urgency: 0,
	};
});

let tree: ReactTestRenderer;
const strip = (rows = projects) => <OrchestratorStrip rows={rows} busyProjects={new Set()} onOpen={vi.fn()} />;
const square = (index: number) => tree.root.findAllByType(GestureDetector)[index];
const face = (index: number) => square(index).findByType(WorkingOrchestratorFace).props;

async function scrollRight() {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	await act(async () => { tree = create(strip()); });
	act(() => {
		const view = tree.root.findByType(Animated.ScrollView);
		view.props.onScroll.onScroll({ contentOffset: { x: 764 } });
		tree.update(strip());
	});
	expect(face(0).paused).toBe(true);
	expect(face(10)).toMatchObject({ working: true, paused: false });
}

afterEach(() => {
	act(() => tree.unmount());
	vi.unstubAllGlobals();
});

it("resumes the leftmost working faces when a new scroll view replaces an empty scope", async () => {
	await scrollRight();
	act(() => tree.update(strip([])));
	expect(tree.root.findAllByType(Animated.ScrollView)).toHaveLength(0);
	act(() => tree.update(strip()));
	expect(face(0).paused).toBe(false);
	expect(face(10).paused).toBe(true);
});

it("keeps a visible face moving when a poll removes earlier projects during reorder", async () => {
	await scrollRight();
	const pan = square(12).props.gesture;
	act(() => pan.start({ absoluteX: 190 }));
	act(() => tree.update(strip(projects.slice(4))));
	// Project 10 now has index 6, but the drag still draws it four slots to the right.
	const item = square(6);
	const width = item.parent?.props.style[0].width;
	const [layout, motion] = item.findByType(Animated.View).props.style;
	expect(layout.start).toBe(-6 * width);
	expect(motion.transform[0].translateX).toBe(10 * width);
	expect(face(6).paused).toBe(false);
	act(() => pan.end());
	expect(face(6).paused).toBe(true);
});
