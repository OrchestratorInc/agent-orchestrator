package store_test

import (
	"context"
	"slices"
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

// What is kept for a move that stopped halfway goes only branch by branch, or
// once another move took the branch, however long ago it was.
func TestMovePlacementsStayUntilTheirBranchIsSettled(t *testing.T) {
	ctx, s := context.Background(), newTestStore(t)
	want := func(moveID string, repos ...string) {
		t.Helper()
		placed, err := s.ListMovePlacements(ctx, moveID)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, p := range placed {
			got = append(got, p.Repo)
		}
		if !slices.Equal(got, repos) {
			t.Fatalf("kept for %s: %v, want %v", moveID, got, repos)
		}
	}
	for _, repo := range []string{"/api", "/docs", "/web"} {
		if err := s.RecordMovePlacement(ctx, domain.MovePlacement{MoveID: "m-1", Repo: repo, Branch: "feat/x", Tip: "tip"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.CancelMove(ctx, "m-0", time.Now()); err != nil {
		t.Fatal(err)
	}
	want("m-1", "/api", "/docs", "/web")
	if err := s.ForgetMovePlacement(ctx, domain.MovePlacement{MoveID: "m-1", Repo: "/docs", Branch: "feat/x", Tip: "tip"}, true); err != nil {
		t.Fatal(err)
	}
	want("m-1", "/api", "/web")
	for _, placed := range []domain.MovePlacement{
		// Taken as it was, which a retry of the move that placed it does not record over.
		{MoveID: "m-1", Repo: "/web", Branch: "feat/x", Tip: "tip", Was: "tip"},
		{MoveID: "m-2", Repo: "/web", Branch: "feat/x", Tip: "tip", Was: "tip"},
		{MoveID: "m-3", Repo: "/api", Branch: "feat/x", Tip: "later", Was: "tip"},
	} {
		if err := s.RecordMovePlacement(ctx, placed); err != nil {
			t.Fatal(err)
		}
	}
	if placed, err := s.ListMovePlacements(ctx, "m-1"); err != nil || placed[1].Was != "" {
		t.Fatalf("after a retry: %+v, %v", placed, err)
	}
	if dropped, err := s.ForgetMovePlacements(ctx, "m-2"); err != nil || len(dropped) != 2 {
		t.Fatalf("dropped %+v, %v, want its own and the one before it", dropped, err)
	}
	want("m-1", "/api")
	want("m-2")
	// An old import that is answered again took nothing from a newer one.
	for _, moveID := range []string{"m-4", "m-5"} {
		if err := s.RecordMovePlacement(ctx, domain.MovePlacement{MoveID: moveID, Repo: "/cli", Branch: "feat/x", Tip: moveID, Was: "before"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.ForgetMovePlacements(ctx, "m-4"); err != nil {
		t.Fatal(err)
	}
	want("m-4")
	newer := domain.MovePlacement{MoveID: "m-5", Repo: "/cli", Branch: "feat/x", Tip: "m-5", Was: "before"}
	if placed, err := s.ListMovePlacements(ctx, "m-5"); err != nil || !slices.Equal(placed, []domain.MovePlacement{newer}) {
		t.Fatalf("kept for the newer move: %+v, %v, want %+v", placed, err, newer)
	}
	if err := s.ForgetMovePlacement(ctx, domain.MovePlacement{MoveID: "m-1", Repo: "/api", Branch: "feat/x", Tip: "tip", Was: "before"}, true); err != nil {
		t.Fatal(err)
	}
	want("m-1")
	onTop := func(was string) {
		t.Helper()
		if placed, err := s.ListMovePlacements(ctx, "m-3"); err != nil || len(placed) != 1 || placed[0].Was != was {
			t.Fatalf("the move on top of it: %+v, %v, want it to go back to %q", placed, err, was)
		}
	}
	onTop("before")
	if err := s.ForgetMovePlacement(ctx, domain.MovePlacement{MoveID: "m-1", Repo: "/api", Branch: "feat/x", Tip: "before", Was: "other"}, false); err != nil {
		t.Fatal(err)
	}
	onTop("before")
}
