// Package automations owns the cadence for durable automation scheduling.
// Recurrence, claiming, and dispatch decisions remain in the service.
package automations

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe"
)

// DefaultTickInterval is the scheduler polling cadence used when Config.Tick is unset.
const DefaultTickInterval = 15 * time.Second

// Poller advances durable automation scheduling at a point in time. wait
// blocks until the launches that pass started have settled.
type Poller interface {
	StartTick(context.Context, time.Time) (wait func() error, err error)
}

// Config controls the automation observer's cadence, clock, and logging.
type Config struct {
	Tick    time.Duration
	Clock   func() time.Time
	Logger  *slog.Logger
	Trigger <-chan struct{}
}

// Observer periodically asks the automation scheduler to process due work.
type Observer struct {
	poller  Poller
	tick    time.Duration
	clock   func() time.Time
	logger  *slog.Logger
	trigger <-chan struct{}

	launches sync.WaitGroup
}

// New constructs an automation observer with defaults for omitted configuration.
func New(poller Poller, cfg Config) *Observer {
	o := &Observer{poller: poller, tick: cfg.Tick, clock: cfg.Clock, logger: cfg.Logger, trigger: cfg.Trigger}
	if o.tick <= 0 {
		o.tick = DefaultTickInterval
	}
	if o.clock == nil {
		o.clock = time.Now
	}
	if o.logger == nil {
		o.logger = slog.Default()
	}
	return o
}

// Start runs the polling loop until ctx is canceled. The returned channel
// closes once the loop and every launch it started have finished.
func (o *Observer) Start(ctx context.Context) <-chan struct{} {
	loop := observe.StartTriggeredPollLoop(ctx, o.tick, o.trigger, o.Poll, o.logger, "automations")
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-loop
		o.launches.Wait()
	}()
	return done
}

// Poll processes automation work due at the observer's current time. It does
// not wait for launches, so a slow one never delays the next poll.
func (o *Observer) Poll(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if o.poller == nil {
		return nil
	}
	wait, err := o.poller.StartTick(ctx, o.clock().UTC())
	o.launches.Go(func() {
		if err := wait(); err != nil && !errors.Is(err, context.Canceled) {
			o.logger.Error("automations: launch failed", "err", err)
		}
	})
	return err
}
