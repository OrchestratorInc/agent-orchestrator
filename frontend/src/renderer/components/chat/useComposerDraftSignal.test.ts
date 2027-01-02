import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPOSER_DRAFT_REPEAT_MS, COMPOSER_DRAFT_REPORT_TIMEOUT_MS, useComposerDraftSignal } from "./useComposerDraftSignal";

const { put, clientFor } = vi.hoisted(() => {
	const put = vi.fn();
	return { put, clientFor: vi.fn((_hostId?: string) => ({ PUT: put })) };
});
vi.mock("../../lib/host-clients", () => ({ clientForSessionHost: clientFor }));

const reports = () => put.mock.calls.map(([, init]) => (init as { body: { hasDraft: boolean } }).body.hasDraft);

describe("useComposerDraftSignal", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		put.mockReset().mockResolvedValue({});
	});
	afterEach(() => vi.useRealTimers());

	const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

	it("reports a draft once, repeats it while the text stays, and clears it when the box empties", async () => {
		const { rerender } = renderHook(({ hasDraft }) => useComposerDraftSignal("s1", hasDraft), { initialProps: { hasDraft: false } });
		expect(put).not.toHaveBeenCalled();

		rerender({ hasDraft: true });
		rerender({ hasDraft: true }); // more typing does not report again
		await settle();
		expect(reports()).toEqual([true]);
		expect(put.mock.calls[0][1]).toMatchObject({ params: { path: { sessionId: "s1" } } });

		vi.advanceTimersByTime(COMPOSER_DRAFT_REPEAT_MS);
		await settle();
		expect(reports()).toEqual([true, true]);

		rerender({ hasDraft: false }); // sent or cleared
		await settle();
		expect(reports()).toEqual([true, true, false]);
		vi.advanceTimersByTime(COMPOSER_DRAFT_REPEAT_MS * 2);
		await settle();
		expect(reports()).toEqual([true, true, false]);
	});

	it("clears the report when the composer goes away, and says nothing without a session", async () => {
		const { unmount } = renderHook(() => useComposerDraftSignal("s1", true));
		unmount();
		await settle();
		expect(reports()).toEqual([true, false]);

		put.mockClear();
		renderHook(() => useComposerDraftSignal(undefined, true));
		await settle();
		expect(put).not.toHaveBeenCalled();
	});

	it("reports to the computer that owns the session, under one id per composer", async () => {
		const first = renderHook(() => useComposerDraftSignal("s1", true, "host-a"));
		renderHook(() => useComposerDraftSignal("s1", true, "host-a"));
		first.unmount();
		await settle();
		expect(clientFor.mock.calls.slice(-3)).toEqual([["host-a"], ["host-a"], ["host-a"]]);
		const ids = put.mock.calls.map(([, init]) => (init as { body: { composerId: string } }).body.composerId);
		expect(ids[0]).toBeTruthy();
		expect(ids[1]).not.toBe(ids[0]);
		expect(ids[2]).toBe(ids[0]); // the clear names the composer that went away
	});

	it("sends a session's reports in order, one after the other", async () => {
		let finishFirst: () => void = () => undefined;
		put.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = () => resolve({}); }));
		const { rerender } = renderHook(({ hasDraft }) => useComposerDraftSignal("s1", hasDraft), { initialProps: { hasDraft: true } });
		rerender({ hasDraft: false });
		rerender({ hasDraft: true });
		await settle();
		expect(reports()).toEqual([true]); // the clear waits for the first report
		finishFirst();
		await settle();
		expect(reports()).toEqual([true, false, true]);
	});

	it("drops a report that never settles, so the next one still goes", async () => {
		put.mockImplementationOnce((_path: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
			init.signal.addEventListener("abort", () => reject(init.signal.reason));
		}));
		const { rerender } = renderHook(({ hasDraft }) => useComposerDraftSignal("s1", hasDraft), { initialProps: { hasDraft: true } });
		rerender({ hasDraft: false });
		await settle();
		expect(reports()).toEqual([true]);
		await act(async () => { await vi.advanceTimersByTimeAsync(COMPOSER_DRAFT_REPORT_TIMEOUT_MS); });
		expect(reports()).toEqual([true, false]);
	});

	it("does not let a failed report hold up the next", async () => {
		put.mockRejectedValueOnce(new Error("offline"));
		const { rerender } = renderHook(({ hasDraft }) => useComposerDraftSignal("s1", hasDraft), { initialProps: { hasDraft: true } });
		rerender({ hasDraft: false });
		await settle();
		expect(reports()).toEqual([true, false]);
	});
});
