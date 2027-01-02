import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	ids: 0,
	platform: { OS: "android" },
	// Each token reads back as its own name, so a test can tell which one a control used.
	theme: new Proxy({}, { get: (_, key) => typeof key === "string" ? `theme.${key}` : undefined }),
}));
vi.mock("react-native", () => ({
	Platform: fixtures.platform, View: "View", Text: "Text", TextInput: "TextInput", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator",
	StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}));
vi.mock("../haptics", () => ({ haptics: { success: vi.fn(), error: vi.fn(), tap: vi.fn() } }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (factory: (theme: object) => object) => factory(fixtures.theme) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("./useConversation", () => ({ clientMessageId: () => `id-${++fixtures.ids}` }));

vi.mock("./EditAttachmentTray", () => ({ EditAttachmentTray: "EditAttachmentTray" }));

import { haptics } from "../haptics";
import { InlineMessageEditor, messageEditDraft, type MessageEditDraft } from "./InlineMessageEditor";
import { withAttachmentReferences } from "./messageAttachments";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.ids = 0;
	fixtures.platform.OS = "android";
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function draft(attachments: string[] = []): MessageEditDraft {
	return messageEditDraft({ turnId: "t1", initialText: "Fix the bug", attachments });
}
function open(value: MessageEditDraft, onEdit: (payload: string, body: string) => Promise<void>, { onCancel = vi.fn(), blocked = false } = {}) {
	act(() => { renderer = create(<InlineMessageEditor sessionId="s1" draft={value} blocked={blocked} onCancel={onCancel} onEdit={onEdit} />); });
	return onCancel;
}
const input = () => renderer!.root.findByType("TextInput" as never);
const button = (label: string) => renderer!.root.findByProps({ accessibilityLabel: label });
async function send() { await act(async () => { button("Send edited message").props.onPress(); }); }

it("waits for a changed body, then sends it with the original attachments", async () => {
	const value = draft([".ao/attachments/image-a.png"]);
	const onEdit = vi.fn(async () => {});
	open(value, onEdit);
	expect(button("Send edited message").props.disabled).toBe(true);
	act(() => input().props.onChangeText("Fix the other bug"));
	// The timeline's record keeps the draft if the row scrolls away and back.
	expect(value.text).toBe("Fix the other bug");
	expect(button("Send edited message").props.disabled).toBe(false);
	await send();
	expect(onEdit).toHaveBeenCalledExactlyOnceWith(withAttachmentReferences("Fix the other bug", [".ao/attachments/image-a.png"]), "Fix the other bug");
});

it("sends without a removed image, taking its path out of the prose too", async () => {
	const [kept, gone] = [".ao/attachments/image-a.png", ".ao/attachments/image-b.png"];
	const value = messageEditDraft({ turnId: "t1", initialText: `Compare ${gone} with ${gone}.bak`, attachments: [kept, gone] });
	const onEdit = vi.fn(async () => {});
	open(value, onEdit);
	const tray = () => renderer!.root.findByType("EditAttachmentTray" as never).props;
	expect(tray().paths).toEqual([kept, gone]);
	act(() => tray().onRemove(gone));
	expect(tray().paths).toEqual([kept]);
	await send();
	expect(onEdit).toHaveBeenCalledExactlyOnceWith(withAttachmentReferences(`Compare with ${gone}.bak`, [kept]), `Compare with ${gone}.bak`);
});

it("locks an unresolved delivery to its exact payload and offers Retry and Abandon, even while blocked", async () => {
	const value = draft([".ao/attachments/image-a.png"]);
	const payload = withAttachmentReferences("Sent once", [".ao/attachments/image-a.png"]);
	value.pending = { body: "Sent once", payload };
	const onEdit = vi.fn(async () => {});
	const onCancel = open(value, onEdit, { blocked: true });
	expect(input().props.value).toBe("Sent once");
	expect(input().props.editable).toBe(false);
	expect(renderer!.root.findByType("EditAttachmentTray" as never).props.onRemove).toBeUndefined();
	await act(async () => { button("Retry edit safely").props.onPress(); });
	expect(onEdit).toHaveBeenCalledExactlyOnceWith(payload, "Sent once");
	act(() => button("Abandon edit recovery").props.onPress());
	expect(onCancel).toHaveBeenCalledTimes(1);
});

it("explains a blocked Send on tap instead of sending, and leaves on Cancel", async () => {
	const value = draft();
	value.text = "Changed";
	const onEdit = vi.fn(async () => {});
	const onCancel = open(value, onEdit, { blocked: true });
	// No hint text above the field: the editor is just the field and its controls.
	expect(renderer!.root.findAllByType("Text" as never)).toHaveLength(0);
	// Send reads as unavailable but still answers a tap with the reason.
	expect(button("Send edited message").props.accessibilityState.disabled).toBe(true);
	expect(button("Send edited message").props.disabled).toBe(false);
	await send();
	expect(onEdit).not.toHaveBeenCalled();
	const alert = () => renderer!.root.findAll((node) => node.props.accessibilityRole === "alert" && (node.type as unknown) === "Text");
	expect(alert()[0]?.props.children).toMatch(/no messages are queued/);
	// The reason clears once the agent is idle again.
	act(() => renderer!.update(<InlineMessageEditor sessionId="s1" draft={value} blocked={false} onCancel={onCancel} onEdit={onEdit} />));
	expect(alert()).toHaveLength(0);
	act(() => button("Cancel edit").props.onPress());
	expect(onCancel).toHaveBeenCalledTimes(1);
});

// One haptic per send, for its outcome; leaving the editor is not a haptic moment.
it("answers a send once, with its outcome, and cancels quietly", async () => {
	for (const fn of [haptics.tap, haptics.success, haptics.error]) vi.mocked(fn).mockClear();
	const value = draft();
	const onCancel = open(value, vi.fn(async () => {}));
	act(() => input().props.onChangeText("Fix the other bug"));
	await send();
	expect(haptics.success).toHaveBeenCalledOnce();
	act(() => button("Cancel edit").props.onPress());
	expect(onCancel).toHaveBeenCalledOnce();
	expect(haptics.tap).not.toHaveBeenCalled();
});

it("sends what was typed, not the iOS inline prediction the field drops as it blurs", async () => {
	fixtures.platform.OS = "ios";
	const onEdit = vi.fn(async () => {});
	const native = { isFocused: () => true, blur: () => setTimeout(() => act(() => { input().props.onChangeText("Fix the other bug "); input().props.onBlur(); }), 0) };
	act(() => { renderer = create(<InlineMessageEditor sessionId="s1" draft={draft()} blocked={false} onCancel={vi.fn()} onEdit={onEdit} />, { createNodeMock: (element) => element.type === "TextInput" ? native : null }); });
	act(() => input().props.onChangeText("Fix the other bug to"));
	await send();
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
	expect(onEdit).toHaveBeenCalledExactlyOnceWith("Fix the other bug", "Fix the other bug ");
});

it("drops a send still waiting for the field to settle when the edit is cancelled", async () => {
	fixtures.platform.OS = "ios";
	vi.useFakeTimers();
	try {
		const onEdit = vi.fn(async () => {});
		act(() => { renderer = create(<InlineMessageEditor sessionId="s1" draft={draft()} blocked={false} onCancel={vi.fn()} onEdit={onEdit} />, { createNodeMock: (element) => element.type === "TextInput" ? { isFocused: () => true, blur: () => {} } : null }); });
		act(() => input().props.onChangeText("Fix the other bug"));
		await send();
		act(() => renderer!.unmount());
		renderer = undefined;
		await act(async () => { vi.advanceTimersByTime(1000); });
		expect(onEdit).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});
