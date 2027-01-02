import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: (cb: () => void) => { cb(); return 1; } });
const { request, storage, paste } = vi.hoisted(() => ({ paste: { handler: null as null | ((assets: unknown[]) => void) }, request: vi.fn(), storage: { getItem: vi.fn(async (_key: string) => null as string | null), setItem: vi.fn(async (_key: string, _value: string) => {}), removeItem: vi.fn(async (_key: string) => {}) } }));
vi.mock("../orchestrator/v2Setting", () => ({ useOrchestratorV2: () => false }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
const announce = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
	AccessibilityInfo: { announceForAccessibilityWithOptions: announce },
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
const focus = vi.hoisted(() => ({ chat: true }));
vi.mock("expo-router", () => ({ useIsFocused: () => focus.chat }));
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
afterEach(() => { if (renderer) act(() => renderer.unmount()); vi.clearAllMocks(); focus.chat = true; });

const field = () => renderer.root.findByProps({ accessibilityLabel: "Message the agent" });
const roundButton = (label: string) => renderer.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === label);
const down = { kind: "unreachable", text: "Can't reach Studio · updated 3m ago" } as const;
const reconnecting = { kind: "reconnecting", text: "Reconnecting to Studio…" } as const;
// The frame the field sits in: a Pressable that only focuses the field.
const fieldFrame = () => renderer.root.find((node) => (node.type as unknown) === "Pressable" && node.props.accessible === false && node.findAll((child) => child.props.accessibilityLabel === "Message the agent").length > 0);
const dimmed = () => (fieldFrame().props.style as unknown[]).flat().some((style) => Boolean(style) && (style as { opacity?: number }).opacity !== undefined);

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

// A draft over a down machine looks as stuck as it is; empty, the placeholder
// carries the state and stays readable.
it("dims a draft while the machine is down, and only then", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={{ kind: "offline", text: "You're offline" }} onRetryMachine={vi.fn()} />); });
	expect(dimmed()).toBe(false);
	await act(async () => { field().props.onChangeText("hello"); });
	expect(dimmed()).toBe(true);
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={reconnecting} onRetryMachine={vi.fn()} />); });
	expect(dimmed()).toBe(false);
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={null} onRetryMachine={vi.fn()} />); });
	expect(dimmed()).toBe(false);
});

// A quote makes a draft but leaves the field empty, its placeholder showing.
it("leaves an empty field's status readable beside a quote", async () => {
	const quoteRequest = { id: "quote-1", text: "Try a duotone version", source: { turnId: "turn-1" } } as never;
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} quoteRequest={quoteRequest} machineState={{ kind: "offline", text: "You're offline" }} onRetryMachine={vi.fn()} />); });
	expect(renderer.root.findAll((node) => typeof node.props.accessibilityLabel === "string" && node.props.accessibilityLabel.startsWith("Remove quote"))).not.toHaveLength(0);
	expect(dimmed()).toBe(false);
	await act(async () => { field().props.onChangeText("and this"); });
	expect(dimmed()).toBe(true);
});

// The age in the text ticks over every minute; only a new state is news. Queued,
// so it never cuts off speech already under way on iOS.
it("announces a new state, queued, but not its age ticking over", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={{ ...down, text: "Can't reach Studio · updated 4m ago" }} onRetryMachine={vi.fn()} />); });
	expect(announce.mock.calls).toEqual([[down.text, { queue: true }]]);
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={{ kind: "offline", text: "You're offline" }} onRetryMachine={vi.fn()} />); });
	expect(announce.mock.calls.map(([text]) => text)).toEqual([down.text, "You're offline"]);
});

// Pasting attaches too, so it follows the attach menu's gate.
it("takes no pasted images while the machine is down", async () => {
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	expect(paste.handler).toBeNull();
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={reconnecting} onRetryMachine={vi.fn()} />); });
	expect(paste.handler).toBeTypeOf("function");
});

// The chat stays mounted under a page opened over it; that page's reader
// shouldn't hear the chat's machine. Coming back says what changed meanwhile.
it("announces only while the chat is in front", async () => {
	focus.chat = false;
	await act(async () => { renderer = create(<ChatComposer {...props("completed")} machineState={reconnecting} onRetryMachine={vi.fn()} />); });
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	expect(announce).not.toHaveBeenCalled();
	focus.chat = true;
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	expect(announce.mock.calls.map(([text]) => text)).toEqual([down.text]);
	focus.chat = false;
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	focus.chat = true;
	await act(async () => { renderer.update(<ChatComposer {...props("completed")} machineState={down} onRetryMachine={vi.fn()} />); });
	expect(announce).toHaveBeenCalledOnce();
});

// On iOS a send from a focused field waits for the blur (useSettledField). The
// machine can go down in that wait, and the message then stays a draft.
describe("a send waiting for the field to settle", () => {
	const focusedField = { createNodeMock: () => ({ isFocused: () => true, blur: vi.fn(), focus: vi.fn() }) };
	const sendThenBlur = async (after: typeof down | typeof reconnecting) => {
		const base = props("completed");
		await act(async () => { renderer = create(<ChatComposer {...base} machineState={reconnecting} onRetryMachine={vi.fn()} />, focusedField); });
		await act(async () => { field().props.onChangeText("hello"); });
		await act(async () => { roundButton("Send message")[0].props.onPress(); });
		expect(base.onSend).not.toHaveBeenCalled();
		await act(async () => { renderer.update(<ChatComposer {...base} machineState={after} onRetryMachine={vi.fn()} />); });
		await act(async () => { field().props.onBlur(); });
		return base.onSend;
	};

	it("goes when the machine is still coming back", async () => {
		expect(await sendThenBlur(reconnecting)).toHaveBeenCalledOnce();
	});

	it("stays a draft when the machine went down meanwhile", async () => {
		expect(await sendThenBlur(down)).not.toHaveBeenCalled();
		expect(field().props.value).toBe("hello");
	});
});

// A request card takes the pill's place, and with it the placeholder and Retry.
describe("over a request card", () => {
	const approval = { kind: "approval", title: "Run the tests?", pages: [] } as never;
	const note = () => renderer.root.findAll((node) => node.props.testID === "composer-machine-note" && (node.type as unknown) === "View");

	it("keeps the machine's state and Retry", async () => {
		const onRetryMachine = vi.fn();
		await act(async () => { renderer = create(<ChatComposer {...props("completed")} request={approval} machineState={down} onRetryMachine={onRetryMachine} />); });
		expect(renderer.root.findAllByType("RequestCard" as never)).toHaveLength(1);
		expect(note()).toHaveLength(1);
		expect(note()[0].findAllByType("Text" as never).map((node) => node.props.children)).toEqual([down.text, "Retry"]);
		const retry = roundButton("Retry connection");
		expect(retry).toHaveLength(1);
		await act(async () => { retry[0].props.onPress(); });
		expect(onRetryMachine).toHaveBeenCalledOnce();
		await act(async () => { renderer.update(<ChatComposer {...props("completed")} request={approval} machineState={down} onRetryMachine={onRetryMachine} retryingMachine />); });
		const checking = roundButton("Checking connection");
		expect(checking).toHaveLength(1);
		expect(checking[0].props.accessibilityState).toEqual({ disabled: true, busy: true });
		expect(roundButton("Retry connection")).toHaveLength(0);
	});

	it("has nothing to retry while reconnecting, and nothing to say when live", async () => {
		await act(async () => { renderer = create(<ChatComposer {...props("completed")} request={approval} machineState={reconnecting} onRetryMachine={vi.fn()} />); });
		expect(note()).toHaveLength(1);
		expect(roundButton("Retry connection")).toHaveLength(0);
		await act(async () => { renderer.update(<ChatComposer {...props("completed")} request={approval} machineState={null} onRetryMachine={vi.fn()} />); });
		expect(note()).toHaveLength(0);
	});
});

describe("over a connector card", () => {
	const actions = { approve: vi.fn(), decline: vi.fn(), openSignIn: vi.fn(), finishSignIn: vi.fn(), restart: vi.fn() };
	const card = () => renderer.root.findAllByType("ConnectorRequestCard" as never);

	it("follows the model from request to ready", async () => {
		const request = { kind: "request", view: { id: "p1" } } as never;
		const ready = { kind: "ready", key: "linear", name: "linear" } as never;
		await act(async () => { renderer = create(<ChatComposer {...props("completed")} connector={{ model: request, actions, onDismiss: vi.fn() }} />); });
		expect(card().map((node) => node.props.model)).toEqual([request]);
		await act(async () => { renderer.update(<ChatComposer {...props("completed")} connector={{ model: ready, actions, onDismiss: vi.fn() }} />); });
		expect(card().map((node) => node.props.model)).toEqual([ready]);
	});
});

it("keeps a long paste as text until the draft is read back, then attaches the next one", async () => {
	let finish = (_value: string | null) => {};
	storage.getItem.mockImplementationOnce(() => new Promise<string | null>((resolve) => { finish = resolve; }));
	const base = props("completed");
	const long = "line of the log\n".repeat(400);
	await act(async () => { renderer = create(<ChatComposer {...base} sessionId="early-paste" machine="host.m" snapshot={{ ...base.snapshot, capabilities: ["embedded_context"] }} />); });
	await act(async () => { field().props.onChangeText(long); });
	expect(field().props.value).toBe(long);
	await act(async () => { finish(null); });
	await act(async () => { field().props.onChangeText(""); });
	await act(async () => { field().props.onChangeText(long); });
	expect(field().props.value).toBe("");
});

it.each([
	["an agent that embeds files", { capabilities: ["images", "embedded_context"] }, {}, true],
	["an agent that takes only images", { capabilities: ["images"] }, {}, true],
	["an agent that takes neither", { capabilities: [] }, {}, true],
	["a Cloud chat that takes uploads", { capabilities: ["images"] }, { cloud: true, fileUploads: { maxBytes: 1024 * 1024 } }, true],
	["a Cloud chat that takes none", { capabilities: ["images"] }, { cloud: true, attachmentsUnavailable: true }, false],
])("offers files, and takes a long paste as one: %s", async (name, view, extra, offered) => {
	const base = props("completed");
	const long = "line of the log\n".repeat(400);
	await act(async () => { renderer = create(<ChatComposer {...base} {...extra} sessionId={name} machine="host.files" snapshot={{ ...base.snapshot, ...view }} />); });
	expect(renderer.root.findByType("ChatAttachmentMenu" as never).props.canAttachFile).toBe(offered);
	await act(async () => { field().props.onChangeText(long); });
	expect(field().props.value).toBe(offered ? "" : long);
});
