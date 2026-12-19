package notify

import (
	"context"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

const subscriberBuffer = 64

type subscription struct {
	projectID domain.ProjectID
	ch        chan domain.NotificationEvent
	sent      uint64
	readHints []uint64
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
	// Adjacent reads coalesce, but a read after a normal event must remain
	// ordered behind it. 64 normal slots therefore need at most 65 read slots.
	ch := make(chan domain.NotificationEvent, 2*subscriberBuffer+1)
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
		// FIFO positions identify hints a receiver or clear has already drained.
		received := sub.sent - uint64(queued)
		firstPending := 0
		for firstPending < len(sub.readHints) && sub.readHints[firstPending] <= received {
			firstPending++
		}
		sub.readHints = sub.readHints[firstPending:]
		if event.Kind == domain.NotificationReadChanged && len(sub.readHints) > 0 && sub.readHints[len(sub.readHints)-1] == sub.sent {
			continue
		}
		if event.Kind != domain.NotificationReadChanged && queued-len(sub.readHints) >= subscriberBuffer {
			continue
		}
		select {
		case sub.ch <- event:
			sub.sent++
			if event.Kind == domain.NotificationReadChanged {
				sub.readHints = append(sub.readHints, sub.sent)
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
