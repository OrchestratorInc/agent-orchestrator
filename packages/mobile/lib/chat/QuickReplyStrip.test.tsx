// @vitest-environment node
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { alert, motion } = vi.hoisted(() => ({ alert: vi.fn(), motion: { reduced: true } }));
vi.mock("react-native", () => ({
	View: "View", Text: "Text", useWindowDimensions: () => ({ width: 400 }), Pressable: "Pressable", Platform: { OS: "ios" }, Alert: { alert },
	StyleSheet: { create: (styles: object) => styles },
}));
vi.mock("react-native-reanimated", () => ({
	default: { View: "AnimatedView", Text: "AnimatedText" }, useSharedValue: (value: number) => ({ value }), useAnimatedStyle: (style: () => object) => style(), useDerivedValue: (value: () => number) => ({ value: value() }), withTiming: (value: number) => value, interpolateColor: () => "#ffffff",
}));
vi.mock("react-native-svg", () => ({ default: "Svg", Rect: "Rect" }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => motion.reduced }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), error: vi.fn() } }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({}) }));
vi.mock("../connectionError", () => ({ userFacingError: (cause: Error) => cause.message }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});

import { QuickRepliesContext, QuickReplyStrip, useQuickReplyPick } from "./QuickReplyStrip";
import type { OfferedReplies } from "./quickReplies";
import { draftColors } from "./draftColors";
import { botBubbleHex, BOT_COLORS } from "../../../shared/orchestrator/bot-look";
import { contrastRatio, overlay } from "../../../shared/theme/color";
import { THEMES } from "../../../shared/theme/palettes";
import { themeFor } from "../theme";

const offer: OfferedReplies = { turnId: "t", messageId: "m", sequence: 2, replies: [{ label: "Merge it", text: "Yes, merge it.", recommended: true }, { label: "Not yet", text: "Not yet" }] };
let tree: ReactTestRenderer;

function Chat({ send, disabled = false, unresolved, unresolvedTurnId, turnId = "t" }: { send(text: string): Promise<void>; disabled?: boolean; unresolved?: string; unresolvedTurnId?: string; turnId?: string }) {
	const onPick = useQuickReplyPick(send);
	return <QuickRepliesContext.Provider value={{ offer, disabled, unresolved, unresolvedTurnId, onPick }}><QuickReplyStrip turnId={turnId} /></QuickRepliesContext.Provider>;
}
const show = (props: Parameters<typeof Chat>[0]) => act(async () => { tree = create(<Chat {...props} />); });
const pills = () => tree.root.findAll((node) => (node.type as unknown) === "Pressable");

describe("the replies under an orchestrator's message", () => {
	beforeEach(() => { vi.clearAllMocks(); motion.reduced = true; });

	it("says which is recommended, and draws under its own turn only", async () => {
		await show({ send: vi.fn() });
		expect(pills().map((pill) => pill.props.accessibilityLabel)).toEqual(["Suggested reply, Yes, merge it., recommended", "Suggested reply, Not yet"]);
		await show({ send: vi.fn(), turnId: "other" });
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
		await show({ send: vi.fn(async () => {}), unresolved: "An older offer's reply", unresolvedTurnId: "older" });
		expect(pills().map((pill) => pill.props.disabled)).toEqual([false, false]);
	});

	it("doesn't send a pick whose offer went while it filled in", async () => {
		vi.useFakeTimers();
		motion.reduced = false;
		const send = vi.fn(async () => {});
		await show({ send });
		await act(async () => { pills()[0]!.props.onPress(); });
		await act(async () => tree.update(<Chat send={send} turnId="other" />));
		await act(async () => { await vi.runAllTimersAsync(); });
		expect(send).not.toHaveBeenCalled();
		vi.useRealTimers();
	});

	it("can't be tapped while a message can't be sent", async () => {
		const send = vi.fn(async () => {});
		await show({ send, disabled: true });
		expect(pills().every((pill) => pill.props.disabled && pill.props.accessibilityState.disabled)).toBe(true);
	});
});

it("keeps an unsent reply readable, with and without its tint, in every orchestrator colour and theme", () => {
	const unreadable = THEMES.flatMap(({ id }) => (["light", "dark"] as const).flatMap((scheme) => BOT_COLORS.filter((color) => {
		const page = themeFor(scheme, id).bgBase;
		const { ink, wash } = draftColors(botBubbleHex(color, scheme)!, page);
		return Math.min(contrastRatio(ink, page), contrastRatio(ink, overlay(wash, page))) < 4.5;
	}).map((color) => `${id} ${scheme} ${color}`)));
	expect(unreadable).toEqual([]);
});
