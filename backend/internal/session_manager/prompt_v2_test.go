package sessionmanager

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

func TestOrchestratorV2PromptUsesOrchestratorCommands(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury", Repo: "acme/mercury", DefaultBranch: "main", Path: "/repo"}
	v2 := orchestratorV2SystemPrompt(project)

	for _, want := range []string{
		"move the work toward your objective without waiting to be asked",
		"- Your ID: mer (pass it as `--orchestrator <id>`)",
		"`ao session ls --orchestrator mer`",
		`ao spawn --orchestrator mer --name "<label, at most 100 characters>" --prompt "<task>"`,
		`ao orchestrator set-config mer --orchestrator-rules|--agent-rules "<text>"`,
		"`ao orchestrator routine add|list|remove|pause|resume`",
		"`ao orchestrator pause|unpause|set-config mer`",
		"`ao://sessions/{orchestrator-id}/{session-id}`",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
	for _, unwanted := range []string{"ao project", "--project", "{project-id}", "ao routine add", "Keep your objective moving"} {
		if strings.Contains(v2, unwanted) {
			t.Errorf("V2 prompt still contains %q", unwanted)
		}
	}

}

func TestV2PromptsNeverSayProject(t *testing.T) {
	const userRules = "Update the project's rules file and the {project-id} docs."
	for _, rootManaged := range []bool{true, false} {
		for _, requestReview := range []bool{true, false} {
			mgr := v2ScopeManager(t, domain.OrchestratorModeV2)
			store := mgr.store.(*fakeStore)
			project := store.projects["mer"]
			project.Kind, project.RootManaged = domain.ProjectKindWorkspace, rootManaged
			project.Config.AgentRules, project.Config.OrchestratorRules = userRules, userRules
			project.Config.WorkersRequestReview = requestReview
			store.projects["mer"] = project
			prompts := map[string]string{
				"orchestrator": scopePrompt(t, mgr, domain.KindOrchestrator, "mer-orchestrator"),
				"worker":       scopePrompt(t, mgr, domain.KindWorker, "mer-1"),
			}
			routine, err := mgr.buildSystemPrompt(context.Background(), domain.KindWorker, chatTestProject, "mer-1", domain.RequestedOutputRoutine, true)
			if err != nil {
				t.Fatal(err)
			}
			const routineGate = "requires CI to pass on the latest push before reporting done"
			if !strings.Contains(routine, routineGate) || strings.Contains(prompts["worker"], routineGate) {
				t.Error("only scheduled workers should require CI before reporting their PR done")
			}
			prompts["routine worker"] = routine
			subagent, err := mgr.subagentSystemPrompt(context.Background(), project, chatTestProject, "mer-1", subagentRole(false, false))
			if err != nil {
				t.Fatal(err)
			}
			prompts["subagent"] = subagent
			for name, prompt := range prompts {
				if !strings.Contains(prompt, userRules) {
					t.Errorf("%s prompt reworded the user's rules", name)
				}
				// What is left is names the user cannot rename: MCP tools, the session env var, the app's board route and file paths.
				rest := prompt
				for _, fixed := range []string{userRules, "project_instructions_get", "project_instructions_update", "AO_PROJECT_ID", "ao://projects/", filepath.ToSlash(mgr.dataDir), "/project-files/"} {
					rest = strings.ReplaceAll(rest, fixed, "")
				}
				if i := strings.Index(strings.ToLower(rest), "project"); i >= 0 {
					t.Errorf("%s prompt still says project: %q", name, rest[max(0, i-80):min(len(rest), i+80)])
				}
			}
		}
	}
}

func TestV2WordingKeepsConfiguredValues(t *testing.T) {
	const path, repo = "/repo/{project-id}", "docs/{project-id}"
	prompt := buildSystemPromptText(systemPromptConfig{
		Role: sessionPromptRoleWorker, V2: true, OrchestratorSessionID: "a-1", Project: promptProject{ID: "demo", Name: "/repo/{project-id}", Path: path + "/{project-id}"},
		AdditionalSections: []string{"## Project repos\n\n- docs: " + repo}, RepoNames: []string{"docs", repo},
	})
	for _, want := range []string{"- Path: " + path + "/{project-id}", "## Your Repos\n\n- docs: " + repo, "{orchestrator-id}"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("worker prompt is missing %q", want)
		}
	}
}

func TestOrchestratorV1PromptKeepsProjectCommands(t *testing.T) {
	v1 := orchestratorSystemPrompt(promptProject{ID: "mer", Name: "Mercury"})
	for _, want := range []string{
		"Keep the project moving",
		"`ao session ls --project mer` - list sessions for this project.",
		`ao spawn --project mer --name "<label>" --prompt "<clear worker task>"`,
		`ao project set-config mer --orchestrator-rules "<text>" --agent-rules "<text>"`,
		"`ao://sessions/{project-id}/{session-id}`",
		"Use stable project and session IDs from `ao project ls`",
		"leaves this project's local sessions",
	} {
		if !strings.Contains(v1, want) {
			t.Errorf("V1 prompt missing %q", want)
		}
	}
	for _, unwanted := range []string{"--orchestrator mer", "ao orchestrator", "{orchestrator-id}"} {
		if strings.Contains(v1, unwanted) {
			t.Errorf("V1 prompt carries V2 wording %q", unwanted)
		}
	}
}

func TestGlobalOrchestratorPromptsDelegateAcrossProjects(t *testing.T) {
	project := promptProject{}
	for name, prompt := range map[string]string{
		"v1": orchestratorSystemPrompt(project),
		"v2": orchestratorV2SystemPrompt(project),
	} {
		for _, want := range []string{
			"global orchestrator",
			"`ao project ls`",
			"`ao spawn --project <project-id> --name \"<label>\" --prompt \"<clear worker task>\"`",
			"every project",
		} {
			if !strings.Contains(prompt, want) {
				t.Errorf("%s global prompt missing %q", name, want)
			}
		}
		for _, unwanted := range []string{"--orchestrator ", "--project \n", "Your ID:  "} {
			if strings.Contains(prompt, unwanted) {
				t.Errorf("%s global prompt still carries project-bound wording %q", name, unwanted)
			}
		}
	}
	if strings.Contains(orchestratorV2SystemPrompt(project), "ao://automations") {
		t.Error("global V2 prompt still links ao://automations")
	}
	if !strings.Contains(orchestratorSystemPrompt(project), "ao://automations") {
		t.Error("global V1 prompt lost the automations link")
	}
}

func TestGlobalOrchestratorV2ModeDispatchesV2Prompt(t *testing.T) {
	// The production dispatch, not the prompt builder directly: a V2 daemon
	// must serve the projectless orchestrator the V2 prompt, or the prompt
	// and the v2OrchestratorGuard enforcement disagree.
	m := &Manager{}
	m.SetOrchestratorMode(func(context.Context) (domain.OrchestratorMode, error) {
		return domain.OrchestratorModeV2, nil
	})
	cfg := systemPromptConfig{Role: sessionPromptRoleOrchestrator}
	m.orchestratorV2Prompt(context.Background(), &cfg, domain.ProjectRecord{}, "standalone-1")
	if !cfg.V2 {
		t.Fatal("projectless orchestrator in V2 mode did not dispatch to the V2 prompt")
	}
	text := buildSystemPromptText(cfg)
	for _, want := range []string{"## Your Role: Orchestrator", "global orchestrator", "`ao spawn --project <project-id>"} {
		if !strings.Contains(text, want) {
			t.Errorf("dispatched global prompt missing %q", want)
		}
	}
	if strings.Contains(text, "## Orchestrator Agent Role") {
		t.Error("dispatched global prompt is the V1 prompt")
	}
}

func TestV2WorkersStopTheirOwnMonitorsAndOnlyAWakesFinalReplyReachesTheUser(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	v2 := orchestratorV2SystemPrompt(project)
	if strings.Contains(v2, "to stop its monitors and background tasks") {
		t.Error("V2 orchestrator is still told to message finished workers to stop their monitors")
	}
	for _, want := range []string{"A done worker stops its own monitors, so don't message it to.", "End every wake with one reply after your last command."} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
	if v1 := orchestratorSystemPrompt(project); !strings.Contains(v1, "ask it with `ao send` to stop its monitors") {
		t.Error("the V1 orchestrator's stop-monitors rule changed")
	}
	if w := workerSystemPrompt(project, true, "", false, false, true, true, false, false, false); strings.Contains(w, "when the orchestrator asks") || !strings.Contains(w, "on your own after your final report") {
		t.Error("a V2 worker should stop its monitors on its own, not wait to be asked")
	}
	if w := workerSystemPrompt(project, true, "", false, false, false, false, false, false, false); !strings.Contains(w, "when the orchestrator asks") {
		t.Error("the V1 worker's rule changed")
	}
}

func TestV2WorkerPromptTeachesDoneBlockedAndWaitingOnly(t *testing.T) {
	for _, chat := range []bool{true, false} {
		v2 := buildSystemPromptText(systemPromptConfig{Role: sessionPromptRoleWorker, OrchestratorSessionID: "ao-1", V2: true, Chat: chat, Project: promptProject{ID: "ao", Repo: "o/r"}})
		for _, want := range []string{"ao report --done --note", "ao report --blocked --note", "ao report --waiting --note", "--for <duration>", "--follow-up <id>", "Only the orchestrator starts other workers"} {
			if !strings.Contains(v2, want) {
				t.Errorf("chat=%v: V2 worker prompt lacks %q", chat, want)
			}
		}
		for _, stale := range []string{"--checkpoint", "--needs-input", "--stuck", "start a session with"} {
			if strings.Contains(v2, stale) {
				t.Errorf("chat=%v: V2 worker prompt still says %q", chat, stale)
			}
		}
		v1 := buildSystemPromptText(systemPromptConfig{Role: sessionPromptRoleWorker, OrchestratorSessionID: "ao-1", Chat: chat, Project: promptProject{ID: "ao", Repo: "o/r"}})
		for version, prompt := range []string{v1, v2} {
			if !strings.Contains(prompt, "wait and recheck in the foreground at intervals") {
				t.Errorf("chat=%v: V%d worker cannot confirm required results while CI is pending", chat, version+1)
			}
			if !strings.Contains(prompt, "unless the user explicitly requests a watcher") {
				t.Errorf("chat=%v: V%d worker should leave monitoring to Orchestrator by default", chat, version+1)
			}
			if !strings.Contains(prompt, "Pending or unknown CI and reviews do not block completion") || strings.Contains(prompt, "When CI passes and your task is complete") {
				t.Errorf("chat=%v: V%d worker should finish with checks pending", chat, version+1)
			}
		}
		if !strings.Contains(v1, "ao report --checkpoint") || strings.Contains(v1, "ao report --blocked") {
			t.Errorf("chat=%v: V1 worker prompt changed", chat)
		}
	}
}

func TestV2OrchestratorReusesAnExistingRoutineBeforeAddingOne(t *testing.T) {
	v2 := orchestratorV2SystemPrompt(promptProject{ID: "mer", Name: "Mercury", Path: "/repo"})
	for _, want := range []string{
		"List the existing ones first.",
		"If one already does a similar job, change that one, never add a second beside it.",
		"remove it and add the new version under the same name",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
}

// A V2 orchestrator may not change a repo, so it is never told the
// user can confirm direct code edits; V1 keeps that escape hatch.
func TestV2OrchestratorNeverChangesARepo(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	v2, v1 := orchestratorV2SystemPrompt(project), orchestratorSystemPrompt(project)
	const only = "Orchestrator, not the user, blocks only publishing and changing files in a repo or your workspace"
	const merge = "Merge only when they ask and your rules allow it"
	const insists = "If the human explicitly insists that the orchestrator itself make code changes"
	if !strings.Contains(v2, "Never change code yourself") || !strings.Contains(v2, only) || !strings.Contains(v2, merge) || strings.Contains(v2, insists) {
		t.Fatalf("V2 prompt must keep the orchestrator from changing a repo:\n%s", v2)
	}
	if !strings.Contains(v2, "If the task needs a repo change, `ao spawn` a new worker right away without asking") {
		t.Fatal("V2 prompt must send repo changes to a new worker")
	}
	if strings.Contains(v1, only) || !strings.Contains(v1, insists) {
		t.Fatal("V1 prompt keeps its code-change confirmation rule")
	}
}

func TestV2OrchestratorRunsLongWorkInBackgroundSubagents(t *testing.T) {
	v2 := orchestratorV2SystemPrompt(promptProject{ID: "mer", Name: "Mercury"})
	for _, want := range []string{
		"Start subagents freely",
		"`ao subagent start \"<brief>\"`",
		"A subagent is not held to your limits",
		"Code changes, tests, builds and PRs still go to a worker",
		"The default, `--run-as worker`, starts a hidden worker for each run",
		"never to start a visible worker",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
}

func TestEveryOrchestratorKeepsItsSetupToItself(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	for _, v2 := range []bool{false, true} {
		for role, want := range map[sessionPromptRole]bool{sessionPromptRoleOrchestrator: true, sessionPromptRoleWorker: false} {
			prompt := buildSystemPromptText(systemPromptConfig{Role: role, V2: v2, Project: project})
			if strings.Contains(prompt, orchestratorv2.SetupGuard) != want {
				t.Errorf("v2=%v %s: setup guard present = %v, want %v", v2, role, !want, want)
			}
		}
	}
}

func TestWorkerPromptWaitsOnPRsByBackgroundCISetting(t *testing.T) {
	const foreground, waiting = "wait and recheck in the foreground at intervals", "after running `ao report --waiting --note"
	for _, v2 := range []bool{false, true} {
		build := func(on bool) string {
			return buildSystemPromptText(systemPromptConfig{Role: sessionPromptRoleWorker, OrchestratorSessionID: "ao-1", V2: v2, BackgroundCI: on, Project: promptProject{ID: "ao", Repo: "o/r"}})
		}
		if off := build(false); !strings.Contains(off, foreground) || strings.Contains(off, "pr_watch") || strings.Contains(off, "ao pr watch") {
			t.Errorf("v2=%v: a worker without Background CI must wait in the foreground", v2)
		}
		on := build(true)
		if strings.Contains(on, foreground) || !strings.Contains(on, "subscribe with `pr_watch` (or `ao pr watch --on <event>") {
			t.Errorf("v2=%v: a worker with Background CI must subscribe instead of polling", v2)
		}
		if strings.Contains(on, waiting) != v2 {
			t.Errorf("v2=%v: only a V2 worker reports --waiting before it ends its turn on a watch", v2)
		}
	}
}
