import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (event?: { height?: number; endCoordinates?: { height: number } }) => void;
const fixture = vi.hoisted(() => ({
	controller: new Map<string, Listener>(),
	platform: new Map<string, Listener>(),
	visible: false,
}));
vi.mock("react-native", () => ({
	Platform: { OS: "android" },
	Keyboard: {
		isVisible: () => fixture.visible,
		metrics: () => undefined,
		addListener: (name: string, listener: Listener) => { fixture.platform.set(name, listener); return { remove: () => fixture.platform.delete(name) }; },
	},
}));
vi.mock("react-native-keyboard-controller", () => ({
	KeyboardEvents: { addListener: (name: string, listener: Listener) => { fixture.controller.set(name, listener); return { remove: () => fixture.controller.delete(name) }; } },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 24 }) }));
vi.mock("expo-router/build/react-navigation/elements", () => ({ useHeaderHeight: () => 64 }));
import { PLATFORM_KEYBOARD_SETTLE_MS } from "../session/keyboardInset";
import { TOUCH_HOLD_MAX_MS, useChatKeyboard } from "./useChatKeyboard";

let renderer: ReactTestRenderer | undefined;
let latest: ReturnType<typeof useChatKeyboard> | undefined;
function Harness() { latest = useChatKeyboard(); return null; }
async function mount() { await act(async () => { renderer = create(<Harness />); }); }
async function fire(source: "controller" | "platform", name: string, event?: Parameters<Listener>[0]) {
	await act(async () => { (source === "controller" ? fixture.controller : fixture.platform).get(name)?.(event); });
}
async function settle() { await act(async () => { await vi.advanceTimersByTimeAsync(PLATFORM_KEYBOARD_SETTLE_MS); }); }

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	fixture.controller.clear(); fixture.platform.clear(); fixture.visible = false;
});
afterEach(async () => { await act(async () => renderer?.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

// The composer rides the keyboard down frame by frame; a conversation still
// padded for the open keyboard left an empty band above it until the close ended.
it("releases the conversation's pad as the keyboard starts to close, not once it has gone", async () => {
	await mount();
	await fire("controller", "keyboardWillShow", { height: 336 });
	expect(latest?.rootStyle).toEqual({ paddingBottom: 336 });
	await fire("controller", "keyboardWillHide");
	expect(latest?.rootStyle).toEqual({ paddingBottom: 0 });
	// The composer's own handling still waits for the close.
	expect(latest?.keyboardVisible).toBe(true);
	expect(latest?.composerLift).toBeUndefined();
	// Opened again mid-close: padded again.
	await fire("controller", "keyboardWillShow", { height: 336 });
	expect(latest?.rootStyle).toEqual({ paddingBottom: 336 });
	await fire("controller", "keyboardWillHide");
	await fire("controller", "keyboardDidHide");
	expect(latest?.rootStyle).toEqual({ paddingBottom: 0 });
	expect(latest?.composerLift).toBe(0);
});

it("keeps the keyboard pad through a close React Native reports before keyboard-controller", async () => {
	await mount();
	await fire("controller", "keyboardWillShow", { height: 336 });
	expect(latest?.rootStyle).toEqual({ paddingBottom: 336 });
	// Android: the root insets hold the end state as the close starts.
	fixture.visible = false;
	await fire("platform", "keyboardDidHide");
	expect(latest?.rootStyle).toEqual({ paddingBottom: 336 });
	expect(latest?.dockRiseOverride).toBeUndefined();
	await fire("controller", "keyboardDidHide");
	await settle();
	expect(latest?.rootStyle).toEqual({ paddingBottom: 0 });
	expect(latest?.dockRiseOverride).toBeUndefined();
});

it("drops the pad once the keyboard has settled when keyboard-controller missed the close", async () => {
	await mount();
	await fire("controller", "keyboardWillShow", { height: 336 });
	fixture.visible = false;
	await fire("platform", "keyboardDidHide");
	await settle();
	expect(latest?.rootStyle).toEqual({ paddingBottom: 0 });
	expect(latest?.dockRiseOverride).toBe(0);
});

it("ignores a report React Native has already contradicted", async () => {
	await mount();
	fixture.visible = true;
	await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
	fixture.visible = false;
	await settle();
	expect(latest?.keyboardVisible).toBe(false);
	expect(latest?.rootStyle).toEqual({ paddingBottom: 0 });
});

// The composer rides keyboard-controller's own progress on the UI thread, and
// stands at the reconciled height only when that progress missed the open.
// Backgrounding the app with the keyboard up hides it without running the
// animation the composer rides, which then held the composer at the open height.
it("rests the composer at the bottom whenever the keyboard is closed", async () => {
	await mount();
	expect(latest?.composerLift).toBe(0);
	await fire("controller", "keyboardWillShow", { height: 336 });
	expect(latest?.composerLift).toBeUndefined();
	await fire("controller", "keyboardDidHide");
	expect(latest?.composerLift).toBe(0);
});

it("lets the composer ride the keyboard, and lifts it by hand only for an open keyboard-controller missed", async () => {
	await mount();
	await fire("controller", "keyboardWillShow", { height: 336 });
	expect(latest?.composerLift).toBeUndefined();
	await fire("controller", "keyboardDidHide");
	fixture.visible = true;
	await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
	await settle();
	expect(latest?.composerLift).toBe(latest?.rootStyle?.paddingBottom);
	expect(latest?.composerLift).toBeGreaterThan(0);
});

// A floating composer's conversation moves itself with the keyboard; the root
// steps in only for an open keyboard-controller (and so the list) never saw.
it("pads a floating composer's root only for an open keyboard-controller missed", async () => {
	await mount();
	// The dock's rise (resting inset less its keyboard gap), plus the end gap the conversation gives up.
	expect(latest?.listKeyboardOffset).toBe(24 - 8 + 8);
	await fire("controller", "keyboardWillShow", { height: 336 });
	expect(latest?.floatingRootStyle).toBeUndefined();
	await fire("controller", "keyboardDidHide");
	fixture.visible = true;
	await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
	await settle();
	expect(latest?.floatingRootStyle).toEqual({ paddingBottom: 312 + 24 });
	expect(latest?.composerLift).toBe(312 + 24);
	fixture.visible = false;
	await fire("platform", "keyboardDidHide");
	await settle();
	expect(latest?.floatingRootStyle).toBeUndefined();
});

// A height that only disagrees with an open keyboard-controller reported: the list already made room.
it("leaves the room to the list when keyboard-controller saw the open", async () => {
	await mount();
	await fire("controller", "keyboardWillShow", { height: 336 });
	fixture.visible = true;
	await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
	await settle();
	expect(latest?.floatingRootStyle).toBeUndefined();
});

// keyboard-controller can miss a close and then the next open: the root must still make room.
it("pads for a missed open after a close only React Native saw", async () => {
	await mount();
	await fire("controller", "keyboardWillShow", { height: 336 });
	fixture.visible = false;
	await fire("platform", "keyboardDidHide");
	await settle();
	fixture.visible = true;
	await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
	await settle();
	expect(latest?.floatingRootStyle).toEqual({ paddingBottom: 312 + 24 });
});

// Android drives the keyboard's animation on this app's UI thread, and the
// screen re-rendering as the close began stalled its first frames.
it("leaves a floating composer's screen alone as the keyboard starts to close", async () => {
	let renders = 0;
	function Floating() { renders += 1; latest = useChatKeyboard({ floating: true }); return null; }
	await act(async () => { renderer = create(<Floating />); });
	await fire("controller", "keyboardWillShow", { height: 336 });
	const before = renders;
	await fire("controller", "keyboardWillHide");
	expect(renders).toBe(before);
	expect(fixture.controller.has("keyboardWillHide")).toBe(false);
});

// Android: a close React Native saw waits out the keyboard's animation, and the
// next open can arrive from either source first. keyboard-controller's
// keyboardWillShow can land before React Native's keyboardDidShow, while
// Keyboard.isVisible() still says hidden; the stale close must not end it.
describe("a close React Native saw, then a new open", () => {
	async function closeOnlyReactNativeSaw() {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await fire("controller", "keyboardDidHide");
	}

	it("keeps an open keyboard-controller reported before React Native did", async () => {
		await closeOnlyReactNativeSaw();
		await fire("controller", "keyboardWillShow", { height: 336 });
		// The close's settle runs out before React Native reports the open.
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.rootStyle).toEqual({ paddingBottom: 336 });
		expect(latest?.floatingRootStyle).toBeUndefined();
		fixture.visible = true;
		await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.floatingRootStyle).toBeUndefined();
	});

	it("keeps an open React Native reported before keyboard-controller did", async () => {
		await closeOnlyReactNativeSaw();
		fixture.visible = true;
		await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
		await fire("controller", "keyboardWillShow", { height: 336 });
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.rootStyle?.paddingBottom).toBeGreaterThan(0);
		expect(latest?.floatingRootStyle).toBeUndefined();
	});

	it("still ends the open once the close holds", async () => {
		await closeOnlyReactNativeSaw();
		await settle();
		expect(latest?.keyboardVisible).toBe(false);
		expect(latest?.floatingRootStyle).toBeUndefined();
	});
});

// A drag on the chat takes over the keyboard's insets as soon as it moves
// down, and React Native reads that as a close while the keyboard is still up.
describe("a finger on the screen", () => {
	async function touch(name: "onTouchStart" | "onTouchEnd") { await act(async () => { latest?.touchHandlers[name](); }); }

	it("holds React Native's close while the keyboard is under the finger", async () => {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		await touch("onTouchStart");
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await settle();
		// Still riding keyboard-controller: the composer stays on the keys.
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.composerLift).toBeUndefined();
		// Let go above the keyboard: it comes back, and React Native says so.
		fixture.visible = true;
		await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
		await touch("onTouchEnd");
		await settle();
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.composerLift).toBeUndefined();
	});

	it("still corrects a close keyboard-controller missed once the finger lets go", async () => {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		await touch("onTouchStart");
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		await touch("onTouchEnd");
		await settle();
		expect(latest?.keyboardVisible).toBe(false);
		expect(latest?.composerLift).toBe(0);
	});

	it("drops a held close once the keyboard opened again during the hold", async () => {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		await touch("onTouchStart");
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await settle();
		// keyboard-controller sees an open while the close is held; React Native
		// has not caught up by the time the finger lets go.
		await fire("controller", "keyboardWillShow", { height: 336 });
		await touch("onTouchEnd");
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.composerLift).toBeUndefined();
	});

	it("lets go on keyboard-controller's settled report, after a scroll took the touch", async () => {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		// The list's native scroll cancels the touch React sees; no touch end comes.
		await touch("onTouchStart");
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		// Let go above the keyboard: it springs back, and keyboard-controller says
		// so before React Native has caught up.
		await fire("controller", "keyboardDidShow");
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.composerLift).toBeUndefined();
		// A later report is checked at once again: the hold has ended.
		await fire("platform", "keyboardDidHide");
		await settle();
		expect(latest?.keyboardVisible).toBe(false);
	});

	// A scroll that never reached the keyboard can still end with
	// keyboard-controller reporting it hidden (height 0) while it stays up.
	it("puts the composer back at once when React Native contradicts a close the drag's end reported", async () => {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		await touch("onTouchStart");
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await settle();
		await fire("controller", "keyboardDidHide");
		expect(latest?.keyboardVisible).toBe(false);
		fixture.visible = true;
		await fire("platform", "keyboardDidShow", { endCoordinates: { height: 312 } });
		// No settle: the keyboard never moved, and the composer stands on it again.
		expect(latest?.keyboardVisible).toBe(true);
		expect(latest?.composerLift).toBeGreaterThan(0);
	});

	it("keeps a drag's close when React Native agrees", async () => {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		await touch("onTouchStart");
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await settle();
		await fire("controller", "keyboardDidHide");
		await settle();
		await settle();
		expect(latest?.keyboardVisible).toBe(false);
		expect(latest?.composerLift).toBe(0);
	});

	it("applies a held report once the hold's cap runs out", async () => {
		await mount();
		await fire("controller", "keyboardWillShow", { height: 336 });
		// A touch whose release is never heard.
		await touch("onTouchStart");
		fixture.visible = false;
		await fire("platform", "keyboardDidHide");
		await settle();
		expect(latest?.keyboardVisible).toBe(true);
		await act(async () => { await vi.advanceTimersByTimeAsync(TOUCH_HOLD_MAX_MS - PLATFORM_KEYBOARD_SETTLE_MS); });
		expect(latest?.keyboardVisible).toBe(true);
		await settle();
		expect(latest?.keyboardVisible).toBe(false);
		expect(latest?.composerLift).toBe(0);
	});
});
