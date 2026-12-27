package controllers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/resourcestop"
)

type fakeResourceStops struct {
	stops     []resourcestop.Stop
	disk      resourcestop.Disk
	dismissed []domain.SessionID
	exits     []agentexit.Report
	// settle stands for an exit still being judged when the list is asked for.
	settle func(ctx context.Context)
}

func (f *fakeResourceStops) Settled(ctx context.Context) {
	if f.settle != nil {
		f.settle(ctx)
	}
}

func (f *fakeResourceStops) List() ([]resourcestop.Stop, resourcestop.Disk) { return f.stops, f.disk }
func (f *fakeResourceStops) Dismiss(id domain.SessionID)                    { f.dismissed = append(f.dismissed, id) }
func (f *fakeResourceStops) ObserveExit(_ context.Context, r agentexit.Report) {
	f.exits = append(f.exits, r)
}

func serveResourceStops(svc controllers.ResourceStopService, method, target, body string) *httptest.ResponseRecorder {
	r := chi.NewRouter()
	(&controllers.ResourceStopsController{Svc: svc}).Register(r)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(method, target, strings.NewReader(body)))
	return rec
}

func TestResourceStopListCountsAnExitStillBeingJudged(t *testing.T) {
	svc := &fakeResourceStops{}
	svc.settle = func(ctx context.Context) {
		if _, limited := ctx.Deadline(); !limited {
			t.Error("the list waits without a limit")
		}
		svc.stops = []resourcestop.Stop{{SessionID: "aa-2", Cause: resourcestop.CauseDisk}}
	}
	rec := serveResourceStops(svc, http.MethodGet, "/desktop/resource-stops", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"sessionId":"aa-2"`) {
		t.Fatalf("list = %d %s, want the stop judged while it waited", rec.Code, rec.Body.String())
	}
}

func TestResourceStopRoutes(t *testing.T) {
	svc := &fakeResourceStops{}
	rec := serveResourceStops(svc, http.MethodGet, "/desktop/resource-stops", "")
	if got := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || got != `{"stops":[]}` {
		t.Fatalf("nothing stopped: %d %s", rec.Code, got)
	}
	svc.stops = []resourcestop.Stop{{
		SessionID: "aa-2", ProjectID: "aa", Name: "Fix login", Cause: resourcestop.CauseDisk, LowPath: "/private/path",
		At: time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC),
	}}
	svc.disk = resourcestop.Disk{FreeBytes: 1024, TotalBytes: 4096, Low: true}
	rec = serveResourceStops(svc, http.MethodGet, "/desktop/resource-stops", "")
	want := `{"stops":[{"sessionId":"aa-2","projectId":"aa","name":"Fix login","cause":"out_of_disk","stoppedAt":"2026-12-22T10:00:00Z"}],"disk":{"freeBytes":1024,"totalBytes":4096}}`
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Fatalf("list = %s, want %s", got, want)
	}
	if rec := serveResourceStops(svc, http.MethodDelete, "/desktop/resource-stops/aa-2", ""); rec.Code != http.StatusNoContent || len(svc.dismissed) != 1 || svc.dismissed[0] != "aa-2" {
		t.Fatalf("dismiss = %d, %v", rec.Code, svc.dismissed)
	}

	for body, status := range map[string]int{
		`{"sessionId":"aa-2","launchId":"l-1","exitCode":1,"at":"2026-12-22T10:00:00Z","fromANewerHelper":true}`: http.StatusNoContent,
		`{"sessionId":" "}`: http.StatusBadRequest,
		`{`:                 http.StatusBadRequest,
	} {
		if rec := serveResourceStops(svc, http.MethodPost, "/desktop/resource-stops/exits", body); rec.Code != status {
			t.Errorf("exit %s = %d, want %d", body, rec.Code, status)
		}
	}
	if len(svc.exits) != 1 || svc.exits[0].LaunchID != "l-1" || svc.exits[0].ExitCode != 1 {
		t.Fatalf("exits = %+v", svc.exits)
	}
}
