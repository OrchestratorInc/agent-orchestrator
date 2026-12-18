import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Rect = { x: number; y: number; width: number; height: number };
const fixtures = vi.hoisted(() => ({
	platform: { OS: "ios" as "ios" | "android" },
	/** Whether this platform draws its own recent photos (iOS). */
	photoPanel: false,
	back: [] as (() => boolean)[],
	focus: vi.fn(),
	/** Where each measured view is in the window, by testID. */
	rects: {} as Record<string, Rect>,
}));
vi.mock("react-native", async () => {
	const { createElement, forwardRef, useImperativeHandle } = await import("react");
	type Props = { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode); style?: unknown; testID?: string };
	const measurable = (name: string) => forwardRef<unknown, Props>(({ children, style, ...props }, ref) => {
		useImperativeHandle(ref, () => ({
			measureInWindow: (done: (x: number, y: number, width: number, height: number) => void) => {
				const rect = fixtures.rects[props.testID ?? ""] ?? { x: 0, y: 0, width: 0, height: 0 };
				done(rect.x, rect.y, rect.width, rect.height);
			},
		}));
		const resolved = typeof style === "function" ? style({ pressed: false }) : style;
		return createElement(name, { ...props, style: resolved }, typeof children === "function" ? children({ pressed: false }) : children);
	});
	return {
		AccessibilityInfo: { sendAccessibilityEvent: fixtures.focus },
		BackHandler: {
			addEventListener: (_name: string, listener: () => boolean) => {
				fixtures.back.push(listener);
				return { remove: () => { fixtures.back = fixtures.back.filter((entry) => entry !== listener); } };
			},
		},
		Platform: fixtures.platform,
		Pressable: measurable("Pressable"),
		StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: { position: "absolute" }, hairlineWidth: 0.5 },
		Text: "Text",
		View: measurable("View"),
		useWindowDimensions: () => ({ width: 402, height: 874 }),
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
		Easing: { bezier: () => (value: number) => value },
		useSharedValue: (value: unknown) => React.useRef({ value }).current,
		useAnimatedStyle: (style: () => unknown) => style(),
		withSpring: settle,
		withTiming: settle,
	};
});
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 62, bottom: 34, left: 0, right: 0 }) }));
vi.mock("../WindowOverlay", async () => {
	const { createElement } = await import("react");
	return { WindowOverlay: ({ children }: { children?: ReactNode }) => createElement("WindowOverlay", null, children) };
});
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: fixtures.platform.OS === "android" ? { color: "ripple" } : undefined, pressed: undefined }) }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("./photoLibrary", () => ({
	get PHOTO_PANEL_AVAILABLE() {
		return fixtures.photoPanel;
	},
}));
vi.mock("../ThemeProvider", () => ({
	useTheme: () => ({ bgElevated: "#27272a", textPrimary: "#fafafa", textSecondary: "#a1a1aa", borderSubtle: "#3f3f46" }),
	useThemeState: () => ({ scheme: "dark" }),
}));

import { CARD_PADDING, cardRowHeight } from "./attachCardLayout";
import { beginPanelAsk, currentAttachPanel, endPanelAsk, openCameraPanel, openPhotoPanel } from "./attachPanelStore";
import { ChatAttachmentMenu } from "./ChatAttachmentMenu";

const PLUS_TARGET = { x: 10, y: 796, width: 44, height: 44 };
const PLUS_DISC = { x: 15, y: 801, width: 34, height: 34 };

let renderer: ReactTestRenderer | undefined;
const pickers = { onTakePhoto: vi.fn(), onChoosePhoto: vi.fn(), onChooseFile: vi.fn() };
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.platform.OS = "ios";
	fixtures.photoPanel = false;
	fixtures.back = [];
	fixtures.focus.mockClear();
	fixtures.rects = { "chat-attachment-menu": PLUS_TARGET, "chat-attachment-disc": PLUS_DISC };
	for (const picker of Object.values(pickers)) picker.mockReset();
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});
afterEach(() => {
	act(() => { currentAttachPanel()?.resolve(null); });
	endPanelAsk();
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
});

function menu(props: { disabled?: boolean; canAttachFile?: boolean } = {}) {
	return <ChatAttachmentMenu disabled={props.disabled ?? false} canAttachFile={props.canAttachFile ?? true} {...pickers} />;
}

const find = (id: string): ReactTestInstance => renderer!.root.find((node) => node.props.testID === id && typeof node.type === "string");
const card = () => renderer!.root.findAll((node) => node.props.testID === "attach-card" && typeof node.type === "string")[0];
const rowLabels = () => card()!.findAllByType("Text" as never).map((node) => node.children.join(""));
const cardStyle = () => Object.assign({}, ...[card()!.props.style].flat(2).filter(Boolean));

/** Taps the plus and waits for it to be measured and the card to open. */
async function openCard() {
	await act(async () => { find("chat-attachment-menu").props.onPress(); });
}
/** Lets the closing animation finish. */
async function settled() {
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("ChatAttachmentMenu", () => {
	it("opens a card of Camera, Photos and Files out of the plus, over it", async () => {
		act(() => { renderer = create(menu()); });
		expect(card()).toBeUndefined();
		await openCard();
		expect(rowLabels()).toEqual(["Camera", "Photos", "Files"]);
		const style = cardStyle();
		// Its bottom left corner sits on the plus's, and it grows from the plus's centre.
		expect(style.left).toBe(PLUS_TARGET.x);
		expect(style.top + style.height).toBe(PLUS_TARGET.y + PLUS_TARGET.height);
		expect(style.height).toBe(3 * cardRowHeight("ios") + CARD_PADDING * 2);
		expect(style.transformOrigin).toEqual([PLUS_TARGET.width / 2, style.height - PLUS_TARGET.height / 2, 0]);
		expect(find("chat-attachment-menu").props.accessibilityState).toMatchObject({ expanded: true });
	});

	it("leaves Files out where files can't be attached", async () => {
		act(() => { renderer = create(menu({ canAttachFile: false })); });
		await openCard();
		expect(rowLabels()).toEqual(["Camera", "Photos"]);
	});

	it("draws Material's taller rows and a ripple on Android", async () => {
		fixtures.platform.OS = "android";
		act(() => { renderer = create(menu()); });
		await openCard();
		expect(cardStyle().height).toBe(3 * cardRowHeight("android") + CARD_PADDING * 2);
		expect(find("attach-card-photos").props.android_ripple).toEqual({ color: "ripple" });
	});

	it("puts the screen reader on the first choice", async () => {
		act(() => { renderer = create(menu()); });
		await openCard();
		await settled();
		expect(fixtures.focus).toHaveBeenCalledWith(expect.anything(), "focus");
	});

	it("closes and opens the photo library from Photos, and the file picker from Files", async () => {
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => find("attach-card-photos").props.onPress());
		expect(pickers.onChoosePhoto).toHaveBeenCalledOnce();
		await settled();
		expect(card()).toBeUndefined();
		await openCard();
		act(() => find("attach-card-files").props.onPress());
		expect(pickers.onChooseFile).toHaveBeenCalledOnce();
		await settled();
		expect(card()).toBeUndefined();
	});

	it("closes on a tap outside it and on Android's back", async () => {
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => find("attach-card-outside").props.onPress());
		await settled();
		expect(card()).toBeUndefined();
		await openCard();
		act(() => { expect(fixtures.back.at(-1)!()).toBe(true); });
		await settled();
		expect(card()).toBeUndefined();
		expect(pickers.onChoosePhoto).not.toHaveBeenCalled();
	});

	it("waits for the camera after Camera, then gives it its place to grow from", async () => {
		pickers.onTakePhoto.mockImplementation(() => beginPanelAsk());
		act(() => { renderer = create(menu()); });
		await openCard();
		const style = cardStyle();
		act(() => find("attach-card-camera").props.onPress());
		expect(pickers.onTakePhoto).toHaveBeenCalledOnce();
		// The permission prompt may be up: the card stays, dimmed.
		await settled();
		expect(card()).toBeDefined();
		act(() => { void openCameraPanel({ base64: true }); });
		await settled();
		expect(card()).toBeUndefined();
		const origin = currentAttachPanel()!.origin!;
		expect(origin.card).toEqual({ x: style.left, y: style.top, width: style.width, height: style.height });
		expect(origin.cardColor).toBe("#27272a");
		await expect(origin.measureButton()).resolves.toEqual(PLUS_DISC);
	});

	it("opens again where the plus is now when the panel goes back to it", async () => {
		pickers.onTakePhoto.mockImplementation(() => beginPanelAsk());
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => find("attach-card-camera").props.onPress());
		act(() => { void openCameraPanel({ base64: true }); });
		await settled();
		expect(card()).toBeUndefined();
		// The keyboard went down for the panel: the plus is lower now.
		const lower = { ...PLUS_TARGET, y: PLUS_TARGET.y + 300 };
		fixtures.rects["chat-attachment-menu"] = lower;
		const menuReturn = await currentAttachPanel()!.origin!.backToMenu();
		expect(menuReturn).not.toBeNull();
		expect(menuReturn!.card.x).toBe(lower.x);
		expect(menuReturn!.card.y + menuReturn!.card.height).toBe(lower.y + lower.height);
		expect(menuReturn!.color).toBe("#27272a");
		act(() => { menuReturn!.open(); currentAttachPanel()!.resolve(null); });
		// Already grown, in the box the panel shrank into, its rows all there.
		const style = cardStyle();
		expect({ x: style.left, y: style.top, width: style.width, height: style.height }).toEqual(menuReturn!.card);
		expect(style.opacity).toBe(1);
		expect(rowLabels()).toEqual(["Camera", "Photos", "Files"]);
	});

	it("goes back to where the plus was when it opened, for a panel bringing the keyboard back", async () => {
		pickers.onTakePhoto.mockImplementation(() => beginPanelAsk());
		act(() => { renderer = create(menu()); });
		await openCard();
		const opened = cardStyle();
		act(() => find("attach-card-camera").props.onPress());
		act(() => { void openCameraPanel({ base64: true }); });
		await settled();
		const origin = currentAttachPanel()!.origin!;
		// The keyboard went down for the panel: the plus is lower now.
		fixtures.rects["chat-attachment-menu"] = { ...PLUS_TARGET, y: PLUS_TARGET.y + 300 };
		fixtures.rects["chat-attachment-disc"] = { ...PLUS_DISC, y: PLUS_DISC.y + 300 };
		await expect(origin.measureButton(true)).resolves.toEqual(PLUS_DISC);
		const menuReturn = await origin.backToMenu(true);
		expect(menuReturn!.card).toEqual({ x: opened.left, y: opened.top, width: opened.width, height: opened.height });
	});

	it("has nothing to go back to once attachments turn off", async () => {
		pickers.onTakePhoto.mockImplementation(() => beginPanelAsk());
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => find("attach-card-camera").props.onPress());
		act(() => { void openCameraPanel({ base64: true }); });
		await settled();
		const origin = currentAttachPanel()!.origin!;
		act(() => { renderer!.update(menu({ disabled: true })); });
		await expect(origin.backToMenu()).resolves.toBeNull();
	});

	it("grows on into the recent photos from Photos where the app draws them", async () => {
		fixtures.photoPanel = true;
		pickers.onChoosePhoto.mockImplementation(() => beginPanelAsk());
		act(() => { renderer = create(menu()); });
		await openCard();
		const style = cardStyle();
		act(() => find("attach-card-photos").props.onPress());
		expect(pickers.onChoosePhoto).toHaveBeenCalledOnce();
		await settled();
		expect(card()).toBeDefined();
		act(() => { void openPhotoPanel({ base64: true }); });
		await settled();
		expect(card()).toBeUndefined();
		const panel = currentAttachPanel()!;
		expect(panel.kind).toBe("photos");
		expect(panel.origin!.card).toEqual({ x: style.left, y: style.top, width: style.width, height: style.height });
	});

	it("closes as the system picker opens when Photos has no access to the library", async () => {
		fixtures.photoPanel = true;
		pickers.onChoosePhoto.mockImplementation(() => beginPanelAsk());
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => find("attach-card-photos").props.onPress());
		act(() => endPanelAsk());
		await settled();
		expect(card()).toBeUndefined();
	});

	it("closes when the camera never opens: access refused", async () => {
		pickers.onTakePhoto.mockImplementation(() => beginPanelAsk());
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => find("attach-card-camera").props.onPress());
		act(() => endPanelAsk());
		await settled();
		expect(card()).toBeUndefined();
	});

	it("closes at once, keeping nothing for a later camera, when the composer turns the photo down", async () => {
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => find("attach-card-camera").props.onPress());
		await settled();
		expect(card()).toBeUndefined();
		act(() => { void openCameraPanel({ base64: true }); });
		expect(currentAttachPanel()!.origin).toBeNull();
	});

	it("closes when attachments turn off while it is open", async () => {
		act(() => { renderer = create(menu()); });
		await openCard();
		act(() => renderer!.update(menu({ disabled: true })));
		expect(card()).toBeUndefined();
	});

	it("is a plain, dimmed plus while attachments are off", () => {
		act(() => { renderer = create(menu({ disabled: true })); });
		const plus = renderer!.root.find((node) => node.props.accessibilityLabel === "Attach" && typeof node.type === "string");
		expect(plus.type).toBe("View");
		expect(plus.props.accessibilityState).toMatchObject({ disabled: true });
	});
});
