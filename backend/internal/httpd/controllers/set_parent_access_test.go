package controllers

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// A grant reaches a parent only in its own projects, and a parent out of reach
// is refused like an unknown one.
func TestParentOutOfReach(t *testing.T) {
	sessions := map[domain.SessionID]domain.SessionRecord{
		"ao-1":  {ID: "ao-1", ProjectID: "ao"},
		"web-1": {ID: "web-1", ProjectID: "web"},
	}
	record := func(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
		if rec, ok := sessions[id]; ok {
			return rec, nil
		}
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	limited, err := access.NewGrant(access.LevelOperate, []string{"ao"}, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	unlimited, _ := access.NewGrant(access.LevelOperate, nil, time.Time{})
	with := func(g access.Grant) context.Context {
		return access.WithCaller(context.Background(), access.Caller{Kind: access.CallerToken, Grant: &g})
	}
	for name, tc := range map[string]struct {
		ctx    context.Context
		parent domain.SessionID
		want   bool
	}{
		"in its project":           {with(limited), "ao-1", false},
		"in another project":       {with(limited), "web-1", true},
		"unknown":                  {with(limited), "ghost-1", true},
		"cleared":                  {with(limited), "", false},
		"a grant with no limit":    {with(unlimited), "web-1", false},
		"a caller without a grant": {context.Background(), "web-1", false},
	} {
		if got := parentOutOfReach(tc.ctx, tc.parent, record); got != tc.want {
			t.Errorf("%s: out of reach = %v, want %v", name, got, tc.want)
		}
	}
}
