package daemon

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	sqlitestore "github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// Other cleanup frees pages while the loop rests. That must not look like a
// vacuum that made no progress and end the pass an hour early.
func TestReclaimFreePagesContinuesWhileRowsAreDeleted(t *testing.T) {
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	const batches, rows = 40, 20
	old := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := range batches * rows {
		if err := store.CreateTelemetryEvent(ctx, sqlitestore.TelemetryEventRecord{
			ID: fmt.Sprint("old-", i), OccurredAt: old, Name: "test", Source: "daemon", Level: "info", PayloadJSON: strings.Repeat("x", 8192),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.PruneTelemetryEventsBefore(ctx, time.Now(), batches/2*rows); err != nil {
		t.Fatal(err)
	}
	size, err := store.PageCount(ctx)
	if err != nil {
		t.Fatal(err)
	}
	free, err := store.FreelistCount(ctx)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		reclaimFreePages(ctx, store, slog.New(slog.NewTextHandler(io.Discard, nil)))
	}()
	for range batches / 2 {
		if _, err := store.PruneTelemetryEventsBefore(ctx, time.Now(), rows); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}
	<-done
	// Only count pages that were free before the pass began: on a stalled
	// machine it may rightly finish before the last rows are deleted.
	left, err := store.PageCount(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if size-left <= free-sqlitestore.MaxVacuumPages {
		t.Fatalf("pages given back = %d of %d; want the pass to finish", size-left, free)
	}
}
