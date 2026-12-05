package review

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// botProjects has no projects, only bots: a bot's worker takes its reviewer
// from its bot.
type botProjects struct{ bot domain.Bot }

func (botProjects) GetProject(context.Context, string) (domain.ProjectRecord, bool, error) {
	return domain.ProjectRecord{}, false, nil
}

func (p botProjects) GetBot(_ context.Context, id domain.BotID) (domain.Bot, bool, error) {
	return p.bot, id == p.bot.ID, nil
}

type sessionsByID map[domain.SessionID]domain.SessionRecord

func (s sessionsByID) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := s[id]
	return rec, ok, nil
}

func botWorker() domain.SessionRecord {
	worker := liveWorker()
	worker.ID, worker.ProjectID, worker.BotID = "b-1", "", "bot-1"
	worker.Harness = domain.HarnessCodex
	return worker
}

func TestReviewerSelectionBotWorkerUsesBotReviewer(t *testing.T) {
	worker := botWorker()
	projects := botProjects{bot: domain.Bot{ID: "bot-1", Settings: domain.BotSettings{Reviewers: []domain.ReviewerConfig{{
		Harness: domain.ReviewerOpenCode, AgentConfig: domain.AgentConfig{Model: "m1"},
	}}}}}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, prAt("sha1"), projects, &fakeLauncher{})
	harness, config, err := eng.reviewerSelection(context.Background(), worker)
	if err != nil || harness != domain.ReviewerOpenCode || config.Model != "m1" {
		t.Fatalf("selection = %q %+v %v, want the bot's opencode reviewer", harness, config, err)
	}
}

// Bot sessions all have no project, so the requester must be of the
// worker's own bot.
func TestTriggerRefusesRequesterFromAnotherBot(t *testing.T) {
	worker := botWorker()
	other := domain.SessionRecord{ID: "home-2", BotID: "bot-2", Kind: domain.KindBot}
	project := domain.SessionRecord{ID: "orch-1", ProjectID: "", Kind: domain.KindOrchestrator}
	sessions := sessionsByID{worker.ID: worker, other.ID: other, project.ID: project}
	eng := newEngineForTest(&fakeStore{}, sessions, prAt("sha1"), botProjects{}, &fakeLauncher{})
	for _, requester := range []domain.SessionID{other.ID, project.ID} {
		_, err := eng.TriggerWithOptions(context.Background(), worker.ID, TriggerOptions{Source: domain.ReviewTriggerAgent, RequesterSessionID: requester})
		if !errors.Is(err, ErrInvalid) {
			t.Fatalf("requester %s: err = %v, want ErrInvalid", requester, err)
		}
	}
}
