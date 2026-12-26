package browser

import (
	"context"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
)

// RelaySessionPrefix names the local browser session a relayed cloud session
// runs as. The prefix keeps cloud sessions apart from local ones in the
// extension's consent list, its tab groups and the daemon's audit log. No
// local session id holds a colon, so a cloud id never matches one.
const RelaySessionPrefix = "cloud:"

var relaySessionPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// relayRefused are actions a relayed cloud session may not run in the user's
// Chrome: choosing a browser and reading the profile belong to local
// sessions, saved credentials never leave this machine, and DevTools would open
// on the user's screen.
var relayRefused = map[string]struct{}{
	"target": {}, "profile": {}, "fill-secret": {}, "login": {},
	"devtools-open": {}, "devtools-close": {},
}

const (
	// relaySettle bounds how long a cancelled relayed command may keep the
	// session's teardown waiting for Chrome to stop it. The extension answers
	// a cancel at once, and the broker's liveness check drops a wedged one
	// well within this.
	relaySettle = 30 * time.Second
	// relayTeardownTimeout bounds the teardown a session's last command runs
	// once it finishes after the session ended.
	relayTeardownTimeout = 10 * time.Second
	// relayEndedFor is how long an ended cloud session's commands keep being
	// refused. Cloud session ids are not reused; this only bounds memory.
	relayEndedFor = 24 * time.Hour
)

// settlingRuntime is a runtime that can wait, on cancel, until the browser has
// stopped the command. The Chrome broker is one.
type settlingRuntime interface {
	ExecuteSettled(ctx context.Context, settle time.Duration, sessionID domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error)
}

// relayTracker orders each relayed session's commands against its teardown.
// The extension runs commands concurrently, and a command that is still
// running can recreate the session's tab group after a teardown removed it.
// So once a session ends, it takes no new commands, its running ones are
// cancelled, and the teardown runs only after Chrome has answered every one
// of them.
type relayTracker struct {
	mu       sync.Mutex
	sessions map[domain.SessionID]*relaySession
}

type relaySession struct {
	running map[uint64]context.CancelFunc
	next    uint64
	endedAt time.Time
	// tornDown is closed once the teardown after the end has run.
	tornDown chan struct{}
	err      error
}

func (r *relayTracker) sessionLocked(id domain.SessionID) *relaySession {
	if r.sessions == nil {
		r.sessions = map[domain.SessionID]*relaySession{}
	}
	rs := r.sessions[id]
	if rs == nil {
		rs = &relaySession{running: map[uint64]context.CancelFunc{}}
		r.sessions[id] = rs
	}
	return rs
}

// pruneLocked forgets idle live sessions, which hold nothing, and sessions
// that ended long ago and are torn down.
func (r *relayTracker) pruneLocked(now time.Time) {
	for id, rs := range r.sessions {
		if len(rs.running) > 0 {
			continue
		}
		if rs.endedAt.IsZero() {
			delete(r.sessions, id)
			continue
		}
		if now.Sub(rs.endedAt) < relayEndedFor {
			continue
		}
		select {
		case <-rs.tornDown:
			delete(r.sessions, id)
		default:
		}
	}
}

// RelaySessionID returns the local browser session a cloud session runs as,
// or an error when the id is not a plain cloud session id.
func RelaySessionID(cloudSessionID string) (domain.SessionID, error) {
	if !relaySessionPattern.MatchString(cloudSessionID) {
		return "", apierr.Invalid("INVALID_ARGUMENT", "The cloud session id is not valid", nil)
	}
	return domain.SessionID(RelaySessionPrefix + cloudSessionID), nil
}

// ExecuteRelayed runs one command from an AO Cloud session in the user's own
// Chrome, for the Chrome relay. The cloud session has no local session row,
// so there is no capability to check: the relay connection is the machine's
// own, opened only when the user turned the relay on, and AO Cloud sends it
// only the commands of sessions the machine's account owns. Everything else is
// a Chrome-mode command: the extension asks the user to allow the session on
// its first command, keeps it in its own tab group, and applies the user's
// site policy. A session that ended takes no more commands.
func (s *Service) ExecuteRelayed(ctx context.Context, cloudSessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	sessionID, err := RelaySessionID(cloudSessionID)
	if err != nil {
		return browserruntime.Result{}, err
	}
	if s.chrome == nil {
		return browserruntime.Result{}, apierr.Unavailable("BROWSER_CHROME_UNAVAILABLE", "Chrome mode is not available on the user's machine")
	}
	action = strings.ToLower(strings.TrimSpace(action))
	_, known := actions[action]
	audited := action
	if !known {
		audited = "unsupported"
	}
	// The user's real identity acts: one audit line per command, refused ones
	// too, never its arguments, which can hold typed text.
	s.log.Info("browser chrome relay command", "session", sessionID, "action", audited)
	if !known {
		return browserruntime.Result{}, apierr.Invalid("BROWSER_ACTION_UNSUPPORTED", "Unsupported browser action", nil)
	}
	if _, refused := relayRefused[action]; refused {
		return browserruntime.Result{}, apierr.Forbidden("BROWSER_RELAY_ACTION_FORBIDDEN",
			"Cloud sessions cannot run "+action+" in the user's Chrome")
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	s.relay.mu.Lock()
	rs := s.relay.sessionLocked(sessionID)
	if !rs.endedAt.IsZero() {
		s.relay.mu.Unlock()
		return browserruntime.Result{}, apierr.Conflict("BROWSER_RELAY_SESSION_ENDED", "This cloud session has ended", nil)
	}
	id := rs.next
	rs.next++
	rs.running[id] = cancel
	s.relay.mu.Unlock()
	defer s.finishRelayed(sessionID, rs, id)

	if settling, ok := s.chrome.(settlingRuntime); ok {
		return settling.ExecuteSettled(ctx, relaySettle, sessionID, action, args)
	}
	return s.chrome.Execute(ctx, sessionID, action, args)
}

// finishRelayed drops a finished command and, when it was the last one of a
// session that ended meanwhile, runs that session's teardown.
func (s *Service) finishRelayed(sessionID domain.SessionID, rs *relaySession, id uint64) {
	s.relay.mu.Lock()
	delete(rs.running, id)
	last := !rs.endedAt.IsZero() && len(rs.running) == 0
	s.relay.mu.Unlock()
	if last {
		ctx, cancel := context.WithTimeout(context.Background(), relayTeardownTimeout)
		defer cancel()
		s.tearDownRelayed(ctx, sessionID, rs)
	}
}

// forceDestroyer tears a session down and, when the browser is not
// connected, keeps the teardown queued until it reconnects. The Chrome broker
// is one.
type forceDestroyer interface {
	ForceDestroySession(ctx context.Context, sessionID domain.SessionID) error
}

func (s *Service) tearDownRelayed(ctx context.Context, sessionID domain.SessionID, rs *relaySession) {
	var err error
	switch chrome := s.chrome.(type) {
	case forceDestroyer:
		// Chrome may be disconnected right now; the end must still close the
		// tab group and revoke the session's consent once it reconnects.
		err = chrome.ForceDestroySession(ctx, sessionID)
	case sessionDestroyer:
		err = chrome.DestroySession(ctx, sessionID)
	}
	if err != nil {
		s.log.Warn("browser chrome relay: close ended session", "session", sessionID, "err", err)
	}
	s.relay.mu.Lock()
	rs.err = err
	s.relay.mu.Unlock()
	close(rs.tornDown)
}

// EndRelayed closes a cloud session's tab group in the user's Chrome once AO
// Cloud reports the session gone. The session takes no new commands from
// then on; its running commands are cancelled, and the tab group closes once
// Chrome has stopped all of them, so none can reopen it. It returns when the
// teardown ran, or with ctx's error while commands are still stopping (the
// teardown then still runs when the last one finishes).
func (s *Service) EndRelayed(ctx context.Context, cloudSessionID string) error {
	sessionID, err := RelaySessionID(cloudSessionID)
	if err != nil {
		return err
	}
	if s.chrome == nil {
		return nil
	}
	now := time.Now()
	s.relay.mu.Lock()
	s.relay.pruneLocked(now)
	rs := s.relay.sessionLocked(sessionID)
	first := rs.endedAt.IsZero()
	if first {
		rs.endedAt = now
		rs.tornDown = make(chan struct{})
		for _, stop := range rs.running {
			stop()
		}
	}
	idle := first && len(rs.running) == 0
	tornDown := rs.tornDown
	s.relay.mu.Unlock()

	if idle {
		// The teardown gets its own bounded context, as the last command's
		// does: the caller's ends only this wait. A cancelled caller must not
		// fail a teardown that then counts as done.
		go func() {
			defer sentryobs.RecoverBackground()
			teardownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), relayTeardownTimeout)
			defer cancel()
			s.tearDownRelayed(teardownCtx, sessionID, rs)
		}()
	}
	select {
	case <-tornDown:
		s.relay.mu.Lock()
		defer s.relay.mu.Unlock()
		return rs.err
	case <-ctx.Done():
		return ctx.Err()
	}
}
