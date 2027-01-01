// @vitest-environment node
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { alert } = vi.hoisted(() => ({ alert: vi.fn() }));
vi.mock("react-native", () => ({
	View: "View", Text: "Text", Pressable: "Pressable", Platform: { OS: "ios" }, Alert: { alert },
	StyleSheet: { create: (styles: object) => styles },
}));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), error: vi.fn() } }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({}) }));
vi.mock("../connectionError", () => ({ userFacingError: (cause: Error) => cause.message }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});

import { QuickRepliesContext, QuickReplyStrip, useQuickReplyPick } from "./QuickReplyStrip";
import type { OfferedReplies } from "./quickReplies";

const offer: OfferedReplies = { turnId: "t", messageId: "m", sequence: 2, replies: [{ label: "Merge it", text: "Yes, merge it.", recommended: true }, { label: "Not yet", text: "Not yet" }] };
let tree: ReactTestRenderer;

function Chat({ send, disabled = false, unresolved, messageId = "m" }: { send(text: string): Promise<void>; disabled?: boolean; unresolved?: string; messageId?: string }) {
	const onPick = useQuickReplyPick(send);
	return <QuickRepliesContext.Provider value={{ offer, disabled, unresolved, onPick }}><QuickReplyStrip messageId={messageId} /></QuickRepliesContext.Provider>;
}
const show = (props: Parameters<typeof Chat>[0]) => act(async () => { tree = create(<Chat {...props} />); });
const pills = () => tree.root.findAll((node) => (node.type as unknown) === "Pressable");

describe("the replies under an orchestrator's message", () => {
	beforeEach(() => vi.clearAllMocks());

	it("says which is recommended, and draws under its own message only", async () => {
		await show({ send: vi.fn() });
		expect(pills().map((pill) => pill.props.accessibilityLabel)).toEqual(["Merge it, recommended", "Not yet"]);
		await show({ send: vi.fn(), messageId: "other" });
		expect(pills()).toHaveLength(0);
	});

	it("sends one reply however often it is tapped, and can again once that failed", async () => {
		let fail = (_cause: Error) => {};
		const send = vi.fn((_text: string) => new Promise<void>((_, reject) => { fail = reject; }));
		await show({ send });
		await act(async () => { pills()[0]!.props.onPress(); pills()[0]!.props.onPress(); pills()[1]!.props.onPress(); });
		expect(send.mock.calls.map(([text]) => text)).toEqual(["Yes, merge it."]);
		await act(async () => fail(new Error("No connection")));
		expect(alert).toHaveBeenCalledWith("Couldn’t send your reply", "No connection");
		await act(async () => { pills()[0]!.props.onPress(); });
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("leaves a send its banner already explains to that banner", async () => {
		await show({ send: () => Promise.reject(Object.assign(new Error("Lost"), { deliveryUncertain: true })) });
		await act(async () => { pills()[0]!.props.onPress(); });
		expect(alert).not.toHaveBeenCalled();
	});

	it("offers only the same reply again while it may have arrived, so no second answer follows it", async () => {
		await show({ send: vi.fn(async () => {}), unresolved: "Yes, merge it." });
		expect(pills().map((pill) => pill.props.disabled)).toEqual([false, true]);
		await show({ send: vi.fn(async () => {}), unresolved: "Something typed earlier" });
		expect(pills().map((pill) => pill.props.disabled)).toEqual([true, true]);
	});

	it("can't be tapped while a message can't be sent", async () => {
		const send = vi.fn(async () => {});
		await show({ send, disabled: true });
		expect(pills().every((pill) => pill.props.disabled && pill.props.accessibilityState.disabled)).toBe(true);
	});
});
