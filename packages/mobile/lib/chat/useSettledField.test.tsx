import type { TextInputInstance } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import { useSettledField } from "./useSettledField";

// A focused field whose blur event never arrives.
const native = { isFocused: () => true, blur: vi.fn() };
const inputRef = { current: native as unknown as TextInputInstance };
let hook: ReturnType<typeof useSettledField>;
let renderer: ReactTestRenderer | undefined;

function Field() {
	hook = useSettledField(inputRef);
	return null;
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	native.blur.mockClear();
	act(() => { renderer = create(<Field />); });
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("sends once after 500 ms when iOS never reports the blur, and a late blur does not send again", () => {
	const run = vi.fn();
	hook.settle(run);
	expect(native.blur).toHaveBeenCalledOnce();
	vi.advanceTimersByTime(499);
	expect(run).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(run).toHaveBeenCalledOnce();
	hook.blurred();
	expect(run).toHaveBeenCalledOnce();
});

it("ignores a second send while one is waiting", () => {
	const first = vi.fn();
	const second = vi.fn();
	hook.settle(first);
	vi.advanceTimersByTime(300);
	hook.settle(second);
	vi.advanceTimersByTime(1000);
	expect(first).toHaveBeenCalledOnce();
	expect(second).not.toHaveBeenCalled();
	expect(native.blur).toHaveBeenCalledOnce();
});
