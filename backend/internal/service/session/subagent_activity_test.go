package session

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type liveSubagentStore struct {
	Store
	rows []domain.LiveSubagent
}

func (s liveSubagentStore) ListLiveSubagents(context.Context) ([]domain.LiveSubagent, error) {
	return s.rows, nil
}

func TestChatShowsItsSubagentsState(t *testing.T) {
	s := &Service{store: liveSubagentStore{rows: []domain.LiveSubagent{
		{ID: "busy-1", ParentSessionID: "busy", Activity: domain.ActivityIdle},
		{ID: "busy-2", ParentSessionID: "busy", ProvisionState: domain.SessionProvisionProvisioning, Activity: domain.ActivityIdle},
		{ID: "quiet-1", ParentSessionID: "quiet", Activity: domain.ActivityIdle},
		{ID: "asks-1", ParentSessionID: "asks", Activity: domain.ActivityActive},
		{ID: "asks-1-1", ParentSessionID: "asks-1", Activity: domain.ActivityWaitingInput},
	}}}
	subagents, ok := s.subagentActivity(context.Background())
	if !ok {
		t.Fatal("expected subagentActivity to succeed")
	}
	for _, tc := range []struct {
		id        domain.SessionID
		own, want domain.ActivityState
	}{
		{"busy", domain.ActivityIdle, domain.ActivityActive},
		{"busy", domain.ActivityExited, domain.ActivityExited},
		{"quiet", domain.ActivityIdle, domain.ActivityIdle},
		{"asks", domain.ActivityIdle, domain.ActivityWaitingInput},
		{"asks", domain.ActivityActive, domain.ActivityWaitingInput},
		{"asks-1", domain.ActivityActive, domain.ActivityWaitingInput},
	} {
		rec := domain.SessionRecord{ID: tc.id, Activity: domain.Activity{State: tc.own}}
		if got := withSubagentActivity(rec, subagents).Activity.State; got != tc.want {
			t.Errorf("%s (%s) = %s, want %s", tc.id, tc.own, got, tc.want)
		}
	}
}

// A token's grant is checked against the project it names, so the session it names must be in that one.
func TestASubagentIsStartedOnlyInTheProjectItNames(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"], st.projects["web"] = domain.ProjectRecord{ID: "mer"}, domain.ProjectRecord{ID: "web"}
	st.sessions["web-1"] = domain.SessionRecord{ID: "web-1", ProjectID: "web", Kind: domain.KindWorker, Harness: domain.HarnessCodex}
	fc := &fakeCommander{}
	svc := &Service{manager: fc, store: st}
	start := ports.SpawnConfig{Kind: domain.KindSubagent, ParentSessionID: "web-1", ProjectID: "mer", Prompt: "review it"}
	if _, _, _, err := svc.Spawn(context.Background(), start); spawnCode(err) != "SUBAGENT_PROJECT_MISMATCH" || fc.spawned {
		t.Fatalf("err = %v, spawned = %v", err, fc.spawned)
	}
	start.ProjectID = "web"
	if _, _, _, err := svc.Spawn(context.Background(), start); err != nil || !fc.spawned {
		t.Fatalf("in its own project: %v", err)
	}
}
