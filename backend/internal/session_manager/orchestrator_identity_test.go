package sessionmanager

import (
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type promptRestarter struct {
	*recordingLauncher
	mu    sync.Mutex
	calls []domain.SessionID
	// refuse makes RestartForNewPrompt report a provider that was not quiet.
	refuse bool
	// refuseOnce refuses one restart and runs while the refusal is in flight.
	refuseOnce func()
	// onRestart starts the provider again, as the wake after a real restart does.
	onRestart func(domain.SessionID)
	waking    chan domain.SessionID
	finish    chan struct{}
}

func (r *promptRestarter) WaitForWake(ctx context.Context, id domain.SessionID) error {
	if r.waking == nil {
		return nil
	}
	r.waking <- id
	select {
	case <-r.finish:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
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
	if r.onRestart != nil {
		r.onRestart(id)
	}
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

type promptLaunches struct {
	*fakeStore
	saved map[domain.SessionID][2]string
}

func (s *promptLaunches) PutOrchestratorPromptLaunch(_ context.Context, id domain.SessionID, generation, key string) error {
	s.saved[id] = [2]string{generation, key}
	return nil
}

func (s *promptLaunches) OrchestratorPromptLaunch(_ context.Context, id domain.SessionID, generation string) (string, bool, error) {
	saved, ok := s.saved[id]
	return saved[1], ok && saved[0] == generation, nil
}

func startOrchestrator(t *testing.T, mgr *Manager, store *fakeStore) {
	t.Helper()
	rec := store.sessions["mer-orchestrator"]
	if _, err := mgr.resumeChatController(context.Background(), "test", rec, store.projects["mer"],
		ports.WorkspaceInfo{Path: t.TempDir(), SessionID: rec.ID}, false, false, ""); err != nil {
		t.Fatal(err)
	}
	// The fake lifecycle marks a started session active; keep the state the test seeded.
	store.sessions[rec.ID] = rec
}

func shipPrompt(t *testing.T, version string) {
	t.Helper()
	previous := builtInV2PromptHash
	builtInV2PromptHash = func() string { return version }
	t.Cleanup(func() { builtInV2PromptHash = previous })
}

// startDaemonOn is a daemon start over an existing database that adopts the live orchestrator host.
func startDaemonOn(t *testing.T, launches *promptLaunches, mode domain.OrchestratorMode) *promptRestarter {
	t.Helper()
	launcher := &recordingLauncher{live: true, liveReconnect: true}
	restarter := &promptRestarter{recordingLauncher: launcher}
	mgr, _, _ := newChatManager(t, restarter)
	mgr.store = launches
	mgr.lcm = &fakeLCM{store: launches.fakeStore}
	mgr.SetOrchestratorMode(modeSetting(&mode))
	startOrchestrator(t, mgr, launches.fakeStore)
	restarter.onRestart = func(domain.SessionID) {
		launcher.liveReconnect = false
		startOrchestrator(t, mgr, launches.fakeStore)
	}
	if err := mgr.RefreshOrchestratorPromptsAfterStart(context.Background()); err != nil {
		t.Fatal(err)
	}
	return restarter
}

func TestAppUpdateRestartsAnAdoptedOrchestratorOnce(t *testing.T) {
	seeded := newFakeStore()
	seeded.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
	seedV2Orchestrator(seeded, domain.ActivityIdle)
	seedChatResumeSession(seeded, domain.ActivityIdle)
	launches := &promptLaunches{fakeStore: seeded, saved: map[domain.SessionID][2]string{}}

	for _, boot := range []struct {
		name, prompt string
		mode         domain.OrchestratorMode
		want         int
	}{
		{"V1 is untouched", "one", domain.OrchestratorModeV1, 0},
		{"a prompt nobody recorded", "one", domain.OrchestratorModeV2, 1},
		{"the same build again", "one", domain.OrchestratorModeV2, 0},
		{"an update with a new prompt", "two", domain.OrchestratorModeV2, 1},
		{"the updated build again", "two", domain.OrchestratorModeV2, 0},
	} {
		shipPrompt(t, boot.prompt)
		if got := startDaemonOn(t, launches, boot.mode).restarted(); len(got) != boot.want ||
			(boot.want == 1 && got[0] != "mer-orchestrator") {
			t.Fatalf("%s: restarted %v, want %d", boot.name, got, boot.want)
		}
	}

	shipPrompt(t, "three")
	rec := seeded.sessions["mer-orchestrator"]
	asleep := time.Now()
	rec.HibernatedAt = &asleep
	seeded.sessions[rec.ID] = rec
	if got := startDaemonOn(t, launches, domain.OrchestratorModeV2).restarted(); len(got) != 0 {
		t.Fatalf("restarted a sleeping orchestrator: %v", got)
	}
}

func TestAppUpdateRestartsOrchestratorsOneAtATime(t *testing.T) {
	previous := promptRetryDelay
	promptRetryDelay = 10 * time.Millisecond
	t.Cleanup(func() { promptRetryDelay = previous })
	restarter := &promptRestarter{
		recordingLauncher: &recordingLauncher{live: true},
		waking:            make(chan domain.SessionID), finish: make(chan struct{}),
	}
	mgr, store, _ := newChatManager(t, restarter)
	seedV2Orchestrator(store, domain.ActivityIdle)
	second := store.sessions["mer-orchestrator"]
	second.ID = "mer-second"
	second.ProjectID = "second"
	project := store.projects["mer"]
	project.ID = string(second.ProjectID)
	store.projects[string(second.ProjectID)] = project
	store.sessions[second.ID] = second
	mode := domain.OrchestratorModeV2
	mgr.SetOrchestratorMode(modeSetting(&mode))
	restarter.onRestart = func(id domain.SessionID) {
		key, err := mgr.currentOrchestratorPromptKey(context.Background(), store.sessions[id].ProjectID)
		if err != nil {
			t.Error(err)
		}
		mgr.noteOrchestratorPrompt(id, key)
	}

	done := make(chan error, 1)
	ctx, cancel := context.WithCancel(context.Background())
	go func() { done <- mgr.RefreshOrchestratorPromptsAfterStart(ctx) }()
	first := <-restarter.waking
	cancel() // the slot is held even when the caller stops waiting
	// A turn that ends now must wait for the first restart too.
	other := domain.SessionID("mer-orchestrator")
	if first == other {
		other = "mer-second"
	}
	mgr.markPromptWaiting(other, true)
	mgr.SessionTurnEnded(store.sessions[other])
	time.Sleep(100 * time.Millisecond)
	if got := restarter.restarted(); len(got) != 1 {
		t.Fatalf("restarted %v while the first was still starting", got)
	}
	restarter.finish <- struct{}{}
	if got := <-restarter.waking; got != other {
		t.Fatalf("second restart = %s, want %s", got, other)
	}
	restarter.finish <- struct{}{}
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if got := restarter.restarted(); len(got) != 2 {
		t.Fatalf("restarted %v, want each once", got)
	}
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
	if !strings.Contains(watching, "### PR Watch") || !strings.Contains(watching, "ao follow-up watch --requested-by <who> --pr") || watchingKey == ruledKey {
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
	startOrchestrator(t, mgr, store)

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
	startOrchestrator(t, mgr, store)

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
	startOrchestrator(t, mgr, store)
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
	startOrchestrator(t, mgr, store)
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
