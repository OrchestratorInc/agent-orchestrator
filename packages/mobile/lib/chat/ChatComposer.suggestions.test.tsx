import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { Keyboard, TextInput } from "react-native";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: (cb: () => void) => { cb(); return 1; } });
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
vi.mock("../permission-picker", () => ({ PermissionPickerHost: "PermissionPickerHost", PermissionPickerButton: "PermissionPickerButton" }));
vi.mock("../model-wheel", () => ({ ModelWheelHost: "ModelWheelHost" }));
vi.mock("../pull-request-picker", () => ({ PullRequestPickerOverlay: "PullRequestPickerOverlay" }));
vi.mock("./PRChip", () => ({ PRChipContent: "PRChipContent", prChipAccessibilityLabel: () => "Pull request" }));
vi.mock("./ComposerReferenceChips", () => ({ ComposerReferenceChips: "ComposerReferenceChips" }));
vi.mock("./ComposerSuggestionPanel", () => ({ ComposerSuggestionPanel: "ComposerSuggestionPanel" }));

import { ChatComposer } from "./ChatComposer";
import { chatSheetRoute } from "./chatSheetRegistry";
import { encodeResponseDraft } from "./responseQuotes";

const skills = [
	{ name: "approve", description: "Approve a pending dangerous command", source: "AO" },
	{ name: "background", description: "Run a prompt in the background", source: "AO" },
];

const props = () => ({
	sessionId: "session", config: null, machine: "",
	snapshot: { turns: [], items: [], controller: { state: "idle" }, settings: {} },
	skills: [], filePaths: [], models: [], restingInset: 0,
	onLoadSkills: vi.fn(async () => skills),
	onLoadFiles: vi.fn(async () => ({ paths: ["src/app.ts", "README.md"], truncated: false })),
	onSend: vi.fn(async () => "send-id"), onSteer: vi.fn(), onAcknowledgeSend: vi.fn(async () => {}), onQuoteHandled: vi.fn(),
} as unknown as ComponentProps<typeof ChatComposer>);
let renderer: ReactTestRenderer;
afterEach(() => { if (renderer) act(() => renderer.unmount()); vi.clearAllMocks(); });

async function type(value: string, cursor = value.length) {
	const field = renderer.root.findByType(TextInput);
	await act(async () => {
		field.props.onFocus();
		field.props.onChangeText(value);
		field.props.onSelectionChange({ nativeEvent: { selection: { start: cursor, end: cursor } } });
	});
}
const panels = () => renderer.root.findAllByType("ComposerSuggestionPanel" as never);
const labels = () => (panels()[0]?.props.items as { label: string }[] | undefined)?.map((item) => item.label);

it("lists skills inline above the composer when a message starts with /, without opening a sheet", async () => {
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	expect(panels()).toHaveLength(0);
	await type("/");
	expect(p.onLoadSkills).toHaveBeenCalledTimes(1);
	expect(panels()).toHaveLength(1);
	expect(panels()[0].props.kind).toBe("skills");
	expect(labels()).toEqual(["approve", "background"]);
	expect(chatSheetRoute).not.toHaveBeenCalled();
});

it("filters as the query is typed and loads the catalog once per trigger", async () => {
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("/");
	await type("/ba");
	expect(labels()).toEqual(["background"]);
	expect(p.onLoadSkills).toHaveBeenCalledTimes(1);
});

it("inserts the chosen skill, closes the list, and keeps the rest of the draft", async () => {
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("/ap");
	await act(async () => panels()[0].props.onSelect({ value: "approve", label: "approve" }));
	expect(renderer.root.findByType(TextInput).props.value).toBe("/approve ");
	expect(panels()).toHaveLength(0);
});

it("shows a loading state until the catalog arrives", async () => {
	const p = props();
	let resolve!: (value: typeof skills) => void;
	p.onLoadSkills = vi.fn(() => new Promise<typeof skills>((done) => { resolve = done; })) as never;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("/");
	expect(panels()[0].props.items).toBeUndefined();
	await act(async () => resolve(skills));
	expect(labels()).toEqual(["approve", "background"]);
});

it("stays out of the way of a slash mid-message and of text that matches no skill", async () => {
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("hello /");
	expect(panels()).toHaveLength(0);
	await type("/usr/local/bin");
	expect(panels()).toHaveLength(0);
});

it("lists worktree files for @ and inserts the path without the sigil", async () => {
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("look at @app");
	expect(p.onLoadFiles).toHaveBeenCalledTimes(1);
	expect(panels()[0].props.kind).toBe("files");
	expect(labels()).toEqual(["app.ts"]);
	await act(async () => panels()[0].props.onSelect({ value: "src/app.ts", label: "app.ts" }));
	expect(renderer.root.findByType(TextInput).props.value).toBe("look at src/app.ts ");
	expect(panels()).toHaveLength(0);
});

it("hides the list when the field loses focus and brings it back on focus", async () => {
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("/");
	await act(async () => renderer.root.findByType(TextInput).props.onBlur());
	expect(panels()).toHaveLength(0);
	await act(async () => renderer.root.findByType(TextInput).props.onFocus());
	expect(panels()).toHaveLength(1);
});

it("reads an unreported caret as the end of text set from outside the field", async () => {
	// A restored draft puts the native caret at the end without a selection event.
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	const field = renderer.root.findByType(TextInput);
	await act(async () => { field.props.onFocus(); field.props.onChangeText("/ap"); });
	expect(labels()).toEqual(["approve"]);
});

it("keeps the reported caret when a late draft read leaves the typed text in place", async () => {
	let restore!: (value: string | null) => void;
	storage.getItem.mockImplementationOnce(() => new Promise<string | null>((done) => { restore = done; }));
	const p = { ...props(), machine: "machine" } as ComponentProps<typeof ChatComposer>;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("/ap fix", 3);
	expect(labels()).toEqual(["approve"]);
	await act(async () => restore(encodeResponseDraft("Saved reply", [])));
	expect(renderer.root.findByType(TextInput).props.value).toBe("/ap fix");
	expect(labels()).toEqual(["approve"]);
});

it("lists skills on focus for a restored / draft", async () => {
	storage.getItem.mockResolvedValueOnce(encodeResponseDraft("/ap", []));
	const p = { ...props(), machine: "machine" } as ComponentProps<typeof ChatComposer>;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	expect(renderer.root.findByType(TextInput).props.value).toBe("/ap");
	await act(async () => renderer.root.findByType(TextInput).props.onFocus());
	expect(labels()).toEqual(["approve"]);
});

it("closes the list after replacing a token that already has a space after it", async () => {
	const p = props();
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("/ap fix", 3);
	expect(labels()).toEqual(["approve"]);
	await act(async () => panels()[0].props.onSelect({ value: "approve", label: "approve" }));
	expect(renderer.root.findByType(TextInput).props.value).toBe("/approve fix");
	expect(panels()).toHaveLength(0);
});

it("falls back to the current paths when a reload fails after an earlier load", async () => {
	const p = props();
	p.onLoadFiles = vi.fn(async () => ({ paths: ["old.ts"], truncated: false }));
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("see @");
	expect(labels()).toEqual(["old.ts"]);
	await type("see ");
	const next = { ...p, filePaths: ["new.ts"], onLoadFiles: vi.fn(async () => { throw new Error("offline"); }) } as ComponentProps<typeof ChatComposer>;
	await act(async () => renderer.update(<ChatComposer {...next} />));
	await type("see @");
	expect(next.onLoadFiles).toHaveBeenCalledTimes(1);
	expect(labels()).toEqual(["new.ts"]);
});

it("mentions an orchestrator from the @ list, as a message of its own rather than a steer", async () => {
	const p = { ...props(), bots: [{ projectId: "p-bo", name: "Bo", look: "blue" }] } as ComponentProps<typeof ChatComposer>;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("ask @");
	expect(labels()).toEqual(["Bo", "README.md", "app.ts"]);
	await act(async () => panels()[0].props.onSelect({ value: "Bo", label: "Bo", bot: { look: "blue" } }));
	expect(renderer.root.findByType(TextInput).props.value).toBe("ask @Bo ");
	expect(panels()).toHaveLength(0);
	await act(async () => { await renderer.root.findByProps({ accessibilityLabel: "Send message" }).props.onPress(); });
	expect(p.onSend).toHaveBeenCalledWith("ask @Bo", undefined, undefined, undefined);
	expect(p.onSteer).not.toHaveBeenCalled();
});

const reviewer = { href: "ao://sessions/web/web-2", title: "Bo asks for [review]", harness: "codex" };
const references = { sessions: [reviewer], pullRequests: [{ href: "https://github.com/acme/web/pull/48", number: 48, detail: "Fix login" }] };
const pick = (label: string) => act(async () => panels()[0].props.onSelect((panels()[0].props.items as { label: string }[]).find((item) => item.label === label)));
const send = () => act(async () => { await renderer.root.findByProps({ accessibilityLabel: "Send message" }).props.onPress(); });

it("groups a bare @ and reads the file list only once Files is opened or something is typed", async () => {
	const p = { ...props(), bots: [{ projectId: "p-bo", name: "Bo", look: "blue" }], onReferences: vi.fn(() => references) } as ComponentProps<typeof ChatComposer>;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("see @");
	expect(labels()).toEqual(["Bo", "Files", "Sessions", "Pull requests"]);
	expect(p.onLoadFiles).not.toHaveBeenCalled();
	await pick("Files");
	expect(labels()).toEqual(["Files", "src", "README.md"]);
	expect(p.onLoadFiles).toHaveBeenCalledTimes(1);
	await pick("src");
	expect(labels()).toEqual(["src", "app.ts"]);
	await type("see @a");
	expect(labels()).toEqual(["Bo asks for [review]", "app.ts", "README.md"]);
	expect(p.onLoadFiles).toHaveBeenCalledTimes(1);
	expect(p.onReferences).toHaveBeenCalledTimes(1);
	await type("see ");
	await type("see @a");
	expect(labels()).toEqual(["app.ts", "README.md", "Bo asks for [review]"]);
});

it("sends a picked session and pull request as links, without mentioning an orchestrator its title names", async () => {
	const p = { ...props(), bots: [{ projectId: "p-bo", name: "Bo", look: "blue" }], onReferences: () => references } as ComponentProps<typeof ChatComposer>;
	p.snapshot = { ...p.snapshot, turns: [{ id: "t", status: "running" }], capabilities: ["steer"] } as never;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("compare @");
	await pick("Sessions");
	await pick("Bo asks for [review]");
	expect(renderer.root.findByType(TextInput).props.value).toBe("compare @Bo asks for [review] ");
	await type("compare @Bo asks for [review] with @");
	await pick("Pull requests");
	await pick("#48");
	await send();
	expect(p.onSend).toHaveBeenCalledWith(
		"compare [Bo asks for \\[review\\]](ao://sessions/web/web-2) with https://github.com/acme/web/pull/48",
		undefined, undefined, undefined,
		"compare @Bo asks for [review] with #48",
	);
});

it("links a picked session again in a restored draft", async () => {
	const picked = { kind: "session" as const, token: "@Login page", title: "Login page", href: "ao://sessions/web/web-3" };
	storage.getItem.mockResolvedValueOnce(encodeResponseDraft("ask @Login page", [], [picked]));
	const p = { ...props(), machine: "machine" } as ComponentProps<typeof ChatComposer>;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	expect(renderer.root.findByType(TextInput).props.value).toBe("ask @Login page");
	await send();
	expect(vi.mocked(p.onSend).mock.calls[0]![0]).toBe("ask [Login page](ao://sessions/web/web-3)");
});

it("lets a picked session's words go with the message that sent them, and brings them back with one that failed", async () => {
	const session = { href: "ao://sessions/web/web-3", title: "Login page" };
	const p = { ...props(), onReferences: () => ({ sessions: [session], pullRequests: [] }) } as ComponentProps<typeof ChatComposer>;
	vi.mocked(p.onSend).mockRejectedValueOnce(new Error("offline"));
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("ask @");
	await pick("Sessions");
	await pick("Login page");
	await send();
	expect(renderer.root.findByType(TextInput).props.value).toBe("ask @Login page ");
	await send();
	await type("ask @Login page");
	await send();
	const link = "ask [Login page](ao://sessions/web/web-3)";
	expect(vi.mocked(p.onSend).mock.calls.map(([text]) => text)).toEqual([link, link, "ask @Login page"]);
});

it("still mentions an orchestrator beside a picked session of the same name", async () => {
	const session = { href: "ao://sessions/web/web-3", title: "Bo" };
	const p = { ...props(), bots: [{ projectId: "p-bo", name: "Bo", look: "blue" }], onReferences: () => ({ sessions: [session], pullRequests: [] }) } as ComponentProps<typeof ChatComposer>;
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("@Bo look at @");
	await pick("Sessions");
	await act(async () => panels()[0].props.onSelect((panels()[0].props.items as { value: string }[]).find((item) => item.value === session.href)));
	await send();
	expect(vi.mocked(p.onSend).mock.calls[0]![0]).toBe("@Bo look at [Bo](ao://sessions/web/web-3)");
});

it("links a picked session again when its send is discarded in a chat left and reopened meanwhile", async () => {
	const session = { href: "ao://sessions/web/web-3", title: "Login page" };
	const picked = { kind: "session" as const, token: "@Login page", ...session };
	const p = { ...props(), machine: "machine", onReferences: () => ({ sessions: [session], pullRequests: [] }) } as ComponentProps<typeof ChatComposer>;
	let fail!: (cause: unknown) => void;
	vi.mocked(p.onSend).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	await type("ask @");
	await pick("Sessions");
	await pick("Login page");
	await act(async () => { void renderer.root.findByProps({ accessibilityLabel: "Send message" }).props.onPress(); });
	act(() => renderer.unmount());
	storage.getItem.mockResolvedValueOnce(encodeResponseDraft("ask @Login page ", [], [picked]));
	await act(async () => { renderer = create(<ChatComposer {...p} />); });
	expect(renderer.root.findByType(TextInput).props.value).toBe("");
	await act(async () => { fail(Object.assign(new Error("offline"), { deliveryUncertain: true })); });
	await act(async () => renderer.update(<ChatComposer {...p} discardedSend={{ id: "send-id", text: "ask @Login page" }} />));
	await send();
	expect(vi.mocked(p.onSend).mock.calls[1]![0]).toBe("ask [Login page](ao://sessions/web/web-3)");
});
