import { describe, expect, it, vi } from "vitest";

const { AgentLogo, Text, View } = vi.hoisted(() => ({
	AgentLogo: vi.fn(),
	Text: vi.fn(),
	View: vi.fn(),
}));

vi.mock("../AgentLogo", () => ({ AgentLogo }));
vi.mock("../worker-list-row", () => ({ WorkerMarkerIcon: "WorkerMarkerIcon" }));
vi.mock("./LatticeCometLoader", () => ({ LatticeCometLoader: "LatticeCometLoader" }));
vi.mock("../orchestrator/OrchestratorFace", () => ({ OrchestratorFace: "OrchestratorFace" }));
vi.mock("../orchestrator/WorkingOrchestratorFace", () => ({ WorkingOrchestratorFace: "WorkingOrchestratorFace" }));
vi.mock("react-native", () => ({
	Pressable: "Pressable",
	StyleSheet: { create: (styles: unknown) => styles },
	Text,
	useWindowDimensions: () => ({ width: 390, height: 844 }),
	View,
}));
vi.mock("../ThemeProvider", () => ({
	useTheme: () => ({ green: "green", orange: "orange", red: "red", amber: "amber", blue: "blue", validating: "rose" }),
	useThemedStyles: (factory: (theme: Record<string, string>) => unknown) => factory({
		textPrimary: "white",
		textSecondary: "silver",
		textTertiary: "gray",
	}),
}));

import { conversationMark } from "./conversationHeaderModel";
import { ConversationTitle, conversationStateLabel, conversationTitleAccessibilityLabel } from "./ConversationTitle";

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
const childrenOf = (element: Element): Element[] => [element.props.children].flat(Infinity).filter(Boolean) as Element[];
const textsOf = (element: Element): string[] => element.type === Text
	? [String(element.props.children)]
	: childrenOf(element).flatMap((child) => typeof child === "object" ? textsOf(child) : []);

describe("ConversationTitle", () => {
	it("shows the active harness logo beside the worker title", () => {
		const element = ConversationTitle({ title: "Say hi", subtitle: "meetyou", harness: "claude-code", state: "ready" }) as unknown as Element;

		const children = childrenOf(element);
		expect(children[0].type).toBe(AgentLogo);
		expect(children[0].props).toMatchObject({ harness: "claude-code", size: 22 });
	});

	it("leads a V2 orchestrator's chat with its face instead of the agent's logo", () => {
		const element = ConversationTitle({ title: "QA", subtitle: "app", harness: "claude-code", face: "teal.tuner" }) as unknown as Element;
		const [lead] = childrenOf(element);
		expect(lead.type).toBe("WorkingOrchestratorFace");
		expect(lead.props).toMatchObject({ look: "teal.tuner", size: 36, working: false });
	});

	it("names a worker's V2 orchestrator under the title, and opens it on a tap", () => {
		const onOpen = vi.fn();
		const element = ConversationTitle({ title: "Fix flaky test", subtitle: "app", harness: "codex", owner: { name: "QA", look: "teal.tuner", onOpen } }) as unknown as Element;
		expect(element.type).toBe("Pressable");
		expect(element.props).toMatchObject({ accessibilityRole: "button", accessibilityLabel: "Fix flaky test, by QA, Codex", accessibilityHint: "Opens QA" });
		(element.props.onPress as () => void)();
		expect(onOpen).toHaveBeenCalled();
		expect(textsOf(element)).toEqual(["Fix flaky test", "by QA"]);
	});

	// The bar shows the state as a mark only; the word is for screen readers.
	it("shows the worker row's mark, and names it only to screen readers", () => {
		const element = ConversationTitle({ title: "Say hi", subtitle: "meetyou", state: "busy", mark: "working" }) as unknown as Element;
		expect(textsOf(element)).toEqual(["Say hi", "meetyou"]);
		expect(element.props).toMatchObject({
			accessible: true,
			accessibilityRole: "header",
			accessibilityLabel: "Say hi, meetyou, Working",
		});
	});

	it("shows the question mark, not the working lattice, while the chat waits on the reader", () => {
		expect(conversationMark({ state: "busy", indicator: "working", waiting: true })).toBe("input");
		expect(conversationMark({ state: "busy", indicator: null, waiting: false })).toBe("working");
		expect(conversationMark({ state: "ready", indicator: "working", waiting: false })).toBeNull();
		expect(conversationMark({ state: "hibernated", indicator: "ready", waiting: false })).toBe("quiet");
		const element = ConversationTitle({ title: "Say hi", subtitle: "meetyou", state: "busy", mark: "input" }) as unknown as Element;
		expect(element.props.accessibilityLabel).toBe("Say hi, meetyou, Needs input");
	});

	it("leaves the state out until the conversation reports one", () => {
		const element = ConversationTitle({ title: "Say hi", subtitle: "meetyou" }) as unknown as Element;
		expect(textsOf(element)).toEqual(["Say hi", "meetyou"]);
		expect(element.props.accessibilityLabel).toBe("Say hi, meetyou");
	});

	// The logo inside the header is not announced, so the label names the agent.
	it("names the harness to screen readers", () => {
		const element = ConversationTitle({ title: "Say hi", subtitle: "meetyou", harness: "claude-code", state: "busy" }) as unknown as Element;
		expect(element.props.accessibilityLabel).toBe("Say hi, meetyou, Claude Code, Working");
		expect(conversationTitleAccessibilityLabel("Task", "Cloud", "cursor", "ready")).toBe("Task, Cloud, Cursor, Ready");
		expect(conversationTitleAccessibilityLabel("Task", "Standalone", "my-agent")).toBe("Task, Standalone, my-agent");
	});

	// The row is laid out before a state or subtitle arrives, so the title does not jump.
	it("keeps the subtitle row before there is a state or subtitle", () => {
		const element = ConversationTitle({ title: "Say hi", subtitle: "" }) as unknown as Element;
		const rows = childrenOf(childrenOf(element)[1]).filter((child) => child.type === View);
		expect(rows).toHaveLength(1);
		expect(rows[0].props.style).toMatchObject({ minHeight: expect.any(Number) });
		expect(childrenOf(rows[0])).toEqual([]);
	});

	it("has a word for every controller state", () => {
		expect(["connecting", "ready", "busy", "recovering", "hibernated", "stopped"].map(conversationStateLabel))
			.toEqual(["Connecting", "Ready", "Working", "Reconnecting", "Hibernated", "Stopped"]);
		expect(conversationStateLabel("paused")).toBe("Paused");
	});
});
