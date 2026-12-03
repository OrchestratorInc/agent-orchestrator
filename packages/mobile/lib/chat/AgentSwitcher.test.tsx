import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1, absoluteFill: {} }, Platform: { OS: "ios" }, Pressable: host("Pressable"), Text: host("Text"), View: host("View"), BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Keyboard: { dismiss: () => {} }, useWindowDimensions: () => ({ width: 390, height: 844 }) };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../haptics", () => ({ haptics: { select: () => {}, detent: () => {} } }));
vi.mock("../ProjectIcon", () => ({ ProjectIcon: "ProjectIcon" }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("react-native-reanimated", () => ({ default: { View: "AnimatedView", ScrollView: "AnimatedScrollView" }, Easing: { bezier: () => () => 0, in: () => () => 0, out: () => () => 0, cubic: () => 0, quad: () => 0 }, runOnJS: (fn: unknown) => fn, useAnimatedRef: () => ({ current: null }), useAnimatedScrollHandler: () => () => {}, useAnimatedStyle: () => ({}), useSharedValue: (value: unknown) => ({ value }), withTiming: (value: unknown) => value, withDelay: (_delay: number, value: unknown) => value }));
vi.mock("../AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("../cupertinoChevron", () => ({ CupertinoChevron: "CupertinoChevron" }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "light" }), useThemedStyles: () => ({}) }));
vi.mock("./LatticeCometLoader", () => ({ LatticeCometLoader: "LatticeCometLoader" }));
vi.mock("./api", () => ({ getConversationPage: vi.fn() }));

import type { DashboardSession } from "../api";
import { createElement } from "react";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import { AgentsPill, plainText, switcherAgents } from "./AgentSwitcher";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const worker = (id: string, status: string, at: string) => ({ id, status, activity: status === "working" ? "active" : "idle", lastActivityAt: at, displayName: id, summary: null, userPrompt: null }) as unknown as DashboardSession;

describe("switcherAgents", () => {
	// The orchestrator's own chat first, then its workers: working ones first, each group newest first.
	it("puts the orchestrator first, then working workers, newest first", () => {
		const agents = switcherAgents({ id: "orch", title: "mobile", working: false }, [
			worker("old-idle", "pr_open", "2026-11-28T08:00:00Z"),
			worker("old-working", "working", "2026-11-28T08:00:00Z"),
			worker("new-idle", "pr_open", "2026-11-28T09:00:00Z"),
			worker("new-working", "working", "2026-11-28T09:00:00Z"),
		], (session) => session.id);
		expect(agents.map((agent) => agent.id)).toEqual(["orch", "new-working", "old-working", "new-idle", "old-idle"]);
		expect(agents[0]).toMatchObject({ orchestrator: true, title: "mobile" });
		expect(agents.slice(1).map((agent) => agent.working)).toEqual([true, true, false, false]);
	});
});

describe("switcherAgents from a worker's chat", () => {
	// Opened from a worker, that worker's card is this chat; the orchestrator's leads, to go home to.
	it("marks the chat it was opened from as current", () => {
		const agents = switcherAgents({ id: "orch", title: "mobile", working: false }, [worker("w1", "working", "2026-11-28T09:00:00Z"), worker("w2", "pr_open", "2026-11-28T08:00:00Z")], (session) => session.id, "w2");
		expect(agents.map((agent) => [agent.id, agent.current])).toEqual([["orch", false], ["w1", false], ["w2", true]]);
		expect(switcherAgents({ id: "orch", title: "mobile", working: false }, [], (session) => session.id)[0].current).toBe(true);
	});
});

describe("plainText", () => {
	it("reads markdown as the plain lines a small card can show", () => {
		expect(plainText("## Plan\n- **Fix** the `queue`\n- see [docs](https://x)\n```ts\nconst a = 1;\n```\nDone")).toBe("Plan\nFix the queue\nsee docs\n\nDone");
	});
});

describe("AgentsPill", () => {
	const render = (active: number, idle: number) => {
		let renderer!: ReturnType<typeof create>;
		act(() => { renderer = create(createElement(AgentsPill, { active, idle, onPress: () => {} })); });
		const root: ReactTestInstance = renderer.root;
		const group = (id: string) => root.findAll((node) => (node.type as unknown) === "View" && node.props.testID === id);
		const count = (id: string) => group(id)[0]?.findByType("Text" as never).props.children;
		return { root, group, count };
	};

	// The board's marks: the lattice and how many are active (working or waiting on you), then the ring and the idle.
	it("counts active workers by the lattice and idle ones by the ring", () => {
		const pill = render(5, 3);
		expect(pill.group("agents-pill-working")[0].findAllByType("LatticeCometLoader" as never)).toHaveLength(1);
		expect(pill.count("agents-pill-working")).toBe(5);
		expect(pill.count("agents-pill-idle")).toBe(3);
		const order = pill.root.findAll((node) => (node.type as unknown) === "View" && String(node.props.testID ?? "").startsWith("agents-pill-")).map((node) => node.props.testID);
		expect(order).toEqual(["agents-pill-working", "agents-pill-idle"]);
	});

	it("leaves out a count of zero", () => {
		expect(render(0, 3).group("agents-pill-working")).toHaveLength(0);
		expect(render(2, 0).group("agents-pill-idle")).toHaveLength(0);
	});
});
