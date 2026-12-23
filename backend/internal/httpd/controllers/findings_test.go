package controllers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

type fakeFindings struct {
	controllers.FindingService
	calls []string
}

func (f *fakeFindings) List(_ context.Context, id domain.ProjectID, status string) (orchestratorfindings.List, error) {
	f.calls = append(f.calls, "list "+string(id)+" "+status)
	return orchestratorfindings.List{}, nil
}

func (f *fakeFindings) Scan(_ context.Context, id domain.ProjectID, name string, record bool) (orchestratorfindings.ScanReport, error) {
	if record {
		name += " recorded"
	}
	f.calls = append(f.calls, "scan "+string(id)+" "+name)
	return orchestratorfindings.ScanReport{}, nil
}

func TestFindingRoutes(t *testing.T) {
	do := func(svc controllers.FindingService, method, path, body string) *httptest.ResponseRecorder {
		r := chi.NewRouter()
		r.Route("/api/v1", (&controllers.FindingsController{Svc: svc}).Register)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(method, "/api/v1/projects/acme"+path, strings.NewReader(body)))
		return rec
	}
	svc := &fakeFindings{}
	for _, call := range [][3]string{{http.MethodGet, "/findings", ""}, {http.MethodGet, "/findings?status=held", ""}, {http.MethodPost, "/scans/prs", `{}`}, {http.MethodPost, "/scans/prs", `{"record":true}`}} {
		if rec := do(svc, call[0], call[1], call[2]); rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", call[1], rec.Code, rec.Body)
		}
	}
	if got := strings.Join(svc.calls, ", "); got != "list acme , list acme held, scan acme prs, scan acme prs recorded" {
		t.Fatalf("calls = %s", got)
	}
	for _, path := range []string{"/findings", "/findings/fnd_a/accept", "/findings/fnd_a/dismiss", "/findings/fnd_a/done", "/finding-kinds/pr.conflict", "/scans/prs"} {
		if rec := do(svc, http.MethodPost, path, `{"closedBy":"me"}`); rec.Code != http.StatusBadRequest {
			t.Errorf("%s took an unknown field: %d", path, rec.Code)
		}
		if rec := do(nil, http.MethodPost, path, `{}`); rec.Code != http.StatusNotImplemented {
			t.Errorf("%s without a service: %d", path, rec.Code)
		}
	}
}
