import { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * The longest a pull's spinner holds.
 *
 * A machine that answers does so well inside it. One that is not answering
 * would otherwise hold the spinner through the slow-link race
 * (SLOW_LINK_PROBE_TIMEOUT_MS) or a request timeout, ~15 s per pull, measured
 * on device; and a machine that stopped answering a moment ago still reads as
 * connected until its next poll fails, so whether a pull would wait cannot be
 * told in advance.
 */
export const PULL_HOLD_MS = 2_000;

export type RefreshActionsOptions = {
	/**
	 * Which board the actions are for, when one page shows several (the Workers
	 * tab's machine chips). A pull or Retry belongs to the board it started on:
	 * switching boards hides its spinner at once, and coming back does not
	 * bring it back. Without one, every action shares the page.
	 */
	scope?: string;
	/**
	 * The longest a pull's spinner holds (PULL_HOLD_MS unless given). The
	 * refresh is not cut short: once this passes, the rest of it carries on as
	 * a retry, shown through `retrying`.
	 */
	pullHoldMs?: number;
	/** What a pull runs, when it waits for less than a Retry does. */
	pull?: () => Promise<unknown>;
};

/**
 * A page's refresh, run two ways: from the list's pull-to-refresh, and from
 * its Retry buttons, each with a spinner of its own.
 *
 * `refreshing` (the RefreshControl's) only ever turns on for a pull. When it
 * turns on without one, React Native's iOS refresh control scrolls the list
 * down by the spinner's height to show it, and never scrolls it back once the
 * refresh ends, so every Retry tap left the page ~60 pt lower until the empty
 * state's Retry slid under the tab bar. Buttons call `retry` instead, and can
 * show `retrying` as their own loading state.
 *
 * A pull's spinner says the pull was heard, not how long a machine takes to
 * answer: it holds for at most PULL_HOLD_MS, and a refresh still running
 * after that shows through `retrying`, where the page's Retry and machine
 * state say what is happening.
 */
export function useRefreshActions(refresh: () => Promise<unknown>, options: RefreshActionsOptions = {}) {
	const scope = options.scope ?? "";
	// The pull whose spinner is up, if any, and the board it is for. Each pull
	// has its own id, so an earlier pull on the same board ending (or reaching
	// its hold) cannot take down a later pull's spinner.
	const [pulling, setPulling] = useState<{ id: number; scope: string } | null>(null);
	const pulls = useRef(0);
	// Per board, how many retries are in flight, counting pulls that outlived
	// their hold.
	const [pending, setPending] = useState<Readonly<Record<string, number>>>({});
	// The latest refresh behind stable handlers, so a memoised list or banner
	// is not rebuilt each time the page's refresh closes over new state. Taken
	// at commit, not during render: a machine chosen inside a transition renders
	// before it commits, and a Retry on the board still shown must refresh the
	// machine that board is for.
	const latest = useRef(refresh);
	const latestPull = useRef(options.pull ?? refresh);
	const latestScope = useRef(scope);
	const latestHold = useRef(options.pullHoldMs ?? PULL_HOLD_MS);
	useLayoutEffect(() => {
		latest.current = refresh;
		latestPull.current = options.pull ?? refresh;
		latestScope.current = scope;
		latestHold.current = options.pullHoldMs ?? PULL_HOLD_MS;
	});
	// Leaving a board ends its pull's spinner for good: coming back must not
	// bring it back. The refresh keeps running, and still shows as a retry on
	// that board if it outlives its hold.
	useLayoutEffect(() => {
		setPulling((current) => (current && current.scope !== scope ? null : current));
	}, [scope]);
	const track = useCallback((key: string, delta: number) => {
		setPending((previous) => {
			const count = (previous[key] ?? 0) + delta;
			const next = { ...previous };
			if (count > 0) next[key] = count;
			else delete next[key];
			return next;
		});
	}, []);
	const onRefresh = useCallback(async () => {
		const key = latestScope.current;
		const hold = latestHold.current;
		const id = ++pulls.current;
		setPulling({ id, scope: key });
		// The spinner is up now, so the refresh must not throw past the finally
		// that takes it down: one that throws before returning a promise fails
		// the pull the same way as one that rejects.
		let run: Promise<unknown>;
		try {
			run = latestPull.current();
		} catch (error) {
			run = Promise.reject(error);
		}
		let settled = false;
		const finished = run.then(() => { settled = true; }, () => { settled = true; });
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([run, new Promise<void>((resolve) => { timer = setTimeout(resolve, hold); })]);
		} finally {
			clearTimeout(timer);
			setPulling((current) => (current?.id === id ? null : current));
		}
		if (settled) return;
		// Not awaited: iOS's `refreshable` keeps its own spinner up until this settles.
		track(key, 1);
		void finished.then(() => track(key, -1));
	}, [track]);
	const retry = useCallback(async () => {
		const key = latestScope.current;
		track(key, 1);
		try {
			await latest.current();
		} finally {
			track(key, -1);
		}
	}, [track]);
	return {
		refreshing: pulling?.scope === scope,
		onRefresh,
		retrying: (pending[scope] ?? 0) > 0,
		retry,
	};
}
