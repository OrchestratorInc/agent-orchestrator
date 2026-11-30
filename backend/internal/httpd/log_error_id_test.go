package httpd

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

// An error ID is part of the Sentry grouping: each ID is its own issue, and an
// error with no ID groups exactly as before. The error handed to the capture
// still answers errid.Of, which is where the error_id tag comes from.
func TestRequestLoggerGroupsSentryCapturesByErrorID(t *testing.T) {
	first, _ := errid.Parse("1418000121")
	second, _ := errid.Parse("1418000122")
	type captured struct {
		fingerprint string
		id          errid.ID
	}
	got := map[string]captured{}
	fault := func(id errid.ID) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			// A registered fault that answers 409, mapped the way a spawn is.
			var original error = apierr.Internal("X", "x")
			if id != "" {
				original = errid.New(id, "x")
			}
			envelope.WriteError(w, r, apierr.KeepID(apierr.Conflict("SPAWN_TIMEOUT", "Session spawn timed out", nil), original))
		}
	}
	crash := func(id errid.ID) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			var original error = apierr.Internal("X", "x")
			if id != "" {
				original = errid.New(id, "x")
			}
			envelope.WriteError(w, r, apierr.KeepID(apierr.Internal("RUNTIME_CREATE_FAILED", "runtime"), original))
		}
	}
	// One route per case so only the ID differs between two captures.
	for _, kind := range []struct {
		name    string
		handler func(errid.ID) http.HandlerFunc
		status  string
	}{{"fault", fault, "409"}, {"crash", crash, "500"}} {
		for _, pass := range []errid.ID{"", first, second, first} {
			inner := chi.NewRouter()
			inner.Use(requestLoggerWithCapture(slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)), nil, func(_ context.Context, err error, tags map[string]string, fingerprint string, _ telemetrymeta.SafeRoute, _ telemetrymeta.FailureSite) {
				id, _ := errid.Of(err)
				key := kind.name + " " + string(pass)
				if prev, seen := got[key]; seen && prev.fingerprint != fingerprint {
					t.Errorf("%s: the same ID gave two fingerprints", key)
				}
				got[key] = captured{fingerprint, id}
				if tags["status"] != kind.status {
					t.Errorf("%s: status tag = %s, want %s", key, tags["status"], kind.status)
				}
			}))
			inner.Post("/api/v1/sessions", kind.handler(pass))
			inner.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil))
		}
		none, a, b := got[kind.name+" "], got[kind.name+" "+string(first)], got[kind.name+" "+string(second)]
		if none.fingerprint == "" || a.fingerprint == "" || b.fingerprint == "" {
			t.Fatalf("%s: a capture is missing: %+v", kind.name, got)
		}
		if a.fingerprint == none.fingerprint || b.fingerprint == none.fingerprint || a.fingerprint == b.fingerprint {
			t.Errorf("%s: fingerprints = %s (no ID), %s, %s; want three different groups", kind.name, none.fingerprint, a.fingerprint, b.fingerprint)
		}
		if none.id != "" || a.id != first || b.id != second {
			t.Errorf("%s: captured IDs = %q, %q, %q", kind.name, none.id, a.id, b.id)
		}
	}

	// Without an ID the fingerprint is the one used before IDs existed.
	wantFault := telemetrymeta.Fingerprint("httpd", "http_request", http.MethodPost, "/api/v1/sessions", "SPAWN_TIMEOUT")
	wantCrash := telemetrymeta.Fingerprint("httpd", "http_request", http.MethodPost, "/api/v1/sessions", "RUNTIME_CREATE_FAILED")
	if got["fault "].fingerprint != wantFault || got["crash "].fingerprint != wantCrash {
		t.Errorf("fingerprints without an ID = %s and %s, want %s and %s", got["fault "].fingerprint, got["crash "].fingerprint, wantFault, wantCrash)
	}
}
