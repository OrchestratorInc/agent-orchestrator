// Package notify owns notification write-side production and live dashboard fan-out.
package notify

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/notifytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Store is the write-side notification persistence boundary.
type Store interface {
	CreateNotification(ctx context.Context, rec domain.NotificationRecord) (domain.NotificationRecord, bool, error)
	ResolveSessionNotifications(
		ctx context.Context,
		id domain.SessionID,
		typ domain.NotificationType,
		at time.Time,
	) ([]domain.NotificationRecord, error)
	ResolvePRNotifications(
		ctx context.Context,
		prURL string,
		typ domain.NotificationType,
		at time.Time,
	) ([]domain.NotificationRecord, error)
	ReconcileResolvedNotifications(ctx context.Context, at time.Time) ([]domain.NotificationRecord, error)
}

// Publisher pushes notification events to live dashboard subscribers.
type Publisher interface {
	Publish(ctx context.Context, event domain.NotificationEvent) error
}

// Intent is the lifecycle-to-notification producer contract.
type Intent = ports.NotificationIntent

// Resolution is the lifecycle-to-notification resolution contract.
type Resolution = ports.NotificationResolution

// Manager validates lifecycle intents, enriches them into stored rows, persists
// unread notifications, and publishes newly inserted rows to live subscribers.
type Manager struct {
	store     Store
	publisher Publisher
	barrier   sync.Locker
	clock     func() time.Time
	newID     func() string
	owner     func(context.Context, domain.SessionID) (domain.SessionID, string)
	telemetry *notifytelemetry.Recorder
	onRepeat  func(domain.NotificationRecord)
	hidden    func(context.Context, domain.SessionID) bool
	// orchestrator is set after the manager already receives intents.
	orchestrator atomic.Pointer[OrchestratorWaiting]
	questionHeld atomic.Pointer[func(context.Context, domain.SessionID) bool]
}

// Deps configures a Manager.
type Deps struct {
	Store     Store
	Publisher Publisher
	// Barrier orders persistence and publication with notification clear-all.
	Barrier sync.Locker
	Clock   func() time.Time
	NewID   func() string
	// Owner names the chat a subagent's notification belongs to, with its
	// display name. Any other session owns its own.
	Owner func(context.Context, domain.SessionID) (domain.SessionID, string)
	// Telemetry emits ao.notifications.sent (channel in_app). Nil sends nothing.
	Telemetry *notifytelemetry.Recorder
	// Hidden reports a session the user must not be notified about, such as a routine worker.
	Hidden func(context.Context, domain.SessionID) bool
}

// New constructs a write-side notification manager.
func New(d Deps) *Manager {
	m := &Manager{store: d.Store, publisher: d.Publisher, barrier: d.Barrier, clock: d.Clock, newID: d.NewID, owner: d.Owner, telemetry: d.Telemetry, hidden: d.Hidden}
	if m.barrier == nil {
		m.barrier = &sync.Mutex{}
	}
	if m.clock == nil {
		m.clock = time.Now
	}
	if m.newID == nil {
		m.newID = func() string { return "ntf_" + uuid.NewString() }
	}
	return m
}

// OnRepeatedQuestion sets what hears of a question that an open notification
// already covers. It must not block. Set it before the first Notify.
func (m *Manager) OnRepeatedQuestion(hear func(domain.NotificationRecord)) { m.onRepeat = hear }

// OrchestratorWaiting says how a needs-input notification reads: its session's name and what source asks, with Summary as the line to show.
// muted keeps it out of the app and the phone; ok is false when the notification stays as it is.
type OrchestratorWaiting func(ctx context.Context, id, source domain.SessionID) (name string, asks domain.PendingInteraction, muted, ok bool)

// SetOrchestratorWaiting sets what reads a V2 orchestrator's needs-input notifications.
func (m *Manager) SetOrchestratorWaiting(read OrchestratorWaiting) { m.orchestrator.Store(&read) }

// SetQuestionHeld sets what reports a session whose question its orchestrator still has, so the user is not notified yet.
func (m *Manager) SetQuestionHeld(held func(context.Context, domain.SessionID) bool) {
	m.questionHeld.Store(&held)
}

// Notify stores one notification intent and publishes it after persistence.
// Duplicate unread rows are treated as a clean no-op.
func (m *Manager) Notify(ctx context.Context, intent Intent) error {
	_, _, err := m.NotifyRecord(ctx, intent)
	return err
}

// NotifyRecord is Notify that also returns the stored row, and false when an open duplicate already covered it.
func (m *Manager) NotifyRecord(ctx context.Context, intent Intent) (domain.NotificationRecord, bool, error) {
	if m == nil || m.store == nil {
		return domain.NotificationRecord{}, false, errors.New("notify: store is required")
	}
	if intent.SessionID != "" && m.hidden != nil && m.hidden(ctx, intent.SessionID) {
		return domain.NotificationRecord{}, false, nil
	}
	if held := m.questionHeld.Load(); held != nil && intent.Type == domain.NotificationNeedsInput && (*held)(ctx, intent.SessionID) {
		return domain.NotificationRecord{}, false, nil
	}
	if intent.CreatedAt.IsZero() {
		intent.CreatedAt = m.clock().UTC()
	}
	source := intent.SessionID
	if m.owner != nil {
		if id, name := m.owner(ctx, intent.SessionID); id != intent.SessionID {
			intent.SessionID, intent.SessionDisplayName = id, name
		}
	}
	questionID := ""
	if read := m.orchestrator.Load(); read != nil && intent.Type == domain.NotificationNeedsInput {
		if name, asks, muted, ok := (*read)(ctx, intent.SessionID, source); ok {
			intent.SessionDisplayName, intent.Body = name, domain.NotificationLine(asks.Summary)
			intent.BotOnly = intent.BotOnly || muted
			if asks.Kind == domain.ActivityKindUserInput && source == intent.SessionID {
				questionID = asks.ID
			}
		}
	}
	rec, err := enrich(intent)
	if err != nil {
		return domain.NotificationRecord{}, false, errors.Errorf("notify enrich: %w", err)
	}
	rec.ID = m.newID()
	m.barrier.Lock()
	defer m.barrier.Unlock()
	var created domain.NotificationRecord
	var inserted bool
	if !intent.BotOnly {
		created, inserted, err = m.store.CreateNotification(ctx, rec)
		if err != nil {
			return domain.NotificationRecord{}, false, errors.Errorf("notify store: %w", err)
		}
	}
	if !inserted {
		if rec.Type == domain.NotificationNeedsInput && m.onRepeat != nil {
			rec.ChatRequestID, rec.ChatRequestSessionID = intent.ChatRequestID, source
			m.onRepeat(rec)
		}
		return rec, false, nil
	}
	// In-app notifications are never held out.
	m.telemetry.Sent(ctx, created, notifytelemetry.ChannelInApp, false)
	if m.publisher == nil {
		return created, true, nil
	}
	created.ChatRequestID, created.ChatRequestSessionID, created.QuestionID = intent.ChatRequestID, source, questionID
	if err := m.publisher.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: created}); err != nil {
		return created, true, errors.Errorf("notify publish: %w", err)
	}
	return created, true, nil
}

// Resolve closes every open notification the resolution matches and publishes
// the rows it changed. Resolution is always derived from a lifecycle fact —
// the session got its input, the PR stopped waiting on a merge — never from a
// user action, so there is no manual counterpart to this call.
func (m *Manager) Resolve(ctx context.Context, res Resolution) error {
	if m == nil || m.store == nil {
		return errors.New("notify: store is required")
	}
	if !res.Type.Valid() {
		return errors.Errorf("notify resolve: %w", domain.ErrInvalidNotificationType)
	}
	at := res.ResolvedAt
	if at.IsZero() {
		at = m.clock().UTC()
	}
	m.barrier.Lock()
	defer m.barrier.Unlock()
	var (
		resolved []domain.NotificationRecord
		err      error
	)
	if res.PRURL != "" {
		resolved, err = m.store.ResolvePRNotifications(ctx, res.PRURL, res.Type, at)
	} else {
		if res.SessionID == "" {
			return errors.New("notify resolve: session id or pr url is required")
		}
		if m.owner != nil {
			res.SessionID, _ = m.owner(ctx, res.SessionID)
		}
		resolved, err = m.store.ResolveSessionNotifications(ctx, res.SessionID, res.Type, at)
	}
	if err != nil {
		return errors.Errorf("notify resolve: %w", err)
	}
	return m.publishResolved(ctx, resolved)
}

// Reconcile closes notifications whose resolving transition happened while the
// daemon was down. Lifecycle only observes live transitions, so without this a
// restart could strand a needs-input row as unresolved forever.
func (m *Manager) Reconcile(ctx context.Context) error {
	if m == nil || m.store == nil {
		return errors.New("notify: store is required")
	}
	m.barrier.Lock()
	defer m.barrier.Unlock()
	resolved, err := m.store.ReconcileResolvedNotifications(ctx, m.clock().UTC())
	if err != nil {
		return errors.Errorf("notify reconcile: %w", err)
	}
	return m.publishResolved(ctx, resolved)
}

func (m *Manager) publishResolved(ctx context.Context, resolved []domain.NotificationRecord) error {
	if m.publisher == nil {
		return nil
	}
	for _, rec := range resolved {
		event := domain.NotificationEvent{Kind: domain.NotificationResolved, Record: rec}
		if err := m.publisher.Publish(ctx, event); err != nil {
			return errors.Errorf("notify publish resolved: %w", err)
		}
	}
	if len(resolved) == 0 {
		return nil
	}
	if err := m.publisher.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationReadChanged}); err != nil {
		return errors.Errorf("notify publish read changed: %w", err)
	}
	return nil
}
