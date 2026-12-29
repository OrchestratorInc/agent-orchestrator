import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });
const { paste, platform } = vi.hoisted(() => ({ paste: { handler: null as null | ((assets: unknown[]) => void) }, platform: { OS: "android" } }));
vi.mock("react-native", () => ({
	Platform: platform, AppState: { addEventListener: () => ({ remove: vi.fn() }) },
	ActivityIndicator: "ActivityIndicator", Image: "Image", Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", TextInput: "TextInput", View: "View",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
}));
vi.mock("react-native-reanimated", () => ({ default: { View: "AnimatedView" }, useAnimatedStyle: () => ({}) }));
vi.mock("react-native-keyboard-controller", () => ({ useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 } }) }));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn() } }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemedStyles: (factory: (theme: object) => unknown) => factory({}) }));
vi.mock("../voice/MicKey", () => ({ MicKey: "MicKey" }));
vi.mock("../voice/DictationField", () => ({ DictationField: "DictationField" }));
const start = vi.hoisted(() => vi.fn(async (callbacks: VoiceCallbacks) => callbacks.onReady()));
vi.mock("../voice/deviceProvider", () => ({ getDeviceVoiceProvider: () => ({
	available: () => true, requestPermission: async () => true, start, abort: vi.fn(),
}) }));
vi.mock("./ChatAttachmentMenu", () => ({ ChatAttachmentMenu: "ChatAttachmentMenu", ComposerMenuAnchor: ({ children }: { children?: unknown }) => children }));
vi.mock("../ImageViewer", () => ({ ImageViewer: "ImageViewer" }));
vi.mock("./useImagePaste", () => ({ useImagePaste: (handler: typeof paste.handler) => { paste.handler = handler; return () => {}; } }));
vi.mock("./composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: false }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));

import { launchImageLibraryAsync } from "expo-image-picker";
import { ChatAttachmentMenu } from "./ChatAttachmentMenu";
import { MicKey } from "../voice/MicKey";
import type { VoiceCallbacks } from "../voice/types";
import { HardwareReturn } from "./HardwareReturn";
import { imageReceiptCases } from "./imageReceiptCases";
import { ReviewerComposer } from "./ReviewerComposer";

const props = () => ({
	attachmentKey: "reviewer.host.review-1", busy: false, stopped: false, restingInset: 0,
	onSend: vi.fn(async () => "send-id"), onAcknowledgeSend: vi.fn(async () => {}), onInterrupt: vi.fn(async () => {}),
} as ComponentProps<typeof ReviewerComposer>);
let renderer: ReactTestRenderer;
afterEach(() => { if (renderer) act(() => renderer.unmount()); vi.clearAllMocks(); });

it("keeps a photo picked while Android remounts the reviewer chat, labelled by its bytes", async () => {
	const JPEG = "/9j/4AAQSkZJRgAB";
	let pick!: (result: unknown) => void;
	vi.mocked(launchImageLibraryAsync).mockImplementation(() => new Promise((resolve) => { pick = resolve; }) as never);
	const p = props();
	await act(async () => { renderer = create(<ReviewerComposer {...p} />); });
	act(() => renderer.root.findByType(ChatAttachmentMenu).props.onChoosePhoto());
	act(() => renderer.unmount());
	await act(async () => pick({ canceled: false, assets: [{ uri: "file:///shot.png", fileName: "shot.png", width: 1, height: 1, base64: JPEG, mimeType: "image/png" }] }));
	await act(async () => { renderer = create(<ReviewerComposer {...p} />); });
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Remove shot.png" })).toHaveLength(1);
	await act(async () => renderer.root.findByProps({ accessibilityLabel: "Send reply" }).props.onPress());
	expect(p.onSend).toHaveBeenCalledExactlyOnceWith("", [{ mimeType: "image/jpeg", data: JPEG }], []);
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Remove shot.png" })).toHaveLength(0);
});

it("clears only what a send submitted, keeping a photo attached in a reopened reviewer composer meanwhile", async () => {
	const JPEG = "/9j/4AAQSkZJRgAB";
	const photo = (name: string) => ({ canceled: false, assets: [{ uri: `file:///${name}`, fileName: name, width: 1, height: 1, base64: JPEG, mimeType: "image/jpeg" }] });
	vi.mocked(launchImageLibraryAsync).mockResolvedValueOnce(photo("a.jpg") as never).mockResolvedValueOnce(photo("b.jpg") as never);
	let finish!: (id: string) => void;
	const p = { ...props(), attachmentKey: "reviewer.host.deferred", onSend: vi.fn(() => new Promise<string>((resolve) => { finish = resolve; })) };
	await act(async () => { renderer = create(<ReviewerComposer {...p} />); });
	await act(async () => renderer.root.findByType(ChatAttachmentMenu).props.onChoosePhoto());
	act(() => { renderer.root.findByProps({ accessibilityLabel: "Send reply" }).props.onPress(); });
	act(() => renderer.unmount());
	await act(async () => { renderer = create(<ReviewerComposer {...p} />); });
	await act(async () => renderer.root.findByType(ChatAttachmentMenu).props.onChoosePhoto());
	await act(async () => finish("send-id"));
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Remove a.jpg" })).toHaveLength(0);
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Remove b.jpg" })).toHaveLength(1);
});

it("takes pasted images only while reviewer attachments are enabled", async () => {
	const image = { uri: "paste-1", fileName: "Pasted image", mimeType: "image/png", fileSize: 5, base64: "aGVsbG8=" };
	const p = { ...props(), attachmentKey: "reviewer.host.paste", attachmentsEnabled: false };
	await act(async () => { renderer = create(<ReviewerComposer {...p} />); });
	expect(paste.handler).toBeNull();
	await act(async () => renderer.update(<ReviewerComposer {...p} attachmentsEnabled />));
	act(() => paste.handler?.([image]));
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Remove Pasted image" })).toHaveLength(1);
	await act(async () => renderer.root.findByProps({ accessibilityLabel: "Send reply" }).props.onPress());
	expect(p.onSend).toHaveBeenCalledExactlyOnceWith("", [{ mimeType: "image/png", data: "aGVsbG8=" }], []);
});

const noModifiers = { command: false, control: false, option: false };

it("sends on hardware Return and gives the field focus back once the send lands", async () => {
	let delivered!: (id: string) => void;
	const p = { ...props(), onSend: vi.fn(() => new Promise<string>((resolve) => { delivered = resolve; })) };
	const focus = vi.fn();
	// The renderer has no native field behind the ref; give it one that can take focus.
	await act(async () => { renderer = create(<ReviewerComposer {...p} />, { createNodeMock: (element) => element.type === "TextInput" ? { focus } : null }); });
	act(() => renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props.onChangeText("Check the migration too"));
	await act(async () => renderer.root.findByType(HardwareReturn).props.onReturn(noModifiers));
	expect(p.onSend).toHaveBeenCalledExactlyOnceWith("Check the migration too", [], []);
	// In flight the field is read-only; focus waits for the send to land.
	expect(focus).not.toHaveBeenCalled();
	await act(async () => delivered("send-id"));
	expect(focus).toHaveBeenCalledOnce();
	expect(renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props.value).toBe("");
});

it.each(["button", "keyboard"] as const)("sends what was typed, not the iOS inline prediction the field drops as it blurs (%s)", async (from) => {
	platform.OS = "ios";
	const p = { ...props(), attachmentKey: "reviewer.host.prediction" };
	const field = () => renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props;
	const native = { focus: vi.fn(), isFocused: () => true, blur: () => setTimeout(() => act(() => { field().onChangeText("Is there a way for it "); field().onBlur(); }), 0) };
	await act(async () => { renderer = create(<ReviewerComposer {...p} />, { createNodeMock: (element) => element.type === "TextInput" ? native : null }); });
	act(() => field().onChangeText("Is there a way for it to"));
	await act(async () => {
		if (from === "button") renderer.root.findByProps({ accessibilityLabel: "Send reply" }).props.onPress();
		else renderer.root.findByType(HardwareReturn).props.onReturn(noModifiers);
	});
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
	platform.OS = "android";
	expect(p.onSend).toHaveBeenCalledExactlyOnceWith("Is there a way for it", [], []);
	expect(field().value).toBe("");
});

it("keeps hardware Return on while the reviewer works, and ignores it there", async () => {
	const p = { ...props(), busy: true };
	const focus = vi.fn();
	await act(async () => { renderer = create(<ReviewerComposer {...p} />, { createNodeMock: (element) => element.type === "TextInput" ? { focus } : null }); });
	act(() => renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props.onChangeText("Follow-up typed mid-review"));
	// Turned off, iPadOS would take Ctrl+Return back and open its edit menu.
	expect(renderer.root.findByType(HardwareReturn).props.enabled).toBe(true);
	for (const modifiers of [noModifiers, { ...noModifiers, control: true }, { ...noModifiers, command: true }]) {
		await act(async () => renderer.root.findByType(HardwareReturn).props.onReturn(modifiers));
	}
	expect(p.onSend).not.toHaveBeenCalled();
	expect(focus).not.toHaveBeenCalled();
	expect(renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props.value).toBe("Follow-up typed mid-review");
});

it("turns hardware Return off only when the field cannot be edited", async () => {
	await act(async () => { renderer = create(<ReviewerComposer {...props()} stopped />); });
	expect(renderer.root.findByType(HardwareReturn).props.enabled).toBe(false);
});

it("retries clearing a delivered reply without resending or clearing newer text", async () => {
	const p = { ...props(), attachmentKey: "reviewer.host.cleanup" };
	vi.mocked(p.onAcknowledgeSend).mockRejectedValueOnce(new Error("Cannot clear the saved reply"));
	const completedRetry = { id: "delivered", draftText: "Compare" };
	await act(async () => { renderer = create(<ReviewerComposer {...p} completedRetry={completedRetry} />); });
	const field = () => renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props;
	act(() => field().onChangeText("Compare"));
	expect(p.onAcknowledgeSend).toHaveBeenCalledOnce();
	await act(async () => renderer.root.findByProps({ accessibilityLabel: "Retry clearing the saved reply" }).props.onPress());
	expect(p.onAcknowledgeSend).toHaveBeenNthCalledWith(2, "delivered");
	await act(async () => renderer.update(<ReviewerComposer {...p} />));
	expect(field().value).toBe("Compare");
	expect(p.onSend).not.toHaveBeenCalled();
	expect(renderer.root.findAllByProps({ accessibilityLabel: "Retry clearing the saved reply" })).toHaveLength(0);
});

it.each(["button", "keyboard"] as const)("waits for the final transcript before sending the reply (%s)", async (from) => {
	const p = props();
	await act(async () => { renderer = create(<ReviewerComposer {...p} />); });
	const field = () => renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props;
	const button = () => renderer.root.findByProps({ accessibilityLabel: "Send reply" }).props;
	const send = () => {
		if (from === "button") button().onPress();
		else renderer.root.findByType(HardwareReturn).props.onReturn(noModifiers);
	};
	act(() => field().onChangeText("before"));
	await act(async () => renderer.root.findByType(MicKey).props.onToggleLatched());
	expect(renderer.root.findByType(MicKey).props.state).toBe("recording");
	await act(async () => send());
	expect(p.onSend).not.toHaveBeenCalled();
	expect(button().disabled).toBe(true);
	act(() => start.mock.calls[0][0].onFinal("after"));
	expect(field().value).toBe("before after");
	expect(button().disabled).toBe(false);
	await act(async () => send());
	expect(p.onSend).toHaveBeenCalledExactlyOnceWith("before after", [], []);
	expect(field().value).toBe("");
});

it("shows a provider image before encoding, gates Send and retains the same tile through failed delivery and retry", async () => {
	let selection!: (event: object) => void;
	const remove = vi.fn();
	vi.stubGlobal("expo", { modules: { ExponentImagePicker: {
		addListener: (_: string, handler: typeof selection) => { selection = handler; return { remove }; },
	} } });
	try {
		let finish!: (value: unknown) => void;
		vi.mocked(launchImageLibraryAsync).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
		let fail!: (cause: Error) => void;
		const onSend = vi.fn(async () => "sent").mockImplementationOnce(() => new Promise<string>((_, reject) => { fail = reject; }));
		await act(async () => { renderer = create(<ReviewerComposer {...props()} attachmentKey="reviewer.test.hold" onSend={onSend} />); });
		act(() => renderer.root.findByType(ChatAttachmentMenu).props.onChoosePhoto());
		const { localSelectionToken: token } = vi.mocked(launchImageLibraryAsync).mock.calls[0][0] as { localSelectionToken: string };
		await act(async () => selection({ token, count: 1, index: 0, thumbnail: "data:image/jpeg;base64,YQ==", mimeType: "image/png" }));
		const send = () => renderer.root.findByProps({ accessibilityLabel: "Send reply" }).props.onPress();
		const tile = () => renderer.root.findAll((node) => !!node.props.recyclingKey)[0];
		const key = tile().props.recyclingKey;
		expect(tile().props.source.uri).toBe("data:image/jpeg;base64,YQ==");
		act(() => { send(); });
		expect(onSend).not.toHaveBeenCalled();
		await act(async () => finish({ canceled: false, assets: [{ uri: "file:///x.png", mimeType: "image/png", base64: "/9j/4AAQSkZJRgAB" }] }));
		expect(remove).toHaveBeenCalledOnce();
		act(() => { send(); });
		expect(onSend).toHaveBeenCalledExactlyOnceWith("", [{ mimeType: "image/jpeg", data: "/9j/4AAQSkZJRgAB" }], []);
		expect(tile().props.recyclingKey).toBe(key);
		await act(async () => fail(Error("offline")));
		expect(tile().props.recyclingKey).toBe(key);
		await act(async () => send());
		expect(onSend).toHaveBeenCalledTimes(2);
		expect(tile()).toBeUndefined();
	} finally { vi.unstubAllGlobals(); }
});

imageReceiptCases(true, (_host, key) => {
	const p = { ...props(), attachmentKey: key };
	let mounted = false;
	return {
		...p, renderer: () => renderer,
		field: () => renderer.root.findByProps({ accessibilityLabel: "Reply to reviewer" }).props,
		render(completedRetry) {
			const composer = <ReviewerComposer {...p} completedRetry={completedRetry} />;
			if (mounted) renderer.update(composer);
			else renderer = create(composer);
			mounted = true;
		},
	};
});
