package notify

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/notifytelemetry"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type fakeStore struct {
	rows      []domain.NotificationRecord
	duplicate bool
	err       error
}

func (f *fakeStore) CreateNotification(_ context.Context, rec domain.NotificationRecord) (domain.NotificationRecord, bool, error) {
	if f.err != nil {
		return domain.NotificationRecord{}, false, f.err
	}
	if f.duplicate {
		return domain.NotificationRecord{}, false, nil
	}
	f.rows = append(f.rows, rec)
	return rec, true, nil
}

func (f *fakeStore) ResolveSessionNotifications(
	_ context.Context,
	id domain.SessionID,
	typ domain.NotificationType,
	at time.Time,
) ([]domain.NotificationRecord, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.resolveMatching(at, func(rec domain.NotificationRecord) bool {
		return rec.SessionID == id && rec.Type == typ
	}), nil
}

func (f *fakeStore) ResolvePRNotifications(
	_ context.Context,
	prURL string,
	typ domain.NotificationType,
	at time.Time,
) ([]domain.NotificationRecord, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.resolveMatching(at, func(rec domain.NotificationRecord) bool {
		return rec.PRURL == prURL && rec.Type == typ
	}), nil
}

func (f *fakeStore) ReconcileResolvedNotifications(_ context.Context, at time.Time) ([]domain.NotificationRecord, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.resolveMatching(at, func(rec domain.NotificationRecord) bool { return rec.Type.NeedsResolution() }), nil
}

func (f *fakeStore) resolveMatching(at time.Time, match func(domain.NotificationRecord) bool) []domain.NotificationRecord {
	var out []domain.NotificationRecord
	for i, rec := range f.rows {
		if rec.Resolved() || !match(rec) {
			continue
		}
		f.rows[i].ResolvedAt = at
		out = append(out, f.rows[i])
	}
	return out
}

func TestManagerNotifyPersistsThenPublishes(t *testing.T) {
	st := &fakeStore{}
	hub := NewHub()
	ch, unsub := hub.Subscribe("")
	defer unsub()
	now := time.Date(2026, 6, 11, 10, 0, 0, 0, time.UTC)
	mgr := New(Deps{Store: st, Publisher: hub, Clock: func() time.Time { return now }, NewID: func() string { return "ntf_1" }})

	if err := mgr.Notify(context.Background(), Intent{Type: domain.NotificationNeedsInput, SessionID: "mer-1", ProjectID: "mer", SessionDisplayName: "checkout-flow"}); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	if len(st.rows) != 1 {
		t.Fatalf("stored rows = %d, want 1", len(st.rows))
	}
	if got := st.rows[0]; got.ID != "ntf_1" || got.CreatedAt != now || got.Status != domain.NotificationUnread || got.Title != "checkout-flow needs your input" {
		t.Fatalf("stored notification = %+v", got)
	}
	select {
	case got := <-ch:
		if got.Kind != domain.NotificationCreated || got.Record.ID != "ntf_1" {
			t.Fatalf("published = %+v", got)
		}
	default:
		t.Fatal("expected published notification")
	}
}

func TestManagerNotifyDuplicateDoesNotPublish(t *testing.T) {
	st := &fakeStore{duplicate: true}
	hub := NewHub()
	ch, unsub := hub.Subscribe("")
	defer unsub()
	mgr := New(Deps{Store: st, Publisher: hub, Clock: func() time.Time { return time.Now() }, NewID: func() string { return "ntf_1" }})

	if err := mgr.Notify(context.Background(), Intent{Type: domain.NotificationNeedsInput, SessionID: "mer-1", ProjectID: "mer", CreatedAt: time.Now()}); err != nil {
		t.Fatalf("Notify duplicate: %v", err)
	}
	select {
	case got := <-ch:
		t.Fatalf("duplicate published %+v", got)
	default:
	}
}

func TestBotQuestionDoesNotCreateAnotherHumanNotification(t *testing.T) {
	st, hub := &fakeStore{}, NewHub()
	ch, unsub := hub.Subscribe("")
	defer unsub()
	mgr := New(Deps{Store: st, Publisher: hub, Owner: func(context.Context, domain.SessionID) (domain.SessionID, string) { return "parent", "Parent" }})
	var second domain.NotificationRecord
	mgr.OnRepeatedQuestion(func(rec domain.NotificationRecord) { second = rec })
	question := Intent{Type: domain.NotificationNeedsInput, SessionID: "mer-1", ProjectID: "mer", ChatRequestID: "a"}
	if err := mgr.Notify(t.Context(), question); err != nil {
		t.Fatal(err)
	}
	first := (<-ch).Record
	question.ChatRequestID, question.BotOnly = "b", true
	if err := mgr.Notify(t.Context(), question); err != nil {
		t.Fatal(err)
	}
	if first.SessionID != "parent" || second.SessionID != "parent" || first.ChatRequestSessionID != "mer-1" || second.ChatRequestSessionID != "mer-1" || first.ChatRequestID != "a" || second.ChatRequestID != "b" || first.ID == second.ID || len(st.rows) != 1 || len(ch) != 0 {
		t.Fatalf("first=%+v second=%+v stored=%d published again=%d", first, second, len(st.rows), len(ch))
	}
}

func TestManagerNotifyTellsOnlyOfARepeatedQuestion(t *testing.T) {
	st := &fakeStore{}
	hub := NewHub()
	ch, unsub := hub.Subscribe("")
	defer unsub()
	n := 0
	mgr := New(Deps{Store: st, Publisher: hub, NewID: func() string { n++; return fmt.Sprintf("ntf_%d", n) }})
	var repeated []string
	mgr.OnRepeatedQuestion(func(rec domain.NotificationRecord) { repeated = append(repeated, rec.ID+" "+string(rec.Type)) })
	question := Intent{Type: domain.NotificationNeedsInput, SessionID: "mer-1", ProjectID: "mer"}
	merged := Intent{Type: domain.NotificationPRMerged, SessionID: "mer-1", ProjectID: "mer", PRURL: "https://github.com/o/r/pull/1"}
	for _, intent := range []Intent{question, merged} {
		if err := mgr.Notify(context.Background(), intent); err != nil {
			t.Fatal(err)
		}
		<-ch
	}
	st.duplicate = true
	for _, intent := range []Intent{question, merged} {
		if err := mgr.Notify(context.Background(), intent); err != nil {
			t.Fatal(err)
		}
	}
	if fmt.Sprint(repeated) != "[ntf_3 needs_input]" {
		t.Fatalf("repeated = %v", repeated)
	}
	select {
	case event := <-ch:
		t.Fatalf("published %+v", event)
	default:
	}
}

func TestManagerNotifyRejectsUnknownType(t *testing.T) {
	mgr := New(Deps{Store: &fakeStore{}, Clock: func() time.Time { return time.Now() }})
	err := mgr.Notify(context.Background(), Intent{Type: "surprise", SessionID: "mer-1", ProjectID: "mer"})
	if !errors.Is(err, domain.ErrInvalidNotificationType) {
		t.Fatalf("err = %v, want invalid type", err)
	}
}

func TestHubProjectFilter(t *testing.T) {
	hub := NewHub()
	ch, unsub := hub.Subscribe("mer")
	defer unsub()
	_ = hub.Publish(context.Background(), domain.NotificationEvent{Record: domain.NotificationRecord{ID: "skip", ProjectID: "ao"}})
	_ = hub.Publish(context.Background(), domain.NotificationEvent{Record: domain.NotificationRecord{ID: "keep", ProjectID: "mer"}})
	select {
	case got := <-ch:
		if got.Record.ID != "keep" {
			t.Fatalf("published = %+v", got)
		}
	default:
		t.Fatal("expected filtered notification")
	}
}

func TestHubClearSupersedesQueuedEventsForEverySubscriber(t *testing.T) {
	hub := NewHub()
	projectCh, unsubscribe := hub.Subscribe("mer")
	defer unsubscribe()
	for i := 0; i < subscriberBuffer; i++ {
		_ = hub.Publish(context.Background(), domain.NotificationEvent{
			Kind:   domain.NotificationCreated,
			Record: domain.NotificationRecord{ID: "old", ProjectID: "mer"},
		})
	}
	_ = hub.Publish(context.Background(), domain.NotificationEvent{Kind: domain.NotificationCleared, ClearID: "clear-1"})

	select {
	case event := <-projectCh:
		if event.Kind != domain.NotificationCleared || event.ClearID != "clear-1" {
			t.Fatalf("event = %+v", event)
		}
	default:
		t.Fatal("project subscriber missed global clear")
	}
}

func TestHubReadOverflowPreservesCreatesAndInvalidation(t *testing.T) {
	hub := NewHub()
	ch, unsubscribe := hub.Subscribe("mer")
	defer unsubscribe()
	for range subscriberBuffer {
		if err := hub.Publish(context.Background(), domain.NotificationEvent{
			Kind: domain.NotificationCreated, Record: domain.NotificationRecord{ProjectID: "mer"},
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: domain.NotificationReadChanged}); err != nil {
		t.Fatal(err)
	}
	// A second read can coalesce with the first while the queue stays full.
	if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: domain.NotificationReadChanged}); err != nil {
		t.Fatal(err)
	}
	for range subscriberBuffer {
		if event, ok := <-ch; !ok || event.Kind != domain.NotificationCreated {
			t.Fatalf("queued create lost: event=%+v open=%v", event, ok)
		}
	}
	select {
	case event, ok := <-ch:
		if !ok || event.Kind != domain.NotificationReadChanged {
			t.Fatalf("missing read invalidation: event=%+v open=%v", event, ok)
		}
	default:
		t.Fatal("read invalidation was dropped")
	}
}

func TestHubReadHintsDoNotConsumeNormalCapacity(t *testing.T) {
	for _, hints := range []int{1, subscriberBuffer} {
		hub := NewHub()
		ch, unsubscribe := hub.Subscribe("mer")
		for range hints {
			if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: domain.NotificationReadChanged}); err != nil {
				t.Fatal(err)
			}
		}
		for range subscriberBuffer {
			if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: domain.NotificationCreated, Record: domain.NotificationRecord{ProjectID: "mer"}}); err != nil {
				t.Fatal(err)
			}
		}
		if event := <-ch; event.Kind != domain.NotificationReadChanged {
			t.Fatalf("first event = %+v", event)
		}
		for range subscriberBuffer {
			select {
			case event := <-ch:
				if event.Kind != domain.NotificationCreated {
					t.Fatalf("hint count %d: expected create, got %+v", hints, event)
				}
			default:
				t.Fatalf("hint count %d: create dropped", hints)
			}
		}
		if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: domain.NotificationReadChanged}); err != nil {
			t.Fatal(err)
		}
		select {
		case event := <-ch:
			if event.Kind != domain.NotificationReadChanged {
				t.Fatalf("expected a fresh read hint after consumption, got %+v", event)
			}
		default:
			t.Fatal("consumed read hint incorrectly coalesced a later read")
		}
		unsubscribe()
	}
}

func TestHubReadHintsPreserveOrderAcrossCreates(t *testing.T) {
	hub := NewHub()
	ch, unsubscribe := hub.Subscribe("mer")
	defer unsubscribe()
	want := []domain.NotificationEventKind{domain.NotificationReadChanged, domain.NotificationCreated, domain.NotificationReadChanged}
	for _, kind := range want {
		if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: kind, Record: domain.NotificationRecord{ProjectID: "mer"}}); err != nil {
			t.Fatal(err)
		}
	}
	for _, kind := range want {
		select {
		case event := <-ch:
			if event.Kind != kind {
				t.Fatalf("event = %s, want %s", event.Kind, kind)
			}
		default:
			t.Fatalf("missing ordered %s event", kind)
		}
	}
}

func TestHubAlternatingReadHintsKeepFullNormalCapacity(t *testing.T) {
	hub := NewHub()
	ch, unsubscribe := hub.Subscribe("mer")
	defer unsubscribe()
	for range subscriberBuffer {
		for _, kind := range []domain.NotificationEventKind{domain.NotificationReadChanged, domain.NotificationReadChanged, domain.NotificationCreated} {
			if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: kind, Record: domain.NotificationRecord{ProjectID: "mer"}}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := hub.Publish(context.Background(), domain.NotificationEvent{Kind: domain.NotificationReadChanged}); err != nil {
		t.Fatal(err)
	}
	for index := range 2*subscriberBuffer + 1 {
		want := domain.NotificationReadChanged
		if index%2 == 1 {
			want = domain.NotificationCreated
		}
		select {
		case event := <-ch:
			if event.Kind != want {
				t.Fatalf("event %d = %s, want %s", index, event.Kind, want)
			}
		default:
			t.Fatalf("event %d dropped", index)
		}
	}
}

// Resolution is how a notification leaves the unresolved list: AO observed the
// underlying issue going away. There is no user-facing resolve action.
func TestManagerResolveClosesSessionNotificationsAndPublishes(t *testing.T) {
	now := time.Date(2026, 6, 11, 10, 0, 0, 0, time.UTC)
	st := &fakeStore{rows: []domain.NotificationRecord{
		{ID: "ntf_1", SessionID: "mer-1", ProjectID: "mer", Type: domain.NotificationNeedsInput},
		{ID: "ntf_2", SessionID: "mer-2", ProjectID: "mer", Type: domain.NotificationNeedsInput},
	}}
	hub := NewHub()
	ch, unsub := hub.Subscribe("")
	defer unsub()
	mgr := New(Deps{Store: st, Publisher: hub, Clock: func() time.Time { return now }})

	if err := mgr.Resolve(context.Background(), Resolution{Type: domain.NotificationNeedsInput, SessionID: "mer-1"}); err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !st.rows[0].Resolved() || st.rows[0].ResolvedAt != now {
		t.Fatalf("row 0 = %+v, want resolved at %v", st.rows[0], now)
	}
	if st.rows[1].Resolved() {
		t.Fatalf("row 1 resolved, want untouched: %+v", st.rows[1])
	}
	select {
	case got := <-ch:
		if got.Kind != domain.NotificationResolved || got.Record.ID != "ntf_1" {
			t.Fatalf("published = %+v", got)
		}
	default:
		t.Fatal("expected published resolution")
	}
}

// A PR-scoped resolution follows the PR, not the session: the same PR's
// ready-to-merge ping must clear even when it is keyed on another session row.
func TestManagerResolvePrefersPRScope(t *testing.T) {
	now := time.Date(2026, 6, 11, 10, 0, 0, 0, time.UTC)
	st := &fakeStore{rows: []domain.NotificationRecord{
		{ID: "ntf_1", SessionID: "mer-9", PRURL: "https://x/pull/1", Type: domain.NotificationReadyToMerge},
	}}
	mgr := New(Deps{Store: st, Clock: func() time.Time { return now }})

	res := Resolution{Type: domain.NotificationReadyToMerge, SessionID: "mer-1", PRURL: "https://x/pull/1"}
	if err := mgr.Resolve(context.Background(), res); err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !st.rows[0].Resolved() {
		t.Fatalf("row = %+v, want resolved", st.rows[0])
	}
}

func TestManagerResolveRejectsUnknownType(t *testing.T) {
	mgr := New(Deps{Store: &fakeStore{}, Clock: func() time.Time { return time.Now() }})
	err := mgr.Resolve(context.Background(), Resolution{Type: "surprise", SessionID: "mer-1"})
	if !errors.Is(err, domain.ErrInvalidNotificationType) {
		t.Fatalf("err = %v, want invalid type", err)
	}
}

// A transition observed while the daemon was down never reaches lifecycle, so
// startup re-checks open rows against the durable facts.
func TestManagerReconcilePublishesRecoveredResolutions(t *testing.T) {
	now := time.Date(2026, 6, 11, 10, 0, 0, 0, time.UTC)
	st := &fakeStore{rows: []domain.NotificationRecord{
		{ID: "ntf_1", SessionID: "mer-1", ProjectID: "mer", Type: domain.NotificationNeedsInput},
		{ID: "ntf_2", SessionID: "mer-2", ProjectID: "mer", Type: domain.NotificationPRMerged},
	}}
	hub := NewHub()
	ch, unsub := hub.Subscribe("")
	defer unsub()
	mgr := New(Deps{Store: st, Publisher: hub, Clock: func() time.Time { return now }})

	if err := mgr.Reconcile(context.Background()); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	if !st.rows[0].Resolved() || st.rows[1].Resolved() {
		t.Fatalf("rows = %+v", st.rows)
	}
	select {
	case got := <-ch:
		if got.Kind != domain.NotificationResolved || got.Record.ID != "ntf_1" {
			t.Fatalf("published = %+v", got)
		}
	default:
		t.Fatal("expected published resolution")
	}
}

func (f *fakeStore) ResolveNotificationBySourceKey(_ context.Context, sourceKey string, at time.Time) ([]domain.NotificationRecord, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.resolveMatching(at, func(rec domain.NotificationRecord) bool { return rec.SourceKey == sourceKey }), nil
}

// An approval resolves alone: the same session's other approvals stay open.
func TestManagerResolveBySourceKey(t *testing.T) {
	now := time.Date(2026, 11, 23, 10, 0, 0, 0, time.UTC)
	st := &fakeStore{rows: []domain.NotificationRecord{
		{ID: "ntf_1", SessionID: "mer-1", Type: domain.NotificationBrowserApproval, SourceKey: "browser_approval:apr_1"},
		{ID: "ntf_2", SessionID: "mer-1", Type: domain.NotificationBrowserApproval, SourceKey: "browser_approval:apr_2"},
	}}
	hub := NewHub()
	ch, unsub := hub.Subscribe("")
	defer unsub()
	mgr := New(Deps{Store: st, Publisher: hub, Clock: func() time.Time { return now }})

	res := Resolution{Type: domain.NotificationBrowserApproval, SessionID: "mer-1", SourceKey: "browser_approval:apr_1"}
	if err := mgr.Resolve(context.Background(), res); err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !st.rows[0].Resolved() || st.rows[1].Resolved() {
		t.Fatalf("rows = %+v, want only ntf_1 resolved", st.rows)
	}
	select {
	case got := <-ch:
		if got.Kind != domain.NotificationResolved || got.Record.ID != "ntf_1" {
			t.Fatalf("published = %+v", got)
		}
	default:
		t.Fatal("expected published resolution")
	}
}

type sentSink struct{ events []ports.TelemetryEvent }

func (s *sentSink) Emit(_ context.Context, ev ports.TelemetryEvent) { s.events = append(s.events, ev) }
func (s *sentSink) Close(context.Context) error                     { return nil }

func TestManagerNotifyEmitsInAppSentOnInsertOnly(t *testing.T) {
	sink := &sentSink{}
	st := &fakeStore{}
	mgr := New(Deps{Store: st, Telemetry: notifytelemetry.New(sink, 3, true), NewID: func() string { return "ntf_1" }})
	intent := Intent{Type: domain.NotificationNeedsInput, SessionID: "mer-1", ProjectID: "mer"}
	if err := mgr.Notify(context.Background(), intent); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	st.duplicate = true
	if err := mgr.Notify(context.Background(), intent); err != nil {
		t.Fatalf("Notify duplicate: %v", err)
	}
	if len(sink.events) != 1 {
		t.Fatalf("events = %d, want 1 (duplicates are not sent)", len(sink.events))
	}
	p := sink.events[0].Payload
	if sink.events[0].Name != notifytelemetry.Event || p["channel"] != "in_app" || p["held_out"] != false || p["notification_id_hash"] != notifytelemetry.HashID("ntf_1") {
		t.Fatalf("event = %+v", sink.events[0])
	}
}

func TestNotifySkipsHiddenSessions(t *testing.T) {
	st := &fakeStore{}
	mgr := New(Deps{Store: st, Clock: time.Now, Hidden: func(_ context.Context, id domain.SessionID) bool { return id == "routine-1" }})
	for _, id := range []domain.SessionID{"routine-1", "mer-1"} {
		if err := mgr.Notify(context.Background(), Intent{Type: domain.NotificationNeedsInput, SessionID: id, ProjectID: "mer", SessionDisplayName: "worker"}); err != nil {
			t.Fatalf("Notify %s: %v", id, err)
		}
	}
	if len(st.rows) != 1 || st.rows[0].SessionID != "mer-1" {
		t.Fatalf("stored rows = %+v, want only the visible session's", st.rows)
	}
}
