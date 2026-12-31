package daemon

import (
	"context"
	"log/slog"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
)

const (
	providerEventRetention      = 7 * 24 * time.Hour
	providerEventRetentionTick  = time.Hour
	providerEventRetentionDelay = time.Minute
	providerEventPruneWindow    = 50
	storageMaintenanceRestRatio = 9
	reclaimPagesPerStep         = 32
	providerEventRewalkPasses   = 24
)

func runProviderEventRetention(ctx context.Context, bootDone <-chan struct{}, store *sqlite.Store, log *slog.Logger) {
	select {
	case <-bootDone:
	case <-ctx.Done():
		return
	}
	if !waitStorageMaintenance(ctx, providerEventRetentionDelay) {
		return
	}
	var cursor int64
	ticker := time.NewTicker(providerEventRetentionTick)
	defer ticker.Stop()
	for pass := 0; ; pass++ {
		if pass%providerEventRewalkPasses == 0 {
			cursor = 0
		}
		cursor = pruneProviderEvents(ctx, store, cursor, time.Now().Add(-providerEventRetention), log)
		reclaimFreePages(ctx, store, log)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func pruneProviderEvents(ctx context.Context, store *sqlite.Store, cursor int64, before time.Time, log *slog.Logger) int64 {
	var deleted int64
	for {
		started := time.Now()
		next, n, err := store.PruneProviderEvents(ctx, cursor, before, providerEventPruneWindow)
		if err != nil {
			if ctx.Err() == nil {
				log.Warn("prune provider events failed", "err", err)
			}
			break
		}
		if next == cursor {
			break
		}
		cursor, deleted = next, deleted+n
		if !restAfterStorageMaintenance(ctx, started) {
			break
		}
	}
	if deleted > 0 {
		log.Info("pruned provider events", "rows", deleted, "through_id", cursor)
	}
	return cursor
}

func reclaimFreePages(ctx context.Context, store *sqlite.Store, log *slog.Logger) {
	free, err := store.FreelistCount(ctx)
	for err == nil && free >= reclaimPagesPerStep {
		started := time.Now()
		if err = store.IncrementalVacuum(ctx, reclaimPagesPerStep); err != nil {
			break
		}
		var left int64
		if left, err = store.FreelistCount(ctx); err != nil || left >= free {
			break
		}
		free = left
		if !restAfterStorageMaintenance(ctx, started) {
			break
		}
	}
	if err != nil && ctx.Err() == nil {
		log.Warn("reclaim free pages failed", "err", err)
	}
}

func restAfterStorageMaintenance(ctx context.Context, started time.Time) bool {
	return waitStorageMaintenance(ctx, storageMaintenanceRestRatio*time.Since(started))
}

func waitStorageMaintenance(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}
