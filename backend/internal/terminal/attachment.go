package terminal

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Source is what the terminal needs from the runtime: open an attach Stream and
// a liveness check used to decide whether a dropped Stream should be re-attached
// or treated as a clean exit. The runtime adapters (tmux/conpty) satisfy
// it via Attach/IsAlive; the interface lives here, next to its only consumer, so
// terminal does not depend on a concrete adapter.
type Source interface {
	ports.Attacher
	IsAlive(ctx context.Context, handle ports.RuntimeHandle) (bool, error)
}

// reattach policy: a Stream that drops is re-attached while the underlying
// session is still alive, up to maxReattach consecutive failures. An attach that
// survived longer than reattachResetGrace before dropping resets the counter, so
// a long-lived pane that blips recovers but a tight crash-loop gives up.
const (
	defaultMaxReattach       = 5
	defaultReattachResetTime = 5 * time.Second
)

// attachment is ONE client's hold on a pane: a private attach Stream opened per
// mux open, streaming to a single sink. The runtime is the multiplexer — it owns
// the session's screen state and scrollback, and answers every fresh attach with
// its init handshake (alt screen, bracketed paste, scrollback replay) followed by
// a faithful repaint. That handshake is why the Stream is per-client and there is
// no terminal-layer replay buffer: a byte ring can replay recent output, but the
// one-time mode negotiation at the head of the stream scrolls out of any bounded
// buffer. A fresh attach per client makes the runtime re-send it, every time, by
// construction.
//
// onOpen fires once the attach Stream is actually ready to accept input. onData
// must not block: the WS layer funnels frames onto its own buffered writer.
// onExit fires at most once, when the attach loop gives up (runtime dead,
// attach failure cap) — never on close().
type attachment struct {
	id     string
	handle ports.RuntimeHandle
	src    Source
	log    *slog.Logger
	onOpen func()
	onData func(data []byte)
	onExit func()
	// lockInput takes the terminal's write fence (see Manager.lockInputFence);
	// nil means unfenced.
	lockInput func() (unlock func())
	// onInputReplay observes bytes replayed into the PTY while lockInput is held.
	onInputReplay func([]byte)
	// onReplayEnd fires, in order with onData, where the runtime's attach
	// replay of earlier output ends, on Streams that report it (see
	// replayBoundaryReader). nil ignores it.
	onReplayEnd func()

	maxReattach int
	resetGrace  time.Duration

	mu     sync.Mutex
	pty    ports.Stream
	cancel context.CancelFunc
	rows   uint16 // last size the client asked for; re-applied on every attach
	cols   uint16
	closed bool
	exited bool
	opened bool
	// replayBoundary reports whether the current Stream marks the end of its
	// replay; read it from onOpen through reportsReplayBoundary.
	replayBoundary bool
	inputReady     bool
	pendingInput   []pendingInput

	// inputForgotten (guarded by mu) means ForgetTerminalInput dropped this
	// terminal's input timestamp after its runtime was destroyed: the view
	// takes no more input and exits instead of re-attaching.
	inputForgotten bool
}

type pendingInput struct {
	data    []byte
	release func()
}

func newAttachment(id string, handle ports.RuntimeHandle, src Source, onOpen func(), onData func([]byte), onExit func(), log *slog.Logger) *attachment {
	if log == nil {
		log = slog.Default()
	}
	if onData == nil {
		onData = func([]byte) {}
	}
	return &attachment{
		id:          id,
		handle:      handle,
		src:         src,
		log:         log,
		onOpen:      onOpen,
		onData:      onData,
		onExit:      onExit,
		maxReattach: defaultMaxReattach,
		resetGrace:  defaultReattachResetTime,
	}
}

// run drives attach → read-loop → re-attach until the pane exits cleanly, the
// attachment is closed, or ctx is cancelled. It is started once per attachment.
func (a *attachment) run(ctx context.Context) {
	ctx, cancel := context.WithCancel(ctx)
	if !a.setRunCancel(cancel) {
		cancel()
		return
	}
	defer a.clearRunCancel(cancel)
	defer a.releasePendingInput()

	failures := 0
	for {
		if a.shouldStop(ctx) {
			return
		}
		// The runtime this view was opened on was destroyed. Re-attaching could
		// reach a new runtime under the same id with input still refused, so
		// exit and let the client open a fresh view.
		if a.isInputForgotten() {
			a.markExited()
			return
		}

		// Gate EVERY attach (including the first) on the runtime actually
		// being alive. A mux attach resurrects EXITED sessions — re-running
		// the serialized agent command — so attaching to a dead handle would
		// re-create a runtime the daemon already destroyed, outside lifecycle
		// control. A definitive "not alive" is a clean exit. A probe ERROR is
		// not proof of death: it retries with backoff up to the same
		// consecutive-failure cap as attach failures.
		alive, err := a.src.IsAlive(ctx, a.handle)
		if a.shouldStop(ctx) {
			return
		}
		if err != nil {
			failures++
			if failures > a.maxReattach {
				a.fail("liveness probe: " + err.Error())
				return
			}
			if !a.backoff(ctx, failures) {
				return
			}
			continue
		}
		if !alive {
			a.markExited()
			return
		}

		rows, cols := a.size()
		if a.shouldStop(ctx) {
			return
		}
		p, err := a.src.Attach(ctx, a.handle, rows, cols)
		if a.shouldStop(ctx) {
			if p != nil {
				_ = p.Close()
			}
			return
		}
		if err != nil {
			failures++
			if failures > a.maxReattach {
				a.fail("attach: " + err.Error())
				return
			}
			if !a.backoff(ctx, failures) {
				return
			}
			continue
		}

		if !a.setPTY(p) {
			_ = p.Close()
			return
		}
		start := time.Now()
		readErr := a.copyOut(p)
		a.clearPTY(p)
		_ = p.Close()
		if a.shouldStop(ctx) {
			return
		}
		if errors.Is(readErr, ports.ErrRuntimeProcessExited) {
			a.markExited()
			return
		}

		if time.Since(start) >= a.resetGrace {
			failures = 0
		}
		failures++

		if failures > a.maxReattach {
			a.markExited()
			return
		}
		if !a.backoff(ctx, failures) {
			return
		}
		a.log.Debug("terminal re-attaching", "id", a.id, "failures", failures)
	}
}

// replayBoundaryReader is an optional Stream capability: ReadReplayBoundary
// reads like Read and reports, once and in order with the bytes, where the
// runtime's attach replay of earlier output ends (conpty). A Stream without it
// (tmux) gives no boundary and the client falls back to waiting for the
// replay to go quiet.
type replayBoundaryReader interface {
	ReadReplayBoundary(p []byte) (n int, replayEnd bool, err error)
}

// copyOut pumps PTY output to the sink until the PTY closes or errors.
func (a *attachment) copyOut(p ports.Stream) error {
	buf := make([]byte, 32*1024)
	boundary, hasBoundary := p.(replayBoundaryReader)
	for {
		var n int
		var replayEnd bool
		var err error
		if hasBoundary {
			n, replayEnd, err = boundary.ReadReplayBoundary(buf)
		} else {
			n, err = p.Read(buf)
		}
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			a.onData(chunk)
		}
		if replayEnd && a.onReplayEnd != nil {
			a.onReplayEnd()
		}
		if err != nil {
			return err
		}
	}
}

// reportsReplayBoundary reports whether the current Stream marks the end of
// its replay, so the client knows to wait for that mark.
func (a *attachment) reportsReplayBoundary() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.replayBoundary
}

// backoff sleeps between attach attempts; false means ctx was cancelled.
// Whether another attempt is warranted at all (liveness, failure cap) is
// decided at the top of the run loop, so a re-attach and a first attach share
// one gate.
func (a *attachment) backoff(ctx context.Context, failures int) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(reattachBackoff(failures)):
		return true
	}
}

func reattachBackoff(failures int) time.Duration {
	d := time.Duration(failures) * 200 * time.Millisecond
	if d > time.Second {
		d = time.Second
	}
	return d
}

// errInputRefused means writeLeased dropped the bytes without writing or
// buffering them: the view is closed, exited, or its input was forgotten.
var errInputRefused = errors.New("terminal: attachment closed")

// writeLeased takes ownership of release and calls it only after the bytes
// reach the PTY or are conclusively discarded. In particular, input buffered
// during attach keeps its session-input lease until setPTY flushes it, so an
// exclusive provider mutation cannot overtake queued keystrokes.
func (a *attachment) writeLeased(p []byte, release func()) error {
	if len(p) == 0 {
		releaseInput(release)
		return nil
	}
	chunk := append([]byte(nil), p...)

	a.mu.Lock()
	if a.closed || a.exited || a.inputForgotten {
		a.mu.Unlock()
		releaseInput(release)
		return errInputRefused
	}
	pty := a.pty
	if pty == nil || !a.inputReady {
		a.pendingInput = append(a.pendingInput, pendingInput{data: chunk, release: release})
		a.mu.Unlock()
		return nil
	}
	a.mu.Unlock()
	_, err := pty.Write(chunk)
	releaseInput(release)
	return err
}

// resize records the client's grid and applies it to the live PTY. The size is
// remembered so an attach that is still in flight (or a later re-attach) starts
// at the client's grid instead of the kernel default — the open frame's
// cols/rows land here before the PTY exists.
func (a *attachment) resize(rows, cols uint16) error {
	a.mu.Lock()
	a.rows, a.cols = rows, cols
	pty := a.pty
	a.mu.Unlock()
	if pty == nil {
		return nil
	}
	return pty.Resize(rows, cols)
}

// size returns the client's last requested grid (zero before the first
// open/resize recorded one). The attach path reads it so the Stream starts at
// the client's grid instead of the kernel default.
func (a *attachment) size() (rows, cols uint16) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.rows, a.cols
}

// setPTY publishes a freshly attached Stream and replays the client's last
// requested size onto it (see resize) — the attach already started at the size
// read in run, but a resize frame can land between that read and registration
// here; the replay (Resize) converges the late case.
func (a *attachment) setPTY(p ports.Stream) bool {
	a.mu.Lock()
	if a.closed || a.exited {
		a.mu.Unlock()
		return false
	}
	a.pty = p
	_, a.replayBoundary = p.(replayBoundaryReader)
	a.inputReady = false
	rows, cols := a.rows, a.cols
	shouldOpen := !a.opened
	if shouldOpen {
		a.opened = true
	}
	onOpen := a.onOpen
	a.mu.Unlock()
	if rows > 0 && cols > 0 {
		_ = p.Resize(rows, cols)
	}
	if shouldOpen && onOpen != nil {
		onOpen()
	}

	for {
		a.mu.Lock()
		if len(a.pendingInput) == 0 {
			a.inputReady = true
			a.mu.Unlock()
			return true
		}
		a.mu.Unlock()
		if err := a.flushPendingInput(p); err != nil {
			a.fail("flush pending input: " + err.Error())
			return false
		}
	}
}

// flushPendingInput writes the input buffered while no PTY was ready. It holds
// the terminal's write fence like a live keystroke, so a held HoldInput keeps
// buffered input off the pane too (#5711).
func (a *attachment) flushPendingInput(p ports.Stream) error {
	if a.lockInput != nil {
		defer a.lockInput()()
	}
	a.mu.Lock()
	pending := a.pendingInput
	a.pendingInput = nil
	a.mu.Unlock()
	for i, input := range pending {
		n, err := p.Write(input.data)
		if n > 0 && a.onInputReplay != nil {
			a.onInputReplay(input.data)
		}
		releaseInput(input.release)
		if err != nil {
			releasePendingInput(pending[i+1:])
			return err
		}
	}
	return nil
}

func (a *attachment) clearPTY(p ports.Stream) {
	a.mu.Lock()
	if a.pty == p {
		a.pty = nil
		a.inputReady = false
	}
	a.mu.Unlock()
}

// close detaches this client: stop re-attaching and kill the attach PTY. It
// never touches the runtime session itself, which the mux server keeps alive
// for other clients.
func (a *attachment) close() {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return
	}
	a.closed = true
	pty := a.pty
	a.pty = nil
	a.inputReady = false
	pending := a.pendingInput
	a.pendingInput = nil
	cancel := a.cancel
	a.mu.Unlock()
	releasePendingInput(pending)
	if pty != nil {
		_ = pty.Close()
	}
	if cancel != nil {
		cancel()
	}
}

func (a *attachment) setRunCancel(cancel context.CancelFunc) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return false
	}
	a.cancel = cancel
	return true
}

func (a *attachment) clearRunCancel(cancel context.CancelFunc) {
	a.mu.Lock()
	a.cancel = nil
	a.mu.Unlock()
	cancel()
}

func (a *attachment) isClosed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closed
}

// forgetInput stops the view taking input for a destroyed runtime: input
// buffered for a pending attach is dropped (its leases released), later writes
// are refused, and the attach loop exits instead of re-attaching. The caller
// holds the terminal's write fence, so no write or replay is in flight.
func (a *attachment) forgetInput() {
	a.mu.Lock()
	a.inputForgotten = true
	pending := a.pendingInput
	a.pendingInput = nil
	a.mu.Unlock()
	releasePendingInput(pending)
}

func (a *attachment) isInputForgotten() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.inputForgotten
}

func (a *attachment) shouldStop(ctx context.Context) bool {
	return ctx.Err() != nil || a.isClosed()
}

func (a *attachment) isExited() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.exited
}

// markExited flips the attachment to exited and fires onExit once.
func (a *attachment) markExited() {
	a.mu.Lock()
	if a.exited {
		a.mu.Unlock()
		return
	}
	a.exited = true
	pending := a.pendingInput
	a.pendingInput = nil
	a.mu.Unlock()
	releasePendingInput(pending)
	if a.onExit != nil {
		a.onExit()
	}
}

// fail reports an unrecoverable attach error as an exit.
func (a *attachment) fail(reason string) {
	a.log.Warn("terminal attachment failed", "id", a.id, "reason", reason)
	a.markExited()
}

func (a *attachment) releasePendingInput() {
	a.mu.Lock()
	pending := a.pendingInput
	a.pendingInput = nil
	a.mu.Unlock()
	releasePendingInput(pending)
}

func releasePendingInput(pending []pendingInput) {
	for _, input := range pending {
		releaseInput(input.release)
	}
}

func releaseInput(release func()) {
	if release != nil {
		release()
	}
}
