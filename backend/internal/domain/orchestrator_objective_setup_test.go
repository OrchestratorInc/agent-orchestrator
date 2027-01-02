package domain

import (
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

func TestAChangedObjectiveKeepsItsSetupUntilItIsReplaced(t *testing.T) {
	now := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC)
	cfg := ProjectConfig{Routines: []OrchestratorRoutine{{ID: "rt_user", Name: "Daily notes"}}}
	edit := func(e OrchestratorIdentityEdit) OrchestratorIdentity {
		now = now.Add(time.Second)
		cfg.EditIdentity(e, now)
		return *cfg.Identity
	}
	daily := func() string {
		if r := cfg.objectiveRoutines(); len(r) == 1 {
			return r[0].ID
		}
		return ""
	}
	cfg.Identity = &OrchestratorIdentity{SetUp: true}
	cfg.AcceptObjective("A", true, now)
	if review := cfg.Identity.PendingObjectiveReview(); review == nil || review.From != "" {
		t.Fatalf("review of a first objective = %+v", review)
	}
	cfg.Identity.ObjectiveReviewTold("A", now, now)
	edit(OrchestratorIdentityEdit{ObjectiveRules: new("- a")})
	check := daily()

	got := edit(OrchestratorIdentityEdit{Objective: new("B")})
	if got.ObjectiveRules != "- a" || got.ObjectiveRulesFor != "A" || !got.PRWatch || daily() != check {
		t.Fatalf("after a change = %+v, daily check %q; want the setup for A in force", got, daily())
	}
	got = edit(OrchestratorIdentityEdit{Objective: new("C")})
	if review := got.PendingObjectiveReview(); review == nil || review.From != "A" || !review.At.Equal(now) || got.ObjectiveRulesFor != "A" {
		t.Fatalf("after a second edit = %+v", got)
	}
	// Rules from a turn that had not heard of C are still for A.
	if got = edit(OrchestratorIdentityEdit{ObjectiveRules: new("- a2")}); got.ObjectiveRulesFor != "A" {
		t.Fatalf("rules saved before the change was told = %+v", got)
	}
	if got = edit(OrchestratorIdentityEdit{Objective: new("A")}); got.ObjectiveRulesFor != "" || got.ObjectiveRules != "- a2" || got.PendingObjectiveReview() != nil {
		t.Fatalf("back to A before it was told = %+v, want nothing to tell", got)
	}

	edit(OrchestratorIdentityEdit{Objective: new("B")})
	cfg.Identity.ObjectiveReviewTold("B", now, now)
	if got = edit(OrchestratorIdentityEdit{ObjectiveRules: new("- b"), PRWatch: new(false)}); got.ObjectiveRulesFor != "" {
		t.Fatalf("after B's rules were saved = %+v", got)
	}
	// A wording edit: the same rules saved again count for the new text.
	edit(OrchestratorIdentityEdit{Objective: new("B, please")})
	cfg.Identity.ObjectiveReviewTold("B, please", now, now)
	if got = edit(OrchestratorIdentityEdit{ObjectiveRules: new("- b")}); got.ObjectiveRules != "- b" || got.ObjectiveRulesFor != "" {
		t.Fatalf("after the same rules were saved for the new wording = %+v", got)
	}
	if len(cfg.Routines) != 2 || cfg.Routines[0].ID != "rt_user" {
		t.Fatalf("routines = %+v, want the user's kept", cfg.Routines)
	}
}

func TestThePreviousObjectiveBringsItsSetupBack(t *testing.T) {
	now := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC)
	for _, via := range []string{"B", "", "typed"} {
		cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true}}
		cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Review my PRs"), ObjectiveTemplate: new("pr-reviewer")}, now)
		rules, check := cfg.Identity.ObjectiveRules, cfg.objectiveRoutines()[0]
		cfg.Identity.ObjectiveReviewTold("Review my PRs", now, now)
		left := now.Add(time.Hour)
		switch via {
		case "typed":
			// The user empties the box and types it again, saved along the way.
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("")}, left)
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Rev")}, left.Add(time.Second))
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Review my")}, left.Add(2*time.Second))
		case "":
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("")}, left)
			i := cfg.Identity
			if i.ObjectiveRules != "" || i.ObjectiveTemplate != "" || i.PRWatch || i.ObjectiveRulesFor != "" || len(cfg.Routines) != 0 || i.PendingObjectiveReview() != nil {
				t.Fatalf("after clearing = %+v, %+v; want the setup gone", i, cfg.Routines)
			}
		default:
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new(via)}, left)
			cfg.Identity.ObjectiveReviewTold(via, now, now)
			cfg.EditIdentity(OrchestratorIdentityEdit{ObjectiveRules: new("- b"), PRWatch: new(false), MorningBrief: new(false)}, left)
		}
		effect := cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Review my PRs")}, left.Add(time.Minute))
		i := cfg.Identity
		if i.ObjectiveRules != rules || i.ObjectiveTemplate != "pr-reviewer" || !i.PRWatch || i.ObjectiveRulesFor != "" || !effect.ReopenCanceledAt.Equal(left) {
			t.Fatalf("via %q: %+v, %+v; want the setup back", via, i, effect)
		}
		if r := cfg.objectiveRoutines(); len(r) != 1 || (r[0].ID != check.ID && via != "B") || r[0].Name != check.Name || r[0].Instruction != check.Instruction {
			t.Fatalf("via %q: daily check = %+v, want %+v", via, r, check)
		}
		if review := i.PendingObjectiveReview(); (review != nil) != (via == "B") {
			t.Fatalf("via %q: review = %+v", via, review)
		}
	}
}

func TestTheDailyCheckAlwaysAnswers(t *testing.T) {
	const always = "whether your objective is met today, yes or not yet, what is left, and what changed since your last check"
	stored := ProjectConfig{
		Identity: &OrchestratorIdentity{SetUp: true, Objective: "x", ObjectiveRules: "- Stay quiet if nothing changed and nothing needs the user."},
		Routines: []OrchestratorRoutine{
			{ID: "rt_a", ObjectiveManaged: true, Name: dailyProgressName, Instruction: "Review progress toward your objective and open follow-ups. Summarize changes, blockers and the next step. Stay quiet if nothing changed or there is no objective.", OnlyIfChanged: new(true)},
			{ID: "rt_b", ObjectiveManaged: true, Name: MorningBriefRoutineName, DeliversDigest: true, Instruction: "Follow your objective rules for the morning check. Review open follow-ups and start allowed work. Give a brief of up to five lines with links, decisions needed first, then what finished or started. Stay quiet if nothing changed and nothing needs attention."},
			{ID: "rt_own", ObjectiveManaged: true, Name: dailyProgressName, Instruction: "Only count the open bugs.", OnlyIfChanged: new(true)},
			{ID: "rt_user", Name: "Mine", Instruction: "Stay quiet if nothing changed.", OnlyIfChanged: new(true)},
		},
	}
	stored.UseCurrentObjectiveText()
	for _, r := range stored.Routines[:2] {
		if !strings.Contains(r.Instruction, always) || strings.Contains(r.Instruction, "Stay quiet") || r.ChangesOnly() {
			t.Errorf("%s = %+v", r.Name, r)
		}
	}
	for i, own := range []string{"Only count the open bugs.", "Stay quiet if nothing changed."} {
		if r := stored.Routines[2+i]; r.Instruction != own || !r.ChangesOnly() {
			t.Errorf("what the user wrote was changed: %+v", r)
		}
	}
	if strings.Contains(stored.Identity.ObjectiveRules, "if nothing changed") {
		t.Errorf("stored rules still silence the daily check: %q", stored.Identity.ObjectiveRules)
	}
}

func TestGoingBackToAnObjectiveKeepsWhatWasDoneToItsDailyCheck(t *testing.T) {
	now := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC)
	for name, away := range map[string][]string{"before new rules": {"B"}, "after new rules": {"B", "rules"}, "through a cleared one": {"B", ""}} {
		for _, removed := range []bool{false, true} {
			cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true}}
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("A"), ObjectiveRules: new("- a")}, now)
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("B")}, now)
			if removed {
				cfg.Routines = nil
			} else {
				cfg.Routines[0].Schedule, cfg.Routines[0].Paused = "0 17 * * *", true
			}
			for _, step := range away[1:] {
				if step == "rules" {
					cfg.Identity.ObjectiveReviewTold("B", now, now)
					cfg.EditIdentity(OrchestratorIdentityEdit{ObjectiveRules: new("- b")}, now)
				} else {
					cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new(step)}, now)
				}
			}
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("A")}, now)
			if cfg.Identity.ObjectiveRules != "- a" {
				t.Fatalf("%s: rules = %q", name, cfg.Identity.ObjectiveRules)
			}
			if removed && len(cfg.Routines) != 0 {
				t.Errorf("%s: the removed daily check is back: %+v", name, cfg.Routines)
			}
			if !removed && (len(cfg.Routines) != 1 || cfg.Routines[0].Schedule != "0 17 * * *" || !cfg.Routines[0].Paused) {
				t.Errorf("%s: daily check = %+v, want the user's time and pause", name, cfg.Routines)
			}
		}
	}
}

func TestTheDailyCheckFollowsTheRulesInForce(t *testing.T) {
	now := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC)
	cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true}}
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Test my PRs"), ObjectiveTemplate: new("qa-engineer")}, now)
	brief := cfg.Routines[0].Instruction
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("Test my PRs on phones")}, now)
	if got := cfg.Routines[0].Instruction; got != brief {
		t.Fatalf("while the earlier rules are in force the check is %q", got)
	}
	cfg.Identity.ObjectiveReviewTold("Test my PRs on phones", now, now)
	cfg.EditIdentity(OrchestratorIdentityEdit{ObjectiveRules: new("- test on phones")}, now)
	cfg.UseCurrentObjectiveText()
	if got := cfg.Routines[0].Instruction; got != orchestratorv2.MorningBriefInstruction {
		t.Fatalf("with rules of its own the check is %q", got)
	}
}

func TestAnUndoWhileTheChangeIsToldIsToldToo(t *testing.T) {
	now := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC)
	cfg := ProjectConfig{Identity: &OrchestratorIdentity{SetUp: true, Objective: "A"}}
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("B")}, now)
	cfg.EditIdentity(OrchestratorIdentityEdit{Objective: new("A")}, now)
	cfg.Identity.ObjectiveReviewTold("B", now, now)
	if review := cfg.Identity.PendingObjectiveReview(); review == nil || review.From != "B" {
		t.Fatalf("review = %+v, want the way back from B told", review)
	}
}

func TestASentNoteIsFollowedWhenTheObjectiveChangesAwayAndBack(t *testing.T) {
	sentAt := time.Unix(1_700_000_000, 0).UTC()
	for told := 1; told <= 3; told++ { // after which edit the note about B is recorded as sent
		cfg := ProjectConfig{Identity: &OrchestratorIdentity{Objective: "A"}}
		for i, objective := range []string{"B", "C", "B"} {
			cfg.EditIdentity(OrchestratorIdentityEdit{Objective: &objective}, sentAt.Add(time.Duration(i)*time.Second))
			if i+1 == told {
				cfg.Identity.ObjectiveReviewTold("B", sentAt, sentAt.Add(time.Minute))
			}
			if pending := cfg.Identity.PendingObjectiveReview(); objective == "C" && (pending == nil || told <= 2 && pending.From != "B") {
				t.Fatalf("told after edit %d: C is not told: %+v", told, pending)
			}
		}
		if review := cfg.Identity.ObjectiveReview; review == nil || !review.Told || !review.At.Equal(sentAt) {
			t.Fatalf("told after edit %d: review = %+v, want it on record as sent at %s", told, review, sentAt)
		}
		cfg.Identity.ObjectiveReviewSettled(sentAt, true)
		if review := cfg.Identity.PendingObjectiveReview(); review == nil || review.From != "A" {
			t.Fatalf("told after edit %d: after its turn failed = %+v, want it told again", told, review)
		}
	}
}
