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
	if !ok || !OrchestratorObjectiveTemplateNeedsPRWatch("pr-reviewer") {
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
		for _, want := range []string{"--limit 1000", "5 or fewer PRs", "more than 5", "tell the user how many", "Watch another PR only when the user asks"} {
			if !strings.Contains(rules, want) {
				t.Errorf("%s rules are missing %q", id, want)
			}
		}
		if id != "pr-reviewer" && !strings.Contains(rules, "--repo <name>") {
			t.Errorf("%s does not scope its search before the limit", id)
		}
		if strings.Contains(rules, "watch limit") || strings.Contains(rules, "watch again") {
			t.Errorf("%s has the orchestrator count or renew its watches", id)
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
	for id, promise := range map[string]string{"cost-cutter": "only after the user agrees to that exact item", "metric-optimizer": "one change at a time", "qa-engineer": "latest commit"} {
		if rules, _ := OrchestratorObjectiveTemplateRules(id); !strings.Contains(strings.ToLower(rules), strings.ToLower(promise)) {
			t.Errorf("%s rules lost %q", id, promise)
		}
	}
}

func TestObjectiveRoutinesPreserveUserSchedules(t *testing.T) {
	now := time.Now()
	cfg := ProjectConfig{Routines: []OrchestratorRoutine{{ID: "rt_user", Name: "Daily notes"}}}
	cfg.EditIdentity(OrchestratorIdentityEdit{MorningBrief: new(true)}, now)
	if len(cfg.Routines) != 2 {
		t.Fatal(cfg.Routines)
	}
	cfg.Routines[1].Paused = true
	cfg.EditIdentity(OrchestratorIdentityEdit{MorningBrief: new(true)}, now)
	if len(cfg.Routines) != 2 || !cfg.Routines[1].Paused {
		t.Fatal(cfg.Routines)
	}
	cfg.EditIdentity(OrchestratorIdentityEdit{MorningBrief: new(false)}, now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].ID != "rt_user" {
		t.Fatal(cfg.Routines)
	}
	cfg.Routines[0].Name = MorningBriefRoutineName
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Ship it"), MorningBrief: new(true)}, now)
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
	cfg.EditIdentity(OrchestratorIdentityEdit{MorningBrief: new(true)}, now)
	if len(cfg.Routines) != 1 || !cfg.Routines[0].DeliversDigest {
		t.Fatal(cfg.Routines)
	}
	cfg.EditIdentity(OrchestratorIdentityEdit{MorningBrief: new(false)}, now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != dailyProgressName {
		t.Fatal(cfg.Routines)
	}
	cfg.EditIdentity(OrchestratorIdentityEdit{MorningBrief: new(true)}, now)
	cfg.Routines[0].Paused = true
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Keep CI green")}, now)
	if len(cfg.Routines) != 1 || !cfg.Routines[0].DeliversDigest || !cfg.Routines[0].Paused {
		t.Fatal(cfg.Routines)
	}
}

func TestObjectiveTemplateReplacesManagedRoutineBesideUserRoutines(t *testing.T) {
	now := time.Now()
	cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true, Objective: "Keep CI green."}}
	cfg.SeedObjectiveRoutines("", now)
	cfg.Routines = append(cfg.Routines, OrchestratorRoutine{ID: "rt_user", Name: "Daily notes"})
	daily := cfg.Routines[0].ID
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Review my PRs"), ObjectiveTemplate: new("pr-reviewer")}, now)
	if len(cfg.Routines) != 2 || cfg.Routines[0].ID != daily || !cfg.Routines[0].DeliversDigest || !strings.Contains(cfg.Routines[0].Instruction, "every open PR") || cfg.Routines[1].ID != "rt_user" {
		t.Fatalf("routines = %+v, want the daily check to do the template's brief, and the user's routine", cfg.Routines)
	}
	cfg.EditIdentity(OrchestratorIdentityEdit{Name: new("Ops")}, now)
	if len(cfg.Routines) != 2 || cfg.Routines[0].ID != daily {
		t.Fatalf("routines = %+v, want an unchanged save to keep the brief", cfg.Routines)
	}
	cfg.EditIdentity(OrchestratorIdentityEdit{MorningBrief: new(false)}, now)
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Test my PRs"), ObjectiveTemplate: new("qa-engineer")}, now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].ID != "rt_user" {
		t.Fatalf("routines = %+v, want only the user's routine with the brief turned off", cfg.Routines)
	}
}
