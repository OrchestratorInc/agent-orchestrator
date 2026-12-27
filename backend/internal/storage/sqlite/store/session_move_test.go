package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// stoppedMovingSession is a session whose agent exited and whose move m-1 pushed it.
func stoppedMovingSession(t *testing.T, s *sqlite.Store) domain.SessionRecord {
	t.Helper()
	ctx := context.Background()
	seedProject(t, s, "mov")
	rec := sampleRecord("mov")
	rec.Activity.State = domain.ActivityExited
	r, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := s.SetSessionMoveStarted(ctx, r.ID, "m-1", time.Now()); err != nil || !ok {
		t.Fatalf("start move: ok=%v err=%v", ok, err)
	}
	return r
}

func TestSessionMovedToRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	r := stoppedMovingSession(t, s)
	if got, _, _ := s.GetSession(ctx, r.ID); got.MovedTo != nil {
		t.Fatalf("new session MovedTo = %+v, want nil", got.MovedTo)
	}
	move := domain.SessionMove{
		MoveID: "m-1", OrgID: "org-1", SessionID: "app-7", At: time.Date(2026, 11, 8, 10, 0, 0, 0, time.UTC),
	}
	if ok, err := s.MarkSessionMoved(ctx, r.ID, move, move.At); err != nil || !ok {
		t.Fatalf("mark: ok=%v err=%v", ok, err)
	}
	got, _, err := s.GetSession(ctx, r.ID)
	if err != nil || got.MovedTo == nil || *got.MovedTo != move || got.MoveStarted != "" {
		t.Fatalf("GetSession MovedTo = %+v, MoveStarted %q, err %v; want %+v and no move in progress", got.MovedTo, got.MoveStarted, err, move)
	}
	all, err := s.ListAllSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, rec := range all {
		if rec.ID == r.ID && (rec.MovedTo == nil || rec.MovedTo.SessionID != "app-7") {
			t.Fatalf("ListAllSessions MovedTo = %+v", rec.MovedTo)
		}
	}
	if ok, _ := s.MarkSessionMoved(ctx, "missing", move, move.At); ok {
		t.Fatal("unknown session reported as updated")
	}
	// Once marked moved, ending the move here is refused and changes nothing.
	if ok, err := s.EndSessionMoveStarted(ctx, r.ID, time.Now()); err != nil || ok {
		t.Fatalf("end after mark: ok=%v err=%v, want refused", ok, err)
	}
}

// A session resumed here after its move pushed it, or one moved by another
// move, or one whose agent runs, is never marked moved.
func TestMarkSessionMovedRefusesASessionThatStayedHere(t *testing.T) {
	ctx := context.Background()
	move := domain.SessionMove{MoveID: "m-1", OrgID: "org-1", SessionID: "app-7", At: time.Now().UTC()}
	for name, prepare := range map[string]func(t *testing.T, s *sqlite.Store, id domain.SessionID){
		"resumed here": func(t *testing.T, s *sqlite.Store, id domain.SessionID) {
			if ok, err := s.EndSessionMoveStarted(ctx, id, time.Now()); err != nil || !ok {
				t.Fatalf("end: ok=%v err=%v", ok, err)
			}
		},
		"another move": func(t *testing.T, s *sqlite.Store, id domain.SessionID) {
			if _, err := s.SetSessionMoveStarted(ctx, id, "m-2", time.Now()); err != nil {
				t.Fatal(err)
			}
		},
		"agent running": func(t *testing.T, s *sqlite.Store, id domain.SessionID) {
			rec, _, _ := s.GetSession(ctx, id)
			rec.Activity.State = domain.ActivityActive
			if err := s.UpdateSession(ctx, rec); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newTestStore(t)
			r := stoppedMovingSession(t, s)
			prepare(t, s, r.ID)
			if ok, err := s.MarkSessionMoved(ctx, r.ID, move, move.At); err != nil || ok {
				t.Fatalf("mark: ok=%v err=%v, want refused", ok, err)
			}
			if got, _, _ := s.GetSession(ctx, r.ID); got.MovedTo != nil {
				t.Fatalf("MovedTo = %+v, want nil", got.MovedTo)
			}
		})
	}
}

func TestSessionMoveStartedRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mov")
	r, err := s.CreateSession(ctx, sampleRecord("mov"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 21, 10, 0, 0, 0, time.UTC)
	if ok, err := s.SetSessionMoveStarted(ctx, r.ID, "m-1", now); err != nil || !ok {
		t.Fatalf("set: ok=%v err=%v", ok, err)
	}
	all, err := s.ListAllSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, rec := range all {
		if rec.ID == r.ID && rec.MoveStarted != "m-1" {
			t.Fatalf("ListAllSessions MoveStarted = %q, want m-1", rec.MoveStarted)
		}
	}
	if ok, err := s.SetSessionMoveStarted(ctx, r.ID, "", now); err != nil || !ok {
		t.Fatalf("clear: ok=%v err=%v", ok, err)
	}
	if got, _, _ := s.GetSession(ctx, r.ID); got.MoveStarted != "" {
		t.Fatalf("cleared MoveStarted = %q", got.MoveStarted)
	}
}

// Abandoning a move clears move_started only while it is still that move: an
// abandon of m-1 after m-2 was recorded leaves m-2, and a session marked moved
// is never touched.
func TestEndSessionMoveStartedForComparesTheMove(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	r := stoppedMovingSession(t, s) // m-1 in progress
	if _, err := s.SetSessionMoveStarted(ctx, r.ID, "m-2", time.Now()); err != nil {
		t.Fatal(err)
	}
	if ok, err := s.EndSessionMoveStartedFor(ctx, r.ID, "m-1", time.Now()); err != nil || ok {
		t.Fatalf("abandon m-1 = %v, %v; want refused", ok, err)
	}
	if got, _, _ := s.GetSession(ctx, r.ID); got.MoveStarted != "m-2" {
		t.Fatalf("move_started = %q, want m-2 kept", got.MoveStarted)
	}
	if ok, err := s.EndSessionMoveStartedFor(ctx, r.ID, "m-2", time.Now()); err != nil || !ok {
		t.Fatalf("abandon m-2 = %v, %v; want it ended", ok, err)
	}
	if got, _, _ := s.GetSession(ctx, r.ID); got.MoveStarted != "" {
		t.Fatalf("move_started = %q, want it cleared", got.MoveStarted)
	}

	s2 := newTestStore(t)
	m := stoppedMovingSession(t, s2)
	if ok, err := s2.MarkSessionMoved(ctx, m.ID, domain.SessionMove{MoveID: "m-1", OrgID: "org-1", SessionID: "cloud-1"}, time.Now()); err != nil || !ok {
		t.Fatalf("mark moved = %v, %v", ok, err)
	}
	if _, err := s2.SetSessionMoveStarted(ctx, m.ID, "m-1", time.Now()); err != nil {
		t.Fatal(err)
	}
	if ok, err := s2.EndSessionMoveStartedFor(ctx, m.ID, "m-1", time.Now()); err != nil || ok {
		t.Fatalf("abandon a moved session = %v, %v; want refused", ok, err)
	}
}

func TestSessionMoveEffortAfterLocalChanges(t *testing.T) {
	s := newTestStore(t)
	ctx := t.Context()
	seedProject(t, s, "mov")
	for _, viaChat := range []bool{false, true} {
		rec := sampleRecord("mov")
		rec.Metadata.Effort = "high"
		rec.MoveEffortOverride = new(false)
		created, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatal(err)
		}
		created.Metadata.Effort = ""
		if err := s.UpdateSession(ctx, created); err != nil {
			t.Fatal(err)
		}
		inherited, ok, err := s.GetSession(ctx, created.ID)
		if err != nil || !ok || inherited.MoveEffortOverride == nil || *inherited.MoveEffortOverride || inherited.Metadata.Effort != "" {
			t.Fatalf("provider fallback changed inheritance, ok=%v err=%v", ok, err)
		}
		if viaChat {
			if ok, err := s.UpdateSessionEffort(ctx, created.ID, "", true); err != nil || !ok {
				t.Fatalf("reset in chat: ok=%v err=%v", ok, err)
			}
		} else {
			created.MoveEffortOverride = new(true)
			if err := s.UpdateSession(ctx, created); err != nil {
				t.Fatal(err)
			}
		}
		got, ok, err := s.GetSession(ctx, created.ID)
		if err != nil || !ok || got.MoveEffortOverride == nil || !*got.MoveEffortOverride || got.Metadata.Effort != "" {
			t.Fatalf("local reset lost, viaChat=%v ok=%v err=%v", viaChat, ok, err)
		}
		got.Harness = domain.HarnessCodex
		if err := s.UpdateSession(ctx, got); err != nil {
			t.Fatal(err)
		}
		if switched, ok, err := s.GetSession(ctx, created.ID); err != nil || !ok || switched.MoveEffortOverride != nil {
			t.Fatalf("harness switch kept the old selection, ok=%v err=%v", ok, err)
		}
	}
}
