import { create } from "zustand";

// Per-session terminal reset/reconnect signals for cloud sessions.
//
// A cloud terminal is otherwise keyed only on the (unchanged) session id, so a
// restore — which re-provisions a FRESH box under the same id but a NEW worker
// epoch — needs an explicit signal or the pane keeps its cached mux factory (and
// stale cursor) and clings to the dead terminal. `bump` provides that:
//
//   - `nonces` bumps the terminal cache key + mux factory key, so the pane
//     rebuilds from scratch (new factory closure, cursor at 0) and re-mints.
//   - `reconnecting` marks the session as coming up on a fresh box. The terminal
//     shows a calm "Connecting…" while true, instead of letting the user type
//     into the previous box's dead terminal.
//   - `baselineEpoch` records the worker epoch AT restore time. The box is only
//     genuinely up once a NEW epoch appears (the fresh worker bootstrapped and
//     created its terminal). Gating on the epoch — not runtimeConnected — is what
//     makes a rapid delete→restore correct: the OLD worker's connection lingers
//     briefly, so runtimeConnected stays true and the pane would otherwise attach
//     to the old epoch's terminal (shows content, but the old worker is gone, so
//     you cannot type). markConnected clears `reconnecting` the instant the epoch
//     advances past the baseline.
//
// Not persisted — it only matters within a live session while a terminal is
// mounted.
type TerminalResetState = {
	nonces: Record<string, number>;
	reconnecting: Record<string, boolean>;
	baselineEpoch: Record<string, number>;
	/**
	 * Per terminal handle, unlike the session-keyed records above: a write-stall
	 * rebuild must replace the one terminal whose writes keep stalling. That is
	 * the handle it attaches by — a shell carries no session, and a session's
	 * other terminals are not implicated by one of them stalling.
	 */
	stallNonces: Record<string, number>;
	lastStallRebuildAt: Record<string, number>;
	bump: (sessionId: string, currentEpoch: number) => void;
	advanceEpoch: (sessionId: string) => void;
	markConnected: (sessionId: string) => void;
	rebuildForWriteStall: (terminalHandle: string) => boolean;
};

// A write-stall rebuild is the escalation when the attachment's recovery gives
// up twice in a row: the terminal's write queue itself is wedged, and only a
// fresh terminal can draw again. The cooldown lives here, not in the attachment,
// so it also bounds a repeating stall → rebuild → stall loop ACROSS remounts.
// Remounting is expensive (mux re-dial, full replay), so a pane whose stalls
// keep coming is left to the in-place recovery instead of looping.
const STALL_REBUILD_COOLDOWN_MS = 60_000;

export const useTerminalResetStore = create<TerminalResetState>((set) => ({
	nonces: {},
	reconnecting: {},
	baselineEpoch: {},
	stallNonces: {},
	lastStallRebuildAt: {},
	bump: (sessionId, currentEpoch) =>
		set((state) => ({
			nonces: { ...state.nonces, [sessionId]: (state.nonces[sessionId] ?? 0) + 1 },
			reconnecting: { ...state.reconnecting, [sessionId]: true },
			baselineEpoch: { ...state.baselineEpoch, [sessionId]: currentEpoch },
		})),
	// Like `bump`, but WITHOUT the "Connecting" reconnecting signal. Used when the
	// worker epoch advances between two known values on its own (an idle-resume or
	// a silent re-provision the user did not trigger): the pane must rebuild its
	// cache entry and mux (fresh cursor at 0) against the live box, exactly as a
	// restore does, but there is no user action to explain a full-screen reconnect
	// surface, so the normal per-mount connecting cover is enough. The unknown ->
	// first-known transition of a brand-new session is NOT an advance and must not
	// call this (it would remount the just-attached pane and blank it).
	advanceEpoch: (sessionId) =>
		set((state) => ({
			nonces: { ...state.nonces, [sessionId]: (state.nonces[sessionId] ?? 0) + 1 },
		})),
	markConnected: (sessionId) =>
		set((state) =>
			state.reconnecting[sessionId]
				? { reconnecting: { ...state.reconnecting, [sessionId]: false } }
				: state,
		),
	// Escalate a stalled terminal to a full rebuild (same remount as a silent
	// re-provision: fresh mux factory, fresh xterm, replay repaints the pane).
	// Returns false — without touching anything — while the previous rebuild is
	// still inside the cooldown, which is what turns a repeating stall into a
	// stable degraded pane instead of a remount loop.
	rebuildForWriteStall: (terminalHandle) => {
		const now = Date.now();
		const last = useTerminalResetStore.getState().lastStallRebuildAt[terminalHandle] ?? Number.NEGATIVE_INFINITY;
		if (now - last < STALL_REBUILD_COOLDOWN_MS) return false;
		set((state) => ({
			stallNonces: { ...state.stallNonces, [terminalHandle]: (state.stallNonces[terminalHandle] ?? 0) + 1 },
			lastStallRebuildAt: { ...state.lastStallRebuildAt, [terminalHandle]: now },
		}));
		return true;
	},
}));

/**
 * Reads a session's current terminal-reset nonce without a React subscription,
 * for hook-free callers (e.g. deriving a cache key inside a memo). Returns 0
 * when the session has never been reset.
 */
export function terminalResetNonce(sessionId?: string): number {
	if (!sessionId) return 0;
	return useTerminalResetStore.getState().nonces[sessionId] ?? 0;
}

/**
 * Reads a terminal handle's write-stall rebuild nonce without a React
 * subscription, for the same hook-free callers as `terminalResetNonce`.
 */
export function terminalStallNonce(terminalHandle?: string): number {
	if (!terminalHandle) return 0;
	return useTerminalResetStore.getState().stallNonces[terminalHandle] ?? 0;
}
