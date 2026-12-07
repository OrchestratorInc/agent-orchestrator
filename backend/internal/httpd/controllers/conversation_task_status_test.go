package controllers_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	tasksvc "github.com/aoagents/agent-orchestrator/backend/internal/service/task"
)

type fakeTaskStatus struct {
	turn   string
	status tasksvc.Status
	err    error
}

func (f *fakeTaskStatus) Status(_ context.Context, _ domain.SessionID, turn string) (tasksvc.Status, error) {
	f.turn = turn
	return f.status, f.err
}

func TestTaskStatusRoute(t *testing.T) {
	tasks := &fakeTaskStatus{status: tasksvc.Status{
		SessionID: "o", TurnID: "t1", State: tasksvc.StateDone, Reason: "finished", Reply: "merged",
		Workers: []tasksvc.Worker{{SessionID: "w", State: tasksvc.StateDone}}, Watch: []domain.SessionID{"o"},
	}}
	router := chi.NewRouter()
	(&controllers.ConversationsController{Svc: &fakeConversationService{}, Tasks: tasks}).Register(router)
	request := func(path string) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		router.ServeHTTP(r, httptest.NewRequest(http.MethodGet, path, nil))
		return r
	}

	r := request("/sessions/o/task")
	var got controllers.TaskStatusResponse
	if err := json.Unmarshal(r.Body.Bytes(), &got); err != nil || r.Code != 200 || tasks.turn != tasksvc.TurnLatest ||
		got.Status != "done" || got.Reply != "merged" || len(got.Workers) != 1 || got.Workers[0].Status != "done" {
		t.Fatalf("status=%d turn=%q body=%s err=%v", r.Code, tasks.turn, r.Body, err)
	}
	if request("/sessions/o/task?turn=t1"); tasks.turn != "t1" {
		t.Fatalf("turn = %q", tasks.turn)
	}
	tasks.err = tasksvc.ErrSessionNotFound
	if r := request("/sessions/x/task"); r.Code != 404 {
		t.Fatalf("missing = %d %s", r.Code, r.Body)
	}
	tasks.err = tasksvc.ErrNotChat
	if r := request("/sessions/x/task"); r.Code != 409 {
		t.Fatalf("terminal = %d %s", r.Code, r.Body)
	}
}
