package daemon

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestUsageFlusherEmitsBrowserRunSummaries(t *testing.T) {
	store := sqlitetest.MustOpen(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "private-project", Path: "/private/repo", RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "private-project", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity:  domain.Activity{State: domain.ActivityActive, LastActivityAt: now},
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	identity := &usageTestIdentity{}
	store.SetUsageTelemetryAllowed(func() bool { return !identity.optedOut })
	if err := store.RecordUsageBrowserCounts(ctx, session.ID, "run", map[string]int64{
		"runs": 2, "ok": 1, "failed": 1, "error_engine_unavailable": 1, "entry_mcp": 2,
	}); err != nil {
		t.Fatal(err)
	}
	sink := &usageTestSink{}
	f := &usageTelemetryFlusher{store: store, sink: sink, identity: identity, log: slog.Default()}
	f.flush(ctx, false)
	if len(sink.events) != 1 {
		t.Fatalf("events = %+v, want one run summary", sink.events)
	}
	e := sink.events[0]
	if e.Name != "ao.usage.browser_runs" || e.Payload["mode"] != "run" || e.Payload["runs"] != int64(2) ||
		e.Payload["entry_mcp"] != int64(2) || e.Payload["entry_cli"] != int64(0) || e.Payload["engine_available"] != false {
		t.Fatalf("event = %+v", e)
	}
	if e.Payload["project_telemetry_id"] == "private-project" || e.ProjectID != nil || e.SessionID != nil {
		t.Fatalf("local identifiers exported: %+v", e)
	}

	if err := store.RecordUsageBrowserCounts(ctx, session.ID, "command", map[string]int64{"runs": 1}); err != nil {
		t.Fatal(err)
	}
	identity.optedOut = true
	f.flush(ctx, false)
	identity.optedOut = false
	f.flush(ctx, false)
	if len(sink.events) != 1 {
		t.Fatalf("sent counts kept from before opt-out: %+v", sink.events)
	}
}
