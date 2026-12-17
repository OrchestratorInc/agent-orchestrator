import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	platform: { OS: "ios" as "ios" | "android" },
	insets: { top: 59, bottom: 34, left: 0, right: 0 },
	dismissKeyboard: vi.fn(),
	tap: vi.fn(),
	takePictureAsync: vi.fn(),
	getAvailableLensesAsync: vi.fn(),
}));
vi.mock("react-native", async () => {
	const { createElement } = await import("react");
	type PressableProps = { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode); style?: unknown };
	return {
		Keyboard: { dismiss: fixtures.dismissKeyboard },
		Modal: "Modal",
		Platform: fixtures.platform,
		Pressable: ({ children, style: _style, ...props }: PressableProps) => createElement("Pressable", props, typeof children === "function" ? children({ pressed: false }) : children),
		StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: { position: "absolute" } },
		View: "View",
		useWindowDimensions: () => ({ width: 440, height: 956 }),
	};
});
vi.mock("react-native-gesture-handler", async () => {
	const { createElement } = await import("react");
	const chain: Record<string, unknown> = {};
	for (const name of ["runOnJS", "onStart", "onUpdate", "onEnd"]) chain[name] = () => chain;
	return {
		Gesture: { Pinch: () => chain },
		GestureDetector: ({ children }: { children: ReactNode }) => children,
		GestureHandlerRootView: ({ children, ...props }: { children?: ReactNode }) => createElement("GestureRoot", props, children),
	};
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
vi.mock("@expo/ui/community/menu", async () => {
	const { createElement } = await import("react");
	return { MenuView: ({ children, ...props }: { children?: ReactNode }) => createElement("MenuView", props, children) };
});
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../haptics", () => ({ haptics: { tap: fixtures.tap } }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));

import { CameraPanelHost } from "./CameraPanel";
import { CAMERA_CAPTURE_FAILED, CAMERA_UNAVAILABLE, currentCameraPanel, openCameraPanel } from "./cameraPanelStore";
import { NORMAL_LENS } from "../cameraLens";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.platform.OS = "ios";
	fixtures.dismissKeyboard.mockClear();
	fixtures.tap.mockClear();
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
	act(() => { currentCameraPanel()?.resolve(null); });
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
});

function mountHost() {
	act(() => { renderer = create(<CameraPanelHost />); });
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

describe("CameraPanelHost", () => {
	it("stays shut until a photo is asked for, then rises from the foot of the screen", async () => {
		mountHost();
		const modal = renderer!.root.findByType("Modal" as never);
		expect(modal.props.visible).toBe(false);
		expect(modal.props.transparent).toBe(true);
		expect(modal.props.animationType).toBe("slide");
		expect(renderer!.root.findAllByType("CameraView" as never)).toHaveLength(0);
		await openPanel();
		expect(renderer!.root.findByType("Modal" as never).props.visible).toBe(true);
		// The keyboard's window would sit over the shutter.
		expect(fixtures.dismissKeyboard).toHaveBeenCalled();
	});

	it("draws the preview at the photo's 3:4 with Close, the shutter and the options along its foot", async () => {
		mountHost();
		await openPanel();
		const panel = byTestId("camera-panel");
		const frame = Object.assign({}, ...[panel.props.style].flat(2).filter(Boolean));
		expect(frame.height / frame.width).toBeCloseTo(4 / 3, 1);
		expect(byTestId("camera-panel-close").props.accessibilityLabel).toBe("Close camera");
		expect(byTestId("camera-panel-shutter").props.accessibilityLabel).toBe("Take photo");
		expect(byTestId("camera-panel-options").props.actions.map((action: { title: string }) => action.title)).toEqual(["Flip Camera", "Flash"]);
	});

	it("takes the photo in one tap, with a tap felt, and closes with it", async () => {
		mountHost();
		const { taken } = await openPanel();
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		expect(fixtures.tap).toHaveBeenCalledOnce();
		expect(fixtures.takePictureAsync).toHaveBeenCalledWith({ quality: 0.82, base64: true, imageType: "jpg", exif: false });
		await expect(taken).resolves.toEqual({ uri: "file:///shot.jpg", width: 3024, height: 4032, mimeType: "image/jpeg", base64: "aGVsbG8=" });
		expect(renderer!.root.findByType("Modal" as never).props.visible).toBe(false);
	});

	it("reads no data for a caller that reads the file itself", async () => {
		mountHost();
		const { taken } = await openPanel(false);
		fixtures.takePictureAsync.mockResolvedValue({ uri: "file:///shot.jpg", width: 3024, height: 4032 });
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		expect(fixtures.takePictureAsync).toHaveBeenCalledWith(expect.objectContaining({ base64: false }));
		await expect(taken).resolves.toMatchObject({ base64: null });
	});

	it("holds the shutter until the camera is ready", () => {
		mountHost();
		act(() => { void openCameraPanel({ base64: true }); });
		expect(byTestId("camera-panel-shutter").props.disabled).toBe(true);
	});

	it("closes without a photo from Close, a tap above it and Back", async () => {
		mountHost();
		for (const close of [
			() => byTestId("camera-panel-close").props.onPress(),
			() => byTestId("camera-panel-outside").props.onPress(),
			() => renderer!.root.findByType("Modal" as never).props.onRequestClose(),
		]) {
			const { taken } = await openPanel();
			act(() => close());
			await expect(taken).resolves.toBeNull();
		}
		expect(fixtures.takePictureAsync).not.toHaveBeenCalled();
	});

	it("says the photo couldn't be taken when the camera fails", async () => {
		mountHost();
		const { taken } = await openPanel();
		fixtures.takePictureAsync.mockRejectedValue(new Error("native"));
		const failed = expect(taken).rejects.toThrow(CAMERA_CAPTURE_FAILED);
		await act(async () => { byTestId("camera-panel-shutter").props.onPress(); });
		await failed;
	});

	it("says there is no camera when the preview can't start", async () => {
		mountHost();
		let taken!: ReturnType<typeof openCameraPanel>;
		act(() => { taken = openCameraPanel({ base64: true }); });
		const failed = expect(taken).rejects.toThrow(CAMERA_UNAVAILABLE);
		act(() => camera().props.onMountError({ message: "Camera could not be started" }));
		await failed;
	});

	it("stays open when a running camera is reset and restarts itself", async () => {
		mountHost();
		await openPanel();
		act(() => camera().props.onMountError({ message: "Camera session was reset" }));
		expect(renderer!.root.findByType("Modal" as never).props.visible).toBe(true);
	});

	it("opens on the 1x lens on iOS rather than the widest", async () => {
		mountHost();
		await openPanel();
		expect(camera().props.selectedLens).toBe(NORMAL_LENS);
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
