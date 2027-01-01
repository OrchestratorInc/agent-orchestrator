// Package failuretelemetry sends the failure events PostHog counts and alerts
// on: ao.chat.turn_failed, ao.acp.failed, ao.agents.login_failed,
// ao.agents.check_failed and ao.models.failed. Every value comes from a closed
// vocabulary, error text never leaves the daemon, and the same failure is sent
// at most once per dedupeWindow (checkDedupeWindow for a check) while the
// daemon runs, so a retry loop cannot inflate a count. Alerts count unique
// users, so a repeat after a restart does not change them.
package failuretelemetry

import (
	"context"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// Event names.
const (
	ChatTurnFailed = "ao.chat.turn_failed"
	ACPFailed      = "ao.acp.failed"
	LoginFailed    = "ao.agents.login_failed"
	CheckFailed    = "ao.agents.check_failed"
	ModelsFailed   = "ao.models.failed"
	// DefaultAccountUnusable: a new session found its agent's default account
	// signed out or holding another login.
	DefaultAccountUnusable = "ao.agents.default_account_unusable"
)

// Keys lists the properties each event may export.
var Keys = map[string][]string{
	ChatTurnFailed:         {"harness", "operation", "reason", "error_code"},
	ACPFailed:              {"harness", "stage", "error_code", "rpc_code", "provider_error"},
	LoginFailed:            {"harness", "method", "outcome", "account"},
	CheckFailed:            {"harness", "check", "error_code"},
	ModelsFailed:           {"harness", "error_code", "stale_fallback", "explicit_refresh"},
	DefaultAccountUnusable: {"harness", "reason", "fallback"},
}

const (
	dedupeWindow      = 5 * time.Minute
	checkDedupeWindow = 24 * time.Hour
	emitTimeout       = 2 * time.Second
)

const other = "other"

var (
	chatOperations = set("chat_turn", "chat_projection", "chat_provider_error", "chat_wake")
	chatReasons    = set("send", "stop", "wake", "drain")
	acpStages      = set("process_open", "connect", "initialize", "initialize_replaced", "initialize_retry",
		"session_new", "session_load", "session_resume", "initial_settings", "session_prompt")
	openCodeErrors = set("provider.auth", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit",
		"provider.content-filter", "provider.go-access", "provider.internal", "provider.invalid-output",
		"provider.invalid-request", "provider.no-route", "provider.quota", "provider.rate-limit",
		"provider.timeout", "provider.transport", "provider.unknown", "provider.unsupported-operation",
		"compaction.failed", "compaction.interrupted", "compaction.unavailable", "empty-response",
		"output-limit", "permission.rejected", "tool.execution", "tool.input-incomplete", "tool.input-json",
		"tool.interrupted", "tool.result-missing", "unknown",
		"CatalogNotReady", "CommandExecutionError", "ServerUnavailable")
	failingStopReasons = set("max_tokens", "max_turn_requests", "refusal")
	loginOutcomes      = set("failed", "timed_out")
	checks             = set("install", "auth")
	checkCodes         = set(domain.AgentReadinessReasonInstallCheckTimeout, domain.AgentReadinessReasonInstallCheckFailed,
		domain.AgentReadinessReasonAuthCheckTimeout, domain.AgentReadinessReasonAuthCheckFailed, "native_login_rejected")
	modelCodes     = set(ports.ModelCatalogWarningAuthExpired, ports.ModelCatalogWarningAuthRequired)
	accountReasons = set("signed_out", "another_login")
)

const maxMethodLength = 40

type recorder struct {
	sink       ports.EventSink
	suppressed func() bool
	now        func() time.Time
	mu         sync.Mutex
	seen       map[string]time.Time
	// seenSuppressed is a separate window for events sent while export is off,
	// so callers still report a repeat at most once per window.
	seenSuppressed map[string]time.Time
}

var current atomic.Pointer[recorder]

// Install routes events to sink until the returned restore runs. While
// suppressed reports true (remote export is off), events are deduplicated in a
// separate window, so the first failure after an opt-in is still sent.
func Install(sink ports.EventSink, suppressed func() bool) (restore func()) {
	return install(sink, suppressed, time.Now)
}

func install(sink ports.EventSink, suppressed func() bool, now func() time.Time) func() {
	if sink == nil {
		return func() {}
	}
	if suppressed == nil {
		suppressed = func() bool { return false }
	}
	r := &recorder{sink: sink, suppressed: suppressed, now: now,
		seen: map[string]time.Time{}, seenSuppressed: map[string]time.Time{}}
	previous := current.Swap(r)
	return func() { current.CompareAndSwap(r, previous) }
}

// ChatFault records a Chat failure the chat service also sends to Sentry.
func ChatFault(ctx context.Context, harness domain.AgentHarness, operation, reason string, err error) {
	emit(ctx, ChatTurnFailed, map[string]any{
		"harness":    harnessValue(harness),
		"operation":  oneOf(chatOperations, operation),
		"reason":     optionalOneOf(chatReasons, reason),
		"error_code": ErrorCode(err),
	})
}

// ACP records a failed ACP start stage or prompt. rpcCode is the JSON-RPC
// error code the agent answered with, or 0 when there was none. providerError
// is the agent's own name for the error; only OpenCode 2's are exported.
func ACP(harness domain.AgentHarness, stage string, rpcCode int, providerError string, err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	payload := map[string]any{
		"harness":    harnessValue(harness),
		"stage":      oneOf(acpStages, stage),
		"error_code": ErrorCode(err),
	}
	if rpcCode != 0 {
		payload["rpc_code"] = rpcCode
	}
	if harness == domain.HarnessOpenCodeV2 && providerError != "" {
		payload["provider_error"] = oneOf(openCodeErrors, providerError)
	}
	emit(context.Background(), ACPFailed, payload)
}

// ACPStop records a prompt the agent ended without an error but with a stop
// reason that fails the turn, such as refusal or max_tokens.
func ACPStop(harness domain.AgentHarness, stage, stopReason string) {
	code := "stop_other"
	if _, ok := failingStopReasons[stopReason]; ok {
		code = "stop_" + stopReason
	}
	emit(context.Background(), ACPFailed, map[string]any{
		"harness":    harnessValue(harness),
		"stage":      oneOf(acpStages, stage),
		"error_code": code,
	})
}

// Login records a sign-in that ended failed or timed_out. A cancelled or
// successful sign-in is not a failure and is ignored.
func Login(harness, method, outcome string, account bool) {
	if _, ok := loginOutcomes[outcome]; !ok {
		return
	}
	emit(context.Background(), LoginFailed, map[string]any{
		"harness": harnessValue(domain.AgentHarness(harness)),
		"method":  methodValue(method),
		"outcome": outcome,
		"account": account,
	})
}

// Check records an installation or authentication check that could not
// finish, or a signed-in CLI whose provider rejected the login. A normal
// signed-out, not-installed or inconclusive result is not a failure.
func Check(harness domain.AgentHarness, check, code string) {
	if _, ok := checks[check]; !ok {
		return
	}
	if _, ok := checkCodes[code]; !ok {
		return
	}
	emit(context.Background(), CheckFailed, map[string]any{
		"harness":    harnessValue(harness),
		"check":      check,
		"error_code": code,
	})
}

// Models records a failed model list discovery. warningCode is the catalog's
// warning code (empty when the failure is not a sign-in problem).
func Models(harness domain.AgentHarness, warningCode string, err error, staleFallback, explicitRefresh bool) {
	if errors.Is(err, context.Canceled) {
		return
	}
	code := ErrorCode(err)
	if _, ok := modelCodes[warningCode]; ok {
		code = warningCode
	}
	emit(context.Background(), ModelsFailed, map[string]any{
		"harness":          harnessValue(harness),
		"error_code":       code,
		"stale_fallback":   staleFallback,
		"explicit_refresh": explicitRefresh,
	})
}

// DefaultAccount records a default account a new session could not use.
// reason is signed_out or another_login; fallback is whether another signed-in
// account took its place. It reports whether the event was sent (not a repeat
// within the dedupe window), so a caller can report the same state elsewhere
// at the same rate.
func DefaultAccount(harness domain.AgentHarness, reason string, fallback bool) bool {
	if _, ok := accountReasons[reason]; !ok {
		return false
	}
	return emit(context.Background(), DefaultAccountUnusable, map[string]any{
		"harness":  harnessValue(harness),
		"reason":   reason,
		"fallback": fallback,
	})
}

// ErrorCode names why err happened from a closed vocabulary: a Chat condition,
// an API error code, or the error's diagnostic type.
func ErrorCode(err error) string {
	switch {
	case err == nil:
		return "unknown"
	case errors.Is(err, ports.ErrChatAuthRequired), errors.Is(err, ports.ErrAgentAuthRequired):
		return "auth_required"
	case errors.Is(err, ports.ErrChatUsageLimited):
		return "usage_limited"
	case errors.Is(err, ports.ErrChatPromptStalled):
		return "prompt_stalled"
	case errors.Is(err, ports.ErrChatHistoryLoadFailed):
		return "history_load_failed"
	case errors.Is(err, ports.ErrChatResumeFailed):
		return "resume_failed"
	case errors.Is(err, ports.ErrAgentModelConfigurationMissing):
		return "config_missing"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	}
	if _, code := telemetrymeta.ErrorKindAndCode(err); code != "" && isAPICode(code) {
		return strings.ToLower(code)
	}
	return telemetrymeta.ErrorType(err)
}

func emit(ctx context.Context, name string, payload map[string]any) bool {
	r := current.Load()
	if r == nil || r.duplicate(name, payload) {
		return false
	}
	emitCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), emitTimeout)
	defer cancel()
	r.sink.Emit(emitCtx, ports.TelemetryEvent{
		Name:       name,
		Source:     "failures",
		OccurredAt: r.now().UTC(),
		Level:      ports.TelemetryLevelWarn,
		Payload:    payload,
	})
	return true
}

func (r *recorder) duplicate(name string, payload map[string]any) bool {
	key := dedupeKey(name, payload)
	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	seen := r.seen
	if r.suppressed() {
		seen = r.seenSuppressed
	}
	for k, until := range seen {
		if !now.Before(until) {
			delete(seen, k)
		}
	}
	if _, ok := seen[key]; ok {
		return true
	}
	window := dedupeWindow
	if name == CheckFailed {
		window = checkDedupeWindow
	}
	seen[key] = now.Add(window)
	return false
}

func dedupeKey(name string, payload map[string]any) string {
	keys := make([]string, 0, len(payload))
	for k := range payload {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString(name)
	for _, k := range keys {
		b.WriteString("|" + k + "=")
		switch v := payload[k].(type) {
		case string:
			b.WriteString(v)
		case bool:
			b.WriteString(strconv.FormatBool(v))
		case int:
			b.WriteString(strconv.Itoa(v))
		}
	}
	return b.String()
}

func harnessValue(h domain.AgentHarness) string {
	if h == "" {
		return "unknown"
	}
	if !h.IsKnown() {
		return other
	}
	return string(h)
}

func methodValue(method string) string {
	if method == "" || len(method) > maxMethodLength {
		return other
	}
	for _, r := range method {
		if (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '_' && r != '-' {
			return other
		}
	}
	return method
}

func isAPICode(code string) bool {
	if len(code) > 64 {
		return false
	}
	for _, r := range code {
		if (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_' {
			return false
		}
	}
	return true
}

func oneOf(allowed map[string]struct{}, value string) string {
	if _, ok := allowed[value]; ok {
		return value
	}
	return other
}

func optionalOneOf(allowed map[string]struct{}, value string) string {
	if value == "" {
		return "none"
	}
	return oneOf(allowed, value)
}

func set(values ...string) map[string]struct{} {
	out := make(map[string]struct{}, len(values))
	for _, v := range values {
		out[v] = struct{}{}
	}
	return out
}
