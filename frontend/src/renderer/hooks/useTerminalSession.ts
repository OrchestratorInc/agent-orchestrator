// Terminal Attachment (see CONTEXT.md): the live binding between a terminal
// pane and a PTY over the mux. The hook owns the whole attachment lifecycle —
// open ordering, auto-reattach with backoff, error surfacing, and exit
// handling — so the pane component only renders.
//
// The PTY is either an agent session's pane (the default) or a standalone
// shell terminal the user opened by hand (options.shellTerminalHandleId). The
// mux draws no distinction between them, so only the handle's source and the
// session-specific side effects branch below.
//
// Status rule: the frontend never writes a session's display status. On mux
// `exited`/`error` it invalidates the workspaces query and lets the daemon's
// derived status flow back (docs/architecture.md).

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getApiBaseUrl } from "../lib/api-client";
import { consumeFreshTerminalHandle } from "../lib/fresh-terminal-handles";
import { captureRendererEvent } from "../lib/telemetry";
import { LOCAL_ECHO_ENABLED, withLineBufferedLocalInput } from "../lib/terminal-local-echo";
import { createTerminalMux, muxUrlFromApiBase, type TerminalMux, type TerminalOpenedInfo } from "../lib/terminal-mux";
import { useTerminalResetStore } from "../stores/terminal-reset-store";
import { sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { shellTerminalsQueryKey } from "./useShellTerminals";
import { recordDirectWorkerInteraction } from "../lib/session-management-telemetry";

/**
 * The slice of xterm's Terminal the attachment needs. Structural, so tests can
 * drive the hook with a tiny fake instead of a real xterm + DOM.
 */
export type TerminalUserInputSource = "keyboard" | "paste" | "composition" | "shortcut" | "wheel" | "mouse" | "hover" | "protocol";
export type TerminalWriteSource = "live" | "replay";

export type AttachableTerminal = {
	cols: number;
	rows: number;
	/**
	 * False until cols/rows come from measuring the terminal's laid-out slot.
	 * Before that they are xterm's constructor default, which must never be
	 * claimed as the PTY's size: a shell started at it lays out its first prompt
	 * for the wrong width.
	 */
	hasMeasuredGrid: boolean;
	/**
	 * `done` fires once this exact chunk has been parsed into the buffer (xterm's
	 * own write callback). The attachment uses it to reveal the pane at the
	 * replay's final scroll position instead of guessing with a timer.
	 */
	write: (data: Uint8Array, done?: () => void, source?: TerminalWriteSource) => void;
	writeln: (line: string) => void;
	/**
	 * Drop stranded replay-side write accounting after a recovery. The renderer
	 * counter raised by replay-source writes is zeroed, so output gating (colour
	 * replies, clipboard writes) resumes even when a stalled write's callback
	 * never arrives. Writes dispatched afterwards re-raise it normally with
	 * their own source, keeping replies to recovered history blocked while it
	 * parses.
	 */
	abandonReplayWrites: () => void;
	/** Move xterm's logical viewport and DOM scrollbar to the latest output. */
	showLatestOutput: () => void;
	/**
	 * Fit a retained terminal and move it to the latest output while its
	 * container is still non-visible. Resolves only after xterm has rendered the
	 * bottom viewport and crossed a paint boundary, so the owner can reveal
	 * without exposing an intermediate row.
	 */
	prepareForActivation: () => Promise<void>;
	/**
	 * Restore the caret after the owner re-activates a retained terminal (tab
	 * switch back to this pane). Must stay guarded: it may not steal focus from
	 * dialogs or other controls that legitimately hold it.
	 */
	requestActivationFocus: () => void;
	/** Tell Cursor Agent the live light/dark scheme (private 997 notification). */
	notifyCursorColorScheme: () => void;
	/** Send an explicit UI action through the same guarded path as user input. */
	sendUserInput: (data: string, source?: TerminalUserInputSource) => boolean;
	onUserInput: (listener: (data: string, source: TerminalUserInputSource) => boolean | void) => { dispose: () => void };
	onResize: (listener: (size: { cols: number; rows: number }) => void) => { dispose: () => void };
};

export type TerminalSessionState =
	| "idle" // nothing attached (no session, or detached)
	| "connecting" // first attach in flight
	| "attached" // server acked the open
	| "reattaching" // socket dropped; waiting on backoff or daemon readiness
	| "exited" // PTY process ended; terminal kept for scrollback
	| "error"; // server reported a pane error; no automatic retry

export type UseTerminalSessionOptions = {
	/** Gates auto-reattach: when false, a dropped socket waits instead of retrying. */
	daemonReady: boolean;
	/** Refuse user bytes without detaching while a controller handoff owns input. */
	inputDisabled?: boolean;
	/** Coalesce and cover the initial replay. Disable for non-retained reviewer panes. */
	coverInitialReplay?: boolean;
	/** Keep the initial cover up until the terminal emits its first bytes. */
	waitForInitialOutput?: boolean;
	/**
	 * False while a retained terminal is parked off screen. Output and transport
	 * recovery continue, but hidden panes cannot send user input or PTY resizes.
	 */
	isVisible?: boolean;
	/** Test seam: build the mux client. Defaults to a fresh socket against the current API base. */
	createMux?: () => TerminalMux;
	/** Contextual terminal-close text for an intentionally short-lived pane. */
	exitNotice?: string;
	/**
	 * Attach to a standalone shell terminal (POST /api/v1/shell-terminals)
	 * instead of a session's pane. When set it wins over `session`, which
	 * callers pass as undefined for shell panes.
	 *
	 * The mux needs no distinction between the two: it treats the id it is
	 * given as an opaque runtime handle either way. Everything downstream of
	 * `handle` in this hook is therefore shared verbatim; only the handle's
	 * source and the session-specific side effects differ.
	 */
	shellTerminalHandleId?: string;
};

const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 8_000;
// Flat retry while a cloud session has never attached: the control plane
// answers the terminal-ticket mint with a cheap 409 until the sandbox worker
// connects, so this is a poll for readiness, not a reconnect storm.
// Exponential backoff here only adds dead seconds between "worker ready" and
// "terminal attached" (a worker ready at 17s would wait for the 23s attempt).
const CLOUD_CONNECT_RETRY_MS = 1_000;
// While the worker is still starting (mint 409, "waiting"), poll faster for the
// first seconds of a cold start: the agent terminal typically appears within a
// few seconds, and a 1s poll leaves up to a second between "terminal exists"
// and "terminal attached". A 409 costs the control plane a few milliseconds.
// Past the window, or for a genuine socket failure (which counts toward the
// connect breaker below), the flat 1s poll applies unchanged.
const CLOUD_STARTUP_RETRY_MS = 250;
const CLOUD_STARTUP_WINDOW_MS = 15_000;
// Stop retrying and surface a real error after this many consecutive genuine
// socket failures for a cloud session that has never successfully attached.
// Only post-mint socket failures count; "worker still provisioning" (mint 409,
// reported by the mux as "waiting") never trips this, so a slow cold start does
// not false-fire a "check your firewall" error. ~8 socket failures ≈ 8s.
const CLOUD_CONNECT_MAX_FAILURES = 8;
// Local daemon panes only: the daemon runs a liveness probe and spawns the
// runtime client between mux.open() and the pane opening, so a stalled spawn
// must recover. A CLOUD pane gets NO client open timeout — readiness is
// server-driven: the CP holds the socket in "starting" until the terminal opens
// or its own 20s ready deadline closes the socket, which the client already
// handles as onConnectionChange("closed") -> scheduleReattach. A client-side
// cloud open timeout only manufactured reconnect storms (the 3s/30s band-aids).
const OPEN_TIMEOUT_MS = 3_000;
// Initial-replay gate. On attach the runtime replays the pane's state, and the
// daemon pumps it in 32KB reads (attachment.go copyOut) — so the renderer gets
// N WebSocket frames, N `write()` calls, and N separate event-loop turns. xterm
// parses each write atomically but the browser paints BETWEEN turns, so every
// frame boundary is a painted, further-scrolled state: the terminal visibly
// walks from mid-session down to the tail. Measured on a 1000-line replay: 25
// frames at 16ms spacing paint 25 distinct scroll positions; the same bytes as
// ONE write paint exactly 1, for ~2ms of parse.
//
// The first burst is buffered, joined in wire order, then parsed in bounded
// batches behind one cover. QUIET_MS or CAP_MS ends that coalesced phase; xterm
// then consumes late tail frames in order behind the same cover. The tail
// quiet/cap below decides when to reveal at the bottom.
// A promised `replay-end` replaces both quiet windows; the caps stay.
const REPLAY_QUIET_MS = 60;
const REPLAY_CAP_MS = 750;
// After the coalesced replay batches land, keep the cover up while late replay
// frames stream into xterm. This removes the visible first-open walk without
// retaining another large duplicate replay buffer. A second cap bounds the
// cover for an agent that is already producing live output continuously.
const REPLAY_TAIL_QUIET_MS = 180;
const REPLAY_TAIL_CAP_MS = 750;
// Byte ceiling on the buffered burst. Attaching to a pane that is actively
// streaming (an agent mid-run) means every frame restarts the quiet window, so
// the time bounds alone would hold the entire burst. The byte cap limits the
// duplicate JS buffer; the write-batch cap below separately limits each xterm
// parser task. Real replays are far below this; only a pathological stream trips
// it, and tripping it ends only the coalesced phase: later bytes still render
// behind the cover until the tail settles.
export const REPLAY_MAX_BYTES = 1024 * 1024;
// A replay below the byte ceiling can still be large enough to monopolize the
// renderer in one xterm parser task. Feed it in bounded writes behind the same
// cover and yield between them; the user still sees one final reveal while
// fullscreen/window input remains responsive.
export const REPLAY_WRITE_BATCH_BYTES = 256 * 1024;
// Deadline on outstanding write accounting. Every decrement of
// pendingReplayWrites lives inside a write callback, so a callback that never
// arrives — a renderer addon that swallows it, a throw on the way in — leaves
// the counter positive forever. That is not a cosmetic stall: while it is
// positive every later PTY frame queues instead of reaching xterm and the
// cover never lifts, so a healthy session shows a dead pane. Recover silently
// rather than surfacing an error; the cost of a false trip is one imperfect
// redraw, and the cost of no deadline is the black pane.
export const REPLAY_WRITE_DEADLINE_MS = 2_000;
// Cover-only grace on the first replay byte. A pane that has produced NOTHING
// has no walk to hide, so holding the cover to the cap just shows a blank
// overlay — and past the pane's label delay (REPLAY_COVER_LABEL_MS in
// TerminalPane.tsx) a "Loading latest output…" label with nothing to load.
// Uncovering on this timer keeps that window short.
//
// It lifts the cover WITHOUT ending the gate: flushing here instead would clear
// `replayBuffering`, and a replay that then arrives late would go to xterm frame
// by frame — the exact walk this gate removes, with no cover left over it. So
// the burst stays coalesced either way and a late one lands as a single paint.
// Longer than the quiet window on purpose: `opened` fires from setPTY before
// copyOut, so the first byte is imminent but not instant, and a value near
// QUIET_MS would uncover panes that were about to draw.
const REPLAY_FIRST_BYTE_MS = 250;

function defaultCreateMux(): TerminalMux {
	// Resolved per connect, not per hook: a daemon restart can change the port.
	return createTerminalMux(muxUrlFromApiBase(getApiBaseUrl()));
}

export function useTerminalSession(session: WorkspaceSession | undefined, options: UseTerminalSessionOptions) {
	const queryClient = useQueryClient();
	const [state, setState] = useState<TerminalSessionState>("idle");
	const [error, setError] = useState<string | undefined>(undefined);
	// False only while the initial replay is being buffered — the pane keeps a
	// cover over xterm until the burst has been written and parsed.
	const [replaySettled, setReplaySettled] = useState(true);
	// True once this attachment has opened at least once. Lets the pane show a
	// calm "Connecting…" during the first connect (e.g. a cloud sandbox worker
	// still checking in) and reserve "disconnected — reattaching" for a genuine
	// mid-session drop.
	const [hasAttached, setHasAttached] = useState(false);

	const sessionRef = useRef(session);
	sessionRef.current = session;
	const previousSessionActiveRef = useRef(session ? sessionIsActive(session) : false);
	const previousActivityStateRef = useRef(session?.activity?.state);
	const optionsRef = useRef(options);
	optionsRef.current = options;
	const stateRef = useRef<TerminalSessionState>(state);
	const connectRef = useRef<() => void>(() => undefined);

	const runtime = useRef({
		terminal: null as AttachableTerminal | null,
		mux: null as TerminalMux | null,
		handle: null as string | null,
		disposers: [] as Array<() => void>,
		retryTimer: null as ReturnType<typeof setTimeout> | null,
		openTimer: null as ReturnType<typeof setTimeout> | null,
		// Last positive grid claimed by this attachment. This is deliberately
		// separate from xterm's local grid: hidden fits must not resize the PTY, and
		// repeated identical visible fits must not manufacture another SIGWINCH.
		lastPublishedGrid: null as { cols: number; rows: number } | null,
		attempts: 0,
		generation: 0,
		inputReady: false,
		// Mirrors the hasAttached state for callbacks: false until this
		// attachment's first successful open, which switches the cloud pane's
		// flat readiness polling over to exponential reconnect backoff.
		hasAttachedOnce: false,
		// Consecutive genuine socket failures before the first successful attach.
		// Reset on a real open and on a fresh attach; provisioning waits do not
		// touch it. Trips the connect-failure circuit breaker at the cap.
		cloudConnectFailures: 0,
		// When this attachment began; bounds the fast startup poll.
		connectStartedAt: 0,
		detached: true,
		// True only after this attachment opens parked at 0×0. The next visible
		// activation must promote it back to a positive primary grid.
		needsVisibleSizeSync: false,
		// Initial-replay gate, reset per connect (see REPLAY_QUIET_MS).
		replayBuffering: false,
		replayChunks: [] as Uint8Array[],
		replayBytes: 0,
		replayQuietTimer: null as ReturnType<typeof setTimeout> | null,
		replayCapTimer: null as ReturnType<typeof setTimeout> | null,
		// Uncovers a pane that never produced a first byte; see
		// REPLAY_FIRST_BYTE_MS. Does not end the gate, so it is not a flush timer.
		replayFirstByteTimer: null as ReturnType<typeof setTimeout> | null,
		replayTailQuietTimer: null as ReturnType<typeof setTimeout> | null,
		replayTailCapTimer: null as ReturnType<typeof setTimeout> | null,
		replayTailPending: false,
		queuedProtocolInputs: [] as string[],
		// The current attachment's flush, published so teardown can land buffered
		// bytes instead of discarding them (the closure lives inside connect).
		flushReplay: null as ((preserveBeforeTeardown?: boolean) => void) | null,
	});

	const transition = useCallback((next: TerminalSessionState) => {
		stateRef.current = next;
		setState(next);
	}, []);

	const invalidateWorkspaces = useCallback(() => {
		// A standalone shell has no session row behind it, so its exit carries no
		// news for the session board. Refetching every workspace on `exit` would
		// be pure churn — the shell terminal list owns that pane's fate instead.
		// The list drops a shell whose process has exited, so refetching it closes
		// the tab (and collapses a split it was in), as closing a terminal app's
		// tab on `exit` does.
		if (optionsRef.current.shellTerminalHandleId) {
			void queryClient.invalidateQueries({ queryKey: shellTerminalsQueryKey });
			void queryClient.invalidateQueries({ queryKey: ["remote-shell-terminals"] });
			return;
		}
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(sessionRef.current?.hostId) });
	}, [queryClient]);

	const clearReplayTimers = useCallback(() => {
		const r = runtime.current;
		if (r.replayQuietTimer) {
			clearTimeout(r.replayQuietTimer);
			r.replayQuietTimer = null;
		}
		if (r.replayCapTimer) {
			clearTimeout(r.replayCapTimer);
			r.replayCapTimer = null;
		}
		if (r.replayFirstByteTimer) {
			clearTimeout(r.replayFirstByteTimer);
			r.replayFirstByteTimer = null;
		}
		if (r.replayTailQuietTimer) {
			clearTimeout(r.replayTailQuietTimer);
			r.replayTailQuietTimer = null;
		}
		if (r.replayTailCapTimer) {
			clearTimeout(r.replayTailCapTimer);
			r.replayTailCapTimer = null;
		}
	}, []);

	const teardownMux = useCallback(() => {
		const r = runtime.current;
		// Land anything still buffered before the attachment goes away. Dropping
		// it would lose output that had already arrived. No-ops when the gate is
		// closed or already superseded.
		r.flushReplay?.(true);
		r.flushReplay = null;
		clearReplayTimers();
		r.replayBuffering = false;
		r.replayChunks = [];
		r.replayBytes = 0;
		r.replayTailPending = false;
		r.queuedProtocolInputs = [];
		r.lastPublishedGrid = null;
		// Nothing is buffering any more, so nothing should stay covered. connect()
		// re-arms the gate immediately after calling this, in the same tick, so
		// the reveal here never flashes. Without it, a teardown that does not
		// reconnect (open timeout while the daemon is down) strands the pane
		// behind the cover — the cap no longer covers that case now it is armed
		// from `opened` rather than from connect().
		setReplaySettled(true);
		if (r.retryTimer) {
			clearTimeout(r.retryTimer);
			r.retryTimer = null;
		}
		if (r.openTimer) {
			clearTimeout(r.openTimer);
			r.openTimer = null;
		}
		r.inputReady = false;
		if (r.mux && r.handle) {
			r.mux.close(r.handle);
		}
		r.disposers.forEach((dispose) => dispose());
		r.disposers = [];
		r.mux?.dispose();
		r.mux = null;
	}, [clearReplayTimers]);

	const isCurrentAttachment = useCallback((generation: number, handle: string, mux: TerminalMux) => {
		const r = runtime.current;
		return !r.detached && r.generation === generation && r.handle === handle && r.mux === mux;
	}, []);

	const clearOpenTimer = useCallback((generation: number) => {
		const r = runtime.current;
		if (r.generation !== generation || !r.openTimer) return;
		clearTimeout(r.openTimer);
		r.openTimer = null;
	}, []);

	const scheduleReattach = useCallback((countAsCloudFailure = false) => {
		const r = runtime.current;
		if (r.detached || !r.terminal || !r.handle) {
			return;
		}
		// A socket dropping after the PTY ended (or errored) changes nothing.
		if (stateRef.current === "exited" || stateRef.current === "error") {
			return;
		}
		transition("reattaching");
		// Not ready → no timer; the daemonReady effect reconnects when it flips.
		// A cloud pane targets its sandbox worker, not the local daemon, so it
		// keeps retrying on its own backoff regardless of local daemon state.
		if (!optionsRef.current.daemonReady && !sessionRef.current?.cloud) {
			return;
		}
		if (r.retryTimer) {
			return;
		}
		// Count only genuine post-mint socket failures for a cloud pane that has
		// never attached. A "worker still provisioning" wait (mint 409) reaches
		// here with countAsCloudFailure=false and must not accrue, so a slow cold
		// start never false-fires the breaker. After CLOUD_CONNECT_MAX_FAILURES
		// real socket failures we know it is a proxy/firewall/CSP block, not a
		// transient, so we stop the loop and surface a real error.
		if (countAsCloudFailure && !r.hasAttachedOnce && sessionRef.current?.cloud) {
			r.cloudConnectFailures += 1;
			if (r.cloudConnectFailures >= CLOUD_CONNECT_MAX_FAILURES) {
				setError(
					"Terminal ticket issued but the WebSocket cannot connect. " +
						"Check proxy, firewall, or CSP settings.",
				);
				transition("error");
				return;
			}
		}
		// First connect of a cloud pane = polling for sandbox readiness; keep it
		// flat (see CLOUD_CONNECT_RETRY_MS). After a real attachment, drops back
		// to exponential backoff like every other reconnect.
		const cloudStartup = !r.hasAttachedOnce && sessionRef.current?.cloud;
		const delay = !cloudStartup
			? Math.min(RETRY_BASE_MS * 2 ** r.attempts, RETRY_MAX_MS)
			: !countAsCloudFailure && Date.now() - r.connectStartedAt < CLOUD_STARTUP_WINDOW_MS
				? CLOUD_STARTUP_RETRY_MS
				: CLOUD_CONNECT_RETRY_MS;
		r.attempts += 1;
		r.retryTimer = setTimeout(() => {
			r.retryTimer = null;
			connectRef.current();
		}, delay);
	}, [transition]);

	const connect = useCallback(() => {
		const r = runtime.current;
		const { terminal, handle } = r;
		if (!terminal || !handle || r.detached) {
			return;
		}
		// Flush the outgoing attachment BEFORE bumping the generation: past that
		// point its own guard rejects the flush and its buffered bytes are lost.
		r.flushReplay?.(true);
		const generation = r.generation + 1;
		r.generation = generation;
		r.inputReady = false;
		teardownMux();

		const baseMux = (optionsRef.current.createMux ?? defaultCreateMux)();
		// Cloud panes ride a real network round trip per keystroke, so wrap their
		// mux with line-buffered local input (see lib/terminal-local-echo.ts): typed
		// characters render in xterm immediately, then the complete line is sent
		// once on Enter and reconciled against the server echo.
		// Local panes are loopback PTYs with ~0 latency and stay byte-exact
		// untouched. Shell panes carry no session, so they are never wrapped —
		// today the renderer only dials cloud sockets for agent panes anyway.
		// opencode's OpenTUI repaints the whole screen on every keystroke and polls
		// the terminal color-scheme protocol (CSI ? 996/997 n) every frame, whose
		// replies ride the same input path. That fights the line-buffered
		// prediction/rollback (tuned for codex/claude), corrupting the input line
		// (e.g. a typed prefix followed by a runaway character run). opencode draws
		// its own input authoritatively, so skip local prediction for it — direct,
		// server-authoritative input like a local pane (the pre-#4763 behavior).
		const localEchoSafeHarness = sessionRef.current?.provider !== "opencode";
		const mux =
			LOCAL_ECHO_ENABLED && sessionRef.current?.cloud && localEchoSafeHarness
				? withLineBufferedLocalInput(baseMux, {})
				: baseMux;
		r.mux = mux;

		// Live output: one xterm.write in flight at a time. A burst arrives as many
		// WebSocket messages, and writing each separately costs a parse/render
		// cycle per message. Output arriving while xterm parses the previous write
		// is joined and written as one batch when that write completes, so batches
		// grow with load while an isolated chunk (a keystroke's echo) is written
		// immediately. The backlog lives here, bounded by the daemon's
		// back-pressure, rather than in xterm's own write queue.
		let liveChunks: Uint8Array[] = [];
		let liveBytes = 0;
		let liveWriteInFlight = false;
		// Consecutive write-stall trips without a single callback in between. The
		// first trip is recovered in place (replay) or bounded (live writer); the
		// second means the terminal's write queue itself is wedged — in xterm's
		// WriteBuffer a synchronous parser throw stops the rescheduling loop, so
		// callbacks never fire again and everything written after it piles up
		// unparsed. In-place recovery cannot draw into that queue, so escalate to
		// a full terminal rebuild, which re-replays history on a fresh xterm.
		let writeStallEscalations = 0;
		const noteWriteStall = (what: string) => {
			writeStallEscalations += 1;
			if (writeStallEscalations < 2) return;
			// The store's cooldown bounds a repeating stall → rebuild → stall loop
			// across remounts; inside it this leaves the pane to the in-place
			// recovery (degraded, but drawing and stable). Keyed by the handle
			// this attachment writes to: a shell carries no session, and only
			// the terminal that stalled should be replaced.
			if (useTerminalResetStore.getState().rebuildForWriteStall(handle)) {
				console.warn(`[terminal] write callbacks keep stalling (${what}); rebuilding the terminal pane`);
			}
		};
		const takeLiveBatch = (): Uint8Array | null => {
			if (liveChunks.length === 0) return null;
			let batch = liveChunks[0]!;
			if (liveChunks.length > 1) {
				batch = new Uint8Array(liveBytes);
				let offset = 0;
				for (const chunk of liveChunks) {
					batch.set(chunk, offset);
					offset += chunk.length;
				}
			}
			liveChunks = [];
			liveBytes = 0;
			return batch;
		};
		// The live writer has the same latch the replay writer had: one write in
		// flight, flag cleared only in the callback. A callback that never arrives
		// would strand `liveWriteInFlight` and freeze the pane on the very first
		// post-recovery chunk, so the flag is bounded by the same no-progress
		// deadline: it measures time since the write was dispatched, and tripping
		// it drops the flag and continues with the queued chunks (bounded again).
		let liveWriteDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
		const clearLiveWriteDeadline = () => {
			if (liveWriteDeadlineTimer === null) return;
			clearTimeout(liveWriteDeadlineTimer);
			liveWriteDeadlineTimer = null;
		};
		// Ownership token: only the callback of the most recently dispatched write
		// may touch the deadline or the in-flight flag. After a stall trip the
		// recovery write is already dispatched when the abandoned write's callback
		// lands late — without the token it would cancel the recovery write's
		// deadline and free the in-flight slot while that write is still pending.
		let liveWriteToken = 0;
		const writeLiveBatch = () => {
			const batch = takeLiveBatch();
			if (!batch) return;
			liveWriteInFlight = true;
			const token = ++liveWriteToken;
			clearLiveWriteDeadline();
			liveWriteDeadlineTimer = setTimeout(() => {
				liveWriteDeadlineTimer = null;
				if (!isCurrentAttachment(generation, handle, mux)) return;
				// Any callback from before this trip is now stale. Without the bump,
				// a trip with nothing queued leaves the token unchanged, and the
				// abandoned write's late callback would pass the token check, reset
				// the escalation counter and let an intermittently wedged write
				// stall-recover forever without reaching the second-trip rebuild.
				liveWriteToken++;
				console.warn("[terminal] live write callback did not arrive; abandoning the live writer's latch");
				liveWriteInFlight = false;
				noteWriteStall("live");
				writeLiveBatch();
				// With nothing queued this trip dispatched no write whose callback
				// could report the next stall, and an idle terminal sends none.
				// Probe once: a second unanswered trip reaches the rebuild, whose
				// cooldown then owns the pane, so repeating it would only add a
				// warn per deadline.
				if (!liveWriteInFlight && writeStallEscalations === 1) probeWriteQueue("live");
			}, REPLAY_WRITE_DEADLINE_MS);
			writeToTerminal(batch, () => {
				if (token !== liveWriteToken) return;
				liveWriteInFlight = false;
				clearLiveWriteDeadline();
				writeStallEscalations = 0;
				if (isCurrentAttachment(generation, handle, mux)) writeLiveBatch();
			});
		};
		const writeLiveOutput = (bytes: Uint8Array) => {
			liveChunks.push(bytes);
			liveBytes += bytes.length;
			if (!liveWriteInFlight) writeLiveBatch();
		};
		// Hand any held output to xterm now, in order, ahead of a teardown or a
		// write that must follow it.
		const drainLiveOutput = () => {
			const batch = takeLiveBatch();
			if (batch) writeToTerminal(batch);
		};

		let pendingReplayWrites = 0;
		let replayRevealDeadlineReached = false;
		// "reveal" marks where the replay ended, so the pane reveals before the live backlog drains.
		const postReplayWriteQueue: Array<{ bytes: Uint8Array; source: TerminalWriteSource } | "reveal"> = [];
		let postReplayWriteActive = false;
		let replayBatchBytes: Uint8Array | null = null;
		let replayBatchOffset = 0;
		let replayBatchTimer: ReturnType<typeof setTimeout> | null = null;
		let replayBatchDone: (() => void) | null = null;
		let replayWritesPreserved = false;
		let replayWriteDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
		let replayWritesAbandoned = false;
		// Only a newly created handle can have live initial output. Component
		// mounts, including the first mount after app startup, can replay history.
		const initialWriteSource: TerminalWriteSource = consumeFreshTerminalHandle(handle) ? "live" : "replay";
		// Until a promised `replay-end` arrives every byte is history.
		const boundarySubscribed = typeof mux.onReplayEnd === "function";
		let replayBoundaryPending = false;
		let replayRevealedAtBoundary = false;

		// Every decrement of pendingReplayWrites sits inside a write callback, and
		// each of those callbacks returns early when the attachment has been
		// superseded. Route the counter through these two helpers so no site can
		// raise it without arming the deadline that bounds it.
		// The terminal handle is supplied by the owner, so this hook cannot assume
		// its write is guarded. Absorb a synchronous throw so it cannot unwind
		// through the replay, but leave the callback unspent: a rejected chunk is
		// no progress, and the write's own deadline counts it as a stall exactly
		// like a callback that never arrives. Calling `done` here would let a
		// terminal that rejects every chunk stall-recover forever.
		const writeToTerminal = (bytes: Uint8Array, done?: () => void, source?: TerminalWriteSource) => {
			try {
				terminal.write(bytes, done, source);
			} catch (error) {
				// The chunk is already lost; the warn is the only trace of what threw.
				console.warn("[terminal] write threw before xterm accepted the chunk", error);
			}
		};
		// A stall trip can dispatch nothing that reports on the queue: recovery
		// re-dispatches its history without callbacks, and a live trip with an
		// empty queue writes nothing at all. Only a later live write could report
		// the second stall then, and an idle session — one opened after it
		// finished — never sends one, so the cover would lift on a pane that
		// cannot draw. An empty write still queues behind whatever is stuck, so
		// its callback says the queue is being parsed, and the same no-progress
		// deadline says it is not, which is the second consecutive stall.
		let probeWriteDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
		const probeWriteQueue = (what: string) => {
			if (probeWriteDeadlineTimer !== null) clearTimeout(probeWriteDeadlineTimer);
			const deadline = setTimeout(() => {
				probeWriteDeadlineTimer = null;
				if (replayWritesPreserved || !isCurrentAttachment(generation, handle, mux)) return;
				console.warn(`[terminal] the write queue stopped parsing after a stall (${what})`);
				noteWriteStall(what);
			}, REPLAY_WRITE_DEADLINE_MS);
			probeWriteDeadlineTimer = deadline;
			writeToTerminal(new Uint8Array(0), () => {
				// Only the probe that still owns its deadline settles it. One whose
				// deadline already fired was counted as a stall, not as progress.
				if (probeWriteDeadlineTimer !== deadline) return;
				clearTimeout(deadline);
				probeWriteDeadlineTimer = null;
				writeStallEscalations = 0;
			});
		};
		const clearReplayWriteDeadline = () => {
			if (replayWriteDeadlineTimer === null) return;
			clearTimeout(replayWriteDeadlineTimer);
			replayWriteDeadlineTimer = null;
		};
		// Clear and re-arm the stall bound. It measures time since the last write
		// made progress, not the replay's total age: a healthy 1 MiB scrollback
		// on a cold machine takes longer than the bound end to end, and recovery
		// would cut it short for no reason.
		const armReplayWriteDeadline = () => {
			clearReplayWriteDeadline();
			replayWriteDeadlineTimer = setTimeout(
				() => abandonStalledReplayWrites(),
				REPLAY_WRITE_DEADLINE_MS,
			);
		};
		const beginReplayWrite = () => {
			pendingReplayWrites += 1;
			if (replayWriteDeadlineTimer === null) armReplayWriteDeadline();
		};
		const endReplayWrite = () => {
			pendingReplayWrites = Math.max(0, pendingReplayWrites - 1);
			if (pendingReplayWrites === 0) clearReplayWriteDeadline();
		};

		// Reveal only after xterm has parsed the coalesced replay and any late tail
		// frames have gone quiet. The tail itself streams straight into xterm behind
		// the cover, avoiding an unbounded duplicate replay buffer.
		const revealReplayTail = () => {
			if (!r.replayTailPending || !isCurrentAttachment(generation, handle, mux)) return;
			if (r.replayTailQuietTimer) {
				clearTimeout(r.replayTailQuietTimer);
				r.replayTailQuietTimer = null;
			}
			if (r.replayTailCapTimer) {
				clearTimeout(r.replayTailCapTimer);
				r.replayTailCapTimer = null;
			}
			if (pendingReplayWrites > 0) {
				replayRevealDeadlineReached = true;
				return;
			}
			r.replayTailPending = false;
			replayRevealDeadlineReached = false;
			terminal.showLatestOutput();
			setReplaySettled(true);
		};
		const scheduleReplayTailReveal = () => {
			if (!r.replayTailPending || !isCurrentAttachment(generation, handle, mux)) return;
			if (pendingReplayWrites > 0) return;
			if (replayRevealDeadlineReached) {
				revealReplayTail();
				return;
			}
			// A pause in promised history is not its end.
			if (replayBoundaryPending) return;
			if (r.replayTailQuietTimer) clearTimeout(r.replayTailQuietTimer);
			r.replayTailQuietTimer = setTimeout(revealReplayTail, REPLAY_TAIL_QUIET_MS);
		};
		const holdReplayTail = () => {
			r.replayTailPending = true;
			if (!r.replayTailCapTimer) {
				r.replayTailCapTimer = setTimeout(revealReplayTail, REPLAY_TAIL_CAP_MS);
			}
		};
		// The mux does not distinguish historical bytes from fresh PTY output, so
		// the handle's creation state classifies the entire covered burst.
		const writeReplayBatches = (bytes: Uint8Array, done: () => void) => {
			replayBatchBytes = bytes;
			replayBatchOffset = 0;
			replayBatchDone = done;
			const writeNext = () => {
				replayBatchTimer = null;
				if (replayWritesPreserved || replayWritesAbandoned) return;
				if (!isCurrentAttachment(generation, handle, mux)) return;
				const current = replayBatchBytes;
				if (!current) return;
				const end = Math.min(current.length, replayBatchOffset + REPLAY_WRITE_BATCH_BYTES);
				const batch = current.subarray(replayBatchOffset, end);
				replayBatchOffset = end;
				writeToTerminal(batch, () => {
					if (replayWritesPreserved || replayWritesAbandoned) return;
					if (!isCurrentAttachment(generation, handle, mux)) return;
					// A parsed batch is progress: the deadline restarts from here, so
					// it only fires when parsing is genuinely stalled.
					armReplayWriteDeadline();
					writeStallEscalations = 0;
					if (replayBatchOffset >= current.length) {
						const finished = replayBatchDone;
						replayBatchBytes = null;
						replayBatchOffset = 0;
						replayBatchDone = null;
						finished?.();
						return;
					}
					replayBatchTimer = setTimeout(writeNext, 0);
				}, initialWriteSource);
			};
			writeNext();
		};
		// The write accounting stalled: a callback never arrived, so the counter
		// would stay positive for the life of the attachment. Give up on the
		// outstanding writes and put the pane back into a working state — drain
		// what is already queued straight into xterm and lift the cover. Recovery
		// is silent: a false trip on a slow machine costs one imperfect redraw,
		// while doing nothing costs the whole pane.
		const abandonStalledReplayWrites = () => {
			clearReplayWriteDeadline();
			if (replayWritesPreserved || !isCurrentAttachment(generation, handle, mux)) return;
			replayWritesAbandoned = true;
			if (replayBatchTimer !== null) {
				clearTimeout(replayBatchTimer);
				replayBatchTimer = null;
			}
			// Drop the stranded renderer-side accounting BEFORE re-dispatching the
			// history: every recovered write below re-raises the renderer counter
			// with its own source, so replies to recovered history stay blocked
			// while it parses and the count lands back at exactly zero.
			terminal.abandonReplayWrites();
			// Whatever the stalled batch never got to is still ours to deliver —
			// and it is still history. Writing it as live would let xterm answer
			// the replay's cursor or colour queries toward the real PTY.
			if (replayBatchBytes && replayBatchOffset < replayBatchBytes.length) {
				writeToTerminal(replayBatchBytes.subarray(replayBatchOffset), undefined, initialWriteSource);
			}
			replayBatchBytes = null;
			replayBatchOffset = 0;
			replayBatchDone = null;
			for (const queued of postReplayWriteQueue) {
				// A queued boundary reveal is superseded: recovery itself lifts the
				// cover below. The entry's own source classification (made at push
				// time via tailWriteSource) decides history vs live.
				if (queued === "reveal") continue;
				writeToTerminal(queued.bytes, undefined, queued.source);
			}
			postReplayWriteQueue.length = 0;
			postReplayWriteActive = false;
			pendingReplayWrites = 0;
			if (r.replayTailQuietTimer) {
				clearTimeout(r.replayTailQuietTimer);
				r.replayTailQuietTimer = null;
			}
			if (r.replayTailCapTimer) {
				clearTimeout(r.replayTailCapTimer);
				r.replayTailCapTimer = null;
			}
			r.replayTailPending = false;
			replayRevealDeadlineReached = false;
			terminal.showLatestOutput();
			setReplaySettled(true);
			// The first stall: recovered in place, nothing rebuilt yet. The writes
			// above carry no callback, so none of them can report a second one.
			// The probe after them can.
			noteWriteStall("replay");
			probeWriteQueue("recovery");
		};

		const preservePendingReplayWrites = () => {
			if (replayWritesPreserved) return;
			replayWritesPreserved = true;
			if (replayBatchTimer !== null) {
				clearTimeout(replayBatchTimer);
				replayBatchTimer = null;
			}
			if (replayBatchBytes && replayBatchOffset < replayBatchBytes.length) {
				// The current batch is already in xterm's queue. Queue the remainder in
				// one call before dispose so it cannot be overtaken or discarded.
				writeToTerminal(replayBatchBytes.subarray(replayBatchOffset), undefined, initialWriteSource);
			}
			replayBatchBytes = null;
			replayBatchOffset = 0;
			replayBatchDone = null;
			for (const queued of postReplayWriteQueue) {
				// Teardown keeps the wire order and the history classification;
				// a boundary reveal is moot once the pane is going away.
				if (queued !== "reveal") writeToTerminal(queued.bytes, undefined, initialWriteSource);
			}
			postReplayWriteQueue.length = 0;
			postReplayWriteActive = false;
			pendingReplayWrites = 0;
			r.replayTailPending = false;
			terminal.showLatestOutput();
			setReplaySettled(true);
		};
		const settleAfterReplayWrites = () => {
			if (pendingReplayWrites > 0 || postReplayWriteActive || postReplayWriteQueue.length > 0) return;
			// Revealed at the boundary already: no second jump to the bottom.
			if (replayRevealedAtBoundary) return;
			if (r.replayTailPending) {
				scheduleReplayTailReveal();
				return;
			}
			terminal.showLatestOutput();
			setReplaySettled(true);
		};
		const revealAtBoundary = () => {
			if (replayRevealedAtBoundary || !isCurrentAttachment(generation, handle, mux)) return;
			replayRevealedAtBoundary = true;
			if (r.replayTailQuietTimer) {
				clearTimeout(r.replayTailQuietTimer);
				r.replayTailQuietTimer = null;
			}
			if (r.replayTailCapTimer) {
				clearTimeout(r.replayTailCapTimer);
				r.replayTailCapTimer = null;
			}
			r.replayTailPending = false;
			replayRevealDeadlineReached = false;
			terminal.showLatestOutput();
			setReplaySettled(true);
		};
		// Frames after the replay went quiet are the agent's live output, so a colour
		// query in them is answered. Only a replay cut short by its size cap leaves
		// history in the tail.
		let tailHoldsHistory = false;
		const tailWriteSource = (): TerminalWriteSource =>
			tailHoldsHistory || replayBoundaryPending ? initialWriteSource : "live";
		const drainPostReplayWrites = () => {
			if (!isCurrentAttachment(generation, handle, mux)) return;
			if (pendingReplayWrites > 0 || postReplayWriteActive) return;
			const next = postReplayWriteQueue.shift();
			if (!next) {
				settleAfterReplayWrites();
				return;
			}
			if (next === "reveal") {
				revealAtBoundary();
				drainPostReplayWrites();
				return;
			}
			postReplayWriteActive = true;
			beginReplayWrite();
			writeToTerminal(next.bytes, () => {
				if (replayWritesPreserved || replayWritesAbandoned) return;
				if (!isCurrentAttachment(generation, handle, mux)) return;
				postReplayWriteActive = false;
				endReplayWrite();
				writeStallEscalations = 0;
				drainPostReplayWrites();
			}, next.source);
		};
		const onReplayBoundary = () => {
			if (!isCurrentAttachment(generation, handle, mux) || !replayBoundaryPending) return;
			replayBoundaryPending = false;
			tailHoldsHistory = false;
			if (r.replayBuffering) {
				// A pane waiting for its first output keeps waiting through an empty replay.
				if (r.replayChunks.length === 0 && optionsRef.current.waitForInitialOutput) return;
				// Queued before the flush so its write drains into the mark, even if it completes synchronously.
				if (r.replayChunks.length > 0) postReplayWriteQueue.push("reveal");
				flushReplay();
				return;
			}
			// A cap already ended the coalesced phase; reveal after the queued history.
			if (!r.replayTailPending) return;
			postReplayWriteQueue.push("reveal");
			drainPostReplayWrites();
		};

		// End the buffered part of the initial replay: concatenate what arrived so
		// far and feed it through bounded writes. Bytes arriving during those yields
		// queue behind the replay so ANSI/VT commands remain in exact wire order.
		// Normal quiet/cap flushes keep the cover for the tail. Explicit input settles
		// after the ordered queue drains; teardown synchronously submits any remainder
		// to xterm before releasing the attachment.
		//
		// Safe to call from anywhere — a second call is a no-op, and a call from
		// a superseded attachment is dropped.
		const flushReplay = (holdTail = false, preserveBeforeTeardown = false) => {
			if (!r.replayBuffering) {
				if (preserveBeforeTeardown) preservePendingReplayWrites();
				return;
			}
			if (!isCurrentAttachment(generation, handle, mux)) return;
			r.replayBuffering = false;
			clearReplayTimers();
			if (holdTail) holdReplayTail();

			const chunks = r.replayChunks;
			r.replayChunks = [];
			r.replayBytes = 0;

			if (chunks.length === 0) {
				// Nothing buffered, so there is nothing to reveal at a settled
				// position — just make sure the cover is off. Reaching here means an
				// exit, error, dead socket or the cap; a pane that is merely slow to
				// draw was already uncovered by REPLAY_FIRST_BYTE_MS without ending
				// the gate.
				if (holdTail) scheduleReplayTailReveal();
				else setReplaySettled(true);
				return;
			}

			let total = 0;
			for (const chunk of chunks) total += chunk.length;
			const replay = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				replay.set(chunk, offset);
				offset += chunk.length;
			}
			if (preserveBeforeTeardown) {
				writeToTerminal(replay, undefined, initialWriteSource);
				preservePendingReplayWrites();
				return;
			}
			beginReplayWrite();
			writeReplayBatches(replay, () => {
				if (replayWritesAbandoned) return;
				if (!isCurrentAttachment(generation, handle, mux)) return;
				endReplayWrite();
				drainPostReplayWrites();
			});
		};
		r.flushReplay = (preserveBeforeTeardown = false) =>
			flushReplay(false, preserveBeforeTeardown);

		r.disposers.push(
			mux.onData(handle, (bytes) => {
				if (!isCurrentAttachment(generation, handle, mux)) return;
				if (r.replayBuffering) {
					r.replayChunks.push(bytes);
					r.replayBytes += bytes.length;
					// A stream that never idles would restart the quiet window forever
					// and grow the buffer without bound; flush on size instead.
					if (r.replayBytes >= REPLAY_MAX_BYTES) {
						tailHoldsHistory = initialWriteSource === "replay";
						flushReplay(true);
						return;
					}
					// The boundary, not a pause, ends a promised replay.
					if (replayBoundaryPending) return;
					// Each frame restarts the quiet window: the burst is over only
					// once the stream actually goes idle.
					if (r.replayQuietTimer) clearTimeout(r.replayQuietTimer);
					r.replayQuietTimer = setTimeout(() => flushReplay(true), REPLAY_QUIET_MS);
					return;
				}
				if (pendingReplayWrites > 0 || postReplayWriteActive || r.replayTailPending) {
					// Preserve wire order while the bounded initial replay is yielding,
					// and do not let a previous quiet deadline reveal before this newer
					// chunk has been parsed by xterm.
					if (r.replayTailQuietTimer) {
						clearTimeout(r.replayTailQuietTimer);
						r.replayTailQuietTimer = null;
					}
					drainLiveOutput();
					postReplayWriteQueue.push({ bytes, source: tailWriteSource() });
					drainPostReplayWrites();
					return;
				}
				writeLiveOutput(bytes);
			}),
			drainLiveOutput,
			mux.onOpened(handle, (info?: TerminalOpenedInfo) => {
				if (!isCurrentAttachment(generation, handle, mux)) return;
				clearOpenTimer(generation);
				if (info?.replayBoundary && boundarySubscribed && r.replayBuffering) replayBoundaryPending = true;
				r.inputReady = true;
				r.attempts = 0;
				r.cloudConnectFailures = 0;
				r.hasAttachedOnce = true;
				setError(undefined);
				setHasAttached(true);
				transition("attached");
				terminal.notifyCursorColorScheme();
				flushQueuedProtocolInputs();
				// Bound the gate from here: the daemon fires onOpen from setPTY and
				// starts copyOut immediately after, so the replay is imminent and
				// the cap now measures the burst rather than the connect handshake.
				if (r.replayBuffering && !optionsRef.current.waitForInitialOutput && !r.replayCapTimer) {
					r.replayCapTimer = setTimeout(() => flushReplay(true), REPLAY_CAP_MS);
				}
				// Same anchor, different job: local panes may uncover when there is
				// nothing to replay (see REPLAY_FIRST_BYTE_MS). Cloud agent panes
				// deliberately wait for their first real TUI bytes: showing xterm
				// after the worker attaches but before Codex draws created a second
				// blank screen between “Connecting…” and the agent UI.
				if (r.replayBuffering && !optionsRef.current.waitForInitialOutput && !r.replayFirstByteTimer) {
					r.replayFirstByteTimer = setTimeout(() => {
						r.replayFirstByteTimer = null;
						if (!isCurrentAttachment(generation, handle, mux)) return;
						// Bytes arrived, or the burst already flushed: the flush owns
						// the reveal in both cases, at the settled scroll position.
						if (!r.replayBuffering || r.replayChunks.length > 0) return;
						setReplaySettled(true);
					}, REPLAY_FIRST_BYTE_MS);
				}
			}),
			mux.onExit(handle, () => {
				if (!isCurrentAttachment(generation, handle, mux)) return;
				clearOpenTimer(generation);
				r.inputReady = false;
				// Land whatever was buffered before the notice, and lift the cover:
				// a pane that exits mid-replay must never be left behind it.
				flushReplay(false, true);
				terminal.writeln(optionsRef.current.exitNotice ?? "\r\n\x1b[2m[process exited]\x1b[0m");
				transition("exited");
				// Preserve xterm scrollback, but release the attachment: an exited
				// pane has no reason to keep a WebSocket/client writer alive.
				teardownMux();
				invalidateWorkspaces();
			}),
			mux.onError(handle, (message) => {
				if (!isCurrentAttachment(generation, handle, mux)) return;
				clearOpenTimer(generation);
				r.inputReady = false;
				flushReplay(false, true);
				terminal.writeln(`\r\n\x1b[2m[terminal error] ${message}\x1b[0m`);
				setError(message);
				transition("error");
				// Pane errors are terminal for this attachment. Keep the renderer
				// and its error text inspectable while disposing the failed socket;
				// an explicit session restore can create a fresh attachment later.
				teardownMux();
				void captureRendererEvent("ao.terminals.attach_failed", { reason: "pane_error" });
				invalidateWorkspaces();
			}),
			mux.onConnectionChange((connectionState) => {
				if (!isCurrentAttachment(generation, handle, mux)) return;
				// "closed" = a genuine socket failure (ticket minted but the
				// WebSocket dropped or never opened); "waiting" = the worker is
				// still provisioning (mint 409), which reconnects the same way but
				// must not count against the connect-failure breaker.
				if (connectionState === "closed" || connectionState === "waiting") {
					// End the gate: no replay is coming over a dead socket. This is
					// the ONLY settle path when the socket dies before `opened` —
					// clearOpenTimer below drops the open timeout, and
					// scheduleReattach schedules nothing while the daemon is down,
					// so without this the pane is stranded behind the cover with no
					// timer left to lift it (and stays there for a whole reconnect
					// storm). The cap cannot cover this: it is armed from `opened`.
					flushReplay(false, true);
					clearOpenTimer(generation);
					r.inputReady = false;
					scheduleReattach(connectionState === "closed");
				}
			}),
		);
		if (mux.onReplayEnd) r.disposers.push(mux.onReplayEnd(handle, onReplayBoundary));
		const flushQueuedProtocolInputs = () => {
			if (!isCurrentAttachment(generation, handle, mux) || !r.inputReady) return;
			for (const queued of r.queuedProtocolInputs) {
				mux.sendInput(handle, queued);
			}
			r.queuedProtocolInputs = [];
		};
		const input = terminal.onUserInput((data, source) => {
			if (!isCurrentAttachment(generation, handle, mux)) {
				return false;
			}
			// Protocol replies must bypass visibility and ownership gates so hidden panes stay connected.
			if (source === "protocol") {
				if (!r.inputReady) {
					r.queuedProtocolInputs.push(data);
					return true;
				}
				mux.sendInput(handle, data);
				return true;
			}
			if (!r.inputReady) {
				return false;
			}
			// Agent color-scheme bytes are not human input — forwarding them must not
			// flush the replay gate or reveal the tail (that was the theme-toggle jank).
			if (optionsRef.current.inputDisabled || optionsRef.current.isVisible === false) {
				return false;
			}
			// Pointer movement with no button held, reported to a program that
			// tracks every mouse event. The program needs it, but it is not the user
			// acting on the session: it must not end the replay gate or count as
			// interaction.
			if (source === "hover") {
				mux.sendInput(handle, data);
				return true;
			}
			// Input is accepted from `opened`, which lands before the replay — so a
			// user can type while the gate still holds the burst, and their echo
			// would sit in the buffer behind an opaque cover. Someone typing has
			// stopped caring about a tidy reveal and needs to see the pane now:
			// end the gate immediately.
			if (r.replayBuffering) flushReplay();
			else revealReplayTail();
			if (session) recordDirectWorkerInteraction(session.id, "terminal", session.kind, session.hostId);
			mux.sendInput(handle, data);
			return true;
		});
		// xterm only fires onResize when the grid actually changed. Publish that
		// grid immediately so a separator drag resizes the program while the
		// handle is still moving. The last published grid is checked because a
		// retained activation can report the same grid through several paths.
		const resize = terminal.onResize(({ cols, rows }) => {
			if (!isCurrentAttachment(generation, handle, mux)) return;
			if (optionsRef.current.isVisible === false) return;
			const published = r.lastPublishedGrid;
			if (published?.cols === cols && published.rows === rows) return;
			mux.resize(handle, cols, rows);
			r.lastPublishedGrid = { cols, rows };
		});
		r.disposers.push(
			() => input.dispose(),
			() => resize.dispose(),
		);

		// Open the replay gate before the pane can produce any output. It cannot
		// wait for `opened`: the daemon fires onOpen from setPTY and only then
		// starts copyOut (attachment.go), so `attached` arrives before the first
		// replay byte and would uncover a pane that has not drawn yet.
		// A handle this renderer just created has no history to replay: its first
		// bytes are the program starting up (a new shell's prompt). Covering them
		// only holds a blank pane through the quiet window and reveal fit, so they
		// stream straight into xterm instead.
		const coverInitialReplay = optionsRef.current.coverInitialReplay !== false && initialWriteSource !== "live";
		r.replayBuffering = coverInitialReplay;
		r.replayChunks = [];
		r.replayBytes = 0;
		setReplaySettled(!coverInitialReplay);
		// The cap is armed from `opened`, NOT from here. A slow attach — the
		// daemon runs a liveness probe and spawns the runtime client before the
		// first byte, which is why OPEN_TIMEOUT_MS budgets 3s — would otherwise
		// burn the whole cap on the handshake, flush an empty buffer, and leave
		// `replayBuffering` false for the rest of the attachment. The replay
		// would then land frame-by-frame with the bug fully intact, behind a
		// pointless blank cover. `opened` fires from setPTY immediately before
		// copyOut, so anchoring there means the cap only ever measures the burst.
		// If `opened` never arrives, the cover is lifted by the recovery path for
		// that transport: a LOCAL pane's openTimer tears down (teardownMux lifts
		// it); a CLOUD pane's socket closing or mint-409 reaches
		// onConnectionChange, whose flushReplay lifts it.

		// A retained pane may reconnect while parked. It still needs the output
		// stream, but its stale off-screen grid must not resize the shared PTY.
		// Zero dimensions mean "attach without claiming a size"; the first
		// visible fit emits the authoritative grid after activation.
		// The same applies before the terminal has measured its slot: the first
		// measurement publishes the grid instead (see onVisibleSize).
		const claimsSize = optionsRef.current.isVisible !== false && terminal.hasMeasuredGrid;
		r.needsVisibleSizeSync = !claimsSize;
		const openCols = claimsSize ? terminal.cols : 0;
		const openRows = claimsSize ? terminal.rows : 0;
		mux.open(handle, openCols, openRows);
		r.lastPublishedGrid =
			openCols > 0 && openRows > 0 ? { cols: openCols, rows: openRows } : null;
		// Client open timeout for LOCAL panes only. It budgets the time between
		// mux.open() and the pane opening — the daemon's liveness probe + runtime
		// spawn — so a stalled spawn recovers. A CLOUD pane gets NO client open
		// timeout: readiness is server-driven (the mux opens its socket directly,
		// the CP holds it in "starting" until the terminal opens or its own ~20s
		// deadline closes it, and a closed socket already reaches
		// onConnectionChange("closed") -> scheduleReattach). A client timeout here
		// only ever tore a healthy slow open down mid-attach and rebuilt the mux —
		// the reconnect storm the 3s/30s band-aids chased. The mint-409 "waiting"
		// poll and the CP-close bound already cover every cloud stall.
		if (!sessionRef.current?.cloud) {
			r.openTimer = setTimeout(() => {
				if (!isCurrentAttachment(generation, handle, mux)) return;
				r.openTimer = null;
				// Only the first timeout of a reattach sequence is reported; the
				// backoff loop retrying against a restarting daemon is not news.
				if (r.attempts === 0) {
					void captureRendererEvent("ao.terminals.attach_failed", { reason: "open_timeout" });
				}
				transition("reattaching");
				teardownMux();
				scheduleReattach();
			}, OPEN_TIMEOUT_MS);
		}
	}, [
		clearOpenTimer,
		clearReplayTimers,
		invalidateWorkspaces,
		isCurrentAttachment,
		scheduleReattach,
		teardownMux,
		transition,
	]);
	connectRef.current = connect;

	/**
	 * Bind a terminal to the current session's PTY. Call once the terminal is
	 * opened (and fitted); returns the detach function for effect cleanup.
	 */
	const attach = useCallback(
		(terminal: AttachableTerminal) => {
			const r = runtime.current;
			const handle = optionsRef.current.shellTerminalHandleId ?? sessionRef.current?.terminalHandleId ?? null;
			r.terminal = terminal;
			r.handle = handle;
			r.detached = false;
			r.attempts = 0;
			r.cloudConnectFailures = 0;
			r.hasAttachedOnce = false;
			r.connectStartedAt = Date.now();
			setError(undefined);
			setHasAttached(false);
			if (handle) {
				// A cloud pane connects to its sandbox worker directly, so it must
				// not wait on the LOCAL daemon being ready; only local panes do.
				if (optionsRef.current.daemonReady || Boolean(sessionRef.current?.cloud)) {
					transition("connecting");
					connect();
				} else {
					transition("reattaching");
				}
			} else {
				transition("idle");
			}
			return () => {
				// Before the generation bump — past it the flush's own guard rejects
				// it and the buffered bytes (and any URL in them) are lost. This is
				// the session-switch path, so it is the one that matters most.
				r.flushReplay?.(true);
				r.generation += 1;
				r.detached = true;
				teardownMux();
				r.terminal = null;
				r.handle = null;
				r.inputReady = false;
				r.needsVisibleSizeSync = false;
				setError(undefined);
				// Detaching ends any pending replay: never leave the next mount of
				// this hook believing a burst is still in flight.
				setReplaySettled(true);
				transition("idle");
			};
		},
		[connect, teardownMux, transition],
	);

	// Publish the retained terminal's positive grid only after activation has
	// painted it and made it visible. A parked reconnect opens at 0×0, while a
	// continuously connected parked terminal may be refitted locally with resize
	// forwarding suppressed. In both cases activation must explicitly promote the
	// retained primary back to an authoritative size.
	const syncVisibleSize = useCallback((cols: number, rows: number) => {
		const r = runtime.current;
		if (
			optionsRef.current.isVisible === false ||
			r.detached ||
			!r.mux ||
			!r.handle ||
			!r.needsVisibleSizeSync ||
			cols <= 0 ||
			rows <= 0
		) {
			return;
		}
		r.needsVisibleSizeSync = false;
		const published = r.lastPublishedGrid;
		if (published?.cols === cols && published.rows === rows) return;
		r.mux.resize(r.handle, cols, rows);
		r.lastPublishedGrid = { cols, rows };
	}, []);

	// Daemon came back while we were waiting: reconnect immediately, without
	// backoff debt from attempts made against the dead daemon.
	const daemonReady = options.daemonReady;
	useEffect(() => {
		const r = runtime.current;
		if (!daemonReady || r.detached) return;
		if (stateRef.current !== "reattaching" || r.retryTimer) return;
		r.attempts = 0;
		connect();
	}, [daemonReady, connect]);

	// A parked cache entry keeps parsing output, but it must be inert as a PTY
	// client. A hidden local refit cannot be forwarded. useLayoutEffect runs
	// before the cache's activation preparation, so the first visible frame
	// always publishes its final positive grid even when xterm's local size no
	// longer changes.
	// Tell the daemon nobody is looking at this terminal. A 0×0 grid is the mux's
	// "attached without claiming a size": the daemon stops counting this client
	// as showing the terminal (so an idle agent may be restarted on a new harness
	// release) and leaves the PTY at its size unless another client shows it.
	// Forgetting the published grid makes the next visible sync send the real
	// one again. The cloud mux has no such frame, so it is skipped. (Ported from
	// Account Manager, #6274.)
	const parkOffScreen = useCallback(() => {
		const r = runtime.current;
		r.needsVisibleSizeSync = true;
		if (!r.mux || !r.handle || !r.lastPublishedGrid || sessionRef.current?.cloud) return;
		r.mux.resize(r.handle, 0, 0);
		r.lastPublishedGrid = null;
	}, []);

	const isVisible = options.isVisible !== false;
	useLayoutEffect(() => {
		if (!isVisible) parkOffScreen();
	}, [isVisible, parkOffScreen]);

	// A hidden or minimised window takes its active pane off screen as well.
	useEffect(() => {
		const onWindowVisibility = () => {
			const terminal = runtime.current.terminal;
			if (document.visibilityState === "hidden") parkOffScreen();
			else if (terminal?.hasMeasuredGrid) syncVisibleSize(terminal.cols, terminal.rows);
		};
		document.addEventListener("visibilitychange", onWindowVisibility);
		return () => document.removeEventListener("visibilitychange", onWindowVisibility);
	}, [parkOffScreen, syncVisibleSize]);

	useEffect(() => {
		const r = runtime.current;
		const handle = session?.terminalHandleId ?? null;
		const isActive = session ? sessionIsActive(session) : false;
		const wasActive = previousSessionActiveRef.current;
		const previousActivityState = previousActivityStateRef.current;
		previousSessionActiveRef.current = isActive;
		previousActivityStateRef.current = session?.activity?.state;
		const restoredSession = !wasActive && isActive;
		const resumedAgent = previousActivityState === "exited" && session?.activity?.state !== "exited";
		if (!handle || (!restoredSession && !resumedAgent) || r.detached || !r.terminal) {
			return;
		}
		if (r.handle !== handle) return;
		if (stateRef.current !== "exited" && stateRef.current !== "error") return;
		if (optionsRef.current.daemonReady) {
			transition("connecting");
			connect();
		} else {
			transition("reattaching");
		}
	}, [
		connect,
		session?.activity?.state,
		session?.isTerminated,
		session?.status,
		session?.terminalHandleId,
		transition,
	]);

	// Belt-and-braces: never leak a socket past unmount, even if the owner
	// forgot to call detach.
	useEffect(
		() => () => {
			const r = runtime.current;
			// Same ordering rule as the detach path above.
			r.flushReplay?.(true);
			r.generation += 1;
			r.detached = true;
			r.inputReady = false;
			teardownMux();
		},
		[teardownMux],
	);

	useEffect(() => {
		if (!replaySettled) return;
		runtime.current.terminal?.notifyCursorColorScheme();
	}, [replaySettled]);

	return { attach, state, error, replaySettled, hasAttached, syncVisibleSize };
}
