// Package browserruntime brokers browser commands between the loopback daemon
// and the Electron process that owns AO's per-session WebContentsView targets.
package browserruntime

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

const (
	// ProtocolVersion identifies the daemon-to-Electron browser bridge contract.
	// v3 adds broker-issued ping frames answered by pong; v4 adds the
	// "run" command; v2 peers (desktop builds older than the heartbeat) are
	// still accepted and simply not probed.
	ProtocolVersion = 4
	// minLivenessProtocolVersion is the oldest protocol that answers ping frames.
	minLivenessProtocolVersion = 3
	// minSupportedProtocolVersion is the oldest hello the broker accepts, so a
	// freshly built daemon keeps working against a not-yet-upgraded desktop app.
	minSupportedProtocolVersion = 2
	// RuntimeTokenStdinEnv tells an app-spawned daemon to read its token once
	// from the inherited private stdin pipe instead of an environment variable.
	RuntimeTokenStdinEnv = "AO_BROWSER_RUNTIME_TOKEN_STDIN" //nolint:gosec // Environment variable name, not a credential.
	// RuntimeAddressEnv carries the exact listener address into running.json so
	// Electron never has to duplicate the backend's platform-specific naming.
	RuntimeAddressEnv     = "AO_BROWSER_RUNTIME_ADDRESS"
	helloTimeout          = 5 * time.Second
	helloReplyTimeout     = time.Second
	runtimeReconnectGrace = 2 * time.Second
	maxRuntimeFrameBytes  = 8 << 20
	// maxCommandBytes is the desktop's own limit for one command
	// (MAX_COMMAND_BYTES in browser-runtime-link.ts): it drops the connection
	// every session shares on a longer one.
	maxCommandBytes = 1 << 20
)

// ReadRuntimeToken reads the one-line token handoff used by the desktop app.
// The token is never placed in a file, command line, or daemon environment, and
// the daemon does not pass the consumed stdin handle to worker processes.
func ReadRuntimeToken(r io.Reader) (string, error) {
	const maxTokenBytes = 256
	line, err := bufio.NewReader(io.LimitReader(r, maxTokenBytes+1)).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", errors.Errorf("read browser runtime token: %w", err)
	}
	token := strings.TrimSpace(line)
	if token == "" {
		return "", errors.New("browser runtime token handoff was empty")
	}
	if len(token) > maxTokenBytes {
		return "", errors.New("browser runtime token handoff was too long")
	}
	return token, nil
}

// ErrUnavailable indicates that no Electron browser runtime can accept a command.
var ErrUnavailable = errors.New("browser runtime is unavailable")

// ErrReconnecting indicates that the desktop runtime is temporarily between
// connections. It wraps ErrUnavailable so existing callers retain the
// unavailable classification while newer callers can offer a retry action.
var ErrReconnecting = errors.New("browser runtime is reconnecting")

// ErrUnresponsive is the disconnect cause recorded when the runtime stops
// answering liveness pings.
var ErrUnresponsive = errors.New("browser runtime is unresponsive")

// ErrProtocolUpgradeRequired indicates that the connected desktop runtime speaks
// an older wire protocol without the requested action ("run" needs v4).
var ErrProtocolUpgradeRequired = errors.New("browser runtime protocol upgrade required")

// errCommandTooLarge refuses one command the desktop would drop the shared
// connection over.
var errCommandTooLarge = CommandError{
	Code:    "BROWSER_COMMAND_TOO_LARGE",
	Message: "The command is larger than the 1 MiB the browser accepts. Send a shorter script or less text at once",
}

// livenessConfig tunes the broker heartbeat. A runtime whose desktop process
// wedged (busy event loop, system sleep, wedged network stack) keeps its
// socket open but stops answering pings, so the stall check — not the socket
// state — is what actually detects a dead bridge.
type livenessConfig struct {
	interval   time.Duration
	stallLimit time.Duration
}

var defaultLiveness = livenessConfig{interval: 5 * time.Second, stallLimit: 15 * time.Second}

// Status describes whether a runtime is connected to the browser command broker.
type Status struct {
	Connected   bool
	ConnectedAt time.Time
	// Transport names the runtime kind this broker serves.
	Transport string
	// Client and ClientVersion are what the connected runtime reported in its
	// hello, for example the AO Chrome extension and its version.
	Client        string
	ClientVersion string
	// ProtocolVersion is the negotiated wire protocol version of the active peer
	// (0 when disconnected).
	ProtocolVersion int
	// RunAvailable reports whether the active peer can execute "run".
	RunAvailable bool
	// Target is set by the session router: which browser the session uses.
	Target string
	// RunsOn names the lending Mac while one serves this runtime.
	RunsOn string
}

// Command is one session-scoped operation sent to the Electron browser runtime.
type Command struct {
	RequestID string                 `json:"requestId"`
	SessionID domain.SessionID       `json:"sessionId"`
	Action    string                 `json:"action"`
	Args      map[string]interface{} `json:"args,omitempty"`
}

// CommandError is a stable browser failure returned by the Electron runtime.
type CommandError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e CommandError) Error() string {
	if e.Code == "" {
		return e.Message
	}
	return fmt.Sprintf("%s (%s)", e.Message, e.Code)
}

// Result contains the correlated response to a browser command.
type Result struct {
	RequestID string
	Value     interface{}
}

type wireMessage struct {
	Type    string `json:"type"`
	Version int    `json:"version,omitempty"`
	Token   string `json:"token,omitempty"`
	// Client and ClientVersion are optional hello metadata.
	Client        string                 `json:"client,omitempty"`
	ClientVersion string                 `json:"clientVersion,omitempty"`
	RequestID     string                 `json:"requestId,omitempty"`
	SessionID     domain.SessionID       `json:"sessionId,omitempty"`
	Action        string                 `json:"action,omitempty"`
	Args          map[string]interface{} `json:"args,omitempty"`
	OK            bool                   `json:"ok,omitempty"`
	Result        json.RawMessage        `json:"result,omitempty"`
	Error         *CommandError          `json:"error,omitempty"`
	Rows          []string               `json:"rows,omitempty"`
	Run           bool                   `json:"run,omitempty"`
}

type pendingResult struct {
	value interface{}
	err   error
}

type pendingCommand struct {
	ch        chan pendingResult
	conn      net.Conn
	sessionID domain.SessionID
	action    string
	ctx       context.Context
	cancel    context.CancelFunc
}

// Broker owns the single active Electron runtime connection. Commands are
// correlated by request id, so independent AO sessions may use the bridge
// concurrently without sharing browser targets or results.
type Broker struct {
	log *slog.Logger

	mu                    sync.Mutex
	conn                  net.Conn
	connDone              chan struct{}
	closeConnDone         func()
	connGen               uint64
	connectedAt           time.Time
	pending               map[string]*pendingCommand
	pendingForceDestroys  map[domain.SessionID]struct{}
	drainingForceDestroys bool
	writeGate             chan struct{}
	writing               net.Conn
	connectionChanged     chan struct{}
	token                 string
	transport             string
	client                string
	clientVersion         string
	protocolVersion       int
	runAvailable          bool
	verifyPeer            func(net.Conn) error
	exclusive             bool
	pongAt                time.Time
	onRows                func(net.Conn, []string)
	admit                 func(net.Conn, []string) bool

	liveness livenessConfig
}

// New creates an empty browser command broker.
func New(log *slog.Logger, token ...string) *Broker {
	if log == nil {
		log = slog.Default()
	}
	gate := make(chan struct{}, 1)
	gate <- struct{}{}
	runtimeToken := ""
	if len(token) > 0 {
		runtimeToken = token[0]
	}
	return &Broker{
		log:                  log,
		pending:              make(map[string]*pendingCommand),
		pendingForceDestroys: make(map[domain.SessionID]struct{}),
		writeGate:            gate,
		connectionChanged:    make(chan struct{}),
		token:                runtimeToken,
		transport:            TransportElectron,
		liveness:             defaultLiveness,
	}
}

// TransportElectron is the desktop app's WebContentsView runtime.
const TransportElectron = "electron-webcontents-debugger"

// SetTransport names the runtime kind this broker serves. Call before Serve.
func (b *Broker) SetTransport(name string) {
	b.mu.Lock()
	b.transport = name
	b.mu.Unlock()
}

// SetExclusive makes the first connected runtime keep the bridge: a second
// runtime is told it was rejected and closed instead of replacing the first.
// The Chrome runtime uses this so two Chrome profiles cannot keep displacing
// each other. Call before Serve.
func (b *Broker) SetExclusive(exclusive bool) {
	b.mu.Lock()
	b.exclusive = exclusive
	b.mu.Unlock()
}

// SetPeerVerifier installs a check that runs on every accepted connection
// before its hello is read. A failing check closes the connection. Call
// before Serve.
func (b *Broker) SetPeerVerifier(verify func(net.Conn) error) {
	b.mu.Lock()
	b.verifyPeer = verify
	b.mu.Unlock()
}

// OnRows is called with the connection and the rows a lending runtime reports
// in its hello and in every later rows message. Call before ServeConn.
func (b *Broker) OnRows(fn func(conn net.Conn, rows []string)) {
	b.mu.Lock()
	b.onRows = fn
	b.mu.Unlock()
}

// OnHello decides whether a connection whose hello is valid replaces the
// current one; false refuses it. Call before ServeConn.
func (b *Broker) OnHello(admit func(conn net.Conn, rows []string) bool) {
	b.mu.Lock()
	b.admit = admit
	b.mu.Unlock()
}

func (b *Broker) reportRows(conn net.Conn, rows []string) {
	b.mu.Lock()
	fn := b.onRows
	b.mu.Unlock()
	if fn != nil {
		fn(conn, rows)
	}
}

// ServeConn serves one already-accepted runtime connection and returns when it ends.
func (b *Broker) ServeConn(ctx context.Context, conn net.Conn) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	b.serveConn(ctx, conn)
}

// NewToken returns a per-daemon-launch secret used to authenticate the desktop
// browser runtime before it can replace the active bridge connection.
func NewToken() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", errors.Errorf("generate browser runtime token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// Status returns the current Electron runtime connection state.
func (b *Broker) Status() Status {
	b.mu.Lock()
	defer b.mu.Unlock()
	return Status{
		Connected:       b.conn != nil,
		ConnectedAt:     b.connectedAt,
		Transport:       b.transport,
		Client:          b.client,
		ClientVersion:   b.clientVersion,
		ProtocolVersion: b.protocolVersion,
		RunAvailable:    b.runAvailable,
	}
}

// Execute sends one browser command to the connected Electron runtime.
func (b *Broker) Execute(ctx context.Context, sessionID domain.SessionID, action string, args map[string]interface{}) (Result, error) {
	requestID := uuid.NewString()
	resultCh := make(chan pendingResult, 1)
	cmdCtx, cmdCancel := context.WithCancel(ctx)
	defer cmdCancel()

	// Registered before the wait, so CancelSession also stops a command that is
	// still waiting for the desktop to reconnect.
	cmd := &pendingCommand{ch: resultCh, sessionID: sessionID, action: action, ctx: cmdCtx, cancel: cmdCancel}
	b.mu.Lock()
	b.pending[requestID] = cmd
	b.mu.Unlock()
	defer b.removePending(requestID)

	var conn net.Conn
	var connDone <-chan struct{}
	for {
		var err error
		conn, err = b.waitForConnection(cmdCtx)
		if err != nil {
			return Result{}, err
		}
		b.mu.Lock()
		if b.pending[requestID] != cmd { // CancelSession took it as the desktop connected.
			b.mu.Unlock()
			return Result{}, context.Canceled
		}
		if b.conn == conn {
			if action == "run" && b.protocolVersion < ProtocolVersion {
				b.mu.Unlock()
				return Result{}, ErrProtocolUpgradeRequired
			}
			cmd.conn = conn
			connDone = b.connDone
			b.mu.Unlock()
			break
		}
		b.mu.Unlock()
	}

	msg := wireMessage{
		Type:      "command",
		RequestID: requestID,
		SessionID: sessionID,
		Action:    action,
		Args:      args,
	}
	if outcome, err := b.writeFrame(cmdCtx, conn, msg); err != nil {
		// Classify cancellation before removePending cancels cmdCtx so a
		// transport write failure is never misreported as context.Canceled.
		// On writePartial, writeFrame already disconnected conn (canceling
		// cmdCtx via failPending), so rely on writeFrame's classified err.
		canceled := errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
		cancelErr := err
		if outcome != writePartial && cmdCtx.Err() != nil {
			canceled = true
			cancelErr = cmdCtx.Err()
		}
		b.removePending(requestID)
		if errors.Is(err, errCommandTooLarge) {
			return Result{}, errCommandTooLarge
		}
		if ctx.Err() == nil {
			// A connection detached mid-write already answered this command.
			select {
			case result := <-resultCh:
				if result.err != nil {
					return Result{}, result.err
				}
			default:
			}
		}
		if canceled {
			return Result{}, cancelErr
		}
		b.disconnect(conn, errors.Errorf("write browser command: %w", err))
		return Result{}, ErrUnavailable
	}

	select {
	case result := <-resultCh:
		if result.err != nil {
			return Result{}, result.err
		}
		return Result{RequestID: requestID, Value: result.value}, nil
	case <-cmdCtx.Done():
		b.removePending(requestID)
		// If resolve or failPending already buffered a terminal result before
		// canceling cmdCtx, return that result instead of sending a cancel frame.
		select {
		case result := <-resultCh:
			if result.err != nil {
				return Result{}, result.err
			}
			return Result{RequestID: requestID, Value: result.value}, nil
		default:
		}
		// The caller waits a second at most; on a busy connection the frame
		// still goes out once its turn comes.
		sent := make(chan struct{})
		go func() {
			defer close(sent)
			b.sendCancel(conn, connDone, requestID)
		}()
		select {
		case <-sent:
		case <-time.After(time.Second):
		}
		return Result{}, cmdCtx.Err()
	}
}

// sendCancel tells the desktop to stop requestID, waiting for its turn to write
// until conn goes away. The desktop ignores it for a command that has finished.
func (b *Broker) sendCancel(conn net.Conn, connDone <-chan struct{}, requestID string) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-connDone:
			cancel()
		case <-ctx.Done():
		}
	}()
	// Only disconnect if writeFrame corrupted stream framing (writePartial,
	// which writeFrame already tears down). A writeNone failure (such as a
	// zero-byte write failure) must not drop the shared desktop socket and fail
	// other sessions' in-flight commands; genuinely dead connections are cleaned
	// up by serveConn / runLiveness.
	outcome, err := b.writeFrame(ctx, conn, wireMessage{Type: "cancel", RequestID: requestID})
	if err != nil {
		b.log.Warn("browser runtime cancel frame failed", "requestId", requestID, "err", err)
		if outcome == writePartial {
			b.disconnect(conn, errors.Errorf("write browser cancel: %w", err))
		}
	}
}

// CancelSession cancels all active pending commands for sessionID, skipping
// internal session teardown (__destroy-session). Cancellation runs outside b.mu
// so no I/O or callbacks happen while the broker lock is held.
func (b *Broker) CancelSession(sessionID domain.SessionID) int {
	if sessionID == "" {
		return 0
	}
	b.mu.Lock()
	var cancels []context.CancelFunc
	for requestID, cmd := range b.pending {
		if cmd.sessionID != sessionID || cmd.action == "__destroy-session" {
			continue
		}
		delete(b.pending, requestID)
		cancels = append(cancels, cmd.cancel)
	}
	b.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
	return len(cancels)
}

// DestroySession implements sessionmanager.BrowserLifecycle. It bypasses the
// public browser action allowlist but still uses the authenticated runtime
// transport, so session teardown does not depend on a mounted renderer panel.
func (b *Broker) DestroySession(ctx context.Context, sessionID domain.SessionID) error {
	_, err := b.Execute(ctx, sessionID, "__destroy-session", nil)
	if errors.Is(err, ErrUnavailable) {
		return nil
	}
	return err
}

// ForceDestroySession tears down sessionID's browser view even if it is currently visible.
func (b *Broker) ForceDestroySession(ctx context.Context, sessionID domain.SessionID) error {
	b.mu.Lock()
	gen := b.connGen
	b.mu.Unlock()
	_, err := b.Execute(ctx, sessionID, "__destroy-session", map[string]any{"force": true})
	if err == nil {
		b.clearPendingForceDestroy(sessionID)
		return nil
	}
	b.queuePendingForceDestroy(sessionID, gen)
	if errors.Is(err, ErrUnavailable) {
		return nil
	}
	return err
}

func (b *Broker) clearPendingForceDestroy(sessionID domain.SessionID) {
	b.mu.Lock()
	delete(b.pendingForceDestroys, sessionID)
	b.mu.Unlock()
}

func (b *Broker) queuePendingForceDestroy(sessionID domain.SessionID, failedGen uint64) {
	b.mu.Lock()
	if b.pendingForceDestroys == nil {
		b.pendingForceDestroys = make(map[domain.SessionID]struct{})
	}
	b.pendingForceDestroys[sessionID] = struct{}{}
	if b.conn != nil && b.connGen != failedGen {
		b.triggerPendingForceDestroyDrainLocked()
	}
	b.mu.Unlock()
}

func (b *Broker) triggerPendingForceDestroyDrainLocked() {
	if b.conn == nil || b.drainingForceDestroys || len(b.pendingForceDestroys) == 0 {
		return
	}
	b.drainingForceDestroys = true
	conn := b.conn
	connDone := b.connDone
	go b.drainPendingForceDestroys(conn, connDone)
}

func (b *Broker) drainPendingForceDestroys(conn net.Conn, connDone <-chan struct{}) {
	attempted := make(map[domain.SessionID]struct{})
	for {
		b.mu.Lock()
		if b.conn != conn {
			b.drainingForceDestroys = false
			if b.conn != nil && len(b.pendingForceDestroys) > 0 {
				b.triggerPendingForceDestroyDrainLocked()
			}
			b.mu.Unlock()
			return
		}
		batch := make([]domain.SessionID, 0, len(b.pendingForceDestroys))
		for id := range b.pendingForceDestroys {
			if _, seen := attempted[id]; !seen {
				batch = append(batch, id)
			}
		}
		if len(batch) == 0 {
			b.drainingForceDestroys = false
			b.mu.Unlock()
			return
		}
		b.mu.Unlock()

		for _, id := range batch {
			attempted[id] = struct{}{}
			callCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			stopWatch := make(chan struct{})
			go func() {
				select {
				case <-connDone:
					cancel()
				case <-stopWatch:
				}
			}()
			_, err := b.Execute(callCtx, id, "__destroy-session", map[string]any{"force": true})
			close(stopWatch)
			cancel()
			if err == nil {
				b.clearPendingForceDestroy(id)
				continue
			}
			b.mu.Lock()
			stillSame := b.conn == conn
			b.mu.Unlock()
			if !stillSame {
				break
			}
		}
	}
}

// Serve accepts Electron runtime connections until ctx is cancelled. A new
// valid runtime replaces an older connection and fails its in-flight commands;
// this makes renderer reload/restart recovery deterministic.
func (b *Broker) Serve(ctx context.Context, ln net.Listener) error {
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil //nolint:nilerr // listener closure is the expected shutdown path
			}
			return errors.Errorf("accept browser runtime: %w", err)
		}
		go b.serveConn(ctx, conn)
	}
}

func (b *Broker) serveConn(ctx context.Context, conn net.Conn) {
	b.mu.Lock()
	verify := b.verifyPeer
	b.mu.Unlock()
	if verify != nil {
		if err := verify(conn); err != nil {
			b.log.Warn("browser runtime peer rejected", "transport", b.transport, "err", err)
			_ = conn.Close()
			return
		}
	}
	_ = conn.SetReadDeadline(time.Now().Add(helloTimeout))
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 64*1024), maxRuntimeFrameBytes)
	if !scanner.Scan() {
		_ = conn.Close()
		return
	}
	// Answer every hello explicitly, so the runtime knows whether it was accepted
	// instead of guessing from how long the socket stays open (#6466). Older
	// runtimes ignore both frames.
	helloFrame := scanner.Bytes()
	if rejection := helloRejection(helloFrame, b.token); rejection != nil {
		_ = writeHelloReply(conn, wireMessage{Type: "hello-rejected", Error: rejection})
		_ = conn.Close()
		return
	}
	var hello wireMessage
	_ = json.Unmarshal(helloFrame, &hello) // validated by helloRejection
	if b.busy() {
		_ = writeHelloReply(conn, wireMessage{Type: "hello-rejected", Error: errRuntimeBusy})
		_ = conn.Close()
		return
	}
	b.mu.Lock()
	admit := b.admit
	b.mu.Unlock()
	if admit != nil && !admit(conn, hello.Rows) {
		_ = writeHelloReply(conn, wireMessage{Type: "hello-rejected", Error: errRuntimeBusy})
		_ = conn.Close()
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	// Nothing else can write to conn until it is published below, so hello-ok is
	// always the first frame the runtime reads.
	if err := writeHelloReply(conn, wireMessage{Type: "hello-ok"}); err != nil {
		_ = conn.Close()
		return
	}

	b.mu.Lock()
	if b.exclusive && b.conn != nil {
		// Another runtime connected while this one was being accepted.
		b.mu.Unlock()
		frame, _ := json.Marshal(wireMessage{Type: "rejected", Error: errRuntimeBusy})
		_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
		_, _ = conn.Write(append(frame, '\n'))
		_ = conn.Close()
		return
	}
	connDone := make(chan struct{})
	closeConnDone := sync.OnceFunc(func() { close(connDone) })
	defer closeConnDone()

	old := b.conn
	oldClose := b.closeConnDone
	b.conn = conn
	b.connDone = connDone
	b.closeConnDone = closeConnDone
	b.connGen++
	b.connectedAt = time.Now().UTC()
	b.client = hello.Client
	b.clientVersion = hello.ClientVersion
	b.protocolVersion = hello.Version
	b.runAvailable = hello.Run
	b.signalConnectionChangedLocked()
	pending := b.takePendingLocked()
	// v3+ runtimes are probed; v2 peers keep their connection but are never pinged.
	if hello.Version >= minLivenessProtocolVersion {
		b.pongAt = time.Now()
	}
	b.mu.Unlock()
	if oldClose != nil {
		oldClose()
	}
	if old != nil && old != conn {
		_ = old.Close()
	}
	failPending(pending, ErrUnavailable)
	b.reportRows(conn, hello.Rows)
	b.log.Info("browser runtime connected", "transport", b.transport, "client", hello.Client, "clientVersion", hello.ClientVersion, "protocolVersion", hello.Version)
	b.mu.Lock()
	b.triggerPendingForceDestroyDrainLocked()
	b.mu.Unlock()

	if hello.Version >= minLivenessProtocolVersion {
		go b.runLiveness(ctx, conn)
	}

	go func() {
		<-ctx.Done()
		_ = conn.Close()
	}()

	for scanner.Scan() {
		var msg wireMessage
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			continue
		}
		if msg.Type == "pong" {
			b.mu.Lock()
			if b.conn == conn {
				b.pongAt = time.Now()
			}
			b.mu.Unlock()
			continue
		}
		if msg.Type == "rows" {
			b.reportRows(conn, msg.Rows)
			continue
		}
		if msg.Type != "result" || msg.RequestID == "" {
			continue
		}
		b.resolve(msg)
	}
	b.disconnect(conn, scanner.Err())
}

// runLiveness probes a protocol v3 runtime until the connection goes away. An
// unanswered ping does not immediately fail the peer — the stall check is what
// declares it unresponsive — because a healthy runtime answers pings from its
// socket read loop regardless of how busy its command pipeline is.
func (b *Broker) runLiveness(ctx context.Context, conn net.Conn) {
	ticker := time.NewTicker(b.liveness.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		b.mu.Lock()
		replaced := b.conn != conn
		stalled := time.Since(b.pongAt) > b.liveness.stallLimit
		b.mu.Unlock()
		if replaced {
			return
		}
		if stalled {
			b.disconnect(conn, ErrUnresponsive)
			return
		}
		pingCtx, cancel := context.WithTimeout(ctx, time.Second)
		outcome, err := b.writeFrame(pingCtx, conn, wireMessage{Type: "ping"})
		cancel()
		if err != nil {
			b.log.Debug("browser runtime ping failed", "err", err)
			if outcome == writePartial {
				b.disconnect(conn, errors.Errorf("write browser ping: %w", err))
				return
			}
		}
	}
}

type writeOutcome int

const (
	writeNone writeOutcome = iota
	writePartial
	writeComplete
)

func (b *Broker) writeFrame(ctx context.Context, conn net.Conn, msg wireMessage) (writeOutcome, error) {
	if err := ctx.Err(); err != nil {
		return writeNone, err
	}
	select {
	case <-ctx.Done():
		return writeNone, ctx.Err()
	case <-b.writeGate:
	}
	defer func() { b.writeGate <- struct{}{} }()
	b.mu.Lock()
	if b.conn != conn && (msg.Type == "command" || msg.Type == "cancel") {
		b.mu.Unlock()
		return writeNone, ErrUnavailable
	}
	if msg.Type == "command" {
		if _, queued := b.pending[msg.RequestID]; !queued { // CancelSession took it before it was sent.
			b.mu.Unlock()
			return writeNone, context.Canceled
		}
	}
	deadline := time.Now().Add(30 * time.Second)
	if requested, ok := ctx.Deadline(); ok && requested.Before(deadline) {
		deadline = requested
	}
	if err := conn.SetWriteDeadline(deadline); err != nil {
		b.mu.Unlock()
		return writeNone, err
	}
	b.writing = conn
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		b.writing = nil
		b.mu.Unlock()
	}()
	interruptDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		_ = conn.SetWriteDeadline(time.Now())
		close(interruptDone)
	})
	frame, err := json.Marshal(msg)
	if err == nil && len(frame)+1 > maxRuntimeFrameBytes {
		err = errors.Errorf("browser runtime frame exceeds %d bytes", maxRuntimeFrameBytes)
	}
	if err == nil && msg.Type == "command" && len(frame) > maxCommandBytes {
		err = errCommandTooLarge
	}
	totalWritten := 0
	if err == nil {
		frame = append(frame, '\n')
		for len(frame) > 0 && err == nil {
			var written int
			written, err = conn.Write(frame)
			totalWritten += written
			if written == 0 && err == nil {
				err = io.ErrShortWrite
				break
			}
			frame = frame[written:]
		}
	}
	writeDone := err == nil && len(frame) == 0
	if !stop() {
		<-interruptDone
	}
	_ = conn.SetWriteDeadline(time.Time{})
	// Once the complete frame reached the runtime, let Execute observe a
	// simultaneous cancellation and send the matching cancel frame. Returning
	// ctx.Err here would make the delivered command impossible to cancel —
	// Execute would bail out of the error path without writing the cancel
	// frame, hanging any test/client waiting to read it.
	if writeDone {
		return writeComplete, nil
	}
	outcome := writeNone
	if totalWritten > 0 {
		outcome = writePartial
	}
	// The write failed. Surface a context error when applicable rather than
	// a raw i/o timeout. The write deadline (derived from the context
	// deadline) and the context's own timer are independent — the write
	// deadline can fire microseconds before the context timer, so ctx.Err()
	// may still be nil when we reach here.
	writeErr := err
	if ctx.Err() != nil {
		writeErr = ctx.Err()
	} else if requested, ok := ctx.Deadline(); ok && !time.Now().Before(requested) {
		writeErr = context.DeadlineExceeded
	}
	if outcome == writePartial {
		// Invalidate and close the corrupted connection before defer releases
		// b.writeGate so no waiting writer can append bytes onto the partial line.
		if b.detach(conn) {
			b.log.Warn("browser runtime disconnected", "err", errors.Errorf("write partial browser frame: %w", writeErr))
		}
		_ = conn.Close()
	}
	return outcome, writeErr
}

var errRuntimeBusy = &CommandError{Code: "BROWSER_RUNTIME_BUSY", Message: "Another browser runtime is already connected"}

// busy reports whether an exclusive broker already has a runtime.
func (b *Broker) busy() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.exclusive && b.conn != nil
}

// helloRejection reports why a runtime's first frame is not an acceptable hello,
// or nil if it is.
func helloRejection(frame []byte, token string) *CommandError {
	var hello wireMessage
	switch {
	case json.Unmarshal(frame, &hello) != nil || hello.Type != "hello":
		return &CommandError{Code: "BROWSER_RUNTIME_BAD_HELLO", Message: "first frame was not a hello"}
	case hello.Version < minSupportedProtocolVersion || hello.Version > ProtocolVersion:
		return &CommandError{
			Code:    "BROWSER_RUNTIME_PROTOCOL_MISMATCH",
			Message: fmt.Sprintf("daemon speaks browser runtime protocol %d-%d, runtime sent %d", minSupportedProtocolVersion, ProtocolVersion, hello.Version),
		}
	case !validRuntimeToken(token, hello.Token):
		return &CommandError{
			Code:    "BROWSER_RUNTIME_TOKEN_REJECTED",
			Message: "browser runtime token does not match the one this daemon was started with",
		}
	}
	return nil
}

func writeHelloReply(conn net.Conn, msg wireMessage) error {
	frame, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	if err := conn.SetWriteDeadline(time.Now().Add(helloReplyTimeout)); err != nil {
		return err
	}
	defer func() { _ = conn.SetWriteDeadline(time.Time{}) }()
	_, err = conn.Write(append(frame, '\n'))
	return err
}

func validRuntimeToken(expected, actual string) bool {
	if expected == "" {
		return actual == ""
	}
	return hmac.Equal([]byte(expected), []byte(actual))
}

func (b *Broker) resolve(msg wireMessage) {
	b.mu.Lock()
	cmd := b.pending[msg.RequestID]
	delete(b.pending, msg.RequestID)
	b.mu.Unlock()
	if cmd == nil {
		return
	}
	var res pendingResult
	if !msg.OK {
		if msg.Error == nil {
			msg.Error = &CommandError{Code: "BROWSER_COMMAND_FAILED", Message: "Browser command failed"}
		}
		res = pendingResult{err: *msg.Error}
	} else {
		var value interface{} = map[string]interface{}{}
		if len(msg.Result) > 0 && string(msg.Result) != "null" {
			if err := json.Unmarshal(msg.Result, &value); err != nil {
				res = pendingResult{err: CommandError{Code: "BROWSER_RUNTIME_PROTOCOL_ERROR", Message: "Browser runtime returned an invalid result"}}
			} else {
				res = pendingResult{value: value}
			}
		} else {
			res = pendingResult{value: value}
		}
	}
	cmd.ch <- res
	cmd.cancel()
}

// Detach stops sending commands to conn and fails the ones in flight on it,
// without closing it, so its owner can close it with its own status. A write
// under way on conn is cut short, and Detach returns only once it has ended.
func (b *Broker) Detach(conn net.Conn) bool {
	if !b.detach(conn) {
		return false
	}
	<-b.writeGate
	b.writeGate <- struct{}{}
	return true
}

// detach is Detach without the wait, for a writer that holds writeGate itself.
func (b *Broker) detach(conn net.Conn) bool {
	b.mu.Lock()
	if b.conn != conn {
		b.mu.Unlock()
		return false
	}
	closeConnDone := b.closeConnDone
	b.conn = nil
	b.connDone = nil
	b.closeConnDone = nil
	b.connectedAt = time.Time{}
	b.client = ""
	b.clientVersion = ""
	b.protocolVersion = 0
	b.runAvailable = false
	b.signalConnectionChangedLocked()
	pending := b.takePendingLocked()
	if b.writing == conn {
		_ = conn.SetWriteDeadline(time.Now())
	}
	b.mu.Unlock()
	if closeConnDone != nil {
		closeConnDone()
	}
	failPending(pending, ErrUnavailable)
	return true
}

func (b *Broker) disconnect(conn net.Conn, cause error) {
	if !b.Detach(conn) {
		return
	}
	_ = conn.Close()
	if cause != nil && !errors.Is(cause, io.EOF) && !errors.Is(cause, net.ErrClosed) {
		b.log.Warn("browser runtime disconnected", "err", cause)
	} else {
		b.log.Info("browser runtime disconnected")
	}
}

func (b *Broker) waitForConnection(ctx context.Context) (net.Conn, error) {
	waitCtx, cancel := context.WithTimeout(ctx, runtimeReconnectGrace)
	defer cancel()
	for {
		b.mu.Lock()
		conn := b.conn
		changed := b.connectionChanged
		b.mu.Unlock()
		if conn != nil {
			return conn, nil
		}
		select {
		case <-waitCtx.Done():
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, errors.Errorf("%w: %w", ErrReconnecting, ErrUnavailable)
		case <-changed:
		}
	}
}

func (b *Broker) signalConnectionChangedLocked() {
	close(b.connectionChanged)
	b.connectionChanged = make(chan struct{})
}

func (b *Broker) removePending(requestID string) {
	b.mu.Lock()
	cmd := b.pending[requestID]
	delete(b.pending, requestID)
	b.mu.Unlock()
	if cmd != nil {
		cmd.cancel()
	}
}

// takePendingLocked takes the commands sent to a connection. The ones still
// waiting for a connection stay.
func (b *Broker) takePendingLocked() map[string]*pendingCommand {
	taken := make(map[string]*pendingCommand)
	for requestID, cmd := range b.pending {
		if cmd.conn != nil {
			taken[requestID] = cmd
			delete(b.pending, requestID)
		}
	}
	return taken
}

func failPending(pending map[string]*pendingCommand, err error) {
	for _, cmd := range pending {
		cmd.ch <- pendingResult{err: err}
		cmd.cancel()
	}
}
