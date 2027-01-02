package httpd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// TestRequestLoggerRecords5xxCause: the wire envelope collapses unrecognized
// service errors into "Internal server error", so the access log line is the
// only place the cause can survive. A 500 must carry it; a typed 4xx (whose
// envelope already explains itself) must not.
func TestRequestLoggerRecords5xxCause(t *testing.T) {
	cases := []struct {
		name      string
		err       error
		wantInLog string
		absent    bool
	}{
		{name: "raw error on 500 is logged", err: errors.New("gitworktree: worktree remove exploded"), wantInLog: "gitworktree: worktree remove exploded"},
		{name: "typed 404 carries no error attr", err: apierr.NotFound("SESSION_NOT_FOUND", "Unknown session"), wantInLog: "error=", absent: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			log := slog.New(slog.NewTextHandler(&buf, nil))
			sink := &captureSink{}
			handler := requestLogger(log, sink)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				envelope.WriteError(w, r, tc.err)
			}))

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions/x/kill", nil))

			got := buf.String()
			if tc.absent {
				if strings.Contains(got, tc.wantInLog) {
					t.Fatalf("log line unexpectedly contains %q:\n%s", tc.wantInLog, got)
				}
				if len(sink.events) != 0 {
					t.Fatalf("5xx telemetry events = %d, want 0 for typed 4xx", len(sink.events))
				}
				return
			}
			if !strings.Contains(got, tc.wantInLog) {
				t.Fatalf("log line missing %q:\n%s", tc.wantInLog, got)
			}
			if len(sink.events) != 1 || sink.events[0].Name != "ao.http.5xx" {
				t.Fatalf("telemetry events = %#v, want one ao.http.5xx event", sink.events)
			}
			payload := sink.events[0].Payload
			if got := payload["component"]; got != "httpd" {
				t.Fatalf("payload.component = %#v, want httpd", got)
			}
			if got := payload["operation"]; got != "http_request" {
				t.Fatalf("payload.operation = %#v, want http_request", got)
			}
			if got := payload["method"]; got != http.MethodPost {
				t.Fatalf("payload.method = %#v, want POST", got)
			}
			if got := payload["path"]; got != "unmatched" {
				t.Fatalf("payload.path = %#v, want fixed unmatched fallback", got)
			}
			if got := payload["status"]; got != http.StatusInternalServerError {
				t.Fatalf("payload.status = %#v, want 500", got)
			}
			if got := payload["status_family"]; got != "5xx" {
				t.Fatalf("payload.status_family = %#v, want 5xx", got)
			}
			if got := payload["error_kind"]; got != "internal" {
				t.Fatalf("payload.error_kind = %#v, want internal", got)
			}
			if got := payload["error_type"]; got != "unknown" {
				t.Fatalf("payload.error_type = %#v, want fixed unknown", got)
			}
			if got := payload["fingerprint"]; got == "" {
				t.Fatalf("payload.fingerprint = %#v, want non-empty", got)
			}
			if got, want := payload["fingerprint"], telemetrymeta.Fingerprint("httpd", "http_request", http.MethodPost, "unmatched", "500", "internal", ""); got != want {
				t.Fatalf("PostHog fingerprint = %v, want %s", got, want)
			}
		})
	}
}

func TestRequestLoggerSeparatesStatusWithoutCapturedError(t *testing.T) {
	var fingerprints []string
	handler := requestLoggerWithCapture(slog.Default(), nil, func(_ context.Context, _ error, _ map[string]string, fingerprint string, _ telemetrymeta.SafeRoute, _ telemetrymeta.FailureSite) {
		fingerprints = append(fingerprints, fingerprint)
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("gateway") == "1" {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusGatewayTimeout)
	}))
	for _, path := range []string{"/failure?gateway=1", "/failure", "/failure?gateway=1"} {
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, path, nil))
	}
	if len(fingerprints) != 3 || fingerprints[0] == fingerprints[1] || fingerprints[0] != fingerprints[2] {
		t.Fatalf("status fingerprints = %v", fingerprints)
	}
}

func TestRequestLoggerGroupsByRouteAndCodeWithoutProjectName(t *testing.T) {
	var fingerprints []string
	router := chi.NewRouter()
	router.Use(requestLoggerWithCapture(slog.Default(), nil, func(_ context.Context, _ error, _ map[string]string, fingerprint string, route telemetrymeta.SafeRoute, _ telemetrymeta.FailureSite) {
		if route.String() != "/api/v1/projects/{projectID}/workspace/git" {
			t.Fatalf("unsafe route = %q", route.String())
		}
		fingerprints = append(fingerprints, fingerprint)
	}))
	router.Get("/api/v1/projects/{projectID}/workspace/git", func(w http.ResponseWriter, r *http.Request) {
		code := "WORKSPACE_GIT_READ_FAILED"
		if r.URL.Query().Get("other") == "1" {
			code = "PROJECT_LOAD_FAILED"
		}
		envelope.WriteError(w, r, apierr.Internal(code, "Unable to read workspace Git state"))
	})
	for _, path := range []string{
		"/api/v1/projects/ai-sports-coach-113/workspace/git",
		"/api/v1/projects/private-repo/workspace/git",
		"/api/v1/projects/private-repo/workspace/git?other=1",
	} {
		router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, path, nil))
	}
	if len(fingerprints) != 3 || fingerprints[0] != fingerprints[1] || fingerprints[0] == fingerprints[2] {
		t.Fatalf("route and code fingerprints = %v", fingerprints)
	}
}

func TestRequestLoggerIncludesBrowserFailureMetadata(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	sink := &captureSink{}
	handler := requestLogger(log, sink)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		envelope.SetTelemetryField(r, "browser_command", "snapshot")
		envelope.WriteError(w, r, apierr.Unavailable("BROWSER_RUNTIME_RECONNECTING", "retry shortly"))
	}))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/browser/commands", nil))

	if len(sink.events) != 1 {
		t.Fatalf("telemetry events = %#v, want one event", sink.events)
	}
	payload := sink.events[0].Payload
	if got := payload["browser_command"]; got != "snapshot" {
		t.Fatalf("payload.browser_command = %#v, want snapshot", got)
	}
	if got := payload["runtime_link_state"]; got != "reconnecting" {
		t.Fatalf("payload.runtime_link_state = %#v, want reconnecting", got)
	}
}

func TestRequestLoggerPreservesObservedDisconnectedStateOnTimeout(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	sink := &captureSink{}
	handler := requestLogger(log, sink)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		envelope.SetTelemetryField(r, "browser_command", "snapshot")
		envelope.SetTelemetryField(r, "runtime_link_state", "disconnected")
		envelope.WriteError(w, r, apierr.Unavailable("BROWSER_COMMAND_TIMEOUT", "timed out"))
	}))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/browser/commands", nil))
	if len(sink.events) != 1 {
		t.Fatalf("telemetry events = %#v, want one event", sink.events)
	}
	if got := sink.events[0].Payload["runtime_link_state"]; got != "disconnected" {
		t.Fatalf("runtime_link_state = %#v, want disconnected", got)
	}
}

func TestRequestLoggerSkipsExpectedCodexUnavailableAndCapturesReal500Once(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	sink := &captureSink{}
	captures := 0
	handler := requestLoggerWithCapture(log, sink, func(context.Context, error, map[string]string, string, telemetrymeta.SafeRoute, telemetrymeta.FailureSite) {
		captures++
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/unavailable" {
			envelope.WriteError(w, r, apierr.Unavailable("CODEX_ACCOUNT_MANAGEMENT_UNAVAILABLE", "Codex account management is unavailable"))
			return
		}
		envelope.WriteError(w, r, errors.New("boom"))
	}))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/unavailable", nil))
	if len(sink.events) != 0 || captures != 0 {
		t.Fatalf("unavailable events=%d captures=%d, want none", len(sink.events), captures)
	}
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/real", nil))
	if len(sink.events) != 1 || sink.events[0].Name != "ao.http.5xx" || captures != 1 {
		t.Fatalf("real failure events=%#v captures=%d, want one PostHog event and one Sentry capture", sink.events, captures)
	}
}

func TestRequestLoggerSkipsOnlyExpectedLinkPreviewBadGateway(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	captures := 0
	router := chi.NewRouter()
	router.Use(requestLoggerWithCapture(log, nil, func(_ context.Context, _ error, _ map[string]string, _ string, _ telemetrymeta.SafeRoute, site telemetrymeta.FailureSite) {
		captures++
		if !strings.Contains(site.String(), "TestRequestLoggerSkipsOnlyExpectedLinkPreviewBadGateway") {
			t.Fatalf("failure site = %q", site.String())
		}
	}))
	router.Get("/api/v1/link-preview", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("expected") == "1" {
			envelope.CaptureError(r, apierr.Internal("LINK_PREVIEW_FETCH_FAILED", "Link preview fetch failed"))
		}
		envelope.WriteAPIError(w, r, http.StatusBadGateway, "bad_gateway", "LINK_PREVIEW_FETCH_FAILED", "upstream fetch failed", nil)
	})
	router.Get("/api/v1/other", func(w http.ResponseWriter, r *http.Request) {
		envelope.CaptureError(r, errors.New("other gateway failure"))
		envelope.WriteAPIError(w, r, http.StatusBadGateway, "bad_gateway", "OTHER_GATEWAY_FAILURE", "other gateway failed", nil)
	})
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/link-preview?expected=1&url=https://example.test", nil))
	if captures != 0 {
		t.Fatalf("expected link preview failure captured %d times", captures)
	}
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/link-preview?url=https://example.test", nil))
	if captures != 1 {
		t.Fatalf("unmarked link preview failure captured %d times, want one", captures)
	}
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/other", nil))
	if captures != 2 {
		t.Fatalf("unrelated failure captured %d times, want two", captures)
	}
}

type captureSink struct {
	events []ports.TelemetryEvent
}

func (s *captureSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.events = append(s.events, ev)
}

func (s *captureSink) Close(context.Context) error { return nil }

// TestRequestLoggerCapturesRegisteredFaultCodes: a registered daemon fault is
// captured even though it answers with a 4xx, while an ordinary 4xx, the
// user's own setup script failing, and lock contention stay out of Sentry.
func TestRequestLoggerCapturesRegisteredFaultCodes(t *testing.T) {
	type captured struct{ category, status, code string }
	var got []captured
	router := chi.NewRouter()
	router.Use(requestLoggerWithCapture(slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)), nil, func(_ context.Context, _ error, tags map[string]string, fingerprint string, _ telemetrymeta.SafeRoute, _ telemetrymeta.FailureSite) {
		if len(fingerprint) != 16 {
			t.Fatalf("fingerprint = %q, want a 16-char digest", fingerprint)
		}
		got = append(got, captured{tags["category"], tags["status"], tags["error_code"]})
	}))
	router.Post("/fault", func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteError(w, r, apierr.Conflict("SPAWN_TIMEOUT", "Session spawn timed out", nil))
	})
	router.Post("/git", func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteError(w, r, apierr.Invalid("GIT_INIT_FAILED", "Could not initialize", nil))
	})
	router.Post("/provision", func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteError(w, r, apierr.Conflict("WORKSPACE_PROVISION_FAILED", "setup script exited 1", nil))
	})
	router.Get("/missing", func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteError(w, r, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session"))
	})
	router.Get("/hang", func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteError(w, r, fmt.Errorf("git status: %w", context.DeadlineExceeded))
	})
	router.Get("/busy", func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteError(w, r, apierr.Unavailable("SERVICE_UNAVAILABLE", "busy"))
	})
	// An unfinished Codex sign-in is user setup state, even after a deadline.
	router.Post("/codex-setup", func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteError(w, r, apierr.Unavailable("CODEX_ACCOUNT_SETUP_INCOMPLETE", "Codex account setup did not complete"))
	})
	router.Post("/codex-setup-hang", func(w http.ResponseWriter, r *http.Request) {
		setup := apierr.Unavailable("CODEX_ACCOUNT_SETUP_INCOMPLETE", "Codex account setup did not complete")
		setup.Cause = context.DeadlineExceeded
		envelope.WriteError(w, r, setup)
	})
	for _, req := range []*http.Request{
		httptest.NewRequest(http.MethodPost, "/fault", nil),
		httptest.NewRequest(http.MethodPost, "/git", nil),
		httptest.NewRequest(http.MethodPost, "/provision", nil),
		httptest.NewRequest(http.MethodGet, "/missing", nil),
		httptest.NewRequest(http.MethodGet, "/hang", nil),
		httptest.NewRequest(http.MethodGet, "/busy", nil),
		httptest.NewRequest(http.MethodPost, "/codex-setup", nil),
		httptest.NewRequest(http.MethodPost, "/codex-setup-hang", nil),
	} {
		router.ServeHTTP(httptest.NewRecorder(), req)
	}
	want := []captured{
		{"http_fault", "409", "SPAWN_TIMEOUT"},
		{"http_fault", "400", "GIT_INIT_FAILED"},
		{"http_timeout", "503", ""},
	}
	if len(got) != len(want) {
		t.Fatalf("captures = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("capture %d = %#v, want %#v", i, got[i], want[i])
		}
	}
}

func TestLoggersHideHookKey(t *testing.T) {
	for name, wrap := range map[string]func(*slog.Logger) func(http.Handler) http.Handler{
		"request": func(l *slog.Logger) func(http.Handler) http.Handler { return requestLoggerWithCapture(l, nil, nil) },
		"panic":   func(l *slog.Logger) func(http.Handler) http.Handler { return recoverTelemetry(l, nil) },
	} {
		var buf bytes.Buffer
		handler := wrap(slog.New(slog.NewTextHandler(&buf, nil)))(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			if name == "panic" {
				panic("boom")
			}
		}))
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/hooks/secretKey123", nil))
		if strings.Contains(buf.String(), "secretKey123") || !strings.Contains(buf.String(), "path=/hooks/{hookKey}") {
			t.Fatalf("%s log = %q, want the hook key hidden", name, buf.String())
		}
	}
}

func TestRequestLogNamesTheCallerWithoutSecrets(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelRead, nil, time.Time{})
	token, secret, err := registry.Create("nightly-bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(&buf, nil)), nil, APIDeps{Access: registry}, ControlDeps{})
	for _, tc := range []struct {
		name, session, bearer string
		device                requestscope.Credential
		want                  string
	}{
		{name: "user", want: "caller=user\n"},
		{name: "session", session: "ao-2", want: "caller=session callerID=ao-2\n"},
		{name: "session with a line break", session: "ao-2\nlevel=ERROR", want: `caller=session callerID="ao-2\nlevel=ERROR"` + "\n"},
		{name: "token", bearer: secret, want: "caller=token callerID=" + token.ID + "\n"},
		{name: "device", device: requestscope.Credential{Kind: requestscope.CredentialDevice, DeviceID: "phone-1"}, want: "caller=device callerID=phone-1\n"},
		{name: "unknown token", bearer: access.TokenPrefix + "made-up", want: "caller=unknown\n"},
	} {
		buf.Reset()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/access/check", strings.NewReader(`{"action":"session.send"}`))
		req = req.WithContext(requestscope.WithCredential(req.Context(), tc.device))
		if tc.session != "" {
			req.Header.Set(caller.Header, tc.session)
		}
		if tc.bearer != "" {
			req.Header.Set("Authorization", "Bearer "+tc.bearer)
		}
		router.ServeHTTP(httptest.NewRecorder(), req)
		line := buf.String()
		if !strings.HasSuffix(line, tc.want) || strings.Count(line, "\n") != 1 {
			t.Errorf("%s: log = %q, want one line ending %q", tc.name, line, tc.want)
		}
		if strings.Contains(line, "nightly-bot") || tc.bearer != "" && strings.Contains(line, tc.bearer) {
			t.Errorf("%s: log = %q, want no token or token name", tc.name, line)
		}
	}
}

func firstFailureController(w http.ResponseWriter, r *http.Request) {
	envelope.WriteError(w, r, apierr.Internal("RUNTIME_CREATE_FAILED", "private"))
}
func secondFailureController(w http.ResponseWriter, r *http.Request) {
	envelope.WriteError(w, r, apierr.Internal("RUNTIME_CREATE_FAILED", "private"))
}
func TestHTTPFingerprintIncludesFailureSite(t *testing.T) {
	var fingerprints []string
	for _, controller := range []http.HandlerFunc{firstFailureController, secondFailureController} {
		router := chi.NewRouter()
		router.Use(requestLoggerWithCapture(slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)), nil, func(_ context.Context, _ error, _ map[string]string, fingerprint string, _ telemetrymeta.SafeRoute, _ telemetrymeta.FailureSite) {
			fingerprints = append(fingerprints, fingerprint)
		}))
		router.Get("/failure", controller)
		router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/failure", nil))
	}
	if len(fingerprints) != 2 || fingerprints[0] == fingerprints[1] {
		t.Fatalf("failure sites share a fingerprint: %v", fingerprints)
	}
}

// A renderer API-error event and the daemon's own capture for the same request
// share the daemon's request id, so Sentry can link them. The tag keeps only
// chi's random-counter suffix: the hostname prefix and client-supplied ids
// never leave the machine.
func TestRequestLoggerTagsSentryCaptureWithRequestID(t *testing.T) {
	for _, tc := range []struct {
		name   string
		header string
		want   *regexp.Regexp
	}{
		{name: "daemon-minted id keeps its suffix", want: regexp.MustCompile(`^[A-Za-z0-9]{10}-\d{6,}$`)},
		// A client can set X-Request-Id, and chi keeps it. Only IDs the
		// daemon minted may link captures, whatever their shape.
		{name: "client-supplied id is dropped", header: "my-laptop.local/AbCdEf1234-000042", want: regexp.MustCompile(`^$`)},
		{name: "foreign id is dropped", header: "../etc/passwd", want: regexp.MustCompile(`^$`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var tags map[string]string
			router := chi.NewRouter()
			router.Use(middleware.RequestID)
			router.Use(requestLoggerWithCapture(slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)), nil, func(_ context.Context, _ error, got map[string]string, _ string, _ telemetrymeta.SafeRoute, _ telemetrymeta.FailureSite) {
				tags = got
			}))
			router.Get("/boom", func(w http.ResponseWriter, r *http.Request) {
				envelope.WriteError(w, r, errors.New("boom"))
			})
			req := httptest.NewRequest(http.MethodGet, "/boom", nil)
			if tc.header != "" {
				req.Header.Set(middleware.RequestIDHeader, tc.header)
			}
			router.ServeHTTP(httptest.NewRecorder(), req)
			if tags == nil {
				t.Fatal("500 was not captured")
			}
			if got := tags["request_id"]; !tc.want.MatchString(got) {
				t.Fatalf("request_id tag = %q, want match %s", got, tc.want)
			}
		})
	}
}
