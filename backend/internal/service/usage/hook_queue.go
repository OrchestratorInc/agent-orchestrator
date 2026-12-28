package usage

import (
	"context"
	"log/slog"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// HookQueue records hook usage signals in arrival order without holding the
// hook's HTTP request. A usage scan can hold the collector for seconds, and the
// agent waits for each hook before its next prompt or tool call.
type HookQueue struct {
	next    hookRecorder
	signals chan queuedHookSignal
	stopped chan struct{}
	log     *slog.Logger
}

type hookRecorder interface {
	RecordHook(ctx context.Context, id domain.SessionID, signal HookSignal) error
	FinalizeSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string, expectedSessionRevision int64) error
	ReactivateSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string) error
}

type disposableHookRetainer interface {
	RetainDisposableHook(ctx context.Context, id domain.SessionID, signal HookSignal) error
}

type queuedHookSignal struct {
	id     domain.SessionID
	signal HookSignal
	// flushed marks a flush point: Run closes it instead of recording.
	flushed chan struct{}
	// reactivate makes Run call ReactivateSession for launchID instead.
	reactivate bool
	launchID   string
}

const hookQueueSize = 1024

// NewHookQueue returns a queue in front of next. Run must be started for
// queued signals to be recorded.
func NewHookQueue(next hookRecorder, log *slog.Logger) *HookQueue {
	if log == nil {
		log = slog.Default()
	}
	return &HookQueue{
		next:    next,
		signals: make(chan queuedHookSignal, hookQueueSize),
		stopped: make(chan struct{}),
		log:     log,
	}
}

// RecordHook queues the signal. A full queue makes the caller wait for space
// rather than record out of order.
func (q *HookQueue) RecordHook(ctx context.Context, id domain.SessionID, signal HookSignal) error {
	if retainer, ok := q.next.(disposableHookRetainer); ok &&
		signal.Event != BackgroundTaskEvent &&
		!finalizingEvent(signal.Event) &&
		(signal.Event == "session-start" || strings.TrimSpace(signal.TranscriptPath) != "") {
		if err := retainer.RetainDisposableHook(ctx, id, signal); err != nil {
			if errors.Is(err, ErrUsageSessionNotFound) {
				return err
			}
			return errors.Errorf("%w: %w", ErrDisposableRetentionFailed, err)
		}
	}
	select {
	case q.signals <- queuedHookSignal{id: id, signal: signal}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// FinalizeSession records every signal queued before it, then finalizes. The
// collector drops signals for a terminated session, so a session terminated
// while its signals wait behind a usage scan would otherwise lose its usage.
func (q *HookQueue) FinalizeSession(
	ctx context.Context,
	id domain.SessionID,
	expectedRuntimeLaunchID string,
	expectedSessionRevision int64,
) error {
	flushed := make(chan struct{})
	select {
	case q.signals <- queuedHookSignal{flushed: flushed}:
		select {
		case <-flushed:
		case <-q.stopped:
		case <-ctx.Done():
			return ctx.Err()
		}
	case <-q.stopped:
	case <-ctx.Done():
		return ctx.Err()
	}
	return q.next.FinalizeSession(ctx, id, expectedRuntimeLaunchID, expectedSessionRevision)
}

// ReactivateSession queues the reactivation, so an agent's launch commit does
// not wait behind a usage scan while it holds the project's workspace gate.
func (q *HookQueue) ReactivateSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string) error {
	select {
	case q.signals <- queuedHookSignal{id: id, reactivate: true, launchID: expectedRuntimeLaunchID}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Run records queued signals one at a time until ctx is done.
func (q *HookQueue) Run(ctx context.Context) {
	defer close(q.stopped)
	for {
		select {
		case <-ctx.Done():
			return
		case item := <-q.signals:
			if item.flushed != nil {
				close(item.flushed)
				continue
			}
			var err error
			if item.reactivate {
				err = q.next.ReactivateSession(ctx, item.id, item.launchID)
			} else {
				err = q.next.RecordHook(ctx, item.id, item.signal)
			}
			if err != nil && ctx.Err() == nil && !errors.Is(err, ErrUsageSessionNotFound) {
				q.log.Warn("usage hook processing failed", "session", item.id, "event", item.signal.Event, "err", err)
			}
		}
	}
}
