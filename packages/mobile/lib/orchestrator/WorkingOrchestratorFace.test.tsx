import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIGURES } from "../../../shared/orchestrator/bot-figure";
import { LatticeActiveContext } from "../chat/latticeActivity";
import type { LiveFigure } from "./liveFigure";
import { FigureDrawing } from "./OrchestratorFace";

const fixtures = vi.hoisted(() => ({ reduced: false, figures: [] as LiveFigure[] }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => fixtures.reduced }));
vi.mock("react-native-svg", () => ({ default: "Svg", G: "G", Path: "Path", Rect: "Rect", Ellipse: "Ellipse", Circle: "Circle" }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "dark" }) }));
vi.mock("./liveFigure", async (original) => {
	const actual = await original<typeof import("./liveFigure")>();
	return {
		...actual,
		createLiveFigure: (...args: Parameters<typeof actual.createLiveFigure>) => {
			const live = actual.createLiveFigure(...args);
			vi.spyOn(live, "setThinking");
			vi.spyOn(live, "stop");
			fixtures.figures.push(live);
			return live;
		},
	};
});

import { WorkingOrchestratorFace } from "./WorkingOrchestratorFace";

const face = (working: boolean, look = "teal.tuner") => <WorkingOrchestratorFace look={look} size={52} working={working} />;
function render(working: boolean): ReactTestRenderer {
	let tree!: ReactTestRenderer;
	act(() => { tree = create(face(working)); });
	return tree;
}

describe("WorkingOrchestratorFace", () => {
	beforeEach(() => {
		Object.assign(fixtures, { reduced: false, figures: [] });
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		vi.stubGlobal("requestAnimationFrame", (step: (time: number) => void) => setTimeout(() => step(Date.now()), 16));
		vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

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

	it("stops scheduling out of view and returns with the current character and motion preference", () => {
		const tree = render(true);
		const drawing = tree.root.findByType(FigureDrawing);
		const update = (paused: boolean, look = "pink.pianist") => {
			act(() => tree.update(<WorkingOrchestratorFace working paused={paused} look={look} size={52} />));
		};
		expect(vi.getTimerCount()).toBe(1);
		update(true, "teal.tuner");
		expect(vi.getTimerCount()).toBe(0);
		update(true);
		expect(drawing.props.figure).toBe(FIGURES.pianist);
		expect(vi.getTimerCount()).toBe(0);
		fixtures.reduced = true;
		update(false);
		expect(vi.getTimerCount()).toBe(0);
		const still = drawing.props.frame;
		fixtures.reduced = false;
		update(false);
		expect(drawing.props.frame).not.toEqual(still);
		expect(vi.getTimerCount()).toBe(1);
		act(() => tree.unmount());
		expect(vi.getTimerCount()).toBe(0);
	});

	it("resumes only when both the board and the strip allow motion", () => {
		const header = (active: boolean, paused: boolean, working = true) => (
			<LatticeActiveContext.Provider value={active}>
				<WorkingOrchestratorFace look="teal.tuner" size={52} working={working} paused={paused} />
			</LatticeActiveContext.Provider>
		);
		let tree!: ReactTestRenderer;
		act(() => { tree = create(header(true, false)); });
		const drawing = tree.root.findByType(FigureDrawing);
		const pose = drawing.props.frame;
		act(() => tree.update(header(false, false)));
		expect(vi.getTimerCount()).toBe(0);
		expect(drawing.props.frame).toBe(pose);
		act(() => tree.update(header(false, true)));
		const still = drawing.props.frame;
		act(() => tree.update(header(true, true)));
		expect(vi.getTimerCount()).toBe(0);
		act(() => tree.update(header(true, false)));
		expect(vi.getTimerCount()).toBe(1);
		act(() => tree.update(header(false, false)));
		act(() => tree.update(header(true, false, false)));
		expect(drawing.props.frame).toBe(still);
		expect(vi.getTimerCount()).toBe(0);
		act(() => tree.unmount());
	});

	it("stays still under Reduce Motion", () => {
		fixtures.reduced = true;
		render(true);
		expect(fixtures.figures).toHaveLength(0);
	});
});
