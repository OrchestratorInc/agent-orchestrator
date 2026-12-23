import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => {
	const host = (name: string) => ({ children, ...props }: { children?: ReactNode }) => createElement(name, props, children);
	return { View: host("View"), Text: host("Text"), StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 } };
});
vi.mock("../ThemeProvider", () => ({ useThemedStyles: (make: (t: unknown) => unknown) => make({}) }));
vi.mock("./OrchestratorFace", () => ({ OrchestratorFace: ({ look }: { look: string }) => createElement("Face", { look }) }));
vi.mock("../ui", () => ({
	SheetScreen: ({ children }: { children?: ReactNode }) => createElement("Sheet", null, children),
	Button: ({ title, onPress }: { title: string; onPress(): void }) => createElement("Button", { title, onPress }),
}));

import { OrchestratorIntroSheet, ORCHESTRATOR_INTRO_POINTS } from "./OrchestratorIntroSheet";

describe("OrchestratorIntroSheet", () => {
	it("says what changed and closes on Got it", () => {
		const onDone = vi.fn();
		let tree!: ReactTestRenderer;
		act(() => { tree = create(<OrchestratorIntroSheet onDone={onDone} />); });
		const texts = tree.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children);
		expect(texts).toContain("Orchestrators are now bots");
		for (const point of ORCHESTRATOR_INTRO_POINTS) expect(texts).toContain(point.title);
		expect(tree.root.findAll((node) => (node.type as unknown) === "Face")).toHaveLength(3);
		act(() => { tree.root.findByProps({ title: "Got it" }).props.onPress(); });
		expect(onDone).toHaveBeenCalledTimes(1);
	});
});
