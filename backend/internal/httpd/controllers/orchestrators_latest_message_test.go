package controllers_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
)

type orchestratorLatestMessages map[domain.SessionID]string

func (m orchestratorLatestMessages) SessionLatestMessages(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error) {
	out := map[domain.SessionID]string{}
	for _, id := range ids {
		if text, ok := m[id]; ok {
			out[id] = text
		}
	}
	return out, nil
}

// The orchestrators list reads each chat orchestrator's latest transcript line,
// as the sessions list does, so a phone listing its orchestrators shows the reply.
func TestListOrchestratorsCarriesLatestMessage(t *testing.T) {
	svc := newFakeSessionService()
	now := time.Now().UTC()
	svc.sessions["bot-1"] = domain.Session{SessionRecord: domain.SessionRecord{ID: "bot-1", ProjectID: "bot", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now}, Status: domain.StatusIdle}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	deps := httpd.APIDeps{Sessions: svc, LatestMessages: orchestratorLatestMessages{"bot-1": "Both PRs are green."}}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, deps, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/orchestrators", "")
	if status != http.StatusOK {
		t.Fatalf("status = %d, body=%s", status, body)
	}
	var got struct {
		Sessions []struct {
			ID            string `json:"id"`
			LatestMessage string `json:"latestMessage"`
		} `json:"sessions"`
	}
	mustJSON(t, body, &got)
	if len(got.Sessions) != 1 || got.Sessions[0].ID != "bot-1" || got.Sessions[0].LatestMessage != "Both PRs are green." {
		t.Fatalf("orchestrators = %+v, want bot-1 with its reply", got.Sessions)
	}
}
