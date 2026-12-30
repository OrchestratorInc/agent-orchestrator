import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native-svg", () => ({ default: "Svg", G: "G", Path: "Path", Rect: "Rect", Ellipse: "Ellipse", Circle: "Circle" }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemeState: () => ({ theme, scheme: "dark" }) };
});

import { botShades } from "../../../shared/orchestrator/bot-look";
import { OrchestratorFace } from "./OrchestratorFace";

function render(element: React.ReactElement): ReactTestRenderer {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(element); });
	return renderer;
}

describe("OrchestratorFace", () => {
	it("draws the body in the look's colour, with the character's instrument", () => {
		const shades = botShades("violet.listener", "dark")!;
		const tree = render(<OrchestratorFace look="violet.listener" size={32} label="PR Reviewer" />);
		const svg = tree.root.findByType("Svg" as never);
		expect(svg.props.accessibilityLabel).toBe("PR Reviewer");
		expect(svg.props.width).toBe(32);
		const fills = tree.root.findAllByType("Path" as never).map((node) => node.props.fill);
		expect(fills).toContain(shades.base);
		expect(fills).toContain(shades.top);
		const plain = render(<OrchestratorFace look="violet.listener" size={32} instrument={false} />);
		expect(tree.root.findAllByType("Ellipse" as never).length + tree.root.findAllByType("Rect" as never).length)
			.toBeGreaterThan(plain.root.findAllByType("Ellipse" as never).length + plain.root.findAllByType("Rect" as never).length);
	});

	it("is decorative without a label, and draws a colour it does not know in the text colour", () => {
		const tree = render(<OrchestratorFace look="mauve" size={16} />);
		const svg = tree.root.findByType("Svg" as never);
		expect(svg.props.accessible).toBe(false);
		expect(svg.props.importantForAccessibility).toBe("no-hide-descendants");
		expect(tree.root.findAllByType("Path" as never).some((node) => node.props.fill === "#888888")).toBe(true);
	});
});
