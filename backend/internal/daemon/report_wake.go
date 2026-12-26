package daemon

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// orchestratorWakeRetry is how long after one wake attempt AO waits before
// trying to wake the same orchestrator again for its reports.
const orchestratorWakeRetry = 5 * time.Minute

// orchestratorWakeTimeout bounds one wake. A wake takes seconds once the
// daemon is up, but the coordinator delivers as soon as it starts, and a wake
// begun during startup waits for it: one took 3 minutes.
const orchestratorWakeTimeout = 10 * time.Minute

// orchestratorWaker starts the chat of an orchestrator that reports found
// with no running agent, the way a person resuming it would. It runs in the
// background because the report coordinator holds its lock while it delivers,
// and a person's message to any orchestrator waits on that lock. One attempt
// per session per orchestratorWakeRetry, so a session that cannot start is
// not restarted every retry.
type orchestratorWaker struct {
	wake  func(context.Context, domain.SessionID) error
	now   func() time.Time
	mu    sync.Mutex
	tried map[domain.SessionID]time.Time
}

func newOrchestratorWaker(sessions any) *orchestratorWaker {
	waker, ok := sessions.(interface {
		WakeHibernatedChat(context.Context, domain.SessionID) error
	})
	if !ok {
		return nil
	}
	return &orchestratorWaker{wake: waker.WakeHibernatedChat, now: time.Now}
}

// start begins waking id unless an attempt started within
// orchestratorWakeRetry; false when it did not start one.
func (w *orchestratorWaker) start(id domain.SessionID) bool {
	w.mu.Lock()
	if last, ok := w.tried[id]; ok && w.now().Sub(last) < orchestratorWakeRetry {
		w.mu.Unlock()
		return false
	}
	if w.tried == nil {
		w.tried = map[domain.SessionID]time.Time{}
	}
	w.tried[id] = w.now()
	w.mu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), orchestratorWakeTimeout)
		defer cancel()
		if err := w.wake(ctx, id); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				// The resume may still finish on its own; the reports are retried either way.
				slog.Default().Info("reports: orchestrator still waking; its reports stay pending and are retried", "session", id, "waited", orchestratorWakeTimeout)
				return
			}
			slog.Default().Warn("reports: could not wake the orchestrator to deliver its reports; they stay pending", "session", id, "err", err)
			return
		}
		slog.Default().Info("reports: woke the orchestrator to deliver its reports", "session", id)
	}()
	return true
}
