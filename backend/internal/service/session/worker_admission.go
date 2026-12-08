package session

import (
	"context"
	"fmt"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// workerAdmission counts the capped worker spawns being created now. They are
// not yet in the session store, so without this two spawns could both see the
// last free slot.
type workerAdmission struct {
	mu       sync.Mutex
	inFlight int
}

// admitWorker reserves one of this machine's maxLive worker slots until the
// returned release runs. A spawn that is not a worker, or sets no cap, is
// admitted without a reservation. Spawn calls it after a committed client
// request has been replayed, so a retry of a spawn that already happened gets
// its session back rather than a refusal from the slot it now occupies.
func (s *Service) admitWorker(ctx context.Context, kind domain.SessionKind, maxLive int) (func(), error) {
	if maxLive <= 0 || kind != domain.KindWorker {
		return func() {}, nil
	}
	a := &s.workerAdmission
	a.mu.Lock()
	defer a.mu.Unlock()
	recs, err := s.listRecords(ctx, "")
	if err != nil {
		return nil, err
	}
	active := true
	live := ListFilter{Active: &active, Kind: domain.KindWorker}
	running := 0
	for _, rec := range recs {
		if !rec.IsTerminated && matchesSessionFilter(rec, live) {
			running++
		}
	}
	if running+a.inFlight >= maxLive {
		return nil, apierr.Conflict("WORKER_HOST_FULL", fmt.Sprintf("this machine already runs %d of its %d workers", running+a.inFlight, maxLive), nil)
	}
	a.inFlight++
	return func() {
		a.mu.Lock()
		a.inFlight--
		a.mu.Unlock()
	}, nil
}
