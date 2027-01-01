package domain

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestObjectiveTemplateDefaults(t *testing.T) {
	rules, ok := OrchestratorObjectiveTemplateRules("pr-reviewer")
	if !ok || !OrchestratorObjectiveTemplateNeedsPRWatch("pr-reviewer") || !strings.Contains(rules, "Watch only") || !strings.Contains(rules, `"addressed"`) {
		t.Fatalf("PR Reviewer rules = %q", rules)
	}
	cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true, Objective: "Review my PRs"}}
	cfg.SeedObjectiveRoutines("pr-reviewer", time.Now())
	if err := ValidateRoutines(cfg.Routines); err != nil {
		t.Fatal(err)
	}
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != MorningBriefRoutineName || cfg.Routines[0].Schedule != "0 9 * * *" || !cfg.Routines[0].DeliversDigest {
		t.Fatal(cfg.Routines)
	}
	// It gets the whole queue, not a first page, and its brief is its own.
	for _, want := range []string{"gh search prs --review-requested=@me", "--limit 1000", "gh repo view", "never a first page", "5 or fewer PRs wait on the user, start a worker review", "more than 5 wait, tell the user how many"} {
		if !strings.Contains(rules, want) {
			t.Errorf("PR Reviewer rules are missing %q", want)
		}
	}
	if brief := cfg.Routines[0].Instruction; !strings.Contains(brief, "every open PR") || !strings.Contains(brief, "total count") {
		t.Errorf("PR Reviewer brief = %q, want its own", brief)
	}
}

func TestEveryReadyObjectiveComesSetUp(t *testing.T) {
	source, err := os.ReadFile(filepath.FromSlash("../../../frontend/src/renderer/components/projectbots/orchestrator-objectives.ts"))
	if err != nil {
		t.Fatal(err)
	}
	ids := regexp.MustCompile(`id: "([a-z-]+)"`).FindAllStringSubmatch(string(source), -1)
	if len(ids) == 0 {
		t.Fatal("found no ready objectives")
	}
	for _, match := range ids {
		id := match[1]
		rules, ok := OrchestratorObjectiveTemplateRules(id)
		if !ok || !OrchestratorObjectiveTemplateNeedsPRWatch(id) || len(rules) > MaxOrchestratorObjectiveRules {
			t.Errorf("%s does not come set up", id)
			continue
		}
		for _, want := range []string{"--limit 1000", "5 or fewer PRs", "more than 5", "tell the user how many", "Watch "} {
			if !strings.Contains(rules, want) {
				t.Errorf("%s rules are missing %q", id, want)
			}
		}
		if id != "pr-reviewer" && !strings.Contains(rules, "--repo <name>") {
			t.Errorf("%s does not scope its search before the limit", id)
		}
		if id != "pr-reviewer" && !strings.Contains(rules, "set the watch again") && !strings.Contains(rules, "Set no watch on a PR your workers are fixing") {
			t.Errorf("%s says neither to set its watch again nor to leave its workers' PRs alone", id)
		}
		cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true, Objective: "Do " + id}}
		cfg.SeedObjectiveRoutines(id, time.Now())
		if err := ValidateRoutines(cfg.Routines); err != nil {
			t.Fatal(err)
		}
		if len(cfg.Routines) != 1 || cfg.Routines[0].Name != MorningBriefRoutineName || !cfg.Routines[0].DeliversDigest {
			t.Errorf("%s routines = %+v", id, cfg.Routines)
		}
	}
	if rules, _ := OrchestratorObjectiveTemplateRules("ios-engineer"); !strings.Contains(rules, "Watch each other PR your morning check picked out") {
		t.Error("ios-engineer no longer watches the PRs no worker is on")
	}
	for id, promise := range map[string]string{"cost-cutter": "only after the user agrees to that exact item", "metric-optimizer": "one change at a time", "qa-engineer": "latest commit", "ios-engineer": "Set no watch on a PR your workers are fixing"} {
		if rules, _ := OrchestratorObjectiveTemplateRules(id); !strings.Contains(strings.ToLower(rules), strings.ToLower(promise)) {
			t.Errorf("%s rules lost %q", id, promise)
		}
	}
}

func TestObjectiveRoutinesPreserveUserSchedules(t *testing.T) {
	now := time.Now()
	cfg := ProjectConfig{Routines: []OrchestratorRoutine{{ID: "rt_user", Name: "Daily notes"}}}
	cfg.UpdateObjectiveRoutines(false, new(true), now)
	if len(cfg.Routines) != 2 {
		t.Fatal(cfg.Routines)
	}
	cfg.Routines[1].Paused = true
	cfg.UpdateObjectiveRoutines(false, new(true), now)
	if len(cfg.Routines) != 2 || !cfg.Routines[1].Paused {
		t.Fatal(cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(false), now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].ID != "rt_user" {
		t.Fatal(cfg.Routines)
	}
	cfg.Routines[0].Name = MorningBriefRoutineName
	cfg.UpdateObjectiveRoutines(true, new(true), now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].ID != "rt_user" {
		t.Fatal(cfg.Routines)
	}
}

func TestObjectiveCustomSchedule(t *testing.T) {
	now := time.Now()
	// Without an objective there is nothing to check on.
	cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true}}
	cfg.SeedObjectiveRoutines("", now)
	if len(cfg.Routines) != 0 {
		t.Fatal(cfg.Routines)
	}
	cfg.Identity.Objective = "Keep the docs current"
	cfg.SeedObjectiveRoutines("", now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != dailyProgressName {
		t.Fatal(cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(true), now)
	if len(cfg.Routines) != 1 || !cfg.Routines[0].DeliversDigest {
		t.Fatal(cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(false), now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != dailyProgressName {
		t.Fatal(cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(true), now)
	cfg.UpdateObjectiveRoutines(true, nil, now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != dailyProgressName {
		t.Fatal(cfg.Routines)
	}
}

func TestObjectiveTemplateReplacesManagedRoutineBesideUserRoutines(t *testing.T) {
	now := time.Now()
	cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true, Objective: "Keep CI green."}}
	cfg.SeedObjectiveRoutines("", now)
	cfg.Routines = append(cfg.Routines, OrchestratorRoutine{ID: "rt_user", Name: "Daily notes"})
	cfg.Identity.ObjectiveTemplate = "pr-reviewer"
	cfg.UpdateObjectiveRoutines(true, nil, now)
	if len(cfg.Routines) != 2 || cfg.Routines[0].ID != "rt_user" || !cfg.Routines[1].ObjectiveManaged || !cfg.Routines[1].DeliversDigest {
		t.Fatalf("routines = %+v, want the user's routine and the template's brief", cfg.Routines)
	}
	brief := cfg.Routines[1].ID
	cfg.UpdateObjectiveRoutines(false, nil, now)
	if len(cfg.Routines) != 2 || cfg.Routines[1].ID != brief {
		t.Fatalf("routines = %+v, want an unchanged save to keep the brief", cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(false), now)
	cfg.Identity.ObjectiveTemplate = "qa-engineer"
	cfg.UpdateObjectiveRoutines(true, new(false), now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].ID != "rt_user" {
		t.Fatalf("routines = %+v, want only the user's routine with the brief turned off", cfg.Routines)
	}
}
