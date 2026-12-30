package store_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestSetTurnAutoResumeRefusalPreservesConsumedConsent(t *testing.T) {
	for _, priorError := range []string{"", "original refusal"} {
		name := "cancelled"
		if priorError != "" {
			name = "already refused"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			s, session, conversation := seededChatConversation(t)
			appendBranchPrompt(t, s, session, conversation, "generation-root", "limited", "finish this task")
			if err := s.SettleTurnByID(ctx, "turn-limited", domain.TurnStateFailed, "Usage limit reached; resets in 1 hour", testNow); err != nil {
				t.Fatal(err)
			}
			reset := testNow.Add(time.Hour)
			if err := s.SetTurnAutoResume(ctx, conversation.ID, "turn-limited", &reset, true, ""); err != nil {
				t.Fatal(err)
			}
			if err := s.SetTurnAutoResume(ctx, conversation.ID, "turn-limited", nil, false, priorError); err != nil {
				t.Fatal(err)
			}
			staleReset := reset.Add(time.Hour)
			if err := s.SetTurnAutoResume(ctx, conversation.ID, "turn-limited", &staleReset, false, "stale scheduler refusal"); err != nil {
				t.Fatal(err)
			}
			source, err := s.TurnByID(ctx, "turn-limited")
			if err != nil || source.UsageLimit == nil {
				t.Fatalf("source = %+v, %v", source, err)
			}
			limit := source.UsageLimit
			if limit.AutoResume || limit.ResumeError != priorError || limit.ResetsAt == nil || !limit.ResetsAt.Equal(reset) {
				t.Fatalf("stale refusal changed consumed intent: %+v", limit)
			}
		})
	}
}

// ACP history replays a failed turn without its error. The live refusal is what
// classifies a usage limit, so the replay must not erase it.
func TestSettleTurnReplayKeepsUsageLimitRefusal(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "limited", "finish this task")
	if err := s.BindTurnToProvider(ctx, "turn-limited", "provider-limited", testNow); err != nil {
		t.Fatal(err)
	}
	const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
	if err := s.SettleTurn(ctx, conversation.ID, "provider-limited", domain.TurnStateFailed, refusal, testNow); err != nil {
		t.Fatal(err)
	}
	if err := s.SettleTurn(ctx, conversation.ID, "provider-limited", domain.TurnStateFailed, "", testNow.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	source, err := s.TurnByID(ctx, "turn-limited")
	if err != nil || source.ErrorMessage != refusal || source.UsageLimit == nil || source.UsageLimit.ResetsAt == nil {
		t.Fatalf("replay erased the usage-limit refusal: %+v, %v", source, err)
	}
}

func TestUsageLimitHoldIsNotRestoredByAReplay(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "limited", "finish this task")
	mustNoError(t, s.BindTurnToProvider(ctx, "turn-limited", "provider-limited", testNow))
	appendBranchPrompt(t, s, session, conversation, "generation-root", "waiting", "queued prompt")
	const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
	mustNoError(t, s.SettleTurn(ctx, conversation.ID, "provider-limited", domain.TurnStateFailed, refusal, testNow))
	if held, err := s.ConversationQueueHeld(ctx, conversation.ID, testNow); err != nil || !held {
		t.Fatalf("queue held = %v, %v after a usage-limit failure", held, err)
	}
	mustNoError(t, s.ReleaseConversationQueue(ctx, conversation.ID))
	mustNoError(t, s.SettleTurn(ctx, conversation.ID, "provider-limited", domain.TurnStateFailed, "", testNow.Add(time.Minute)))
	mustNoError(t, s.SettleOrphanedTurns(ctx, session.ID, conversation.ID, testNow))
	if held, err := s.ConversationQueueHeld(ctx, conversation.ID, testNow); err != nil || held {
		t.Fatalf("queue held = %v, %v after replaying the released failure", held, err)
	}
}

func TestOnlyAUsageLimitFailureHoldsTheQueue(t *testing.T) {
	ctx := context.Background()
	const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
	for _, tc := range []struct {
		name    string
		state   domain.TurnState
		message string
		held    bool
	}{
		{"usage limit", domain.TurnStateFailed, refusal, true},
		{"another failure", domain.TurnStateFailed, "API Error: 529 overloaded", false},
		{"interrupted", domain.TurnStateInterrupted, refusal, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, session, conversation := seededChatConversation(t)
			appendBranchPrompt(t, s, session, conversation, "generation-root", "prompt", "finish this task")
			mustNoError(t, s.BindTurnToProvider(ctx, "turn-prompt", "provider-prompt", testNow))
			mustNoError(t, s.SettleTurn(ctx, conversation.ID, "provider-prompt", tc.state, tc.message, testNow))
			if held, err := s.ConversationQueueHeld(ctx, conversation.ID, testNow); err != nil || held != tc.held {
				t.Fatalf("queue held = %v, %v, want %v", held, err, tc.held)
			}
		})
	}
}

func TestCleanupKeepsOnlyAHeldQueueThatIsMovingAccounts(t *testing.T) {
	ctx := context.Background()
	const drain, interrupt = domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionInterrupt
	for _, tc := range []struct {
		name         string
		target       string
		mode         domain.SessionMode
		policy       domain.SessionInterfaceTransitionPolicy
		phase        domain.SessionInterfaceTransitionPhase
		released     bool
		otherSession bool
		want         domain.TurnState
	}{
		{"account move", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionDraining, false, false, domain.TurnStateQueued},
		{"account move starting the new agent", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionActivating, false, false, domain.TurnStateQueued},
		{"account move, hold released", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionDraining, true, false, domain.TurnStateFailed},
		{"another session's account move", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionDraining, false, true, domain.TurnStateFailed},
		{"account move that stops the turn", "acct-b", domain.SessionModeChat, interrupt, domain.SessionInterfaceTransitionDraining, false, false, domain.TurnStateFailed},
		{"cancelled account move", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionCancelled, false, false, domain.TurnStateFailed},
		{"completed account move", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionCompleted, false, false, domain.TurnStateFailed},
		{"failed account move", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionFailed, false, false, domain.TurnStateFailed},
		{"account move that needs recovery", "acct-b", domain.SessionModeChat, drain, domain.SessionInterfaceTransitionRecovery, false, false, domain.TurnStateFailed},
		{"terminal switch", "", domain.SessionModeTUI, drain, domain.SessionInterfaceTransitionDraining, false, false, domain.TurnStateFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, session, conversation := seededChatConversation(t)
			other, err := s.CreateConversation(ctx, "conversation-other", domain.ConversationScopeProject, "branches", session.ID, testNow)
			mustNoError(t, err)
			appendBranchPrompt(t, s, session, conversation, "generation-root", "limited", "finish this task")
			const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
			mustNoError(t, s.SettleTurnByID(ctx, "turn-limited", domain.TurnStateFailed, refusal, testNow))
			for queued, id := range map[string]string{"held": conversation.ID, "running": conversation.ID, "elsewhere": other.ID} {
				if _, err := s.AppendUserMessage(ctx, id, session.ID, "generation-root", domain.ConversationMessage{
					ID: "message-" + queued, Origin: domain.MessageOriginAutomation, Text: queued, ClientMessageID: "client-" + queued,
				}, "turn-"+queued, testNow); err != nil {
					t.Fatal(err)
				}
			}
			mustNoError(t, s.BindTurnToProvider(ctx, "turn-running", "provider-running", testNow))
			if tc.released {
				mustNoError(t, s.ReleaseConversationQueue(ctx, conversation.ID))
			}
			moving := session
			if tc.otherSession {
				rec := sampleRecord("branches")
				rec.Mode = domain.SessionModeChat
				moving, err = s.CreateSession(ctx, rec)
				mustNoError(t, err)
			}
			_, created, err := s.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
				ID: "move", SessionID: moving.ID, SourceMode: domain.SessionModeChat, TargetMode: tc.mode, Policy: tc.policy,
				HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict, Phase: domain.SessionInterfaceTransitionRequested,
				TargetAccountID: tc.target, CreatedAt: testNow, UpdatedAt: testNow,
			})
			if err != nil || !created {
				t.Fatalf("transition: created=%v err=%v", created, err)
			}
			if ok, err := s.AdvanceSessionInterfaceTransition(ctx, "move", domain.SessionInterfaceTransitionRequested, tc.phase, "", "", "", testNow); err != nil || !ok {
				t.Fatalf("advance transition: %v, %v", ok, err)
			}

			if owned, err := s.CleanupOwnedControllerWork(ctx, session.ID, conversation.ID, "generation-root", false, testNow); err != nil || !owned {
				t.Fatalf("cleanup = %v, %v", owned, err)
			}
			for id, want := range map[string]domain.TurnState{
				"turn-held": tc.want, "turn-elsewhere": domain.TurnStateFailed, "turn-running": domain.TurnStateFailed,
			} {
				if turn, err := s.TurnByID(ctx, id); err != nil || turn.State != want {
					t.Fatalf("%s = %q, %v, want %q", id, turn.State, err, want)
				}
			}
		})
	}
}

func TestQueueHoldCountsOnlyWhileItsTurnIsVisible(t *testing.T) {
	ctx := context.Background()
	const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
	s, session, conversation := seededChatConversation(t)
	held := func(want bool, step string) {
		t.Helper()
		if got, err := s.ConversationQueueHeld(ctx, conversation.ID, testNow); err != nil || got != want {
			t.Fatalf("queue held = %v, %v after %s, want %v", got, err, step, want)
		}
	}
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "A")
	appendBranchPrompt(t, s, session, conversation, "generation-root", "limited", "finish this task")
	mustNoError(t, s.SettleTurnByID(ctx, "turn-limited", domain.TurnStateFailed, refusal, testNow))
	held(true, "the usage limit")

	sibling := domain.ConversationBranch{
		ID: "sibling", ConversationID: conversation.ID, SessionID: session.ID,
		ProviderConversationID: "thread-sibling", ParentBranchID: conversation.ActiveBranchID,
		ForkAfterTurnID: "turn-a", ReplacedTurnID: "turn-limited", ForkAfterSequence: 1,
	}
	mustNoError(t, s.CreateConversationBranch(ctx, sibling, testNow))
	activateTestBranch(t, s, session, conversation, sibling.ID, sibling.ProviderConversationID, "generation-sibling")
	held(false, "switching to a sibling branch")
	activateTestBranch(t, s, session, conversation, conversation.ActiveBranchID, "thread-root", "generation-root")
	held(true, "switching back")

	_, err := s.RollbackTurns(ctx, conversation.ID, "turn-limited", testNow)
	mustNoError(t, err)
	held(false, "undoing the limited turn")
}

func TestHeldQueueControllerSettlement(t *testing.T) {
	for _, tc := range []struct {
		mode     string
		queued   domain.TurnState
		reserved domain.TurnState
		running  domain.TurnState
	}{
		{"provider exit", domain.TurnStateQueued, domain.TurnStateFailed, domain.TurnStateFailed},
		{"cold restart", domain.TurnStateQueued, domain.TurnStateFailed, domain.TurnStateFailed},
		{"explicit quit", domain.TurnStateCancelled, domain.TurnStateInterrupted, domain.TurnStateInterrupted},
		{"different branch", domain.TurnStateFailed, domain.TurnStateFailed, domain.TurnStateFailed},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			ctx := t.Context()
			s, session, conversation := seededChatConversation(t)
			generation := "generation-root"
			appendBranchPrompt(t, s, session, conversation, generation, "limited", "original request")
			if tc.mode == "different branch" {
				// Fork before the limited turn. Its stored hold and failure are
				// both outside the active branch's visible history.
				branch := domain.ConversationBranch{
					ID: "earlier-fork", ConversationID: conversation.ID, SessionID: session.ID,
					ParentBranchID: conversation.ActiveBranchID, ProviderConversationID: "thread-fork",
				}
				generation = "generation-fork"
				mustNoError(t, s.CreateConversationBranch(ctx, branch, testNow))
				activateTestBranch(t, s, session, conversation, branch.ID, branch.ProviderConversationID, generation)
			}
			for _, name := range []string{"queued", "reserved", "running"} {
				appendBranchPrompt(t, s, session, conversation, generation, name, name+" prompt")
			}
			if _, err := s.ReserveQueuedTurnForPromotion(ctx, conversation.ID, "turn-reserved", testNow); err != nil {
				t.Fatalf("reserve queued delivery: %v", err)
			}
			mustNoError(t, s.BindTurnToProvider(ctx, "turn-running", "provider-running", testNow))
			const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
			mustNoError(t, s.SettleTurnByID(ctx, "turn-limited", domain.TurnStateFailed, refusal, testNow))
			if held, err := s.ConversationQueueHeld(ctx, conversation.ID, testNow); err != nil || held != (tc.mode != "different branch") {
				t.Fatalf("stored hold before cleanup = %v, %v", held, err)
			}
			switch tc.mode {
			case "cold restart":
				mustNoError(t, s.SettleOrphanedTurns(ctx, session.ID, conversation.ID, testNow))
			case "explicit quit":
				if owned, err := s.CleanupOwnedControllerWorkForQuit(ctx, session.ID, conversation.ID, generation, testNow); err != nil || !owned {
					t.Fatalf("quit cleanup = %v, %v", owned, err)
				}
			default:
				if owned, err := s.CleanupOwnedControllerWork(ctx, session.ID, conversation.ID, generation, true, testNow); err != nil || !owned {
					t.Fatalf("provider exit cleanup = %v, %v", owned, err)
				}
			}
			for id, want := range map[string]domain.TurnState{
				"turn-queued": tc.queued, "turn-reserved": tc.reserved, "turn-running": tc.running,
			} {
				if turn, err := s.TurnByID(ctx, id); err != nil || turn.State != want {
					t.Errorf("%s = %q, %v, want %q", id, turn.State, err, want)
				}
			}
		})
	}
}

func TestQueueHoldFollowsTheTurnThatOwnsIt(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	for i, name := range []string{"older", "limited", "later", "newest"} {
		created, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "generation-root", domain.ConversationMessage{
			ID: "message-" + name, Origin: domain.MessageOriginHuman, Text: name, ClientMessageID: "client-" + name,
		}, "turn-"+name, testNow.Add(time.Duration(i)*time.Minute))
		if err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", name, created, err)
		}
		mustNoError(t, s.BindTurnToProvider(ctx, "turn-"+name, "provider-"+name, testNow))
	}
	const refusal = "You've hit your session limit · resets 12pm (Asia/Calcutta)"
	held := func(want bool, step string) {
		t.Helper()
		if got, err := s.ConversationQueueHeld(ctx, conversation.ID, testNow); err != nil || got != want {
			t.Fatalf("queue held = %v, %v after %s, want %v", got, err, step, want)
		}
	}
	later := testNow.Add(time.Hour)
	mustNoError(t, s.SettleTurn(ctx, conversation.ID, "provider-limited", domain.TurnStateFailed, refusal, later))
	held(true, "the usage limit")
	mustNoError(t, s.ReleaseConversationQueueAfterTurn(ctx, conversation.ID, "provider-older"))
	held(true, "an older turn completed")
	mustNoError(t, s.ReleaseConversationQueueAfterTurn(ctx, conversation.ID, "provider-later"))
	held(false, "a later turn completed")

	mustNoError(t, s.SettleTurn(ctx, conversation.ID, "provider-newest", domain.TurnStateFailed, refusal, later))
	mustNoError(t, s.ReleaseConversationQueueAfterTurn(ctx, conversation.ID, "provider-later"))
	held(true, "a replayed completion")
	mustNoError(t, s.ReleaseConversationQueueHeldBy(ctx, conversation.ID, "turn-limited"))
	held(true, "releasing another turn's hold")
	mustNoError(t, s.ReleaseConversationQueueHeldBy(ctx, conversation.ID, "turn-newest"))
	held(false, "releasing its own hold")
}

// A resumed Codex thread replays a turn the dead controller left in progress as
// interrupted, with no error. Nobody interrupted it, so the failure must stay.
func TestSettleTurnInterruptedReplayKeepsStoredFailure(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "crashed", "finish this task")
	if err := s.BindTurnToProvider(ctx, "turn-crashed", "provider-crashed", testNow); err != nil {
		t.Fatal(err)
	}
	const reason = "controller ended before the turn completed"
	if err := s.SettleTurn(ctx, conversation.ID, "provider-crashed", domain.TurnStateFailed, reason, testNow); err != nil {
		t.Fatal(err)
	}
	if err := s.SettleTurn(ctx, conversation.ID, "provider-crashed", domain.TurnStateInterrupted, "", testNow.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	turn, err := s.TurnByID(ctx, "turn-crashed")
	if err != nil || turn.State != domain.TurnStateFailed || turn.ErrorMessage != reason {
		t.Fatalf("interrupted replay replaced the stored failure: %+v, %v", turn, err)
	}
}

func TestAppendAutoResumeRetryRequiresDueConsent(t *testing.T) {
	for _, state := range []string{"due", "future", "cancelled", "changed account", "failed insert"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			s := newTestStore(t)
			session, conversation := seedAccountAutoResume(t, s, domain.HarnessCodex)
			sourceID := "turn-" + string(session.ID)
			armed, err := s.TurnByID(ctx, sourceID)
			mustNoError(t, err)
			now := testNow.Add(2 * time.Hour)
			msg := domain.ConversationMessage{ID: "auto-message", Origin: domain.MessageOriginHuman, Text: "finish this task"}
			switch state {
			case "future":
				now = testNow.Add(30 * time.Minute)
			case "cancelled":
				mustNoError(t, s.SetTurnAutoResume(ctx, conversation.ID, sourceID, nil, false, ""))
			case "changed account":
				mustNoError(t, s.BindSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderCodex, "account-a", testNow.Add(-time.Minute)))
				mustNoError(t, s.BindSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderCodex, "account-b", testNow.Add(time.Minute)))
			case "failed insert":
				msg.ID = "message-" + string(session.ID)
			}
			created, err := s.AppendAutoResumeRetryUserMessage(ctx, conversation.ID, session.ID, "generation-root", msg, "auto-retry", sourceID, armed.UsageLimit.ArmVersion, now)
			if state == "due" {
				if err != nil || !created {
					t.Fatalf("due retry: created=%v err=%v", created, err)
				}
			} else if err == nil || created {
				t.Fatalf("ineligible retry: created=%v err=%v", created, err)
			}
			if state == "changed account" && !errors.Is(err, ports.ErrAgentAccountChanged) {
				t.Fatalf("changed account error = %v", err)
			}
			if state == "future" && !errors.Is(err, domain.ErrConversationAutoResumeNotDue) {
				t.Fatalf("future reset error = %v", err)
			}
			_, found, lookupErr := s.RetryTurnIDForSource(ctx, conversation.ID, sourceID)
			if lookupErr != nil || found != (state == "due") {
				t.Fatalf("retry receipt: found=%v err=%v", found, lookupErr)
			}
			source, err := s.TurnByID(ctx, sourceID)
			if err != nil {
				t.Fatal(err)
			}
			wantArmed := state == "future" || state == "failed insert"
			if source.UsageLimit.AutoResume != wantArmed {
				t.Fatalf("consent=%v want=%v", source.UsageLimit.AutoResume, wantArmed)
			}
		})
	}
}

func TestSetTurnAutoResumeRefusalValidatesTurnOwnership(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "limited", "finish this task")
	for _, tc := range []struct {
		name, conversationID, turnID string
	}{
		{"missing turn", conversation.ID, "missing"},
		{"wrong conversation", "other-conversation", "turn-limited"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := s.SetTurnAutoResume(ctx, tc.conversationID, tc.turnID, nil, false, "refused"); !errors.Is(err, domain.ErrNoConversationTurn) {
				t.Fatalf("refusal = %v, want ErrNoConversationTurn", err)
			}
		})
	}
}

func TestRetryPromptDistinguishesMissingPromptFromReadFailure(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "failed", "retry this task")
	if err := s.SettleTurnByID(ctx, "turn-failed", domain.TurnStateFailed, "source failed", testNow); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, conversationID, turnID string
	}{
		{"missing turn", conversation.ID, "missing"},
		{"wrong conversation", "other-conversation", "turn-failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := s.RetryPrompt(ctx, tc.conversationID, tc.turnID); !errors.Is(err, domain.ErrNoConversationTurn) {
				t.Fatalf("RetryPrompt = %v, want ErrNoConversationTurn", err)
			}
		})
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.RetryPrompt(cancelled, conversation.ID, "turn-failed"); !errors.Is(err, context.Canceled) || errors.Is(err, domain.ErrNoConversationTurn) {
		t.Fatalf("RetryPrompt = %v, want preserved context cancellation", err)
	}
}
