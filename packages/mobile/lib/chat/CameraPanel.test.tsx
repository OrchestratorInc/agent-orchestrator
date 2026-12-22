import { readFileSync } from "node:fs";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	platform: { OS: "ios" as "ios" | "android" },
	insets: { top: 59, bottom: 34, left: 0, right: 0 },
	dismissKeyboard: vi.fn(),
	keyboardVisible: false,
	keyboardHidden: [] as (() => void)[],
	tap: vi.fn(),
	select: vi.fn(),
	takePictureAsync: vi.fn(),
	getAvailableLensesAsync: vi.fn(),
	back: [] as (() => boolean)[],
	pan: {} as Record<string, (event: Record<string, number>, success?: boolean) => void>,
}));
vi.mock("react-native", async () => {
	const { createElement } = await import("react");
	type PressableProps = { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode); style?: unknown };
	return {
		BackHandler: {
			addEventListener: (_name: string, listener: () => boolean) => {
				fixtures.back.push(listener);
				return { remove: () => { fixtures.back = fixtures.back.filter((entry) => entry !== listener); } };
			},
		},
		Keyboard: {
			dismiss: fixtures.dismissKeyboard,
			isVisible: () => fixtures.keyboardVisible,
			addListener: (name: string, listener: () => void) => {
				if (name === "keyboardDidHide") fixtures.keyboardHidden.push(listener);
				return { remove: () => { fixtures.keyboardHidden = fixtures.keyboardHidden.filter((entry) => entry !== listener); } };
			},
		},
		Platform: fixtures.platform,
		Pressable: ({ children, style: _style, ...props }: PressableProps) => createElement("Pressable", props, typeof children === "function" ? children({ pressed: false }) : children),
		StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: { position: "absolute" } },
		View: "View",
		useWindowDimensions: () => ({ width: 440, height: 956 }),
	};
});
vi.mock("react-native-reanimated", async () => {
	const React = await import("react");
	const settle = (value: unknown, _options?: unknown, done?: (finished: boolean) => void) => {
		if (done) queueMicrotask(() => done(true));
		return value;
	};
	return {
		default: { View: ({ children, ...props }: { children?: ReactNode }) => React.createElement("AnimatedView", props, children) },
		Easing: { bezier: () => (value: number) => value, out: (easing: unknown) => easing, quad: null },
		interpolateColor: (value: number, _input: number[], output: string[]) => (value < 1 ? output[0] : output[1]),
		// As on a device, a value just set reads as it was until the UI thread has it.
		useSharedValue: (initial: unknown) => React.useState(() => {
			let current = initial;
			return {
				get value() { return current; },
				set value(next: unknown) { queueMicrotask(() => { current = next; }); },
			};
		})[0],
		useAnimatedStyle: (style: () => unknown) => style(),
		withDelay: (_ms: number, value: unknown) => value,
		withSequence: (...values: unknown[]) => values.at(-1),
		withSpring: settle,
		withTiming: settle,
	};
});
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) }));
vi.mock("react-native-gesture-handler", () => {
	const chain = (record?: Record<string, unknown>): Record<string, unknown> => {
		const self: Record<string, unknown> = {};
		for (const name of ["runOnJS", "maxPointers", "minDistance"]) self[name] = () => self;
		for (const name of ["onStart", "onUpdate", "onEnd", "onFinalize"]) {
			self[name] = (callback: unknown) => {
				if (record) record[name] = callback;
				return self;
			};
		}
		return self;
	};
	return {
		Gesture: { Pinch: () => chain(), Pan: () => chain(fixtures.pan), Simultaneous: (...gestures: unknown[]) => gestures },
		GestureDetector: ({ children }: { children: ReactNode }) => children,
		GestureHandlerRootView: "GestureHandlerRootView",
	};
});
vi.mock("react-native-keyboard-controller", async () => {
	const { createElement } = await import("react");
	return { OverKeyboardView: ({ children, ...props }: { children?: ReactNode }) => createElement("OverKeyboardView", props, children) };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => fixtures.insets }));
vi.mock("expo-camera", async () => {
	const { createElement, forwardRef, useImperativeHandle } = await import("react");
	return {
		CameraView: forwardRef((props: object, ref) => {
			useImperativeHandle(ref, () => ({ takePictureAsync: fixtures.takePictureAsync, getAvailableLensesAsync: fixtures.getAvailableLensesAsync }));
			return createElement("CameraView", props);
		}),
	};
});
vi.mock("expo-image", async () => {
	const { createElement } = await import("react");
	return { Image: (props: object) => createElement("Image", props) };
});
vi.mock("@expo/ui/community/menu", async () => {
	const { createElement } = await import("react");
	return { MenuView: ({ children, ...props }: { children?: ReactNode }) => createElement("MenuView", props, children) };
});
vi.mock("../WindowOverlay", async () => {
	const { createElement } = await import("react");
	return { WindowOverlay: ({ children }: { children?: ReactNode }) => createElement("WindowOverlay", null, children) };
});
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../haptics", () => ({ haptics: { tap: fixtures.tap, select: fixtures.select } }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("./PhotoPanel", () => ({ PhotoPanel: "PhotoPanel" }));

import { AttachPanelHost } from "./AttachPanelHost";
import { CAMERA_CAPTURE_FAILED, CAMERA_UNAVAILABLE, currentAttachPanel, handPanelOrigin, hasAttachPanelHost, isAttachPanelDrawn, openCameraPanel, type PanelOrigin } from "./attachPanelStore";
import { NORMAL_LENS } from "../cameraLens";
import { claimPhotoLanding, endPhotoLanding, expectPhotoLanding, isExpectingPhoto, landingFollow, landingPhotoKey, photoTileRevealed, photoTileShown, reportPhotoLanding } from "./photoLanding";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	// Frames come at once here; a test that needs them one by one queues its own.
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
	vi.stubGlobal("cancelAnimationFrame", () => {});
	fixtures.platform.OS = "ios";
	fixtures.dismissKeyboard.mockClear();
	fixtures.keyboardVisible = false;
	fixtures.keyboardHidden = [];
	fixtures.tap.mockClear();
	fixtures.select.mockClear();
	fixtures.back = [];
	fixtures.pan = {};
	fixtures.takePictureAsync.mockReset().mockResolvedValue({ uri: "file:///shot.jpg", width: 3024, height: 4032, base64: "aGVsbG8=" });
	fixtures.getAvailableLensesAsync.mockReset().mockResolvedValue([
		{ deviceType: "AVCaptureDeviceTypeBuiltInTripleCamera", localizedName: "Back Triple Camera" },
		{ deviceType: NORMAL_LENS, localizedName: "Back Camera" },
	]);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});
afterEach(() => {
	act(() => { currentAttachPanel()?.resolve(null); });
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
});

function mountHost() {
	act(() => { renderer = create(<AttachPanelHost />); });
	return renderer!;
}

function byTestId(id: string): ReactTestInstance {
	return renderer!.root.find((node) => node.props.testID === id && typeof node.type === "string");
}
const camera = () => renderer!.root.findByType("CameraView" as never);

/** Opens the panel as takeAttachmentPhoto does, and lets the camera report ready. */
async function openPanel(base64 = true) {
	let taken!: ReturnType<typeof openCameraPanel>;
	act(() => { taken = openCameraPanel({ base64 }); });
	await act(async () => { await camera().props.onCameraReady(); });
	// Wrapped: an async function returning the promise would wait for the photo.
	return { taken };
}

/** Lets the close animation finish and the request settle. */
async function settled() {
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

const panelStyle = () => Object.assign({}, ...[byTestId("camera-panel").props.style].flat(2).filter(Boolean));
const shown = () => renderer!.root.findAllByType("CameraView" as never).length > 0;
/** The photo just taken, drawn over the camera, reports it is on screen. */
const stillDisplayed = () => act(() => { renderer!.root.findByType("Image" as never).props.onDisplay(); });
const rerender = () => act(() => { renderer!.update(<AttachPanelHost />); });
const panelMove = () => Object.assign({}, ...(panelStyle().transform as object[]));

const CARD = { x: 16, y: 700, width: 256, height: 162 };
const PLUS = { x: 21, y: 840, width: 34, height: 34 };
function cardOrigin(measureButton = vi.fn(async () => PLUS), backToMenu: PanelOrigin["backToMenu"] = vi.fn(async () => null)): PanelOrigin {
	return { card: CARD, cardCorner: 28, cardColor: "#27272a", measureButton, buttonColor: "#27272a", backToMenu };
}

describe("AttachPanelHost with the camera", () => {
	it("stays shut until a photo is asked for, then opens over the page", async () => {
		mountHost();
		expect(hasAttachPanelHost()).toBe(true);
		expect(renderer!.root.findAllByType("WindowOverlay" as never)).toHaveLength(0);
		await openPanel();
		expect(renderer!.root.findAllByType("WindowOverlay" as never)).toHaveLength(1);
		expect(renderer!.root.findAllByType("OverKeyboardView" as never)).toHaveLength(0);
		// With no keyboard up, one on its way would come up over the shutter.
		expect(fixtures.dismissKeyboard).toHaveBeenCalled();
		// Drawn in the same frame as the card it takes over from.
		expect(isAttachPanelDrawn()).toBe(true);
	});

	it("closes when the keyboard goes down under it on iOS, whose keyboard window takes the panel with it", async () => {
		fixtures.keyboardVisible = true;
		mountHost();
		let taken!: ReturnType<typeof openCameraPanel>;
		await act(async () => { taken = openCameraPanel({ base64: true }); });
		expect(fixtures.keyboardHidden).toHaveLength(1);
		act(() => fixtures.keyboardHidden[0]!());
		await expect(taken).resolves.toBeNull();
		expect(currentAttachPanel()).toBeNull();
	});

	it("drops a photo still being taken when the keyboard closes the panel, leaving the next photo's landing alone", async () => {
		fixtures.keyboardVisible = true;
		let finish!: (shot: unknown) => void;
		fixtures.takePictureAsync.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
		mountHost();
		const { taken } = await openPanel();
		act(() => { void byTestId("camera-panel-shutter").props.onPress(); });
		act(() => fixtures.keyboardHidden[0]!());
		await expect(taken).resolves.toBeNull();
		let nextEnded = false;
		const next = expectPhotoLanding(1000).then(() => { nextEnded = true; });
		await act(async () => { finish({ uri: "file:///late.jpg", width: 3024, height: 4032 }); });
		await settled();
		expect(nextEnded).toBe(false);
		expect(isExpectingPhoto()).toBe(true);
		endPhotoLanding();
		await next;
	});

	it("stays when the keyboard goes down under it on Android, where its window is its own", async () => {
		fixtures.platform.OS = "android";
		fixtures.keyboardVisible = true;
		mountHost();
		await openPanel();
		expect(fixtures.keyboardHidden).toHaveLength(0);
		expect(currentAttachPanel()).not.toBeNull();
	});

	it("opens over the keyboard when it is up, leaving it where it is", async () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
		fixtures.keyboardVisible = true;
		mountHost();
		await openPanel();
		const window = renderer!.root.findByProps({ testID: "attach-panel-over-keyboard" });
		expect(renderer!.root.findAllByType("OverKeyboardView" as never)).toHaveLength(1);
		expect(byTestId("camera-panel-shutter")).toBeDefined();
		expect(fixtures.dismissKeyboard).not.toHaveBeenCalled();
		// Its own window can show a frame or two late: the card stays until then.
		expect(isAttachPanelDrawn()).toBe(false);
		act(() => window.props.onLayout());
		act(() => frames.shift()!(0));
		expect(isAttachPanelDrawn()).toBe(false);
		act(() => frames.shift()!(0));
		expect(isAttachPanelDrawn()).toBe(true);
	});

	it("draws the preview at the photo's 3:4 with Back, the shutter and the options along its foot", async () => {
		mountHost();
		await openPanel();
		const frame = panelStyle();
		expect(frame.height / frame.width).toBeCloseTo(4 / 3, 1);
		expect(byTestId("camera-panel-back").props.accessibilityLabel).toBe("Back");
		expect(byTestId("camera-panel-shutter").props.accessibilityLabel).toBe("Take photo");
		expect(byTestId("camera-panel-options").props.actions.map((action: { title: string }) => action.title)).toEqual(["Flip Camera", "Flash"]);
	});

	it("starts as the attach menu's card when it was opened from it", () => {
		mountHost();
		handPanelOrigin(cardOrigin());
		act(() => { void openCameraPanel({ base64: true }); });
		expect(panelStyle()).toMatchObject({ left: CARD.x, top: CARD.y, width: CARD.width, height: CARD.height, borderTopLeftRadius: 28, borderTopRightRadius: 28, borderBottomLeftRadius: 28, borderBottomRightRadius: 28, backgroundColor: "#27272a" });
	});

	it("keeps the photo in place when the tile reports its spot before the photo is drawn", async () => {
		mountHost();
		handPanelOrigin(cardOrigin(vi.fn(async () => PLUS)));
		await openPanel();
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		act(() => { claimPhotoLanding("photo-1"); });
		const follow = landingFollow();
		expect(follow).not.toBeNull();
		// The write lands first, so the photo is drawn with the tile's place known.
		await act(async () => { follow!.value = { x: 24, y: 760, width: 80, height: 80, corner: 16 }; });
		rerender();
		const still = Object.assign({}, ...[byTestId("attach-panel-still").props.style].flat(2).filter(Boolean));
		for (const move of still.transform as Record<string, number>[]) {
			for (const value of Object.values(move)) expect(Number.isFinite(value)).toBe(true);
		}
		endPhotoLanding();
	});

	it("takes the photo in one tap, hands it to the composer at once, and flies it into its tile there", async () => {
		mountHost();
		const measureButton = vi.fn(async () => PLUS);
		handPanelOrigin(cardOrigin(measureButton));
		const { taken } = await openPanel();
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		expect(fixtures.tap).toHaveBeenCalledOnce();
		expect(fixtures.takePictureAsync).toHaveBeenCalledWith({ quality: 0.82, base64: true, imageType: "jpg", exif: false });
		// The panel blinks for the shutter; Android's own would whiten the whole window.
		expect(camera().props.animateShutter).toBe(false);
		// The composer has the photo while the panel is still carrying it.
		await expect(taken).resolves.toEqual({ uri: "file:///shot.jpg", width: 3024, height: 4032, mimeType: "image/jpeg", base64: "aGVsbG8=" });
		expect(shown()).toBe(true);
		expect(renderer!.root.findByType("Image" as never).props.source).toEqual({ uri: "file:///shot.jpg" });
		stillDisplayed();
		// The composer's tray adds the tile, keeps it hidden, and says where it is.
		act(() => { claimPhotoLanding("photo-1"); });
		expect(landingPhotoKey()).toBe("photo-1");
		photoTileShown("photo-1");
		await act(async () => { reportPhotoLanding("photo-1", { x: 24, y: 760, width: 80, height: 80, corner: 16 }); });
		await settled();
		// Landed: the tile shows again, and the photo stays over it until the tray has drawn it.
		expect(landingPhotoKey()).toBeNull();
		expect(shown()).toBe(true);
		await act(async () => { photoTileRevealed("photo-1"); });
		await settled();
		// Then the panel is gone, without a detour into the plus.
		expect(shown()).toBe(false);
		expect(measureButton).not.toHaveBeenCalled();
	});

	it("flies the photo only once it is drawn, so a blank never flies", async () => {
		mountHost();
		handPanelOrigin(cardOrigin(vi.fn(async () => PLUS)));
		await openPanel();
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		act(() => { claimPhotoLanding("photo-1"); });
		photoTileShown("photo-1");
		await act(async () => { reportPhotoLanding("photo-1", { x: 24, y: 760, width: 80, height: 80, corner: 16 }); });
		await settled();
		// Still waiting on the photo: the tile stays hidden and the panel in place.
		expect(landingPhotoKey()).toBe("photo-1");
		stillDisplayed();
		await settled();
		expect(landingPhotoKey()).toBeNull();
	});

	it("goes into the plus instead when no tile turns up for the photo", async () => {
		mountHost();
		const measureButton = vi.fn(async () => PLUS);
		handPanelOrigin(cardOrigin(measureButton));
		const { taken } = await openPanel();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
			stillDisplayed();
			await act(async () => { await vi.advanceTimersByTimeAsync(400); });
			expect(measureButton).not.toHaveBeenCalled();
			await act(async () => { await vi.advanceTimersByTimeAsync(400); });
		} finally {
			vi.useRealTimers();
		}
		await settled();
		expect(measureButton).toHaveBeenCalledOnce();
		expect(shown()).toBe(false);
		await expect(taken).resolves.toMatchObject({ uri: "file:///shot.jpg" });
	});

	it("reads no data for a caller that reads the file itself", async () => {
		mountHost();
		const { taken } = await openPanel(false);
		fixtures.takePictureAsync.mockResolvedValue({ uri: "file:///shot.jpg", width: 3024, height: 4032 });
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		expect(fixtures.takePictureAsync).toHaveBeenCalledWith(expect.objectContaining({ base64: false }));
		await settled();
		await expect(taken).resolves.toMatchObject({ base64: null });
	});

	it("holds the shutter until the camera is ready", () => {
		mountHost();
		act(() => { void openCameraPanel({ base64: true }); });
		expect(byTestId("camera-panel-shutter").props.disabled).toBe(true);
	});

	it("goes back into the attach menu's card on Back, which opens it there", async () => {
		const measureButton = vi.fn(async () => PLUS);
		const reopen = vi.fn();
		const backToMenu = vi.fn(async () => ({ card: { x: 16, y: 820, width: 256, height: 162 }, corner: 28, color: "#27272a", open: reopen }));
		mountHost();
		handPanelOrigin(cardOrigin(measureButton, backToMenu));
		let taken!: ReturnType<typeof openCameraPanel>;
		await act(async () => { taken = openCameraPanel({ base64: true }); });
		await act(async () => { byTestId("camera-panel-back").props.onPress(); });
		await settled();
		await expect(taken).resolves.toBeNull();
		expect(backToMenu).toHaveBeenCalledOnce();
		expect(reopen).toHaveBeenCalledOnce();
		// It went into the card, not the plus.
		expect(measureButton).not.toHaveBeenCalled();
	});

	it("closes into the plus on a tap outside, and on Back with no menu to go back to", async () => {
		for (const leave of ["camera-panel-outside", "camera-panel-back"]) {
			const measureButton = vi.fn(async () => PLUS);
			const backToMenu = vi.fn(async () => null);
			mountHost();
			handPanelOrigin(cardOrigin(measureButton, backToMenu));
			let taken!: ReturnType<typeof openCameraPanel>;
			await act(async () => { taken = openCameraPanel({ base64: true }); });
			await act(async () => { byTestId(leave).props.onPress(); });
			await settled();
			await expect(taken).resolves.toBeNull();
			expect(measureButton).toHaveBeenCalledOnce();
			expect(backToMenu).toHaveBeenCalledTimes(leave.endsWith("back") ? 1 : 0);
			act(() => renderer?.unmount());
		}
	});

	it("closes without a photo from Back, a tap above it and Android's back", async () => {
		mountHost();
		for (const close of [
			() => byTestId("camera-panel-back").props.onPress(),
			() => byTestId("camera-panel-outside").props.onPress(),
			() => fixtures.back.at(-1)!(),
		]) {
			const { taken } = await openPanel();
			act(() => { close(); });
			await settled();
			await expect(taken).resolves.toBeNull();
		}
		expect(fixtures.takePictureAsync).not.toHaveBeenCalled();
	});

	it("closes when dragged far enough down or towards a bottom corner, with a tick as it gets there", async () => {
		mountHost();
		for (const [x, y] of [[0, 140], [-110, 110], [110, 110]]) {
			const { taken } = await openPanel();
			act(() => fixtures.pan.onUpdate({ translationX: x / 4, translationY: y / 4 }));
			expect(fixtures.select).not.toHaveBeenCalled();
			act(() => fixtures.pan.onUpdate({ translationX: x, translationY: y }));
			expect(fixtures.select).toHaveBeenCalledOnce();
			act(() => fixtures.pan.onEnd({ translationX: x, translationY: y, velocityX: 0, velocityY: 0 }));
			await settled();
			await expect(taken).resolves.toBeNull();
			fixtures.select.mockClear();
		}
	});

	it("never moves up or across, and stays open when dragged that way", async () => {
		mountHost();
		await openPanel();
		await act(async () => fixtures.pan.onUpdate({ translationX: 40, translationY: -300 }));
		rerender();
		expect(panelMove()).toMatchObject({ translateX: 0, translateY: 0 });
		await act(async () => fixtures.pan.onUpdate({ translationX: -200, translationY: 60 }));
		rerender();
		expect(panelMove()).toMatchObject({ translateX: -60, translateY: 60 });
		for (const [x, y] of [[0, -300], [300, 0], [-300, -300]]) {
			act(() => fixtures.pan.onUpdate({ translationX: x, translationY: y }));
			act(() => fixtures.pan.onEnd({ translationX: x, translationY: y, velocityX: x * 5, velocityY: y * 5 }));
			await settled();
			expect(currentAttachPanel()).not.toBeNull();
		}
		expect(fixtures.select).not.toHaveBeenCalled();
	});

	it("closes when flung away, and springs back from a short slow drag", async () => {
		mountHost();
		const { taken } = await openPanel();
		act(() => fixtures.pan.onUpdate({ translationX: 30, translationY: 10 }));
		act(() => fixtures.pan.onEnd({ translationX: 30, translationY: 10, velocityX: 100, velocityY: 0 }));
		await settled();
		expect(currentAttachPanel()).not.toBeNull();
		act(() => fixtures.pan.onUpdate({ translationX: 0, translationY: 30 }));
		act(() => fixtures.pan.onEnd({ translationX: 0, translationY: 30, velocityX: 0, velocityY: 1600 }));
		await settled();
		await expect(taken).resolves.toBeNull();
	});

	it("says the photo couldn't be taken when the camera fails", async () => {
		mountHost();
		const { taken } = await openPanel();
		fixtures.takePictureAsync.mockRejectedValue(new Error("native"));
		const failed = expect(taken).rejects.toThrow(CAMERA_CAPTURE_FAILED);
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		await settled();
		await failed;
	});

	it("says there is no camera when the preview can't start", async () => {
		mountHost();
		let taken!: ReturnType<typeof openCameraPanel>;
		act(() => { taken = openCameraPanel({ base64: true }); });
		const failed = expect(taken).rejects.toThrow(CAMERA_UNAVAILABLE);
		act(() => camera().props.onMountError({ message: "Camera could not be started" }));
		await settled();
		await failed;
	});

	it("starts a camera that hasn't come up again, then says there is none", async () => {
		mountHost();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let taken!: ReturnType<typeof openCameraPanel>;
		try {
			act(() => { taken = openCameraPanel({ base64: true }); });
			const failed = expect(taken).rejects.toThrow(CAMERA_UNAVAILABLE);
			const first = camera();
			await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
			const second = camera();
			expect(second).not.toBe(first);
			await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
			expect(camera()).not.toBe(second);
			expect(shown()).toBe(true);
			await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
			await failed;
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves a running camera alone", async () => {
		mountHost();
		await openPanel();
		const running = camera();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
		} finally {
			vi.useRealTimers();
		}
		expect(camera()).toBe(running);
		expect(currentAttachPanel()).not.toBeNull();
	});

	it("stays open when a running camera is reset and restarts itself", async () => {
		mountHost();
		await openPanel();
		act(() => camera().props.onMountError({ message: "Camera session was reset" }));
		await settled();
		expect(shown()).toBe(true);
	});

	it("asks for the 1x lens on iOS from the start, so it never jumps from the widest", () => {
		mountHost();
		act(() => { void openCameraPanel({ base64: true }); });
		expect(camera().props.selectedLens).toBe(NORMAL_LENS);
		expect(fixtures.getAvailableLensesAsync).not.toHaveBeenCalled();
		fixtures.platform.OS = "android";
		rerender();
		expect(camera().props.selectedLens).toBeUndefined();
	});

	it("flips the camera and sets the flash from its options, with no flash on the front camera", async () => {
		mountHost();
		await openPanel();
		const options = () => byTestId("camera-panel-options");
		const choose = (event: string) => act(() => options().props.onPressAction({ nativeEvent: { event } }));
		const flash = () => options().props.actions.find((action: { id: string }) => action.id === "flash");
		expect(camera().props.facing).toBe("back");
		expect(camera().props.flash).toBe("off");
		expect(flash().subactions.map((action: { title: string; state: string }) => [action.title, action.state])).toEqual([["Off", "on"], ["Auto", "off"], ["On", "off"]]);
		choose("flash-auto");
		expect(camera().props.flash).toBe("auto");
		expect(flash().subactions.find((action: { title: string }) => action.title === "Auto").state).toBe("on");
		choose("flip");
		expect(camera().props.facing).toBe("front");
		expect(flash()).toBeUndefined();
		choose("flip");
		expect(camera().props.facing).toBe("back");
	});
});

// The mocks run scheduleOnRN's function in place; the real one rejects a
// function made inside a worklet, and the app's JS stops with it.
describe("animation callbacks", () => {
	it("hand JS work to scheduleOnRN by reference only", () => {
		for (const file of ["CameraPanel.tsx", "PhotoPanel.tsx", "useAttachPanel.tsx", "ChatAttachmentMenu.tsx"]) {
			const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
			expect(source, file).not.toMatch(/scheduleOnRN\(\s*(\(|function|async)/);
		}
	});
});
