import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1, absoluteFill: {} }, Platform: { OS: "ios", select: (spec: { ios?: unknown; default?: unknown }) => spec.ios ?? spec.default }, Pressable: host("Pressable"), Text: host("Text"), View: host("View"), BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Keyboard: { dismiss: () => {} }, useWindowDimensions: () => ({ width: 390, height: 844 }) };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../haptics", () => ({ haptics: { select: () => {}, detent: () => {} } }));
vi.mock("../ProjectIcon", () => ({ ProjectIcon: "ProjectIcon" }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("react-native-reanimated", () => ({ default: { View: "AnimatedView", ScrollView: "AnimatedScrollView" }, Easing: { bezier: () => () => 0, in: () => () => 0, out: () => () => 0, cubic: () => 0, quad: () => 0 }, makeMutable: (value: unknown) => ({ value }), runOnJS: (fn: unknown) => fn, useAnimatedRef: () => ({ current: null }), useAnimatedScrollHandler: () => () => {}, useAnimatedStyle: () => ({}), useSharedValue: (value: unknown) => ({ value }), withTiming: (value: unknown) => value, withDelay: (_delay: number, value: unknown) => value }));
vi.mock("../AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("../cupertinoChevron", () => ({ CupertinoChevron: "CupertinoChevron" }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "light" }), useThemedStyles: () => ({}) }));
vi.mock("./LatticeCometLoader", () => ({ LatticeCometLoader: "LatticeCometLoader" }));
vi.mock("./ChatMarkdown", () => ({ ChatMarkdown: "ChatMarkdown" }));
vi.mock("./api", () => ({ getConversationPage: vi.fn() }));

import type { DashboardSession } from "../api";
import { createElement } from "react";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import { AgentsPill, replyTail, switcherAgents } from "./AgentSwitcher";
import { space, touchTarget } from "../tokens";
import { COMPOSER_HEIGHT, composerOpenRoom } from "./composerStyles";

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

// A card draws a reply as its chat does, scrolled to the end: only the end of a long one.
describe("replyTail", () => {
	const words = (count: number, word = "word") => Array.from({ length: count }, () => word).join(" ");

	it("keeps a reply that fits whole", () => {
		expect(replyTail("## Plan\n- **Fix** it")).toBe("## Plan\n- **Fix** it");
	});

	it("starts a long reply's end at a paragraph", () => {
		const tail = replyTail(`${words(600, "early")}\n\n${words(500, "late")}\n\nDone.`);
		expect(tail.startsWith("late")).toBe(true);
		expect(tail.endsWith("Done.")).toBe(true);
	});

	it("opens a code block again when the end starts inside one", () => {
		const tail = replyTail(`${words(100)}\n\n\`\`\`ts\n${Array.from({ length: 400 }, (_, at) => `const a${at} = 1;\n\n`).join("")}\`\`\`\n\nDone.`);
		expect(tail.startsWith("```ts\n")).toBe(true);
		expect(tail.endsWith("```\n\nDone.")).toBe(true);
	});
});

// A card ends where its chat's list does, which keeps the opened composer's room clear.
describe("composerOpenRoom", () => {
	it("is the controls row, less what the closed pill's floor already holds", () => {
		// An empty field 44 tall closes under the floor; one 90 tall stands over it.
		expect(composerOpenRoom(44)).toBe(44 + 2 * space.xs + touchTarget - COMPOSER_HEIGHT);
		expect(composerOpenRoom(90)).toBe(touchTarget);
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
