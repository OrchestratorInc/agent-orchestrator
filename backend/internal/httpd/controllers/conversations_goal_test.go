package controllers_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

// goalConversationService adds the optional goal surface to the chat fake.
type goalConversationService struct {
	*fakeConversationService
	goal      *ports.ChatGoal
	err       error
	objective string
	budget    *int64
	status    ports.ChatGoalStatus
	cleared   bool
}

func (s *goalConversationService) Goal(context.Context, domain.SessionID) (*ports.ChatGoal, error) {
	return s.goal, s.err
}

func (s *goalConversationService) StartGoal(_ context.Context, _ domain.SessionID, objective string, budget *int64) (ports.ChatGoal, error) {
	if s.err != nil {
		return ports.ChatGoal{}, s.err
	}
	s.objective, s.budget = objective, budget
	return ports.ChatGoal{Objective: objective, Status: ports.ChatGoalActive, TokenBudget: budget}, nil
}

func (s *goalConversationService) SetGoalStatus(_ context.Context, _ domain.SessionID, status ports.ChatGoalStatus) (ports.ChatGoal, error) {
	if s.err != nil {
		return ports.ChatGoal{}, s.err
	}
	s.status = status
	return ports.ChatGoal{Objective: "Ship", Status: status}, nil
}

func (s *goalConversationService) ClearGoal(context.Context, domain.SessionID) error {
	s.cleared = true
	return s.err
}

func goalRequest(t *testing.T, svc controllers.ConversationService, method, body string) (int, []byte) {
	t.Helper()
	r := chi.NewRouter()
	(&controllers.ConversationsController{Svc: svc}).Register(r)

	req := httptest.NewRequest(method, "/sessions/p1-1/conversation/goal", strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec.Code, rec.Body.Bytes()
}

func decodeGoal(t *testing.T, body []byte) controllers.ConversationGoalResponse {
	t.Helper()
	var out controllers.ConversationGoalResponse
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	return out
}

func TestGoalRouteReportsTheGoalWithItsUsage(t *testing.T) {
	budget := int64(5000)
	svc := &goalConversationService{
		fakeConversationService: &fakeConversationService{},
		goal: &ports.ChatGoal{
			Objective: "Ship", Status: ports.ChatGoalBudgetLimited, TokenBudget: &budget,
			TokensUsed: 5100, TimeUsed: 90 * time.Second, UpdatedAt: time.Unix(1700000000, 0),
		},
	}
	status, body := goalRequest(t, svc, http.MethodGet, "")
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s)", status, body)
	}
	got := decodeGoal(t, body)
	if !got.Supported || got.Goal == nil {
		t.Fatalf("got %+v", got)
	}
	g := got.Goal
	if g.Objective != "Ship" || g.Status != "budget_limited" || g.TokenBudget == nil || *g.TokenBudget != 5000 ||
		g.TokensUsed != 5100 || g.TimeUsedSeconds != 90 || g.UpdatedAt != "2023-11-14T22:13:20Z" {
		t.Errorf("goal = %+v", g)
	}
}

// Another agent's chat has no goals. That is a fact for the view to act on,
// not an error.
func TestGoalRouteAnswersUnsupportedWithoutFailing(t *testing.T) {
	svc := &goalConversationService{fakeConversationService: &fakeConversationService{}, err: chatsvc.ErrGoalsUnsupported}
	status, body := goalRequest(t, svc, http.MethodGet, "")
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s)", status, body)
	}
	if got := decodeGoal(t, body); got.Supported || got.Goal != nil {
		t.Errorf("got %+v, want unsupported", got)
	}
}

func TestStartGoalRoutePassesTheObjectiveAndBudget(t *testing.T) {
	svc := &goalConversationService{fakeConversationService: &fakeConversationService{}}
	status, body := goalRequest(t, svc, http.MethodPost, `{"objective":"Ship it","tokenBudget":1000}`)
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s)", status, body)
	}
	if svc.objective != "Ship it" || svc.budget == nil || *svc.budget != 1000 {
		t.Errorf("service got %q %v", svc.objective, svc.budget)
	}
	if got := decodeGoal(t, body); got.Goal == nil || got.Goal.Status != "active" {
		t.Errorf("got %+v", got)
	}
}

func TestGoalRoutesMapServiceErrors(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		method string
		body   string
		status int
		code   string
	}{
		{"blank objective", chatsvc.ErrGoalObjectiveRequired, http.MethodPost, `{"objective":""}`, http.StatusBadRequest, "CHAT_GOAL_INVALID"},
		{"bad status", chatsvc.ErrGoalStatusInvalid, http.MethodPatch, `{"status":"active"}`, http.StatusBadRequest, "CHAT_GOAL_INVALID"},
		{"no goals", chatsvc.ErrGoalsUnsupported, http.MethodPost, `{"objective":"Ship"}`, http.StatusConflict, "CHAT_GOALS_UNSUPPORTED"},
		{"clear without goals", chatsvc.ErrGoalsUnsupported, http.MethodDelete, "", http.StatusConflict, "CHAT_GOALS_UNSUPPORTED"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := &goalConversationService{fakeConversationService: &fakeConversationService{}, err: tc.err}
			status, body := goalRequest(t, svc, tc.method, tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d (%s)", status, tc.status, body)
			}
			var envelope struct {
				Code string `json:"code"`
			}
			_ = json.Unmarshal(body, &envelope)
			if envelope.Code != tc.code {
				t.Errorf("code = %q, want %q (%s)", envelope.Code, tc.code, body)
			}
		})
	}
}

func TestSetGoalStatusRoutePausesTheGoal(t *testing.T) {
	svc := &goalConversationService{fakeConversationService: &fakeConversationService{}}
	status, body := goalRequest(t, svc, http.MethodPatch, `{"status":"paused"}`)
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s)", status, body)
	}
	if svc.status != ports.ChatGoalPaused {
		t.Errorf("service got status %q", svc.status)
	}
}

// A chat service without the goal surface keeps the routes and answers 501.
func TestGoalRouteIsNotImplementedWithoutGoalSupport(t *testing.T) {
	status, _ := goalRequest(t, &fakeConversationService{}, http.MethodGet, "")
	if status != http.StatusNotImplemented {
		t.Errorf("status = %d, want 501", status)
	}
}
