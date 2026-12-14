package sentryobs

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"
	"github.com/go-chi/chi/v5"
	sqlite3 "modernc.org/sqlite"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry/policyauthority"
	stackerrors "github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

func TestShouldCaptureStatus(t *testing.T) {
	t.Parallel()
	cases := map[int]bool{
		200: false,
		404: false,
		500: true,
		502: true,
		503: false, // transient contention (see #4325) — never an issue
		504: true,
	}
	for status, want := range cases {
		if got := ShouldCaptureStatus(status); got != want {
			t.Fatalf("ShouldCaptureStatus(%d) = %v, want %v", status, got, want)
		}
	}
}

func TestErrorFingerprintBudgetKeepsFirstEventsAndResets(t *testing.T) {
	when := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	fingerprint := "9999999999999999"
	for i := 0; i < 5; i++ {
		if !allowErrorFingerprintFor(fingerprint, "", when) {
			t.Fatalf("event %d was dropped", i)
		}
	}
	if allowErrorFingerprintFor(fingerprint, "", when) {
		t.Fatal("sixth event in a minute was accepted")
	}
	if !allowErrorFingerprintFor(fingerprint, "", when.Add(time.Minute)) {
		t.Fatal("new minute did not admit a new event")
	}
	if !allowErrorFingerprintFor(fingerprint, "", when.Add(24*time.Hour)) {
		t.Fatal("new day did not reset the budget")
	}
}

func TestErrorBudgetCapsInstallTotalPerDay(t *testing.T) {
	when := time.Date(2026, 11, 3, 10, 0, 0, 0, time.UTC)
	for i := range maxErrorsPerInstallDay {
		if !allowErrorFingerprintFor(fmt.Sprintf("%016x", 0xa000+i), "", when) {
			t.Fatalf("event %d under the install total was dropped", i)
		}
	}
	if allowErrorFingerprintFor("bbbbbbbbbbbbbbbb", "", when) {
		t.Fatal("a new fingerprint passed the per-install daily total")
	}
	if !allowErrorFingerprintFor("bbbbbbbbbbbbbbbb", "", when.Add(24*time.Hour)) {
		t.Fatal("new UTC day did not reset the install total")
	}
}

func TestErrorFingerprintBudgetCapsOverflowBucket(t *testing.T) {
	when := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	errorBudget.Lock()
	previousDay, previousGroups := errorBudget.day, errorBudget.groups
	errorBudget.day = when.YearDay() + when.Year()*366
	errorBudget.groups = make(map[string]errorBudgetGroup, maxErrorFingerprintsPerDay+1)
	for i := range maxErrorFingerprintsPerDay {
		errorBudget.groups[fmt.Sprintf("%016x", i)] = errorBudgetGroup{}
	}
	errorBudget.Unlock()
	t.Cleanup(func() {
		errorBudget.Lock()
		errorBudget.day, errorBudget.groups = previousDay, previousGroups
		errorBudget.Unlock()
	})
	for i := range maxErrorsPerFingerprintMinute {
		if !allowErrorFingerprintFor(fmt.Sprintf("%016x", maxErrorFingerprintsPerDay+i), "", when) {
			t.Fatalf("overflow event %d was dropped", i)
		}
	}
	if allowErrorFingerprintFor("ffffffffffffffff", "", when) {
		t.Fatal("overflow bucket admitted a sixth event in the minute")
	}
	errorBudget.Lock()
	count := len(errorBudget.groups)
	group := errorBudget.groups["unknown"]
	errorBudget.Unlock()
	if count != maxErrorFingerprintsPerDay+1 || group.minuteCount != maxErrorsPerFingerprintMinute {
		t.Fatalf("overflow bucket = (%d groups, %d events), want (%d groups, %d events)", count, group.minuteCount, maxErrorFingerprintsPerDay+1, maxErrorsPerFingerprintMinute)
	}
}

func TestInitNoDSNIsNoOp(t *testing.T) {
	if err := Init(Config{}); err != nil {
		t.Fatalf("Init with empty DSN: %v", err)
	}
	if Enabled() {
		t.Fatal("Sentry should be disabled without a DSN")
	}
	// Capture calls must be safe no-ops when disabled.
	CaptureError(context.TODO(), errString("boom"), map[string]string{"path": "/x"}, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	CapturePanic(context.TODO(), nil, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	Flush(0)
}

func TestCaptureTagsAuthoritativeInstallID(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Release: "1.2.3", Environment: "stable", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	CaptureError(context.Background(), errString("boom"), map[string]string{"install_id": "ins_spoofed"}, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	select {
	case event := <-transport.events:
		if event.Tags["install_id"] != "ins_sampled_5" {
			t.Fatalf("install tag = %q", event.Tags["install_id"])
		}
		if event.User.ID != "ins_sampled_5" || event.User.Email != "" || event.Release != "1.2.3" || event.Environment != "stable" {
			t.Fatalf("Sentry identity or build context = user=%+v release=%q environment=%q", event.User, event.Release, event.Environment)
		}
	case <-time.After(time.Second):
		t.Fatal("Sentry event missing")
	}
}

func TestCaptureWithoutInstallIDSendsOnlyPanics(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 2)}
	if err := Init(Config{DSN: "https://public@example.com/1", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	if !Enabled() {
		t.Fatal("missing installation ID disabled Sentry")
	}
	// An unknown install is outside the error sample; a panic still sends.
	CaptureError(context.Background(), errString("boom"), nil, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	CapturePanic(context.Background(), map[string]string{"install_id": "ins_spoofed"}, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	select {
	case event := <-transport.events:
		if event.Level != sentry.LevelFatal {
			t.Fatalf("unsampled install sent a non-fatal error: level=%q", event.Level)
		}
		if _, ok := event.Tags["install_id"]; ok {
			t.Fatal("event used a caller supplied installation ID")
		}
		if event.User.ID != "" {
			t.Fatalf("event used a caller supplied user ID: %+v", event.User)
		}
		if event.Tags["sample_rate"] != "1" {
			t.Fatalf("panic sample_rate = %q, want 1", event.Tags["sample_rate"])
		}
		if event.Release != "unknown" || event.Environment != "unknown" {
			t.Fatalf("missing build context fallback: release=%q environment=%q", event.Release, event.Environment)
		}
	case <-time.After(time.Second):
		t.Fatal("Sentry event missing")
	}
	select {
	case event := <-transport.events:
		t.Fatalf("unexpected second event: %+v", event.Tags)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestInstallErrorSampleIsOneInTenByInstallID(t *testing.T) {
	// Pinned against the Electron main implementation of the same hash.
	if !InstallInErrorSample("ins_sampled_5") || InstallInErrorSample("ins_unsampled_0") || InstallInErrorSample("") {
		t.Fatal("install sample does not match sha256(install_id) % 10 == 0")
	}
	in := 0
	for i := range 10_000 {
		if InstallInErrorSample(fmt.Sprintf("ins_%d", i)) {
			in++
		}
	}
	if in < 900 || in > 1100 {
		t.Fatalf("%d of 10000 installs sampled, want about 1000", in)
	}
}

func TestUnsampledInstallSendsNoErrors(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_unsampled_0", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	CaptureError(context.Background(), errString("boom"), nil, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	CaptureBackground(context.Background(), errString("boom"), "chat", "chat_turn", nil)
	select {
	case event := <-transport.events:
		t.Fatalf("unsampled install sent %+v", event.Tags)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestCaptureChecksDurableConsentAtEachCapture(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 4)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	policyPath := filepath.Join(t.TempDir(), policyauthority.FileName)
	reader := policyauthority.New(policyPath)
	SetPolicyCheck(func(ctx context.Context) bool { return reader.EventsAllowed(ctx, true, true) })
	writePolicy := func(eventsEnabled, productionConsent bool) {
		t.Helper()
		raw := fmt.Sprintf(`{"schema_version":2,"events_enabled":%t,"consent_generation":"7f80c8a9-ec67-4a16-a067-a444ffcc5cca","consent_production_enabled":%t,"updated_at":"2026-08-28T10:15:30.000Z"}`, eventsEnabled, productionConsent)
		if err := os.WriteFile(policyPath, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	capture := func() {
		CaptureError(context.Background(), errString("synthetic"), nil, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	}
	capture()
	if len(transport.events) != 1 {
		t.Fatal("missing policy did not use default on")
	}
	writePolicy(true, false)
	capture()
	if len(transport.events) != 2 {
		t.Fatal("legacy production flag vetoed opt-in")
	}
	writePolicy(true, true)
	capture()
	if len(transport.events) != 3 {
		t.Fatal("opt-in did not reach transport")
	}
	writePolicy(false, true)
	capture()
	if len(transport.events) != 3 {
		t.Fatal("durable opt-out reached transport")
	}
}

func TestCaptureRejectsPolicyReplacedDuringCheck(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	ctx := context.Background()
	SetPolicyCheck(func(got context.Context) bool {
		if got != ctx {
			t.Error("capture context was not passed to the policy reader")
		}
		SetPolicyCheck(nil)
		return true
	})
	CaptureError(ctx, errString("synthetic"), nil, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	if len(transport.events) != 0 {
		t.Fatal("capture entered after its policy check was replaced")
	}
}

type recordingTransport struct{ events chan *sentry.Event }

func (*recordingTransport) Configure(sentry.ClientOptions)        {}
func (*recordingTransport) Flush(time.Duration) bool              { return true }
func (*recordingTransport) FlushWithContext(context.Context) bool { return true }
func (*recordingTransport) Close()                                {}
func (t *recordingTransport) SendEvent(event *sentry.Event)       { t.events <- event }

func TestScrubEventStripsPathsAndContext(t *testing.T) {
	t.Parallel()
	event := &sentry.Event{
		Message:    "failed at /Users/dave/ao/main.go",
		ServerName: "daves-macbook.local",
		Request:    &sentry.Request{URL: "http://127.0.0.1:3001/api/v1/x"},
		Contexts:   map[string]sentry.Context{"runtime": {"go_stack": "secret stack argument"}},
		Tags:       map[string]string{"path": "unmatched", "operation": "http_request"},
		Exception: []sentry.Exception{{
			Value: "open /home/eve/ws/file: denied",
			Stacktrace: &sentry.Stacktrace{Frames: []sentry.Frame{
				{Function: "safeFunction", Lineno: 42, AbsPath: "/Users/dave/ao/backend/internal/x.go", Filename: "/Users/dave/ao/backend/internal/x.go", ContextLine: "secret source", Vars: map[string]interface{}{"secret": "value"}},
			}},
		}},
	}
	out := scrubEvent(event)
	if out.Message != "HTTP server error" {
		t.Fatalf("message not scrubbed: %q", out.Message)
	}
	if out.ServerName != "" {
		t.Fatalf("server name not cleared: %q", out.ServerName)
	}
	if out.Request != nil {
		t.Fatal("request context not dropped")
	}
	if out.Exception[0].Value != "" || out.Exception[0].Type != "HTTP server error" {
		t.Fatalf("exception value not scrubbed: %q", out.Exception[0].Value)
	}
	f := out.Exception[0].Stacktrace.Frames[0]
	if f.AbsPath != "" || f.Filename != "" || f.ContextLine != "" || len(f.Vars) != 0 || f.Function != "safeFunction" || f.Lineno != 42 {
		t.Fatalf("frame paths not scrubbed: %+v", f)
	}
	if len(out.Contexts) != 3 || out.Contexts["runtime"]["go_stack"] != nil || out.Contexts["runtime"]["version"] == "" || out.Contexts["device"]["arch"] == "" || out.Contexts["os"]["name"] == "" || len(out.Tags) != 2 {
		t.Fatalf("dynamic context or tag survived: contexts=%+v tags=%+v", out.Contexts, out.Tags)
	}
}

func TestCaptureBoundaryKeepsDiagnosticsWithoutUserNames(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 3)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })

	const secret = "PrivateProjectOrSession_Z9"
	tags := map[string]string{
		"component": "httpd", "operation": "http_request", "method": "GET", "category": "http_5xx", "platform": "daemon",
		"status": "500", "error_kind": "internal", "error_code": "INTERNAL_ERROR",
		"path": "/api/v1/projects/" + secret, "request_id": secret,
	}
	for _, err := range []error{
		fmt.Errorf("get project %s: storage failed", secret),
		fmt.Errorf("get session %s: repo %s failed", secret, secret),
		fmt.Errorf("open /tmp/%s/worktree: access denied", secret),
	} {
		CaptureError(context.Background(), err, tags, "0123456789abcdef", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	}
	for i := 0; i < 3; i++ {
		event := <-transport.events
		if event.Message != "HTTP server error (INTERNAL_ERROR)" || len(event.Exception) == 0 || event.Exception[0].Value != "" || event.Exception[0].Type != event.Message {
			t.Fatalf("unsafe title fields: message=%q exception=%+v", event.Message, event.Exception)
		}
		if event.Tags["method"] != "GET" || event.Tags["error_code"] != "INTERNAL_ERROR" || event.Tags["install_id"] != "ins_sampled_5" || event.Tags["category"] != "http_5xx" || event.Tags["platform"] != "daemon" || event.Tags["status"] != "500" || event.Exception[0].Stacktrace != nil {
			t.Fatalf("diagnostics lost: %+v", event)
		}
		if event.Fingerprint[0] != "0123456789abcdef" {
			t.Fatalf("fingerprint lost: %+v", event.Fingerprint)
		}
		if event.Tags["path"] != "unmatched" {
			t.Fatalf("unsafe route fallback: %+v", event.Tags)
		}
		if _, ok := event.Tags["request_id"]; ok {
			t.Fatalf("untrusted request id leaked: %+v", event.Tags)
		}
		encoded, marshalErr := event.MarshalJSON()
		if marshalErr != nil || strings.Contains(string(encoded), secret) {
			t.Fatalf("sensitive value in outbound event: %s, marshal error: %v", encoded, marshalErr)
		}
	}

	panicSite := telemetrymeta.CurrentFailureSite()
	CapturePanic(context.Background(), map[string]string{
		"component": "httpd", "operation": "http_request_panic", "panic_kind": "string", "path": "/" + secret,
	}, "fedcba9876543210", telemetrymeta.RoutePattern(nil), panicSite)
	event := <-transport.events
	if event.Message != "http handler panic" || event.Exception[0].Value != "" || event.Exception[0].Type != event.Message {
		t.Fatalf("unsafe panic title: %+v", event)
	}
	if event.User.ID != "ins_sampled_5" || event.Release == "" || event.Environment == "" {
		t.Fatalf("panic lost Sentry identity or build context: %+v", event)
	}
	if len(event.Fingerprint) != 1 || event.Fingerprint[0] != "fedcba9876543210" || !strings.HasSuffix(event.Exception[0].Stacktrace.Frames[len(event.Exception[0].Stacktrace.Frames)-1].Module+"."+event.Exception[0].Stacktrace.Frames[len(event.Exception[0].Stacktrace.Frames)-1].Function, panicSite.String()) {
		t.Fatalf("panic did not group at AO failure site: %+v", event)
	}
	encoded, err := event.MarshalJSON()
	if err != nil || strings.Contains(string(encoded), secret) {
		t.Fatalf("sensitive panic value in outbound event: %s, marshal error: %v", encoded, err)
	}

	CaptureError(context.Background(), errString(secret), map[string]string{
		"operation": secret, "error_code": "PRIVATEPROJECTORSESSION_Z9", "path": "/" + secret,
	}, secret, telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	event = <-transport.events
	if event.Message != "daemon error" || event.Exception[0].Type != "daemon error" || event.Exception[0].Value != "" || len(event.Fingerprint) != 0 || event.Tags["error_code"] != "" || event.Tags["operation"] != "" || event.Tags["path"] != "" {
		t.Fatalf("unknown code, operation, or fingerprint survived: %+v", event)
	}
	encoded, err = event.MarshalJSON()
	if err != nil || strings.Contains(string(encoded), secret) {
		t.Fatalf("sensitive fallback value in outbound event: %s, marshal error: %v", encoded, err)
	}
}

func TestCaptureBoundaryKeepsRegisteredRouteTemplate(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 2)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })

	router := chi.NewRouter()
	router.Get("/api/v1/projects/{projectID}", func(w http.ResponseWriter, r *http.Request) {
		CaptureError(r.Context(), errString("get project PrivateProjectOrSession_Z9 failed"), map[string]string{
			"operation": "http_request", "path": r.URL.Path,
		}, "0123456789abcdef", telemetrymeta.RoutePattern(r), telemetrymeta.FailureSite{})
		w.WriteHeader(http.StatusInternalServerError)
	})
	router.Get("/api/v1/projects", func(w http.ResponseWriter, r *http.Request) {
		CaptureError(r.Context(), errString("list projects failed"), map[string]string{
			"operation": "http_request", "path": r.URL.Path,
		}, "0123456789abcdef", telemetrymeta.RoutePattern(r), telemetrymeta.FailureSite{})
		w.WriteHeader(http.StatusInternalServerError)
	})
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/projects/PrivateProjectOrSession_Z9", nil))
	event := <-transport.events
	if event.Tags["path"] != "/api/v1/projects/{projectID}" || event.Message != "HTTP server error" {
		t.Fatalf("registered route or operation lost: %+v", event)
	}
	encoded, err := event.MarshalJSON()
	if err != nil || strings.Contains(string(encoded), "PrivateProjectOrSession_Z9") {
		t.Fatalf("request path leaked through registered route: %s, marshal error: %v", encoded, err)
	}
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/projects", nil))
	if static := <-transport.events; static.Tags["path"] != "/api/v1/projects" {
		t.Fatalf("registered static route lost: %+v", static.Tags)
	}
}

func TestCaptureBoundaryScrubsAgentRelaunchFailure(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Release: "2.0.0", Environment: "stable", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	const secret = "PrivateProjectOrSession_Z9"
	CaptureError(context.Background(), fmt.Errorf("resume session %s: %s", secret, secret), map[string]string{
		"component": "session_service", "operation": "resume_agent", "area": "agent",
		"error_code": "AGENT_RESUME_FAILED", "step": "runtime", "request_id": secret, "cause_type": secret,
	}, "0123456789abcdef", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	event := <-transport.events
	if event.Message != "Agent resume failed (AGENT_RESUME_FAILED)" || event.Exception[0].Value != "" ||
		event.Tags["component"] != "session_service" || event.Tags["operation"] != "resume_agent" ||
		event.Tags["error_code"] != "AGENT_RESUME_FAILED" || event.Tags["area"] != "agent" ||
		event.Tags["step"] != "runtime" || event.Tags["path"] != "" ||
		len(event.Fingerprint) != 1 || event.Fingerprint[0] != "0123456789abcdef" {
		t.Fatalf("agent relaunch diagnostics = %+v", event)
	}
	encoded, err := event.MarshalJSON()
	if err != nil || strings.Contains(string(encoded), secret) {
		t.Fatalf("agent relaunch leaked sensitive context: %s, marshal error: %v", encoded, err)
	}
}

func TestCaptureBoundaryUsesFailureSiteAndFixedAreaLabel(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 2)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Release: "2.0.0", Environment: "nightly", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	const secret = "PrivateProjectOrSession_Z9"
	tags := map[string]string{"operation": "http_request", "error_code": "WORKSPACE_GIT_READ_FAILED", "area": "git", "path": "/" + secret}
	site := telemetrymeta.CurrentFailureSite()
	CaptureError(context.Background(), fmt.Errorf("get project %s: git failed", secret), tags, "0123456789abcdef", telemetrymeta.RoutePattern(nil), site)
	event := <-transport.events
	if site.String() == "" || strings.Contains(site.String(), "sentryobs.CaptureError") {
		t.Fatalf("failure site = %q", site.String())
	}
	if event.Message != "Git operation failed (WORKSPACE_GIT_READ_FAILED)" || event.Tags["area"] != "git" {
		t.Fatalf("fixed diagnostics lost: %+v", event)
	}
	wantGroup := "0123456789abcdef"
	if len(event.Fingerprint) != 1 || event.Fingerprint[0] != wantGroup {
		t.Fatalf("route and code fingerprint = %v, want %q", event.Fingerprint, wantGroup)
	}
	if event.Exception[0].Stacktrace == nil {
		t.Fatal("ordinary Go error lost failure site stack")
	}
	encoded, err := event.MarshalJSON()
	if err != nil || strings.Contains(string(encoded), secret) {
		t.Fatalf("sensitive outbound event: %s, marshal error: %v", encoded, err)
	}

	CaptureError(context.Background(), fmt.Errorf("request canceled: %w", context.Canceled), tags, "0123456789abcdef", telemetrymeta.RoutePattern(nil), site)
	select {
	case event := <-transport.events:
		t.Fatalf("canceled request captured: %+v", event)
	default:
	}
}

func TestRecoverBackgroundReportsSanitizedPanicUnderConsent(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	assertRepanic := func(value string) {
		t.Helper()
		func() {
			defer func() {
				if got := recover(); got != value {
					t.Fatalf("background panic = %v, want %q", got, value)
				}
			}()
			defer RecoverBackground()
			panic(value)
		}()
	}
	assertRepanic("resume agent ai-sports-coach-113")
	select {
	case event := <-transport.events:
		if event.Message != "daemon background panic" || event.User.ID != "ins_sampled_5" || event.Tags["panic_kind"] != "string" {
			t.Fatalf("background panic metadata = %+v", event)
		}
		if len(event.Fingerprint) != 1 || len(event.Exception) != 1 || len(event.Exception[0].Stacktrace.Frames) < 2 || strings.Contains(event.Exception[0].Stacktrace.Frames[0].Function, "sentryobs.RecoverBackground") {
			t.Fatalf("background panic grouping or culprit = %+v", event)
		}
		encoded, err := event.MarshalJSON()
		if err != nil || strings.Contains(string(encoded), "ai-sports-coach-113") {
			t.Fatalf("background panic leaked private value: %s, error: %v", encoded, err)
		}
	default:
		t.Fatal("background panic was not captured")
	}
	SetPolicyCheck(func(context.Context) bool { return false })
	assertRepanic("private branch")
	select {
	case event := <-transport.events:
		t.Fatalf("opted out background panic was captured: %+v", event)
	default:
	}
}

func TestSentryTagRules(t *testing.T) {
	t.Parallel()
	for value, want := range map[string]bool{"500": true, "502": true, "503": true, "409": true, "400": true, "399": false, "600": false, "500x": false} {
		if got := safeSentryTag("status", value); got != want {
			t.Fatalf("status %q allowed = %v, want %v", value, got, want)
		}
	}
	if !safeErrorCode("INTERNAL_ERROR") || safeErrorCode("PRIVATEPROJECTORSESSION_Z9") {
		t.Fatal("error code allowlist accepted a synthetic code or rejected a known code")
	}
	if safeSentryTag("path", "/api/v1/projects/PrivateProjectOrSession_Z9") ||
		safeSentryTag("path", "/api/v1/projects/{projectID}/PrivateProjectOrSession_Z9") ||
		!safeSentryTag("path", "unmatched") {
		t.Fatal("route tag accepted an unregistered path or rejected the fixed fallback")
	}
	if !safeSentryTag("step", "runtime") || safeSentryTag("step", "PrivateProjectOrSession_Z9") || safeSentryTag("area", "update") {
		t.Fatal("step or area tag accepted a dynamic or unsupported value")
	}
	for _, step := range []string{"workspace roots", "provider ownership", "chat start"} {
		if !safeSentryTag("step", step) {
			t.Fatalf("fixed chat relaunch step %q was dropped", step)
		}
	}
}

func TestAreaRequiresErrorEvidence(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		err  error
		code string
		want string
	}{
		{errString("project PrivateProjectOrSession_Z9"), "", ""},
		{errString("git failure"), "WORKSPACE_GIT_READ_FAILED", "git"},
		{errString("agent failure"), "SPAWN_CREATE_FAILED", "agent"},
		{&sqlite3.Error{}, "", "db"},
		{&fs.PathError{Op: "open", Path: "/private/PrivateProjectOrSession_Z9", Err: fs.ErrNotExist}, "", ""},
		{&net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}, "", "network"},
		{&net.DNSError{Err: "no such host", Name: "PrivateProjectOrSession_Z9"}, "", "network"},
		{&url.Error{Op: "Get", URL: "https://PrivateProjectOrSession_Z9.test", Err: errors.New("connection refused")}, "", "network"},
	} {
		if got := Area(tc.err, tc.code); got != tc.want {
			t.Fatalf("Area(%q, %q) = %q, want %q", tc.err, tc.code, got, tc.want)
		}
	}
}

func TestPolicyDisableDrainsEnteredProviderCallAndRejectsLaterCapture(t *testing.T) {
	transport := &blockingTransport{started: make(chan struct{}, 1), release: make(chan struct{})}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatalf("Init: %v", err)
	}
	t.Cleanup(func() {
		SetPolicyCheck(nil)
		enabled.Store(false)
	})
	SetPolicyCheck(func(context.Context) bool { return true })

	captured := make(chan struct{})
	go func() {
		CaptureError(context.Background(), errString("before opt-out"), nil, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
		close(captured)
	}()
	select {
	case <-transport.started:
	case <-time.After(time.Second):
		t.Fatal("provider call did not start")
	}

	SetPolicyCheck(func(context.Context) bool { return false })
	drained := make(chan error, 1)
	go func() { drained <- Drain(context.Background()) }()
	select {
	case err := <-drained:
		t.Fatalf("drain completed while provider call was active: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	close(transport.release)
	select {
	case <-captured:
	case <-time.After(time.Second):
		t.Fatal("capture did not finish")
	}
	if err := <-drained; err != nil {
		t.Fatalf("Drain: %v", err)
	}

	CaptureError(context.Background(), errString("after opt-out"), nil, "fp", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	if got := transport.calls.Load(); got != 1 {
		t.Fatalf("provider calls = %d, want only the call entered before opt-out", got)
	}
}

type blockingTransport struct {
	started chan struct{}
	release chan struct{}
	calls   atomic.Int64
}

func (t *blockingTransport) Configure(sentry.ClientOptions) {}
func (t *blockingTransport) Flush(time.Duration) bool       { return true }
func (t *blockingTransport) FlushWithContext(context.Context) bool {
	return true
}
func (t *blockingTransport) Close() {}
func (t *blockingTransport) SendEvent(*sentry.Event) {
	t.calls.Add(1)
	t.started <- struct{}{}
	<-t.release
}

type errString string

func (e errString) Error() string { return string(e) }

func TestErrorFingerprintDailyCapReportsDroppedOnNextSend(t *testing.T) {
	when := time.Date(2026, 11, 3, 10, 0, 0, 0, time.UTC)
	fingerprint := "aaaaaaaaaaaaaaa1"
	for i := 0; i < maxErrorsPerFingerprintDay; i++ {
		// One per minute keeps the per-minute limit out of the way.
		ok, dropped := admitErrorFingerprint(fingerprint, "", when.Add(time.Duration(i)*time.Minute))
		if !ok || dropped != 0 {
			t.Fatalf("event %d: admitted=%v dropped=%d, want admitted with nothing dropped", i, ok, dropped)
		}
	}
	for i := 0; i < 3; i++ {
		if ok, _ := admitErrorFingerprint(fingerprint, "", when.Add(time.Hour+time.Duration(i)*time.Minute)); ok {
			t.Fatalf("event %d past the daily cap of %d was admitted", maxErrorsPerFingerprintDay+i, maxErrorsPerFingerprintDay)
		}
	}
	ok, dropped := admitErrorFingerprint(fingerprint, "", when.Add(24*time.Hour))
	if !ok || dropped != 3 {
		t.Fatalf("first event of the next day: admitted=%v dropped=%d, want admitted carrying 3", ok, dropped)
	}
	if ok, dropped := admitErrorFingerprint(fingerprint, "", when.Add(24*time.Hour+time.Minute)); !ok || dropped != 0 {
		t.Fatalf("the dropped count was reported twice: admitted=%v dropped=%d", ok, dropped)
	}
	tags := withDropped(map[string]string{"operation": "chat_spawn"}, 3)
	if tags["dropped_since_last"] != "3" || !safeSentryTag("dropped_since_last", "3") {
		t.Fatalf("dropped_since_last tag = %q, or it does not pass the tag filter", tags["dropped_since_last"])
	}
	for _, tag := range [][2]string{{"failed_step", "worktree"}, {"cause", "branch_exists"}} {
		if !safeSentryTag(tag[0], tag[1]) {
			t.Errorf("safeSentryTag(%s=%s) = false, want true", tag[0], tag[1])
		}
	}
	if safeSentryTag("cause", "fatal: /Users/me/repo") {
		t.Error("free-text cause passed the tag filter")
	}
}

func TestStackPrivacyAndTypes(t *testing.T) {
	event := &sentry.Event{Exception: []sentry.Exception{
		{Type: "*apierr.Error", Value: "private", Stacktrace: &sentry.Stacktrace{Frames: []sentry.Frame{
			{Module: "github.com/aoagents/agent-orchestrator/backend/internal/httpd", Filename: "internal/httpd/log.go", AbsPath: "/private/log.go"},
			{Module: "net/http", Filename: "net/http/server.go", InApp: true},
			{Filename: "/Users/alice/x.go"}, {Filename: `C:\Users\bob\x.go`}, {Filename: `\\host\x.go`},
		}}},
		{Type: "*pkg.T[some/path.X]"}, {Type: strings.Repeat("x", 200)}, {Type: "*fmt.wrapError"},
	}}
	got := scrubEvent(event)
	if got.Exception[0].Type != "*apierr.Error" {
		t.Fatal("lost safe type")
	}
	for _, ex := range got.Exception {
		if ex.Value != "" {
			t.Fatal("leaked message")
		}
	}
	for _, ex := range got.Exception[1:] {
		if ex.Type != got.Message {
			t.Fatal("unsafe type")
		}
	}
	frames := got.Exception[0].Stacktrace.Frames
	if frames[0].Filename != "internal/httpd/log.go" || !frames[0].InApp || frames[1].InApp {
		t.Fatal("lost frame attribution")
	}
	for _, f := range frames[2:] {
		if f.Filename != "" || f.AbsPath != "" {
			t.Fatal("leaked absolute path")
		}
	}
}

func failureStackHelper() telemetrymeta.FailureSite { return telemetrymeta.CurrentFailureSite() }
func TestCurrentFailureSiteKeepsCallerStack(t *testing.T) {
	frames := failureStackHelper().Frames()
	if len(frames) < 2 || !strings.HasSuffix(frames[0].Function, ".failureStackHelper") {
		t.Fatalf("wrong frames: %v", frames)
	}
}

type testTypedErr struct{}

func (*testTypedErr) Error() string { return "private cause" }

func TestAsyncErrorChainAndRecordedStack(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 2)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	CaptureErrorAsync(context.Background(), fmt.Errorf("private outer: %w", &testTypedErr{}), map[string]string{"operation": "http_request"}, "ab1234567890abcd", telemetrymeta.SafeRoute{}, failureStackHelper())
	select {
	case event := <-transport.events:
		if len(event.Exception) != 2 || event.Exception[0].Type != "*sentryobs.testTypedErr" {
			t.Fatalf("lost chain: %+v", event.Exception)
		}
		for _, ex := range event.Exception {
			if ex.Value != "" {
				t.Fatal("leaked message")
			}
		}
		stack := event.Exception[1].Stacktrace
		if stack == nil || stack.Frames[len(stack.Frames)-1].Function != "failureStackHelper" {
			t.Fatalf("wrong failure stack: %+v", stack)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no async event")
	}
	CaptureBackground(context.Background(), errors.New("private"), "chat", "chat_turn", nil)
	select {
	case event := <-transport.events:
		// A stackless error shows the code that reported it, never the
		// capture goroutine's own frames.
		stack := event.Exception[len(event.Exception)-1].Stacktrace
		if stack == nil || stack.Frames[len(stack.Frames)-1].Function != "TestAsyncErrorChainAndRecordedStack" {
			t.Fatalf("background stack = %+v, want the reporting caller", stack)
		}
		for _, frame := range stack.Frames {
			if frame.Module == "github.com/getsentry/sentry-go" || strings.HasPrefix(frame.Function, "captureAsync") || strings.HasPrefix(frame.Function, "CaptureBackground") {
				t.Fatalf("reporter stack escaped: %+v", stack)
			}
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no background event")
	}
}

var initializationCaptureSentinel = stackerrors.New("private sentinel")

func wrapSentinelAtFailure() error {
	return stackerrors.Errorf("private runtime wrap: %w", initializationCaptureSentinel)
}

func TestSentinelCaptureUsesFailureStacks(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 2)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	for _, name := range []string{"direct", "wrapped"} {
		t.Run(name, func(t *testing.T) {
			err := initializationCaptureSentinel
			wantFunction, wantExceptions := "failureStackHelper", 1
			if name == "wrapped" {
				err = wrapSentinelAtFailure()
				wantFunction, wantExceptions = "wrapSentinelAtFailure", 2
			}
			CaptureErrorAsync(context.Background(), err, map[string]string{"operation": "http_request"}, telemetrymeta.Fingerprint("sentinel-stack", name), telemetrymeta.SafeRoute{}, failureStackHelper())
			select {
			case event := <-transport.events:
				if len(event.Exception) != wantExceptions {
					t.Fatalf("exception count = %d, want %d", len(event.Exception), wantExceptions)
				}
				for _, cause := range event.Exception[:len(event.Exception)-1] {
					if cause.Stacktrace != nil {
						t.Fatal("sentinel cause retained an initialization stack")
					}
				}
				stack := event.Exception[len(event.Exception)-1].Stacktrace
				if stack == nil || len(stack.Frames) == 0 || stack.Frames[len(stack.Frames)-1].Function != wantFunction {
					t.Fatalf("outer stack does not identify %s: %+v", wantFunction, stack)
				}
				for _, frame := range stack.Frames {
					if frame.Function == "init" || strings.HasPrefix(frame.Function, "init.") {
						t.Fatal("initialization frame escaped in failure stack")
					}
				}
			case <-time.After(3 * time.Second):
				t.Fatal("no sentinel event")
			}
		})
	}
}

type originReporter struct{ origin error }

func (e *originReporter) Error() string       { return "mapped" }
func (e *originReporter) ReportOrigin() error { return e.origin }

// An API error built from another failure reports that failure's chain and
// origin stack too, without exposing it to errors.Is or errors.As.
func TestCaptureReportsTheOriginOfAMappedError(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 1)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	CaptureErrorAsync(context.Background(), &originReporter{origin: failureOrigin()}, map[string]string{"operation": "http_request"}, "ab1234567890abce", telemetrymeta.SafeRoute{}, telemetrymeta.FailureSite{})
	select {
	case event := <-transport.events:
		var found bool
		for _, ex := range event.Exception {
			if ex.Value != "" {
				t.Fatal("leaked message")
			}
			if ex.Stacktrace == nil {
				continue
			}
			for _, frame := range ex.Stacktrace.Frames {
				found = found || frame.Function == "failureOrigin"
			}
		}
		if !found {
			t.Fatalf("origin frames missing: %+v", event.Exception)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no event")
	}
}

func failureOrigin() error { return stackerrors.New("private origin") }
