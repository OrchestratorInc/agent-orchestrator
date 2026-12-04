package store_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestUsageBrowserRunsCountDrainAndDiscard(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	seedProject(t, s, "project")
	session, err := s.CreateSession(ctx, sampleRecord("project"))
	if err != nil {
		t.Fatal(err)
	}
	standalone, err := s.CreateSession(ctx, sampleRecord(""))
	if err != nil {
		t.Fatal(err)
	}

	// Nothing is kept while usage telemetry is off.
	if err := s.RecordUsageBrowserCounts(ctx, session.ID, "run", map[string]int64{"runs": 1}); err != nil {
		t.Fatal(err)
	}
	s.SetUsageTelemetryAllowed(func() bool { return true })
	for range 2 {
		if err := s.RecordUsageBrowserCounts(ctx, session.ID, "run", map[string]int64{"runs": 1, "ok": 1, "images": 3}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.RecordUsageBrowserCounts(ctx, session.ID, "command", map[string]int64{"runs": 1, "failed": 1}); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordUsageBrowserCounts(ctx, standalone.ID, "run", map[string]int64{"runs": 1}); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordUsageBrowserCounts(ctx, session.ID, "other", map[string]int64{"runs": 1}); err == nil {
		t.Fatal("unknown mode was accepted")
	}

	batches, err := s.DrainUsageBrowserRuns(ctx, 1000, false, "install-one")
	if err != nil {
		t.Fatal(err)
	}
	if len(batches) != 2 {
		t.Fatalf("batches = %+v, want run and command for the project session only", batches)
	}
	got := map[string]map[string]int64{}
	for _, b := range batches {
		if b.SessionID != string(session.ID) || b.ProjectTelemetryID == "" {
			t.Fatalf("batch = %+v, want the project session with a telemetry id", b)
		}
		got[b.Mode] = b.Counters
	}
	if run := got["run"]; run["runs"] != 2 || run["ok"] != 2 || run["images"] != 6 {
		t.Fatalf("run counters = %v, want runs=2 ok=2 images=6", run)
	}
	if command := got["command"]; command["runs"] != 1 || command["failed"] != 1 {
		t.Fatalf("command counters = %v, want runs=1 failed=1", command)
	}
	if again, err := s.DrainUsageBrowserRuns(ctx, 1000, false, "install-one"); err != nil || len(again) != 0 {
		t.Fatalf("second drain = %+v, %v; want nothing left", again, err)
	}

	if err := s.RecordUsageBrowserCounts(ctx, session.ID, "run", map[string]int64{"runs": 1}); err != nil {
		t.Fatal(err)
	}
	if err := s.DiscardUsageBrowserRuns(ctx); err != nil {
		t.Fatal(err)
	}
	if left, err := s.DrainUsageBrowserRuns(ctx, 1000, false, "install-one"); err != nil || len(left) != 0 {
		t.Fatalf("drain after discard = %+v, %v; want nothing", left, err)
	}
}
