package notify

import (
	"context"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const subscriberBuffer = 64

type subscription struct {
	projectID domain.ProjectID
	ch        chan domain.NotificationEvent
	sent      uint64
	readHint  uint64
}

// Hub is an in-process publisher for notification SSE subscribers.
type Hub struct {
	mu     sync.RWMutex
	nextID int
	subs   map[int]*subscription
}

// NewHub constructs an empty notification Hub.
func NewHub() *Hub {
	return &Hub{subs: map[int]*subscription{}}
}

// Subscribe registers a live notification subscriber. Empty projectID receives all projects.
func (h *Hub) Subscribe(projectID domain.ProjectID) (<-chan domain.NotificationEvent, func()) {
	if h == nil {
		ch := make(chan domain.NotificationEvent)
		close(ch)
		return ch, func() {}
	}
	// Reserve one extra slot so read-state invalidations cannot be lost behind
	// a full normal-event queue. Further reads can coalesce behind that hint.
	ch := make(chan domain.NotificationEvent, subscriberBuffer+1)
	h.mu.Lock()
	id := h.nextID
	h.nextID++
	h.subs[id] = &subscription{projectID: projectID, ch: ch}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		if sub, ok := h.subs[id]; ok {
			delete(h.subs, id)
			close(sub.ch)
		}
		h.mu.Unlock()
	}
}

// Publish pushes one notification event to matching subscribers without blocking lifecycle writes.
func (h *Hub) Publish(_ context.Context, event domain.NotificationEvent) error {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, sub := range h.subs {
		if event.Kind != domain.NotificationCleared && event.Kind != domain.NotificationReadChanged && sub.projectID != "" && sub.projectID != event.Record.ProjectID {
			continue
		}
		if event.Kind == domain.NotificationCleared {
			// Clear supersedes every queued event. Making room here guarantees a
			// slow subscriber observes the reset before any later notification.
			drainNotificationEvents(sub.ch)
		}
		queued := len(sub.ch)
		// FIFO positions reveal whether the last read hint is still queued,
		// including when a receiver or clear has drained it since publication.
		readPending := sub.readHint > sub.sent-uint64(queued)
		if event.Kind == domain.NotificationReadChanged && readPending {
			continue
		}
		if readPending {
			queued--
		}
		if event.Kind != domain.NotificationReadChanged && queued >= subscriberBuffer {
			continue
		}
		select {
		case sub.ch <- event:
			sub.sent++
			if event.Kind == domain.NotificationReadChanged {
				sub.readHint = sub.sent
			}
		default:
		}
	}
	return nil
}

func drainNotificationEvents(ch <-chan domain.NotificationEvent) {
	for {
		select {
		case <-ch:
		default:
			return
		}
	}
}
