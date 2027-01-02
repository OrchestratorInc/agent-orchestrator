import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ reduced: false, figures: [] as { setThinking: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => fixtures.reduced }));
vi.mock("react-native-svg", () => ({ default: "Svg", G: "G", Path: "Path", Rect: "Rect", Ellipse: "Ellipse", Circle: "Circle" }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "dark" }) }));
vi.mock("./liveFigure", async (original) => ({
	...await original<typeof import("./liveFigure")>(),
	createLiveFigure: () => {
		const live = { setThinking: vi.fn(), stop: vi.fn() };
		fixtures.figures.push(live);
		return live;
	},
}));

import { WorkingOrchestratorFace } from "./WorkingOrchestratorFace";

const face = (working: boolean, look = "teal.tuner") => <WorkingOrchestratorFace look={look} size={52} working={working} />;
function render(working: boolean): ReactTestRenderer {
	let tree!: ReactTestRenderer;
	act(() => { tree = create(face(working)); });
	return tree;
}

describe("WorkingOrchestratorFace", () => {
	beforeEach(() => { Object.assign(fixtures, { reduced: false, figures: [] }); });

	it("is a still face until its orchestrator works, and settles once it stops", () => {
		const tree = render(false);
		expect(fixtures.figures).toHaveLength(0);
		act(() => tree.update(face(true)));
		const [live] = fixtures.figures;
		expect(live.setThinking).toHaveBeenLastCalledWith(true);
		act(() => tree.update(face(false)));
		expect(live.setThinking).toHaveBeenLastCalledWith(false);
		expect(live.stop).not.toHaveBeenCalled();
		act(() => tree.unmount());
		expect(live.stop).toHaveBeenCalled();
	});

	it("goes on thinking as another character", () => {
		const tree = render(true);
		act(() => tree.update(face(true, "teal.pianist")));
		expect(fixtures.figures).toHaveLength(2);
		expect(fixtures.figures[0].stop).toHaveBeenCalled();
		expect(fixtures.figures[1].setThinking).toHaveBeenLastCalledWith(true);
	});

	it("stays still under Reduce Motion", () => {
		fixtures.reduced = true;
		render(true);
		expect(fixtures.figures).toHaveLength(0);
	});
});
