// Package sentryobs is the daemon-side Sentry integration. It captures genuine
// server faults (5xx, registered fault codes answered with a 4xx or 503,
// background failures, and panics) with a stable fingerprint. Recovered panics
// keep their interrupted stack. Errors retain creation stacks when available,
// otherwise HTTP faults use the stack recorded at their failure site.
//
// It is a no-op until a DSN is configured (AO_SENTRY_DSN), and deny-by-default
// on privacy: no PII, no server name, no request data, no breadcrumbs, and
// dynamic error text and stack paths are removed before send. Plain transient
// conditions (503 SERVICE_UNAVAILABLE from lock contention) are deliberately
// not captured; a 503 whose cause is a server-side deadline is, because that is
// a hang, not contention.
package sentryobs

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"log"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/getsentry/sentry-go"
	sqlite3 "modernc.org/sqlite"

	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

var enabled atomic.Bool
var installID atomic.Pointer[string]

// sampled reports whether this install sends non-fatal errors. Panics always
// send. The same hash picks the same installs in Electron main
// (frontend/src/shared/sentry-config.ts installInErrorSample).
var sampled atomic.Bool

// fullRate: nightly and stable (and RC) installs all send non-fatal errors at
// rate 1, within the per-install daily caps.
var fullRate atomic.Bool

// plan is the install's AO Cloud plan, as the desktop last reported it
// (frontend/src/shared/cloud-plan.ts). Every event is tagged with it, and a
// paid plan sends non-fatal errors outside the sample; budgets still apply.
var plan atomic.Pointer[string]

var cloudPlans = map[string]struct{}{"free": {}, "starter": {}, "pro": {}, "scale": {}, "enterprise": {}, "none": {}, "unknown": {}}

// SetPlan records the plan; a value outside the vocabulary is "unknown".
func SetPlan(value string) {
	if _, ok := cloudPlans[value]; !ok {
		value = "unknown"
	}
	plan.Store(&value)
}

func currentPlan() string {
	if p := plan.Load(); p != nil {
		return *p
	}
	return "unknown"
}

func isPaidPlan(p string) bool {
	switch p {
	case "starter", "pro", "scale", "enterprise":
		return true
	}
	return false
}

// admitPlan reads the plan once for a non-fatal event: whether the install
// sends it, and tags carrying that same plan so admission, the plan tag and
// sample_rate agree even if the plan changes before the send. tags is never
// modified.
func admitPlan(tags map[string]string) (map[string]string, bool) {
	p := currentPlan()
	if !sampled.Load() && !isPaidPlan(p) {
		return tags, false
	}
	out := make(map[string]string, len(tags)+1)
	for k, v := range tags {
		out[k] = v
	}
	out["plan"] = p
	return out, true
}

var release atomic.Pointer[string]
var environment atomic.Pointer[string]
var approvedRoutes sync.Map
var errorBudget = struct {
	sync.Mutex
	day    int
	total  int
	groups map[string]errorBudgetGroup
}{groups: make(map[string]errorBudgetGroup)}

const (
	maxErrorsPerFingerprintMinute = 5
	// The daemon is one per install, so this is the per-install daily cap: one
	// noisy failure used to spend the project's whole Sentry quota (AO-DAEMON-9).
	// ponytail: in memory, so a daemon restart refills it; persist under the
	// data dir if restart loops turn out to matter.
	maxErrorsPerFingerprintDay = 10
	maxErrorFingerprintsPerDay = 1024
	// maxErrorsPerInstallDay bounds one install's non-fatal errors across all
	// fingerprints, matching the Electron main cap.
	maxErrorsPerInstallDay = 25
	// errorSampleBuckets: one install in this many sends non-fatal errors.
	errorSampleBuckets = 10
)

// Sample rates tagged on every event so Sentry counts can be scaled back up.
const (
	sampledErrorRate = "0.1"
	fatalErrorRate   = "1"
)

// InstallInErrorSample reports whether an install sends non-fatal errors:
// sha256(install_id) read as a big-endian uint32, modulo 10, equals 0. An
// unknown install is never in the sample.
func InstallInErrorSample(id string) bool {
	if id == "" {
		return false
	}
	sum := sha256.Sum256([]byte(id))
	return binary.BigEndian.Uint32(sum[:4])%errorSampleBuckets == 0
}

type errorBudgetGroup struct {
	minute      int64
	minuteCount int
	dayCount    int
	// dropped counts events refused since the last one sent; the next one
	// sent carries it as dropped_since_last.
	dropped int
}

var captureGate = struct {
	sync.Mutex
	policyCheck   func(context.Context) bool
	policyVersion uint64
	active        int
	waiters       []chan struct{}
}{}

var (
	safeFingerprint = regexp.MustCompile(`^[0-9a-f]{16}$`)
	safeRelease     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.+_-]{0,79}$`)
	safeRoute       = regexp.MustCompile(`^/[A-Za-z0-9_./{}*:-]+$`)
)

// New daemon Sentry capture operations and tags must be registered here.
// The values are fixed by AO, never copied from an error or request.
var operationLabels = map[string]string{
	"http_request":       "HTTP server error",
	"http_request_panic": "http handler panic",
	"resume_agent":       "Agent resume failed",
	"restore_session":    "Session restore failed",
	"background_panic":   "daemon background panic",
}

var areaLabels = map[string]string{
	"git":     "Git operation failed",
	"db":      "Database operation failed",
	"agent":   "Agent operation failed",
	"network": "Network operation failed",
}

// These are the fixed relaunch steps produced by session_manager.Manager.
var relaunchSteps = map[string]struct{}{
	"agent adapter": {}, "system prompt": {}, "system prompt file": {},
	"browser capability": {}, "model configuration": {}, "agent hooks": {},
	"launch command": {}, "after-start prompt": {}, "agent binary": {},
	"supervisor": {}, "runtime preparation": {}, "prepare launch": {},
	"controller admission": {}, "runtime": {}, "agent start check": {},
	"record launch": {}, "native initialization": {}, "deliver prompt": {},
	"workspace roots": {}, "provider ownership": {}, "chat start": {},
}

// Only literal codes used for reportable daemon errors belong here. A new
// error code stays out of Sentry until it is deliberately added to this list.
// Each is a fixed string in AO's source, never text from a request or an error.
var safeErrorCodes = map[string]struct{}{
	"ACTIVE_WORKERS_CHECK_FAILED":               {},
	"AGENT_RESUME_FAILED":                       {},
	"AGENT_AUTH_DATA_HOME_UNAVAILABLE":          {},
	"AGENT_AUTH_TERMINAL_UNAVAILABLE":           {},
	"AGENT_AUTH_WORKSPACE_UNAVAILABLE":          {},
	"AGENT_CONNECT_HOME_UNAVAILABLE":            {},
	"AUTOMATION_CREATE_FAILED":                  {},
	"AUTOMATION_DELETE_FAILED":                  {},
	"AUTOMATION_LIST_FAILED":                    {},
	"AUTOMATION_READ_FAILED":                    {},
	"AUTOMATION_RUN_FAILED":                     {},
	"AUTOMATION_RUN_LIST_FAILED":                {},
	"AUTOMATION_UPDATE_FAILED":                  {},
	"CLONE_PREPARATION_FAILED":                  {},
	"CODEX_ACCOUNT_LOGOUT_UNSUPPORTED":          {},
	"CODEX_ACCOUNT_MANAGEMENT_UNSUPPORTED":      {},
	"CODEX_GLOBAL_CREDENTIAL_STORE_UNSUPPORTED": {},
	"CODEX_RESET_CREDIT_UNSUPPORTED":            {},
	"COMPUTER_USE_TIMELINE_UNREADABLE":          {},
	"GITHUB_AUTH_CHECK_FAILED":                  {},
	"GITHUB_AUTH_CHECK_UNAVAILABLE":             {},
	"GITHUB_AUTH_TERMINAL_UNAVAILABLE":          {},
	"HOOKS_UNAVAILABLE":                         {},
	"HOOK_CALL_FAILED":                          {},
	"INTERNAL":                                  {},
	"INTERNAL_ERROR":                            {},
	"MEMORY_UNSUPPORTED":                        {},
	"MODEL_DISCOVERY_UNAVAILABLE":               {},
	"MODEL_EFFORT_PROBE_FAILED":                 {},
	"MODEL_EFFORT_PROBE_UNAVAILABLE":            {},
	"NEEDS_YOU_LIST_FAILED":                     {},
	"NOT_IMPLEMENTED":                           {},
	"OBJECTIVE_SUGGESTION_UNAVAILABLE":          {},
	"PROJECTS_LIST_FAILED":                      {},
	"PROJECT_ADD_FAILED":                        {},
	"PROJECT_REPO_ADD_FAILED":                   {},
	"PROJECT_REPO_REMOVE_FAILED":                {},
	"PROJECT_REPO_UPDATE_FAILED":                {},
	"PROJECT_ROOT_CREATE_FAILED":                {},
	"PROJECT_ROOT_UNAVAILABLE":                  {},
	"ORCHESTRATOR_ENSURE_CHAT_FAILED":           {},
	"ORCHESTRATOR_MODE_UNREADABLE":              {},
	"PROJECT_CONFIG_UPDATE_FAILED":              {},
	"PROJECT_INSTRUCTIONS_UPDATE_FAILED":        {},
	"PROJECT_LOAD_FAILED":                       {},
	"PROJECT_PERMISSIONS_UPDATE_FAILED":         {},
	"PROJECT_REMOVE_FAILED":                     {},
	"PROJECT_SETTINGS_UPDATE_FAILED":            {},
	"REPORT_CREATE_FAILED":                      {},
	"REPORT_ESCALATE_FAILED":                    {},
	"REPORT_LIST_FAILED":                        {},
	"FOLLOW_UP_CANCEL_FAILED":                   {},
	"FOLLOW_UP_CREATE_FAILED":                   {},
	"FOLLOW_UP_LIST_FAILED":                     {},
	"ROUTINE_LIST_FAILED":                       {},
	"ROUTINE_PAUSE_FAILED":                      {},
	"ROUTINE_UPDATE_FAILED":                     {},
	"REVIEW_OPERATION_FAILED":                   {},
	"CHAT_DELIVERY_FAILED":                      {},
	"CONVERSATION_READ_FAILED":                  {},
	"ORCHESTRATOR_SPAWN_FAILED":                 {},
	"RUNTIME_CREATE_FAILED":                     {},
	"SHELL_TERMINAL_NO_AGENT_LOOKUP":            {},
	"SHELL_TERMINAL_NO_PROJECT_LOOKUP":          {},
	"SHELL_TERMINAL_NO_SESSION_LOOKUP":          {},
	"SHELL_TERMINAL_NO_SHELL":                   {},
	"SHELL_TERMINAL_NO_WORKING_DIR":             {},
	"SLACK_SEND_FAILED":                         {},
	"SPAWN_BROWSER_CAPABILITY_FAILED":           {},
	"SPAWN_COMMIT_FAILED":                       {},
	"SPAWN_CREATE_FAILED":                       {},
	"SPAWN_INTERNAL":                            {},
	"SPAWN_LAUNCH_COMMAND_FAILED":               {},
	"SPAWN_PREPARE_FAILED":                      {},
	"SPAWN_PREPARE_LAUNCH_FAILED":               {},
	"SPAWN_PROMPT_DELIVERY_FAILED":              {},
	"SPAWN_PROMPT_FAILED":                       {},
	"SPAWN_SUPERVISOR_FAILED":                   {},
	"SPAWN_SYSTEM_PROMPT_FAILED":                {},
	"TERMINAL_FAILED":                           {},
	"WORKSPACE_GIT_READ_FAILED":                 {},
	// Every other code the daemon answers a server fault with. Without these
	// the issue arrives as an untitled "HTTP server error". The list is checked
	// against the source by TestServerFaultCodesAreSafeForSentry.
	"AGENT_AUTH_STORE_UNAVAILABLE":        {},
	"AGENT_ENDPOINT_STORE_FAILED":         {},
	"AGENT_ENDPOINT_UNAVAILABLE":          {},
	"AGENT_SHUTDOWN_UNAVAILABLE":          {},
	"AGENT_TOKENS_UNREADABLE":             {},
	"AGENT_TOKEN_NOT_REVOKED":             {},
	"AGENT_TOKEN_NOT_SAVED":               {},
	"APPROVAL_AUDIT_UNREADABLE":           {},
	"APPROVAL_DECISION_FAILED":            {},
	"APPROVAL_POLICY_UNWRITABLE":          {},
	"ATTACHMENT_FAILED":                   {},
	"ATTACHMENT_LEASE_FAILED":             {},
	"AWAKE":                               {},
	"BOT_CREATE_INCOMPLETE":               {},
	"BOT_HOME_SESSION_FAILED":             {},
	"BROWSER_CHROME_REMOVE_FAILED":        {},
	"BROWSER_COMMAND_FAILED":              {},
	"BROWSER_COMMAND_TIMEOUT":             {},
	"CHAT_FIND_UNAVAILABLE":               {},
	"CHAT_SIDE_STREAM_UNAVAILABLE":        {},
	"CONNECTOR_SIGNIN_FAILED":             {},
	"DEVICE_DELETE_FAILED":                {},
	"DEVICE_PAIRING":                      {},
	"DEVICE_UNPAIR_FAILED":                {},
	"EVENT_CURSOR_FAILED":                 {},
	"HOST_UPDATE_FAILED":                  {},
	"LINK_PREVIEW_FETCH_FAILED":           {},
	"MOBILE_BROWSER_CONTROL":              {},
	"MOBILE_DISABLE":                      {},
	"MOBILE_ENABLE":                       {},
	"MOBILE_ENABLE_LAN_ONLY":              {},
	"MOBILE_KEEP_AWAKE":                   {},
	"MOBILE_REGEN":                        {},
	"MOBILE_REMOTE_ACCESS":                {},
	"MOBILE_REQUIRE_DEVICE_CREDENTIALS":   {},
	"MOBILE_VIEW_ONLY":                    {},
	"MOBILE_SECURE_PAIRING":               {},
	"MOBILE_TAILSCALE":                    {},
	"MOVE_GIT_FAILED":                     {},
	"MOVE_UNSUPPORTED":                    {},
	"ORCHESTRATOR_REPLACEMENT_UNVERIFIED": {},
	"PANE_COMMAND_ENCODE":                 {},
	"PANE_COMMAND_TIMEOUT":                {},
	"PANE_LAYOUT_INVALID":                 {},
	"PR_OPERATION_FAILED":                 {},
	"PROJECT_MOVE_UNAVAILABLE":            {},
	"PR_PREVIEW_FETCH_FAILED":             {},
	"PR_SUBSCRIPTIONS_UNAVAILABLE":        {},
	"PUSH_REGISTER":                       {},
	"PUSH_UNREGISTER":                     {},
	"REMOTE_HOST_ACCOUNT_TOKEN":           {},
	"SCM_UNSUPPORTED":                     {},
	"SESSION_BLOCKERS_FAILED":             {},
	"SESSION_DELETE_UNSUPPORTED":          {},
	"SESSION_FOLDERS_FAILED":              {},
	"SESSION_FORK_FAILED":                 {},
	"SESSION_IMPORT_RESUME_FAILED":        {},
	"SSE_UNSUPPORTED":                     {},
	"TASK_STATUS_UNREADABLE":              {},
	"TASK_STATUS_UNSUPPORTED":             {},
	"TELEMETRY_IDENTITY_NOT_PERSISTED":    {},
	"TRANSFER_FAILED":                     {},
	"TRANSFER_UNAVAILABLE":                {},
	"VIEW_ONLY_UNAVAILABLE":               {},
}

// Config configures the daemon Sentry client.
type Config struct {
	DSN         string
	InstallID   string
	Release     string
	Environment string
	SampleRate  float64 // <=0 or >1 defaults to 1.0
	Transport   sentry.Transport
}

// Init initializes the global Sentry client. A blank DSN leaves it a permanent
// no-op. Safe to call once at daemon startup.
func Init(cfg Config) error {
	enabled.Store(false)
	errorBudget.Lock()
	errorBudget.day = 0
	errorBudget.total = 0
	errorBudget.groups = make(map[string]errorBudgetGroup)
	errorBudget.Unlock()
	installID.Store(&cfg.InstallID)
	version := cfg.Release
	if !safeRelease.MatchString(version) {
		version = "unknown"
	}
	channel := cfg.Environment
	switch channel {
	case "stable", "nightly", "development":
	default:
		channel = "unknown"
	}
	release.Store(&version)
	environment.Store(&channel)
	fullRate.Store(channel == "nightly" || channel == "stable")
	sampled.Store(fullRate.Load() || InstallInErrorSample(cfg.InstallID))
	if cfg.DSN == "" {
		return nil
	}
	rate := cfg.SampleRate
	if rate <= 0 || rate > 1 {
		rate = 1.0
	}
	transport := cfg.Transport
	if transport == nil {
		// A synchronous transport leaves no SDK queue that could send after an
		// opt-out acknowledgement. The policy drain below waits for any send
		// already in progress.
		transport = sentry.NewHTTPSyncTransport()
	}
	if err := sentry.Init(sentry.ClientOptions{
		Dsn:           cfg.DSN,
		Release:       version,
		Environment:   channel,
		EnableTracing: false,
		SampleRate:    rate,
		Transport:     transport,
		// PII is off by default; BeforeSend additionally clears ServerName and
		// Request and replaces title text, so raw error details are not sent.
		// Deny-by-default: scrub the event before it leaves the process.
		BeforeSend: func(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
			return scrubEvent(event)
		},
		// No automatic breadcrumbs (they can carry URLs/paths).
		BeforeBreadcrumb: func(_ *sentry.Breadcrumb, _ *sentry.BreadcrumbHint) *sentry.Breadcrumb {
			return nil
		},
	}); err != nil {
		return err
	}
	enabled.Store(true)
	return nil
}

// Enabled reports whether Sentry is active (a DSN was configured).
func Enabled() bool { return enabled.Load() }

// SetPolicyCheck installs the durable authority consulted before each capture.
// A nil check closes intake.
func SetPolicyCheck(check func(context.Context) bool) {
	captureGate.Lock()
	captureGate.policyCheck = check
	captureGate.policyVersion++
	captureGate.Unlock()
}

func enterCapture(ctx context.Context) bool {
	if !enabled.Load() || ctx.Err() != nil {
		return false
	}
	captureGate.Lock()
	check, version := captureGate.policyCheck, captureGate.policyVersion
	captureGate.Unlock()
	if check == nil || !check(ctx) {
		return false
	}
	captureGate.Lock()
	defer captureGate.Unlock()
	if version != captureGate.policyVersion || !enabled.Load() || ctx.Err() != nil {
		return false
	}
	captureGate.active++
	return true
}

func leaveCapture() {
	captureGate.Lock()
	captureGate.active--
	if captureGate.active == 0 {
		for _, waiter := range captureGate.waiters {
			close(waiter)
		}
		captureGate.waiters = nil
	}
	captureGate.Unlock()
}

// Drain waits for every provider call that entered before intake closed.
func Drain(ctx context.Context) error {
	captureGate.Lock()
	if captureGate.active == 0 {
		captureGate.Unlock()
		return nil
	}
	done := make(chan struct{})
	captureGate.waiters = append(captureGate.waiters, done)
	captureGate.Unlock()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func scrubEvent(event *sentry.Event) *sentry.Event {
	// Error strings can contain project names, session IDs, repository paths,
	// provider output, or panic values. Sentry derives issue titles from these
	// fields, so path matching alone cannot make them safe.
	label := "daemon error"
	if known, ok := operationLabels[event.Tags["operation"]]; ok {
		label = known
	}
	if event.Tags["operation"] == "http_request" {
		if areaLabel, ok := areaLabels[event.Tags["area"]]; ok {
			label = areaLabel
		}
	}
	if code := event.Tags["error_code"]; safeErrorCode(code) {
		label += " (" + code + ")"
	} else if typ := event.Tags["error_type"]; safeErrorType(typ) && typ != "unknown" {
		label += " (" + typ + ")"
	}
	event.Message = label
	event.ServerName = "" // never leak the machine hostname
	event.Request = nil   // no URLs/headers/cookies
	// Rebuild the SDK environment context from trusted runtime constants. An
	// arbitrary context, including a raw panic stack, never crosses this edge.
	event.Contexts = map[string]sentry.Context{
		"device":  {"arch": runtime.GOARCH},
		"os":      {"name": runtime.GOOS},
		"runtime": {"name": "go", "version": runtime.Version()},
	}
	event.Transaction = ""
	event.Logger = ""
	event.Breadcrumbs = nil
	event.Threads = nil
	event.Modules = nil
	event.Attachments = nil
	event.Spans = nil
	event.DebugMeta = nil
	event.User = sentry.User{}
	if id := installID.Load(); id != nil && *id != "" {
		event.User.ID = *id
	}
	if v := release.Load(); v != nil {
		event.Release = *v
	}
	if v := environment.Load(); v != nil {
		event.Environment = *v
	}
	for _, fingerprint := range event.Fingerprint {
		if !safeFingerprint.MatchString(fingerprint) {
			event.Fingerprint = nil
			break
		}
	}
	for key, value := range event.Tags {
		if !safeSentryTag(key, value) {
			delete(event.Tags, key)
		}
	}
	for i := range event.Exception {
		if i == len(event.Exception)-1 || !safeTypeName(event.Exception[i].Type) {
			event.Exception[i].Type = label
		}
		event.Exception[i].Value = ""
		event.Exception[i].Module = ""
		event.Exception[i].Mechanism = nil
		if st := event.Exception[i].Stacktrace; st != nil {
			for j := range st.Frames {
				frame := st.Frames[j]
				st.Frames[j] = sentry.Frame{
					Function: frame.Function,
					Filename: safeFrameFilename(frame.Filename),
					Module:   frame.Module,
					Lineno:   frame.Lineno,
					Colno:    frame.Colno,
					InApp:    strings.HasPrefix(frame.Module, ownModule),
				}
			}
		}
	}
	return event
}

func safeSentryTag(key, value string) bool {
	switch key {
	case "platform":
		return value == "daemon"
	case "component":
		return value == "httpd" || value == "session_service" || value == "daemon" || isBackgroundComponent(value)
	case "operation":
		_, ok := operationLabels[value]
		return ok
	case "path":
		// Only route templates supplied by RoutePattern may pass this final edge.
		if value == "unmatched" {
			return true
		}
		_, approved := approvedRoutes.Load(value)
		return approved && safeRoute.MatchString(value)
	case "method":
		switch value {
		case "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS":
			return true
		}
	case "status":
		// Fault codes can answer with a 4xx or 503 (see IsFaultCode), so any
		// error status is a valid tag; it is a bare number, never request data.
		status, err := strconv.Atoi(value)
		return err == nil && status >= http.StatusBadRequest && status <= 599
	case "category":
		return value == "http_5xx" || value == "http_fault" || value == "http_timeout"
	case "area":
		_, ok := areaLabels[value]
		return ok
	case "step":
		_, ok := relaunchSteps[value]
		return ok
	case "error_kind":
		return telemetrymeta.IsErrorKind(value)
	case "error_type":
		return safeErrorType(value)
	case "panic_kind":
		return telemetrymeta.IsPanicKind(value)
	case "error_code":
		return safeErrorCode(value)
	case "sample_rate":
		return value == sampledErrorRate || value == fatalErrorRate
	case "plan":
		_, ok := cloudPlans[value]
		return ok
	case "install_id":
		id := installID.Load()
		return id != nil && value != "" && value == *id
	case "dropped_since_last":
		n, err := strconv.Atoi(value)
		return err == nil && n > 0
	case "failed_step":
		_, ok := spawnFailedSteps[value]
		return ok
	case "cause":
		return telemetrymeta.IsSpawnFailureCause(value)
	case "request_id":
		return safeRequestID.MatchString(value)
	case "exit_code":
		// A helper's child exit code: a bare number, -1 for a signal.
		code, err := strconv.ParseInt(value, 10, 64)
		return err == nil && code >= -1 && code < 1<<32
	}
	if ok, handled := safeBackgroundTag(key, value); handled {
		return ok
	}
	return false
}

// safeRequestID is the random-counter suffix of a chi request id. The
// hostname prefix and client-supplied ids never pass.
var safeRequestID = regexp.MustCompile(`^[A-Za-z0-9]{10}-\d{6,}$`)

// RequestIDTag returns the part of a daemon request id that may be sent to
// Sentry, or "" when the id did not come from the daemon. The desktop app tags
// its API-error events with the same value, so the two can be linked.
func RequestIDTag(id string) string {
	if i := strings.LastIndexByte(id, '/'); i >= 0 {
		id = id[i+1:]
	}
	if !safeRequestID.MatchString(id) {
		return ""
	}
	return id
}

func safeErrorCode(code string) bool {
	_, ok := safeErrorCodes[code]
	return ok
}

func safeErrorType(value string) bool {
	switch value {
	case "unknown", "context_deadline", "context_canceled", "sqlite", "exec_exit", "filesystem", "network", "api_error":
		return true
	}
	return false
}

// ShouldCaptureStatus reports whether an HTTP status is a genuine server fault
// worth an issue. 5xx qualifies, except 503 (transient/retryable contention).
func ShouldCaptureStatus(status int) bool {
	return status >= http.StatusInternalServerError && status != http.StatusServiceUnavailable
}

// CaptureError captures a reportable daemon error with safe tags and the
// caller's stable fingerprint. No-op when disabled or canceled.
func CaptureError(ctx context.Context, err error, tags map[string]string, fingerprint string, route telemetrymeta.SafeRoute, site telemetrymeta.FailureSite) {
	captureErrorFor(ctx, err, withErrorTags(tags, err), fingerprint, route, site, tags["operation"])
}

// withErrorTags adds the tags an error in err's chain declares through
// SentryTags (a classified spawn failure's failed_step and cause). They pass
// the same safeSentryTag filter as every other tag; tags is never modified.
func withErrorTags(tags map[string]string, err error) map[string]string {
	var tagged interface{ SentryTags() map[string]string }
	if err == nil || !errors.As(err, &tagged) {
		return tags
	}
	out := make(map[string]string, len(tags)+2)
	for k, v := range tags {
		out[k] = v
	}
	for k, v := range tagged.SentryTags() {
		if _, taken := out[k]; !taken {
			out[k] = v
		}
	}
	return out
}

// CaptureErrorAsync reports HTTP faults without waiting for Sentry transport.
// It shares bounded admission, budgets and consent draining with background captures.
func CaptureErrorAsync(ctx context.Context, err error, tags map[string]string, fingerprint string, route telemetrymeta.SafeRoute, site telemetrymeta.FailureSite) {
	if err == nil || errors.Is(err, context.Canceled) || IsRepeat(err) {
		return
	}
	captureAsync(ctx, err, withErrorTags(tags, err), fingerprint, route, site, tags["operation"])
}

func captureErrorFor(ctx context.Context, err error, tags map[string]string, fingerprint string, route telemetrymeta.SafeRoute, site telemetrymeta.FailureSite, operation string) {
	if err == nil || errors.Is(err, context.Canceled) || IsRepeat(err) || ctx.Err() != nil {
		return
	}
	tags, send := admitPlan(tags)
	if !send || !enterCapture(ctx) {
		return
	}
	defer leaveCapture()
	ok, dropped := admitErrorFingerprint(fingerprint, operation, time.Now().UTC())
	if !ok {
		return
	}
	capture(sentry.LevelError, err, withDropped(tags, dropped), fingerprint, route, site, false)
}

// withDropped returns tags carrying how many events of this fingerprint the
// budget refused since the last one sent. tags is never modified.
func withDropped(tags map[string]string, dropped int) map[string]string {
	if dropped <= 0 {
		return tags
	}
	out := make(map[string]string, len(tags)+1)
	for k, v := range tags {
		out[k] = v
	}
	out["dropped_since_last"] = strconv.Itoa(dropped)
	return out
}

// allowErrorFingerprintFor applies the per-fingerprint budget and the
// per-install daily total (maxErrorsPerInstallDay). Once a day has
// seen maxErrorFingerprintsPerDay distinct fingerprints, a new one shares an
// overflow bucket for its operation rather than one bucket for the whole
// daemon, so a noisy day cannot hide a new failure in a different operation.
func allowErrorFingerprintFor(fingerprint, operation string, now time.Time) bool {
	ok, _ := admitErrorFingerprint(fingerprint, operation, now)
	return ok
}

// admitErrorFingerprint is allowErrorFingerprintFor that also reports, for an
// admitted event, how many were refused since the last admitted one.
func admitErrorFingerprint(fingerprint, operation string, now time.Time) (bool, int) {
	overflow := "unknown"
	if _, ok := operationLabels[operation]; ok {
		overflow = "overflow:" + operation
	}
	if !safeFingerprint.MatchString(fingerprint) {
		fingerprint = overflow
	}
	errorBudget.Lock()
	defer errorBudget.Unlock()
	day := now.YearDay() + now.Year()*366
	if errorBudget.day != day {
		// A new day refills every budget but keeps the refused counts, so the
		// first event sent tomorrow still reports what today dropped.
		groups := make(map[string]errorBudgetGroup)
		for key, group := range errorBudget.groups {
			if group.dropped > 0 {
				groups[key] = errorBudgetGroup{dropped: group.dropped}
			}
		}
		errorBudget.day = day
		errorBudget.total = 0
		errorBudget.groups = groups
	}
	group, known := errorBudget.groups[fingerprint]
	if !known && len(errorBudget.groups) >= maxErrorFingerprintsPerDay {
		fingerprint = overflow
		group = errorBudget.groups[fingerprint]
	}
	minute := now.Unix() / 60
	if group.minute != minute {
		group.minute = minute
		group.minuteCount = 0
	}
	if errorBudget.total >= maxErrorsPerInstallDay || group.minuteCount >= maxErrorsPerFingerprintMinute || group.dayCount >= maxErrorsPerFingerprintDay {
		group.dropped++
		errorBudget.groups[fingerprint] = group
		return false, 0
	}
	group.minuteCount++
	group.dayCount++
	errorBudget.total++
	dropped := group.dropped
	group.dropped = 0
	errorBudget.groups[fingerprint] = group
	return true, dropped
}

// CapturePanic captures a recovered panic at fatal level. No-op when disabled.
func CapturePanic(ctx context.Context, tags map[string]string, fingerprint string, route telemetrymeta.SafeRoute, site telemetrymeta.FailureSite) {
	if ctx.Err() != nil || !enterCapture(ctx) {
		return
	}
	defer leaveCapture()
	capture(sentry.LevelFatal, nil, tags, fingerprint, route, site, true)
}

// RecoverBackground reports a panic without sending its value to Sentry, then
// preserves the daemon's crash-on-panic behavior. Defer it at the goroutine entry.
func RecoverBackground() {
	rec := recover()
	if rec == nil {
		return
	}
	site := telemetrymeta.CurrentFailureSite()
	kind := telemetrymeta.PanicKind(rec)
	log.Printf("daemon background panic: %v\n%s", rec, debug.Stack())
	CapturePanic(context.Background(), map[string]string{
		"component":  "daemon",
		"operation":  "background_panic",
		"panic_kind": kind,
	}, telemetrymeta.Fingerprint("daemon", "background_panic", site.String(), kind), telemetrymeta.SafeRoute{}, site)
	panic(rec)
}

func capture(level sentry.Level, err error, tags map[string]string, fingerprint string, route telemetrymeta.SafeRoute, site telemetrymeta.FailureSite, isPanic bool) {
	hub := sentry.CurrentHub().Clone()
	hub.WithScope(func(scope *sentry.Scope) {
		scope.SetLevel(level)
		applyTags(scope, level, tags, route)
		if fingerprint != "" {
			scope.SetFingerprint([]string{fingerprint})
		}
		event := sentry.NewEvent()
		event.Level = level
		if isPanic {
			event.Exception = []sentry.Exception{{Stacktrace: siteStacktrace(site, tags["operation"])}}
		} else if helper := (*helperError)(nil); errors.As(err, &helper) {
			event.Exception = []sentry.Exception{{Stacktrace: helper.stack}}
		} else {
			event.SetException(err, 10)
			// SetException adds a reporting-goroutine stack when no error stack exists.
			if len(event.Exception) > 0 && sentry.ExtractStacktrace(err) == nil {
				event.Exception[len(event.Exception)-1].Stacktrace = nil
				if site.String() != "" {
					event.Exception[len(event.Exception)-1].Stacktrace = siteStacktrace(site, tags["operation"])
				}
			}
		}
		hub.CaptureEvent(event)
	})
}

func siteStacktrace(site telemetrymeta.FailureSite, operation string) *sentry.Stacktrace {
	if frames := site.Frames(); len(frames) > 0 {
		out := make([]sentry.Frame, 0, len(frames))
		for i := len(frames) - 1; i >= 0; i-- {
			out = append(out, sentry.NewFrame(frames[i]))
		}
		return &sentry.Stacktrace{Frames: out}
	}
	if site.String() != "" {
		return &sentry.Stacktrace{Frames: []sentry.Frame{{Function: site.String(), Lineno: site.Line(), InApp: true}}}
	}
	if _, ok := operationLabels[operation]; !ok {
		operation = "unknown"
	}
	return &sentry.Stacktrace{Frames: []sentry.Frame{{Function: "ao.daemon." + operation, InApp: true}}}
}

func applyTags(scope *sentry.Scope, level sentry.Level, tags map[string]string, route telemetrymeta.SafeRoute) {
	scope.SetTag("platform", "daemon")
	// Non-fatal events carry the plan admitPlan read; panics read it now.
	plan := tags["plan"]
	if plan == "" {
		plan = currentPlan()
	}
	scope.SetTag("plan", plan)
	if level == sentry.LevelFatal || isPaidPlan(plan) || fullRate.Load() {
		scope.SetTag("sample_rate", fatalErrorRate)
	} else {
		scope.SetTag("sample_rate", sampledErrorRate)
	}
	for k, v := range tags {
		if k == "install_id" || k == "path" || k == "area" || k == "sample_rate" || k == "plan" {
			continue
		}
		if v != "" {
			scope.SetTag(k, v)
		}
	}
	if tags["operation"] == "http_request" || tags["operation"] == "http_request_panic" {
		path := route.String()
		if path != "unmatched" && safeRoute.MatchString(path) {
			approvedRoutes.Store(path, struct{}{})
		}
		scope.SetTag("path", path)
	}
	if area := tags["area"]; safeSentryTag("area", area) {
		scope.SetTag("area", area)
	}
	if id := installID.Load(); id != nil && *id != "" {
		scope.SetTag("install_id", *id)
	}
}

// Area classifies only errors with concrete type or code evidence.
func Area(err error, code string) string {
	switch {
	case code == "WORKSPACE_GIT_READ_FAILED":
		return "git"
	case strings.HasPrefix(code, "AGENT_AUTH_"), strings.HasPrefix(code, "RUNTIME_"), strings.HasPrefix(code, "SPAWN_"):
		return "agent"
	}
	var sqliteErr *sqlite3.Error
	if errors.As(err, &sqliteErr) {
		return "db"
	}
	var opErr *net.OpError
	var dnsErr *net.DNSError
	var urlErr *url.Error
	if errors.As(err, &opErr) || errors.As(err, &dnsErr) || errors.As(err, &urlErr) {
		return "network"
	}
	return ""
}

// Flush waits up to timeout for buffered events to send. Call on shutdown.
func Flush(timeout time.Duration) {
	if enabled.Load() {
		sentry.Flush(timeout)
	}
}

const ownModule = "github.com/aoagents/agent-orchestrator/"

var goTypeName = regexp.MustCompile(`^\*?[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$`)

func safeTypeName(name string) bool { return len(name) <= 128 && goTypeName.MatchString(name) }
func safeFrameFilename(name string) string {
	if filepath.IsAbs(name) || strings.HasPrefix(name, `\`) || (len(name) >= 2 && name[1] == ':') {
		return ""
	}
	return name
}
