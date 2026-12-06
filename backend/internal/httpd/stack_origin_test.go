package httpd

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/sentryobs"
)

type recordingTransport struct {
	mu     sync.Mutex
	events []*sentry.Event
}

func (*recordingTransport) Configure(sentry.ClientOptions)        {}
func (*recordingTransport) Flush(time.Duration) bool              { return true }
func (*recordingTransport) FlushWithContext(context.Context) bool { return true }
func (*recordingTransport) Close()                                {}
func (t *recordingTransport) SendEvent(event *sentry.Event) {
	t.mu.Lock()
	t.events = append(t.events, event)
	t.mu.Unlock()
}

func (t *recordingTransport) take(tb testing.TB) []*sentry.Event {
	tb.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := sentryobs.Drain(ctx); err != nil {
		tb.Fatal(err)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	out := t.events
	t.events = nil
	return out
}

func recordSentry(t *testing.T) *recordingTransport {
	t.Helper()
	transport := &recordingTransport{}
	if err := sentryobs.Init(sentryobs.Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	sentryobs.SetPolicyCheck(func(context.Context) bool { return true })
	t.Cleanup(func() {
		sentryobs.SetPolicyCheck(nil)
		transport.take(t)
	})
	return transport
}

func frameFunctions(st *sentry.Stacktrace) []string {
	if st == nil {
		return nil
	}
	out := make([]string, 0, len(st.Frames))
	for _, frame := range st.Frames {
		out = append(out, frame.Function)
	}
	return out
}

// requireOrigin checks the reported stack ends at the originating function and
// never contains the Sentry reporting goroutine.
func requireOrigin(t *testing.T, st *sentry.Stacktrace, origin string) {
	t.Helper()
	functions := frameFunctions(st)
	if len(functions) == 0 {
		t.Fatalf("no stack, want origin %s", origin)
	}
	if got := functions[len(functions)-1]; !strings.HasSuffix(got, origin) {
		t.Fatalf("innermost frame = %q, want %s (stack %v)", got, origin, functions)
	}
	requireNoReporterFrames(t, functions)
}

func requireNoReporterFrames(t *testing.T, functions []string) {
	t.Helper()
	for _, function := range functions {
		if strings.Contains(function, "captureAsync") || strings.Contains(function, "doInit") {
			t.Fatalf("stack contains reporter or initializer frame %q: %v", function, functions)
		}
	}
}

func originatingHandlerFailure() error {
	return errors.Errorf("load private state: %w", io.ErrUnexpectedEOF)
}

func asyncWorkerFailure(out chan<- error) {
	out <- errors.Errorf("private async step: %w", io.ErrUnexpectedEOF)
}

func panickingHelper() { panic("private panic") }

var errInitSentinel = errors.New("private init sentinel")

func stacklessDependencyHandler(w http.ResponseWriter, r *http.Request) {
	envelope.WriteError(w, r, io.ErrUnexpectedEOF)
}

func sentinelHandler(w http.ResponseWriter, r *http.Request) {
	envelope.WriteError(w, r, errInitSentinel)
}

func statusOnlyHandler(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal_error", "PRIVATE_STATUS_ONLY", "private", nil)
}

func serve(handler http.Handler) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/private/x", nil))
	return rec
}

func withRequestLogger(h http.HandlerFunc) http.Handler {
	return requestLogger(slog.New(slog.NewTextHandler(io.Discard, nil)), nil)(h)
}

func TestHTTPReportsKeepOriginatingStack(t *testing.T) {
	transport := recordSentry(t)

	t.Run("synchronous handler error", func(t *testing.T) {
		rec := serve(withRequestLogger(func(w http.ResponseWriter, r *http.Request) {
			envelope.WriteError(w, r, originatingHandlerFailure())
		}))
		if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), "INTERNAL_ERROR") {
			t.Fatalf("envelope changed: %d %s", rec.Code, rec.Body.String())
		}
		events := transport.take(t)
		if len(events) != 1 {
			t.Fatalf("events = %d, want 1", len(events))
		}
		exceptions := events[0].Exception
		if len(exceptions) < 2 {
			t.Fatalf("cause chain lost: %d exceptions", len(exceptions))
		}
		requireOrigin(t, exceptions[len(exceptions)-1].Stacktrace, "originatingHandlerFailure")
		for _, exception := range exceptions {
			if exception.Value != "" {
				t.Fatalf("error text reached Sentry: %q", exception.Value)
			}
		}
	})

	t.Run("error created on another goroutine", func(t *testing.T) {
		serve(withRequestLogger(func(w http.ResponseWriter, r *http.Request) {
			out := make(chan error, 1)
			go asyncWorkerFailure(out)
			envelope.WriteError(w, r, <-out)
		}))
		events := transport.take(t)
		if len(events) != 1 {
			t.Fatalf("events = %d, want 1", len(events))
		}
		exceptions := events[0].Exception
		requireOrigin(t, exceptions[len(exceptions)-1].Stacktrace, "asyncWorkerFailure")
	})

	t.Run("typed envelope keeps failure site and creation cause", func(t *testing.T) {
		rec := serve(withRequestLogger(func(w http.ResponseWriter, r *http.Request) {
			failure := apierr.Internal("RUNTIME_CREATE_FAILED", "Runtime could not start")
			failure.Cause = originatingHandlerFailure()
			envelope.WriteError(w, r, failure)
		}))
		if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), "RUNTIME_CREATE_FAILED") {
			t.Fatalf("envelope changed: %d %s", rec.Code, rec.Body.String())
		}
		events := transport.take(t)
		if len(events) != 1 {
			t.Fatalf("events = %d, want 1", len(events))
		}
		var cause *sentry.Stacktrace
		for _, exception := range events[0].Exception[:len(events[0].Exception)-1] {
			if exception.Stacktrace != nil {
				cause = exception.Stacktrace
			}
		}
		requireOrigin(t, cause, "originatingHandlerFailure")
		outer := frameFunctions(events[0].Exception[len(events[0].Exception)-1].Stacktrace)
		if len(outer) == 0 || !strings.Contains(strings.Join(outer, " "), "TestHTTPReportsKeepOriginatingStack") {
			t.Fatalf("stackless envelope lost its failure-site stack: %v", outer)
		}
		requireNoReporterFrames(t, outer)
	})

	for name, handler := range map[string]http.HandlerFunc{
		"stackless dependency":    stacklessDependencyHandler,
		"direct package sentinel": sentinelHandler,
	} {
		t.Run(name+" uses failure site", func(t *testing.T) {
			serve(withRequestLogger(handler))
			events := transport.take(t)
			if len(events) != 1 {
				t.Fatalf("events = %d, want 1", len(events))
			}
			exceptions := events[0].Exception
			functions := frameFunctions(exceptions[len(exceptions)-1].Stacktrace)
			want := "stacklessDependencyHandler"
			if name != "stackless dependency" {
				want = "sentinelHandler"
			}
			if !strings.Contains(strings.Join(functions, " "), want) {
				t.Fatalf("failure-site stack = %v, want %s", functions, want)
			}
			requireNoReporterFrames(t, functions)
		})
	}

	t.Run("status without an error uses failure site", func(t *testing.T) {
		serve(withRequestLogger(statusOnlyHandler))
		events := transport.take(t)
		if len(events) != 1 {
			t.Fatalf("events = %d, want 1", len(events))
		}
		exceptions := events[0].Exception
		// The placeholder is built in the logger's deferred callback; the
		// report must still end at the handler that wrote the status.
		requireOrigin(t, exceptions[len(exceptions)-1].Stacktrace, "statusOnlyHandler")
	})

	t.Run("cancellation is not reported", func(t *testing.T) {
		serve(withRequestLogger(func(w http.ResponseWriter, r *http.Request) {
			envelope.WriteError(w, r, errors.Errorf("private wait: %w", context.Canceled))
		}))
		if events := transport.take(t); len(events) != 0 {
			t.Fatalf("canceled request reported %d events", len(events))
		}
	})

	t.Run("timeout keeps its creation stack", func(t *testing.T) {
		rec := serve(withRequestLogger(func(w http.ResponseWriter, r *http.Request) {
			envelope.WriteError(w, r, timeoutFailure())
		}))
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("timeout status = %d, want 503", rec.Code)
		}
		events := transport.take(t)
		if len(events) != 1 || events[0].Tags["category"] != "http_timeout" {
			t.Fatalf("timeout events = %d tags=%v", len(events), events)
		}
		exceptions := events[0].Exception
		requireOrigin(t, exceptions[len(exceptions)-1].Stacktrace, "timeoutFailure")
	})

	t.Run("panic reports the panicking frame", func(t *testing.T) {
		rec := serve(recoverTelemetry(slog.New(slog.NewTextHandler(io.Discard, nil)), nil)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			panickingHelper()
		})))
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("panic status = %d", rec.Code)
		}
		events := transport.take(t)
		if len(events) != 1 || events[0].Level != sentry.LevelFatal {
			t.Fatalf("panic events = %d", len(events))
		}
		functions := frameFunctions(events[0].Exception[0].Stacktrace)
		if !strings.Contains(strings.Join(functions, " "), "panickingHelper") {
			t.Fatalf("panic stack = %v, want panickingHelper", functions)
		}
		requireNoReporterFrames(t, functions)
	})
}

func timeoutFailure() error {
	return errors.Errorf("private git status: %w", context.DeadlineExceeded)
}

// TestConvertedHTTPDErrorCarriesCreationStack covers a production error built
// in this package.
func TestConvertedHTTPDErrorCarriesCreationStack(t *testing.T) {
	_, err := parseEventsAfter(httptest.NewRequest(http.MethodGet, "/events?after=private", nil))
	requireOrigin(t, sentry.ExtractStacktrace(err), "parseEventsAfter")
}
