package autoreview

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// botReviewStore is fakeStore with bots. A bot's worker has no project, so
// GetProject never answers for it.
type botReviewStore struct {
	*fakeStore
	bot domain.Bot
}

func (s *botReviewStore) GetProject(context.Context, string) (domain.ProjectRecord, bool, error) {
	return domain.ProjectRecord{}, false, nil
}

func (s *botReviewStore) GetBot(_ context.Context, id domain.BotID) (domain.Bot, bool, error) {
	return s.bot, id == s.bot.ID, nil
}

// A bot's worker is reviewed automatically with its bot's reviewer.
func TestEvaluateSessionBotWorkerUsesBotReviewer(t *testing.T) {
	now := time.Date(2026, 8, 5, 12, 0, 0, 0, time.UTC)
	store := &botReviewStore{
		fakeStore: &fakeStore{
			session: domain.SessionRecord{ID: "b-1", BotID: "bot-1", Kind: domain.KindWorker, Harness: domain.HarnessCodex, AutoReviewEnabled: true, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}},
			prs:     []domain.PullRequest{{URL: "pr1", Number: 1, HeadSHA: "sha1"}},
		},
		bot: domain.Bot{ID: "bot-1", Settings: domain.BotSettings{Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerOpenCode}}}},
	}
	trigger := &fakeTrigger{}
	result, err := New(store, trigger, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "b-1")
	if err != nil || !result.Triggered {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	if trigger.harness != domain.ReviewerOpenCode {
		t.Fatalf("harness=%q, want the bot's reviewer", trigger.harness)
	}

	// With no reviewer set, the worker's own agent reviews, as in a project.
	store.bot.Settings.Reviewers = nil
	if result, err = New(store, trigger, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "b-1"); err != nil || !result.Triggered || trigger.harness != domain.ReviewerCodex {
		t.Fatalf("result=%+v err=%v harness=%q, want codex", result, err, trigger.harness)
	}

	// A deleted bot has no reviewer config.
	store.bot.ID = "gone"
	if result, err = New(store, trigger, Config{Clock: func() time.Time { return now }}).EvaluateSession(context.Background(), "b-1"); err != nil || result.Reason != "missing_reviewer_harness" {
		t.Fatalf("deleted bot: result=%+v err=%v", result, err)
	}
}
