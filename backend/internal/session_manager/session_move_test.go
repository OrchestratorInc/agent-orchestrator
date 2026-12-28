package sessionmanager

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestMovedSessionCannotRunHereAgain(t *testing.T) {
	m, st, _, _ := newManager()
	seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1"})
	rec := st.sessions["mer-1"]
	rec.MovedTo = &domain.SessionMove{MoveID: "m-1", OrgID: "org-1", SessionID: "cloud-2"}
	st.sessions["mer-1"] = rec
	if _, err := m.RestoreWithMode(ctx, "mer-1"); !errors.Is(err, ErrSessionMoved) {
		t.Fatalf("restore err = %v, want ErrSessionMoved", err)
	}
	if _, err := m.ResumeAgentWithMode(ctx, "mer-1"); !errors.Is(err, ErrSessionMoved) {
		t.Fatalf("resume err = %v, want ErrSessionMoved", err)
	}
}

func (f *fakeStore) EndSessionMoveStarted(_ context.Context, id domain.SessionID, _ time.Time) (bool, error) {
	rec, ok := f.sessions[id]
	if !ok || rec.MovedTo != nil {
		return false, nil
	}
	rec.MoveStarted = ""
	f.sessions[id] = rec
	return true, nil
}

// A move/complete that lands between a resume's read and its write wins: the
// session is marked moved, so the resume refuses instead of running it here.
func TestResumeRefusesASessionMarkedMovedMeanwhile(t *testing.T) {
	m, st, _, _ := newManager()
	seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1"})
	rec := st.sessions["mer-1"]
	rec.MoveStarted = "m-1"
	st.sessions["mer-1"] = rec
	// The store's copy is marked moved after the caller read the record.
	stale := rec
	moved := rec
	moved.MovedTo = &domain.SessionMove{MoveID: "m-1", OrgID: "org-1", SessionID: "cloud-2"}
	st.sessions["mer-1"] = moved
	if err := m.endMoveHere(ctx, stale); !errors.Is(err, ErrSessionMoved) {
		t.Fatalf("endMoveHere err = %v, want ErrSessionMoved", err)
	}
}

func (f *fakeStore) EndSessionMoveStartedFor(ctx context.Context, id domain.SessionID, moveID string, at time.Time) (bool, error) {
	if f.sessions[id].MoveStarted != moveID {
		return false, nil
	}
	return f.EndSessionMoveStarted(ctx, id, at)
}

// A cancelled move's resume ends that move alone, also when a newer one starts
// after the resume read the session.
func TestResumeAfterACancelledMoveEndsNoOtherMove(t *testing.T) {
	m, st, _, _ := newManager()
	seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1"})
	during := func(moveID string) domain.SessionRecord {
		rec := st.sessions["mer-1"]
		rec.MoveStarted = moveID
		st.sessions["mer-1"] = rec
		return rec
	}
	stale := during("m-1")
	during("m-2")
	if _, err := m.ResumeAgentAfterMove(ctx, "mer-1", "m-1"); !errors.Is(err, ErrSessionMoving) {
		t.Fatalf("resumed during a newer move: %v", err)
	}
	if err := m.endCancelledMove(ctx, stale, "m-1"); !errors.Is(err, ErrSessionMoving) {
		t.Fatalf("a newer move that started meanwhile: %v", err)
	}
	if got := st.sessions["mer-1"].MoveStarted; got != "m-2" {
		t.Fatalf("move in progress = %q, want the newer one", got)
	}
	if err := m.endCancelledMove(ctx, during("m-1"), "m-1"); err != nil || st.sessions["mer-1"].MoveStarted != "" {
		t.Fatalf("its own move: %v, still %q", err, st.sessions["mer-1"].MoveStarted)
	}
}

// A session whose move to AO Cloud pushed its branch and did not finish may
// be running in AO Cloud: restoring at startup leaves it stopped, and an
// explicit restore (a failed move's rollback, or the user's choice) ends the
// move here.
func TestRestoreAllLeavesAMovingSessionStopped(t *testing.T) {
	m, st, rt, _ := newLifecycleManager()
	for _, id := range []domain.SessionID{"mer-1", "mer-2"} {
		st.sessions[id] = domain.SessionRecord{
			ID: id, ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, IsTerminated: true,
			Metadata: domain.SessionMetadata{WorkspacePath: "/ws/" + string(id), Branch: "ao/" + string(id), AgentSessionID: "agent-" + string(id)},
			Activity: domain.Activity{State: domain.ActivityExited},
		}
		st.worktrees[id] = []domain.SessionWorktreeRecord{{SessionID: id, RepoName: "__root__", State: "removed"}}
	}
	moving := st.sessions["mer-1"]
	moving.MoveStarted = "m-1"
	st.sessions["mer-1"] = moving

	if err := m.RestoreAll(ctx); err != nil {
		t.Fatalf("RestoreAll err = %v", err)
	}
	if rt.created != 1 || !st.sessions["mer-1"].IsTerminated || st.sessions["mer-2"].IsTerminated {
		t.Fatalf("RestoreAll relaunched %d; mer-1 terminated=%v mer-2 terminated=%v; want only mer-2 relaunched",
			rt.created, st.sessions["mer-1"].IsTerminated, st.sessions["mer-2"].IsTerminated)
	}

	_, _ = m.RestoreWithMode(ctx, "mer-1")
	if got := st.sessions["mer-1"].MoveStarted; got != "" {
		t.Fatalf("explicit restore left MoveStarted = %q", got)
	}
}
