import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({
	keyboard: { isVisible: false, height: 0 },
	positions: {} as Record<string, { x: number; y: number; width: number; height: number }>,
	scrollTo: vi.fn(),
	/** Runs once, while the next measurement is in flight. */
	duringMeasure: null as (() => void) | null,
}));

vi.mock("react-native", () => ({
	findNodeHandle: (node: { tag?: string } | null) => node?.tag ?? null,
	ScrollView: "ScrollView",
	View: "View",
}));
vi.mock("react-native-keyboard-controller", () => ({
	KeyboardControllerNative: {
		viewPositionInWindow: async (tag: string) => {
			const position = fixtures.positions[tag];
			const during = fixtures.duringMeasure;
			fixtures.duringMeasure = null;
			during?.();
			return position;
		},
	},
	useKeyboardState: (select: (state: typeof fixtures.keyboard) => unknown) => select(fixtures.keyboard),
	useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock("@expo/ui/jetpack-compose", () => ({ Host: "Host" }));

import { FormHost, FormKeyboardScrollView } from "./formKeyboard";
import { useRevealField } from "./formReveal";

let renderer: ReactTestRenderer | undefined;
let reveal: (() => void) | null = null;

function Field() {
	reveal = useRevealField();
	return null;
}

const page = () => (
	<FormKeyboardScrollView>
		<FormHost matchContents>
			<Field />
		</FormHost>
	</FormKeyboardScrollView>
);

function render() {
	// Each native view knows its own tag (its type) for the positions above.
	act(() => { renderer = create(page(), { createNodeMock: (element) => ({ tag: element.type, scrollTo: fixtures.scrollTo }) }); });
}

/** The keyboard opened or closed: the same page renders again. */
function rerender() {
	act(() => renderer!.update(page()));
}

async function settle() {
	await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
}

beforeEach(() => {
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
	fixtures.keyboard = { isVisible: false, height: 0 };
	// The page fills the screen below a 100 pt bar.
	fixtures.positions = { ScrollView: { x: 0, y: 100, width: 400, height: 700 } };
	fixtures.scrollTo.mockClear();
	fixtures.duringMeasure = null;
	reveal = null;
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

describe("FormKeyboardScrollView", () => {
	it("ends in the keyboard's height of space only while the keyboard is up", () => {
		render();
		const spacers = () => renderer!.root.findAll((node) => node.type === ("View" as never) && node.props.style?.height !== undefined);
		expect(spacers()).toHaveLength(0);
		fixtures.keyboard = { isVisible: true, height: 300 };
		rerender();
		expect(spacers().map((node) => node.props.style.height)).toEqual([300]);
	});

	it("scrolls a focused field's section just clear of the keyboard as the keyboard opens", async () => {
		fixtures.positions.Host = { x: 0, y: 600, width: 400, height: 60 };
		render();
		act(() => reveal!());
		expect(fixtures.scrollTo).not.toHaveBeenCalled();
		fixtures.keyboard = { isVisible: true, height: 300 };
		rerender();
		await settle();
		// The keys start at 500; the section ends at 660, plus 16 of room.
		expect(fixtures.scrollTo).toHaveBeenCalledWith({ y: 176, animated: true });
	});

	it("measures again when the page scrolls while it is measured, so the scroll doesn't overshoot", async () => {
		fixtures.positions.Host = { x: 0, y: 600, width: 400, height: 60 };
		fixtures.keyboard = { isVisible: true, height: 300 };
		render();
		// An earlier scroll settles 40 further on while the first measurement is out.
		fixtures.duringMeasure = () => {
			renderer!.root.findByType("ScrollView" as never).props.onScroll({ nativeEvent: { contentOffset: { y: 40 } } });
			fixtures.positions.Host = { ...fixtures.positions.Host!, y: 560 };
		};
		act(() => reveal!());
		await settle();
		// The same target as from a still page: 176, not 40 + 176.
		expect(fixtures.scrollTo).toHaveBeenCalledTimes(1);
		expect(fixtures.scrollTo).toHaveBeenCalledWith({ y: 176, animated: true });
	});

	it("doesn't scroll when the keyboard closed while the field was measured", async () => {
		fixtures.positions.Host = { x: 0, y: 600, width: 400, height: 60 };
		fixtures.keyboard = { isVisible: true, height: 300 };
		render();
		act(() => reveal!());
		fixtures.keyboard = { isVisible: false, height: 0 };
		rerender();
		await settle();
		expect(fixtures.scrollTo).not.toHaveBeenCalled();
	});

	it("drops a measurement for a field that lost focus while it was measured", async () => {
		// Two Hosts, named in mount order: a low one under the keys, a high one clear of them.
		fixtures.positions.low = { x: 0, y: 600, width: 400, height: 60 };
		fixtures.positions.high = { x: 0, y: 200, width: 400, height: 60 };
		fixtures.keyboard = { isVisible: true, height: 300 };
		const reveals: Record<string, () => void> = {};
		const hostNames = ["low", "high"];
		function Named({ name }: { name: string }) {
			reveals[name] = useRevealField()!;
			return null;
		}
		act(() => {
			renderer = create(
				<FormKeyboardScrollView>
					<FormHost><Named name="low" /></FormHost>
					<FormHost><Named name="high" /></FormHost>
				</FormKeyboardScrollView>,
				{ createNodeMock: (element) => ({ tag: element.type === "Host" ? hostNames.shift() : element.type, scrollTo: fixtures.scrollTo }) },
			);
		});
		// Focus moves on to the high field before the low field's measurement returns.
		fixtures.duringMeasure = () => reveals.high!();
		act(() => reveals.low!());
		await settle();
		expect(fixtures.scrollTo).not.toHaveBeenCalled();
	});

	it("leaves a section the keyboard does not cover where it is", async () => {
		fixtures.positions.Host = { x: 0, y: 200, width: 400, height: 60 };
		fixtures.keyboard = { isVisible: true, height: 300 };
		render();
		act(() => reveal!());
		await settle();
		expect(fixtures.scrollTo).not.toHaveBeenCalled();
	});

	it("never scrolls a tall section's top past the top of the page", async () => {
		fixtures.positions.Host = { x: 0, y: 150, width: 400, height: 500 };
		fixtures.keyboard = { isVisible: true, height: 300 };
		render();
		act(() => reveal!());
		await settle();
		expect(fixtures.scrollTo).toHaveBeenCalledWith({ y: 34, animated: true });
	});

	it("gives a Host outside the page nothing to report to", () => {
		act(() => { renderer = create(<FormHost><Field /></FormHost>); });
		expect(reveal).toBeNull();
	});
});
