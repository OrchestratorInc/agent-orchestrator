import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: (cb: () => void) => { cb(); return 1; }, cancelAnimationFrame: () => {} });
const { request, storage, paste } = vi.hoisted(() => ({ paste: { handler: null as null | ((assets: unknown[]) => void) }, request: vi.fn(), storage: { getItem: vi.fn(async (_key: string) => null as string | null), setItem: vi.fn(async (_key: string, _value: string) => {}), removeItem: vi.fn(async (_key: string) => {}) } }));
vi.mock("../orchestrator/v2Setting", () => ({ useOrchestratorV2: () => false }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
vi.mock("react-native", () => ({
	Platform: { OS: "ios" },
	ActivityIndicator: "ActivityIndicator", Image: "Image", Keyboard: { dismiss: vi.fn(), addListener: () => ({ remove: () => {} }) },
	PanResponder: { create: () => ({ panHandlers: {} }) }, Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", TextInput: "TextInput", View: "View",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
	useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-reanimated", () => {
	const spring = (): object => new Proxy({}, { get: () => () => spring() });
	return { default: { View: "AnimatedView" }, FadeIn: { duration: () => undefined }, FadeOut: { duration: () => undefined }, ZoomIn: spring(), interpolate: () => 0, measure: () => null, useAnimatedReaction: () => undefined, useAnimatedRef: () => ({ current: null }), useAnimatedStyle: () => ({}), useFrameCallback: () => ({ setActive: () => {} }), useSharedValue: (value: unknown) => ({ value }), withSpring: (value: unknown) => value, withTiming: (value: unknown) => value };
});
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("react-native-svg", () => ({ default: "Svg", Defs: "Defs", LinearGradient: "LinearGradient", Rect: "Rect", Stop: "Stop" }));
vi.mock("../AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("../ui", () => ({ Button: "Button" }));
vi.mock("react-native-keyboard-controller", () => ({ useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 } }), useReanimatedFocusedInput: () => ({ input: { value: null } }), useKeyboardHandler: () => {} }));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
// The full-screen editor opens over the window, outside what these tests draw.
vi.mock("./ComposerEditor", () => ({ ComposerEditorHost: () => null }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("../api", () => ({ apiRequest: request, ApiError: class extends Error {}, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
vi.mock("./conversationEvents", () => ({ subscribeConversationEvents: () => () => {} }));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemedStyles: (factory: (theme: object) => unknown) => factory({ bgBase: "#0a0a0a" }) }));
vi.mock("../voice/MicKey", () => ({ MicKey: "MicKey" }));
const voice = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../voice/useVoiceInput", () => ({ useVoiceInput: () => voice.current }));
vi.mock("./chatSheetRegistry", () => ({ chatSheetRoute: vi.fn() }));
vi.mock("./ChatAttachmentMenu", () => ({ ChatAttachmentMenu: "ChatAttachmentMenu", ComposerMenuAnchor: ({ children }: { children?: unknown }) => children }));
vi.mock("../ImageViewer", () => ({ ImageViewer: "ImageViewer" }));
vi.mock("./useImagePaste", () => ({ useImagePaste: (handler: typeof paste.handler) => { paste.handler = handler; return () => {}; } }));
vi.mock("./composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: false }));
vi.mock("./ChatTurnSettingsControl", () => ({ ChatTurnSettingsControl: "ChatTurnSettingsControl" }));
vi.mock("./RequestCard", () => ({ RequestCard: "RequestCard" }));
vi.mock("./ConnectorRequestCard", () => ({ ConnectorRequestCard: "ConnectorRequestCard" }));
vi.mock("../effort-slider", () => ({ EffortSliderOverlay: "EffortSliderOverlay" }));
vi.mock("../permission-picker", () => ({ PermissionPickerHost: "PermissionPickerHost", PermissionPickerButton: "PermissionPickerButton" }));
vi.mock("../model-wheel", () => ({ ModelWheelHost: "ModelWheelHost" }));
vi.mock("../pull-request-picker", () => ({ PullRequestPickerOverlay: "PullRequestPickerOverlay" }));
vi.mock("./PRChip", () => ({ PRChipContent: "PRChipContent", prChipAccessibilityLabel: () => "Pull request" }));

import type { ComponentProps } from "react";
import { ChatComposer } from "./ChatComposer";

const props = (turnState: "running" | "completed") => ({
	sessionId: "session", config: null,
	snapshot: { turns: [{ id: "turn-1", state: turnState }], items: [], controller: { state: "ready" }, settings: {} },
	skills: [], filePaths: [], models: [], restingInset: 0,
	onSend: vi.fn(async () => "send-id"), onSteer: vi.fn(), onAcknowledgeSend: vi.fn(async () => {}), onInterrupt: vi.fn(async () => {}),
} as unknown as ComponentProps<typeof ChatComposer>);
let renderer: ReactTestRenderer;
afterEach(() => { if (renderer) act(() => renderer.unmount()); vi.clearAllMocks(); voice.current = {}; });

const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style && typeof style === "object" ? style as Record<string, unknown> : {});
const discOf = (label: string) => renderer.root.findByProps({ accessibilityLabel: label }).findByType("View" as never);

// The round button changes face in place: React keeps the same views and only
// swaps the disc's fill and the glyph inside it. On Android a view that clips
// (overflow hidden with a radius) skips drawing a child that resized in the same
// update as its own background, so the dictate glyph that replaces the smaller
// stop glyph when a turn ends came out as a blank disc. The disc holds nothing
// that needs clipping, so it must not clip.
it("keeps the round button's disc unclipped as a turn ends and the stop face becomes the dictate face", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("running")} />); });
	expect(flatten(discOf("Stop turn").props.style).overflow).not.toBe("hidden");
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} />); });
	expect(() => renderer.root.findByProps({ accessibilityLabel: "Stop turn" })).toThrow();
	expect(flatten(discOf("Dictate a message").props.style).overflow).not.toBe("hidden");
});

// A failed send the composer holds (failedSendBanner) has no banner. When the
// machine can't say whether it arrived, Send stays refused, so the composer's
// own error line must offer Discard or the chat stays blocked.
it("offers Discard on the composer's line for a failed send it holds", async () => {
	const onDiscardHeldSend = vi.fn();
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} heldSendId="send-1" heldSendError="The connection dropped while sending." onDiscardHeldSend={onDiscardHeldSend} />); });
	const texts = renderer.root.findAllByType("Text" as never).map((node) => [node.props.children].flat().join(""));
	expect(texts).toContain("The connection dropped while sending. Send again to retry.");
	await act(async () => { renderer.root.findByProps({ accessibilityLabel: "Discard the failed message" }).props.onPress(); });
	expect(onDiscardHeldSend).toHaveBeenCalledWith("send-1");
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} onDiscardHeldSend={onDiscardHeldSend} />); });
	expect(() => renderer.root.findByProps({ accessibilityLabel: "Discard the failed message" })).toThrow();
});

// Someone else took a shared session's composer mid-dictation: the stop button
// went dead with the mic still open, until the person left the screen.
it("keeps Stop dictating usable when the composer locks, and keeps a new dictation from starting", async () => {
	const toggleLatched = vi.fn();
	voice.current = { state: "recording", toggleLatched, subscribeLevel: () => () => {} };
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} lockedPlaceholder="Ann is writing…" />); });
	const stop = renderer.root.findByProps({ accessibilityLabel: "Stop dictating" });
	expect(stop.props.disabled).toBe(false);
	act(() => stop.props.onPress());
	expect(toggleLatched).toHaveBeenCalledTimes(1);

	voice.current = { state: "idle", toggleLatched, subscribeLevel: () => () => {} };
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} lockedPlaceholder="Ann is writing…" />); });
	expect(renderer.root.findByProps({ accessibilityLabel: "Dictate a message" }).props.disabled).toBe(true);
});

// A Cloud session shared from another organization (or one whose offering lacks
// queued-steer) has no Steer on its queued messages. Without the draft's own
// Steer, a running turn there can't be steered by touch at all.
it("keeps Steer on the draft only where queued messages can't steer, even with one queued", async () => {
	const running = props("running");
	const busy = {
		...running,
		snapshot: {
			...running.snapshot,
			capabilities: ["steer"],
			turns: [{ id: "turn-1", state: "running" }, { id: "turn-2", state: "queued" }],
			items: [{ id: "m2", kind: "message", role: "user", origin: "human", turnId: "turn-2", text: "Use staging" }],
		},
		onSteer: vi.fn(async () => "steer-id"),
	} as unknown as ComponentProps<typeof ChatComposer>;
	const steers = () => renderer.root.findAllByProps({ accessibilityLabel: "Steer this turn now" });
	const queuedSteers = () => renderer.root.findAllByProps({ accessibilityLabel: "Steer queued message: Use staging" });

	await act(async () => { renderer = create(<ChatComposer {...busy} />); });
	expect(renderer.root.findAllByType("Text" as never).some((node) => node.props.children === "Use staging")).toBe(true);
	expect(queuedSteers()).toHaveLength(0);
	expect(steers()).toHaveLength(0);
	await act(async () => { renderer.root.findByType("TextInput" as never).props.onChangeText("Skip the docs"); });
	expect(steers()).toHaveLength(1);

	await act(async () => { renderer.update(<ChatComposer {...busy} onPromoteQueuedTurn={vi.fn(async () => {})} />); });
	expect(queuedSteers()).toHaveLength(1);
	expect(steers()).toHaveLength(0);

	await act(async () => { renderer.update(<ChatComposer {...busy} />); });
	await act(async () => { steers()[0]!.props.onPress(); });
	expect(busy.onSteer).toHaveBeenCalledWith("Skip the docs");
	expect(busy.onSend).not.toHaveBeenCalled();
});

// Once something is drafted the round button sends, which used to leave no way
// to dictate more into the draft. A plain mic sits just before it in the card's
// row, and dictation from it is inline: the keyboard stays up and the card stays
// open with the draft in view.
const typeDraft = async (value: string) => {
	await act(async () => { renderer.root.findByType("TextInput" as never).props.onChangeText(value); });
};
const stubVoice = (state: string, extra: Record<string, unknown> = {}) => ({ state, mode: "latched", partial: "", pressIn: vi.fn(), pressOut: vi.fn(), toggleLatched: vi.fn(), subscribeLevel: () => () => {}, ...extra });
const hidden = (node: { props: { style?: unknown } }) => flatten(node.props.style).display === "none";

it("sends on a tap of the send button, and send does nothing else", async () => {
	const toggleLatched = vi.fn();
	voice.current = stubVoice("idle", { toggleLatched });
	const composerProps = props("completed");
	await act(async () => { renderer = create(<ChatComposer {...composerProps} />); });
	await typeDraft("fix the bug");
	const send = renderer.root.findByProps({ accessibilityLabel: "Send message" });
	expect(send.props.onLongPress).toBeUndefined();
	await act(async () => { send.props.onPress(); });
	expect(composerProps.onSend).toHaveBeenCalledWith("fix the bug", undefined, undefined, undefined);
	expect(toggleLatched).not.toHaveBeenCalled();
});

it("shows the plain mic beside send once there is a draft, and dictates inline from it", async () => {
	const { Keyboard } = await import("react-native");
	// As the hook does, starting moves the mic to "starting" in the same update.
	const toggleLatched: ReturnType<typeof vi.fn> = vi.fn(() => { voice.current = stubVoice("starting", { toggleLatched }); });
	voice.current = stubVoice("idle", { toggleLatched });
	const composerProps = props("completed");
	await act(async () => { renderer = create(<ChatComposer {...composerProps} />); });
	// Empty: the round button is the mic, and there is no second one.
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Dictate" })).toHaveLength(0);
	await typeDraft("fix the bug");
	await act(async () => { renderer.root.findByProps({ accessibilityLabel: "Dictate" }).props.onPress(); });
	expect(toggleLatched).toHaveBeenCalledTimes(1);

	voice.current = stubVoice("recording", { toggleLatched, partial: "and add a test" });
	await act(async () => { renderer.update(<ChatComposer {...composerProps} />); });
	// The keyboard and the field stay, and the words follow the draft in it.
	expect(Keyboard.dismiss).not.toHaveBeenCalled();
	const field = renderer.root.findByType("TextInput" as never);
	expect(hidden(field)).toBe(false);
	expect(field.props.value).toBe("fix the bug and add a test");
	expect(renderer.root.findAllByType("ChatAttachmentMenu" as never)).toHaveLength(0);
	expect(renderer.root.findAllByType("ChatTurnSettingsControl" as never)).toHaveLength(0);
	expect(renderer.root.findByProps({ accessibilityLabel: "and add a test" })).toBeTruthy();
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Dictate" })).toHaveLength(0);

	await act(async () => { renderer.root.findByProps({ accessibilityLabel: "Stop dictating" }).props.onPress(); });
	expect(toggleLatched).toHaveBeenCalledTimes(2);
	expect(Keyboard.dismiss).not.toHaveBeenCalled();
	expect(composerProps.onSend).not.toHaveBeenCalled();

	voice.current = stubVoice("idle", { toggleLatched });
	await act(async () => { renderer.update(<ChatComposer {...composerProps} />); });
	expect(renderer.root.findByProps({ accessibilityLabel: "Send message" })).toBeTruthy();
	expect(renderer.root.findByProps({ accessibilityLabel: "Dictate" })).toBeTruthy();
});

async function dictateInline(partial: string, options?: Parameters<typeof create>[1]) {
	const toggleLatched: ReturnType<typeof vi.fn> = vi.fn(() => { voice.current = stubVoice("starting", { toggleLatched }); });
	voice.current = stubVoice("idle", { toggleLatched });
	const composerProps = props("completed");
	await act(async () => { renderer = create(<ChatComposer {...composerProps} />, options); });
	await typeDraft("fix the bug");
	await act(async () => { renderer.root.findByProps({ accessibilityLabel: "Dictate" }).props.onPress(); });
	const show = async (state: string, heard: string) => {
		voice.current = stubVoice(state, { toggleLatched, partial: heard });
		await act(async () => { renderer.update(<ChatComposer {...composerProps} />); });
	};
	await show("recording", partial);
	return { toggleLatched, show, value: () => renderer.root.findByType("TextInput" as never).props.value as string };
}

it("ends inline dictation when the words are typed over, keeping what is on screen once", async () => {
	const { toggleLatched, show, value } = await dictateInline("and add a test");
	await typeDraft("fix the bug and add a test!");
	expect(toggleLatched).toHaveBeenCalledTimes(2);
	await show("recording", "and add a test please");
	expect(value()).toBe("fix the bug and add a test!");
	await show("idle", "");
	expect(value()).toBe("fix the bug and add a test!");
});

it("ends inline dictation when the draft is edited before any words arrive", async () => {
	const { toggleLatched, show, value } = await dictateInline("");
	await typeDraft("fix the bug now");
	expect(toggleLatched).toHaveBeenCalledTimes(2);
	await show("recording", "and add a test");
	expect(value()).toBe("fix the bug now");
	await show("idle", "");
	expect(value()).toBe("fix the bug now");
});

it("leaves the caret alone when the words are typed over before the frame that moves it", async () => {
	const frames = new Map<number, () => void>();
	let id = 0;
	const setSelection = vi.fn();
	const { show } = await dictateInline("and add", { createNodeMock: () => ({ setSelection, focus: vi.fn(), blur: vi.fn() }) });
	vi.stubGlobal("requestAnimationFrame", (cb: () => void) => { frames.set(++id, cb); return id; });
	vi.stubGlobal("cancelAnimationFrame", (frame: number) => { frames.delete(frame); });
	try {
		setSelection.mockClear();
		await show("recording", "and add a test");
		expect(frames.size).toBe(1);
		await typeDraft("fix that bug and add a test");
		await act(async () => { frames.forEach((run) => run()); });
		expect(setSelection).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps a caret the user placed while the words keep coming, and follows them again from the end", async () => {
	const setSelection = vi.fn();
	const { show } = await dictateInline("and", { createNodeMock: () => ({ setSelection, focus: vi.fn(), blur: vi.fn() }) });
	const select = (at: number) => act(async () => { renderer.root.findByType("TextInput" as never).props.onSelectionChange({ nativeEvent: { selection: { start: at, end: at } } }); });
	const end = (words: string) => `fix the bug ${words}`.length;
	await show("recording", "and add");
	expect(setSelection).toHaveBeenLastCalledWith(end("and add"), end("and add"));
	await select(4);
	await show("recording", "and add a test");
	expect(setSelection).toHaveBeenLastCalledWith(4, 4);
	await show("recording", "and add a test please");
	expect(setSelection).toHaveBeenLastCalledWith(4, 4);
	await select(end("and add a test please"));
	await show("recording", "and add");
	await show("recording", "and add a test now");
	expect(setSelection).toHaveBeenLastCalledWith(end("and add a test now"), end("and add a test now"));
});

it("keeps a caret the user places just before the frame that moves it", async () => {
	const setSelection = vi.fn();
	const { show } = await dictateInline("and", { createNodeMock: () => ({ setSelection, focus: vi.fn(), blur: vi.fn() }) });
	let move = () => {};
	vi.stubGlobal("requestAnimationFrame", (cb: () => void) => { move = cb; return 1; });
	try {
		await show("recording", "and add");
		await act(async () => { renderer.root.findByType("TextInput" as never).props.onSelectionChange({ nativeEvent: { selection: { start: 4, end: 4 } } }); });
		await act(async () => { move(); });
		expect(setSelection).toHaveBeenLastCalledWith(4, 4);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps the words on screen when inline dictation is cut short", async () => {
	const { show, value } = await dictateInline("and add a test");
	await show("idle", "");
	expect(value()).toBe("fix the bug and add a test");
});

it("offers the plain mic while a turn runs, beside the stop-turn button", async () => {
	voice.current = stubVoice("idle");
	await act(async () => { renderer = create(<ChatComposer {...props("running")} />); });
	expect(renderer.root.findByProps({ accessibilityLabel: "Stop turn" })).toBeTruthy();
	expect(renderer.root.findByProps({ accessibilityLabel: "Dictate" })).toBeTruthy();
});

it("keeps the slim dictation for the empty mic: the keyboard drops and the field hides", async () => {
	const { Keyboard } = await import("react-native");
	const toggleLatched = vi.fn();
	voice.current = stubVoice("idle", { toggleLatched });
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} />); });
	await act(async () => { renderer.root.findByProps({ accessibilityLabel: "Dictate a message" }).props.onPress(); });
	expect(Keyboard.dismiss).toHaveBeenCalledTimes(1);
	voice.current = stubVoice("recording", { toggleLatched });
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} />); });
	expect(hidden(renderer.root.findByType("TextInput" as never))).toBe(true);
	expect(renderer.root.findAllByType("ChatAttachmentMenu" as never)).toHaveLength(0);
});

it("leaves out the plain mic where the device can't dictate", async () => {
	voice.current = stubVoice("unavailable");
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} />); });
	await typeDraft("fix the bug");
	expect(renderer.root.findByProps({ accessibilityLabel: "Send message" })).toBeTruthy();
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Dictate" })).toHaveLength(0);
});
