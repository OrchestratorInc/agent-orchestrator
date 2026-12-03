import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_DIFF_VIEW_OPTIONS, resetDiffViewOptionsForTests, setDiffViewOption, useDiffViewOptions } from "./diff-view-options";

describe("diff view options", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetDiffViewOptionsForTests();
	});

	it("shows a change at once and remembers it", () => {
		const { result } = renderHook(() => useDiffViewOptions());
		expect(result.current).toEqual(DEFAULT_DIFF_VIEW_OPTIONS);
		act(() => setDiffViewOption("wrap", true));
		expect(result.current.wrap).toBe(true);
		act(() => resetDiffViewOptionsForTests());
		expect(result.current).toEqual({ ...DEFAULT_DIFF_VIEW_OPTIONS, wrap: true });
	});

	it("keeps the defaults for anything it can't read", () => {
		for (const saved of ["not json", "null", '{"wrap":"yes","words":0}']) {
			window.localStorage.setItem("ao.files.viewOptions", saved);
			resetDiffViewOptionsForTests();
			expect(renderHook(() => useDiffViewOptions()).result.current).toEqual(DEFAULT_DIFF_VIEW_OPTIONS);
		}
	});
});
