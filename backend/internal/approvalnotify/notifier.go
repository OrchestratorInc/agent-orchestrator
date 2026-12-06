// Package approvalnotify turns browser approvals waiting for the user into
// notifications, so a paired phone is pushed and the row closes when the
// approval ends.
package approvalnotify

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// sourceKeyPrefix marks a notification as one approval's. The push
// dispatcher reads the approval id back from it.
const sourceKeyPrefix = "browser_approval:"

// SourceKey is the notification source key for an approval id.
func SourceKey(approvalID string) string { return sourceKeyPrefix + approvalID }

// ApprovalID returns the approval id a source key names, or "".
func ApprovalID(sourceKey string) string {
	if len(sourceKey) <= len(sourceKeyPrefix) || sourceKey[:len(sourceKeyPrefix)] != sourceKeyPrefix {
		return ""
	}
	return sourceKey[len(sourceKeyPrefix):]
}

// Writer is the notification write side, satisfied by *notify.Manager.
type Writer interface {
	Notify(ctx context.Context, intent ports.NotificationIntent) error
	Resolve(ctx context.Context, res ports.NotificationResolution) error
}

// SessionLookup names a session and its project for the notification. It
// may return zero values.
type SessionLookup func(sessionID string) (displayName string, projectID domain.ProjectID)

// DefaultDelay is how long an approval waits before it becomes a
// notification. Someone at the desktop usually answers sooner, and then no
// push is sent: a push cannot be taken back, and its banner would only open
// to "Already decided".
const DefaultDelay = 5 * time.Second

// Notifier queues gate events and writes them on its own goroutine, so a
// slow database never holds the gate's lock.
type Notifier struct {
	// Delay holds each approval back this long; one that ends sooner is never
	// written. Set it before Run.
	Delay   time.Duration
	writer  Writer
	lookup  SessionLookup
	log     *slog.Logger
	mu      sync.Mutex
	queue   []approval.Event
	wake    chan struct{}
	session map[string]string // approval id -> session id, while open
	held    []held            // requested, not yet written, in request order
}

type held struct {
	pending approval.Pending
	due     time.Time
}

// New constructs a Notifier. lookup and log may be nil.
func New(writer Writer, lookup SessionLookup, log *slog.Logger) *Notifier {
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Notifier{Delay: DefaultDelay, writer: writer, lookup: lookup, log: log, wake: make(chan struct{}, 1), session: map[string]string{}}
}

// Observe queues one gate event. It never blocks; pass it to Gate.Observe.
func (n *Notifier) Observe(ev approval.Event) {
	n.mu.Lock()
	n.queue = append(n.queue, ev)
	n.mu.Unlock()
	select {
	case n.wake <- struct{}{}:
	default:
	}
}

// Run writes queued events until ctx ends.
func (n *Notifier) Run(ctx context.Context) {
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	defer timer.Stop()
	for {
		n.mu.Lock()
		batch := n.queue
		n.queue = nil
		n.mu.Unlock()
		for _, ev := range batch {
			n.handle(ctx, ev)
		}
		n.flushDue(ctx, time.Now())
		if len(batch) > 0 {
			continue
		}
		var tick <-chan time.Time
		if len(n.held) > 0 {
			timer.Reset(time.Until(n.held[0].due))
			tick = timer.C
		}
		select {
		case <-ctx.Done():
			return
		case <-n.wake:
		case <-tick:
		}
		timer.Stop()
	}
}

func (n *Notifier) handle(ctx context.Context, ev approval.Event) {
	switch ev.Type {
	case approval.EventRequested:
		if ev.Pending == nil {
			return
		}
		if n.Delay <= 0 {
			n.notify(ctx, *ev.Pending)
			return
		}
		n.held = append(n.held, held{pending: *ev.Pending, due: time.Now().Add(n.Delay)})
	case approval.EventResolved:
		for i, h := range n.held {
			if h.pending.ID == ev.ID {
				// Ended before its delay: no row, so no push.
				n.held = append(n.held[:i], n.held[i+1:]...)
				return
			}
		}
		n.resolve(ctx, ev.ID)
	}
}

// flushDue writes the held approvals whose delay has passed, oldest first.
func (n *Notifier) flushDue(ctx context.Context, now time.Time) {
	for len(n.held) > 0 && !n.held[0].due.After(now) {
		p := n.held[0].pending
		n.held = n.held[1:]
		n.notify(ctx, p)
	}
}

func (n *Notifier) notify(ctx context.Context, p approval.Pending) {
	n.session[p.ID] = p.SessionID
	category, site := p.Category, p.Site
	if p.Kind == approval.KindLoginRequest {
		// No login is saved: the banner says the agent wants to sign in, on the
		// page's host (a login request has no site rule key).
		category, site = approval.KindLoginRequest, p.Origin
	}
	intent := ports.NotificationIntent{
		Type:      domain.NotificationBrowserApproval,
		SessionID: domain.SessionID(p.SessionID),
		SourceKey: SourceKey(p.ID),
		CreatedAt: p.CreatedAt.UTC(),
		// Never p.Action, p.Reason or p.Element: they can carry typed text.
		ApprovalCategory: category,
		ApprovalSite:     site,
	}
	if n.lookup != nil {
		intent.SessionDisplayName, intent.ProjectID = n.lookup(p.SessionID)
	}
	if err := n.writer.Notify(ctx, intent); err != nil {
		n.log.Warn("browser approval notification failed", "approval", p.ID, "err", err)
	}
}

func (n *Notifier) resolve(ctx context.Context, id string) {
	sessionID, ok := n.session[id]
	if !ok {
		return
	}
	delete(n.session, id)
	res := ports.NotificationResolution{
		Type:      domain.NotificationBrowserApproval,
		SessionID: domain.SessionID(sessionID),
		SourceKey: SourceKey(id),
	}
	if err := n.writer.Resolve(ctx, res); err != nil {
		n.log.Warn("browser approval notification resolve failed", "approval", id, "err", err)
	}
}
