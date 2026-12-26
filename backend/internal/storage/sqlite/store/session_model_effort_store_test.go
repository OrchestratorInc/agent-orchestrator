package store_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Agent lists show each session's model and effort. A Chat choice changes them
// after the start, so each real change must send one session_updated event.
func TestSessionModelAndEffortChangesEmitSessionUpdated(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.Model, rec.Metadata.Effort = "opus", "medium"
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	base, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatal(err)
	}

	type payload struct {
		ID     string `json:"id"`
		Model  string `json:"model"`
		Effort string `json:"effort"`
	}
	expect := func(after int64, want ...payload) int64 {
		t.Helper()
		events, err := s.EventsAfter(ctx, after, 10)
		if err != nil || len(events) != len(want) {
			t.Fatalf("events = %+v, %v; want %d", events, err, len(want))
		}
		for i, event := range events {
			var got payload
			if string(event.Type) != "session_updated" || event.SessionID != string(created.ID) {
				t.Fatalf("event %d = %+v, want session_updated for %s", i, event, created.ID)
			}
			if err := json.Unmarshal(event.Payload, &got); err != nil || got != want[i] {
				t.Fatalf("event %d payload = %+v, %v; want %+v", i, got, err, want[i])
			}
			after = event.Seq
		}
		return after
	}

	if updated, err := s.UpdateSessionEffort(ctx, created.ID, "high"); err != nil || !updated {
		t.Fatalf("update effort = %v, %v", updated, err)
	}
	seq := expect(base, payload{ID: string(created.ID), Model: "opus", Effort: "high"})

	if updated, err := s.UpdateSessionModel(ctx, created.ID, "sonnet"); err != nil || !updated {
		t.Fatalf("update model = %v, %v", updated, err)
	}
	seq = expect(seq, payload{ID: string(created.ID), Model: "sonnet", Effort: "high"})

	// The same value again is not a change.
	if updated, err := s.UpdateSessionEffort(ctx, created.ID, "high"); err != nil || !updated {
		t.Fatalf("repeat effort = %v, %v", updated, err)
	}
	expect(seq)

	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok || got.Metadata.Model != "sonnet" || got.Metadata.Effort != "high" {
		t.Fatalf("session = %+v, %v, %v; want model sonnet and effort high", got.Metadata, ok, err)
	}
	if updated, err := s.UpdateSessionEffort(ctx, "missing", "low"); err != nil || updated {
		t.Fatalf("update missing session = %v, %v; want not updated", updated, err)
	}
}
