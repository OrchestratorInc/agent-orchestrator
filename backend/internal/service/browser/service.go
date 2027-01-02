// Package browser owns authorization and dispatch for session-scoped browser
// commands. HTTP controllers remain transport-only adapters.
package browser

import (
	"context"
	"log/slog"
	"maps"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

const (
	minRunTimeoutMS  = 1
	maxRunTimeoutMS  = 120_000
	maxRunTitleChars = 200
	maxRunCodeBytes  = 512 << 10
	scriptsOffArg    = "_scriptsOff"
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

	remote RemoteBrowser
	lender Lender

	scriptsEnabled func(context.Context) bool
	telemetry      *RunTelemetry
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

// UseScriptsSetting reads whether agents may run scripts, at every command.
func (s *Service) UseScriptsSetting(enabled func(context.Context) bool) {
	s.scriptsEnabled = enabled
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
	started := time.Now()
	result, action, err := s.dispatch(ctx, session, action, args)
	if action == "run" && s.telemetry != nil {
		s.telemetry.finished(ctx, session, args, time.Since(started), result, err)
	}
	return result, action, err
}

func (s *Service) dispatch(ctx context.Context, session domain.Session, action string, args map[string]interface{}) (browserruntime.Result, string, error) {
	sessionID := session.ID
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
	if mac, on := s.lent(); on {
		// "run" needs this machine's project and artifact folder.
		if _, ok := credentialActions[action]; ok || action == "run" {
			return browserruntime.Result{}, action, browserruntime.CommandError{Code: "LEND_ACTION_REFUSED", Message: action + " can't run while " + mac + " lends its browser."}
		}
		result, err := s.lender.Execute(ctx, sessionID, action, args)
		return result, action, err
	}
	target := s.targetFor(sessionID)
	scriptsOff := s.scriptsEnabled != nil && !s.scriptsEnabled(ctx)
	if action == "run" && scriptsOff {
		return browserruntime.Result{}, action, apierr.Invalid(
			"BROWSER_SCRIPTS_OFF",
			"Browser scripts are off in Settings > Browser. Use the browser tool or ao browser instead.",
			nil,
		)
	}
	args = stampScriptsOff(args, scriptsOff)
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
	if action == "run" && target == TargetChrome {
		return browserruntime.Result{}, action, apierr.Invalid(
			"BROWSER_REPL_CHROME_UNSUPPORTED",
			"browser_run works only in the Orchestrator Browser panel; use ao browser batch or single commands in Chrome mode, or switch back with ao browser target panel",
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
			return browserruntime.Result{}, action, apierr.Unavailable(
				"BROWSER_RUNTIME_UPGRADE_REQUIRED",
				"Update or restart Orchestrator desktop to use ao browser run",
			)
		}
		validated, err := validateAndStampRunArgs(session, args)
		if err != nil {
			return browserruntime.Result{}, action, err
		}
		result, err := rt.Execute(ctx, sessionID, action, validated)
		if errors.Is(err, browserruntime.ErrProtocolUpgradeRequired) {
			return browserruntime.Result{}, action, apierr.Unavailable(
				"BROWSER_RUNTIME_UPGRADE_REQUIRED",
				"Update or restart Orchestrator desktop to use ao browser run",
			)
		}
		return result, action, err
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

// stampScriptsOff tells the desktop to run this command on agent-browser. A
// caller's own value never passes.
func stampScriptsOff(args map[string]interface{}, off bool) map[string]interface{} {
	stamped := make(map[string]interface{}, len(args)+1)
	maps.Copy(stamped, args)
	delete(stamped, scriptsOffArg)
	if off {
		stamped[scriptsOffArg] = true
	}
	return stamped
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

// validateAndStampRunArgs checks a "run" command's arguments and stamps the
// daemon-owned scopes the runtime trusts: project and artifact dir
// (caller-supplied values are dropped).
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
	if len(code) > maxRunCodeBytes {
		return nil, apierr.Invalid("INVALID_ARGUMENT", "code must be at most 512 KiB", nil)
	}
	if !reset && strings.TrimSpace(code) == "" {
		return nil, apierr.Invalid("INVALID_ARGUMENT", "code is required unless reset is true", nil)
	}
	stamped := make(map[string]interface{}, len(args)+2)
	for key, value := range args {
		switch key {
		case "_projectId", "projectId", "_artifactDir", "artifactDir", "title":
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
