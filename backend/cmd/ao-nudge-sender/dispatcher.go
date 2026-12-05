package main

import (
	"context"
	"errors"
	"log/slog"
	"time"
)

const maxAttempts = 5

// Dispatcher pushes due nudges. Each nudge is pushed at most once; a transient
// failure retries with backoff, up to maxAttempts.
type Dispatcher struct {
	Store  *Store
	Pusher Pusher
	Now    func() time.Time
	Logger *slog.Logger
}

func (d *Dispatcher) Run(ctx context.Context, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		d.Tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (d *Dispatcher) Tick(ctx context.Context) {
	due, err := d.Store.Due(ctx, d.Now(), 200)
	if err != nil {
		d.Logger.Error("read due nudges", "error", err)
		return
	}
	for _, n := range due {
		// An earlier push in this batch can take a while; skip a nudge canceled meanwhile.
		if pending, err := d.Store.Pending(ctx, n); err != nil || !pending {
			continue
		}
		err := d.Pusher.Push(ctx, n)
		var permanent PermanentError
		switch {
		case err == nil:
			d.Logger.Info("nudge sent", "install", n.InstallID)
			_ = d.Store.Done(ctx, n)
		case errors.As(err, &permanent) || n.Attempts+1 >= maxAttempts:
			d.Logger.Warn("nudge dropped", "install", n.InstallID, "error", err)
			_ = d.Store.Done(ctx, n)
		default:
			backoff := time.Duration(1<<n.Attempts) * time.Minute
			d.Logger.Warn("nudge retry", "install", n.InstallID, "error", err, "in", backoff)
			_ = d.Store.Retry(ctx, n, d.Now().Add(backoff))
		}
	}
}
