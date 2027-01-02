package httpd

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/prpreview"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

type failingPRPreview struct{ err error }

func (f failingPRPreview) SetOnScreen(string, []string) {}

func (f failingPRPreview) Preview(context.Context, string) (prpreview.Preview, error) {
	return prpreview.Preview{}, f.err
}

// A pull request the provider would not return (private, deleted, rate
// limited) is the hover card's expected outcome, like an unreachable link
// preview. Through the real controller it answers 502 without a Sentry
// capture (AO-DAEMON-AJ), while an unexpected PR preview failure still reports.
func TestRequestLoggerSkipsExpectedPRPreviewBadGateway(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCaps   int
	}{
		{name: "provider read failed", err: prpreview.ErrFetchFailed, wantStatus: http.StatusBadGateway, wantCaps: 0},
		{name: "unexpected failure", err: context.DeadlineExceeded, wantStatus: http.StatusServiceUnavailable, wantCaps: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			captures := 0
			router := chi.NewRouter()
			router.Use(requestLoggerWithCapture(slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)), nil, func(context.Context, error, map[string]string, string, telemetrymeta.SafeRoute, telemetrymeta.FailureSite) {
				captures++
			}))
			router.Route("/api/v1", (&controllers.PRPreviewController{Svc: failingPRPreview{err: tc.err}}).Register)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/pr-preview?url=https://github.com/o/r/pull/1", nil))
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
			}
			if captures != tc.wantCaps {
				t.Fatalf("captures = %d, want %d", captures, tc.wantCaps)
			}
		})
	}
}
