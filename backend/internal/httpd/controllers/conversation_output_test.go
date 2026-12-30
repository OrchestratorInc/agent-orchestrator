package controllers_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

// outputPageService records the page window the output route reads.
type outputPageService struct {
	*fakeConversationService
	before, after, limit int64
	pageErr              error
}

func (s *outputPageService) SnapshotPage(_ context.Context, _ domain.SessionID, before, after, limit int64) (chatsvc.Snapshot, error) {
	s.before, s.after, s.limit = before, after, limit
	return s.snapshot, s.pageErr
}

func outputRouteGet(t *testing.T, svc *outputPageService, query string) (int, map[string]any) {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions: newFakeSessionService(), Conversations: svc,
	}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	resp, err := http.Get(srv.URL + "/api/v1/sessions/p1-1/conversation/output" + query)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return resp.StatusCode, body
}

// The output route answers with the whole output of the activity at a
// sequence, read from the one-row page a client would read for it, and nothing
// else of that page.
func TestConversationOutputServesTheWholeOutput(t *testing.T) {
	long := "first line\n" + strings.Repeat("build step\n", 200) + "result: ok\n"
	svc := &outputPageService{fakeConversationService: &fakeConversationService{snapshot: chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Turns:     []domain.ConversationTurn{{ID: "turn-1", State: domain.TurnStateCompleted}},
		Activities: []domain.ConversationActivity{
			{ID: "act-4", Sequence: 4, Revision: 3, Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, CommandOutput: long, CreatedAt: time.Now().UTC()},
		},
	}}}

	status, body := outputRouteGet(t, svc, "?sequence=4")

	if status != http.StatusOK {
		t.Fatalf("status = %d, body = %v", status, body)
	}
	if body["id"] != "act-4" || body["revision"] != float64(3) || body["output"] != long {
		t.Fatalf("body = %v", body)
	}
	if len(body) != 3 {
		t.Errorf("body carries %d fields, want only id, revision and output: %v", len(body), body)
	}
	if svc.before != 5 || svc.after != 3 || svc.limit != 1 {
		t.Errorf("page window = before %d, after %d, limit %d; want 5, 3, 1", svc.before, svc.after, svc.limit)
	}
}

func TestConversationOutputFirstSequenceReadsWithoutAFloor(t *testing.T) {
	svc := &outputPageService{fakeConversationService: &fakeConversationService{snapshot: chatsvc.Snapshot{
		SessionID:  domain.SessionID("p1-1"),
		Mode:       domain.SessionModeChat,
		Activities: []domain.ConversationActivity{{ID: "act-1", Sequence: 1, Revision: 1, Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted, CommandOutput: "ok\n", CreatedAt: time.Now().UTC()}},
	}}}

	status, body := outputRouteGet(t, svc, "?sequence=1")

	if status != http.StatusOK || body["output"] != "ok\n" {
		t.Fatalf("status = %d, body = %v", status, body)
	}
	if svc.before != 2 || svc.after != 0 {
		t.Errorf("page window = before %d, after %d; want 2, 0", svc.before, svc.after)
	}
}

func TestConversationOutputWithNoActivityAtTheSequence(t *testing.T) {
	svc := &outputPageService{fakeConversationService: &fakeConversationService{snapshot: chatsvc.Snapshot{
		SessionID: domain.SessionID("p1-1"),
		Mode:      domain.SessionModeChat,
		Messages:  []domain.ConversationMessage{{ID: "msg-4", Sequence: 4, Role: domain.MessageRoleUser, CreatedAt: time.Now().UTC()}},
	}}}

	status, body := outputRouteGet(t, svc, "?sequence=4")

	if status != http.StatusNotFound || body["code"] != "CONVERSATION_OUTPUT_NOT_FOUND" {
		t.Fatalf("status = %d, body = %v", status, body)
	}
}

func TestConversationOutputWithoutTextOutput(t *testing.T) {
	svc := &outputPageService{fakeConversationService: &fakeConversationService{snapshot: chatsvc.Snapshot{
		SessionID:  domain.SessionID("p1-1"),
		Mode:       domain.SessionModeChat,
		Activities: []domain.ConversationActivity{{ID: "act-4", Sequence: 4, Revision: 1, Kind: domain.ActivityKindReasoning, Status: domain.ActivityStatusCompleted, CreatedAt: time.Now().UTC()}},
	}}}

	status, body := outputRouteGet(t, svc, "?sequence=4")

	if status != http.StatusOK || body["id"] != "act-4" {
		t.Fatalf("status = %d, body = %v", status, body)
	}
	if _, ok := body["output"]; ok {
		t.Errorf("output = %#v, want it absent", body["output"])
	}
}

func TestConversationOutputRejectsABadSequence(t *testing.T) {
	for _, query := range []string{"", "?sequence=0", "?sequence=-3", "?sequence=x", "?sequence=9223372036854775807"} {
		svc := &outputPageService{fakeConversationService: &fakeConversationService{}}
		status, body := outputRouteGet(t, svc, query)
		if status != http.StatusBadRequest || body["code"] != "CONVERSATION_CURSOR_INVALID" {
			t.Errorf("%q: status = %d, body = %v", query, status, body)
		}
	}
}

func TestConversationOutputCarriesReadErrors(t *testing.T) {
	svc := &outputPageService{fakeConversationService: &fakeConversationService{}, pageErr: ports.ErrSessionNotFound}

	status, _ := outputRouteGet(t, svc, "?sequence=4")

	if status != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", status)
	}
}
