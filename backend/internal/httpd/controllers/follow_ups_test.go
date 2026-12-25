package controllers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
)

type recordingFollowUps struct {
	created []orchestratorevent.CreateFollowUpInput
}

func (s *recordingFollowUps) Create(_ context.Context, in orchestratorevent.CreateFollowUpInput) (domain.OrchestratorFollowUp, error) {
	s.created = append(s.created, in)
	return domain.OrchestratorFollowUp{ID: "fu_1"}, nil
}

func (s *recordingFollowUps) List(context.Context, domain.SessionID, bool) ([]domain.OrchestratorFollowUp, error) {
	return nil, nil
}

func (s *recordingFollowUps) Cancel(context.Context, domain.SessionID, string) (domain.OrchestratorFollowUp, error) {
	return domain.OrchestratorFollowUp{}, nil
}

func (s *recordingFollowUps) ListProject(context.Context, domain.ProjectID) ([]domain.OrchestratorFollowUp, error) {
	return nil, nil
}

func (s *recordingFollowUps) CancelProject(context.Context, domain.ProjectID, string) (domain.OrchestratorFollowUp, error) {
	return domain.OrchestratorFollowUp{}, nil
}

func TestCreateFollowUpRefusesSecondsThatOverflowADuration(t *testing.T) {
	svc := &recordingFollowUps{}
	r := chi.NewRouter()
	(&controllers.FollowUpsController{Svc: svc}).Register(r)
	for _, body := range []string{
		`{"delaySeconds":18446744074,"instruction":"check"}`,
		`{"delaySeconds":2592001,"instruction":"check"}`,
		`{"workerId":"w","state":"done","timeoutSeconds":18446744074,"instruction":"check"}`,
		`{"delaySeconds":-1,"instruction":"check"}`,
	} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/orch/follow-ups", strings.NewReader(body)))
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", body, rec.Code)
		}
	}
	if len(svc.created) != 0 {
		t.Fatalf("service was called with %+v", svc.created)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/orch/follow-ups", strings.NewReader(`{"delaySeconds":2592000,"instruction":"check"}`)))
	if rec.Code != http.StatusCreated || len(svc.created) != 1 {
		t.Fatalf("30 days: status %d, calls %d", rec.Code, len(svc.created))
	}
}

type recordingWakes struct {
	finished []orchestratorevent.FinishWakeInput
	err      error
}

func (s *recordingWakes) FinishWake(_ context.Context, in orchestratorevent.FinishWakeInput) error {
	s.finished = append(s.finished, in)
	return s.err
}

func TestFinishWakePassesTheChoiceAndItsRefusal(t *testing.T) {
	svc := &recordingWakes{}
	r := chi.NewRouter()
	(&controllers.WakesController{Svc: svc}).Register(r)
	post := func(body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/orch/wakes/wk_1/finish", strings.NewReader(body)))
		return rec
	}
	if rec := post(`{"show":"now","outcome":"tell"}`); rec.Code != http.StatusBadRequest || len(svc.finished) != 0 {
		t.Fatalf("unknown field: status %d, calls %d", rec.Code, len(svc.finished))
	}
	want := orchestratorevent.FinishWakeInput{SessionID: "orch", WakeKey: "wk_1", Show: domain.WakeShowNow, Text: "Ready.", Reason: "asked"}
	if rec := post(`{"show":"now","text":"Ready.","reason":"asked"}`); rec.Code != http.StatusOK || len(svc.finished) != 1 || svc.finished[0] != want {
		t.Fatalf("status %d, calls %+v", rec.Code, svc.finished)
	}
	svc.err = apierr.Conflict("FINISH_WAKE_USER_ASKED", "use now", nil)
	if rec := post(`{"show":"silent"}`); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "FINISH_WAKE_USER_ASKED") {
		t.Fatalf("refusal: status %d, body %s", rec.Code, rec.Body)
	}
}
