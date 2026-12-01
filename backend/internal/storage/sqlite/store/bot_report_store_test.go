package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestBotReportsDeliverInOrderAndGoWithTheirBot(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), nil); err != nil {
		t.Fatal(err)
	}
	worker, err := s.CreateSession(ctx, botSession("b-1", domain.KindWorker))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	reports := []domain.BotReport{
		{ID: "r-1", BotID: "b-1", SessionID: worker.ID, State: domain.ReportDone, Note: "Fixed it",
			Outputs:   []domain.ReportOutput{{Kind: domain.ReportOutputPRCreated, Reference: "https://example.com/pr/1"}},
			CreatedAt: now, AvailableAt: now},
		{ID: "r-2", BotID: "b-1", SessionID: worker.ID, State: domain.ReportCheckpoint, Note: "Halfway",
			CreatedAt: now.Add(time.Second), AvailableAt: now.Add(time.Hour)},
	}
	for _, report := range reports {
		if err := s.InsertBotReport(ctx, report); err != nil {
			t.Fatalf("insert %s: %v", report.ID, err)
		}
	}
	due, err := s.ListDueBotReports(ctx, now)
	if err != nil {
		t.Fatal(err)
	}
	// The due report carries the bot's checkpoint that is still waiting.
	if len(due) != 2 || due[0].ID != "r-1" || due[1].ID != "r-2" || len(due[0].Outputs) != 1 || due[0].Outputs[0].Reference != "https://example.com/pr/1" {
		t.Fatalf("due = %+v", due)
	}

	later := now.Add(2 * time.Hour)
	if err := s.DeferBotReport(ctx, "r-1", later, "home session stopped"); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkBotReportDelivered(ctx, "r-2", now); err != nil {
		t.Fatal(err)
	}
	if due, err = s.ListDueBotReports(ctx, now); err != nil || len(due) != 0 {
		t.Fatalf("due with nothing due yet = %+v, %v", due, err)
	}
	due, err = s.ListDueBotReports(ctx, later)
	if err != nil {
		t.Fatal(err)
	}
	if len(due) != 1 || due[0].ID != "r-1" || due[0].Attempts != 1 || due[0].LastError != "home session stopped" {
		t.Fatalf("due after defer = %+v; a delivered report must not come back", due)
	}

	// Deleting the bot deletes its reports.
	if _, err := s.DeleteBot(ctx, "b-1"); err != nil {
		t.Fatal(err)
	}
	all, err := s.ListBotReportsBySession(ctx, worker.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 0 {
		t.Fatalf("reports kept after their bot was deleted: %+v", all)
	}
}
