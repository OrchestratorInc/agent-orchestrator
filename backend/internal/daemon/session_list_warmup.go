package daemon

import (
	"cmp"
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
)

// sessionListWarmupTimeout bounds the warm-up. It only helps the first list,
// so one that runs long has nothing left to win.
const sessionListWarmupTimeout = 10 * time.Second

// warmSessionListReads runs the reads behind GET /api/v1/sessions once while
// the rest of the daemon boots. The desktop asks for that list the moment the
// daemon listens and shows its first usable frame only after it answers. On a
// large database that first answer is almost all cold page reads scattered
// across the file (about 0.9 s against 0.1 s warm), so reading the same pages
// now, during the half second of boot, moves that wait off the launch.
//
// The caller waits for the store reads before closing the store. Reads only:
// results are discarded, and the artifact folders are only listed
// (sessionartifacts.Observe), never versioned, so nothing the list would record
// is recorded here.
func warmSessionListReads(ctx context.Context, store *sqlite.Store, dataDir string, log *slog.Logger) {
	start := time.Now()
	recs, err := store.ListAllSessions(ctx)
	if err != nil || len(recs) == 0 {
		return
	}
	ids := make([]domain.SessionID, len(recs))
	for i, rec := range recs {
		ids[i] = rec.ID
	}
	var wg sync.WaitGroup
	run := func(read func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			read()
		}()
	}
	run(func() { _, _ = store.ListPRFactsForSessions(ctx, ids) })
	run(func() { _, _ = store.ListCurrentHeadReviewRunsForSessions(ctx, ids) })
	run(func() { _, _ = store.ListInterruptedSessions(ctx, ids) })
	run(func() { _, _ = store.ListFailedLatestTurns(ctx, ids) })
	run(func() { _, _ = store.ListSessionsAwaitingUser(ctx, ids) })
	run(func() { _, _ = store.ListSessionCleanupFactsForSessions(ctx, ids) })
	run(func() { _, _ = store.SessionLatestMessages(ctx, ids) })
	run(func() { _, _ = store.SessionReadStates(ctx, ids) })
	run(func() {
		rows, err := store.ListSessionArtifactsForSessions(ctx, ids)
		if err != nil {
			return
		}
		// The folder walk never touches the store, so it is not joined: a
		// stalled filesystem call cannot hold up shutdown. It stops at the
		// next folder once ctx ends.
		go func() {
			for _, rec := range recs {
				if ctx.Err() != nil {
					return
				}
				dir := cmp.Or(rec.Metadata.ArtifactDir, sessionartifacts.Dir(dataDir, rec.ID))
				_, _ = sessionartifacts.Observe(ctx, dir, sessionartifacts.RegisteredPaths(rows[rec.ID]))
			}
		}()
	})
	wg.Wait()
	log.Debug("session list reads warmed", "sessions", len(ids), "duration_ms", time.Since(start).Milliseconds(), "cancelled", ctx.Err() != nil)
}
