// Package browser owns authorization and dispatch for session-scoped browser
// commands. HTTP controllers remain transport-only adapters.
package browser

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

const (
	minRunTimeoutMS  = 1
	maxRunTimeoutMS  = 120_000
	maxRunTitleChars = 200
)

var actions = map[string]struct{}{
	"open": {}, "snapshot": {}, "act": {}, "click": {}, "dblclick": {}, "focus": {}, "fill": {}, "type": {}, "press": {},
	"hover": {}, "highlight": {}, "unhighlight": {}, "scrollintoview": {}, "drag": {}, "tabs": {}, "tab-new": {},
	"tab-select": {}, "tab-close": {}, "scroll": {}, "select": {}, "check": {},
	"uncheck": {}, "get": {}, "wait": {}, "screenshot": {}, "network-start": {},
	"network-status": {}, "network-list": {}, "network-stop": {}, "network-clear": {},
	"console": {}, "errors": {}, "frame": {}, "dialog": {},
	"devtools-open": {}, "devtools-close": {}, "target": {}, "profile": {},
	"fill-secret": {}, "login": {}, "run": {},
}

type sessionReader interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
}

type runtime interface {
	Status() browserruntime.Status
	Execute(ctx context.Context, sessionID domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error)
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

	approvals         approvalGate
	approvalsDisabled bool
	approvalTimeout   time.Duration
	// describeTimeout caps how long a runtime may take to describe a target,
	// so a stuck read (a hidden tab's capture) never delays the prompt.
	describeTimeout time.Duration
	remote          RemoteBrowser
	// approvalsErr is why the gate could not load. While set, actions that
	// may need approval are refused rather than run unasked.
	approvalsErr error
	// usage keeps local counts for ao.usage.browser_runs. Nil records nothing.
	usage UsageRecorder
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

// Status returns transport state after validating the session owner.
func (s *Service) Status(ctx context.Context, sessionID domain.SessionID, capability string) (browserruntime.Status, error) {
	if err := s.authorize(ctx, sessionID, capability); err != nil {
		return browserruntime.Status{}, err
	}
	target := s.targetFor(sessionID)
	status := s.runtimeFor(target).Status()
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
	// Usage counts only authorized, supported commands, so a caller cannot
	// grow another session's counts or invent an action name.
	started := time.Now()
	result, err := s.execute(ctx, session, sessionID, action, args)
	if action != "target" {
		s.recordUsage(ctx, sessionID, action, started, result, err)
	}
	if action == "run" {
		stripRunStats(result)
	}
	return result, action, err
}

func (s *Service) execute(
	ctx context.Context,
	session domain.Session,
	sessionID domain.SessionID,
	action string,
	args map[string]interface{},
) (browserruntime.Result, error) {
	if action == "target" {
		result, err := s.target(sessionID, args)
		return result, err
	}
	target := s.targetFor(sessionID)
	if action == "profile" && target == TargetChrome {
		// Chrome mode drives the user's own Chrome, signed in as they are.
		return browserruntime.Result{Value: map[string]interface{}{
			"profileId": nil, "profileName": "your Chrome", "persistent": true,
		}}, nil
	}
	if _, ok := credentialActions[action]; ok && target == TargetChrome {
		return browserruntime.Result{}, apierr.Invalid(
			"BROWSER_VAULT_CHROME_UNSUPPORTED",
			"Saved credentials fill only in the Orchestrator Browser panel for now",
			nil,
		)
	}
	if action == "run" && target == TargetChrome {
		return browserruntime.Result{}, apierr.Invalid(
			"BROWSER_REPL_CHROME_UNSUPPORTED",
			"ao browser run currently supports the Orchestrator Browser panel; use ao browser batch or single commands in Chrome mode",
			nil,
		)
	}
	if target == TargetChrome {
		// Chrome mode acts with the user's real identity; keep an audit line
		// per command (never arguments, which can hold typed text).
		s.log.Info("browser chrome command", "session", sessionID, "action", action)
	}
	rt := s.runtimeFor(target)
	if action == "run" {
		if status := rt.Status(); status.Connected && status.ProtocolVersion > 0 && status.ProtocolVersion < browserruntime.ProtocolVersion {
			return browserruntime.Result{}, apierr.Unavailable(
				"BROWSER_RUNTIME_UPGRADE_REQUIRED",
				"Update or restart Orchestrator desktop to use ao browser run",
			)
		}
		validated, err := validateAndStampRunArgs(session, args)
		if err != nil {
			return browserruntime.Result{}, err
		}
		// "run" skips top-level preflight because every consequential step inside
		// the script is gated dynamically via browser.sock v4 approval-check.
		return rt.Execute(ctx, sessionID, action, validated)
	}
	// Consequential actions (pay, send, post, delete...) wait for the user.
	args, err := s.preflight(ctx, sessionID, rt, action, args)
	if err != nil {
		return browserruntime.Result{}, err
	}
	if _, ok := credentialActions[action]; ok {
		stamped, final, err := s.credentialPreflight(ctx, session, rt, action, args)
		if err != nil || final != nil {
			if final == nil {
				final = &browserruntime.Result{}
			}
			return *final, err
		}
		args = stamped
	}
	return rt.Execute(ctx, sessionID, action, args)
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

type sessionCanceller interface {
	CancelSession(sessionID domain.SessionID) int
}

// CancelSession cancels any in-flight browser commands for sessionID across
// both the panel runtime and the Chrome extension runtime when attached.
func (s *Service) CancelSession(sessionID domain.SessionID) {
	if s == nil || sessionID == "" {
		return
	}
	if canceller, ok := s.runtime.(sessionCanceller); ok {
		canceller.CancelSession(sessionID)
	}
	if canceller, ok := s.chrome.(sessionCanceller); ok {
		canceller.CancelSession(sessionID)
	}
}

// Lifecycle tears down a session's browser state in every runtime and forgets
// its target. It implements the session manager's browser lifecycle hook.
type Lifecycle struct {
	Panel   sessionDestroyer
	Chrome  sessionDestroyer
	Targets *TargetStore
}

// DestroySession releases the session in both runtimes.
func (l Lifecycle) DestroySession(ctx context.Context, sessionID domain.SessionID) error {
	var errs []error
	if l.Panel != nil {
		errs = append(errs, l.Panel.DestroySession(ctx, sessionID))
	}
	if l.Chrome != nil {
		errs = append(errs, l.Chrome.DestroySession(ctx, sessionID))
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

func validateAndStampRunArgs(session domain.Session, args map[string]interface{}) (map[string]interface{}, error) {
	reset := false
	if rawReset, ok := args["reset"]; ok && rawReset != nil {
		b, ok := rawReset.(bool)
		if !ok {
			return nil, apierr.Invalid("INVALID_ARGUMENT", "reset must be a boolean", nil)
		}
		reset = b
	}
	code := ""
	if rawCode, ok := args["code"]; ok && rawCode != nil {
		s, ok := rawCode.(string)
		if !ok {
			return nil, apierr.Invalid("INVALID_ARGUMENT", "code must be a string", nil)
		}
		code = s
	}
	if !reset && strings.TrimSpace(code) == "" {
		return nil, apierr.Invalid("INVALID_ARGUMENT", "code is required unless reset is true", nil)
	}
	stamped := make(map[string]interface{}, len(args)+2)
	for key, value := range args {
		if key == "_projectId" || key == "projectId" || key == "_artifactDir" || key == "artifactDir" || key == "title" {
			continue
		}
		stamped[key] = value
	}
	if rawTitle, ok := args["title"]; ok && rawTitle != nil {
		s, ok := rawTitle.(string)
		if !ok {
			return nil, apierr.Invalid("INVALID_ARGUMENT", "title must be a string", nil)
		}
		trimmed := strings.TrimSpace(s)
		if utf8.RuneCountInString(trimmed) > maxRunTitleChars {
			return nil, apierr.Invalid("INVALID_ARGUMENT", "title must be at most 200 characters", nil)
		}
		if trimmed != "" {
			stamped["title"] = trimmed
		}
	}
	if rawTimeout, ok := args["timeoutMs"]; ok && rawTimeout != nil {
		ms, valid := parseRunTimeoutMS(rawTimeout)
		if !valid || ms < minRunTimeoutMS || ms > maxRunTimeoutMS {
			return nil, apierr.Invalid("INVALID_ARGUMENT", "timeoutMs must be between 1 and 120000 milliseconds", nil)
		}
		stamped["timeoutMs"] = ms
	}
	// Authoritative session scopes: never trust caller-supplied projectId or artifactDir.
	stamped["_projectId"] = string(session.ProjectID)
	if artifactDir := strings.TrimSpace(session.Metadata.ArtifactDir); artifactDir != "" {
		stamped["_artifactDir"] = artifactDir
	}
	return stamped, nil
}

func parseRunTimeoutMS(value interface{}) (int, bool) {
	switch v := value.(type) {
	case int:
		return v, true
	case int64:
		if v < math.MinInt || v > math.MaxInt {
			return 0, false
		}
		return int(v), true
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v {
			return 0, false
		}
		return int(v), true
	default:
		return 0, false
	}
}
