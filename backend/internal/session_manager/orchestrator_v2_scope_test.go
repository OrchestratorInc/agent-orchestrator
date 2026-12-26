package sessionmanager

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/skillbridge"
)

// v2ScopeManager is a chat manager with every optional prompt section turned on, so a
// test can see which ones each kind of session gets.
func v2ScopeManager(t *testing.T, mode domain.OrchestratorMode) *Manager {
	t.Helper()
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	seedV2Orchestrator(store, domain.ActivityIdle)
	seedChatResumeSession(store, domain.ActivityIdle)
	mgr.SetOrchestratorMode(modeSetting(&mode))
	on := func(context.Context) bool { return true }
	mgr.SetComputerUseEnabled(on)
	mgr.SetCommitAttributionEnabled(on)
	mgr.SetDevicesOffered(func() bool { return true })
	project := store.projects["mer"]
	project.RepoOriginURL = "git@github.com:acme/mercury.git"
	store.projects["mer"] = project
	return mgr
}

// scopePrompt is a session's chat prompt and its terminal prompt together, on a desktop-owned
// macOS daemon, so sections that only one mode gets (macOS privacy) show up.
func scopePrompt(t *testing.T, mgr *Manager, kind domain.SessionKind, id domain.SessionID) string {
	t.Helper()
	originalGOOS, originalOwned := promptGOOS, desktopOwnedDaemon
	t.Cleanup(func() { promptGOOS, desktopOwnedDaemon = originalGOOS, originalOwned })
	promptGOOS, desktopOwnedDaemon = "darwin", func() bool { return true }
	var prompts []string
	for _, chat := range []bool{true, false} {
		prompt, err := mgr.buildSystemPrompt(context.Background(), kind, chatTestProject, id, "", chat)
		if err != nil {
			t.Fatal(err)
		}
		prompts = append(prompts, prompt)
	}
	return strings.Join(prompts, "\n\n")
}

func TestGlobalOrchestratorDelegatedWorkerUsesProjectOrchestratorReports(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	seedV2Orchestrator(store, domain.ActivityIdle)
	mode := domain.OrchestratorModeV2
	mgr.SetOrchestratorMode(modeSetting(&mode))
	store.sessions["global-orchestrator"] = domain.SessionRecord{
		ID: "global-orchestrator", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex,
		Mode: domain.SessionModeChat, Activity: domain.Activity{State: domain.ActivityIdle},
	}
	store.sessions["global-worker"] = domain.SessionRecord{
		ID: "global-worker", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		Mode: domain.SessionModeChat, ParentSessionID: "global-orchestrator",
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
	prompt, err := mgr.buildSystemPrompt(context.Background(), domain.KindWorker, "mer", "global-worker", "", true)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"ao report --done --note", "ao report --blocked --note", "ao report --waiting --note", "your orchestrator"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("global-delegated worker prompt missing %q", want)
		}
	}
	for _, stale := range []string{"--checkpoint", "the session that started you"} {
		if strings.Contains(prompt, stale) {
			t.Errorf("global-delegated worker prompt still says %q", stale)
		}
	}
}

func TestV2OrchestratorPromptLeavesOutHandsOnSections(t *testing.T) {
	prompt := scopePrompt(t, v2ScopeManager(t, domain.OrchestratorModeV2), domain.KindOrchestrator, "mer-orchestrator")
	for _, want := range []string{
		"## Using the ao CLI", "`orchestrator-v2.md` there lists the commands you coordinate with",
		"## Showing pages in chat", "## Session Artifacts", "Browser panel", "## Computer use", "## Routines", "`ao orchestrator routine add`",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("V2 orchestrator prompt is missing %q", want)
		}
	}
	for _, unwanted := range []string{
		"AO Device panel", "## macOS privacy permissions",
		"## Orchestrator Attribution", "To report Orchestrator bugs", "`SKILL.md` there lists them",
		"ao://automations", "`ao://projects/",
	} {
		if strings.Contains(prompt, unwanted) {
			t.Errorf("V2 orchestrator prompt still has %q", unwanted)
		}
	}
}

func TestV1OrchestratorAndV2WorkerKeepTheirSections(t *testing.T) {
	v1Prompt := scopePrompt(t, v2ScopeManager(t, domain.OrchestratorModeV1), domain.KindOrchestrator, "mer-orchestrator")
	workerPrompt := scopePrompt(t, v2ScopeManager(t, domain.OrchestratorModeV2), domain.KindWorker, "mer-1")
	shared := []string{
		"Browser panel", "AO Device panel", "## Computer use", "## macOS privacy permissions", "## Orchestrator Attribution",
		"To report Orchestrator bugs", "`SKILL.md` there lists them",
	}
	for name, prompt := range map[string]string{"V1 orchestrator": v1Prompt, "V2 worker": workerPrompt} {
		for _, want := range shared {
			if !strings.Contains(prompt, want) {
				t.Errorf("%s prompt is missing %q", name, want)
			}
		}
		for _, unwanted := range []string{"orchestrator-v2.md", "## Routines"} {
			if strings.Contains(prompt, unwanted) {
				t.Errorf("%s prompt has V2 orchestrator text %q", name, unwanted)
			}
		}
	}
	if !strings.Contains(v1Prompt, "`ao://automations`, `ao://projects/{project-id}` (its board)") {
		t.Error("V1 orchestrator prompt lost the Automations and project links")
	}
}

func TestV2OrchestratorGetsNoUserSkillsIndex(t *testing.T) {
	m, store, _, home := newSkillBridgeManager(t, fakeAgent{})
	seedV2Orchestrator(store, domain.ActivityIdle)
	seedChatResumeSession(store, domain.ActivityIdle)
	for _, id := range []domain.SessionID{"mer-orchestrator", "mer-1"} {
		rec := store.sessions[id]
		rec.Harness = domain.HarnessDroid
		store.sessions[id] = rec
	}
	seedSkill(t, skillbridge.UserRoots(home)[0], "mine")
	m.SetSkillSharingEnabled(func(context.Context) bool { return true })
	prompt := func(mode domain.OrchestratorMode, kind domain.SessionKind, id domain.SessionID) string {
		t.Helper()
		m.SetOrchestratorMode(modeSetting(&mode))
		text, err := m.buildSystemPrompt(context.Background(), kind, chatTestProject, id, "", false)
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	if strings.Contains(prompt(domain.OrchestratorModeV2, domain.KindOrchestrator, "mer-orchestrator"), "## User skills") {
		t.Error("a V2 orchestrator was pointed at the user's skill list")
	}
	if !strings.Contains(prompt(domain.OrchestratorModeV1, domain.KindOrchestrator, "mer-orchestrator"), "## User skills") {
		t.Error("a V1 orchestrator lost the user's skill list")
	}
	if !strings.Contains(prompt(domain.OrchestratorModeV2, domain.KindWorker, "mer-1"), "## User skills") {
		t.Error("a V2 worker lost the user's skill list")
	}
}

func TestOrchestratorPromptLinksAutomationsOnlyInV1(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury", Repo: "acme/mercury", DefaultBranch: "main", Path: "/repo"}
	v1 := orchestratorSystemPrompt(project)
	if !strings.Contains(v1, "`ao://artifacts`, `ao://automations`, `ao://projects/{project-id}` (its board)") {
		t.Error("V1 orchestrator prompt changed its place links")
	}
	if strings.Contains(v1, "## Routines") {
		t.Error("V1 orchestrator prompt has the V2 routines rule")
	}
	v2 := orchestratorV2SystemPrompt(project)
	if strings.Contains(v2, "ao://automations") {
		t.Error("V2 orchestrator prompt still links the Automations page")
	}
	if !strings.Contains(v2, "`ao://artifacts`") || !strings.Contains(v2, "## Routines") || !strings.Contains(v2, "Never use or mention `ao automation`") {
		t.Errorf("V2 orchestrator prompt lacks its links or routines rule:\n%s", v2)
	}
}
