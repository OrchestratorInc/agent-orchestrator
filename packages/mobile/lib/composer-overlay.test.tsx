import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ theme: new Proxy({}, { get: (_target, key) => `#${String(key)}` }), os: "ios", shown: { value: 0 } as { value: number; finish?: () => void }, keysUp: false, keysAsked: true, reduceMotion: false, keys: new Map<string, () => void>(), listeners: new Map<string, Set<() => void>>() }));

vi.mock("expo-router", () => ({ useNavigation: () => ({ setOptions: () => {} }) }));
vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		DeviceEventEmitter: { addListener: () => ({ remove: () => {} }) },
		Dimensions: { get: () => ({ width: 400, height: 800 }) },
		Keyboard: {
			isVisible: () => fixtures.keysUp,
			addListener: (event: string, listener: () => void) => {
				const all = fixtures.listeners.get(event) ?? new Set();
				fixtures.listeners.set(event, all.add(listener));
				fixtures.keys.set(event, () => { for (const each of [...all]) each(); });
				return { remove: () => { all.delete(listener); if (!all.size) fixtures.keys.delete(event); } };
			},
		},
		Platform: { get OS() { return fixtures.os; }, Version: 34 },
		Pressable: host("Pressable"),
		StyleSheet: { create: (styles: object) => styles, absoluteFill: {}, hairlineWidth: 1 },
		Text: host("Text"),
		View: host("View"),
	};
});
vi.mock("react-native-gesture-handler", async () => {
	const React = await import("react");
	return { GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) => React.createElement("GestureHandlerRootView", null, children) };
});
vi.mock("react-native-keyboard-controller", async () => {
	const React = await import("react");
	return {
		OverKeyboardView: ({ children, visible }: { children?: React.ReactNode; visible: boolean }) => React.createElement("OverKeyboardView", { visible }, children),
		useReanimatedKeyboardAnimation: () => ({ height: { value: 0 } }),
	};
});
vi.mock("react-native-reanimated", async () => {
	const React = await import("react");
	return {
		default: { View: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("AnimatedView", props, children) },
		Easing: { out: (value: unknown) => value, cubic: null },
		// The style's worklet itself, so a test can read it at any point of the reveal.
		useAnimatedStyle: (style: () => unknown) => style,
		useSharedValue: (value: number) => { fixtures.shown.value = value; return fixtures.shown; },
		withTiming: (value: unknown, _timing: unknown, done?: (finished: boolean) => void) => { if (done) fixtures.shown.finish = () => done(true); return value; },
		runOnJS: (run: unknown) => run,
	};
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./effort-slider-veil", () => ({ EffortSliderVeil: "EffortSliderVeil" }));
vi.mock("./gradient-text", () => ({ GradientText: "GradientText" }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (make: (theme: object) => object) => make(fixtures.theme) }));
vi.mock("./useKeysWithPickers", () => ({ keysWereAsked: () => fixtures.keysAsked, keysAreUp: () => fixtures.keysUp }));
vi.mock("./useReducedMotion", () => ({ useReducedMotion: () => fixtures.reduceMotion }));

import { ComposerOverlay, overlayStages, VEIL_LEAD } from "./composer-overlay";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); fixtures.os = "ios"; fixtures.keysUp = false; fixtures.keysAsked = true; fixtures.reduceMotion = false; fixtures.keys.clear(); fixtures.listeners.clear(); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

const hostType = (node: ReactTestInstance): string => (typeof node.type === "string" ? node.type : "");

describe("composer overlay over the keyboard", () => {
	// Android's back gesture starts as a touch at the screen's edge. Closing on it
	// left the gesture to the keyboard, which it then hid.
	it("waits for a touch at Android's screen edge to lift before it closes", () => {
		fixtures.os = "android";
		const onDismiss = vi.fn();
		act(() => { renderer = create(<ComposerOverlay overKeyboard visible onDismiss={onDismiss}><></></ComposerOverlay>); });
		const band = renderer!.root.findAll((node) => hostType(node) === "Pressable")[0];
		const touch = (pageX: number) => ({ nativeEvent: { pageX } });
		for (const pageX of [3, 397]) act(() => band.props.onPressIn(touch(pageX)));
		expect(onDismiss).not.toHaveBeenCalled();
		act(() => band.props.onTouchEnd(touch(41)));
		expect(onDismiss).toHaveBeenCalledOnce();
		act(() => band.props.onPressIn(touch(200)));
		expect(onDismiss).toHaveBeenCalledTimes(2);
	});

	// The touch areas that put it away are hidden from screen readers, so
	// VoiceOver needs its escape gesture to do it.
	it("puts itself away on VoiceOver's escape while up, and not while hidden", () => {
		const onDismiss = vi.fn();
		act(() => { renderer = create(<ComposerOverlay overKeyboard visible onDismiss={onDismiss}><></></ComposerOverlay>); });
		const escapable = () => renderer!.root.findAll((node) => hostType(node) === "AnimatedView" && node.props.onAccessibilityEscape !== undefined);
		expect(escapable()).toHaveLength(1);
		act(() => escapable()[0].props.onAccessibilityEscape());
		expect(onDismiss).toHaveBeenCalledOnce();
		act(() => renderer!.update(<ComposerOverlay overKeyboard visible={false} onDismiss={onDismiss}><></></ComposerOverlay>));
		expect(escapable()).toHaveLength(0);
	});

	describe("opened with the keyboard down", () => {
		const overlay = (visible: boolean) => <ComposerOverlay overKeyboard visible={visible}><></></ComposerOverlay>;
		const attached = () => renderer!.root.find((node) => hostType(node) === "OverKeyboardView").props.visible;
		const open = () => {
			act(() => { renderer = create(overlay(false)); });
			act(() => renderer!.update(overlay(true)));
		};
		beforeEach(() => { vi.useFakeTimers(); });
		// A keyboard showing up ends the short wait a test without one left behind.
		afterEach(() => { act(() => fixtures.keys.get("keyboardDidShow")?.()); vi.useRealTimers(); });

		it("attaches on iOS only once the keys start up, or they cover it", () => {
			open();
			expect(attached()).toBe(false);
			act(() => fixtures.keys.get("keyboardWillShow")!());
			expect(attached()).toBe(true);
		});

		it("waits for the keys too when it mounts already open", () => {
			act(() => { renderer = create(overlay(true)); });
			expect(attached()).toBe(false);
			act(() => fixtures.keys.get("keyboardWillShow")!());
			expect(attached()).toBe(true);
		});

		it("attaches when the keys were already on their way as it opened", () => {
			open();
			act(() => fixtures.keys.get("keyboardDidShow")!());
			expect(attached()).toBe(true);
		});

		it("keeps its deadline when reduced motion resolves during the wait", () => {
			open();
			act(() => { vi.advanceTimersByTime(400); });
			fixtures.reduceMotion = true;
			act(() => renderer!.update(overlay(true)));
			act(() => { vi.advanceTimersByTime(150); });
			expect(attached()).toBe(true);
		});

		it("still attaches when no keyboard comes, as with a hardware one", () => {
			open();
			act(() => { vi.advanceTimersByTime(1000); });
			expect(attached()).toBe(true);
		});

		it("waits only briefly the next time when no keyboard came, until one shows again", () => {
			open();
			act(() => { vi.advanceTimersByTime(700); });
			const keyboardBack = fixtures.keys.get("keyboardDidShow")!;
			const reopenFor = (ms: number) => {
				act(() => renderer!.unmount());
				open();
				act(() => { vi.advanceTimersByTime(ms); });
				return attached();
			};
			expect(reopenFor(200)).toBe(true);
			act(() => keyboardBack());
			expect(reopenFor(200)).toBe(false);
		});

		it("attaches at once when the field could not take the focus, as during a send", () => {
			fixtures.keysAsked = false;
			open();
			expect(attached()).toBe(true);
		});

		it("puts itself away when the keyboard it opened with hides, taking its window", () => {
			const onDismiss = vi.fn();
			act(() => { renderer = create(<ComposerOverlay overKeyboard visible onDismiss={onDismiss}><></></ComposerOverlay>); });
			act(() => fixtures.keys.get("keyboardWillShow")!());
			act(() => fixtures.keys.get("keyboardWillHide")!());
			expect(onDismiss).toHaveBeenCalledOnce();
		});

		it("opens without waiting on, and stays up, when iOS says a hardware keyboard keeps the keys down", () => {
			const onDismiss = vi.fn();
			const picker = (visible: boolean) => <ComposerOverlay overKeyboard visible={visible} onDismiss={onDismiss}><></></ComposerOverlay>;
			act(() => { renderer = create(picker(true)); });
			act(() => fixtures.keys.get("keyboardWillShow")!());
			act(() => renderer!.update(picker(false)));
			act(() => fixtures.shown.finish!());
			act(() => renderer!.update(picker(true)));
			expect(attached()).toBe(false);
			act(() => fixtures.keys.get("keyboardWillHide")!());
			expect(attached()).toBe(true);
			expect(onDismiss).not.toHaveBeenCalled();
		});

		it("opens over the keys brought back when it opens while they are sliding away", () => {
			const onDismiss = vi.fn();
			act(() => { renderer = create(<ComposerOverlay overKeyboard visible onDismiss={onDismiss}><></></ComposerOverlay>); });
			act(() => fixtures.keys.get("keyboardDidHide")?.());
			expect(attached()).toBe(false);
			act(() => fixtures.keys.get("keyboardWillShow")!());
			act(() => fixtures.keys.get("keyboardDidHide")?.());
			expect(attached()).toBe(true);
			expect(onDismiss).not.toHaveBeenCalled();
		});

		it("stays up on a keyboard hide when it opened without one", () => {
			fixtures.keysAsked = false;
			const onDismiss = vi.fn();
			act(() => { renderer = create(<ComposerOverlay overKeyboard visible onDismiss={onDismiss}><></></ComposerOverlay>); });
			act(() => fixtures.keys.get("keyboardWillHide")!());
			expect(onDismiss).not.toHaveBeenCalled();
		});

		it("attaches again over keys that come after it opened without them, once", () => {
			open();
			act(() => { vi.advanceTimersByTime(1000); });
			act(() => fixtures.keys.get("keyboardWillShow")!());
			expect(attached()).toBe(false);
			act(() => { vi.advanceTimersByTime(60); });
			expect(attached()).toBe(true);
			act(() => fixtures.keys.get("keyboardWillShow")!());
			expect(attached()).toBe(true);
		});

		it("does not attach once closed again while waiting", () => {
			open();
			act(() => renderer!.update(overlay(false)));
			act(() => { vi.advanceTimersByTime(1000); });
			expect(fixtures.keys.size).toBe(0);
			expect(attached()).toBe(false);
		});

		it("attaches at once on Android, whose window is always above the keys", () => {
			fixtures.os = "android";
			open();
			expect(attached()).toBe(true);
		});
	});
});

// Faded as one, the content and the composer under it were each half there
// mid-fade, one over the other. The veil comes first and goes last.
describe("composer overlay's staged reveal", () => {
	it("brings the veil in over its lead, then the content over the rest", () => {
		expect(overlayStages(0)).toEqual({ veil: 0, content: 0 });
		expect(overlayStages(VEIL_LEAD / 2)).toEqual({ veil: 0.5, content: 0 });
		expect(overlayStages(VEIL_LEAD)).toEqual({ veil: 1, content: 0 });
		expect(overlayStages(VEIL_LEAD + (1 - VEIL_LEAD) / 2).content).toBeCloseTo(0.5);
		expect(overlayStages(1)).toEqual({ veil: 1, content: 1 });
	});

	it("holds both stages within 0 and 1 past either end", () => {
		expect(overlayStages(-0.2)).toEqual({ veil: 0, content: 0 });
		expect(overlayStages(1.2)).toEqual({ veil: 1, content: 1 });
	});

	type Style = () => { opacity: number; transform?: [{ translateY: number }, { scale: number }] };
	const animatedStyle = (node: ReactTestInstance): Style => ([node.props.style].flat() as unknown[]).find((part) => typeof part === "function") as Style;
	const holdsVeil = (node: ReactTestInstance) => node.findAll((child) => hostType(child) === "EffortSliderVeil").length > 0;
	const layers = () => {
		const animated = renderer!.root.findAll((node) => hostType(node) === "AnimatedView" && typeof animatedStyle(node) === "function");
		const veil = animated.filter((node) => holdsVeil(node) && node.props.pointerEvents === "none");
		const content = animated.filter((node) => !holdsVeil(node));
		expect([veil.length, content.length]).toEqual([1, 1]);
		return { veil: animatedStyle(veil[0]), content: animatedStyle(content[0]) };
	};

	it.each([["over the keyboard", true], ["floating", false]])("fades the veil and the content on styles of their own, %s", (_where, overKeyboard) => {
		act(() => { renderer = create(<ComposerOverlay overKeyboard={overKeyboard} visible onDismiss={() => {}}><></></ComposerOverlay>); });
		const { veil, content } = layers();
		expect(veil).not.toBe(content);
		fixtures.shown.value = VEIL_LEAD;
		expect(veil().opacity).toBe(1);
		expect(content()).toEqual({ opacity: 0, transform: [{ translateY: 6 }, { scale: 0.98 }] });
		fixtures.shown.value = 1;
		expect(content()).toEqual({ opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] });
		fixtures.shown.value = 0;
		expect(veil().opacity).toBe(0);
	});
});
