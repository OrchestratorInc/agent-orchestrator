import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PULL_HOLD_MS, useRefreshActions, type RefreshActionsOptions } from "./useRefreshActions";

let actions: ReturnType<typeof useRefreshActions>;
let renderer: ReactTestRenderer | undefined;

function Probe({ refresh, options }: { refresh: () => Promise<unknown>; options?: RefreshActionsOptions }) {
	actions = useRefreshActions(refresh, options);
	return null;
}

/** A refresh per call, each answered by hand. */
function deferredRefreshes() {
	const answers: (() => void)[] = [];
	const refresh = vi.fn(() => new Promise<void>((resolve) => { answers.push(resolve); }));
	return { refresh, answers };
}

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); vi.useRealTimers(); });

// The stale banner's Retry stays tappable while a retry runs, so two can overlap.
it("keeps retrying until every overlapping retry has answered", async () => {
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} />); });
	await act(async () => { void actions.retry(); void actions.retry(); });
	expect(refresh).toHaveBeenCalledTimes(2);
	expect(actions.retrying).toBe(true);
	await act(async () => answers[0]());
	expect(actions.retrying).toBe(true);
	await act(async () => answers[1]());
	expect(actions.retrying).toBe(false);
	expect(actions.refreshing).toBe(false);
});

it("clears retrying when a retry fails", async () => {
	const refresh = vi.fn(async () => { throw new Error("unreachable"); });
	act(() => { renderer = create(<Probe refresh={refresh} />); });
	await act(async () => { await actions.retry().catch(() => {}); });
	expect(actions.retrying).toBe(false);
});

it("holds a pull's spinner until its refresh answers, for at most PULL_HOLD_MS by default", async () => {
	vi.useFakeTimers();
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} />); });
	let pull!: Promise<void>;
	await act(async () => { pull = actions.onRefresh(); });
	expect(actions.refreshing).toBe(true);
	expect(actions.retrying).toBe(false);
	await act(async () => { await vi.advanceTimersByTimeAsync(PULL_HOLD_MS); });
	expect(actions.refreshing).toBe(false);
	expect(actions.retrying).toBe(true);
	await act(async () => { answers[0](); await pull; });
	expect(actions.retrying).toBe(false);
});

it("lets a pull made while the last one still runs hold its own spinner", async () => {
	vi.useFakeTimers();
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} />); });
	let first!: Promise<void>;
	await act(async () => { first = actions.onRefresh(); });
	await act(async () => { await vi.advanceTimersByTimeAsync(PULL_HOLD_MS); });
	expect(actions.retrying).toBe(true);
	let second!: Promise<void>;
	await act(async () => { second = actions.onRefresh(); });
	expect(actions.refreshing).toBe(true);
	// The first refresh answering must not take the second pull's spinner down.
	await act(async () => { answers[0](); await first; });
	expect(actions.refreshing).toBe(true);
	expect(actions.retrying).toBe(false);
	await act(async () => { answers[1](); await second; });
	expect(actions.refreshing).toBe(false);
	expect(actions.retrying).toBe(false);
});

it("clears the spinner when a pull fails inside its hold", async () => {
	const refresh = vi.fn(async () => { throw new Error("unreachable"); });
	act(() => { renderer = create(<Probe refresh={refresh} />); });
	await act(async () => { await actions.onRefresh().catch(() => {}); });
	expect(actions.refreshing).toBe(false);
	expect(actions.retrying).toBe(false);
});

it("clears the spinner when a pull's refresh throws before returning a promise", async () => {
	const refresh = vi.fn((): Promise<void> => { throw new Error("unreachable"); });
	act(() => { renderer = create(<Probe refresh={refresh} />); });
	let failure: unknown;
	await act(async () => { await actions.onRefresh().catch((error: unknown) => { failure = error; }); });
	expect(failure).toBeInstanceOf(Error);
	expect(actions.refreshing).toBe(false);
	expect(actions.retrying).toBe(false);
});

it("clears the retry a pull became when that refresh fails", async () => {
	vi.useFakeTimers();
	let fail!: (error: Error) => void;
	const refresh = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
	act(() => { renderer = create(<Probe refresh={refresh} />); });
	let pull!: Promise<void>;
	await act(async () => { pull = actions.onRefresh(); });
	await act(async () => { await vi.advanceTimersByTimeAsync(PULL_HOLD_MS); });
	expect(actions.retrying).toBe(true);
	await act(async () => { fail(new Error("unreachable")); await pull; });
	expect(actions.retrying).toBe(false);
});

// The Workers tab: a pull on a machine that is down, then a different chip.
it("drops a pull's spinner when the board changes, and does not bring it back", async () => {
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} options={{ scope: "macbook" }} />); });
	let pull!: Promise<void>;
	await act(async () => { pull = actions.onRefresh(); });
	expect(actions.refreshing).toBe(true);
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "mac-mini" }} />); });
	expect(actions.refreshing).toBe(false);
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "macbook" }} />); });
	expect(actions.refreshing).toBe(false);
	await act(async () => { answers[0](); await pull; });
	expect(actions.refreshing).toBe(false);
	// A pull on the other board afterwards is its own.
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "mac-mini" }} />); });
	await act(async () => { void actions.onRefresh(); });
	expect(actions.refreshing).toBe(true);
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "macbook" }} />); });
	expect(actions.refreshing).toBe(false);
});

it("does not let an earlier pull on a board end a later pull's spinner there", async () => {
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} options={{ scope: "macbook" }} />); });
	let first!: Promise<void>;
	await act(async () => { first = actions.onRefresh(); });
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "mac-mini" }} />); });
	await act(async () => { void actions.onRefresh(); });
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "macbook" }} />); });
	await act(async () => { void actions.onRefresh(); });
	expect(actions.refreshing).toBe(true);
	await act(async () => { answers[0](); await first; });
	expect(actions.refreshing).toBe(true);
	await act(async () => answers[2]());
	expect(actions.refreshing).toBe(false);
});

it("keeps a retry's loading state on the board it was tapped on", async () => {
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} options={{ scope: "macbook" }} />); });
	await act(async () => { void actions.retry(); });
	expect(actions.retrying).toBe(true);
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "mac-mini" }} />); });
	expect(actions.retrying).toBe(false);
	act(() => { renderer!.update(<Probe refresh={refresh} options={{ scope: "macbook" }} />); });
	expect(actions.retrying).toBe(true);
	await act(async () => answers[0]());
	expect(actions.retrying).toBe(false);
});

it("ends a pull's spinner at its hold and shows the rest as a retry", async () => {
	vi.useFakeTimers();
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} options={{ scope: "macbook", pullHoldMs: PULL_HOLD_MS }} />); });
	let pull!: Promise<void>;
	await act(async () => { pull = actions.onRefresh(); });
	expect(actions.refreshing).toBe(true);
	await act(async () => { await vi.advanceTimersByTimeAsync(PULL_HOLD_MS - 1); });
	expect(actions.refreshing).toBe(true);
	expect(actions.retrying).toBe(false);
	await act(async () => { await vi.advanceTimersByTimeAsync(1); });
	expect(actions.refreshing).toBe(false);
	expect(actions.retrying).toBe(true);
	// The race is still running: one refresh, not a second.
	expect(refresh).toHaveBeenCalledTimes(1);
	await act(async () => { answers[0](); await pull; });
	expect(actions.retrying).toBe(false);
});

it("never shows a retry for a pull that answered inside its hold", async () => {
	vi.useFakeTimers();
	const { refresh, answers } = deferredRefreshes();
	act(() => { renderer = create(<Probe refresh={refresh} options={{ pullHoldMs: PULL_HOLD_MS }} />); });
	let pull!: Promise<void>;
	await act(async () => { pull = actions.onRefresh(); });
	await act(async () => { answers[0](); await pull; });
	expect(actions.refreshing).toBe(false);
	expect(actions.retrying).toBe(false);
	await act(async () => { await vi.advanceTimersByTimeAsync(PULL_HOLD_MS); });
	expect(actions.retrying).toBe(false);
});
