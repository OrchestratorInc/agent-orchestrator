package store_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestSubagentOwesAResultUntilItsNewestTurnIsReported(t *testing.T) {
	ctx := context.Background()
	s, parent, _ := conversationFixture(t)
	rec := sampleRecord("hist")
	rec.Kind, rec.ParentSessionID, rec.Mode, rec.Metadata = domain.KindSubagent, parent, domain.SessionModeChat, domain.SessionMetadata{}
	sub, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateConversation(ctx, "conv-sub", domain.ConversationScopeSession, "hist", sub.ID, histClock); err != nil {
		t.Fatal(err)
	}
	awaits := func(want bool) {
		t.Helper()
		if got, err := s.AwaitsSubagents(ctx, parent); err != nil || got != want {
			t.Fatalf("awaits = %v, %v, want %v", got, err, want)
		}
	}
	awaits(true)
	if err := s.ClaimChatControllerGeneration(ctx, sub.ID, "gen-1"); err != nil {
		t.Fatal(err)
	}
	seedTurn(t, s, "conv-sub", sub.ID, "turn-1", "review it", histClock)
	if err := s.AppendAssistantDelta(ctx, "conv-sub", "item-1", "provider-turn-1", "two bugs", "answer-1", histClock.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	// Codex records its own subagent's work as a later turn with no messages.
	if err := s.AdoptProviderTurn(ctx, "conv-sub", sub.ID, "gen-1", "nested", "provider-nested", histClock.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	want := domain.SubagentOutcome{TurnID: "turn-1", State: domain.TurnStateCompleted, FinalMessage: "two bugs", FromUser: true}
	if got, err := s.SubagentOutcomes(ctx, sub.ID); err != nil || len(got) != 1 || got[0] != want {
		t.Fatalf("outcomes = %+v, %v", got, err)
	}
	awaits(true)

	report := domain.ReportRecord{
		ID: "subagent:turn-1", SessionID: sub.ID, TargetSessionID: parent, State: domain.ReportDone,
		Note: strings.Repeat("é", domain.MaxReportNoteCharacters), CreatedAt: histClock, DeliveryState: domain.ReportPending,
		AvailableAt: histClock, SettlementDeadline: histClock, RepeatCount: 1,
	}
	if _, err := s.CreateReport(ctx, report); err != nil {
		t.Fatalf("a report with no project and a long note: %v", err)
	}
	awaits(true)
	lane := domain.ReportLane{Target: parent}
	if claimed, err := s.ClaimPendingReportBatch(ctx, lane, "token", histClock); err != nil || len(claimed) != 1 {
		t.Fatalf("claimed = %+v, %v", claimed, err)
	}
	if n, err := s.AcknowledgeReportBatch(ctx, "", "token", histClock, ""); err != nil || n != 1 {
		t.Fatalf("acknowledged = %d, %v", n, err)
	}
	awaits(false)
	seedTurn(t, s, "conv-sub", sub.ID, "turn-2", "look again", histClock.Add(time.Minute))
	awaits(true)
	// One stopped along with its parent wakes nobody.
	report.ID, report.DeliveryState = "subagent:turn-2", domain.ReportAbandoned
	if _, err := s.CreateReport(ctx, report); err != nil {
		t.Fatal(err)
	}
	if claimed, err := s.ClaimPendingReportBatch(ctx, lane, "token-2", histClock); err != nil || len(claimed) != 0 {
		t.Fatalf("claimed = %+v, %v, want a quiet report", claimed, err)
	}
	awaits(false)
	// A branch that has no messages yet does not hide what came before it.
	branch := domain.ConversationBranch{
		ID: "branch-sub", ConversationID: "conv-sub", ProviderConversationID: "provider-branch", CreatedAt: histClock.Add(time.Hour),
	}
	if err := s.CreateAndActivateConversationBranch(ctx, sub.ID, branch, "gen-2", histClock.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	awaits(false)
	if got, err := s.SubagentOutcomes(ctx, sub.ID); err != nil || len(got) != 2 {
		t.Fatalf("outcomes on a new branch = %+v, %v, want both turns", got, err)
	}
}

func TestChatOpenedInATabNeverHoldsItsParentsResult(t *testing.T) {
	ctx := context.Background()
	s, parent, _ := conversationFixture(t)
	rec := sampleRecord("hist")
	rec.Kind, rec.ParentSessionID, rec.Mode, rec.Metadata = domain.KindSubagent, parent, domain.SessionModeChat, domain.SessionMetadata{}
	rec.StartedByUser = true
	if _, err := s.CreateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if awaits, err := s.AwaitsSubagents(ctx, parent); err != nil || awaits {
		t.Fatalf("awaits = %v, %v, want the parent free", awaits, err)
	}
	if live, err := s.ListLiveSubagents(ctx); err != nil || len(live) != 0 {
		t.Fatalf("live = %+v, %v, want the chat out of its parent's status", live, err)
	}
}
