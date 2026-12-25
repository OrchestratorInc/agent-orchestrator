package store_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestLatestConversationTurnUsesRowOrderAndSkipsRollback(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	if _, err := s.LatestConversationTurn(ctx, conversation.ID); !errors.Is(err, domain.ErrNoConversationTurn) {
		t.Fatalf("empty conversation: %v", err)
	}
	// Both prompts share RequestedAt; SQLite row order must decide the latest.
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	appendBranchPrompt(t, s, session, conversation, "generation-root", "b", "B")
	turn, err := s.LatestConversationTurn(ctx, conversation.ID)
	if err != nil || turn.ID != "turn-b" || turn.State != domain.TurnStateQueued {
		t.Fatalf("latest same-time turn: %+v, %v", turn, err)
	}
	if _, err := s.RollbackTurns(ctx, conversation.ID, "turn-b", testNow); err != nil {
		t.Fatal(err)
	}
	turn, err = s.LatestConversationTurn(ctx, conversation.ID)
	if err != nil || turn.ID != "turn-a" {
		t.Fatalf("latest after rollback: %+v, %v", turn, err)
	}
}

func TestLatestConversationTurnFollowsActiveBranchAndNestedCutoffs(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	appendBranchPrompt(t, s, session, conversation, "generation-root", "b", "B")
	child := domain.ConversationBranch{
		ID: "latest-child", ConversationID: conversation.ID, SessionID: session.ID,
		ProviderConversationID: "thread-latest-child", ParentBranchID: conversation.ActiveBranchID,
		ForkAfterTurnID: "turn-a", ReplacedTurnID: "turn-b", ForkAfterSequence: 1,
	}
	if err := s.CreateConversationBranch(ctx, child, testNow); err != nil {
		t.Fatal(err)
	}
	activateTestBranch(t, s, session, conversation, child.ID, child.ProviderConversationID, "generation-child")
	turn, err := s.LatestConversationTurn(ctx, conversation.ID)
	if err != nil || turn.ID != "turn-a" {
		t.Fatalf("active lineage leaked replaced root turn: %+v, %v", turn, err)
	}
	appendBranchPrompt(t, s, session, conversation, "generation-child", "child", "Child prompt")
	turn, err = s.LatestConversationTurn(ctx, conversation.ID)
	if err != nil || turn.ID != "turn-child" {
		t.Fatalf("latest child turn: %+v, %v", turn, err)
	}
	// A narrower nested cutoff must hide every turn on both ancestor branches.
	nested := domain.ConversationBranch{
		ID: "latest-nested", ConversationID: conversation.ID, SessionID: session.ID,
		ProviderConversationID: "thread-latest-nested", ParentBranchID: child.ID,
		ReplacedTurnID: "turn-a", ForkAfterSequence: 0,
	}
	if err := s.CreateConversationBranch(ctx, nested, testNow); err != nil {
		t.Fatal(err)
	}
	activateTestBranch(t, s, session, conversation, nested.ID, nested.ProviderConversationID, "generation-nested")
	if _, err := s.LatestConversationTurn(ctx, conversation.ID); !errors.Is(err, domain.ErrNoConversationTurn) {
		t.Fatalf("nested cutoff leaked an ancestor turn: %v", err)
	}
}

func TestListInterruptedSessionsReadsLatestTurn(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	interrupted := func() bool {
		t.Helper()
		got, err := s.ListInterruptedSessions(ctx, []domain.SessionID{session.ID, "missing"})
		if err != nil {
			t.Fatal(err)
		}
		if got["missing"] {
			t.Fatal("a session without a conversation reported as interrupted")
		}
		return got[session.ID]
	}
	if interrupted() {
		t.Fatal("empty conversation reported as interrupted")
	}
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateInterrupted, "", testNow); err != nil {
		t.Fatal(err)
	}
	if !interrupted() {
		t.Fatal("interrupted latest turn not reported")
	}
	// A prompt the user queued and then withdrew does not end the interruption.
	appendBranchPrompt(t, s, session, conversation, "generation-root", "b", "B")
	if err := s.CancelQueuedTurnByID(ctx, conversation.ID, "turn-b", testNow); err != nil {
		t.Fatal(err)
	}
	if !interrupted() {
		t.Fatal("withdrawn queued turn cleared the interruption")
	}
	// The next real turn supersedes it.
	appendBranchPrompt(t, s, session, conversation, "generation-root", "c", "C")
	if interrupted() {
		t.Fatal("a newer turn still reported as interrupted")
	}
}

// A worker whose agent rejected its first prompt (for example a model the
// account cannot use) reads idle; the failed latest turn and its error are
// what tell callers the request was never answered.
func TestListFailedLatestTurnsReadsLatestTurnError(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	failed := func() (string, bool) {
		t.Helper()
		got, err := s.ListFailedLatestTurns(ctx, []domain.SessionID{session.ID, "missing"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := got["missing"]; ok {
			t.Fatal("a session without a conversation reported a failed turn")
		}
		message, ok := got[session.ID]
		return message, ok
	}
	if _, ok := failed(); ok {
		t.Fatal("empty conversation reported a failed turn")
	}
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "model_not_found: 'model-x' is not supported", testNow); err != nil {
		t.Fatal(err)
	}
	if message, ok := failed(); !ok || message != "model_not_found: 'model-x' is not supported" {
		t.Fatalf("failed latest turn = %q, %t", message, ok)
	}
	// A withdrawn queued prompt does not hide the failure.
	appendBranchPrompt(t, s, session, conversation, "generation-root", "b", "B")
	if err := s.CancelQueuedTurnByID(ctx, conversation.ID, "turn-b", testNow); err != nil {
		t.Fatal(err)
	}
	if _, ok := failed(); !ok {
		t.Fatal("withdrawn queued turn cleared the failure")
	}
	// The next real turn supersedes it.
	appendBranchPrompt(t, s, session, conversation, "generation-root", "c", "C")
	if _, ok := failed(); ok {
		t.Fatal("a newer turn still reported the old failure")
	}
	// Rolling the failed turn back removes it from history, so nothing is
	// reported once the newer turn is rolled back with it.
	if _, err := s.RollbackTurns(ctx, conversation.ID, "turn-a", testNow); err != nil {
		t.Fatal(err)
	}
	if message, ok := failed(); ok {
		t.Fatalf("rolled-back failed turn still reported: %q", message)
	}
}

// lastTurnError follows the active branch: a failed turn on a branch the
// person has switched away from is not the session's latest turn.
func TestListFailedLatestTurnsFollowsTheActiveBranch(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	rootBranch := conversation.ActiveBranchID
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateCompleted, "", testNow); err != nil {
		t.Fatal(err)
	}
	child := domain.ConversationBranch{
		ID: "failed-child", ConversationID: conversation.ID, SessionID: session.ID,
		ProviderConversationID: "thread-failed-child", ParentBranchID: rootBranch,
		ForkAfterTurnID: "turn-a", ForkAfterSequence: 2,
	}
	if err := s.CreateConversationBranch(ctx, child, testNow); err != nil {
		t.Fatal(err)
	}
	activateTestBranch(t, s, session, conversation, child.ID, child.ProviderConversationID, "generation-child")
	appendBranchPrompt(t, s, session, conversation, "generation-child", "b", "B")
	if err := s.SettleTurnByID(ctx, "turn-b", domain.TurnStateFailed, "model_not_found", testNow.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	got, err := s.ListFailedLatestTurns(ctx, []domain.SessionID{session.ID})
	if err != nil || got[session.ID] != "model_not_found" {
		t.Fatalf("failed turn on the active branch = %v, %v", got, err)
	}
	activateTestBranch(t, s, session, conversation, rootBranch, "thread-root", "generation-root-2")
	got, err = s.ListFailedLatestTurns(ctx, []domain.SessionID{session.ID})
	if err != nil {
		t.Fatal(err)
	}
	if message, ok := got[session.ID]; ok {
		t.Fatalf("a failed turn on an inactive branch was reported: %q", message)
	}
}

// A failed latest turn holds the queue whoever authored its prompt (#9794), so
// the read skips what has not run (queued) or was withdrawn (cancelled) and only
// a newer turn that ran replaces the answer.
func TestConversationQueueHeldByFailedTurnReadsTheLatestTurnThatRan(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	held := func() bool {
		t.Helper()
		got, err := s.ConversationQueueHeldByFailedTurn(ctx, conversation.ID)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if held() {
		t.Fatal("empty conversation reported a failed turn holding the queue")
	}
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	if held() {
		t.Fatal("a turn that has not run reported as a failure holding the queue")
	}
	if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateFailed, "You've hit your usage limit.", testNow); err != nil {
		t.Fatal(err)
	}
	if !held() {
		t.Fatal("failed latest turn not reported")
	}
	// The user's message queued behind it waits; it does not replace the failure.
	appendBranchPrompt(t, s, session, conversation, "generation-root", "b", "B")
	if !held() {
		t.Fatal("a queued turn cleared the failure holding the queue")
	}
	if err := s.CancelQueuedTurnByID(ctx, conversation.ID, "turn-b", testNow); err != nil {
		t.Fatal(err)
	}
	if !held() {
		t.Fatal("a withdrawn queued turn cleared the failure")
	}
	// A newer turn that ran and completed releases the queue.
	appendBranchPrompt(t, s, session, conversation, "generation-root", "c", "C")
	if err := s.SettleTurnByID(ctx, "turn-c", domain.TurnStateCompleted, "", testNow.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if held() {
		t.Fatal("a completed newer turn still reported the old failure")
	}
	// Rolling that turn back makes the failure the latest turn again.
	if _, err := s.RollbackTurns(ctx, conversation.ID, "turn-c", testNow.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if !held() {
		t.Fatal("the failure behind a rolled-back turn was not reported")
	}
}

// The read follows the active branch: a failure on a branch the person switched
// away from does not hold this branch's queue.
func TestConversationQueueHeldByFailedTurnFollowsTheActiveBranch(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	rootBranch := conversation.ActiveBranchID
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	if err := s.SettleTurnByID(ctx, "turn-a", domain.TurnStateCompleted, "", testNow); err != nil {
		t.Fatal(err)
	}
	child := domain.ConversationBranch{
		ID: "held-child", ConversationID: conversation.ID, SessionID: session.ID,
		ProviderConversationID: "thread-held-child", ParentBranchID: rootBranch,
		ForkAfterTurnID: "turn-a", ForkAfterSequence: 2,
	}
	if err := s.CreateConversationBranch(ctx, child, testNow); err != nil {
		t.Fatal(err)
	}
	activateTestBranch(t, s, session, conversation, child.ID, child.ProviderConversationID, "generation-child")
	appendBranchPrompt(t, s, session, conversation, "generation-child", "b", "B")
	if err := s.SettleTurnByID(ctx, "turn-b", domain.TurnStateFailed, "You've hit your usage limit.", testNow.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if got, err := s.ConversationQueueHeldByFailedTurn(ctx, conversation.ID); err != nil || !got {
		t.Fatalf("failure on the active branch = %v, %v, want it to hold the queue", got, err)
	}
	activateTestBranch(t, s, session, conversation, rootBranch, "thread-root", "generation-root-2")
	if got, err := s.ConversationQueueHeldByFailedTurn(ctx, conversation.ID); err != nil || got {
		t.Fatalf("failure on an inactive branch = %v, %v, want it ignored", got, err)
	}
}

func TestSelectConversationLivenessForSessionsTracksWriteAndRunningTool(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	liveAt := testNow.Add(3 * time.Minute)
	if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID:             "act-cmd-1",
		ProviderItemID: "item-cmd-1",
		TurnID:         "turn-a",
		Kind:           domain.ActivityKindCommand,
		Status:         domain.ActivityStatusRunning,
		Summary:        "go test ./...",
	}, liveAt); err != nil {
		t.Fatal(err)
	}
	got, err := s.SelectConversationLivenessForSessions(ctx, []domain.SessionID{session.ID, "missing"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got["missing"]; ok {
		t.Fatal("missing session reported liveness")
	}
	life := got[session.ID]
	if !life.HasRunningTool {
		t.Fatalf("HasRunningTool = false, want true (%+v)", life)
	}
	if !life.LastLifeAt.Equal(liveAt) {
		t.Fatalf("LastLifeAt = %v, want %v", life.LastLifeAt, liveAt)
	}
	doneAt := liveAt.Add(time.Minute)
	if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID:             "act-cmd-1",
		ProviderItemID: "item-cmd-1",
		TurnID:         "turn-a",
		Kind:           domain.ActivityKindCommand,
		Status:         domain.ActivityStatusCompleted,
		Summary:        "go test ./...",
	}, doneAt); err != nil {
		t.Fatal(err)
	}
	got, err = s.SelectConversationLivenessForSessions(ctx, []domain.SessionID{session.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got[session.ID].HasRunningTool {
		t.Fatalf("completed tool still reported HasRunningTool = true")
	}
	if !got[session.ID].LastLifeAt.Equal(doneAt) {
		t.Fatalf("LastLifeAt = %v, want %v", got[session.ID].LastLifeAt, doneAt)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID:             "act-cmd-2",
		ProviderItemID: "item-cmd-2",
		TurnID:         "turn-a",
		Kind:           domain.ActivityKindCommand,
		Status:         domain.ActivityStatusPending,
		Summary:        "command of a background subagent",
	}, doneAt); err != nil {
		t.Fatal(err)
	}
	got, err = s.SelectConversationLivenessForSessions(ctx, []domain.SessionID{session.ID})
	if err != nil {
		t.Fatal(err)
	}
	if !got[session.ID].HasRunningTool {
		t.Fatal("pending command not reported as a running tool")
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID:             "act-retry-1",
		ProviderItemID: "item-retry-1",
		TurnID:         "turn-a",
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusRunning,
		Summary:        "Reconnecting to Claude, attempt 2 of 10.",
		Detail:         []byte(`{"event":"provider.failure"}`),
	}, doneAt.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	got, err = s.SelectConversationLivenessForSessions(ctx, []domain.SessionID{session.ID})
	if err != nil {
		t.Fatal(err)
	}
	if !got[session.ID].LastLifeAt.Equal(doneAt) {
		t.Fatalf("retry notice moved LastLifeAt to %v, want %v", got[session.ID].LastLifeAt, doneAt)
	}
}
