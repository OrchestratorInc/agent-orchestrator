package chat_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func TestUsageLimitPromptIsScheduledToResumeAsItFails(t *testing.T) {
	h := newHarness(t)
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if source.UsageLimit == nil || !source.UsageLimit.AutoResume || source.UsageLimit.ResetsAt == nil {
		t.Fatalf("limited prompt = %+v, want scheduled at its reset", source.UsageLimit)
	}
	resumes, err := h.st.UsageLimitResumes(context.Background(), []domain.SessionID{testSession, "other"})
	if err != nil || len(resumes) != 1 || !resumes[testSession].Equal(*source.UsageLimit.ResetsAt) {
		t.Fatalf("card resume times = %v, %v, want %s for the session", resumes, err, source.UsageLimit.ResetsAt)
	}
	other := failUsageLimitedTurn(t, h, "Usage limit reached. Resets tomorrow.")
	if other.UsageLimit == nil || other.UsageLimit.AutoResume {
		t.Fatalf("prompt without a known reset = %+v, want unscheduled", other.UsageLimit)
	}
}

// The resume survives a daemon restart and starts an agent that exited meanwhile.
func TestUsageLimitResumeAfterRestartStartsTheExitedAgent(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	project, _, err := h.st.GetProject(ctx, string(testProject))
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := sqlite.OpenPreMigrated(project.Path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reopened.Close() })
	provider := newFakeConversation()
	provider.turnSeq = 1
	restarted := chatsvc.New(chatsvc.Options{
		Store: reopened, Reader: fullSnapshotReader(reopened), Sessions: reopened,
		Drivers: fakeRegistry{driver: fakeDriver{conv: provider}}, NewID: uuid.NewString, Now: h.now,
	})
	t.Cleanup(func() { _ = restarted.Stop(ctx, testSession) })
	starts := 0
	restarted.SetResumeAgentCallback(func(ctx context.Context, id domain.SessionID) error {
		starts++
		_, err := restarted.Start(ctx, chatsvc.StartConfig{SessionID: id, ProjectID: testProject,
			Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1"})
		return err
	})
	if err := restarted.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	if starts != 0 || len(provider.sentMessages()) != 0 {
		t.Fatal("resumed before the reset")
	}
	h.advance(time.Minute)
	if err := restarted.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	if starts != 1 || len(provider.sentMessages()) != 1 || provider.sentMessages()[0].Text != "finish this task" {
		t.Fatalf("starts = %d, sends = %+v", starts, provider.sentMessages())
	}
	after, err := reopened.TurnByID(ctx, source.ID)
	if err != nil || after.UsageLimit.AutoResume || after.UsageLimit.ResumeError != "" {
		t.Fatalf("source = %+v, %v", after.UsageLimit, err)
	}
}

func TestUsageLimitRefusedAgainIsRescheduledThenLeftForAPerson(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	turn := failUsageLimitedTurnAt(t, h, unknownResetLimit, h.now().Add(time.Minute))
	for resume := 1; resume <= 3; resume++ {
		if !turn.UsageLimit.AutoResume {
			t.Fatalf("refusal %d was not rescheduled: %+v", resume, turn.UsageLimit)
		}
		h.advance(2 * time.Minute)
		if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
			t.Fatal(err)
		}
		retryID, found, err := h.st.RetryTurnIDForSource(ctx, turn.ConversationID, turn.ID)
		if err != nil || !found {
			t.Fatalf("resume %d: retry = %v, %v", resume, found, err)
		}
		retry, err := h.st.TurnByID(ctx, retryID)
		if err != nil {
			t.Fatal(err)
		}
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retry.ProviderTurnID,
			TurnState: domain.TurnStateFailed, Err: errors.New(unknownResetLimit), UsageLimitResetsAt: h.now().Add(time.Minute)})
		turn = settledFailedTurn(t, h, retryID)
	}
	if turn.UsageLimit == nil || turn.UsageLimit.AutoResume {
		t.Fatalf("fourth refusal = %+v, want it left for a person", turn.UsageLimit)
	}
	if got := len(h.conv.sentMessages()); got != 4 {
		t.Fatalf("sends = %d, want the prompt and three resumes", got)
	}
}

func TestUsageLimitResumeSkipsTerminatedAndStoppedSessions(t *testing.T) {
	for _, tc := range []struct {
		name string
		stop func(*testing.T, *harness)
	}{
		{"terminated", func(t *testing.T, h *harness) {
			record, _, err := h.st.GetSession(context.Background(), testSession)
			if err != nil {
				t.Fatal(err)
			}
			record.IsTerminated = true
			if err := h.st.UpdateSession(context.Background(), record); err != nil {
				t.Fatal(err)
			}
		}},
		{"stopped by a person", func(t *testing.T, h *harness) {
			if err := h.st.DisarmSessionAutoResume(context.Background(), testSession); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			ctx := context.Background()
			failUsageLimitedTurn(t, h, timedUsageLimit)
			tc.stop(t, h)
			starts := 0
			h.svc.SetResumeAgentCallback(func(context.Context, domain.SessionID) error {
				starts++
				return nil
			})
			h.advance(time.Minute)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
				t.Fatal(err)
			}
			if starts != 0 || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("starts = %d, sends = %d: resumed a session it must leave alone", starts, len(h.conv.sentMessages()))
			}
		})
	}
}

// Prompts limited before they were scheduled as they failed are scheduled once.
func TestUsageLimitArmsPromptsLimitedEarlier(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.st.DisarmSessionAutoResume(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if resumes, err := h.st.UsageLimitResumes(ctx, []domain.SessionID{testSession}); err != nil || len(resumes) != 0 {
		t.Fatalf("card resume times after a stop = %v, %v", resumes, err)
	}
	if err := h.svc.ArmUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	after, err := h.st.TurnByID(ctx, source.ID)
	if err != nil || !after.UsageLimit.AutoResume {
		t.Fatalf("earlier limited prompt = %+v, %v", after.UsageLimit, err)
	}
}

// Resuming the refused request on another agent is a person taking it over.
func TestUsageLimitResumeOnAnotherAgentTakesBackTheScheduledResume(t *testing.T) {
	h, _, _ := newEditHarness(t, false, ports.ChatCapabilityImages)
	ctx := context.Background()
	limited := failUsageLimitedTurn(t, h, timedUsageLimit)
	if !limited.UsageLimit.AutoResume {
		t.Fatalf("limited prompt = %+v, want scheduled", limited.UsageLimit)
	}
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, ResumeTurnID: limited.ID, IdempotencyKey: "switch"}
	message := ports.ChatUserMessage{Text: "Carry on.", Origin: domain.MessageOriginHuman, ClientMessageID: "resume"}
	if _, switched, err := switchAndSend(ctx, h, testSession, request, message); err != nil || !switched {
		t.Fatalf("resume on another agent = switched %v, %v", switched, err)
	}
	if after, err := h.st.TurnByID(ctx, limited.ID); err != nil || after.UsageLimit.AutoResume || after.UsageLimit.ResumeError != "" {
		t.Fatalf("source = %+v, %v, want its scheduled resume off without an error", after.UsageLimit, err)
	}
}
