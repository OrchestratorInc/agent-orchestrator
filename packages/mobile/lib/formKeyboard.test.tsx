import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({
	keyboard: { isVisible: false, height: 0 },
	positions: {} as Record<string, { x: number; y: number; width: number; height: number }>,
	scrollTo: vi.fn(),
}));

vi.mock("react-native", () => ({
	findNodeHandle: (node: { tag?: string } | null) => node?.tag ?? null,
	ScrollView: "ScrollView",
	View: "View",
}));
vi.mock("react-native-keyboard-controller", () => ({
	KeyboardControllerNative: { viewPositionInWindow: async (tag: string) => fixtures.positions[tag] },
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
	await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
	fixtures.keyboard = { isVisible: false, height: 0 };
	// The page fills the screen below a 100 pt bar.
	fixtures.positions = { ScrollView: { x: 0, y: 100, width: 400, height: 700 } };
	fixtures.scrollTo.mockClear();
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
