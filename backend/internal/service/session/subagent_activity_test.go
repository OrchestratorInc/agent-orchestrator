package session

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
	subagents := s.subagentActivity(context.Background())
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
