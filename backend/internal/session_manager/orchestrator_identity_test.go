package sessionmanager

import (
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type promptRestarter struct {
	*recordingLauncher
	mu    sync.Mutex
	calls []domain.SessionID
	// refuse makes RestartForNewPrompt report a provider that was not quiet.
	refuse bool
	// refuseOnce refuses one restart and runs while the refusal is in flight.
	refuseOnce func()
}

func (r *promptRestarter) RestartForNewPrompt(_ context.Context, id domain.SessionID) (bool, error) {
	r.mu.Lock()
	if during := r.refuseOnce; during != nil {
		r.refuseOnce = nil
		r.mu.Unlock()
		during()
		return false, nil
	}
	defer r.mu.Unlock()
	if r.refuse {
		return false, nil
	}
	r.calls = append(r.calls, id)
	return true, nil
}

func (r *promptRestarter) restarted() []domain.SessionID {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]domain.SessionID(nil), r.calls...)
}

func modeSetting(mode *domain.OrchestratorMode) func(context.Context) (domain.OrchestratorMode, error) {
	return func(context.Context) (domain.OrchestratorMode, error) { return *mode, nil }
}

func seedV2Orchestrator(store *fakeStore, state domain.ActivityState) {
	project := store.projects["mer"]
	project.DisplayName = "mer-web"
	project.Config.OrchestratorRules = "Coordinate through workers."
	project.Config.Identity = &domain.OrchestratorIdentity{Name: "Release Bot", Objective: "Land the checkout PRs."}
	store.projects["mer"] = project
	store.sessions["mer-orchestrator"] = domain.SessionRecord{
		ID: "mer-orchestrator", ProjectID: chatTestProject, Kind: domain.KindOrchestrator,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, Activity: domain.Activity{State: state},
	}
}

func TestOrchestratorPromptV1KeepsTheProjectPrompt(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	seedV2Orchestrator(store, domain.ActivityIdle)
	mode := domain.OrchestratorModeV1
	mgr.SetOrchestratorMode(modeSetting(&mode))

	prompt, err := mgr.buildSystemPrompt(context.Background(), domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"## Orchestrator Agent Role", "## Project Context", "## Project-Specific Orchestrator Rules\nCoordinate through workers.", "## Your Objective\n\nLand the checkout PRs."} {
		if !strings.Contains(prompt, want) {
			t.Errorf("V1 prompt is missing %q", want)
		}
	}
	for _, unwanted := range []string{"## Your Identity", "Release Bot"} {
		if strings.Contains(prompt, unwanted) {
			t.Errorf("V1 prompt has V2 text %q:\n%s", unwanted, prompt)
		}
	}
}

func TestOrchestratorPromptV2CarriesTheIdentity(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	seedV2Orchestrator(store, domain.ActivityIdle)
	mode := domain.OrchestratorModeV2
	mgr.SetOrchestratorMode(modeSetting(&mode))

	prompt, err := mgr.buildSystemPrompt(context.Background(), domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"## Your Role: Orchestrator", "You are Release Bot, an orchestrator", "## Your Identity", "```yaml\n",
		"## Your Objective\n\nLand the checkout PRs.", "ao orchestrator set-objective-rules mer", "## Where You Work", "## Your Rules\nCoordinate through workers.",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("V2 prompt is missing %q:\n%s", want, prompt)
		}
	}
	for _, unwanted := range []string{"## Orchestrator Agent Role", "## Project Context", "Project-Specific Orchestrator Rules", "for project ", "objective: Land"} {
		if strings.Contains(prompt, unwanted) {
			t.Errorf("V2 prompt has V1 text %q", unwanted)
		}
	}

	path := domain.OrchestratorIdentityPath(mgr.dataDir, chatTestProject)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("orchestrator.yaml: %v", err)
	}
	objectiveFile := domain.ProjectObjectivePath(mgr.dataDir, chatTestProject)
	if !strings.Contains(prompt, "## Your Objective\n\nLand the checkout PRs.") || !strings.Contains(prompt, objectiveFile) {
		t.Errorf("V2 prompt should point at OBJECTIVE.md %s:\n%s", objectiveFile, prompt)
	}
	if got, err := os.ReadFile(objectiveFile); err != nil || string(got) != "Land the checkout PRs.\n" {
		t.Errorf("OBJECTIVE.md = %q, %v", got, err)
	}
	if !strings.Contains(string(data), "objective: Land the checkout PRs.") || !strings.Contains(prompt, path) {
		t.Errorf("orchestrator.yaml should carry the objective and the prompt its path %s:\n%s", path, data)
	}
}

func TestOrchestratorPromptV2CarriesTheObjectiveRules(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	seedV2Orchestrator(store, domain.ActivityIdle)
	mode := domain.OrchestratorModeV2
	mgr.SetOrchestratorMode(modeSetting(&mode))
	ctx := context.Background()
	build := func(change func(*domain.OrchestratorIdentity)) (prompt, key string) {
		t.Helper()
		change(store.projects["mer"].Config.Identity)
		prompt, err := mgr.buildSystemPrompt(ctx, domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true)
		if err != nil {
			t.Fatal(err)
		}
		key, err = mgr.currentOrchestratorPromptKey(ctx, chatTestProject)
		if err != nil {
			t.Fatal(err)
		}
		return prompt, key
	}

	const write = "Write 3 to 7 short rules"
	none, noneKey := build(func(*domain.OrchestratorIdentity) {})
	if !strings.Contains(none, "You have no rules for this objective yet") || !strings.Contains(none, write) {
		t.Errorf("an objective without rules should ask for them:\n%s", none)
	}
	ruled, ruledKey := build(func(i *domain.OrchestratorIdentity) { i.ObjectiveRules = "- Check the queue each morning." })
	if strings.Count(ruled, "- Check the queue each morning.") != 1 || strings.Contains(ruled, write) || ruledKey == noneKey {
		t.Errorf("saved rules should be in the prompt once and change its key:\n%s", ruled)
	}
	if strings.Contains(ruled, "### PR Watch") {
		t.Errorf("an orchestrator whose objective needs no PR watch was given it:\n%s", ruled)
	}
	watching, watchingKey := build(func(i *domain.OrchestratorIdentity) { i.PRWatch = true })
	if !strings.Contains(watching, "### PR Watch") || !strings.Contains(watching, "ao follow-up watch --pr") || watchingKey == ruledKey {
		t.Errorf("an attached PR watch should be in the prompt and change its key:\n%s", watching)
	}
	if !strings.Contains(watching, "at most 5 different PRs") || !strings.Contains(watching, "--pr-watch-limit") || !strings.Contains(watching, "Never raise it on your own") {
		t.Errorf("the PR watch section should state the default limit and how the user raises it:\n%s", watching)
	}
	raised, raisedKey := build(func(i *domain.OrchestratorIdentity) { i.PRWatch, i.PRWatchLimit = true, 12 })
	if !strings.Contains(raised, "at most 12 different PRs") || raisedKey == watchingKey {
		t.Errorf("a raised limit should be in the prompt and change its key:\n%s", raised)
	}
	stale, staleKey := build(func(i *domain.OrchestratorIdentity) { i.SetObjective("Ship the payments page.") })
	if strings.Contains(stale, "Check the queue each morning") || !strings.Contains(stale, "--morning-brief on") || !strings.Contains(stale, write) || staleKey == ruledKey {
		t.Errorf("a changed objective should ask to rewrite its rules:\n%s", stale)
	}
}

func TestWriteProjectFilesKeepsTheIdentityFileInSync(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	seedV2Orchestrator(store, domain.ActivityIdle)
	ctx := context.Background()
	if err := mgr.WriteProjectFiles(ctx, chatTestProject); err != nil {
		t.Fatal(err)
	}
	path := domain.OrchestratorIdentityPath(mgr.dataDir, chatTestProject)
	project := store.projects["mer"]
	project.Config.Identity.Objective = "Ship the payments page."
	store.projects["mer"] = project
	if err := mgr.WriteProjectFiles(ctx, chatTestProject); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(data), "objective: Ship the payments page.") {
		t.Fatalf("orchestrator.yaml = %q, %v", data, err)
	}
}

func TestRefreshOrchestratorPromptsRestartsOnlyWhenThePromptChanged(t *testing.T) {
	restarter := &promptRestarter{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, restarter)
	seedV2Orchestrator(store, domain.ActivityIdle)
	seedChatResumeSession(store, domain.ActivityIdle) // a worker: never restarted
	mode := domain.OrchestratorModeV2
	mgr.SetOrchestratorMode(modeSetting(&mode))
	ctx := context.Background()
	if _, err := mgr.buildSystemPrompt(ctx, domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true); err != nil {
		t.Fatal(err)
	}

	if err := mgr.RefreshOrchestratorPrompts(ctx, chatTestProject); err != nil {
		t.Fatal(err)
	}
	if got := restarter.restarted(); len(got) != 0 {
		t.Fatalf("restarted %v with an unchanged identity", got)
	}

	project := store.projects["mer"]
	project.Config.Identity.Objective = "Ship the payments page."
	store.projects["mer"] = project
	if err := mgr.RefreshOrchestratorPrompts(ctx, chatTestProject); err != nil {
		t.Fatal(err)
	}
	if got := restarter.restarted(); len(got) != 1 || got[0] != "mer-orchestrator" {
		t.Fatalf("restarted %v, want the orchestrator once", got)
	}
}

func TestRefreshOrchestratorPromptsFollowsTheModeOnly(t *testing.T) {
	restarter := &promptRestarter{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, restarter)
	seedV2Orchestrator(store, domain.ActivityIdle)
	mode := domain.OrchestratorModeV1
	mgr.SetOrchestratorMode(modeSetting(&mode))
	ctx := context.Background()
	if _, err := mgr.buildSystemPrompt(ctx, domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true); err != nil {
		t.Fatal(err)
	}

	// V1 is left as it is: an identity edit restarts nothing.
	project := store.projects["mer"]
	project.Config.Identity.Objective = "Ship the payments page."
	store.projects["mer"] = project
	if err := mgr.RefreshOrchestratorPrompts(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if got := restarter.restarted(); len(got) != 0 {
		t.Fatalf("V1 restarted %v", got)
	}

	mode = domain.OrchestratorModeV2
	if err := mgr.RefreshOrchestratorPrompts(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if got := restarter.restarted(); len(got) != 1 {
		t.Fatalf("switching to V2 restarted %v, want the orchestrator", got)
	}
}

func TestRefreshOrchestratorPromptsWaitsForTheTurnToEnd(t *testing.T) {
	previous := promptRetryDelay
	promptRetryDelay = 10 * time.Millisecond
	t.Cleanup(func() { promptRetryDelay = previous })

	restarter := &promptRestarter{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, restarter)
	seedV2Orchestrator(store, domain.ActivityActive)
	mode := domain.OrchestratorModeV1
	mgr.SetOrchestratorMode(modeSetting(&mode))
	ctx := context.Background()
	if _, err := mgr.buildSystemPrompt(ctx, domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true); err != nil {
		t.Fatal(err)
	}
	mode = domain.OrchestratorModeV2

	restarter.refuse = true // mid-turn: the chat service keeps the provider
	if err := mgr.RefreshOrchestratorPrompts(ctx, chatTestProject); err != nil {
		t.Fatal(err)
	}
	if got := restarter.restarted(); len(got) != 0 {
		t.Fatalf("restarted %v mid-turn", got)
	}

	restarter.mu.Lock()
	restarter.refuse = false
	restarter.mu.Unlock()
	rec := store.sessions["mer-orchestrator"]
	rec.Activity.State = domain.ActivityIdle
	store.sessions[rec.ID] = rec
	mgr.SessionTurnEnded(rec)

	deadline := time.Now().Add(5 * time.Second)
	for len(restarter.restarted()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := restarter.restarted(); len(got) != 1 || got[0] != "mer-orchestrator" {
		t.Fatalf("after the turn ended restarted %v, want the orchestrator", got)
	}
}

func TestRefreshOrchestratorPromptsRetriesWhenTheTurnEndsDuringARefusedRestart(t *testing.T) {
	previous := promptRetryDelay
	promptRetryDelay = 10 * time.Millisecond
	t.Cleanup(func() { promptRetryDelay = previous })

	restarter := &promptRestarter{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, restarter)
	seedV2Orchestrator(store, domain.ActivityActive)
	mode := domain.OrchestratorModeV1
	mgr.SetOrchestratorMode(modeSetting(&mode))
	ctx := context.Background()
	if _, err := mgr.buildSystemPrompt(ctx, domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true); err != nil {
		t.Fatal(err)
	}
	mode = domain.OrchestratorModeV2

	// The refresh read an active session; its turn ends while the restart is being refused.
	restarter.refuseOnce = func() {
		rec := store.sessions["mer-orchestrator"]
		rec.Activity.State = domain.ActivityIdle
		store.sessions[rec.ID] = rec
		mgr.SessionTurnEnded(rec)
	}
	if err := mgr.RefreshOrchestratorPrompts(ctx, chatTestProject); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for len(restarter.restarted()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := restarter.restarted(); len(got) != 1 || got[0] != "mer-orchestrator" {
		t.Fatalf("restarted %v, want the orchestrator once its turn ended", got)
	}
}
