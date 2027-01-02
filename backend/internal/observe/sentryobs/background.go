package sentryobs

import (
	"context"
	"maps"
	"regexp"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/getsentry/sentry-go"

	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// Background capture covers daemon work that never answers an HTTP request:
// async spawns, chat turns, restore and reconcile passes, pollers and the
// reaper. Those failures used to reach only the log (and sometimes PostHog),
// so Sentry could not see them.
//
// Every component and operation must be registered below. The values are fixed
// by AO, never copied from an error, and they name the Sentry issue title.
var backgroundComponents = map[string]struct{}{
	"session_manager": {},
	"chat":            {},
	"reaper":          {},
	"lifecycle":       {},
	"scm":             {},
	"systeminstall":   {},
	"trackerintake":   {},
	"chat_host":       {},
	"mcp":             {},
	"review":          {},
	"agent_accounts":  {},
}

var backgroundOperationLabels = map[string]string{
	"chat_spawn":           "Async chat spawn failed",
	"chat_turn":            "Chat turn failed",
	"chat_projection":      "Chat event projection failed",
	"chat_provider_error":  "Chat provider reported an error",
	"chat_wake":            "Chat wake or queued delivery failed",
	"boot_restore":         "Boot restore failed",
	"reconcile":            "Reconcile pass failed",
	"interface_transition": "Interface transition failed",
	"session_quarantine":   "Session quarantined",
	"reaper_tick":          "Reaper tick failed",
	"reaper_breaker":       "Reaper mass-death breaker tripped",
	"runtime_observation":  "Runtime observation failed",
	"created_pr_retry":     "Retrying provider lookup for created PR",
	"scm_persist":          "SCM observer write failed",
	"agent_install":        "Agent install job failed",
	"tracker_spawn":        "Tracker auto-spawn failed",
	"helper_exit":          "Helper process exited with an error",
	"helper_panic":         "Helper process panicked",
	"review_trigger":       "Automatic review start failed",
	"default_account":      "Default agent account unusable",
}

// safeAgentID matches AO's fixed harness identifiers (claude-code, codex,
// opencode, ...). It is a tag only; the identifier never becomes a title.
var safeAgentID = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

// Background callers may hold a controller lock or a storage transaction.
// Never wait for remote telemetry there. There is no pending queue: at most
// four sends are admitted, and saturation drops the diagnostic.
var backgroundSends = make(chan struct{}, 4)

func init() {
	for operation, label := range backgroundOperationLabels {
		operationLabels[operation] = label
	}
}

func isBackgroundComponent(value string) bool {
	_, ok := backgroundComponents[value]
	return ok
}

// CaptureBackground reports a background daemon failure. The caller decides
// what counts as expected user state (signed out, a user's own setup script,
// network loss) and must not call this for it. Canceled work is never sent.
//
// extra may carry only registered tags; anything else is dropped at the
// scrubber. The fingerprint groups by component, operation, error type and
// code, so one failing path is one Sentry issue.
func CaptureBackground(ctx context.Context, err error, component, operation string, extra map[string]string) {
	if err == nil || errors.Is(err, context.Canceled) || IsRepeat(err) {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if !isBackgroundComponent(component) {
		component = "daemon"
	}
	if _, ok := backgroundOperationLabels[operation]; !ok {
		return
	}
	kind, code := telemetrymeta.ErrorKindAndCode(err)
	errorType := telemetrymeta.ErrorType(err)
	tags := map[string]string{
		"component":  component,
		"operation":  operation,
		"error_kind": kind,
		"error_type": errorType,
	}
	if code != "" {
		tags["error_code"] = code
	}
	if area := Area(err, code); area != "" {
		tags["area"] = area
	}
	for key, value := range extra {
		if safe, known := safeBackgroundTag(key, value); safe && known {
			tags[key] = value
		}
	}
	fingerprint := telemetrymeta.Fingerprint("background", component, operation, errorType, code, tags["agent"], tags["reason"])
	// Used only when err carries no stack of its own (a driver or stdlib
	// error returned as it is): the event then shows who reported it.
	site := telemetrymeta.CallerFailureSite()
	captureAsync(ctx, err, withErrorTags(tags, err), fingerprint, telemetrymeta.SafeRoute{}, site, operation)
}

// CreatedPRRetry reports a retry as an informational event, not a provider
// exception: the PR may simply not be visible yet. Never include the URL.
func CreatedPRRetry(ctx context.Context) {
	const op = "created_pr_retry"
	tags := map[string]string{"component": "scm", "operation": op}
	captureAsync(ctx, nil, tags, telemetrymeta.Fingerprint("background", "scm", op), telemetrymeta.SafeRoute{}, telemetrymeta.FailureSite{}, op)
}

// captureAsync shares bounded admission across HTTP and background reports.
// Admission pins consent. Errors and owned metadata cross the goroutine boundary.
func captureAsync(ctx context.Context, err error, tags map[string]string, fingerprint string, route telemetrymeta.SafeRoute, site telemetrymeta.FailureSite, operation string) {
	if ctx.Err() != nil {
		return
	}
	tags, send := admitPlan(tags)
	if !send || !enterCapture(ctx) {
		return
	}
	select {
	case backgroundSends <- struct{}{}:
	default:
		leaveCapture()
		return
	}
	ok, dropped := admitErrorFingerprint(fingerprint, operation, time.Now().UTC())
	if !ok {
		<-backgroundSends
		leaveCapture()
		return
	}
	tags = maps.Clone(withDropped(tags, dropped))
	go func() {
		defer leaveCapture()
		defer func() { <-backgroundSends }()
		level := sentry.LevelError
		if err == nil {
			level = sentry.LevelInfo
		}
		capture(level, err, tags, fingerprint, route, site, false)
	}()
}

// backgroundReasons are fixed sub-reasons a background capture may tag, for
// failures that have no error type of their own (a tripped breaker, a
// quarantine, a provider-reported error event).
var backgroundReasons = map[string]struct{}{
	"signed_out":         {},
	"another_login":      {},
	"mass_death":         {},
	"durable_completion": {},
	"state_record":       {},
	"queued_delivery":    {},
	"wake":               {},
	"drain":              {},
	"record_failure":     {},
	"relaunch":           {},
	"restore_workspace":  {},
	"restore_attachment": {},
	"reconcile_live":     {},
	"reap":               {},
	"chat_host":          {},
	"runtime":            {},
	"db_write":           {},
	"notify":             {},
	"verify":             {},
	"persist":            {},
	"stop":               {},
	"send":               {},
}

func safeBackgroundTag(key, value string) (bool, bool) {
	switch key {
	case "agent":
		return safeAgentID.MatchString(value), true
	case "reason":
		_, ok := backgroundReasons[value]
		return ok, true
	}
	return false, false
}

// repeatError marks a failure whose state was already reported (see Repeat).
type repeatError struct{ err error }

func (e *repeatError) Error() string { return e.err.Error() }
func (e *repeatError) Unwrap() error { return e.err }

// Repeat marks err as the same failure state its owner already reported, so
// every capture path skips it. A polled read that keeps failing the same way
// then reports once per state change instead of once per poll (AO-DAEMON-9).
func Repeat(err error) error {
	if err == nil {
		return nil
	}
	return &repeatError{err: err}
}

// IsRepeat reports whether err was marked with Repeat.
func IsRepeat(err error) bool {
	var repeat *repeatError
	return errors.As(err, &repeat)
}
