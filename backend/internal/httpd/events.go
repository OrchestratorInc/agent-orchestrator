package httpd

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/prpreview"
)

const (
	eventsReplayBatch = 512
	eventsLiveBuffer  = 1024
	eventAfterHeader  = "X-AO-Event-After"
)

var chatDeltaPayloadMarker = []byte(`"chatDelta"`)

type taskSubscription func() (<-chan domain.SessionID, func())
type prChangeSubscription func() (<-chan prpreview.Preview, func())
type chatDeltaSubscription func() (<-chan domain.ChatDeltaEvent, func())

type cdcSubscriber interface {
	Subscribe(func(cdc.Event)) (unsubscribe func())
}

// EventsController owns the client-facing CDC stream. Durable replay comes from
// change_log through Source; Broadcaster remains a live-only pub/sub seam.
type EventsController struct {
	Source      cdc.Source
	Live        cdcSubscriber
	TaskChanges taskSubscription
	PRChanges   prChangeSubscription
	// ChatPages reads conversation pages for streams that ask for chat rows.
	// Nil leaves rows off: no stream is told it can have them.
	ChatPages chatPageReader
	// CredentialRevoked reports whether the credential a stream opened with has
	// since been revoked. A stream that pushes chat rows reads transcripts long
	// after it was authenticated, so it asks before each read and ends once the
	// answer is yes. Nil never revokes.
	CredentialRevoked func(requestscope.Credential) bool
	ChatDeltas        chatDeltaSubscription
}

// Register mounts the CDC SSE stream route.
func (c *EventsController) Register(r chi.Router) {
	r.Get("/events", c.stream)
}

// eventsHeartbeatInterval paces the idle comment frame. Short enough that a
// buffering intermediary forwards a real event promptly, long enough to be
// negligible on a metered connection. A var so tests need not wait it out.
var eventsHeartbeatInterval = 10 * time.Second

func (c *EventsController) stream(w http.ResponseWriter, r *http.Request) {
	if c.Source == nil || c.Live == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/events")
		return
	}

	after, err := parseEventsAfter(r)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_AFTER",
			"after must be a non-negative integer or latest", nil)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "SSE_UNSUPPORTED",
			"Streaming is not supported by this server", nil)
		return
	}

	var chatDeltas <-chan domain.ChatDeltaEvent
	if c.ChatDeltas != nil && r.URL.Query().Get("deltas") == "1" {
		var stop func()
		chatDeltas, stop = c.ChatDeltas()
		defer stop()
	}

	latestSeq, err := c.Source.LatestSeq(r.Context())
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "EVENT_CURSOR_FAILED",
			"Could not inspect the event cursor", nil)
		return
	}
	// A cursor ahead of head means the change_log was truncated or replaced. Fall
	// back to head rather than zero: replaying from zero costs the client the whole
	// backlog, and since every connected client is reset at the same moment, they
	// stampede together. Falling back to head loses at most the events in the gap,
	// which clients recover from their next snapshot fetch.
	startAtHead := r.URL.Query().Get("after") == "latest" && r.Header.Get("Last-Event-ID") == ""
	if startAtHead || after > latestSeq {
		after = latestSeq
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	live := make(chan cdc.Event, eventsLiveBuffer)
	unsubscribe := c.Live.Subscribe(func(e cdc.Event) {
		select {
		case live <- e:
		default:
			// Never block the broadcaster. Closing the stream is safer than
			// silently dropping a live event; the client replays on reconnect.
			cancel()
		}
	})
	defer unsubscribe()
	var taskChanges <-chan domain.SessionID
	if c.TaskChanges != nil {
		var stop func()
		taskChanges, stop = c.TaskChanges()
		defer stop()
	}
	var prChanges <-chan prpreview.Preview
	if c.PRChanges != nil {
		var stop func()
		prChanges, stop = c.PRChanges()
		defer stop()
	}

	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	h.Set(eventAfterHeader, strconv.FormatInt(after, 10))
	w.WriteHeader(http.StatusOK)
	var rows *chatRowsPusher
	if req := parseChatRowsRequest(r); req != nil && c.ChatPages != nil {
		rows = newChatRowsPusher(c.ChatPages, req)
		credential := requestscope.CredentialFrom(r.Context())
		reqCtx := r.Context()
		rows.revoked = func() bool {
			if !requestscope.CredentialStillAccepted(reqCtx) {
				return true
			}
			return c.CredentialRevoked != nil && c.CredentialRevoked(credential)
		}
		ready, err := json.Marshal(rows.ready())
		if err != nil {
			return
		}
		// The first frame: the only sign a client gets that this daemon pushes
		// rows, so any other first frame means it does not. A stream starting at
		// head gives it the cursor frame's id and sends no cursor frame; a
		// resumed one gives it no id, so it never moves the cursor.
		if startAtHead {
			_, err = fmt.Fprintf(w, "id: %d\nevent: chat_rows_ready\ndata: %s\n\n", after, ready) //nolint:gosec // G705: ready is JSON from json.Marshal and holds no newline.
		} else {
			_, err = fmt.Fprintf(w, "event: chat_rows_ready\ndata: %s\n\n", ready) //nolint:gosec // G705: ready is JSON from json.Marshal and holds no newline.
		}
		if err != nil {
			return
		}
	}
	if startAtHead && rows == nil {
		// Give EventSource a Last-Event-ID before the first live change so an
		// immediate reconnect replays the gap instead of starting at head again.
		if _, err := fmt.Fprintf(w, "id: %d\nevent: cursor\ndata: {}\n\n", after); err != nil { //nolint:gosec // G705: an int64 formatted with %d cannot inject SSE fields.
			return
		}
	}
	flusher.Flush()

	sentSeq := after
	if err := c.replay(ctx, w, flusher, &sentSeq, rows); err != nil {
		return
	}
	// Each followed chat opens with its rows, read after replay.
	if rows != nil {
		if err := rows.flush(ctx, w, flusher, &sentSeq); err != nil {
			return
		}
	}

	// Keep the pipe moving while nothing is happening.
	//
	// An idle stream that writes nothing is fine on a LAN but not behind a
	// proxy: an intermediary buffers a lone small write and has nothing to push
	// it through, so a single event can sit unseen for minutes while the same
	// stream is instant directly. The bulk replay always arrives because it is
	// large enough to flush on its own.
	//
	// A named heartbeat lets remote clients verify that an intermediary actually
	// delivers stream frames; it does not move the cursor.
	heartbeat := time.NewTicker(eventsHeartbeatInterval)
	defer heartbeat.Stop()

	for {
		select {
		case id, ok := <-taskChanges:
			if !ok {
				// The client fell behind on task changes and rereads them when it reconnects.
				return
			}
			data, err := json.Marshal(id)
			if err != nil {
				return
			}
			if _, err := fmt.Fprintf(w, "event: background_tasks_changed\ndata: %s\n\n", data); err != nil {
				return
			}
			flusher.Flush()
		case preview, ok := <-prChanges:
			if !ok {
				return
			}
			data, err := json.Marshal(controllers.NewPRPreviewResponse(preview))
			if err != nil {
				return
			}
			if _, err := fmt.Fprintf(w, "event: pull_request_changed\ndata: %s\n\n", data); err != nil {
				return
			}
			flusher.Flush()
		case delta, ok := <-chatDeltas:
			if !ok {
				return
			}
			data, err := json.Marshal(delta)
			if err != nil {
				return
			}
			if _, err := fmt.Fprintf(w, "event: chat_delta\ndata: %s\n\n", data); err != nil {
				return
			}
			flusher.Flush()
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, "event: heartbeat\ndata: {}\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case <-ctx.Done():
			return
		case e := <-live:
			if chatDeltas != nil && isChatDeltaOnlyCDCEvent(e) {
				skipStreamEvent(e, &sentSeq, rows)
				continue
			}
			if err := writeStreamEvent(ctx, w, flusher, e, &sentSeq, rows); err != nil {
				return
			}
			if rows == nil {
				continue
			}
			// Take every change already queued before reading the chats once, so
			// a burst becomes one frame per chat.
			for drained := false; !drained; {
				select {
				case e := <-live:
					if chatDeltas != nil && isChatDeltaOnlyCDCEvent(e) {
						skipStreamEvent(e, &sentSeq, rows)
						continue
					}
					if err := writeStreamEvent(ctx, w, flusher, e, &sentSeq, rows); err != nil {
						return
					}
				default:
					drained = true
				}
			}
			if rows.pending() {
				if err := rows.flush(ctx, w, flusher, &sentSeq); err != nil {
					return
				}
			}
		}
	}
}

// writeStreamEvent writes e, or, for a chat the stream follows, marks the chat
// and leaves out the notice its frame replaces. Frames already due go first, so
// ids leave the stream in order.
func writeStreamEvent(ctx context.Context, w http.ResponseWriter, flusher http.Flusher, e cdc.Event, sentSeq *int64, rows *chatRowsPusher) error {
	if rows == nil {
		return writeSSEEvent(w, flusher, e, sentSeq)
	}
	if e.Seq <= *sentSeq {
		return nil
	}
	if rows.observe(e) {
		return nil
	}
	if rows.pending() {
		if err := rows.flush(ctx, w, flusher, sentSeq); err != nil {
			return err
		}
	}
	return writeSSEEvent(w, flusher, e, sentSeq)
}

// skipStreamEvent passes over a notice the stream's live deltas already carry.
// While a chat frame is waiting, the frame stands for the notice too, so the
// cursor never moves past a change the client has not been sent.
func skipStreamEvent(e cdc.Event, sentSeq *int64, rows *chatRowsPusher) {
	if e.Seq <= *sentSeq {
		return
	}
	if rows != nil && rows.pending() {
		rows.covered = max(rows.covered, e.Seq)
		return
	}
	*sentSeq = e.Seq
}

func (c *EventsController) replay(ctx context.Context, w http.ResponseWriter, flusher http.Flusher, sentSeq *int64, rows *chatRowsPusher) error {
	// Its own cursor: a notice a chat frame replaces is read but not written, so
	// it does not move sentSeq until the frame goes out.
	cursor := *sentSeq
	for {
		events, err := c.Source.EventsAfter(ctx, cursor, eventsReplayBatch)
		if err != nil {
			return err
		}
		if len(events) == 0 {
			return nil
		}
		for _, e := range events {
			if err := writeStreamEvent(ctx, w, flusher, e, sentSeq, rows); err != nil {
				return err
			}
			cursor = max(cursor, e.Seq)
		}
		if len(events) < eventsReplayBatch {
			return nil
		}
	}
}

func parseEventsAfter(r *http.Request) (int64, error) {
	raw := r.URL.Query().Get("after")
	if raw == "latest" || raw == "" {
		// An EventSource reconnects to the same URL; its cursor must override
		// this initial head sentinel or events during the gap would be lost.
		raw = r.Header.Get("Last-Event-ID")
	}
	if raw == "" {
		return 0, nil
	}
	seq, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || seq < 0 {
		return 0, errors.Errorf("invalid after: %q", raw)
	}
	return seq, nil
}

func writeSSEEvent(w http.ResponseWriter, flusher http.Flusher, e cdc.Event, sentSeq *int64) error {
	if e.Seq <= *sentSeq {
		return nil
	}
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", e.Seq, sseEventName(e.Type), data); err != nil {
		return err
	}
	*sentSeq = e.Seq
	flusher.Flush()
	return nil
}

func isChatDeltaOnlyCDCEvent(e cdc.Event) bool {
	if e.Type != cdc.EventSessionUpdated || !bytes.Contains(e.Payload, chatDeltaPayloadMarker) {
		return false
	}
	var payload struct {
		ChatDelta    bool   `json:"chatDelta"`
		ReviewID     string `json:"reviewId"`
		TurnSettings bool   `json:"turnSettings"`
	}
	if err := json.Unmarshal(e.Payload, &payload); err != nil {
		return false
	}
	return payload.ChatDelta && payload.ReviewID == "" && !payload.TurnSettings
}

func sseEventName(t cdc.EventType) string {
	return strings.NewReplacer("\r", "_", "\n", "_").Replace(string(t))
}
