import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: (cb: () => void) => { cb(); return 1; } });
const { request, storage, paste } = vi.hoisted(() => ({ paste: { handler: null as null | ((assets: unknown[]) => void) }, request: vi.fn(), storage: { getItem: vi.fn(async (_key: string) => null as string | null), setItem: vi.fn(async (_key: string, _value: string) => {}), removeItem: vi.fn(async (_key: string) => {}) } }));
vi.mock("../experiments/store", () => ({ useExperiment: () => false }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
const announce = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
	AccessibilityInfo: { announceForAccessibility: announce },
	Platform: { OS: "ios" },
	ActivityIndicator: "ActivityIndicator", Image: "Image", Keyboard: { dismiss: vi.fn() },
	PanResponder: { create: () => ({ panHandlers: {} }) }, Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", TextInput: "TextInput", View: "View",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
	useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-reanimated", () => {
	const spring = (): object => new Proxy({}, { get: () => () => spring() });
	return { default: { View: "AnimatedView" }, FadeIn: { duration: () => undefined }, FadeOut: { duration: () => undefined }, ZoomIn: spring(), interpolate: () => 0, measure: () => null, useAnimatedReaction: () => undefined, useAnimatedRef: () => ({ current: null }), useAnimatedStyle: () => ({}), useFrameCallback: () => ({ setActive: () => {} }), useSharedValue: (value: unknown) => ({ value }), withSpring: (value: unknown) => value, withTiming: (value: unknown) => value, withRepeat: (value: unknown) => value, cancelAnimation: () => undefined, Easing: { inOut: () => undefined, ease: undefined } };
});
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("react-native-svg", () => ({ default: "Svg", Defs: "Defs", LinearGradient: "LinearGradient", Rect: "Rect", Stop: "Stop" }));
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
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemedStyles: (factory: (theme: object) => unknown) => factory({}) }));
vi.mock("../voice/MicKey", () => ({ MicKey: "MicKey" }));
vi.mock("../voice/useVoiceInput", () => ({ useVoiceInput: () => ({}) }));
vi.mock("./chatSheetRegistry", () => ({ chatSheetRoute: vi.fn() }));
vi.mock("./ChatAttachmentMenu", () => ({ ChatAttachmentMenu: "ChatAttachmentMenu", ComposerMenuAnchor: ({ children }: { children?: unknown }) => children }));
vi.mock("../ImageViewer", () => ({ ImageViewer: "ImageViewer" }));
vi.mock("./useImagePaste", () => ({ useImagePaste: (handler: typeof paste.handler) => { paste.handler = handler; return () => {}; } }));
vi.mock("./composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: false }));
vi.mock("./ChatTurnSettingsControl", () => ({ ChatTurnSettingsControl: "ChatTurnSettingsControl" }));
vi.mock("./RequestCard", () => ({ RequestCard: "RequestCard" }));
vi.mock("../effort-slider", () => ({ EffortSliderOverlay: "EffortSliderOverlay" }));
vi.mock("../pull-request-picker", () => ({ PullRequestPickerOverlay: "PullRequestPickerOverlay" }));
vi.mock("../permission-picker", () => ({ PermissionPickerHost: "PermissionPickerHost", PermissionPickerButton: "PermissionPickerButton" }));
vi.mock("../model-wheel", () => ({ ModelWheelHost: "ModelWheelHost" }));
vi.mock("./PRChip", () => ({ PRChipContent: "PRChipContent", prChipAccessibilityLabel: () => "Pull request" }));

import type { ComponentProps } from "react";
import { ChatComposer } from "./ChatComposer";
import { ComposerStartingShimmer } from "./ComposerStartingShimmer";

const props = (turnState: "running" | "completed") => ({
	sessionId: "session", config: null,
	snapshot: { turns: [{ id: "turn-1", state: turnState }], items: [], controller: { state: "ready" }, settings: {} },
	skills: [], filePaths: [], models: [], restingInset: 0,
	onSend: vi.fn(async () => "send-id"), onSteer: vi.fn(), onAcknowledgeSend: vi.fn(async () => {}), onInterrupt: vi.fn(async () => {}),
} as unknown as ComponentProps<typeof ChatComposer>);
let renderer: ReactTestRenderer;
afterEach(() => { if (renderer) act(() => renderer.unmount()); vi.clearAllMocks(); });

const field = () => renderer.root.findByProps({ accessibilityLabel: "Message the agent" });
const roundButton = (label: string) => renderer.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === label);
const down = { kind: "unreachable", text: "Can't reach Studio · updated 3m ago" } as const;

// The Cloud composer's waking shimmer, reused: the app is getting the machine
// back, and a message sent now goes when it answers.
it("shimmers while the machine reconnects, and still sends", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={{ kind: "reconnecting", text: "Reconnecting to Studio…" }} onRetryMachine={vi.fn()} />); });
	expect(renderer.root.findAllByType(ComposerStartingShimmer)).toHaveLength(1);
	expect(field().props.placeholder).toBe("Reconnecting to Studio…");
	await act(async () => { field().props.onChangeText("hello"); });
	expect(roundButton("Send message")[0].props.disabled).toBe(false);
	expect(roundButton("Retry connection")).toHaveLength(0);
});

// Down, a send would only fail a minute later as "delivery uncertain": the
// round button checks the machine instead, and the draft stays put.
it("turns the round button into Retry once the machine can't be reached", async () => {
	const onRetryMachine = vi.fn();
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={onRetryMachine} />); });
	expect(renderer.root.findAllByType(ComposerStartingShimmer)).toHaveLength(0);
	expect(field().props.placeholder).toBe(down.text);
	expect(field().props.editable).toBe(true);
	await act(async () => { field().props.onChangeText("hello"); });
	expect(roundButton("Send message")).toHaveLength(0);
	const retry = roundButton("Retry connection")[0];
	expect(retry.props.accessibilityHint).toBe(down.text);
	await act(async () => { retry.props.onPress(); });
	expect(onRetryMachine).toHaveBeenCalledOnce();
	expect(renderer.root.findByType("ChatAttachmentMenu" as never).props.disabled).toBe(true);
});

it("gives the send back, with the draft, when the machine answers again", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	await act(async () => { field().props.onChangeText("hello"); });
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={null} onRetryMachine={vi.fn()} />); });
	expect(field().props.value).toBe("hello");
	expect(roundButton("Send message")[0].props.disabled).toBe(false);
	expect(field().props.placeholder).not.toBe(down.text);
});

// Nothing to retry: the phone's own network is the problem.
it("blocks sending without Retry while the phone is offline", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={{ kind: "offline", text: "You're offline" }} onRetryMachine={vi.fn()} />); });
	await act(async () => { field().props.onChangeText("hello"); });
	expect(roundButton("Retry connection")).toHaveLength(0);
	expect(roundButton("Send message")[0].props.disabled).toBe(true);
});

// The placeholder hides behind a draft, so a change is said aloud too.
it("announces each change of state", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={{ kind: "reconnecting", text: "Reconnecting to Studio…" }} onRetryMachine={vi.fn()} />); });
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	expect(announce.mock.calls.map(([text]) => text)).toEqual(["Reconnecting to Studio…", down.text]);
});
