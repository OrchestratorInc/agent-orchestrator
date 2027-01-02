import { createElement, type ComponentProps, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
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
	Linking: { openURL: vi.fn() },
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
	useKeyboardState: (select: (state: { isVisible: boolean; height: number }) => unknown) => select({ isVisible: false, height: 0 }),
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
vi.mock("@expo/ui/community/menu", () => ({ MenuView: "MenuView" }));
vi.mock("../haptics", () => ({ haptics: { select: vi.fn(), success: vi.fn(), error: vi.fn(), tap: vi.fn() } }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => true }));
vi.mock("../ThemeProvider", async () => {
	const { darkTheme } = await import("../theme");
	return {
		useTheme: () => darkTheme,
		useThemeState: () => ({ scheme: "dark" }),
		useThemedStyles: (factory: (t: typeof darkTheme) => unknown) => factory(darkTheme),
	};
});

import { haptics } from "../haptics";
import type { ConnectorProposal } from "./api";
import { ConnectorRequestCard, type ConnectorCardActions, type ConnectorCardModel } from "./ConnectorRequestCard";
import { connectorRequestView } from "./connectorRequestModel";

type Props = ComponentProps<typeof ConnectorRequestCard>;
let renderer: ReactTestRenderer | undefined;
afterEach(() => {
	if (renderer) act(() => renderer!.unmount());
	renderer = undefined;
	vi.clearAllMocks();
});

const proposal = (over: Partial<ConnectorProposal> = {}): ConnectorProposal => ({
	id: "p1",
	sessionId: "s1",
	key: "stripe",
	name: "stripe",
	transport: "http",
	url: "https://mcp.stripe.com",
	args: [],
	envKeys: [],
	headerKeys: ["Authorization"],
	auth: "header",
	projectId: "ao",
	reason: "I need the failed payments.",
	state: "pending",
	createdAt: "2026-12-18T00:00:00Z",
	...over,
});

function render(model: ConnectorCardModel, over: Partial<ConnectorCardActions> = {}) {
	const actions: ConnectorCardActions = {
		approve: vi.fn(async () => {}),
		decline: vi.fn(async () => {}),
		openSignIn: vi.fn(async () => {}),
		clearSignInError: vi.fn(),
		finishSignIn: vi.fn(async () => {}),
		restart: vi.fn(async () => {}),
		...over,
	};
	const props: Props = { model, actions, onDismiss: vi.fn() };
	act(() => { renderer = create(createElement(ConnectorRequestCard, props)); });
	return props;
}

const request = (over: Partial<ConnectorProposal> = {}): ConnectorCardModel => ({ kind: "request", view: connectorRequestView(proposal(over)) });
const pressable = (label: string): ReactTestInstance => renderer!.root.find((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === label);
const field = (label: string): ReactTestInstance => renderer!.root.find((node) => (node.type as unknown) === "TextInput" && node.props.accessibilityLabel === label);
const texts = () => renderer!.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children).flat().join("\n");

it("asks for the connector by name, with the agent's reason and the server, and waits for every value", async () => {
	const props = render(request());
	expect(texts()).toContain("Add the stripe connector?");
	expect(texts()).toContain("I need the failed payments.");
	expect(texts()).toContain("mcp.stripe.com");
	expect(texts()).toContain("Header sign-in");
	const secret = field("Value for Authorization");
	expect(secret.props.secureTextEntry).toBe(true);
	expect(pressable("Add connector").props.disabled).toBe(true);
	act(() => secret.props.onChangeText("Bearer sk_test"));
	expect(pressable("Add connector").props.disabled).toBe(false);
	await act(async () => pressable("Add connector").props.onPress());
	expect(props.actions.approve).toHaveBeenCalledWith({ Authorization: "Bearer sk_test" }, "ao");
	expect(haptics.success).toHaveBeenCalledTimes(1);
});

it("adds for every project once the menu says so", async () => {
	const props = render(request({ headerKeys: [], auth: "none" }));
	const menu = renderer!.root.find((node) => (node.type as unknown) === "MenuView");
	expect(menu.props.actions.map((action: { title: string; state: string }) => [action.title, action.state])).toEqual([["This project", "on"], ["All projects", "off"]]);
	act(() => menu.props.onPressAction({ nativeEvent: { event: "" } }));
	expect(texts()).toContain("All projects");
	await act(async () => pressable("Add connector").props.onPress());
	expect(props.actions.approve).toHaveBeenCalledWith({}, "");
});

it("offers only Decline for a command connector, and shows the exact command", async () => {
	const props = render(request({ transport: "stdio", url: undefined, command: "npx", args: ["-y", "server-postgres"], envKeys: ["DATABASE_URL"], headerKeys: [], auth: "none" }));
	expect(texts()).toContain("npx -y server-postgres");
	expect(texts()).toContain("A command connector is approved on the computer that runs this chat.");
	expect(renderer!.root.findAll((node) => (node.type as unknown) === "TextInput")).toHaveLength(0);
	expect(() => pressable("Add connector")).toThrow();
	await act(async () => pressable("Decline").props.onPress());
	expect(props.actions.decline).toHaveBeenCalledTimes(1);
});

it("says what went wrong and keeps the card", async () => {
	render(request({ headerKeys: [], auth: "none" }), { approve: vi.fn(async () => { throw new Error("A connector with the key stripe already exists"); }) });
	await act(async () => pressable("Add connector").props.onPress());
	expect(texts()).toContain("A connector with the key stripe already exists");
	expect(haptics.error).toHaveBeenCalledTimes(1);
	expect(pressable("Add connector").props.disabled).toBe(false);
});

it("puts the composer back from the ✕", () => {
	const props = render(request());
	act(() => pressable("Dismiss and type instead").props.onPress());
	expect(props.onDismiss).toHaveBeenCalledTimes(1);
});

it("finishes a sign-in from a pasted address", async () => {
	const props = render({ kind: "signIn", key: "notion", name: "notion", error: "The server did not answer" });
	expect(texts()).toContain("The server did not answer");
	await act(async () => pressable("Open sign-in page").props.onPress());
	expect(props.actions.openSignIn).toHaveBeenCalledTimes(1);
	expect(pressable("Finish sign-in").props.disabled).toBe(true);
	act(() => field("Paste the address the page ended on").props.onChangeText(" http://127.0.0.1:3011/oauth/mcp/callback?code=x "));
	expect(props.actions.clearSignInError).toHaveBeenCalledTimes(1);
	await act(async () => pressable("Finish sign-in").props.onPress());
	expect(props.actions.finishSignIn).toHaveBeenCalledWith("http://127.0.0.1:3011/oauth/mcp/callback?code=x");
});

it("offers the restart, and holds it while the agent works", async () => {
	const props = render({ kind: "ready", key: "stripe", name: "stripe", agentBusy: true });
	expect(texts()).toContain("stripe is ready");
	expect(pressable("Restart and continue").props.disabled).toBe(true);
	expect(texts()).toContain("The agent is working. You can restart it when it stops.");
	act(() => pressable("Dismiss and type instead").props.onPress());
	expect(props.onDismiss).toHaveBeenCalledTimes(1);
	act(() => renderer!.update(createElement(ConnectorRequestCard, { ...props, model: { kind: "ready", key: "stripe", name: "stripe", agentBusy: false } })));
	await act(async () => pressable("Restart and continue").props.onPress());
	expect(props.actions.restart).toHaveBeenCalledTimes(1);
});
