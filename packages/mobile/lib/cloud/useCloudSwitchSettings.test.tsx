import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useState, type ComponentProps } from "react";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: (cb: () => void) => { cb(); return 1; } });
const { request, storage, paste, keyboard } = vi.hoisted(() => ({ keyboard: { dismiss: (() => {}) as () => void, isVisible: () => true, listeners: new Map<string, Set<() => void>>(), addListener(event: string, handler: () => void) { const set = keyboard.listeners.get(event) ?? new Set(); keyboard.listeners.set(event, set); set.add(handler); return { remove: () => set.delete(handler) }; } }, paste: { handler: null as null | ((assets: unknown[]) => void) }, request: vi.fn(), storage: { getItem: vi.fn(async (_key: string) => null as string | null), setItem: vi.fn(async (_key: string, _value: string) => {}), removeItem: vi.fn(async (_key: string) => {}) } }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
vi.mock("react-native", () => ({
	Platform: { OS: "ios" },
	ActivityIndicator: "ActivityIndicator", Image: "Image", Keyboard: keyboard, BackHandler: { addEventListener: () => ({ remove: () => {} }) },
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
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: { setFocusTo: () => {} }, useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 }, height: { value: 0 } }), useReanimatedFocusedInput: () => ({ input: { value: null } }), useKeyboardHandler: () => {} }));
vi.mock("../model-wheel", () => ({ ModelWheelHost: "ModelWheelHost" }));
const focus = vi.hoisted(() => ({ on: true }));
vi.mock("expo-router", () => ({ useRouter: () => ({ push: vi.fn() }), useIsFocused: () => focus.on }));
// The full-screen editor opens over the window, outside what these tests draw.
vi.mock("../chat/ComposerEditor", () => ({ ComposerEditorHost: () => null }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("../api", () => ({ apiRequest: request, ApiError: class extends Error {}, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
vi.mock("../chat/conversationEvents", () => ({ subscribeConversationEvents: () => () => {} }));
vi.mock("../chat/conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
// Saving the transcript for after a restart is not under test here.
vi.mock("../chat/savedConversations", () => ({ conversationSaver: { schedule: () => {}, flush: async () => {} }, loadSavedConversation: async () => null }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemedStyles: (factory: (theme: object) => unknown) => factory({}) }));
vi.mock("../voice/MicKey", () => ({ MicKey: "MicKey" }));
vi.mock("../voice/useVoiceInput", () => ({ useVoiceInput: () => ({}) }));
vi.mock("../chat/chatSheetRegistry", () => ({ chatSheetRoute: vi.fn() }));
vi.mock("../chat/ChatAttachmentMenu", () => ({ ChatAttachmentMenu: "ChatAttachmentMenu", ComposerMenuAnchor: ({ children }: { children?: unknown }) => children }));
vi.mock("../ImageViewer", () => ({ ImageViewer: "ImageViewer" }));
vi.mock("../chat/useImagePaste", () => ({ useImagePaste: (handler: typeof paste.handler) => { paste.handler = handler; return () => {}; } }));
vi.mock("../chat/composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: false }));
vi.mock("../chat/ChatTurnSettingsControl", () => ({ ChatTurnSettingsControl: "ChatTurnSettingsControl" }));
vi.mock("../chat/RequestCard", () => ({ RequestCard: "RequestCard" }));
vi.mock("../chat/ConnectorRequestCard", () => ({ ConnectorRequestCard: "ConnectorRequestCard" }));
vi.mock("../effort-slider", () => ({ EffortSliderOverlay: "EffortSliderOverlay" }));
vi.mock("../chat/PRChip", () => ({ PRChipContent: "PRChipContent", prChipAccessibilityLabel: (pr: { number: number }, _summary: unknown, badge?: { more: number }) => `Pull request ${pr.number}${badge?.more ? ` and ${badge.more} more` : ""}` }));
vi.mock("../pull-request-picker", () => ({ PullRequestPickerOverlay: "PullRequestPickerOverlay" }));
vi.mock("../permission-picker", () => ({ PermissionPickerHost: "PermissionPickerHost", PermissionPickerButton: "PermissionPickerButton" }));
vi.mock("../effort-slider-host", () => ({ EffortSliderHost: "EffortSliderHost" }));

import type { PendingAgentSwitch } from "../agentSwitch";
import { ChatComposer } from "../chat/ChatComposer";
import { ChatTurnSettingsControl } from "../chat/ChatTurnSettingsControl";
import type { ChatModel, TurnSettings } from "../chat/types";
import { settingsKey } from "./turnSettings";
import { useCloudSwitchSettings } from "./useCloudSwitchSettings";

const CLAUDE: ChatModel[] = [{ id: "opus", displayName: "Opus", default: true, efforts: ["low", "high", "max"], defaultEffort: "high" }];
const CODEX: ChatModel[] = [
	{ id: "gpt", displayName: "GPT", default: true, efforts: ["low", "medium", "xhigh"], defaultEffort: "medium" },
	{ id: "gpt-mini", displayName: "GPT Mini", default: false },
];

let renderer: ReactTestRenderer;
let pick: (next: PendingAgentSwitch | undefined) => void;
let sent: () => TurnSettings;
let send: ReturnType<typeof useCloudSwitchSettings>["atSend"];
const requesting = { current: false };
const onSettings = vi.fn(async (_settings: TurnSettings) => {});

function Chat({ harness, started }: { harness: string; started?: PendingAgentSwitch }) {
	const [pending, setPending] = useState<PendingAgentSwitch>();
	pick = setPending;
	const { nextTurn, atSend } = useCloudSwitchSettings({ orgId: "org", sessionId: "s1", harness, pending, started, requesting, chatModels: { codex: CODEX, "claude-code": CLAUDE }, onPick: setPending });
	sent = () => atSend(pending!).settings;
	send = atSend;
	const props = {
		sessionId: "s1", config: null, machine: "", cloud: true,
		snapshot: { harness, turns: [], items: [], controller: { state: "idle" }, settings: harness === "codex" ? { model: "gpt", reasoningEffort: "xhigh" } : { model: "opus", reasoningEffort: "max" } },
		skills: [], filePaths: [], models: harness === "codex" ? CODEX : CLAUDE, restingInset: 0,
		otherAgents: { agents: [{ id: "codex", label: "Codex" }], models: {}, pending, started, nextTurn, onPick: setPending },
		onSend: vi.fn(), onSteer: vi.fn(), onAcknowledgeSend: vi.fn(), onSettings,
	} as unknown as ComponentProps<typeof ChatComposer>;
	return <ChatComposer {...props} />;
}

const open = (props: ComponentProps<typeof Chat>) => act(async () => { renderer = create(<Chat {...props} />); });
const switchTo = (next: PendingAgentSwitch | undefined) => act(async () => { pick(next); });
const choices = () => renderer.root.findByType(ChatTurnSettingsControl).props.effort.choices as { value: string; selected: boolean }[];
const levels = () => choices().map((choice) => choice.value);
const shown = () => choices().find((choice) => choice.selected)?.value;
const slider = () => renderer.root.find((node) => (node.type as unknown) === "EffortSliderHost").props;
const chooseEffort = (level: string) => act(async () => { slider().onChoose(level); slider().onRelease(); });
const codex = (extra: Partial<PendingAgentSwitch> = {}): PendingAgentSwitch => ({ harness: "codex", modelLabel: "GPT", ...extra });

beforeEach(() => { storage.getItem.mockImplementation(async () => null); });
afterEach(() => { requesting.current = false; act(() => renderer.unmount()); vi.clearAllMocks(); });

it("shows the picked agent's effort at once, and the old agent's own once the pick is dropped", async () => {
	await open({ harness: "claude-code" });
	expect([levels(), shown()]).toEqual([["low", "high", "max"], "max"]);
	await switchTo(codex());
	expect([levels(), shown()]).toEqual([["low", "medium", "xhigh"], "medium"]);
	expect(sent()).toEqual({ reasoningEffort: "medium" });
	await switchTo(undefined);
	expect([levels(), shown()]).toEqual([["low", "high", "max"], "max"]);
});

it("gives an effort chosen while the switch waits to the new agent, never to the running one", async () => {
	await open({ harness: "claude-code" });
	await switchTo(codex({ model: "gpt" }));
	await chooseEffort("xhigh");
	expect(shown()).toBe("xhigh");
	expect(sent()).toEqual({ model: "gpt", reasoningEffort: "xhigh" });
	expect(onSettings).not.toHaveBeenCalled();
});

it("shows no effort for a model without levels, and sends none", async () => {
	await open({ harness: "claude-code" });
	await switchTo(codex({ model: "gpt-mini", effort: "xhigh" }));
	expect(levels()).toEqual([]);
	expect(sent()).toEqual({ model: "gpt-mini" });
});

it("starts a switch back on the effort this chat last ran that agent at, until another is picked", async () => {
	storage.getItem.mockImplementation(async (key: string) => key === settingsKey("org", "s1", "codex") ? JSON.stringify({ model: "gpt", reasoningEffort: "low" }) : null);
	await open({ harness: "claude-code" });
	await switchTo(codex());
	expect(shown()).toBe("low");
	expect(sent()).toEqual({ reasoningEffort: "low" });
	// The model's default, picked over the remembered level.
	await chooseEffort("medium");
	expect(shown()).toBe("medium");
	expect(sent()).toEqual({ reasoningEffort: "medium" });
});

it("keeps a started switch's agent on show, read-only, until the chat runs it", async () => {
	await open({ harness: "claude-code", started: codex({ model: "gpt", effort: "xhigh" }) });
	expect([levels(), shown()]).toEqual([["low", "medium", "xhigh"], "xhigh"]);
	expect(slider().busy).toBe(true);
	await act(async () => { renderer.update(<Chat harness="claude-code" />); });
	expect(shown()).toBe("max");
	expect(slider().busy).toBe(false);
});

it("sends the effort shown as the request is built, not as the send was tapped", async () => {
	let loaded: (saved: string) => void = () => {};
	storage.getItem.mockImplementation((key: string) => key === settingsKey("org", "s1", "codex") ? new Promise<string>((resolve) => { loaded = resolve; }) : Promise.resolve(null));
	await open({ harness: "claude-code" });
	const tapped = codex();
	await switchTo(tapped);
	const atTap = send;
	expect(shown()).toBe("medium");
	await act(async () => { loaded(JSON.stringify({ reasoningEffort: "low" })); });
	expect(shown()).toBe("low");
	expect(atTap(tapped).settings).toEqual({ reasoningEffort: "low" });
	await chooseEffort("xhigh");
	expect(atTap(tapped).settings).toEqual({ reasoningEffort: "xhigh" });
});

it("closes the open pickers as a switch starts, dropping a level not yet saved", async () => {
	await open({ harness: "claude-code" });
	await act(async () => { slider().slider.setOpen(true); slider().onChoose("low"); });
	await act(async () => { renderer.update(<Chat harness="claude-code" started={codex({ model: "gpt", effort: "xhigh" })} />); });
	expect(slider().slider.isOpen()).toBe(false);
	expect(renderer.root.find((node) => (node.type as unknown) === "ModelWheelHost").props.settingsLocked).toBe(true);
	// The host commits what the finger left as it closes.
	await act(async () => { slider().onClose(); });
	expect(slider().slider.pick()).toBeUndefined();
	expect(onSettings).not.toHaveBeenCalled();
});

it("keeps a tapped agent's remembered effort when another agent is picked while the send waits", async () => {
	storage.getItem.mockImplementation(async (key: string) => key === settingsKey("org", "s1", "codex") ? JSON.stringify({ reasoningEffort: "low" }) : key === settingsKey("org", "s1", "grok") ? JSON.stringify({ reasoningEffort: "xhigh" }) : null);
	await open({ harness: "claude-code" });
	const tapped = codex();
	await switchTo(tapped);
	await switchTo({ harness: "grok", modelLabel: "Grok" });
	expect(send(tapped).settings).toEqual({ reasoningEffort: "low" });
});

it("refuses an effort once the switch has started, even before the pick clears", async () => {
	await open({ harness: "claude-code" });
	await switchTo(codex({ model: "gpt" }));
	await act(async () => { slider().slider.setOpen(true); slider().onChoose("xhigh"); });
	await act(async () => { renderer.update(<Chat harness="claude-code" started={codex({ model: "gpt", effort: "medium" })} />); });
	await act(async () => { slider().onClose(); });
	expect(sent()).toEqual({ model: "gpt", reasoningEffort: "medium" });
	expect(slider().slider.pick()).toBeUndefined();
});

it("refuses an effort while the switch's request is on its way", async () => {
	await open({ harness: "claude-code" });
	await switchTo(codex({ model: "gpt" }));
	requesting.current = true;
	await chooseEffort("xhigh");
	expect(shown()).toBe("medium");
	expect(slider().slider.pick()).toBeUndefined();
	expect(sent()).toEqual({ model: "gpt", reasoningEffort: "medium" });
});
