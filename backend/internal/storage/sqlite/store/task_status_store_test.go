package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestTaskAssignmentAndDeliveredTurn(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "tasks")
	seedProject(t, s, "other")
	orch := sampleRecord("tasks")
	orch.Kind, orch.Mode = domain.KindOrchestrator, domain.SessionModeChat
	parent, err := s.CreateSession(ctx, orch)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := s.CreateSession(ctx, sampleRecord("tasks"))
	if err != nil {
		t.Fatal(err)
	}
	stranger, err := s.CreateSession(ctx, sampleRecord("other"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	conv, err := s.CreateConversation(ctx, "conv-tasks", domain.ConversationScopeSession, "tasks", parent.ID, now)
	if err != nil {
		t.Fatal(err)
	}

	if err := s.RecordTaskAssignment(ctx, parent.ID, worker.ID, now); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.TaskAssignmentsByParent(ctx, parent.ID, now.Add(-time.Hour)); len(got) != 0 {
		t.Fatalf("recorded without a running turn: %+v", got)
	}

	if _, err := s.AppendUserMessage(ctx, conv.ID, parent.ID, "gen-1", domain.ConversationMessage{
		ID: "m1", Text: "ship it", Origin: domain.MessageOriginHuman,
	}, "turn-1", now); err != nil {
		t.Fatal(err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-1", "provider-turn-1", now); err != nil {
		t.Fatal(err)
	}
	for _, target := range []domain.SessionID{worker.ID, stranger.ID, parent.ID} {
		if err := s.RecordTaskAssignment(ctx, parent.ID, target, now.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.TaskAssignmentsByParent(ctx, parent.ID, now)
	if err != nil || len(got) != 1 || got[0].ParentTurnID != "turn-1" || got[0].Worker != worker.ID {
		t.Fatalf("assignments = %+v, err = %v", got, err)
	}
	if err := s.SettleTurnByID(ctx, "turn-1", domain.TurnStateCompleted, "", now.Add(3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	for _, at := range []time.Duration{2 * time.Minute, 4 * time.Minute} {
		if err := s.RecordTaskAssignment(ctx, parent.ID, worker.ID, now.Add(at)); err != nil {
			t.Fatal(err)
		}
	}
	byWorker, err := s.TaskAssignmentsByWorkers(ctx, []domain.SessionID{worker.ID})
	if err != nil || len(byWorker) != 2 || byWorker[1].ParentTurnID != "turn-1" || !byWorker[1].AssignedAt.Equal(now.Add(2*time.Minute)) {
		t.Fatalf("by worker = %+v, err = %v", byWorker, err)
	}
	if open, err := s.TaskTurnsOpenSince(ctx, conv.ID, now.Add(2*time.Minute)); err != nil || len(open) != 1 {
		t.Fatalf("open since the turn ran = %+v, err = %v", open, err)
	}
	if open, err := s.TaskTurnsOpenSince(ctx, conv.ID, now.Add(5*time.Minute)); err != nil || len(open) != 0 {
		t.Fatalf("open since the turn ended = %+v, err = %v", open, err)
	}

	turns, err := s.TaskTurnsSince(ctx, conv.ID, now)
	if err != nil || len(turns) != 1 || turns[0].State != domain.TurnStateCompleted {
		t.Fatalf("turns = %+v, err = %v", turns, err)
	}
	senders, err := s.TaskTurnSenders(ctx, conv.ID, []string{"turn-1"})
	if err != nil || len(senders) != 1 || senders[0].Origin != domain.MessageOriginHuman {
		t.Fatalf("senders = %+v, err = %v", senders, err)
	}

	if _, err := s.CreateReport(ctx, domain.ReportRecord{ID: "r1", SessionID: worker.ID, ProjectID: "tasks", Message: "done", CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now, RepeatCount: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ClaimPendingReportBatch(ctx, "tasks", "token", now); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AcknowledgeReportBatch(ctx, "tasks", "token", now, "turn-1"); err != nil {
		t.Fatal(err)
	}
	delivered, err := s.ReportsDeliveredToTurns(ctx, "tasks", []string{"turn-1"})
	if err != nil || len(delivered) != 1 || delivered[0].DeliveredTurnID != "turn-1" {
		t.Fatalf("delivered = %+v, err = %v", delivered, err)
	}
}
