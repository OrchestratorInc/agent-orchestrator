package browser

import (
	"context"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// RelaySessionPrefix names the local browser session a relayed cloud session
// runs as. The prefix keeps cloud sessions apart from local ones in the
// extension's consent list, its tab groups and the daemon's audit log.
const RelaySessionPrefix = "cloud-"

var relaySessionPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// relayRefused are actions a relayed cloud session may not run in the user's
// Chrome: choosing a browser and reading the profile belong to local
// sessions, saved credentials never leave this machine, app highlights draw on
// the desktop app, and DevTools would open on the user's screen.
var relayRefused = map[string]struct{}{
	"target": {}, "profile": {}, "fill-secret": {}, "login": {},
	"app-highlight": {}, "devtools-open": {}, "devtools-close": {},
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
// site policy.
func (s *Service) ExecuteRelayed(ctx context.Context, cloudSessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	sessionID, err := RelaySessionID(cloudSessionID)
	if err != nil {
		return browserruntime.Result{}, err
	}
	if s.chrome == nil {
		return browserruntime.Result{}, apierr.Unavailable("BROWSER_CHROME_UNAVAILABLE", "Chrome mode is not available on the user's machine")
	}
	action = strings.ToLower(strings.TrimSpace(action))
	if _, ok := actions[action]; !ok {
		return browserruntime.Result{}, apierr.Invalid("BROWSER_ACTION_UNSUPPORTED", "Unsupported browser action", nil)
	}
	if _, refused := relayRefused[action]; refused {
		return browserruntime.Result{}, apierr.Forbidden("BROWSER_RELAY_ACTION_FORBIDDEN",
			"Cloud sessions cannot run "+action+" in the user's Chrome")
	}
	// The user's real identity acts: one audit line per command, never its
	// arguments, which can hold typed text.
	s.log.Info("browser chrome relay command", "session", sessionID, "action", action)
	return s.chrome.Execute(ctx, sessionID, action, args)
}

// EndRelayed closes a cloud session's tab group in the user's Chrome once AO
// Cloud reports the session gone.
func (s *Service) EndRelayed(ctx context.Context, cloudSessionID string) error {
	sessionID, err := RelaySessionID(cloudSessionID)
	if err != nil {
		return err
	}
	destroyer, ok := s.chrome.(sessionDestroyer)
	if s.chrome == nil || !ok {
		return nil
	}
	return destroyer.DestroySession(ctx, sessionID)
}
