// Package artifacts polls sessions for artifact files written outside the SCM
// observation path (there is no filesystem watcher on a session's artifact
// directory), reconciles each one's persisted OutputType accordingly, and
// captures new versions of its artifact files.
package artifacts

import (
	"context"
	"log/slog"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe"
)

// DefaultTickInterval is the artifact reconciliation cadence.
const DefaultTickInterval = 30 * time.Second

// Config controls artifact-output reconciliation polling.
type Config struct {
	Tick       time.Duration
	StartDelay time.Duration
	Logger     *slog.Logger
}

type sessionSource interface {
	ListLiveSessions(ctx context.Context) ([]domain.SessionRecord, error)
}

type outputTypeSink interface {
	ReconcileSessionOutputType(ctx context.Context, id domain.SessionID) error
}

type versionSink interface {
	CaptureSession(ctx context.Context, sess domain.SessionRecord) error
}

// Observer periodically rescans each live session's artifact directory,
// persists a resulting OutputType change through the sink, and hands the
// session to the version sink.
type Observer struct {
	sessions   sessionSource
	sink       outputTypeSink
	versions   versionSink
	tick       time.Duration
	startDelay time.Duration
	logger     *slog.Logger
}

// New builds an artifact-output observer. A nil versions sink captures no
// versions.
func New(sessions sessionSource, sink outputTypeSink, versions versionSink, cfg Config) *Observer {
	o := &Observer{
		sessions:   sessions,
		sink:       sink,
		versions:   versions,
		tick:       cfg.Tick,
		startDelay: cfg.StartDelay,
		logger:     cfg.Logger,
	}
	if o.tick <= 0 {
		o.tick = DefaultTickInterval
	}
	if o.logger == nil {
		o.logger = slog.Default()
	}
	return o
}

// Start runs polling until the context is canceled.
func (o *Observer) Start(ctx context.Context) <-chan struct{} {
	return observe.StartStaggeredPollLoop(ctx, o.tick, o.startDelay, o.Poll, o.logger, "artifact output observer")
}

// Poll reconciles every non-terminated session so a session whose agent
// writes an artifact file gets its OutputType (and therefore its Kanban
// column) updated, and one whose last artifact was deleted drops back. PR
// observation and claim only reconcile the PR side of OutputType, so this
// poll is what notices artifact additions and removals. Version capture runs
// after the reconcile, outside the lifecycle reconcile lock.
func (o *Observer) Poll(ctx context.Context) error {
	// The poll's reads are not cancellable: a cancellable context makes the
	// SQLite driver and database/sql each start a watcher goroutine for every
	// query, and a poll reads for every session. The loop still stops between
	// sessions once ctx is cancelled; one in-flight session simply finishes.
	readCtx := context.WithoutCancel(ctx)
	sessions, err := o.sessions.ListLiveSessions(readCtx)
	if err != nil {
		return err
	}
	for _, sess := range sessions {
		if err := ctx.Err(); err != nil {
			return err
		}
		if sess.IsTerminated {
			continue
		}
		if err := o.sink.ReconcileSessionOutputType(readCtx, sess.ID); err != nil {
			o.logger.Debug("artifact output observer: reconcile failed", "session", sess.ID, "err", err)
		}
		if o.versions == nil {
			continue
		}
		if err := o.versions.CaptureSession(readCtx, sess); err != nil {
			o.logger.Debug("artifact output observer: version capture failed", "session", sess.ID, "err", err)
		}
	}
	return nil
}
