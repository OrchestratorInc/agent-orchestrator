// Package browser owns authorization and dispatch for session-scoped browser
// commands. HTTP controllers remain transport-only adapters.
package browser

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

var actions = map[string]struct{}{
	"open": {}, "snapshot": {}, "act": {}, "click": {}, "dblclick": {}, "focus": {}, "fill": {}, "type": {}, "press": {},
	"hover": {}, "highlight": {}, "unhighlight": {}, "scrollintoview": {}, "drag": {}, "tabs": {}, "tab-new": {},
	"tab-select": {}, "tab-close": {}, "scroll": {}, "select": {}, "check": {},
	"uncheck": {}, "get": {}, "wait": {}, "screenshot": {}, "network-start": {},
	"network-status": {}, "network-list": {}, "network-stop": {}, "network-clear": {},
	"console": {}, "errors": {}, "frame": {}, "dialog": {},
	"devtools-open": {}, "devtools-close": {}, "target": {}, "profile": {},
	"fill-secret": {}, "login": {}, "app-highlight": {},
}

// AppHighlightTargets are the parts of the desktop app `ao app highlight` can
// outline. Named, not CSS selectors, so a redesign cannot break an agent's
// prompt; each is a data-ao-target attribute in the renderer.
var AppHighlightTargets = []string{"add-project", "new-session", "new-chat", "board", "settings-agents", "mobile-pair", "cloud-sign-in"}

// AppHighlightNoteMax caps the note shown beside the outline, in characters.
const AppHighlightNoteMax = 80

type sessionReader interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
}

type runtime interface {
	Status() browserruntime.Status
	Execute(ctx context.Context, sessionID domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error)
}

// Lender is the runtime a lending Mac serves while its browser row is on.
type Lender interface {
	runtime
	Serving(kind string) (mac string, on bool)
}

// Service validates worker ownership and lifecycle state before dispatching to
// the session's browser runtime: the Electron panel by default, or the user's
// Chrome through the AO extension when the session chose it.
type Service struct {
	sessions  sessionReader
	runtime   runtime
	authority *Authority

	chrome  runtime
	targets *TargetStore
	log     *slog.Logger

	approvals       approvalGate
	approvalTimeout time.Duration
	// describeTimeout caps how long a runtime may take to describe a target,
	// so a stuck read (a hidden tab's capture) never delays the prompt.
	describeTimeout time.Duration
	remote          RemoteBrowser
	lender          Lender
	// approvalsErr is why the gate could not load. While set, actions that
	// may need approval are refused rather than run unasked.
	approvalsErr error
}

// New creates a browser service.
func New(sessions sessionReader, runtime runtime, authority *Authority) *Service {
	return &Service{sessions: sessions, runtime: runtime, authority: authority}
}

// UseChrome enables the Chrome extension runtime. Sessions opt in with the
// "target" action; their choice persists in targets.
func (s *Service) UseChrome(chrome runtime, targets *TargetStore, log *slog.Logger) {
	if log == nil {
		log = slog.Default()
	}
	s.chrome = chrome
	s.targets = targets
	s.log = log
}

// UseLender runs this computer's browser steps on a lending Mac while its
// browser row is on.
func (s *Service) UseLender(l Lender) {
	s.lender = l
}

func (s *Service) lent() (string, bool) {
	if s.lender == nil {
		return "", false
	}
	return s.lender.Serving("browser")
}

// Status returns transport state after validating the session owner.
func (s *Service) Status(ctx context.Context, sessionID domain.SessionID, capability string) (browserruntime.Status, error) {
	if err := s.authorize(ctx, sessionID, capability); err != nil {
		return browserruntime.Status{}, err
	}
	target := s.targetFor(sessionID)
	var status browserruntime.Status
	if _, on := s.lent(); on {
		status = s.lender.Status()
	} else {
		status = s.runtimeFor(target).Status()
	}
	status.Target = target
	return status, nil
}

func (s *Service) targetFor(sessionID domain.SessionID) string {
	if s.chrome == nil {
		return TargetPanel
	}
	return s.targets.Get(sessionID)
}

func (s *Service) runtimeFor(target string) runtime {
	if target == TargetChrome && s.chrome != nil {
		return s.chrome
	}
	return s.runtime
}

// Execute validates ownership and dispatches one supported action.
func (s *Service) Execute(
	ctx context.Context,
	sessionID domain.SessionID,
	capability string,
	action string,
	args map[string]interface{},
) (browserruntime.Result, string, error) {
	action = strings.ToLower(strings.TrimSpace(action))
	session, err := s.authorizedSession(ctx, sessionID, capability)
	if err != nil {
		return browserruntime.Result{}, action, err
	}
	if _, ok := actions[action]; !ok {
		return browserruntime.Result{}, action, apierr.Invalid(
			"BROWSER_ACTION_UNSUPPORTED",
			"Unsupported browser action",
			nil,
		)
	}
	if action == "target" {
		result, err := s.target(sessionID, args)
		return result, action, err
	}
	if action == "app-highlight" {
		if session.RequestedOutput != domain.RequestedOutputOnboarding {
			return browserruntime.Result{}, action, apierr.Forbidden("APP_HIGHLIGHT_FORBIDDEN", "Only onboarding chat sessions can highlight the desktop app")
		}
		// Outlines part of the desktop app itself, never a page: always the
		// desktop runtime, whichever browser the session drives, and nothing
		// to approve since it only draws.
		if err := validateAppHighlight(args); err != nil {
			return browserruntime.Result{}, action, err
		}
		result, err := s.runtime.Execute(ctx, sessionID, action, args)
		return result, action, err
	}
	if mac, on := s.lent(); on {
		if _, ok := credentialActions[action]; ok {
			return browserruntime.Result{}, action, browserruntime.CommandError{Code: "LEND_ACTION_REFUSED", Message: action + " can't run while " + mac + " lends its browser."}
		}
		result, err := s.lender.Execute(ctx, sessionID, action, args)
		return result, action, err
	}
	target := s.targetFor(sessionID)
	if action == "profile" && target == TargetChrome {
		// Chrome mode drives the user's own Chrome, signed in as they are.
		return browserruntime.Result{Value: map[string]interface{}{
			"profileId": nil, "profileName": "your Chrome", "persistent": true,
		}}, action, nil
	}
	if _, ok := credentialActions[action]; ok && target == TargetChrome {
		return browserruntime.Result{}, action, apierr.Invalid(
			"BROWSER_VAULT_CHROME_UNSUPPORTED",
			"Saved credentials fill only in the Orchestrator Browser panel for now",
			nil,
		)
	}
	if target == TargetChrome {
		// Chrome mode acts with the user's real identity; keep an audit line
		// per command (never arguments, which can hold typed text).
		s.log.Info("browser chrome command", "session", sessionID, "action", action)
	}
	rt := s.runtimeFor(target)
	// Consequential actions (pay, send, post, delete...) wait for the user.
	args, err = s.preflight(ctx, sessionID, rt, action, args)
	if err != nil {
		return browserruntime.Result{}, action, err
	}
	if _, ok := credentialActions[action]; ok {
		stamped, final, err := s.credentialPreflight(ctx, session, rt, action, args)
		if err != nil || final != nil {
			if final == nil {
				final = &browserruntime.Result{}
			}
			return *final, action, err
		}
		args = stamped
	}
	result, err := rt.Execute(ctx, sessionID, action, args)
	return result, action, err
}

// ApprovalsUnavailable records that the approval gate could not load. Until a
// gate is installed, consequential actions fail with
// BROWSER_APPROVAL_UNAVAILABLE instead of running unasked.
func (s *Service) ApprovalsUnavailable(err error) {
	s.approvalsErr = err
}

// target reads or changes which browser the session's commands go to.
func (s *Service) target(sessionID domain.SessionID, args map[string]interface{}) (browserruntime.Result, error) {
	if requested, ok := args["target"]; ok {
		target, _ := requested.(string)
		target = strings.ToLower(strings.TrimSpace(target))
		if !ValidTarget(target) {
			return browserruntime.Result{}, apierr.Invalid("INVALID_ARGUMENT", "target must be panel or chrome", nil)
		}
		if target == TargetChrome && s.chrome == nil {
			return browserruntime.Result{}, apierr.Invalid("BROWSER_CHROME_UNAVAILABLE", "Chrome mode is not available in this daemon", nil)
		}
		if s.chrome != nil {
			if err := s.targets.Set(sessionID, target); err != nil {
				return browserruntime.Result{}, err
			}
		}
	}
	target := s.targetFor(sessionID)
	status := s.runtimeFor(target).Status()
	return browserruntime.Result{Value: map[string]interface{}{
		"target":        target,
		"transport":     status.Transport,
		"connected":     status.Connected,
		"client":        status.Client,
		"clientVersion": status.ClientVersion,
	}}, nil
}

type sessionDestroyer interface {
	DestroySession(ctx context.Context, sessionID domain.SessionID) error
}

type forceSessionDestroyer interface {
	ForceDestroySession(ctx context.Context, sessionID domain.SessionID) error
}

// Lifecycle tears down a session's browser state in every runtime and forgets
// its target. It implements the session manager's browser lifecycle hook.
type Lifecycle struct {
	Panel   sessionDestroyer
	Chrome  sessionDestroyer
	Lender  sessionDestroyer
	Targets *TargetStore
}

// DestroySession releases the session in every runtime that may hold it.
func (l Lifecycle) DestroySession(ctx context.Context, sessionID domain.SessionID) error {
	return l.destroy(ctx, sessionID, false)
}

// ForceDestroySession tears down the session in every runtime without retaining visible panel views.
func (l Lifecycle) ForceDestroySession(ctx context.Context, sessionID domain.SessionID) error {
	return l.destroy(ctx, sessionID, true)
}

func (l Lifecycle) destroy(ctx context.Context, sessionID domain.SessionID, force bool) error {
	errs := make([]error, 0, 4)
	for _, destroyer := range []sessionDestroyer{l.Panel, l.Chrome, l.Lender} {
		if destroyer == nil {
			continue
		}
		if force {
			if forced, ok := destroyer.(forceSessionDestroyer); ok {
				errs = append(errs, forced.ForceDestroySession(ctx, sessionID))
				continue
			}
		}
		errs = append(errs, destroyer.DestroySession(ctx, sessionID))
	}
	errs = append(errs, l.Targets.Delete(sessionID))
	return errors.Join(errs...)
}

func (s *Service) authorize(ctx context.Context, sessionID domain.SessionID, capability string) error {
	_, err := s.authorizedSession(ctx, sessionID, capability)
	return err
}

func (s *Service) authorizedSession(ctx context.Context, sessionID domain.SessionID, capability string) (domain.Session, error) {
	session, err := s.sessions.Get(ctx, sessionID)
	if err != nil {
		return domain.Session{}, err
	}
	if session.IsTerminated {
		return domain.Session{}, apierr.Conflict("SESSION_TERMINATED", "Session is terminated", nil)
	}
	if s.authority == nil || !s.authority.Valid(
		sessionID,
		strings.TrimSpace(capability),
		session.Metadata.BrowserCapabilityVerifier,
	) {
		return domain.Session{}, apierr.Forbidden("BROWSER_CAPABILITY_INVALID", "Browser capability is invalid")
	}
	return session, nil
}

func validateAppHighlight(args map[string]interface{}) error {
	target, _ := args["target"].(string)
	if !slices.Contains(AppHighlightTargets, target) {
		return apierr.Invalid("INVALID_ARGUMENT", "target must be one of: "+strings.Join(AppHighlightTargets, ", "), nil)
	}
	if note, ok := args["note"]; ok {
		text, isString := note.(string)
		if !isString || utf8.RuneCountInString(text) > AppHighlightNoteMax {
			return apierr.Invalid("INVALID_ARGUMENT", fmt.Sprintf("note must be text of at most %d characters", AppHighlightNoteMax), nil)
		}
	}
	return nil
}
