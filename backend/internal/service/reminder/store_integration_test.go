package reminder_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/reminder"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type delivered struct {
	session domain.SessionID
	key     string
}

type recordingDelivery struct{ got []delivered }

func (d *recordingDelivery) Submit(_ context.Context, id domain.SessionID, _, key string) error {
	d.got = append(d.got, delivered{id, key})
	return nil
}

func liveChatSession(t *testing.T, s *sqlite.Store, now time.Time) domain.SessionRecord {
	t.Helper()
	rec, err := s.CreateSession(context.Background(), domain.SessionRecord{
		ProjectID: "remind", Kind: domain.KindWorker, Harness: domain.HarnessFake, Mode: domain.SessionModeChat,
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	return rec
}

// A reminder scheduled through the real store reaches only the session that
// scheduled it, exactly once, and one for a session that ended is dropped
// rather than sent.
func TestScheduledFollowUpReachesOnlyItsOwnLiveSession(t *testing.T) {
	ctx := context.Background()
	s := sqlitetest.MustOpen(t)
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertProject(ctx, domain.ProjectRecord{ID: "remind", Path: "/tmp/remind", RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	owner, bystander, ended := liveChatSession(t, s, now), liveChatSession(t, s, now), liveChatSession(t, s, now)

	clock := now
	delivery := &recordingDelivery{}
	svc := reminder.New(reminder.Deps{Store: s, Delivery: delivery, Now: func() time.Time { return clock }})
	mine, err := svc.Create(ctx, reminder.CreateInput{SessionID: owner.ID, Message: "check CI", DueAt: now.Add(5 * time.Minute)})
	if err != nil {
		t.Fatalf("schedule: %v", err)
	}
	orphan, err := svc.Create(ctx, reminder.CreateInput{SessionID: ended.ID, Message: "check CI", DueAt: now.Add(5 * time.Minute)})
	if err != nil {
		t.Fatalf("schedule for the session that will end: %v", err)
	}
	ended.IsTerminated = true
	if err := s.UpdateSession(ctx, ended); err != nil {
		t.Fatalf("terminate: %v", err)
	}

	// Not due yet: nothing is sent.
	if err := svc.Tick(ctx, now.Add(4*time.Minute)); err != nil || len(delivery.got) != 0 {
		t.Fatalf("early tick: err=%v delivered=%+v", err, delivery.got)
	}

	clock = now.Add(6 * time.Minute)
	if err := svc.Tick(ctx, clock); err != nil {
		t.Fatalf("tick: %v", err)
	}
	if len(delivery.got) != 1 || delivery.got[0].session != owner.ID || delivery.got[0].key != reminder.IdempotencyKey(mine.ID) {
		t.Fatalf("delivered = %+v, want only %s", delivery.got, owner.ID)
	}
	for _, d := range delivery.got {
		if d.session == bystander.ID || d.session == ended.ID {
			t.Fatalf("follow-up leaked into %s", d.session)
		}
	}
	if got, _, _ := s.GetReminder(ctx, mine.ID); got.Status != domain.ReminderDelivered {
		t.Fatalf("owner reminder = %+v", got)
	}
	if got, _, _ := s.GetReminder(ctx, orphan.ID); got.Status != domain.ReminderDropped || got.StatusReason == "" {
		t.Fatalf("ended-session reminder = %+v", got)
	}

	// A later tick never sends either again.
	clock = clock.Add(time.Hour)
	if err := svc.Tick(ctx, clock); err != nil || len(delivery.got) != 1 {
		t.Fatalf("second tick: err=%v delivered=%+v", err, delivery.got)
	}

	// A standalone session has no project and can still schedule one.
	standalone := liveChatSession(t, s, now)
	standalone.ProjectID = ""
	if standalone, err = s.CreateSession(ctx, standalone); err != nil {
		t.Fatalf("create standalone session: %v", err)
	}
	if _, err := svc.Create(ctx, reminder.CreateInput{SessionID: standalone.ID, Message: "x", DueAt: clock.Add(5 * time.Minute)}); err != nil {
		t.Fatalf("schedule for a standalone session: %v", err)
	}

	// A terminated session cannot schedule a new follow-up either.
	if _, err := svc.Create(ctx, reminder.CreateInput{SessionID: ended.ID, Message: "x", DueAt: clock.Add(5 * time.Minute)}); err == nil {
		t.Fatal("scheduled a follow-up into a terminated session")
	}
}
