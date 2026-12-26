// Package chromerelay lets the user's AO Cloud sessions drive this machine's
// own Chrome. The daemon opens one outbound WebSocket to AO Cloud
// (connectRemoteHostChromeRelay in contracts/cloud/openapi.yaml), so nothing
// listens for inbound connections and NAT is no obstacle. AO Cloud sends a
// cloud session's browser commands down it; each runs as a local Chrome-mode
// command (consent in Chrome, its own tab group, site policy) and its
// result goes back up.
//
// The relay is a draft behind AO_CLOUD_CHROME_RELAY, off by default.
package chromerelay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
)

// ProtocolVersion is the relay frame contract this machine speaks.
const ProtocolVersion = 1

const (
	// DefaultCommandTimeout outlasts Chrome's consent prompt on a cloud
	// session's first command.
	DefaultCommandTimeout = 130 * time.Second
	minCommandTimeout     = time.Second
	maxCommandTimeout     = 5 * time.Minute
	// maxInFlight bounds commands running at once; more are refused, never
	// queued, so a flood from the cloud cannot pile up work here.
	maxInFlight = 16
	// maxFrameBytes bounds one frame from AO Cloud. Commands are small;
	// results, which can carry screenshots, go the other way.
	maxFrameBytes = 16 << 20
	keepAlive     = 25 * time.Second
	statusPoll    = 2 * time.Second
	minBackoff    = time.Second
	maxBackoff    = time.Minute
	// refusedWait spaces attempts AO Cloud refused outright: the machine is
	// not linked, or the deployment has no relay. Neither changes quickly.
	refusedWait = 10 * time.Minute
	// stableAfter is how long a connection must last before a drop counts as
	// new trouble rather than more of the same, resetting the backoff.
	stableAfter = 30 * time.Second
	// endSessionTimeout bounds an end-session: the session's running
	// commands stopping in Chrome, then its teardown.
	endSessionTimeout = 45 * time.Second
)

// Executor runs relayed commands. *browser.Service implements it.
type Executor interface {
	ExecuteRelayed(ctx context.Context, cloudSessionID, action string, args map[string]interface{}) (browserruntime.Result, error)
	EndRelayed(ctx context.Context, cloudSessionID string) error
}

// ErrRefused marks a dial AO Cloud answered but refused: the machine is not
// linked to an account, or the deployment has no relay. The client waits
// refusedWait before asking again.
var ErrRefused = errors.New("chrome relay refused")

// Dialer opens one relay connection, authenticated as this machine.
type Dialer func(ctx context.Context) (*websocket.Conn, error)

// Client keeps the relay connection up and serves it.
type Client struct {
	Dial   Dialer
	Exec   Executor
	Chrome func() browserruntime.Status
	Log    *slog.Logger
	// Link names the account link connections run under, "" when unlinked. A
	// connection ends once it changes: AO Cloud admitted it for the old one.
	Link func() (string, error)

	// Test seams.
	sleep      func(ctx context.Context, d time.Duration) bool
	keepAlive  time.Duration
	statusPoll time.Duration
}

// Error is a relayed command's failure, in the browser's own codes.
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// cloudFrame is a ChromeRelayCloudFrame.
type cloudFrame struct {
	Type        string                 `json:"type"`
	RequestID   string                 `json:"requestId,omitempty"`
	SessionID   string                 `json:"sessionId,omitempty"`
	SessionName string                 `json:"sessionName,omitempty"`
	Action      string                 `json:"action,omitempty"`
	Args        map[string]interface{} `json:"args,omitempty"`
	TimeoutMs   int                    `json:"timeoutMs,omitempty"`
}

// hostFrame is a ChromeRelayHostFrame.
type hostFrame struct {
	Type            string      `json:"type"`
	Version         int         `json:"version,omitempty"`
	ChromeConnected *bool       `json:"chromeConnected,omitempty"`
	ClientVersion   string      `json:"clientVersion,omitempty"`
	RequestID       string      `json:"requestId,omitempty"`
	OK              *bool       `json:"ok,omitempty"`
	Result          interface{} `json:"result,omitempty"`
	Error           *Error      `json:"error,omitempty"`
	HostMs          *float64    `json:"hostMs,omitempty"`
}

// Run keeps a relay connection up until ctx ends, reconnecting with backoff.
func (c *Client) Run(ctx context.Context) {
	log := c.log()
	backoff := minBackoff
	for ctx.Err() == nil {
		conn, err := c.Dial(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			wait := jitter(backoff)
			if errors.Is(err, ErrRefused) {
				wait = refusedWait
				log.Info("chrome relay: not available", "reason", err, "retryIn", wait)
			} else {
				log.Warn("chrome relay: connect failed", "err", err, "retryIn", wait)
				backoff = min(2*backoff, maxBackoff)
			}
			if !c.wait(ctx, wait) {
				return
			}
			continue
		}
		log.Info("chrome relay: connected")
		started := time.Now()
		err = c.Serve(ctx, conn)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) >= stableAfter {
			backoff = minBackoff
		}
		wait := jitter(backoff)
		log.Warn("chrome relay: disconnected", "err", err, "retryIn", wait)
		backoff = min(2*backoff, maxBackoff)
		if !c.wait(ctx, wait) {
			return
		}
	}
}

// Serve runs one relay connection until it fails or ctx ends. It always
// closes conn.
func (c *Client) Serve(ctx context.Context, conn *websocket.Conn) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	conn.SetReadLimit(maxFrameBytes)
	defer func() { _ = conn.CloseNow() }()

	s := &session{client: c, conn: conn, inFlight: map[string]context.CancelFunc{}}
	if c.Link != nil {
		link, err := c.Link()
		if err != nil {
			return fmt.Errorf("read account link: %w", err)
		}
		s.link = link
	}
	defer s.cancelAll()

	status := c.chromeStatus()
	connected := status.Connected
	if err := s.send(ctx, hostFrame{Type: "hello", Version: ProtocolVersion, ChromeConnected: &connected, ClientVersion: status.ClientVersion}); err != nil {
		return fmt.Errorf("send hello: %w", err)
	}

	errs := make(chan error, 2)
	go func() {
		defer sentryobs.RecoverBackground()
		errs <- s.watch(ctx, status)
	}()
	go func() {
		defer sentryobs.RecoverBackground()
		errs <- s.read(ctx)
	}()
	err := <-errs
	cancel()
	// Closing unblocks the reader; waiting for it means no command starts
	// after cancelAll has run.
	_ = conn.CloseNow()
	<-errs
	return err
}

type session struct {
	client *Client
	conn   *websocket.Conn
	link   string

	mu       sync.Mutex
	inFlight map[string]context.CancelFunc
	wg       sync.WaitGroup
}

func (s *session) read(ctx context.Context) error {
	for {
		_, data, err := s.conn.Read(ctx)
		if err != nil {
			return fmt.Errorf("read: %w", err)
		}
		var frame cloudFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			s.client.log().Warn("chrome relay: malformed frame dropped", "err", err)
			continue
		}
		switch frame.Type {
		case "command":
			s.start(ctx, frame)
		case "cancel":
			s.mu.Lock()
			if stop, ok := s.inFlight[frame.RequestID]; ok {
				stop()
			}
			s.mu.Unlock()
		case "ping":
			if err := s.send(ctx, hostFrame{Type: "pong", RequestID: frame.RequestID}); err != nil {
				return fmt.Errorf("send pong: %w", err)
			}
		case "end-session":
			s.wg.Add(1)
			go func() {
				defer sentryobs.RecoverBackground()
				defer s.wg.Done()
				// Ending waits for the session's running commands to stop
				// in Chrome before its tab group closes.
				endCtx, cancel := context.WithTimeout(ctx, endSessionTimeout)
				defer cancel()
				if err := s.client.Exec.EndRelayed(endCtx, frame.SessionID); err != nil {
					s.client.log().Warn("chrome relay: end session", "session", frame.SessionID, "err", err)
				}
			}()
		default:
			// Newer frame types are ignored, so AO Cloud can add them first.
		}
	}
}

// start runs one command in its own goroutine and answers it.
func (s *session) start(ctx context.Context, frame cloudFrame) {
	if frame.RequestID == "" {
		return
	}
	timeout := DefaultCommandTimeout
	if frame.TimeoutMs > 0 {
		timeout = min(max(time.Duration(frame.TimeoutMs)*time.Millisecond, minCommandTimeout), maxCommandTimeout)
	}
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	s.mu.Lock()
	_, duplicate := s.inFlight[frame.RequestID]
	busy := len(s.inFlight) >= maxInFlight
	if !duplicate && !busy {
		s.inFlight[frame.RequestID] = cancel
	}
	s.mu.Unlock()
	if duplicate {
		cancel()
		return
	}
	if busy {
		cancel()
		s.client.log().Info("chrome relay: command refused, too many running", "session", fmt.Sprintf("%.64s", frame.SessionID))
		_ = s.answer(ctx, frame.RequestID, nil, &Error{Code: "BROWSER_RELAY_BUSY", Message: "The user's machine is running too many cloud browser commands; try again"}, 0)
		return
	}
	s.wg.Add(1)
	go func() {
		defer sentryobs.RecoverBackground()
		defer s.wg.Done()
		defer func() {
			s.mu.Lock()
			delete(s.inFlight, frame.RequestID)
			s.mu.Unlock()
			cancel()
		}()
		started := time.Now()
		result, err := s.client.Exec.ExecuteRelayed(cmdCtx, frame.SessionID, frame.Action, frame.Args)
		hostMs := float64(time.Since(started).Microseconds()) / 1000
		var value interface{}
		var failure *Error
		if err != nil {
			failure = errorOf(cmdCtx, err)
		} else {
			value = result.Value
		}
		if err := s.answer(ctx, frame.RequestID, value, failure, hostMs); err != nil && ctx.Err() == nil {
			s.client.log().Warn("chrome relay: send result", "err", err)
		}
	}()
}

func (s *session) answer(ctx context.Context, requestID string, value interface{}, failure *Error, hostMs float64) error {
	ok := failure == nil
	return s.send(ctx, hostFrame{Type: "result", RequestID: requestID, OK: &ok, Result: value, Error: failure, HostMs: &hostMs})
}

// watch keeps the connection alive and reports Chrome connecting or
// disconnecting.
func (s *session) watch(ctx context.Context, last browserruntime.Status) error {
	ping := time.NewTicker(s.client.keepAliveEvery())
	defer ping.Stop()
	poll := time.NewTicker(s.client.statusEvery())
	defer poll.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ping.C:
			pingCtx, cancel := context.WithTimeout(ctx, keepAlive)
			err := s.conn.Ping(pingCtx)
			cancel()
			if err != nil {
				return fmt.Errorf("keepalive: %w", err)
			}
		case <-poll.C:
			if s.client.Link != nil {
				if link, err := s.client.Link(); err == nil && (link == "" || link != s.link) {
					return errors.New("the machine's account link changed")
				}
			}
			now := s.client.chromeStatus()
			if now.Connected == last.Connected && now.ClientVersion == last.ClientVersion {
				continue
			}
			last = now
			connected := now.Connected
			if err := s.send(ctx, hostFrame{Type: "status", ChromeConnected: &connected, ClientVersion: now.ClientVersion}); err != nil {
				return fmt.Errorf("send status: %w", err)
			}
		}
	}
}

func (s *session) send(ctx context.Context, frame hostFrame) error {
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	writeCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return s.conn.Write(writeCtx, websocket.MessageText, data)
}

func (s *session) cancelAll() {
	s.mu.Lock()
	for _, stop := range s.inFlight {
		stop()
	}
	s.mu.Unlock()
	s.wg.Wait()
}

// errorOf turns a command failure into the code the cloud session sees.
func errorOf(cmdCtx context.Context, err error) *Error {
	var api *apierr.Error
	if errors.As(err, &api) {
		return &Error{Code: api.Code, Message: api.Message}
	}
	var command browserruntime.CommandError
	if errors.As(err, &command) {
		return &Error{Code: command.Code, Message: command.Message}
	}
	switch {
	case errors.Is(err, browserruntime.ErrUnavailable):
		return &Error{Code: "BROWSER_CHROME_UNAVAILABLE", Message: "The user's Chrome is not connected to Orchestrator"}
	case errors.Is(cmdCtx.Err(), context.DeadlineExceeded):
		return &Error{Code: "BROWSER_RELAY_TIMEOUT", Message: "The command did not finish in time on the user's machine"}
	case errors.Is(err, context.Canceled):
		return &Error{Code: "BROWSER_RELAY_CANCELLED", Message: "The command was cancelled"}
	}
	return &Error{Code: "BROWSER_RELAY_FAILED", Message: "The command failed on the user's machine"}
}

func (c *Client) log() *slog.Logger {
	if c.Log == nil {
		return slog.Default()
	}
	return c.Log
}

func (c *Client) chromeStatus() browserruntime.Status {
	if c.Chrome == nil {
		return browserruntime.Status{}
	}
	return c.Chrome()
}

func (c *Client) wait(ctx context.Context, d time.Duration) bool {
	if c.sleep != nil {
		return c.sleep(ctx, d)
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (c *Client) keepAliveEvery() time.Duration {
	if c.keepAlive > 0 {
		return c.keepAlive
	}
	return keepAlive
}

func (c *Client) statusEvery() time.Duration {
	if c.statusPoll > 0 {
		return c.statusPoll
	}
	return statusPoll
}

// jitter spreads reconnects by ±20% so machines do not reconnect in step
// after an AO Cloud deploy.
func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64())) //nolint:gosec // Reconnect jitter, not a secret.
}

// RefusedStatus reports whether an HTTP status from the relay handshake is
// AO Cloud refusing this machine rather than a passing failure.
func RefusedStatus(code int) bool {
	return code == http.StatusUnauthorized || code == http.StatusNotFound
}
