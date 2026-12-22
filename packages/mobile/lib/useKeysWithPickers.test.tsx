import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ keysUp: false, keys: new Map<string, () => void>() }));
vi.mock("react-native", () => ({ Keyboard: {
	isVisible: () => fixtures.keysUp,
	addListener: (event: string, listener: () => void) => { fixtures.keys.set(event, listener); return { remove: () => fixtures.keys.delete(event) }; },
} }));
const setFocusTo = vi.hoisted(() => vi.fn());
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: { setFocusTo } }));

import { createEffortSliderSwitch } from "./useEffortSlider";
import { keysWereAsked, useKeysWithPickers } from "./useKeysWithPickers";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { fixtures.keysUp = false; setFocusTo.mockClear(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

describe("keys with pickers", () => {
	// Every picker opens over the keys: opened with them down, it brings them up.
	it("focuses the field as a picker opens with the keyboard down, and only then", () => {
		const focus = vi.fn();
		const field = { current: { focus, isFocused: () => false } } as never;
		const effort = createEffortSliderSwitch();
		const model = createEffortSliderSwitch();
		function Harness() { useKeysWithPickers(field, [effort, model]); return null; }
		act(() => { renderer = create(<Harness />); });
		act(() => effort.setOpen(true));
		expect(focus).toHaveBeenCalledOnce();
		act(() => effort.setOpen(false));
		fixtures.keysUp = true;
		act(() => model.setOpen(true));
		expect(focus).toHaveBeenCalledOnce();
	});

	it("brings back keys that are still sliding away as a picker opens", () => {
		const focus = vi.fn();
		const field = { current: { focus, isFocused: () => false } } as never;
		const effort = createEffortSliderSwitch();
		function Harness() { useKeysWithPickers(field, [effort]); return null; }
		act(() => { renderer = create(<Harness />); });
		fixtures.keysUp = true;
		fixtures.keys.get("keyboardWillHide")!();
		act(() => effort.setOpen(true));
		expect(focus).toHaveBeenCalledOnce();
	});

	it("asks for no keys while the field can't be edited, and says so", () => {
		const focus = vi.fn();
		const field = { current: { focus, isFocused: () => false } } as never;
		const effort = createEffortSliderSwitch();
		function Harness({ editable }: { editable: boolean }) { useKeysWithPickers(field, [effort], editable); return null; }
		act(() => { renderer = create(<Harness editable={false} />); });
		act(() => effort.setOpen(true));
		expect(focus).not.toHaveBeenCalled();
		expect(keysWereAsked()).toBe(false);
		act(() => effort.setOpen(false));
		act(() => renderer!.update(<Harness editable />));
		act(() => effort.setOpen(true));
		expect(focus).toHaveBeenCalledOnce();
		expect(keysWereAsked()).toBe(true);
	});

	// Back hides the keys and leaves the caret in the field: focus() is no
	// change to React Native then, so the focused field is asked directly.
	it("shows the keys for a field that kept the focus after Back hid them", () => {
		const focus = vi.fn();
		const field = { current: { focus, isFocused: () => true } } as never;
		const effort = createEffortSliderSwitch();
		function Harness() { useKeysWithPickers(field, [effort]); return null; }
		act(() => { renderer = create(<Harness />); });
		act(() => effort.setOpen(true));
		expect(setFocusTo).toHaveBeenCalledWith("current");
		expect(focus).not.toHaveBeenCalled();
	});
});
