package controllers_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
)

type statusError struct{ status int }

func (e statusError) Error() string { return "refused" }
func (e statusError) APIError() (int, string, string) {
	return e.status, "SESSION_MODE_MISMATCH", "refused"
}

func TestTaskStatusRoute(t *testing.T) {
	root := http.NotFoundHandler()
	var err error
	ctrl := &controllers.ConversationsController{Root: root, Tasks: func(r *http.Request, got http.Handler, session, turn string) (domain.TaskStatus, error) {
		if got == nil || session != "s" || turn != "t1" {
			t.Errorf("root=%v session=%q turn=%q", got, session, turn)
		}
		return domain.TaskStatus{Status: "done", TaskID: "s:t1", SessionIDs: []string{"s"}, Reply: "ok"}, err
	}}
	router := chi.NewRouter()
	ctrl.Register(router)
	get := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/sessions/s/task?turn=t1", nil))
		return w
	}
	w := get()
	var body controllers.TaskStatusResponse
	if json.Unmarshal(w.Body.Bytes(), &body) != nil || w.Code != 200 || body.Status != "done" || body.Reply != "ok" {
		t.Fatalf("status=%d body=%s", w.Code, w.Body)
	}
	err = errors.Errorf("read: %w", statusError{http.StatusConflict})
	if w = get(); w.Code != http.StatusConflict {
		t.Fatalf("mapped error: status=%d body=%s", w.Code, w.Body)
	}
	err = errors.New("boom")
	if w = get(); w.Code != http.StatusBadGateway {
		t.Fatalf("plain error: status=%d body=%s", w.Code, w.Body)
	}
	ctrl.Tasks = nil
	if w = get(); w.Code != http.StatusNotImplemented {
		t.Fatalf("unwired: status=%d", w.Code)
	}
}
