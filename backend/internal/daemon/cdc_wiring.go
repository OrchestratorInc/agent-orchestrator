package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// cdcPipeline owns the running CDC poller and live-event broadcaster. The DB
// triggers write change_log; the poller tails it and fans each new event out to
// live transports such as terminal session-state subscriptions. Durable catch-up
// is a client concern; the poller only pushes live events and re-seeks to head
// on restart.
type cdcPipeline struct {
	Broadcaster   *cdc.Broadcaster
	done          <-chan struct{}
	retentionDone <-chan struct{}
}

// startCDC seeks the poller to the current head and starts its loop. It stops
// when ctx is cancelled; Stop waits for it to drain.
func startCDC(ctx context.Context, store *sqlite.Store, logger *slog.Logger) (*cdcPipeline, error) {
	bcast := cdc.NewBroadcaster()
	poller := cdc.NewPoller(store, bcast, cdc.PollerConfig{Logger: logger, Wake: store.WriteReleased()})
	if err := poller.SeekToHead(ctx); err != nil {
		return nil, err
	}
	janitor := cdc.NewRetentionJanitor(store, cdc.RetentionConfig{Logger: logger})
	return &cdcPipeline{
		Broadcaster:   bcast,
		done:          poller.Start(ctx),
		retentionDone: janitor.Start(ctx),
	}, nil
}

// Stop waits for the poller goroutine to exit (the caller must have cancelled the
// ctx passed to startCDC).
func (p *cdcPipeline) Stop() error {
	<-p.done
	if p.retentionDone != nil {
		<-p.retentionDone
	}
	return nil
}

func (p *cdcPipeline) sessionChanges() <-chan struct{} {
	return p.subscribeSessionChanges(nil)
}

func (p *cdcPipeline) previewChanges() <-chan struct{} {
	return p.subscribeSessionChanges(conversationOnly)
}

func conversationOnly(payload json.RawMessage) bool {
	var update struct {
		ID             string `json:"id"`
		SessionID      string `json:"sessionId"`
		ReviewID       string `json:"reviewId"`
		ConversationID string `json:"conversationId"`
		Activity       string `json:"activity"`
		IsTerminated   bool   `json:"isTerminated"`
	}
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	return decoder.Decode(&update) == nil && decoder.InputOffset() == int64(len(payload)) && update.ConversationID != ""
}

func (p *cdcPipeline) subscribeSessionChanges(skipUpdate func(json.RawMessage) bool) <-chan struct{} {
	signal := make(chan struct{}, 1)
	p.Broadcaster.Subscribe(func(e cdc.Event) {
		if e.Type != cdc.EventSessionCreated && e.Type != cdc.EventSessionUpdated {
			return
		}
		if e.Type == cdc.EventSessionUpdated && skipUpdate != nil && skipUpdate(e.Payload) {
			return
		}
		select {
		case signal <- struct{}{}:
		default:
		}
	})
	return signal
}
