package daemon

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type fakeArchiveStore struct {
	batches   int
	sweeps    int
	sweepErr  error
	cutoff    time.Time
	free      []int64
	reclaims  int
	freeReads int
}

func (f *fakeArchiveStore) SweepProviderArchive(_ context.Context, settledBefore time.Time) (sqlitestore.ProviderArchiveSweep, error) {
	f.sweeps++
	f.cutoff = settledBefore
	if f.sweepErr != nil {
		return sqlitestore.ProviderArchiveSweep{}, f.sweepErr
	}
	return sqlitestore.ProviderArchiveSweep{Deleted: 1, Done: f.sweeps >= f.batches}, nil
}

func (f *fakeArchiveStore) ReclaimFreePages(context.Context, int64) (int64, error) {
	f.reclaims++
	return f.free[f.reclaims], nil
}

func (f *fakeArchiveStore) FreelistCount(context.Context) (int64, error) {
	f.freeReads++
	return f.free[0], nil
}

func TestProviderArchiveSweepRunsBatchesThenReclaimsSpace(t *testing.T) {
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	store := &fakeArchiveStore{batches: 3, free: []int64{9000, 7000, 4000, 4000}}
	runProviderArchiveSweep(context.Background(), store, func() time.Time { return now }, 0, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if store.sweeps != 3 {
		t.Fatalf("sweeps = %d, want every batch until done", store.sweeps)
	}
	if want := now.Add(-providerArchiveSettleAge); !store.cutoff.Equal(want) {
		t.Fatalf("cutoff = %s, want %s", store.cutoff, want)
	}
	if store.reclaims != 3 {
		t.Fatalf("reclaims = %d, want to stop once a step frees nothing", store.reclaims)
	}
}

func TestProviderArchiveSweepFailureSkipsVacuum(t *testing.T) {
	store := &fakeArchiveStore{batches: 3, sweepErr: errors.New("busy"), free: []int64{9000}}
	runProviderArchiveSweep(context.Background(), store, time.Now, 0, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if store.sweeps != 1 || store.freeReads != 0 {
		t.Fatalf("sweeps = %d, free reads = %d; want one failed sweep and no vacuum", store.sweeps, store.freeReads)
	}
}
