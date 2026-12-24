package acp

import (
	"context"
	"sync"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// ProbeSettle bounds how long a discovery probe keeps listening after
// session/new for config_option_update notifications. Some agents (OpenCode 2)
// answer session/new before their plugins have loaded and announce the final
// catalog in a later update. The probe returns once Quiet passes without an
// update for its session, and never later than Deadline after session/new. A
// zero Deadline returns the session/new catalog without waiting.
type ProbeSettle struct {
	Quiet    time.Duration
	Deadline time.Duration
	started  func()
}

// probeConfigRecorder keeps the latest complete config-option catalog each
// session announced while a discovery probe is open. Updates can arrive before
// session/new's response names the probe session, so they are keyed by id and
// read once the id is known.
type probeConfigRecorder struct {
	mu      sync.Mutex
	latest  map[string][]acpsdk.SessionConfigOption
	updates map[string]int
	changed chan struct{}
}

func newProbeConfigRecorder() *probeConfigRecorder {
	return &probeConfigRecorder{
		latest:  map[string][]acpsdk.SessionConfigOption{},
		updates: map[string]int{},
		changed: make(chan struct{}, 1),
	}
}

// record stores an update's catalog. ACP config-option updates replace the
// whole catalog, so the latest one wins.
func (r *probeConfigRecorder) record(sessionID string, options []acpsdk.SessionConfigOption) {
	r.mu.Lock()
	r.latest[sessionID] = options
	r.updates[sessionID]++
	r.mu.Unlock()
	select {
	case r.changed <- struct{}{}:
	default:
	}
}

func (r *probeConfigRecorder) snapshot(sessionID string) ([]acpsdk.SessionConfigOption, int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.latest[sessionID], r.updates[sessionID]
}

// settle waits for sessionID's catalog to go quiet, then returns its latest
// update, or ok=false when the session sent none. Updates for other sessions
// do not extend the wait.
func (r *probeConfigRecorder) settle(ctx context.Context, sessionID string, settle ProbeSettle) (options []acpsdk.SessionConfigOption, ok bool, err error) {
	if settle.Deadline > 0 {
		deadline := time.NewTimer(settle.Deadline)
		defer deadline.Stop()
		quiet := time.NewTimer(min(settle.Quiet, settle.Deadline))
		defer quiet.Stop()
		_, seen := r.snapshot(sessionID)
		if settle.started != nil {
			settle.started()
		}
	wait:
		for {
			quietEnded := false
			select {
			case <-ctx.Done():
				return nil, false, ctx.Err()
			case <-deadline.C:
				break wait
			case <-quiet.C:
				quietEnded = true
			case <-r.changed:
			}
			if _, count := r.snapshot(sessionID); count != seen {
				seen = count
				quiet.Reset(settle.Quiet)
			} else if quietEnded {
				break wait
			}
		}
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
	}
	options, count := r.snapshot(sessionID)
	return options, count > 0, nil
}

// observeProbeConfigUpdate hands a config-option update to an open discovery
// probe instead of the conversation's own catalog. It reports whether the
// update was consumed.
func (c *conversation) observeProbeConfigUpdate(params acpsdk.SessionNotification) bool {
	if params.Update.ConfigOptionUpdate == nil {
		return false
	}
	c.mu.Lock()
	recorder := c.probeConfig
	c.mu.Unlock()
	if recorder == nil {
		return false
	}
	recorder.record(string(params.SessionId), params.Update.ConfigOptionUpdate.ConfigOptions)
	return true
}

func (c *conversation) listenForProbeConfigUpdates(recorder *probeConfigRecorder) {
	c.mu.Lock()
	c.probeConfig = recorder
	c.mu.Unlock()
}
