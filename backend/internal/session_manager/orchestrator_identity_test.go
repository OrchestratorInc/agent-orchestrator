package sessionmanager

import (
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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

func modeSetting(mode *domain.OrchestratorMode) func(context.Context) domain.OrchestratorMode {
	return func(context.Context) domain.OrchestratorMode { return *mode }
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
		"objective: Land the checkout PRs.", "## Where You Work", "## Your Rules\nCoordinate through workers.",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("V2 prompt is missing %q:\n%s", want, prompt)
		}
	}
	for _, unwanted := range []string{"## Orchestrator Agent Role", "## Project Context", "Project-Specific Orchestrator Rules", "for project "} {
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
	if !strings.Contains(prompt, strings.TrimRight(string(data), "\n")) || !strings.Contains(prompt, path) {
		t.Errorf("prompt should carry orchestrator.yaml and its path %s", path)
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

// Turning cloud offload on or off changes what an orchestrator may do, so a
// live orchestrator chat restarts with the new instructions once idle.
func TestRefreshOrchestratorPromptsFollowsCloudOffload(t *testing.T) {
	restarter := &promptRestarter{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, restarter)
	seedV2Orchestrator(store, domain.ActivityIdle)
	mode := domain.OrchestratorModeV1
	mgr.SetOrchestratorMode(modeSetting(&mode))
	offload := false
	mgr.SetCloudOffloadEnabled(func(context.Context) bool { return offload })
	ctx := context.Background()
	prompt, err := mgr.buildSystemPrompt(ctx, domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true)
	if err != nil || !strings.Contains(prompt, "Never move sessions to the cloud yourself") {
		t.Fatalf("offload off: err=%v, prompt lacks today's cloud rule", err)
	}
	if err := mgr.RefreshOrchestratorPrompts(ctx, ""); err != nil || len(restarter.restarted()) != 0 {
		t.Fatalf("unchanged setting: err=%v restarted %v", err, restarter.restarted())
	}

	offload = true
	if err := mgr.RefreshOrchestratorPrompts(ctx, ""); err != nil || len(restarter.restarted()) != 1 {
		t.Fatalf("offload turned on: err=%v restarted %v, want the orchestrator", err, restarter.restarted())
	}
	prompt, err = mgr.buildSystemPrompt(ctx, domain.KindOrchestrator, chatTestProject, "mer-orchestrator", "", true)
	if err != nil || !strings.Contains(prompt, "The human lets you run workers in Orchestrator Cloud yourself") || strings.Contains(prompt, "Never move sessions to the cloud yourself") {
		t.Fatalf("offload on: err=%v, prompt lacks the offload guidance or keeps the old rule", err)
	}
}
