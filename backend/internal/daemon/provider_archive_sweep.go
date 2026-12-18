package daemon

import (
	"context"
	"log/slog"
	"time"

	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

const (
	providerArchiveSweepTick  = 30 * time.Minute
	providerArchiveSettleAge  = 24 * time.Hour
	providerArchiveBatchPause = 20 * time.Millisecond
	providerArchiveVacuumStep = int64(256)
)

type providerArchiveStore interface {
	SweepProviderArchive(ctx context.Context, settledBefore time.Time) (sqlitestore.ProviderArchiveSweep, error)
	ReclaimFreePages(ctx context.Context, pages int64) (int64, error)
	FreelistCount(ctx context.Context) (int64, error)
}

func runProviderArchiveSweep(ctx context.Context, store providerArchiveStore, now func() time.Time, pause time.Duration, log *slog.Logger) {
	var scanned, deleted int64
	settledBefore := now().Add(-providerArchiveSettleAge)
	for ctx.Err() == nil {
		batch, err := store.SweepProviderArchive(ctx, settledBefore)
		if err != nil {
			if ctx.Err() == nil {
				log.Warn("provider archive sweep failed", "err", err)
			}
			return
		}
		scanned += batch.Scanned
		deleted += batch.Deleted
		if batch.Done {
			break
		}
		sleepCtx(ctx, pause)
	}
	if deleted > 0 {
		log.Info("provider archive compacted", "scanned", scanned, "deleted", deleted)
	}
	free, err := store.FreelistCount(ctx)
	for err == nil && free >= providerArchiveVacuumStep && ctx.Err() == nil {
		var remaining int64
		remaining, err = store.ReclaimFreePages(ctx, providerArchiveVacuumStep)
		if err != nil || remaining >= free {
			break
		}
		free = remaining
		sleepCtx(ctx, pause)
	}
	if err != nil && ctx.Err() == nil {
		log.Warn("provider archive vacuum failed", "err", err)
	}
}

func sleepCtx(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
