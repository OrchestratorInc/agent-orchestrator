package session

import (
	"context"
	"fmt"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// workerAdmission tracks the capped worker spawns being created now. Until a
// spawn's row is in the session store nothing else counts it, so without a
// reservation two spawns could both see the last free slot; once the row is
// there the reservation names it, so the spawn is counted once.
type workerAdmission struct {
	mu       sync.Mutex
	inFlight map[*workerReservation]struct{}
}

// workerReservation is one admitted spawn. id is its session once the seed row
// is written.
type workerReservation struct {
	id domain.SessionID
}

// admitWorker reserves one of this machine's maxLive worker slots until the
// returned release runs. A spawn that is not a worker, or sets no cap, is
// admitted without a reservation. The returned context carries the hook that
// names the reservation's session; Spawn must pass it on to the manager.
// Spawn calls this after a committed client request has been replayed, so a
// retry of a spawn that already happened gets its session back rather than a
// refusal from the slot it now occupies.
func (s *Service) admitWorker(ctx context.Context, kind domain.SessionKind, maxLive int) (context.Context, func(), error) {
	if maxLive <= 0 || kind != domain.KindWorker {
		return ctx, func() {}, nil
	}
	a := &s.workerAdmission
	a.mu.Lock()
	defer a.mu.Unlock()
	recs, err := s.listRecords(ctx, "")
	if err != nil {
		return ctx, nil, err
	}
	active := true
	live := ListFilter{Active: &active, Kind: domain.KindWorker}
	running := map[domain.SessionID]bool{}
	for _, rec := range recs {
		if !rec.IsTerminated && matchesSessionFilter(rec, live) {
			running[rec.ID] = true
		}
	}
	occupied := len(running)
	for r := range a.inFlight {
		if r.id == "" || !running[r.id] {
			occupied++
		}
	}
	if occupied >= maxLive {
		return ctx, nil, apierr.Conflict("WORKER_HOST_FULL", fmt.Sprintf("this machine already runs %d of its %d workers", occupied, maxLive), nil)
	}
	if a.inFlight == nil {
		a.inFlight = map[*workerReservation]struct{}{}
	}
	r := &workerReservation{}
	a.inFlight[r] = struct{}{}
	named := sessionmanager.WithSeedCreated(ctx, func(id domain.SessionID) {
		a.mu.Lock()
		r.id = id
		a.mu.Unlock()
	})
	return named, func() {
		a.mu.Lock()
		delete(a.inFlight, r)
		a.mu.Unlock()
	}, nil
}
