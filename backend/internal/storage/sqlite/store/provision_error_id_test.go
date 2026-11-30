package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// A made-up ID: no real one exists yet.
const testErrorID = "1418000121"

func TestProvisionErrorIDRoundTripsAndClearsWithTheError(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.ProvisionState = domain.SessionProvisionProvisioning
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	if created.ProvisionErrorID != "" {
		t.Fatalf("a new session has provision error ID %q", created.ProvisionErrorID)
	}
	before, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	now := created.UpdatedAt

	// A failed start stores the message and the ID in one write.
	now = now.Add(time.Second)
	if ok, err := s.SetSessionProvisionState(ctx, created.ID, domain.SessionProvisionFailed, "could not create the worktree", testErrorID, now); err != nil || !ok {
		t.Fatalf("record failure: %v, %v", ok, err)
	}
	failed, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session: %v, %v", ok, err)
	}
	if failed.ProvisionState != domain.SessionProvisionFailed || failed.ProvisionError != "could not create the worktree" || failed.ProvisionErrorID != testErrorID {
		t.Fatalf("failed session = state %q, error %q, id %q", failed.ProvisionState, failed.ProvisionError, failed.ProvisionErrorID)
	}
	// Clients hear about it: the write is a session change event. The CDC
	// trigger's WHEN names provision_state, which every write of the ID changes.
	after, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(after) != len(before)+1 || after[len(after)-1].Type != "session_updated" {
		t.Fatalf("events after the failure = %d (was %d), want one more session_updated", len(after), len(before))
	}
	// Every list read returns it too.
	all, err := s.ListAllSessions(ctx)
	if err != nil || len(all) != 1 || all[0].ProvisionErrorID != testErrorID {
		t.Fatalf("list read = %+v, %v; want the ID", all, err)
	}

	// A lifecycle update from a read taken before the failure must not undo it.
	stale := created
	stale.Metadata.Model = "lifecycle update"
	if err := s.UpdateSession(ctx, stale); err != nil {
		t.Fatal(err)
	}
	if kept, _, _ := s.GetSession(ctx, created.ID); kept.ProvisionErrorID != testErrorID || kept.ProvisionError == "" {
		t.Fatalf("a stale update dropped the failure: error %q, id %q", kept.ProvisionError, kept.ProvisionErrorID)
	}

	// A retry goes back to provisioning: the message and the ID clear together.
	now = now.Add(time.Second)
	if ok, err := s.SetSessionProvisionState(ctx, created.ID, domain.SessionProvisionProvisioning, "", "", now); err != nil || !ok {
		t.Fatalf("retry: %v, %v", ok, err)
	}
	retried, _, err := s.GetSession(ctx, created.ID)
	if err != nil || retried.ProvisionError != "" || retried.ProvisionErrorID != "" {
		t.Fatalf("after a retry: error %q, id %q, %v; want both empty", retried.ProvisionError, retried.ProvisionErrorID, err)
	}

	// A failure with no ID stores none.
	now = now.Add(time.Second)
	if _, err := s.SetSessionProvisionState(ctx, created.ID, domain.SessionProvisionFailed, "plain failure", "", now); err != nil {
		t.Fatal(err)
	}
	if plain, _, _ := s.GetSession(ctx, created.ID); plain.ProvisionError != "plain failure" || plain.ProvisionErrorID != "" {
		t.Fatalf("a failure with no ID stored %q", plain.ProvisionErrorID)
	}
}

func TestCreateSessionKeepsTheProvisionErrorID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.ProvisionState = domain.SessionProvisionFailed
	rec.ProvisionError = "could not create the worktree"
	rec.ProvisionErrorID = testErrorID
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok || got.ProvisionErrorID != testErrorID || got.ProvisionError != rec.ProvisionError {
		t.Fatalf("created session = error %q, id %q, %v, %v", got.ProvisionError, got.ProvisionErrorID, ok, err)
	}
}

// Promoting a prepared task clears provision_error, so it clears the ID too.
func TestPromoteTaskPreparationClearsTheProvisionErrorID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	prepared := sampleRecord("mer")
	prepared.IsTaskPreparation = true
	prepared.ProvisionState = domain.SessionProvisionFailed
	prepared.ProvisionError = "preparation failed"
	prepared.ProvisionErrorID = testErrorID
	created, err := s.CreateSession(ctx, prepared)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := s.PromoteTaskPreparation(ctx, created.ID, sampleRecord("mer")); err != nil || !ok {
		t.Fatalf("promote preparation = %v, %v", ok, err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok || got.ProvisionError != "" || got.ProvisionErrorID != "" {
		t.Fatalf("promoted session = error %q, id %q, %v, %v; want both empty", got.ProvisionError, got.ProvisionErrorID, ok, err)
	}
}
