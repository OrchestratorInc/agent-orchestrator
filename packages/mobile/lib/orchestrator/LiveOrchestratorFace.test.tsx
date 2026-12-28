import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	reduced: false,
	focused: true,
	figures: [] as { setIdle: ReturnType<typeof vi.fn>; drag: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>; nudge: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[],
	pan: {} as Record<string, (event: object) => void>,
	enabled: true,
}));
vi.mock("expo-router", () => ({ useIsFocused: () => fixtures.focused }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => fixtures.reduced }));
vi.mock("react-native", () => ({ View: "View" }));
vi.mock("react-native-svg", () => ({ default: "Svg", G: "G", Path: "Path", Rect: "Rect", Ellipse: "Ellipse", Circle: "Circle" }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "dark" }) }));
vi.mock("react-native-gesture-handler", () => {
	const pan = () => {
		const builder: Record<string, unknown> = {};
		for (const name of ["runOnJS", "activeOffsetX", "failOffsetY"]) builder[name] = () => builder;
		builder.enabled = (on: boolean) => { fixtures.enabled = on; return builder; };
		builder.onUpdate = (fn: never) => { fixtures.pan.update = fn; return builder; };
		builder.onFinalize = (fn: never) => { fixtures.pan.finalize = fn; return builder; };
		return builder;
	};
	return { Gesture: { Pan: pan }, GestureDetector: ({ children }: { children: React.ReactNode }) => children };
});
vi.mock("./liveFigure", async (original) => ({
	...await original<typeof import("./liveFigure")>(),
	createLiveFigure: () => {
		const live = { setIdle: vi.fn(), drag: vi.fn(), release: vi.fn(), nudge: vi.fn(), stop: vi.fn() };
		fixtures.figures.push(live);
		return live;
	},
}));

import { LiveOrchestratorFace } from "./LiveOrchestratorFace";

const face = (look: string) => <LiveOrchestratorFace look={look} size={96} label="Release Captain" />;
function render(look: string): ReactTestRenderer {
	let tree!: ReactTestRenderer;
	act(() => { tree = create(face(look)); });
	return tree;
}

describe("LiveOrchestratorFace", () => {
	beforeEach(() => { Object.assign(fixtures, { reduced: false, focused: true, figures: [], enabled: true }); });

	it("idles, turns with a sideways drag, and lets go", () => {
		render("teal.tuner");
		const [live] = fixtures.figures;
		expect(live.setIdle).toHaveBeenCalledWith(true);
		fixtures.pan.update({ translationX: 20, translationY: 4 });
		expect(live.drag).toHaveBeenCalledWith(20, 4, 96);
		fixtures.pan.finalize({ velocityX: 300 });
		expect(live.release).toHaveBeenCalledWith(300, 96);
	});

	it("swings for a new colour, and for a new character", () => {
		const tree = render("teal.tuner");
		act(() => tree.update(face("pink.tuner")));
		expect(fixtures.figures).toHaveLength(1);
		expect(fixtures.figures[0].nudge).toHaveBeenCalledTimes(1);
		act(() => tree.update(face("pink.singer")));
		expect(fixtures.figures).toHaveLength(2);
		expect(fixtures.figures[0].stop).toHaveBeenCalled();
		expect(fixtures.figures[1].nudge).toHaveBeenCalledTimes(1);
	});

	it("holds still under reduced motion, and while its screen is covered", () => {
		fixtures.reduced = true;
		render("teal.tuner");
		expect(fixtures.figures).toHaveLength(0);
		expect(fixtures.enabled).toBe(false);
		fixtures.reduced = false;
		const tree = render("teal.tuner");
		fixtures.focused = false;
		act(() => tree.update(face("teal.tuner")));
		expect(fixtures.figures[0].stop).toHaveBeenCalled();
		expect(tree.root.findByType("Svg" as never).props.accessibilityLabel).toBe("Release Captain");
	});
});
