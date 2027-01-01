import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: (cb: () => void) => { cb(); return 1; } });
const { request, storage, paste } = vi.hoisted(() => ({ paste: { handler: null as null | ((assets: unknown[]) => void) }, request: vi.fn(), storage: { getItem: vi.fn(async (_key: string) => null as string | null), setItem: vi.fn(async (_key: string, _value: string) => {}), removeItem: vi.fn(async (_key: string) => {}) } }));
vi.mock("../experiments/store", () => ({ useExperiment: () => false }));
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
	return { default: { View: "AnimatedView" }, FadeIn: { duration: () => undefined }, FadeOut: { duration: () => undefined }, ZoomIn: spring(), interpolate: () => 0, measure: () => null, useAnimatedReaction: () => undefined, useAnimatedRef: () => ({ current: null }), useAnimatedStyle: () => ({}), useFrameCallback: () => ({ setActive: () => {} }), useSharedValue: (value: unknown) => ({ value }), withSpring: (value: unknown) => value, withTiming: (value: unknown) => value, withRepeat: (value: unknown) => value, cancelAnimation: () => undefined, Easing: { inOut: () => undefined, ease: undefined } };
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
vi.mock("../voice/useVoiceInput", () => ({ useVoiceInput: () => ({}) }));
vi.mock("./chatSheetRegistry", () => ({ chatSheetRoute: vi.fn() }));
vi.mock("./ChatAttachmentMenu", () => ({ ChatAttachmentMenu: "ChatAttachmentMenu", ComposerMenuAnchor: ({ children }: { children?: unknown }) => children }));
vi.mock("../ImageViewer", () => ({ ImageViewer: "ImageViewer" }));
vi.mock("./useImagePaste", () => ({ useImagePaste: (handler: typeof paste.handler) => { paste.handler = handler; return () => {}; } }));
vi.mock("./composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: false }));
vi.mock("./ChatTurnSettingsControl", () => ({ ChatTurnSettingsControl: "ChatTurnSettingsControl" }));
vi.mock("./RequestCard", () => ({ RequestCard: "RequestCard" }));
vi.mock("./ConnectorRequestCard", () => ({ ConnectorRequestCard: "ConnectorRequestCard" }));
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

// As the desktop's composer does while a Cloud session wakes or starts: the
// pill shimmers, the field says a message waits for the agent, and sending it
// queues it.
it("shimmers and offers to queue while the agent gets ready", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} starting queuePlaceholder="Queued until Claude Code is ready" />); });
	expect(renderer.root.findAllByType(ComposerStartingShimmer)).toHaveLength(1);
	expect(field().props.placeholder).toBe("Queued until Claude Code is ready");
	await act(async () => { field().props.onChangeText("hello"); });
	expect(() => renderer.root.findByProps({ accessibilityLabel: "Queue message" })).not.toThrow();
});

it("stops shimmering once the agent is ready", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} starting queuePlaceholder="Queued until Claude Code is ready" />); });
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} />); });
	expect(renderer.root.findAllByType(ComposerStartingShimmer)).toHaveLength(0);
	expect(field().props.placeholder).not.toBe("Queued until Claude Code is ready");
});

// A new session shows its start-up checklist, which also names the agent; the
// field still says a message typed now is queued for it.
it("prefers the queue placeholder over the start-up one", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} starting startingAgentName="Claude Code" queuePlaceholder="Queued until Claude Code is ready" />); });
	expect(field().props.placeholder).toBe("Queued until Claude Code is ready");
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} startingAgentName="Claude Code" />); });
	expect(field().props.placeholder).toBe("Claude Code is starting…");
});

// An orchestrator's own placeholder is for a ready agent: while it gets ready,
// the field says the message waits, and the orchestrator wording returns after.
it("prefers the queue placeholder over an orchestrator's idle one", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} starting queuePlaceholder="Queued until Claude Code is ready" idlePlaceholder="Describe a task, or several at once" />); });
	expect(field().props.placeholder).toBe("Queued until Claude Code is ready");
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} idlePlaceholder="Describe a task, or several at once" />); });
	expect(field().props.placeholder).toBe("Describe a task, or several at once");
});

it("shimmers and names the account while the chat switches to it, over what a turn or a queued message would say", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("running")} switchingAccount="work@example.com" queuePlaceholder="Queued until Claude Code is ready" />); });
	expect(renderer.root.findAllByType(ComposerStartingShimmer)).toHaveLength(1);
	expect(field().props.placeholder).toBe("Switching to work@example.com…");
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} />); });
	expect(renderer.root.findAllByType(ComposerStartingShimmer)).toHaveLength(0);
	expect(field().props.placeholder).not.toContain("Switching");
});

it("keeps a long account name to one line, so the pill does not grow for the switch", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} switchingAccount="alexandra.montgomery@northwind-example.com" />); });
	expect(field().props.placeholder).toBe("Switching to alexandra.montgomery@…");
});

it("says that a draft it restored is not being typed now", async () => {
	storage.getItem.mockResolvedValueOnce("4821");
	const onDraftChange = vi.fn();
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machine="phone" onDraftChange={onDraftChange} />); });
	act(() => field().props.onChangeText("4821 ok"));
	expect(onDraftChange.mock.calls.map(([text, , restored]) => [text, restored])).toEqual([["", false], ["4821", true], ["4821 ok", false]]);
});

it("says that text a failed send gave back is not being typed now", async () => {
	const onDraftChange = vi.fn();
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machine="phone" onDraftChange={onDraftChange} onSend={vi.fn(async () => { throw new Error("refused"); })} />); });
	act(() => field().props.onChangeText("4821"));
	await act(async () => { renderer.root.findByProps({ accessibilityLabel: "Send message" }).props.onPress(); });
	expect(onDraftChange.mock.calls.map(([text, , restored]) => [text, restored])).toEqual([["", false], ["4821", false], ["", false], ["4821", true]]);
});

it("offers no Steer or Delete on a queued message only someone else may direct", async () => {
	const queued = (id: string) => ({ kind: "message", role: "user", id, turnId: id, sequence: id === "own" ? 2 : 3, text: id, origin: "human" });
	const given = props("running");
	const snapshot = { ...given.snapshot, capabilities: ["steer"], turns: [...given.snapshot.turns, { id: "own", state: "queued" }, { id: "other", state: "queued" }], items: [queued("own"), queued("other")] };
	await act(async () => { renderer = create(<ChatComposer {...given} snapshot={snapshot as never} onPromoteQueuedTurn={vi.fn()} onCancelQueuedTurn={vi.fn()} directsQueuedTurn={(id) => id === "own"} />); });
	const actions = renderer.root.findAll((node) => (node.type as unknown) === "Pressable").map((node) => String(node.props.accessibilityLabel)).filter((label) => label.includes("queued message"));
	expect(actions).toEqual(["Steer queued message: own", "Delete queued message: own"]);
});
