package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestSetSessionSpawnWarningsRoundTripsAndSurvivesFullRowUpdate(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	if len(r.SpawnWarnings) != 0 {
		t.Fatalf("new session warnings = %+v, want none", r.SpawnWarnings)
	}

	warnings := []domain.SpawnWarning{{Code: domain.SpawnWarningDefaultBranchFetchFailed, Remote: "origin", Branch: "main", Repo: "mer"}}
	if err := s.SetSessionSpawnWarnings(ctx, r.ID, warnings, r.UpdatedAt.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	got, found, err := s.GetSession(ctx, r.ID)
	if err != nil || !found {
		t.Fatalf("get session: found=%v err=%v", found, err)
	}
	if len(got.SpawnWarnings) != 1 || got.SpawnWarnings[0] != warnings[0] {
		t.Fatalf("warnings did not round-trip: %+v", got.SpawnWarnings)
	}

	r.DisplayName = "renamed after spawn"
	if err := s.UpdateSession(ctx, r); err != nil {
		t.Fatal(err)
	}
	after, found, err := s.GetSession(ctx, r.ID)
	if err != nil || !found {
		t.Fatalf("get session after update: found=%v err=%v", found, err)
	}
	if len(after.SpawnWarnings) != 1 || after.SpawnWarnings[0] != warnings[0] {
		t.Fatalf("full-row update from a stale record erased warnings: %+v", after.SpawnWarnings)
	}

	if err := s.SetSessionSpawnWarnings(ctx, r.ID, nil, r.UpdatedAt.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	cleared, _, err := s.GetSession(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(cleared.SpawnWarnings) != 0 {
		t.Fatalf("cleared warnings = %+v, want none", cleared.SpawnWarnings)
	}
}

func TestSetSessionSpawnWarningsDoesNotEmitSessionEvent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	base, _ := s.LatestSeq(ctx)
	warnings := []domain.SpawnWarning{{Code: domain.SpawnWarningDefaultBranchFetchFailed, Repo: "mer"}}
	if err := s.SetSessionSpawnWarnings(ctx, r.ID, warnings, r.UpdatedAt.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if evs, err := s.EventsAfter(ctx, base, 100); err != nil || len(evs) != 0 {
		t.Fatalf("warning events = %+v err=%v, want none", evs, err)
	}
}
