package domain

import (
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
	for template, done := range map[string]string{"qa-engineer": "tested", "security-engineer": "scanned"} {
		own, ok := OrchestratorObjectiveTemplateRules(template)
		if !ok || !OrchestratorObjectiveTemplateNeedsPRWatch(template) || len(own) > MaxOrchestratorObjectiveRules {
			t.Fatalf("%s rules = %q", template, own)
		}
		for _, want := range []string{"gh search prs --author=@me", "--limit 1000", "never a first page", "latest commit", "5 or fewer PRs wait, start", "more than 5 wait, tell the user how many", "start none until they answer", `"new_commits"`, "set the watch again", "At your watch limit"} {
			if !strings.Contains(own, want) {
				t.Errorf("%s rules are missing %q", template, want)
			}
		}
		set := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true, Objective: "Check my PRs"}}
		set.SeedObjectiveRoutines(template, time.Now())
		if err := ValidateRoutines(set.Routines); err != nil {
			t.Fatal(err)
		}
		if len(set.Routines) != 1 || set.Routines[0].Name != MorningBriefRoutineName || !set.Routines[0].DeliversDigest || !strings.Contains(set.Routines[0].Instruction, "wait to be "+done) {
			t.Errorf("%s routines = %+v", template, set.Routines)
		}
	}
	// The other ready objectives are not set up yet: they start like one the user wrote, with a daily check.
	for _, template := range []string{"cost-cutter", "ios-engineer", "android-engineer", "latency-optimizer", "metric-optimizer", "migration-engineer"} {
		if _, ok := OrchestratorObjectiveTemplateRules(template); ok || OrchestratorObjectiveTemplateNeedsPRWatch(template) {
			t.Errorf("%s comes set up", template)
		}
		other := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true, Objective: "Do " + template}}
		other.SeedObjectiveRoutines(template, time.Now())
		if len(other.Routines) != 1 || other.Routines[0].Name != dailyProgressName || other.Routines[0].Schedule != "0 9 * * *" {
			t.Errorf("%s routines = %+v", template, other.Routines)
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
