package session

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestOrchestratorGreetingPromptUsesNameObjectiveAndQuestionTool(t *testing.T) {
	project := domain.ProjectRecord{DisplayName: "orchestrator-3"}
	project.Config.Identity = &domain.OrchestratorIdentity{Name: "QA Engineer", Objective: "Test every PR I open end to end.", SetUp: true}
	got := orchestratorGreetingPrompt(project)
	for _, want := range []string{"routine list", "follow-up list", "Your name: QA Engineer", "Your objective: Test every PR I open end to end.", "ask-the-user question tool", "Do not start any work"} {
		if !strings.Contains(got, want) {
			t.Fatalf("greeting prompt is missing %q:\n%s", want, got)
		}
	}
}

func TestOrchestratorGreetingPromptWithoutObjectiveAsksWhatToWorkToward(t *testing.T) {
	project := domain.ProjectRecord{DisplayName: "orchestrator-3"}
	project.Config.Identity = &domain.OrchestratorIdentity{SetUp: true}
	got := orchestratorGreetingPrompt(project)
	if !strings.Contains(got, "Your name: orchestrator-3") || !strings.Contains(got, "Your objective: none yet.") || !strings.Contains(got, "ask what you should work toward") {
		t.Fatalf("greeting prompt without an objective:\n%s", got)
	}
}

type greetingCommander struct {
	*fakeCommander
	notes chan [2]string
}

func (c *greetingCommander) SendWithClientMessageID(_ context.Context, _ domain.SessionID, text, id string) error {
	c.notes <- [2]string{text, id}
	return nil
}

func TestOrchestratorGreetingEachChatStart(t *testing.T) {
	st := newFakeStore()
	project := domain.ProjectRecord{ID: "qa"}
	project.Config.Identity = &domain.OrchestratorIdentity{SetUp: true, Objective: "Test my PRs"}
	st.projects["qa"] = project
	c := &greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 4)}
	svc := &Service{store: st, manager: c}
	sess := domain.Session{SessionRecord: domain.SessionRecord{ID: "qa-1", ProjectID: "qa", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}}
	svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV1 })
	svc.greetReturningOrchestrator(t.Context(), sess)
	svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
	seen := map[string]bool{}
	for i := 0; i < 3; i++ {
		if i == 0 {
			svc.greetOrchestrator(t.Context(), project, sess, true)
		} else {
			svc.greetReturningOrchestrator(t.Context(), sess)
		}
		select {
		case note := <-c.notes:
			for _, want := range []string{"routine list qa --json", "follow-up list --json", "plain words", "PRs actually watched", "plan to watch", "paused routines"} {
				if !strings.Contains(note[0], want) {
					t.Fatalf("missing %s in %s", want, note[0])
				}
			}
			if strings.Contains(note[0], "ask what to do first") != (i == 0) || seen[note[1]] || !strings.HasPrefix(note[1], OrchestratorGreetingMessagePrefix) {
				t.Fatalf("unexpected greeting: %v", note)
			}
			seen[note[1]] = true
		case <-time.After(time.Second):
			t.Fatal("no startup summary")
		}
	}
	project.Config.Paused = true
	svc.greetOrchestrator(t.Context(), project, sess, false)
	select {
	case <-c.notes:
		t.Fatal("paused bot greeted")
	case <-time.After(30 * time.Millisecond):
	}
}

func TestOrchestratorGreetingStatesPRWatchLimit(t *testing.T) {
	project := domain.ProjectRecord{DisplayName: "qa"}
	project.Config.Identity = &domain.OrchestratorIdentity{Name: "QA Engineer", Objective: "Test my PRs.", PRWatch: true, SetUp: true}
	if got := orchestratorGreetingPrompt(project); !strings.Contains(got, "up to 5 PRs at a time") || !strings.Contains(got, "watch more or all of their PRs") {
		t.Fatalf("greeting should state the default limit:\n%s", got)
	}
	project.Config.Identity.PRWatchLimit = domain.MaxWatchedPRs
	if got := orchestratorGreetingPrompt(project); !strings.Contains(got, "up to 50 PRs at a time") {
		t.Fatalf("greeting should state the raised limit:\n%s", got)
	}
	project.Config.Identity.PRWatch = false
	if got := orchestratorGreetingPrompt(project); strings.Contains(got, "PRs at a time") {
		t.Fatalf("an orchestrator without PR watch should not mention a limit:\n%s", got)
	}
}
