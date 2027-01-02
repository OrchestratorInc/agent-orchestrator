package session

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	sessionmanager "github.com/OrchestratorInc/agent-orchestrator/backend/internal/session_manager"
)

func TestOrchestratorGreetingPromptUsesNameObjectiveAndQuestionTool(t *testing.T) {
	project := domain.ProjectRecord{DisplayName: "orchestrator-3"}
	project.Config.Identity = &domain.OrchestratorIdentity{Name: "QA Engineer", Objective: "Test every PR I open end to end.", SetUp: true}
	got := orchestratorGreetingPrompt(project)
	for _, want := range []string{"follow-up list", "Your name: QA Engineer", "Your objective: Test every PR I open end to end.", "If you cannot tell what the user wants", "ask-the-user question tool", "start on it at once"} {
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
	err   error
}

func (c *greetingCommander) SendWithClientMessageID(_ context.Context, _ domain.SessionID, text, id string) error {
	c.notes <- [2]string{text, id}
	return c.err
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
			want := []string{"routine list qa --json", "follow-up list --json", "only what they will get from you", "PRs you already follow", "Never explain how you work"}
			if i == 0 {
				want = []string{"Hi, I'm", "what the user will get from you", "do not skip this message", "follow-up list --json", "Never explain how you work"}
			}
			for _, want := range want {
				if !strings.Contains(note[0], want) {
					t.Fatalf("missing %s in %s", want, note[0])
				}
			}
			if strings.Contains(note[0], "start on it at once") != (i == 0) || seen[note[1]] || !strings.HasPrefix(note[1], OrchestratorGreetingMessagePrefix) {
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

type reviewTellerStore struct {
	*fakeStore
	told chan string
}

func (s *reviewTellerStore) ObjectiveReviewTold(_ context.Context, _, objective string, _ time.Time) error {
	s.told <- objective
	return nil
}

func TestAGreetingCoversAChangedObjectiveAndAReturnLeavesItToTheNote(t *testing.T) {
	st := &reviewTellerStore{fakeStore: newFakeStore(), told: make(chan string, 4)}
	project := domain.ProjectRecord{ID: "qa"}
	project.Config.Identity = &domain.OrchestratorIdentity{SetUp: true, Objective: "Test my PRs", ObjectiveReview: &domain.ObjectiveReview{At: time.Now()}}
	c := &greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 4)}
	svc := &Service{store: st, manager: c}
	svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
	ready := 0
	svc.OnObjectiveReviewReady(func() { ready++ })
	sess := domain.Session{SessionRecord: domain.SessionRecord{ID: "qa-1", ProjectID: "qa", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}}

	svc.greetOrchestrator(t.Context(), project, sess, false)
	select {
	case note := <-c.notes:
		t.Fatalf("a summary came besides the note about the objective: %v", note)
	case <-time.After(50 * time.Millisecond):
	}
	if ready != 1 || len(st.told) != 0 {
		t.Fatalf("on a return: looked %d times, told %d; want the change left to the note", ready, len(st.told))
	}

	c.err = errors.New("the chat did not start")
	svc.greetOrchestrator(t.Context(), project, sess, true)
	<-c.notes
	for deadline := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
		if _, greeting := svc.greeting.Load("qa"); !greeting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the failed greeting still counts as on its way")
		}
	}
	if len(st.told) != 0 {
		t.Fatal("a greeting that never arrived counts as told")
	}

	c.err = nil
	svc.greetOrchestrator(t.Context(), project, sess, true)
	select {
	case note := <-c.notes:
		if !strings.Contains(note[0], "Test my PRs") {
			t.Fatalf("greeting = %s", note[0])
		}
	case <-time.After(time.Second):
		t.Fatal("no greeting")
	}
	select {
	case told := <-st.told:
		if ready != 1 || told != "Test my PRs" {
			t.Fatalf("on a first greeting: looked %d times, told %q", ready, told)
		}
	case <-time.After(time.Second):
		t.Fatal("the greeting does not count as told")
	}
}

func TestANoteAboutTheObjectiveIsSentAgainAfterItsTurnFailed(t *testing.T) {
	const key = OrchestratorGreetingMessagePrefix + "mer:objective:1"
	st := &movedWorkStore{firstFocusStore: &firstFocusStore{orchestratorV2MarkerStore: &orchestratorV2MarkerStore{fakeStore: newFakeStore(), conversation: &domain.ConversationRecord{ID: "c1"}}}, noteID: key}
	c := &greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 4)}
	svc := &Service{store: st, manager: c}
	send := func() error { return svc.SendObjectiveReview(t.Context(), "mer", "mer-1", "look again", "1") }

	st.note = domain.OpeningQuestion{MessageID: key + ":t1", Lost: true}
	if err := send(); err != nil || len(c.notes) != 1 || (<-c.notes)[1] != key+":t1" {
		t.Fatalf("after a failed turn: %v; want a new message", err)
	}
	st.note = domain.OpeningQuestion{MessageID: key, Sent: true}
	if err := send(); err != nil || len(c.notes) != 0 {
		t.Fatalf("after it arrived: %v, %d messages; want none", err, len(c.notes))
	}
	svc.greeting.Store("mer", true)
	if err := send(); err == nil || len(c.notes) != 0 {
		t.Fatal("the note overtook the first greeting")
	}
}

func TestOrchestratorStartupSummaryTellsOutcomesNotMechanics(t *testing.T) {
	project := domain.ProjectRecord{ID: "pr-reviewer"}
	project.Config.Identity = &domain.OrchestratorIdentity{Name: "PR Reviewer", Objective: "Review my PRs.", PRWatch: true, SetUp: true}
	got := orchestratorStartupSummary(project)
	for _, want := range []string{"routine list pr-reviewer", "follow-up list", "only what they will get from you", "Never explain how you work"} {
		if !strings.Contains(got, want) {
			t.Fatalf("summary is missing %q:\n%s", want, got)
		}
	}
	for _, unwanted := range []string{"PRs at a time", "in local time", "next check"} {
		if strings.Contains(got, unwanted) {
			t.Fatalf("summary should not ask to explain %q:\n%s", unwanted, got)
		}
	}
}

func TestOrchestratorGreetingForAReadyObjectiveSaysHiThenThePlan(t *testing.T) {
	project := domain.ProjectRecord{DisplayName: "pr-reviewer"}
	project.Config.Identity = &domain.OrchestratorIdentity{Name: "PR Reviewer", Objective: "Keep my PR review queue clear.", ObjectiveTemplate: "pr-reviewer", ObjectiveRules: "- review", PRWatch: true, SetUp: true}
	got := orchestratorGreetingPrompt(project)
	hi := strings.Index(got, `"Hi, I'm PR Reviewer."`)
	summary := strings.Index(got, "follow-up list")
	if hi < 0 || summary < hi || !strings.Contains(got, "Before any tool call") {
		t.Fatalf("the greeting should say hi before any lookup:\n%s", got)
	}
	for _, want := range []string{"You are set up already", "do not ask what to do first", "do not ask which repos", "what the user will get from you", "Start right away"} {
		if !strings.Contains(got, want) {
			t.Fatalf("ready greeting is missing %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "2 to 4 options") {
		t.Fatalf("a ready objective should not offer options:\n%s", got)
	}
	project.Config.Identity.ObjectiveTemplate = ""
	if got := orchestratorGreetingPrompt(project); strings.Contains(got, "2 to 4 options") || strings.Contains(got, "until the user answers") ||
		!strings.Contains(got, "start on it at once") || !strings.Contains(got, `"Hi, I'm PR Reviewer."`) {
		t.Fatalf("a written objective should say hi and start, without options:\n%s", got)
	}
}

func TestOrchestratorGreetingSaysItWatchesPRsOnlyForReadyObjectivesWithPRWatch(t *testing.T) {
	for _, tc := range []struct {
		template        string
		prWatch, expect bool
	}{{"pr-reviewer", true, true}, {"cost-cutter", true, true}, {"cost-cutter", false, false}, {"", true, false}} {
		project := domain.ProjectRecord{}
		project.Config.Identity = &domain.OrchestratorIdentity{Objective: "Check my PRs", ObjectiveTemplate: tc.template, ObjectiveRules: "- check", PRWatch: tc.prWatch, SetUp: true}
		if got := strings.Contains(orchestratorGreetingPrompt(project), domain.OrchestratorPRWatchGreeting); got != tc.expect {
			t.Errorf("%q with PR watch %v: line present = %v", tc.template, tc.prWatch, got)
		}
	}
}

func TestOnlyTheUsersResumeGreets(t *testing.T) {
	st := newFakeStore()
	project := domain.ProjectRecord{ID: "qa"}
	project.Config.Identity = &domain.OrchestratorIdentity{SetUp: true, Objective: "Test my PRs"}
	st.projects["qa"] = project
	rec := domain.SessionRecord{ID: "qa-1", ProjectID: "qa", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	st.sessions["qa-1"] = rec
	c := &greetingCommander{fakeCommander: &fakeCommander{restoreResult: sessionmanager.RestoreResult{Session: rec, Mode: sessionmanager.RestoreModeNative}}, notes: make(chan [2]string, 4)}
	svc := &Service{store: st, manager: c}
	svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
	// A host move or a notice resumes it for Orchestrator: no turn of its own.
	if _, err := svc.ResumeAgentQuietly(t.Context(), "qa-1"); err != nil {
		t.Fatal(err)
	}
	select {
	case note := <-c.notes:
		t.Fatalf("a quiet resume greeted: %v", note)
	case <-time.After(50 * time.Millisecond):
	}
	if _, err := svc.ResumeAgent(t.Context(), "qa-1"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-c.notes:
	case <-time.After(time.Second):
		t.Fatal("the user's resume did not greet")
	}
}
