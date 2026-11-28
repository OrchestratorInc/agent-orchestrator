package agenttools

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

const (
	// maxWait keeps one tool call under the time MCP clients usually allow.
	maxWait = 50 * time.Second
	// maxEvents bounds the events one call returns.
	maxEvents = 50
	// eventsBatch is how many change-log rows one read scans.
	eventsBatch = 500
)

// pollInterval re-reads the change log even with no live wake-up, in case a
// live event was dropped. A var so tests need not wait it out.
var pollInterval = 2 * time.Second

var errEventsUnavailable = errors.New("events are unavailable on this daemon")

type eventFilter struct {
	sessions []string
	projects []string
	types    []string
}

func (f eventFilter) match(e cdc.Event) bool {
	return (len(f.sessions) == 0 || slices.Contains(f.sessions, e.SessionID)) &&
		(len(f.projects) == 0 || slices.Contains(f.projects, e.ProjectID)) &&
		(len(f.types) == 0 || slices.Contains(f.types, string(e.Type)))
}

type eventView struct {
	Seq       int64     `json:"seq"`
	Type      string    `json:"type"`
	Project   string    `json:"project,omitempty"`
	Session   string    `json:"session,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// waitEvents returns the events after cursor that match f, waiting up to
// wait for the first one. It returns the cursor to continue from: past
// every event it scanned, matching or not.
func (t *toolset) waitEvents(ctx context.Context, cursor int64, f eventFilter, wait time.Duration) ([]eventView, int64, error) {
	if t.deps.Changes == nil || t.deps.Live == nil {
		return nil, cursor, errEventsUnavailable
	}
	wake := make(chan struct{}, 1)
	unsubscribe := t.deps.Live.Subscribe(func(cdc.Event) {
		select {
		case wake <- struct{}{}:
		default:
		}
	})
	defer unsubscribe()
	until := time.Now().Add(wait)
	deadline := time.NewTimer(wait)
	defer deadline.Stop()
	poll := time.NewTicker(pollInterval)
	defer poll.Stop()
	for {
		found, next, err := t.scanEvents(ctx, cursor, f, until)
		if err != nil {
			return nil, cursor, err
		}
		cursor = next
		if len(found) > 0 || !time.Now().Before(until) {
			return found, cursor, nil
		}
		select {
		case <-ctx.Done():
			return nil, cursor, ctx.Err()
		case <-deadline.C:
			return nil, cursor, nil
		case <-wake:
		case <-poll.C:
		}
	}
}

// scanEvents reads the change log after cursor and returns the matches, up to
// maxEvents, with the cursor past the last row it consumed. It stops between
// batches once until passes, so a long backlog cannot outlast the wait; the
// returned cursor lets the caller continue from there.
func (t *toolset) scanEvents(ctx context.Context, cursor int64, f eventFilter, until time.Time) ([]eventView, int64, error) {
	var found []eventView
	for {
		batch, err := t.deps.Changes.EventsAfter(ctx, cursor, eventsBatch)
		if err != nil {
			return nil, cursor, err
		}
		for _, e := range batch {
			if f.match(e) {
				found = append(found, eventView{Seq: e.Seq, Type: string(e.Type), Project: e.ProjectID, Session: e.SessionID, CreatedAt: e.CreatedAt})
			}
			cursor = e.Seq
			if len(found) == maxEvents {
				return found, cursor, nil
			}
		}
		if len(batch) < eventsBatch || !time.Now().Before(until) {
			return found, cursor, nil
		}
	}
}

func (t *toolset) latestSeq(ctx context.Context) (int64, error) {
	if t.deps.Changes == nil {
		return 0, errEventsUnavailable
	}
	return t.deps.Changes.LatestSeq(ctx)
}

func (t *toolset) waitForEvent(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		After    *int64   `json:"after"`
		Sessions []string `json:"sessions"`
		Projects []string `json:"projects"`
		Types    []string `json:"types"`
		TimeoutS *int     `json:"timeout_s"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	wait := 30 * time.Second
	if args.TimeoutS != nil {
		if *args.TimeoutS < 0 || *args.TimeoutS > int(maxWait/time.Second) {
			return mcprpc.ErrorResult("timeout_s must be between 0 and 50")
		}
		wait = time.Duration(*args.TimeoutS) * time.Second
	}
	var cursor int64
	if args.After != nil {
		if *args.After < 0 {
			return mcprpc.ErrorResult("after must be 0 or more")
		}
		cursor = *args.After
	} else {
		latest, err := t.latestSeq(ctx)
		if err != nil {
			return failure(err)
		}
		cursor = latest
	}
	events, next, err := t.waitEvents(ctx, cursor, eventFilter{sessions: args.Sessions, projects: args.Projects, types: args.Types}, wait)
	if err != nil {
		return failure(err)
	}
	if events == nil {
		events = []eventView{}
	}
	return result(map[string]any{
		"host": host, "events": events, "cursor": next, "timedOut": len(events) == 0,
		"hint": "pass cursor as after to continue; call session_get for a session's current state",
	})
}
