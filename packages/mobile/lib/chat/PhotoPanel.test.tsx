import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	/** The field the keyboard is up for as a panel opens, if any. */
	field: null as { focus: ReturnType<typeof vi.fn> } | null,
	tap: vi.fn(),
	select: vi.fn(),
	recentPhotos: vi.fn(),
	readLibraryPhoto: vi.fn(),
	back: [] as (() => boolean)[],
	pan: {} as Record<string, (event: Record<string, number>, success?: boolean) => void>,
	detected: [] as unknown[],
}));
vi.mock("react-native", async () => {
	const { createElement, Fragment } = await import("react");
	type PressableProps = { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode); style?: unknown };
	type ListProps = { data: unknown[]; renderItem(info: { item: unknown; index: number }): ReactNode; keyExtractor(item: unknown): string };
	return {
		ActivityIndicator: "ActivityIndicator",
		FlatList: ({ data, renderItem, keyExtractor, ...props }: ListProps) => createElement(
			"FlatList",
			props,
			data.map((item, index) => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item, index }))),
		),
		BackHandler: {
			addEventListener: (_name: string, listener: () => boolean) => {
				fixtures.back.push(listener);
				return { remove: () => { fixtures.back = fixtures.back.filter((entry) => entry !== listener); } };
			},
		},
		Keyboard: { dismiss: () => {} },
		TextInput: { State: { currentlyFocusedInput: () => fixtures.field } },
		Platform: { OS: "ios" },
		Pressable: ({ children, style: _style, ...props }: PressableProps) => createElement("Pressable", props, typeof children === "function" ? children({ pressed: false }) : children),
		StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: { position: "absolute" } },
		Text: "Text",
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
		default: {
			View: ({ children, ...props }: { children?: ReactNode }) => React.createElement("AnimatedView", props, children),
		},
		Easing: { bezier: () => (value: number) => value, out: (easing: unknown) => easing, quad: null },
		interpolateColor: (value: number, _input: number[], output: string[]) => (value < 1 ? output[0] : output[1]),
		useSharedValue: (value: unknown) => React.useRef({ value }).current,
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
		Gesture: { Native: () => chain(), Pinch: () => chain(), Pan: () => chain(fixtures.pan), Simultaneous: (...gestures: unknown[]) => gestures },
		GestureDetector: ({ children, gesture }: { children: ReactNode; gesture: unknown }) => {
			fixtures.detected.push(gesture);
			return children;
		},
	};
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 59, bottom: 34, left: 0, right: 0 }) }));
vi.mock("expo-image", async () => {
	const { createElement } = await import("react");
	return { Image: (props: object) => createElement("Image", props) };
});
vi.mock("../WindowOverlay", async () => {
	const { createElement } = await import("react");
	return { WindowOverlay: ({ children }: { children?: ReactNode }) => createElement("WindowOverlay", null, children) };
});
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../haptics", () => ({ haptics: { tap: fixtures.tap, select: fixtures.select } }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("./CameraPanel", () => ({ CameraPanel: "CameraPanel" }));
vi.mock("./photoLibrary", () => ({ recentPhotos: fixtures.recentPhotos, readLibraryPhoto: fixtures.readLibraryPhoto }));

import { AttachPanelHost } from "./AttachPanelHost";
import { currentAttachPanel, handPanelOrigin, openPhotoPanel, type PanelOrigin } from "./attachPanelStore";
import { claimPhotoLanding, landingPhotoKey, photoTileRevealed, photoTileShown, reportPhotoLanding } from "./photoLanding";
import { PHOTO_READ_FAILED } from "./PhotoPanel";

const library = (count: number, from = 0) => Array.from({ length: count }, (_, index) => ({
	id: `asset-${from + index}`,
	uri: `ph://asset-${from + index}`,
	width: 4032,
	height: 3024,
	fileName: `IMG_${from + index}.HEIC`,
}));
const read = { uri: "file:///cache/chosen.jpg", width: 4032, height: 3024, mimeType: "image/jpeg", base64: "aGVsbG8=", fileName: "IMG_0.jpg" };

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.tap.mockClear();
	fixtures.select.mockClear();
	fixtures.back = [];
	fixtures.field = null;
	fixtures.pan = {};
	fixtures.detected = [];
	fixtures.recentPhotos.mockReset().mockImplementation(async (after?: string | null) => (after ? { photos: library(3, 6), next: null } : { photos: library(6), next: "asset-5" }));
	fixtures.readLibraryPhoto.mockReset().mockResolvedValue(read);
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

function byTestId(id: string): ReactTestInstance {
	return renderer!.root.find((node) => node.props.testID === id && typeof node.type === "string");
}
const shown = () => renderer!.root.findAll((node) => node.props.testID === "photo-panel" && typeof node.type === "string").length > 0;
const cells = () => renderer!.root.findAll((node) => typeof node.type === "string" && String(node.props.testID).startsWith("photo-panel-photo-"));
const panelStyle = () => Object.assign({}, ...[byTestId("photo-panel").props.style].flat(2).filter(Boolean));

/** Opens the panel as pickAttachmentPhotos does, once the first page is in. */
async function openPanel(base64 = true) {
	act(() => { renderer = create(<AttachPanelHost />); });
	let chosen!: ReturnType<typeof openPhotoPanel>;
	await act(async () => { chosen = openPhotoPanel({ base64 }); });
	return { chosen };
}

async function settled() {
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

const CARD = { x: 16, y: 700, width: 256, height: 162 };
const PLUS = { x: 21, y: 840, width: 34, height: 34 };
function cardOrigin(measureButton = vi.fn(async () => PLUS), backToMenu: PanelOrigin["backToMenu"] = vi.fn(async () => null)): PanelOrigin {
	return { card: CARD, cardCorner: 28, cardColor: "#27272a", measureButton, buttonColor: "#27272a", backToMenu };
}

describe("PhotoPanel", () => {
	it("shows the newest photos in a grid of three, with Back and All Photos along its foot", async () => {
		await openPanel();
		expect(fixtures.recentPhotos).toHaveBeenCalledWith(null);
		expect(cells().map((cell) => cell.props.testID)).toEqual(library(6).map((photo) => `photo-panel-photo-${photo.id}`));
		expect(byTestId("photo-panel-grid").props.numColumns).toBe(3);
		expect(byTestId("photo-panel-back").props.accessibilityLabel).toBe("Back");
		expect(byTestId("photo-panel-all").props.accessibilityLabel).toBe("All Photos");
	});

	it("loads the next page as the grid nears its end, and stops at the last", async () => {
		await openPanel();
		await act(async () => { byTestId("photo-panel-grid").props.onEndReached(); });
		expect(fixtures.recentPhotos).toHaveBeenLastCalledWith("asset-5");
		expect(cells()).toHaveLength(9);
		await act(async () => { byTestId("photo-panel-grid").props.onEndReached(); });
		expect(fixtures.recentPhotos).toHaveBeenCalledTimes(2);
	});

	it("says so when there are no photos to show", async () => {
		fixtures.recentPhotos.mockResolvedValue({ photos: [], next: null });
		await openPanel();
		expect(renderer!.root.findAllByType("Text" as never).map((text) => text.props.children)).toContain("No photos to show");
	});

	it("starts as the attach menu's card when it was opened from it", async () => {
		act(() => { renderer = create(<AttachPanelHost />); });
		handPanelOrigin(cardOrigin());
		act(() => { void openPhotoPanel({ base64: true }); });
		expect(panelStyle()).toMatchObject({ left: CARD.x, top: CARD.y, width: CARD.width, height: CARD.height, borderRadius: 28, backgroundColor: "#27272a" });
		await settled();
	});

	it("attaches a photo in one tap and flies it into its tile in the composer", async () => {
		const measureButton = vi.fn(async () => PLUS);
		act(() => { renderer = create(<AttachPanelHost />); });
		handPanelOrigin(cardOrigin(measureButton));
		let chosen!: ReturnType<typeof openPhotoPanel>;
		await act(async () => { chosen = openPhotoPanel({ base64: true }); });
		await act(async () => { cells()[0].props.onPress(); });
		expect(fixtures.tap).toHaveBeenCalledOnce();
		expect(fixtures.readLibraryPhoto).toHaveBeenCalledWith(library(1)[0], { base64: true });
		await expect(chosen).resolves.toEqual(read);
		// The chosen photo fills the panel while it is carried to the composer.
		const still = renderer!.root.find((node) => node.props.testID === "attach-panel-still").findByType("Image" as never);
		expect(still.props.source).toEqual({ uri: "ph://asset-0" });
		act(() => { still.props.onDisplay(); });
		act(() => { claimPhotoLanding("photo-1"); });
		photoTileShown("photo-1");
		await act(async () => { reportPhotoLanding("photo-1", { x: 24, y: 760, width: 80, height: 80, corner: 16 }); });
		await settled();
		expect(landingPhotoKey()).toBeNull();
		await act(async () => { photoTileRevealed("photo-1"); });
		await settled();
		expect(shown()).toBe(false);
		expect(measureButton).not.toHaveBeenCalled();
	});

	it("takes only the first tap", async () => {
		const { chosen } = await openPanel();
		await act(async () => {
			cells()[0].props.onPress();
			cells()[1].props.onPress();
		});
		expect(fixtures.readLibraryPhoto).toHaveBeenCalledOnce();
		await expect(chosen).resolves.toEqual(read);
	});

	it("reads no data for a caller that reads the file itself", async () => {
		await openPanel(false);
		await act(async () => { cells()[2].props.onPress(); });
		expect(fixtures.readLibraryPhoto).toHaveBeenCalledWith(library(3)[2], { base64: false });
	});

	it("closes and says why when the photo can't be read", async () => {
		fixtures.readLibraryPhoto.mockRejectedValue(new Error("iCloud"));
		const { chosen } = await openPanel();
		const failed = expect(chosen).rejects.toThrow(PHOTO_READ_FAILED);
		await act(async () => { cells()[0].props.onPress(); });
		await settled();
		await failed;
		expect(shown()).toBe(false);
	});

	it("closes for the system picker on All Photos", async () => {
		const { chosen } = await openPanel();
		act(() => { byTestId("photo-panel-all").props.onPress(); });
		await settled();
		await expect(chosen).resolves.toBe("library");
		expect(shown()).toBe(false);
	});

	it("goes back into the attach menu's card on Back, which opens it there", async () => {
		const measureButton = vi.fn(async () => PLUS);
		const reopen = vi.fn();
		const backToMenu = vi.fn(async () => ({ card: { x: 16, y: 820, width: 256, height: 162 }, corner: 28, color: "#27272a", open: reopen }));
		act(() => { renderer = create(<AttachPanelHost />); });
		handPanelOrigin(cardOrigin(measureButton, backToMenu));
		let chosen!: ReturnType<typeof openPhotoPanel>;
		await act(async () => { chosen = openPhotoPanel({ base64: true }); });
		await act(async () => { byTestId("photo-panel-back").props.onPress(); });
		await settled();
		await expect(chosen).resolves.toBeNull();
		expect(backToMenu).toHaveBeenCalledOnce();
		expect(reopen).toHaveBeenCalledOnce();
		// It went into the card, not the plus.
		expect(measureButton).not.toHaveBeenCalled();
	});

	it("brings the keyboard back for the field it was up for, going back to where the menu was with it up", async () => {
		const focus = vi.fn();
		fixtures.field = { focus };
		const reopen = vi.fn();
		const backToMenu = vi.fn(async () => ({ card: CARD, corner: 28, color: "#27272a", open: reopen }));
		act(() => { renderer = create(<AttachPanelHost />); });
		handPanelOrigin(cardOrigin(undefined, backToMenu));
		let chosen!: ReturnType<typeof openPhotoPanel>;
		await act(async () => { chosen = openPhotoPanel({ base64: true }); });
		await act(async () => { byTestId("photo-panel-back").props.onPress(); });
		await settled();
		await expect(chosen).resolves.toBeNull();
		expect(backToMenu).toHaveBeenCalledWith(true);
		expect(focus).toHaveBeenCalledOnce();
		expect(reopen).toHaveBeenCalledOnce();
	});

	it("brings the keyboard back on a tap outside too, closing into the plus where it was with it up", async () => {
		const focus = vi.fn();
		fixtures.field = { focus };
		const measureButton = vi.fn(async () => PLUS);
		act(() => { renderer = create(<AttachPanelHost />); });
		handPanelOrigin(cardOrigin(measureButton));
		let chosen!: ReturnType<typeof openPhotoPanel>;
		await act(async () => { chosen = openPhotoPanel({ base64: true }); });
		await act(async () => { byTestId("photo-panel-outside").props.onPress(); });
		await settled();
		await expect(chosen).resolves.toBeNull();
		expect(measureButton).toHaveBeenCalledWith(true);
		expect(focus).toHaveBeenCalledOnce();
	});

	it("leaves the keyboard down for the system picker", async () => {
		const focus = vi.fn();
		fixtures.field = { focus };
		const measureButton = vi.fn(async () => PLUS);
		act(() => { renderer = create(<AttachPanelHost />); });
		handPanelOrigin(cardOrigin(measureButton));
		let chosen!: ReturnType<typeof openPhotoPanel>;
		await act(async () => { chosen = openPhotoPanel({ base64: true }); });
		await act(async () => { byTestId("photo-panel-all").props.onPress(); });
		await settled();
		await expect(chosen).resolves.toBe("library");
		expect(measureButton).toHaveBeenCalledWith(false);
		expect(focus).not.toHaveBeenCalled();
	});

	it("measures the menu where it is now when the keyboard wasn't up", async () => {
		const backToMenu = vi.fn(async () => null);
		const measureButton = vi.fn(async () => PLUS);
		act(() => { renderer = create(<AttachPanelHost />); });
		handPanelOrigin(cardOrigin(measureButton, backToMenu));
		let chosen!: ReturnType<typeof openPhotoPanel>;
		await act(async () => { chosen = openPhotoPanel({ base64: true }); });
		await act(async () => { byTestId("photo-panel-back").props.onPress(); });
		await settled();
		await expect(chosen).resolves.toBeNull();
		expect(backToMenu).toHaveBeenCalledWith(false);
		expect(measureButton).toHaveBeenCalledWith(false);
	});

	it("closes into the plus on a tap outside, and on Back with no menu to go back to", async () => {
		for (const leave of ["photo-panel-outside", "photo-panel-back"]) {
			const measureButton = vi.fn(async () => PLUS);
			const backToMenu = vi.fn(async () => null);
			act(() => { renderer = create(<AttachPanelHost />); });
			handPanelOrigin(cardOrigin(measureButton, backToMenu));
			let chosen!: ReturnType<typeof openPhotoPanel>;
			await act(async () => { chosen = openPhotoPanel({ base64: true }); });
			await act(async () => { byTestId(leave).props.onPress(); });
			await settled();
			await expect(chosen).resolves.toBeNull();
			expect(measureButton).toHaveBeenCalledOnce();
			expect(backToMenu).toHaveBeenCalledTimes(leave.endsWith("back") ? 1 : 0);
			act(() => renderer?.unmount());
		}
	});

	it("closes without a photo from Back, a tap above it and Android's back", async () => {
		for (const close of [
			() => byTestId("photo-panel-back").props.onPress(),
			() => byTestId("photo-panel-outside").props.onPress(),
			() => fixtures.back.at(-1)!(),
		]) {
			const { chosen } = await openPanel();
			act(() => { close(); });
			await settled();
			await expect(chosen).resolves.toBeNull();
			act(() => renderer?.unmount());
		}
		expect(fixtures.readLibraryPhoto).not.toHaveBeenCalled();
	});

	it("tells the grid where each row of three sits, by row", async () => {
		await openPanel();
		const { getItemLayout } = byTestId("photo-panel-grid").props as { getItemLayout(data: unknown, row: number): { length: number; offset: number } };
		const first = getItemLayout(null, 1).offset;
		expect(first).toBeGreaterThan(0);
		expect(getItemLayout(null, 30).offset).toBeCloseTo(first * 30);
	});

	it("is never dragged away, so a swipe down the grid only scrolls it", async () => {
		await openPanel();
		expect(fixtures.detected).toEqual([]);
		expect(byTestId("photo-panel-grid").props.bounces).toBeUndefined();
		expect(shown()).toBe(true);
	});
});
