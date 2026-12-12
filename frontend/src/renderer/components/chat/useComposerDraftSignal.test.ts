import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPOSER_DRAFT_REPEAT_MS, useComposerDraftSignal } from "./useComposerDraftSignal";

const { put } = vi.hoisted(() => ({ put: vi.fn() }));
vi.mock("../../lib/api-client", () => ({ apiClient: { PUT: put } }));

const reports = () => put.mock.calls.map(([, init]) => (init as { body: { hasDraft: boolean } }).body.hasDraft);

describe("useComposerDraftSignal", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		put.mockReset().mockResolvedValue({});
	});
	afterEach(() => vi.useRealTimers());

	it("reports a draft once, repeats it while the text stays, and clears it when the box empties", () => {
		const { rerender } = renderHook(({ hasDraft }) => useComposerDraftSignal("s1", hasDraft), { initialProps: { hasDraft: false } });
		expect(put).not.toHaveBeenCalled();

		rerender({ hasDraft: true });
		rerender({ hasDraft: true }); // more typing does not report again
		expect(reports()).toEqual([true]);
		expect(put.mock.calls[0][1]).toMatchObject({ params: { path: { sessionId: "s1" } } });

		vi.advanceTimersByTime(COMPOSER_DRAFT_REPEAT_MS);
		expect(reports()).toEqual([true, true]);

		rerender({ hasDraft: false }); // sent or cleared
		expect(reports()).toEqual([true, true, false]);
		vi.advanceTimersByTime(COMPOSER_DRAFT_REPEAT_MS * 2);
		expect(reports()).toEqual([true, true, false]);
	});

	it("clears the report when the composer goes away, and says nothing without a session", () => {
		const { unmount } = renderHook(() => useComposerDraftSignal("s1", true));
		unmount();
		expect(reports()).toEqual([true, false]);

		put.mockClear();
		renderHook(() => useComposerDraftSignal(undefined, true));
		expect(put).not.toHaveBeenCalled();
	});
});
