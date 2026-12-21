package domain

import (
	"strings"
	"testing"
	"time"
)

func TestObjectiveTemplateDefaults(t *testing.T) {
	if _, ok := OrchestratorObjectiveTemplateRules("migration-engineer"); ok {
		t.Fatal("removed template available")
	}
	for _, tc := range []struct{ template, event, schedule string }{
		{"pr-reviewer", "addressed", "0 9 * * *"},
		{"qa-engineer", "new_commits", "0 9 * * *"},
		{"security-engineer", "", "0 9 * * *"},
		{"cost-cutter", "", "0 9 * * 1"},
		{"ios-engineer", "closed", "0 9 * * 1-5"},
		{"android-engineer", "closed", "0 9 * * 1-5"},

		{"latency-optimizer", "", "0 9 * * 1"},
		{"metric-optimizer", "", "0 9 * * 1"},
	} {
		t.Run(tc.template, func(t *testing.T) {
			rules, ok := OrchestratorObjectiveTemplateRules(tc.template)
			if !ok || OrchestratorObjectiveTemplateNeedsPRWatch(tc.template) != (tc.event != "") || (tc.event != "" && (!strings.Contains(rules, "Watch only") || !strings.Contains(rules, `"`+tc.event+`"`))) {
				t.Fatalf("unexpected watch policy for %s", tc.template)
			}
			var cfg ProjectConfig
			cfg.SeedObjectiveRoutines(tc.template, time.Now())
			if err := ValidateRoutines(cfg.Routines); err != nil {
				t.Fatal(err)
			}
			if len(cfg.Routines) != 1 || cfg.Routines[0].Schedule != tc.schedule || !cfg.Routines[0].ObjectiveManaged || cfg.Routines[0].DeliversDigest != (tc.schedule == "0 9 * * *") {
				t.Fatal(cfg.Routines)
			}
		})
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
	cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true}}
	cfg.SeedObjectiveRoutines("", now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != weeklyProgressName {
		t.Fatal(cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(true), now)
	if len(cfg.Routines) != 1 || !cfg.Routines[0].DeliversDigest {
		t.Fatal(cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(false), now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != weeklyProgressName {
		t.Fatal(cfg.Routines)
	}
	cfg.UpdateObjectiveRoutines(false, new(true), now)
	cfg.UpdateObjectiveRoutines(true, nil, now)
	if len(cfg.Routines) != 1 || cfg.Routines[0].Name != weeklyProgressName {
		t.Fatal(cfg.Routines)
	}
}

func TestObjectiveQAWatchIncludesPassingPRs(t *testing.T) {
	rules, _ := OrchestratorObjectiveTemplateRules("qa-engineer")
	for _, want := range []string{"open PRs authored by the user", "even if QA passed", "renew the watch"} {
		if !strings.Contains(rules, want) {
			t.Fatalf("missing %q", want)
		}
	}
}
