import { createElement, type ComponentProps, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { keyboard, openURL } = vi.hoisted(() => ({ keyboard: { isVisible: false, height: 0 }, openURL: vi.fn(async (_url: string) => {}) }));
vi.mock("react-native", () => ({
	Platform: { OS: "ios" },
	ActivityIndicator: "ActivityIndicator",
	Pressable: "Pressable",
	ScrollView: "ScrollView",
	Text: "Text",
	TextInput: "TextInput",
	View: "View",
	StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
	useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
	Linking: { openURL },
}));
vi.mock("./composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: true }));
vi.mock("./request-card-controls", async () => {
	const { createElement } = await import("react");
	return {
		ChoiceMark: "ChoiceMark",
		CardButton: ({ label, disabled, onPress }: { label: string; disabled: boolean; onPress(): void }) => createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: label, accessibilityState: { disabled }, disabled, onPress }),
	};
});
vi.mock("./composerStyles", () => ({ COMPOSER_DISC: 34, COMPOSER_RADIUS: 28, stopDiscFill: () => "fill" }));
vi.mock("./ElicitationInputField", () => ({ ElicitationInputField: "ElicitationInputField" }));
vi.mock("../steadyTiming", () => ({ withSteadyTiming: (value: number) => value }));
vi.mock("react-native-keyboard-controller", () => ({
	useKeyboardState: (select: (state: typeof keyboard) => unknown) => select(keyboard),
}));
vi.mock("react-native-gesture-handler", () => {
	const fling = () => ({ direction: () => fling(), onEnd: () => fling(), runOnJS: () => fling() });
	return { Directions: { LEFT: 2, RIGHT: 1 }, Gesture: { Fling: fling, Race: () => ({}) }, GestureDetector: ({ children }: { children: unknown }) => children };
});
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) }));
vi.mock("react-native-reanimated", () => {
	const slide = { duration: () => ({}) };
	return {
		default: { View: "AnimatedView" },
		LayoutAnimationConfig: ({ children }: { children: ReactNode }) => children,
		Easing: { out: () => undefined, cubic: undefined },
		useAnimatedReaction: () => {},
		useAnimatedStyle: () => ({}),
		useSharedValue: (value: number) => ({ value }),
		SlideInLeft: slide, SlideInRight: slide, SlideOutLeft: slide, SlideOutRight: slide,
	};
});
vi.mock("../haptics", () => ({ haptics: { select: vi.fn(), success: vi.fn(), error: vi.fn(), tap: vi.fn() } }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => true }));
vi.mock("../ThemeProvider", async () => {
	const { darkTheme } = await import("../theme");
	return { useTheme: () => darkTheme, useThemedStyles: (factory: (t: typeof darkTheme) => unknown) => factory(darkTheme) };
});

import { haptics } from "../haptics";
import { RequestCard } from "./RequestCard";
import type { RequestDockModel, RequestDockPage } from "./requestDockModel";

type Props = ComponentProps<typeof RequestCard>;
let renderer: ReactTestRenderer | undefined;
afterEach(() => {
	if (renderer) act(() => renderer!.unmount());
	renderer = undefined;
	vi.clearAllMocks();
	keyboard.isVisible = false;
	keyboard.height = 0;
});

const page = (over: Partial<RequestDockPage> = {}): RequestDockPage => ({
	question: "Which branch?",
	options: [{ id: "main", label: "main" }, { id: "develop", label: "develop", description: "The integration branch" }],
	propertyName: "question_1",
	multi: false,
	required: true,
	...over,
});
const model = (over: Partial<RequestDockModel> = {}): RequestDockModel => ({
	kind: "input",
	title: "Agent needs input",
	pages: [page()],
	requestId: "req-1",
	sequence: 4,
	canAnswerInline: true,
	busy: false,
	...over,
});

function render(over: Partial<Props> = {}) {
	const props: Props = {
		model: model(),
		unfinished: new Map(),
		onDecide: vi.fn(async () => {}),
		onResolveInput: vi.fn(async () => {}),
		onShow: vi.fn(),
		onDismiss: vi.fn(),
		...over,
	};
	act(() => { renderer = create(createElement(RequestCard, props)); });
	return props;
}

const byLabel = (label: string): ReactTestInstance => renderer!.root.find((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === label);

it("offers an answer of several as a radio, and says which one was chosen", async () => {
	const props = render({ model: model({ pages: [page(), page({ propertyName: "question_2", question: "Which remote?" })] }) });
	const develop = byLabel("develop");
	expect(develop.props.accessibilityRole).toBe("radio");
	expect(develop.props.accessibilityHint).toBe("The integration branch");
	expect(develop.props.accessibilityState).toEqual({ disabled: false, checked: false });
	await act(async () => develop.props.onPress());
	await act(async () => byLabel("Previous question").props.onPress());
	expect(byLabel("develop").props.accessibilityState).toEqual({ disabled: false, checked: true });
	expect(props.onResolveInput).not.toHaveBeenCalled();
});

it("toggles several answers as checkboxes and sends them as a list", async () => {
	const props = render({ model: model({ pages: [page({ multi: true, options: [{ id: "read", label: "Read" }, { id: "write", label: "Write" }] })] }) });
	const send = () => byLabel("Send answers");
	expect(send().props.disabled).toBe(true);
	expect(byLabel("Read").props.accessibilityRole).toBe("checkbox");
	act(() => byLabel("Read").props.onPress());
	act(() => byLabel("Write").props.onPress());
	act(() => byLabel("Read").props.onPress());
	expect(byLabel("Write").props.accessibilityState).toEqual({ disabled: false, checked: true });
	expect(props.onResolveInput).not.toHaveBeenCalled();
	await act(async () => send().props.onPress());
	expect(props.onResolveInput).toHaveBeenCalledWith("req-1", "accept", { question_1: ["write"] });
});

it("keeps an approval's decisions as buttons", () => {
	const props = render({ model: model({ kind: "approval", title: "Approval needed", pages: [page({ propertyName: undefined, options: [{ id: "allow", label: "Allow" }] })] }) });
	const allow = byLabel("Allow");
	expect(allow.props.accessibilityRole).toBe("button");
	expect(allow.props.accessibilityState).toMatchObject({ disabled: false });
	act(() => allow.props.onPress());
	expect(props.onDecide).toHaveBeenCalledWith("req-1", "allow");
});

it("shows all of an approval's scope: a choice its button would cut short, and a command it cannot answer", () => {
	const scope = `Always allow npm install in ${"/garden/notes".repeat(8)}`;
	const shown = () => renderer!.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children);
	const approval = (over: Partial<RequestDockModel>) => model({ kind: "approval", title: "Approval needed", pages: [page({ question: "Allow this command?", propertyName: undefined, options: [{ id: "always", label: scope }, { id: "deny", label: "Deny" }] })], ...over });
	render({ model: approval({}) });
	expect(shown()).toContain(scope);
	expect(shown()).not.toContain("Deny");
	act(() => renderer!.unmount());
	render({ model: approval({ command: "npm install", reason: "Adds a library", canAnswerInline: false }) });
	expect(shown()).toContain("Adds a library");
	expect(JSON.stringify(renderer!.toJSON())).toContain("npm install");
});

it("fires one haptic for an answer, when it lands", async () => {
	render();
	await act(async () => byLabel("main").props.onPress());
	expect(haptics.success).toHaveBeenCalledOnce();
	expect(haptics.tap).not.toHaveBeenCalled();
	expect(haptics.select).not.toHaveBeenCalled();
});

const LONG_COMMAND = Array.from({ length: 40 }, (_, line) => `echo "step ${line}"`).join("; ");
const longApproval = () => model({
	kind: "approval",
	title: "Approval needed",
	pages: [page({ question: "Allow this command?", propertyName: undefined, options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }] })],
	command: LONG_COMMAND,
});
const insideScroll = (node: ReactTestInstance) => {
	for (let parent = node.parent; parent; parent = parent.parent) if ((parent.type as unknown) === "ScrollView") return true;
	return false;
};
const cardMaxHeight = () => {
	const style = renderer!.root.findAll((node) => (node.type as unknown) === "AnimatedView")[0].props.style as object[];
	return Object.assign({}, ...style).maxHeight as number;
};

it("scrolls a long approval command while its decisions and close stay pinned outside it", () => {
	render({ model: longApproval() });
	expect(insideScroll(renderer!.root.findByProps({ children: LONG_COMMAND }))).toBe(true);
	expect(insideScroll(byLabel("Allow"))).toBe(false);
	expect(insideScroll(byLabel("Deny"))).toBe(false);
	expect(insideScroll(byLabel("Dismiss and type instead"))).toBe(false);
});

it("caps the card at half the screen, and at half of what the keyboard leaves", () => {
	render({ model: longApproval() });
	expect(cardMaxHeight()).toBe(422);
	act(() => renderer!.unmount());
	keyboard.isVisible = true;
	keyboard.height = 336;
	render({ model: longApproval() });
	expect(cardMaxHeight()).toBe(254);
});

it("scrolls a question's options with it and pins the typed answer and the send for several answers", () => {
	render({ model: model({ pages: [page({ freeText: { name: "question_1_custom", placeholder: "Type your answer…", numeric: false, property: { type: "string" as const } } })] }) });
	expect(insideScroll(byLabel("develop"))).toBe(true);
	expect(insideScroll(renderer!.root.findByProps({ accessibilityLabel: "Type your answer…" }))).toBe(false);
	act(() => renderer!.unmount());
	render({ model: model({ pages: [page({ multi: true })] }) });
	expect(insideScroll(byLabel("main"))).toBe(true);
	expect(insideScroll(byLabel("Send answers"))).toBe(false);
});

const other = (name: string) => ({ name, placeholder: "Other", numeric: false, property: { type: "string" as const } });
const otherField = () => renderer!.root.findByProps({ accessibilityLabel: "Other" });

it("sends ticked and typed answers together from one button", async () => {
	const props = render({ model: model({ pages: [page({ multi: true, freeText: other("question_1_custom") })] }) });
	expect(renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && String(node.props.accessibilityLabel).startsWith("Send"))).toHaveLength(1);
	act(() => byLabel("main").props.onPress());
	act(() => otherField().props.onChangeText("release "));
	await act(async () => byLabel("Send answers").props.onPress());
	expect(props.onResolveInput).toHaveBeenCalledWith("req-1", "accept", { question_1: ["main"], question_1_custom: "release" });
});

it("keeps typed text while moving between questions and sends it with the rest", async () => {
	const props = render({ model: model({ pages: [page({ freeText: other("question_1_custom") }), page({ propertyName: "question_2" })] }) });
	act(() => otherField().props.onChangeText("a branch"));
	act(() => byLabel("Next question").props.onPress());
	act(() => byLabel("Previous question").props.onPress());
	expect(otherField().props.value).toBe("a branch");
	act(() => byLabel("Next question").props.onPress());
	await act(async () => byLabel("develop").props.onPress());
	expect(props.onResolveInput).toHaveBeenCalledWith("req-1", "accept", { question_1_custom: "a branch", question_2: "develop" });
});

it("still has a half-typed answer after a newer question took its place", () => {
	const unfinished = new Map();
	const asked = model({ pages: [page({ freeText: other("question_1_custom") })] });
	render({ model: asked, unfinished });
	act(() => otherField().props.onChangeText("a branch"));
	act(() => renderer!.unmount());
	render({ model: { ...asked, sequence: 9 }, unfinished });
	expect(otherField().props.value).toBe("");
	act(() => renderer!.unmount());
	render({ model: asked, unfinished });
	expect(otherField().props.value).toBe("a branch");
});

it("goes back to a required question left unanswered instead of sending", async () => {
	const props = render({ model: model({ pages: [page(), page({ propertyName: "question_2", question: "Which remote?" })] }) });
	act(() => byLabel("Next question").props.onPress());
	await act(async () => byLabel("main").props.onPress());
	expect(props.onResolveInput).not.toHaveBeenCalled();
	expect(renderer!.root.findByProps({ children: "Which branch?" })).toBeTruthy();
	expect(renderer!.root.findByProps({ accessibilityRole: "alert" }).props.children).toBe("This question needs an answer.");
});

it("holds back a typed number outside the question's limits", async () => {
	const freeText = { name: "question_1", placeholder: "Hour", numeric: true, property: { type: "integer" as const, maximum: 23 } };
	const props = render({ model: model({ pages: [page({ options: [], freeText })] }) });
	const type = (text: string) => act(() => renderer!.root.findByType("TextInput" as never).props.onChangeText(text));
	type("99");
	await act(async () => byLabel("Send answer").props.onPress());
	expect(props.onResolveInput).not.toHaveBeenCalled();
	type("9");
	await act(async () => byLabel("Send answer").props.onPress());
	expect(props.onResolveInput).toHaveBeenCalledWith("req-1", "accept", { question_1: 9 });
});

it("drops a skipped question's answer", async () => {
	const props = render({ model: model({ pages: [page({ multi: true, required: false })] }) });
	act(() => byLabel("main").props.onPress());
	await act(async () => byLabel("Skip this question").props.onPress());
	expect(props.onResolveInput).toHaveBeenCalledWith("req-1", "accept", {});
});

it("opens a link before accepting it, and accepts nothing when it cannot open", async () => {
	const link = model({ pages: [page({ question: "Sign in", options: [], propertyName: undefined })], url: "https://example.com/" });
	const props = render({ model: link });
	openURL.mockRejectedValueOnce(new Error("no browser"));
	await act(async () => byLabel("Open link").props.onPress());
	expect(props.onResolveInput).not.toHaveBeenCalled();
	let opened = () => {};
	openURL.mockImplementationOnce(() => new Promise<void>((resolve) => { opened = resolve; }));
	act(() => byLabel("Open link").props.onPress());
	expect(byLabel("Open link").props.disabled).toBe(true);
	expect(byLabel("Decline").props.disabled).toBe(true);
	expect(props.onResolveInput).not.toHaveBeenCalled();
	await act(async () => opened());
	expect(openURL).toHaveBeenLastCalledWith("https://example.com/");
	expect(props.onResolveInput).toHaveBeenCalledWith("req-1", "accept");
});

it("holds a short form back until its required fields are filled", async () => {
	const props = render({ model: model({ pages: [page({ question: "Set up", options: [], propertyName: undefined })], fields: [{ name: "db", property: { type: "string", title: "Name" }, required: true }] }) });
	await act(async () => byLabel("Send").props.onPress());
	expect(props.onResolveInput).not.toHaveBeenCalled();
	act(() => renderer!.root.findByType("ElicitationInputField" as never).props.onChange("ao_test"));
	await act(async () => byLabel("Send").props.onPress());
	expect(props.onResolveInput).toHaveBeenCalledWith("req-1", "accept", { db: "ao_test" });
});
