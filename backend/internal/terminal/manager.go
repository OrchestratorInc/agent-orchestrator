package terminal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"regexp"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
)

// EventSource is the session-state feed the "sessions" channel forwards. The CDC
// broadcaster satisfies it; the interface lives next to its consumer so terminal
// does not depend on CDC internals beyond the Event shape.
type EventSource interface {
	Subscribe(fn func(cdc.Event)) (unsubscribe func())
}

// wsConn is the transport seam: a JSON-framed, single-reader/single-writer
// WebSocket connection. internal/httpd adapts coder/websocket to this; tests
// supply an in-memory fake. WriteJSON is only ever called from the per-conn
// writer goroutine; Ping may be called concurrently (it is a control frame).
type wsConn interface {
	ReadJSON(ctx context.Context, v any) error
	WriteJSON(ctx context.Context, v any) error
	Ping(ctx context.Context) error
	Close(reason string) error
}

const (
	defaultHeartbeat = 15 * time.Second
	// dataWatermark caps queued PTY output per connection. Above it the producing
	// attachment's read loop blocks, so tmux throttles at the source instead of
	// the connection being torn down under a flood.
	dataWatermark = 1 << 20
	// burstFlushInterval spaces writes while output streams. A frame queued
	// after a quiet period (a keystroke's echo) is written at once; frames
	// queued within this interval of the previous write wait for it, so a flood
	// leaves as a few large messages instead of thousands of tiny ones, each of
	// which costs the renderer an event, a JSON parse and a decode.
	burstFlushInterval = 4 * time.Millisecond
)

// Manager serves WebSocket clients, opening one attach Stream per opened pane
// per connection. There is no shared per-pane state to outlive a connection:
// the runtime owns the session (screen, scrollback, modes), and every fresh
// attach gets its full handshake + repaint. A client reconnect simply attaches
// again.
type Manager struct {
	src       Source
	events    EventSource
	log       *slog.Logger
	heartbeat time.Duration

	// ctx scopes every attachment's PTY lifetime; cancelled by Close.
	ctx    context.Context
	cancel context.CancelFunc

	mu          sync.Mutex
	attachments map[*attachment]struct{}
	closed      bool

	// sharedMu guards shared, the per-terminal-id view of every attached client.
	// It arbitrates the single PTY's grid across clients (see reconcileLocked).
	sharedMu sync.Mutex
	shared   map[string]*sharedTerm

	inputLeaseMu sync.RWMutex
	inputLease   sessionguard.InputLease

	shellAgentsMu sync.Mutex
	shellAgents   ShellAgentSource
	panesMu       sync.Mutex
	panes         PaneSource

	// inputMu guards inputBlocked and lastInputAt. It is held only briefly, never
	// across a pane write.
	inputMu      sync.Mutex
	inputBlocked map[string]int
	lastInputAt  map[string]time.Time

	// fences holds one write fence per terminal id. Every pane write for that
	// terminal holds it — a keystroke, and input buffered during attach as it is
	// replayed — and so do BeginInputDrain and HoldInput, so they order against
	// those writes without stalling any other terminal's input. Lock order: a
	// fence, then inputMu.
	fencesMu sync.Mutex
	fences   map[string]*inputFence
}

// inputFence serializes one terminal's pane writes. sem is a one-slot
// semaphore rather than a mutex so a waiter can give up when its context ends.
// refs counts holders and waiters so the entry is dropped once nobody needs it.
type inputFence struct {
	sem  chan struct{}
	refs int
}

// sharedTerm tracks every client currently viewing one terminal id (one PTY) so
// the daemon can pick a single authoritative grid for it. A PTY has exactly one
// size; when several clients view it at once the largest eligible client wins and
// the rest render that grid scaled — this is what keeps a small phone from
// stripping down the desktop, and keeps every client's grid matched to the PTY so
// full-screen TUIs don't mis-render.
type sharedTerm struct {
	members            map[*connState]*termMember
	authCols, authRows uint16 // last authoritative grid broadcast/applied
	// typist is the secondary client (a phone) that typed into the terminal
	// more recently than any primary, or nil. While it has a grid, that grid
	// is the PTY's, so a TUI being used from the phone lays itself out for the
	// phone (as tmux's window-size "latest" does). A primary typing or putting
	// the terminal on screen (opening it, or un-parking it from 0x0), the
	// typist leaving, or the typist hiding its grid (0x0) hands the size back
	// to the primaries.
	typist *connState
}

// termMember is one client's contribution to a shared terminal: its own attach
// Stream, the grid it last asked for, and whether it drives the size (primary).
type termMember struct {
	att     *attachment
	cols    uint16
	rows    uint16
	primary bool
}

// Option configures a Manager.
type Option func(*Manager)

// ShellAgentSource streams the agents running in shell terminals as JSON
// snapshots. fn gets the current snapshot at once and every later one; it is
// called with the source's lock held, so it must not block.
type ShellAgentSource interface {
	SubscribeShellAgents(fn func(snapshot json.RawMessage)) (unsubscribe func())
}

// PaneSource connects a desktop window to the split-pane relay (see
// internal/service/panes). send delivers an encoded command to the window and
// must not block.
type PaneSource interface {
	ConnectPanes(send func(command json.RawMessage)) PaneConn
}

// PaneConn is one window's link to the split-pane relay.
type PaneConn interface {
	Report(sessionID string, layout json.RawMessage)
	Resolve(result json.RawMessage)
	Close()
}

// SetPanes late-binds the split-pane relay.
func (m *Manager) SetPanes(src PaneSource) {
	m.panesMu.Lock()
	m.panes = src
	m.panesMu.Unlock()
}

// SetShellAgents late-binds the shell agent source; the manager is built
// before it during daemon boot.
func (m *Manager) SetShellAgents(src ShellAgentSource) {
	m.shellAgentsMu.Lock()
	m.shellAgents = src
	m.shellAgentsMu.Unlock()
}

// WithHeartbeat overrides the ping interval.
func WithHeartbeat(d time.Duration) Option { return func(m *Manager) { m.heartbeat = d } }

// SetSessionInputLease late-binds the mutation-aware input authority. The
// terminal manager is created before the session manager during daemon boot.
func (m *Manager) SetSessionInputLease(lease sessionguard.InputLease) {
	m.inputLeaseMu.Lock()
	m.inputLease = lease
	m.inputLeaseMu.Unlock()
}

func (m *Manager) acquireSessionInput(id string) (func(), bool) {
	m.inputLeaseMu.RLock()
	lease := m.inputLease
	m.inputLeaseMu.RUnlock()
	if lease == nil {
		return func() {}, true
	}
	return lease.AcquireSessionInput(domain.SessionID(id))
}

// NewManager builds a Manager. src opens attach Streams; events feeds the session
// channel (may be nil to disable it). A nil logger falls back to slog.Default.
func NewManager(src Source, events EventSource, log *slog.Logger, opts ...Option) *Manager {
	if log == nil {
		log = slog.Default()
	}
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{
		src:          src,
		events:       events,
		log:          log,
		heartbeat:    defaultHeartbeat,
		ctx:          ctx,
		cancel:       cancel,
		attachments:  map[*attachment]struct{}{},
		shared:       map[string]*sharedTerm{},
		inputBlocked: map[string]int{},
		lastInputAt:  map[string]time.Time{},
		fences:       map[string]*inputFence{},
	}
	for _, opt := range opts {
		opt(m)
	}
	return m
}

// lockInputFence takes terminalID's write fence and returns its unlock.
func (m *Manager) lockInputFence(terminalID string) (unlock func()) {
	unlock, _ = m.lockInputFenceContext(context.Background(), terminalID)
	return unlock
}

// lockInputFenceContext takes terminalID's write fence, or gives up with
// ctx's error once ctx ends first.
func (m *Manager) lockInputFenceContext(ctx context.Context, terminalID string) (unlock func(), err error) {
	m.fencesMu.Lock()
	f := m.fences[terminalID]
	if f == nil {
		f = &inputFence{sem: make(chan struct{}, 1)}
		m.fences[terminalID] = f
	}
	f.refs++
	m.fencesMu.Unlock()
	select {
	case f.sem <- struct{}{}:
	case <-ctx.Done():
		m.unrefInputFence(terminalID, f)
		return nil, ctx.Err()
	}
	return func() {
		<-f.sem
		m.unrefInputFence(terminalID, f)
	}, nil
}

func (m *Manager) unrefInputFence(terminalID string, f *inputFence) {
	m.fencesMu.Lock()
	f.refs--
	if f.refs == 0 {
		delete(m.fences, terminalID)
	}
	m.fencesMu.Unlock()
}

// BeginInputDrain blocks new user input for one terminal while Session Manager
// hands its controller to another interface. Once it returns, every write that
// began before it has finished (it waits on the terminal's fence) and every later
// write is refused until the matching release runs. The release is idempotent.
func (m *Manager) BeginInputDrain(terminalID string) (lastInputAt time.Time, release func()) {
	unlock := m.lockInputFence(terminalID)
	m.inputMu.Lock()
	m.inputBlocked[terminalID]++
	lastInputAt = m.lastInputAt[terminalID]
	m.inputMu.Unlock()
	unlock()

	var once sync.Once
	return lastInputAt, func() {
		once.Do(func() {
			m.inputMu.Lock()
			defer m.inputMu.Unlock()
			if m.inputBlocked[terminalID] <= 1 {
				delete(m.inputBlocked, terminalID)
				return
			}
			m.inputBlocked[terminalID]--
		})
	}
}

// LastInputAt returns when the newest keystroke was accepted for one terminal,
// without blocking input. A drain (BeginInputDrain) drops keystrokes while it is
// held, so read-only callers must use this instead.
func (m *Manager) LastInputAt(terminalID string) time.Time {
	m.inputMu.Lock()
	defer m.inputMu.Unlock()
	return m.lastInputAt[terminalID]
}

// HoldInput takes one terminal's write fence and returns a release. Unlike
// BeginInputDrain, it does NOT set inputBlocked, so a concurrent keystroke is not
// dropped: its writeInput blocks on the fence until release and then writes, and
// input buffered during an attach waits the same way. Other terminals are not
// fenced. Session Manager holds it across the composer-draft confirmation and the
// pane write so a human keystroke cannot land between the final empty-frame proof
// and the paste (#5711). Hold it only briefly; this terminal's keystrokes queue
// for its duration.
//
// lastInputAt is read under the fence, so no keystroke accepted after it can
// reach the pane until release; one accepted just before may still be rendering,
// which is why the caller settles on it before trusting the screen. The release
// is idempotent.
func (m *Manager) HoldInput(terminalID string) (lastInputAt time.Time, release func()) {
	unlock := m.lockInputFence(terminalID)
	m.inputMu.Lock()
	lastInputAt = m.lastInputAt[terminalID]
	m.inputMu.Unlock()
	var once sync.Once
	return lastInputAt, func() { once.Do(unlock) }
}

// ForgetTerminalInput drops one terminal's input timestamp. Callers use it only
// after they destroyed the runtime behind the terminal: the timestamp must
// outlive viewers (a draft typed before switching tabs still guards the idle
// and draft proofs), so nothing here drops it on detach (#5691).
//
// It takes the write fence first so a keystroke write already in flight
// finishes before the entry goes, and gives up with ctx's error, changing
// nothing, if ctx ends while it waits. Under the fence it also stops every view
// still open on that runtime from taking input: their buffered and queued
// keystrokes are dropped, and so is anything typed later, so none of them can
// record the timestamp again. A fresh view (a new runtime under the same id)
// records as usual. A drain's inputBlocked count is left alone: its holder
// releases it.
func (m *Manager) ForgetTerminalInput(ctx context.Context, terminalID string) error {
	unlock, err := m.lockInputFenceContext(ctx, terminalID)
	if err != nil {
		return err
	}
	defer unlock()
	m.mu.Lock()
	var views []*attachment
	for a := range m.attachments {
		if a.id == terminalID {
			views = append(views, a)
		}
	}
	m.mu.Unlock()
	for _, a := range views {
		a.forgetInput()
	}
	m.inputMu.Lock()
	delete(m.lastInputAt, terminalID)
	m.inputMu.Unlock()
	return nil
}

// TerminalOnScreen reports whether a client is showing the terminal. A client
// without a grid keeps it parked off screen: it attached without one, or gave
// it up with a 0x0 resize when its pane or window was hidden. (Same signal as
// Account Manager's session moves, #6274.)
func (m *Manager) TerminalOnScreen(terminalID string) bool {
	m.sharedMu.Lock()
	defer m.sharedMu.Unlock()
	s := m.shared[terminalID]
	if s == nil {
		return false
	}
	cols, rows := largestGrid(s.members)
	return cols > 0 && rows > 0
}

// inputRefused reports whether a drain refuses input for terminalID right now.
func (m *Manager) inputRefused(terminalID string) bool {
	m.inputMu.Lock()
	defer m.inputMu.Unlock()
	return m.inputBlocked[terminalID] > 0
}

func (m *Manager) writeInput(terminalID string, a *attachment, raw []byte, release func()) {
	unlock := m.lockInputFence(terminalID)
	defer unlock()
	m.inputMu.Lock()
	blocked := m.inputBlocked[terminalID] > 0
	m.inputMu.Unlock()
	if blocked {
		release()
		return
	}
	if err := a.writeLeased(raw, release); errors.Is(err, errInputRefused) {
		// Nothing reached the pane, so nothing was accepted. This also keeps a
		// view forgotten by ForgetTerminalInput from recording its terminal again.
		return
	}
	m.recordInputAt(terminalID, raw)
}

// recordInputAt starts the render settle window after input acceptance and
// refreshes it after buffered replay. Callers hold the terminal's write fence.
func (m *Manager) recordInputAt(terminalID string, raw []byte) {
	if terminalReports.Match(raw) {
		return
	}
	m.inputMu.Lock()
	m.lastInputAt[terminalID] = time.Now()
	m.inputMu.Unlock()
}

// terminalReports matches bytes the terminal view sends on its own, not typed by
// anyone: focus in and out, and replies to the agent's queries about the
// device and cursor, colours, modes ($y), keyboard flags (?…u), window size (…t)
// and version (a DCS string). They are no reason to think the agent was given
// work. A key under the kitty keyboard protocol ends in u too, but never has ?.
var terminalReports = regexp.MustCompile(`^(?:\x1b\[[IO]|\x1b\[[?>]?[0-9;]*[cRn]|\x1b\[\??[0-9;]*\$y|\x1b\[\?[0-9]*u|\x1b\[[0-9;]+t|\x1b\][0-9]+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$`)

// Close tears down every live attachment and stops re-attach loops. Safe to
// call once on daemon shutdown.
func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	attachments := make([]*attachment, 0, len(m.attachments))
	for a := range m.attachments {
		attachments = append(attachments, a)
	}
	m.attachments = map[*attachment]struct{}{}
	m.mu.Unlock()

	m.cancel()
	for _, a := range attachments {
		a.close()
	}
}

// track registers a live attachment so Close can tear it down; it refuses new
// attachments once the manager is closed.
func (m *Manager) track(a *attachment) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return context.Canceled
	}
	m.attachments[a] = struct{}{}
	return nil
}

func (m *Manager) forget(a *attachment) {
	m.mu.Lock()
	delete(m.attachments, a)
	m.mu.Unlock()
}

// joinTerminal registers a client (its connection + attach Stream + requested
// grid + role) as a viewer of terminal id, then reconciles the shared grid.
func (m *Manager) joinTerminal(id string, c *connState, att *attachment, cols, rows uint16, primary bool) {
	m.sharedMu.Lock()
	defer m.sharedMu.Unlock()
	s := m.shared[id]
	if s == nil {
		s = &sharedTerm{members: map[*connState]*termMember{}}
		m.shared[id] = s
	}
	previousCols, previousRows := s.authCols, s.authRows
	s.members[c] = &termMember{att: att, cols: cols, rows: rows, primary: primary}
	if primary && cols > 0 && rows > 0 {
		// A desktop opening the terminal on screen is someone using it there.
		s.typist = nil
	}
	m.reconcileLocked(id, s, false)
	// A follower joining a PTY that is already at its authoritative size wouldn't
	// be touched by reconciliation. Apply the grid only to its new attachment and
	// tell that client directly, without re-signalling every existing viewer.
	if s.authCols > 0 && s.authRows > 0 &&
		previousCols == s.authCols && previousRows == s.authRows {
		_ = att.resize(s.authRows, s.authCols)
		c.enqueue(serverMsg{Ch: chTerminal, ID: id, Type: msgResize, Cols: s.authCols, Rows: s.authRows})
	}
}

// updateTerminalSize records a client's newly requested grid and reconciles.
// Identical normal updates are no-ops; force is reserved for an explicit
// recovery re-signal when an attach client may have missed the prior SIGWINCH.
func (m *Manager) updateTerminalSize(id string, c *connState, cols, rows uint16, force bool) {
	m.sharedMu.Lock()
	defer m.sharedMu.Unlock()
	s := m.shared[id]
	if s == nil {
		return
	}
	mem := s.members[c]
	if mem == nil {
		return
	}
	if !force && mem.cols == cols && mem.rows == rows {
		return
	}
	wasParked := mem.cols == 0 || mem.rows == 0
	mem.cols, mem.rows = cols, rows
	if s.typist == c && (cols == 0 || rows == 0) {
		s.typist = nil
	}
	if mem.primary && wasParked && cols > 0 && rows > 0 {
		// A desktop pane coming back on screen, as on open (see joinTerminal).
		// A visible pane's ordinary resizes do not take the size back.
		s.typist = nil
	}
	m.reconcileLocked(id, s, force)
}

// noteTyped records that client c typed into terminal id (see typedInput):
// a secondary becomes the typist, which hands it the size, and a primary
// takes the size back for the primaries. Repeat keystrokes change nothing.
func (m *Manager) noteTyped(id string, c *connState) {
	m.sharedMu.Lock()
	defer m.sharedMu.Unlock()
	s := m.shared[id]
	if s == nil {
		return
	}
	mem := s.members[c]
	if mem == nil {
		return
	}
	next := s.typist
	if mem.primary {
		next = nil
	} else if mem.cols > 0 && mem.rows > 0 {
		next = c
	}
	if next == s.typist {
		return
	}
	s.typist = next
	m.reconcileLocked(id, s, false)
}

// typedInput reports whether raw is something a person typed rather than a
// terminal's own traffic. Every reply a terminal emulator sends by itself
// (device attributes, cursor position, focus and mouse reports, OSC answers)
// starts with ESC, 7-bit or as the 8-bit CSI, so input starting with anything
// else came from a keyboard, a paste, or a composer. Keys that start with ESC
// themselves (arrows, Esc, Alt+key) are not counted; the next ordinary key is.
// Stricter than terminalReports on purpose: that one counts mouse reports as
// input, and a phone sends those for every scroll gesture.
func typedInput(raw []byte) bool {
	return len(raw) > 0 && raw[0] != 0x1b && raw[0] != 0x9b
}

// leaveTerminal drops a client from a shared terminal and reconciles so the grid
// follows the remaining clients (or the entry is dropped when the last leaves).
func (m *Manager) leaveTerminal(id string, c *connState) {
	m.sharedMu.Lock()
	defer m.sharedMu.Unlock()
	s := m.shared[id]
	if s == nil {
		return
	}
	if _, ok := s.members[c]; !ok {
		return
	}
	delete(s.members, c)
	if s.typist == c {
		s.typist = nil
	}
	if len(s.members) == 0 {
		delete(m.shared, id)
		return
	}
	m.reconcileLocked(id, s, false)
}

// reconcileLocked picks the authoritative grid for a shared terminal and applies
// it only when it changed (or explicit recovery forces a re-signal). This keeps
// a non-authoritative viewer's local resize from repainting the shared TUI at an
// unchanged grid. Caller holds m.sharedMu.
func (m *Manager) reconcileLocked(id string, s *sharedTerm, force bool) {
	cols, rows := authoritativeGrid(s)
	if cols == 0 || rows == 0 {
		return // no client has reported a usable size yet
	}
	changed := cols != s.authCols || rows != s.authRows
	if !changed && !force {
		return
	}
	s.authCols, s.authRows = cols, rows
	for conn, mem := range s.members {
		_ = mem.att.resize(rows, cols)
		if changed {
			conn.enqueue(serverMsg{Ch: chTerminal, ID: id, Type: msgResize, Cols: cols, Rows: rows})
		}
	}
}

// authoritativeGrid is the grid a shared terminal's PTY should use: the
// typist's while it has one, otherwise largestGrid's choice.
func authoritativeGrid(s *sharedTerm) (cols, rows uint16) {
	if s.typist != nil {
		if mem := s.members[s.typist]; mem != nil && mem.cols > 0 && mem.rows > 0 {
			return mem.cols, mem.rows
		}
	}
	return largestGrid(s.members)
}

// largestGrid chooses the authoritative grid for a set of viewers: the largest
// (by area) among the PRIMARY clients if any primary has reported a size, else
// the largest among all. Choosing one client's cols AND rows as a pair (never an
// independent per-axis max) guarantees the grid matches a real client exactly, so
// that client renders pixel-correct and only smaller ones scale.
func largestGrid(members map[*connState]*termMember) (cols, rows uint16) {
	anyPrimary := false
	for _, mem := range members {
		if mem.primary && mem.cols > 0 && mem.rows > 0 {
			anyPrimary = true
			break
		}
	}
	bestArea := 0
	for _, mem := range members {
		if anyPrimary && !mem.primary {
			continue
		}
		if mem.cols == 0 || mem.rows == 0 {
			continue
		}
		if a := int(mem.cols) * int(mem.rows); a > bestArea {
			bestArea, cols, rows = a, mem.cols, mem.rows
		}
	}
	return cols, rows
}

// Serve runs the protocol loop for one client connection until it errors, the
// client disconnects, or ctx/the manager is cancelled. It owns the single writer
// goroutine and the heartbeat.
func (m *Manager) Serve(ctx context.Context, conn wsConn) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	c := &connState{
		mgr:     m,
		conn:    conn,
		ctx:     ctx,
		cancel:  cancel,
		out:     newOutQueue(),
		terms:   map[string]*attachment{},
		writers: map[string]*inputWriter{},
	}
	defer c.cleanup()

	go c.writeLoop(ctx, burstFlushInterval)
	go c.heartbeatLoop(ctx, m.heartbeat)

	for {
		var msg clientMsg
		if err := conn.ReadJSON(ctx, &msg); err != nil {
			return
		}
		if ctx.Err() != nil {
			return
		}
		c.handle(msg)
	}
}

// connState is the per-connection mutable state.
type connState struct {
	mgr    *Manager
	conn   wsConn
	ctx    context.Context
	cancel context.CancelFunc
	out    *outQueue

	mu          sync.Mutex
	terms       map[string]*attachment // terminal id -> this conn's own attach PTY
	unsubEvts   func()
	unsubAgents func()
	panes       PaneConn
	closed      bool

	// writers holds each terminal's newest writer. It is only touched by the
	// read loop and, once it has returned, by cleanup, so it needs no lock.
	writers map[string]*inputWriter
}

// inputQueueDepth bounds the keystroke messages one terminal can queue behind
// its held fence before the connection's read loop waits for room.
const inputQueueDepth = 256

// inputWriter writes one terminal's input from one connection in arrival order,
// off the connection's read loop. A keystroke waiting on a held fence
// (HoldInput) then stalls only that terminal, not the connection's other
// terminals, resizes, or pongs — the desktop app multiplexes every terminal
// over one connection. Closing the terminal retires its writer; it exits once
// its queue drains.
type inputWriter struct {
	queue chan queuedInput
	done  chan struct{}
	// retired means queue is closed. Read loop only.
	retired bool
}

// queuedInput is a keystroke message to write, or (closeAfter) the attachment
// to close once every keystroke queued before it is written.
type queuedInput struct {
	a          *attachment
	raw        []byte
	release    func()
	closeAfter bool
}

// run writes the queue in order. prev is the terminal's retired writer, if it
// may still be draining; waiting for it keeps keys typed before a close and
// reopen ahead of keys typed after.
func (w *inputWriter) run(m *Manager, terminalID string, prev *inputWriter) {
	defer close(w.done)
	if prev != nil {
		<-prev.done
	}
	for in := range w.queue {
		if in.closeAfter {
			in.a.close()
			continue
		}
		m.writeInput(terminalID, in.a, in.raw, in.release)
	}
}

// queueInput hands a keystroke message to the terminal's writer, starting one
// when it has none or its last one was retired.
func (c *connState) queueInput(terminalID string, in queuedInput) {
	w := c.writers[terminalID]
	if w == nil || w.retired {
		next := &inputWriter{queue: make(chan queuedInput, inputQueueDepth), done: make(chan struct{})}
		go next.run(c.mgr, terminalID, w)
		c.writers[terminalID] = next
		w = next
	}
	w.queue <- in
}

// closeAfterInput closes a once the keystrokes this connection queued for it
// are written, so a client that types and then switches away keeps its keys.
func (c *connState) closeAfterInput(terminalID string, a *attachment) {
	if w := c.writers[terminalID]; w == nil || w.retired {
		a.close()
		return
	}
	c.queueInput(terminalID, queuedInput{a: a, closeAfter: true})
}

// retireWriter closes terminalID's writer queue, so the writer exits once it
// has written what was queued, and forgets writers that already finished.
func (c *connState) retireWriter(terminalID string) {
	if w := c.writers[terminalID]; w != nil && !w.retired {
		close(w.queue)
		w.retired = true
	}
	for id, w := range c.writers {
		if !w.retired {
			continue
		}
		select {
		case <-w.done:
			delete(c.writers, id)
		default:
		}
	}
}

func (c *connState) handle(msg clientMsg) {
	switch msg.Ch {
	case chTerminal:
		c.handleTerminal(msg)
	case chSubscribe:
		c.handleSubscribe(msg)
	case chShellAgents:
		c.handleShellAgents(msg)
	case chPanes:
		c.handlePanes(msg)
	case chSystem:
		if msg.Type == msgPing {
			c.enqueue(serverMsg{Ch: chSystem, Type: msgPong})
		}
	}
}

func (c *connState) handleTerminal(msg clientMsg) {
	switch msg.Type {
	case msgOpen:
		c.openTerminal(msg.ID, msg.Rows, msg.Cols, msg.Role)
	case msgData:
		raw, err := base64.StdEncoding.DecodeString(msg.Data)
		if err != nil {
			return
		}
		release, ok := c.mgr.acquireSessionInput(msg.ID)
		if !ok {
			c.enqueue(serverMsg{Ch: chTerminal, ID: msg.ID, Type: msgError, Error: "session input is disabled while an exclusive session operation is in progress"})
			return
		}
		// A drain refuses input received while it is held, even if the write
		// itself would only run after the drain ends.
		a := c.lookup(msg.ID)
		if a == nil || c.mgr.inputRefused(msg.ID) {
			release()
			return
		}
		// Before the keystroke is queued, so a TUI resized for a phone's typist
		// has its SIGWINCH ahead of the key.
		if typedInput(raw) {
			c.mgr.noteTyped(msg.ID, c)
		}
		c.queueInput(msg.ID, queuedInput{a: a, raw: raw, release: release})
	case msgResize:
		// The client reports the grid it fits to; the manager arbitrates the shared
		// PTY's size across all viewers and resizes the attach Stream itself (see
		// reconcileLocked), so we do not resize this attachment directly here.
		c.mgr.updateTerminalSize(msg.ID, c, msg.Cols, msg.Rows, msg.Force)
	case msgClose:
		c.closeTerminal(msg.ID)
	}
}

// openTerminal opens this connection's own attach Stream for the pane. rows/cols
// are the client's grid from the open frame; the manager arbitrates the shared
// PTY size from it (see joinTerminal) and applies it to the Stream. role marks
// the client primary/secondary for that arbitration (empty = primary).
func (c *connState) openTerminal(id string, rows, cols uint16, role string) {
	if id == "" {
		c.enqueue(serverMsg{Ch: chTerminal, Type: msgError, Error: "missing terminal id"})
		return
	}
	c.mu.Lock()
	if _, ok := c.terms[id]; ok {
		c.mu.Unlock()
		return // already open on this conn; avoid a duplicate attach
	}
	c.mu.Unlock()

	// a is captured by onExit before assignment; safe because the attach loop —
	// the only thing that fires onExit — starts after the registration below.
	var a *attachment
	a = newAttachment(id, ports.RuntimeHandle{ID: id}, c.mgr.src,
		func() {
			c.enqueue(serverMsg{Ch: chTerminal, ID: id, Type: msgOpened})
		},
		func(data []byte) {
			c.enqueue(serverMsg{Ch: chTerminal, ID: id, Type: msgData, raw: data})
		},
		func() {
			// Clear the connection's entry for this id before sending exited so
			// a client that reopens the moment it sees exited finds no stale
			// entry and is served instead of dropped by the open guard. Guard on
			// identity: that reopen may already have installed a fresh
			// attachment under the same id, which must not be evicted.
			c.mu.Lock()
			if c.terms[id] == a {
				delete(c.terms, id)
			}
			c.mu.Unlock()
			c.mgr.leaveTerminal(id, c)
			c.enqueue(serverMsg{Ch: chTerminal, ID: id, Type: msgExited})
		},
		c.mgr.log)
	a.lockInput = func() func() { return c.mgr.lockInputFence(id) }
	a.onInputReplay = func(raw []byte) { c.mgr.recordInputAt(id, raw) }
	if err := c.mgr.track(a); err != nil {
		c.enqueue(serverMsg{Ch: chTerminal, ID: id, Type: msgError, Error: err.Error()})
		return
	}
	c.mu.Lock()
	c.terms[id] = a
	c.mu.Unlock()

	// Register with the shared-terminal arbiter, which sizes the attach Stream to
	// the authoritative grid (the open frame's rows/cols become this client's
	// requested size). An empty role means primary — the size-driving client.
	c.mgr.joinTerminal(id, c, a, cols, rows, role != roleSecondary)

	go func() {
		a.run(c.mgr.ctx)
		c.mgr.forget(a)
	}()
}

func (c *connState) closeTerminal(id string) {
	c.mu.Lock()
	a := c.terms[id]
	delete(c.terms, id)
	c.mu.Unlock()
	c.mgr.leaveTerminal(id, c)
	if a != nil {
		c.closeAfterInput(id, a)
	}
	c.retireWriter(id)
}

func (c *connState) lookup(id string) *attachment {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.terms[id]
}

func (c *connState) handleSubscribe(msg clientMsg) {
	if msg.Type != msgSubscribe || c.mgr.events == nil {
		return
	}
	c.mu.Lock()
	if c.unsubEvts != nil {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()

	unsub := c.mgr.events.Subscribe(func(e cdc.Event) {
		c.enqueue(serverMsg{
			Ch:   chSessions,
			Type: msgSnapshot,
			Session: &sessionUpdate{
				Seq:       e.Seq,
				ProjectID: e.ProjectID,
				SessionID: e.SessionID,
				EventType: string(e.Type),
			},
		})
	})
	c.mu.Lock()
	c.unsubEvts = unsub
	c.mu.Unlock()
}

func (c *connState) handleShellAgents(msg clientMsg) {
	c.mgr.shellAgentsMu.Lock()
	src := c.mgr.shellAgents
	c.mgr.shellAgentsMu.Unlock()
	if msg.Type != msgSubscribe || src == nil {
		return
	}
	c.mu.Lock()
	subscribed := c.unsubAgents != nil || c.closed
	c.mu.Unlock()
	if subscribed {
		return
	}
	unsub := src.SubscribeShellAgents(func(snapshot json.RawMessage) {
		c.enqueue(serverMsg{Ch: chShellAgents, Type: msgSnapshot, Agents: snapshot})
	})
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		unsub()
		return
	}
	c.unsubAgents = unsub
	c.mu.Unlock()
}

// handlePanes links the connection to the split-pane relay on "subscribe" and
// passes on its layout reports and command results.
func (c *connState) handlePanes(msg clientMsg) {
	if msg.Type == msgSubscribe {
		// Only the desktop app's own page drives panes. The terminal socket also
		// accepts local programs that send no Origin, and those must not be able
		// to receive pane requests or answer them.
		if !paneClientAllowed(c.conn) {
			return
		}
		c.mgr.panesMu.Lock()
		src := c.mgr.panes
		c.mgr.panesMu.Unlock()
		if src == nil {
			return
		}
		c.mu.Lock()
		subscribed := c.panes != nil || c.closed
		c.mu.Unlock()
		if subscribed {
			return
		}
		conn := src.ConnectPanes(func(command json.RawMessage) {
			c.enqueue(serverMsg{Ch: chPanes, Type: msgCommand, Command: command})
		})
		c.mu.Lock()
		if c.closed || c.panes != nil {
			c.mu.Unlock()
			conn.Close()
			return
		}
		c.panes = conn
		c.mu.Unlock()
		return
	}
	c.mu.Lock()
	conn := c.panes
	c.mu.Unlock()
	if conn == nil {
		return
	}
	switch msg.Type {
	case msgLayout:
		conn.Report(msg.SessionID, msg.Layout)
	case msgResult:
		conn.Resolve(msg.Result)
	}
}

// paneClientAllowed reports whether the connection may use the panes channel:
// the transport vouches for it by implementing AllowsPanes.
func paneClientAllowed(conn wsConn) bool {
	p, ok := conn.(interface{ AllowsPanes() bool })
	return ok && p.AllowsPanes()
}

// outQueue is the per-connection write queue. A buffered channel cannot serve
// both frame classes: control frames must never be dropped or block their
// caller, while PTY output must push back on its own read loop.
type outQueue struct {
	mu     sync.Mutex
	frames []serverMsg
	bytes  int
	wake   chan struct{}
	room   chan struct{}
}

func newOutQueue() *outQueue {
	return &outQueue{wake: make(chan struct{}, 1), room: make(chan struct{}, 1)}
}

// maxMergedData bounds one merged data frame.
const maxMergedData = 256 << 10

func (q *outQueue) push(msg serverMsg) {
	q.mu.Lock()
	// PTY output arrives in many small reads. Output queued behind the writer
	// for the same terminal joins the frame before it, so a burst is sent as a
	// few messages instead of thousands of tiny ones (each costing an envelope,
	// a base64 pass and a renderer write).
	if n := len(q.frames); n > 0 && msg.raw != nil {
		if last := &q.frames[n-1]; last.raw != nil && last.Ch == msg.Ch && last.ID == msg.ID &&
			last.Type == msg.Type && len(last.raw)+len(msg.raw) <= maxMergedData {
			last.raw = append(last.raw, msg.raw...)
			q.bytes += len(msg.raw)
			q.mu.Unlock()
			return
		}
	}
	if msg.raw != nil {
		msg.raw = append([]byte(nil), msg.raw...)
	}
	q.frames = append(q.frames, msg)
	q.bytes += len(msg.Data) + len(msg.raw)
	q.mu.Unlock()
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *outQueue) empty() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.frames) == 0
}

func (q *outQueue) full() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.bytes >= dataWatermark
}

func (q *outQueue) drain() []serverMsg {
	q.mu.Lock()
	frames := q.frames
	q.frames, q.bytes = nil, 0
	q.mu.Unlock()
	for i := range frames {
		if frames[i].raw != nil {
			frames[i].Data = base64.StdEncoding.EncodeToString(frames[i].raw)
			frames[i].raw = nil
		}
	}
	select {
	case q.room <- struct{}{}:
	default:
	}
	return frames
}

// enqueue pushes a frame to the writer. Data frames wait for room so the
// attachment's PTY read loop stalls and tmux throttles the producer; control
// frames never wait, because the CDC fan-out enqueues on one goroutine shared
// by every connection.
func (c *connState) enqueue(msg serverMsg) {
	for msg.Type == msgData && c.out.full() {
		select {
		case <-c.out.room:
		case <-c.ctx.Done():
			return
		}
	}
	c.out.push(msg)
}

func (c *connState) writeLoop(ctx context.Context, flushInterval time.Duration) {
	var lastWrite time.Time
	var pace *time.Timer
	defer func() {
		if pace != nil {
			pace.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.out.wake:
		}
		// A wake left over from frames an earlier drain already took has nothing
		// to pace or send.
		if c.out.empty() {
			continue
		}
		if wait := flushInterval - time.Since(lastWrite); wait > 0 {
			if pace == nil {
				pace = time.NewTimer(wait)
			} else {
				pace.Reset(wait)
			}
			select {
			case <-ctx.Done():
				return
			case <-pace.C:
			}
		}
		msgs := c.out.drain()
		if len(msgs) == 0 {
			// Not a write; counting it would hold back the next isolated frame.
			continue
		}
		for _, msg := range msgs {
			if err := c.conn.WriteJSON(ctx, msg); err != nil {
				c.cancel()
				return
			}
		}
		lastWrite = time.Now()
	}
}

func (c *connState) heartbeatLoop(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		return
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			pctx, cancel := context.WithTimeout(ctx, interval)
			err := c.conn.Ping(pctx)
			cancel()
			if err != nil {
				c.cancel()
				return
			}
		}
	}
}

func (c *connState) cleanup() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	attachments := make([]*attachment, 0, len(c.terms))
	ids := make([]string, 0, len(c.terms))
	for id, a := range c.terms {
		attachments = append(attachments, a)
		ids = append(ids, id)
	}
	c.terms = map[string]*attachment{}
	unsubEvts := c.unsubEvts
	c.unsubEvts = nil
	unsubAgents := c.unsubAgents
	c.unsubAgents = nil
	panes := c.panes
	c.panes = nil
	c.mu.Unlock()

	// Drop this connection from every shared terminal so the grid follows the
	// clients that remain (a disconnecting large client must let the PTY shrink
	// back to the smaller ones still attached).
	for _, id := range ids {
		c.mgr.leaveTerminal(id, c)
	}
	for i, a := range attachments {
		c.closeAfterInput(ids[i], a)
	}
	// The read loop has returned, so nothing queues input any more. Each
	// writer finishes what was queued (keystrokes, then closes) and exits.
	for _, w := range c.writers {
		if !w.retired {
			close(w.queue)
		}
	}
	if unsubEvts != nil {
		unsubEvts()
	}
	if unsubAgents != nil {
		unsubAgents()
	}
	if panes != nil {
		panes.Close()
	}
	_ = c.conn.Close("server: connection closed")
}
