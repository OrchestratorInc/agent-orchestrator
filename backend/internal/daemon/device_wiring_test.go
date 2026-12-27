package daemon

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/devices"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
)

type listedSessions []domain.Session

func (l listedSessions) Get(context.Context, domain.SessionID) (domain.Session, error) {
	return domain.Session{}, nil
}

func (l listedSessions) List(context.Context, sessionsvc.ListFilter) ([]domain.Session, error) {
	return l, nil
}

func TestTheStorageSweepSeesEverySessionsWorktree(t *testing.T) {
	created := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	worked := created.Add(48 * time.Hour)
	session := func(path string, state domain.ActivityState, at time.Time, terminated bool) domain.Session {
		var s domain.Session
		s.Metadata.WorkspacePath = path
		s.CreatedAt = created
		s.Activity.State = state
		s.Activity.LastActivityAt = at
		s.IsTerminated = terminated
		s.ID = domain.SessionID(filepath.Base(path))
		s.ProjectID = "p"
		s.DisplayName = "Demo"
		return s
	}
	list := listedSessions{
		session("/ao/worktrees/p/working", domain.ActivityActive, worked, false),
		session("/ao/worktrees/p/idle", domain.ActivityIdle, worked, false),
		session("/ao/worktrees/p/never-ran", domain.ActivityIdle, time.Time{}, false),
		session("/ao/worktrees/p/killed-mid-turn", domain.ActivityActive, worked, true),
		session("", domain.ActivityIdle, worked, false),
	}
	got, err := deviceWorkspaces(list)(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []devices.WorkspaceInfo{
		{Session: "working", Title: "Demo", Project: "p", Path: "/ao/worktrees/p/working", LastActive: worked, Busy: true},
		{Session: "idle", Title: "Demo", Project: "p", Path: "/ao/worktrees/p/idle", LastActive: worked},
		// Never active: last touched when it was created.
		{Session: "never-ran", Title: "Demo", Project: "p", Path: "/ao/worktrees/p/never-ran", LastActive: created},
		// An ended session's agent is not at work, whatever it last reported.
		{Session: "killed-mid-turn", Title: "Demo", Project: "p", Ended: true, Path: "/ao/worktrees/p/killed-mid-turn", LastActive: worked},
	}
	if len(got) != len(want) {
		t.Fatalf("listed %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("worktree %d: %+v, want %+v", i, got[i], want[i])
		}
	}
}
