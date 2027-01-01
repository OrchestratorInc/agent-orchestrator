package project_test

import (
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/clienttz"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/project"
)

// Finishing the first-open setup of a project that has no objective gives it one question and one suggestion. A yes turns
// on the daily check and PR watch next to the routines the user already had.
func TestConvertedProjectSuggestsOneObjective(t *testing.T) {
	ctx := t.Context()
	f := newRepoFixture(t)
	clienttz.NewRecorder(ctx, f.dataDir).Observe(ctx, "Asia/Kolkata")
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "web"), ProjectID: ptr("web")}); err != nil {
		t.Fatal(err)
	}
	focus := func() domain.OrchestratorIdentity {
		t.Helper()
		row, ok, err := f.store.GetProject(ctx, "web")
		if err != nil || !ok || row.Config.Identity == nil {
			t.Fatalf("project = %+v, %v, %v", row, ok, err)
		}
		return *row.Config.Identity
	}
	if err := f.mgr.TakeObjectiveSuggestion(ctx, "web", "Keep PRs moving."); err == nil {
		t.Fatal("a project that was not converted suggested an objective")
	}
	row, _, _ := f.store.GetProject(ctx, "web")
	row.Config.Routines = []domain.OrchestratorRoutine{{ID: "rt_mine", Name: "Mine", Schedule: "0 8 * * *", Instruction: "x", RunAs: domain.RoutineRunAsOrchestrator}}
	if _, err := f.store.ReplaceProjectConfigAt(ctx, "web", row.ConfigRevision, row.Config); err != nil {
		t.Fatal(err)
	}
	if _, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{SetUp: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}
	if got := focus().FirstFocus; got != domain.FirstFocusAsk {
		t.Fatalf("after setup: %q", got)
	}
	if err := f.store.MarkFirstFocusAsked(ctx, "web"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{SetUp: boolPtr(true), Color: ptr("green")}); err != nil {
		t.Fatal(err)
	}
	if got := focus().FirstFocus; got != domain.FirstFocusAsked {
		t.Fatalf("a later edit asks again: %q", got)
	}
	if err := f.mgr.TakeObjectiveSuggestion(ctx, "web", "Keep PRs moving."); err != nil {
		t.Fatal(err)
	}
	if err := f.mgr.TakeObjectiveSuggestion(ctx, "web", "Something else."); err == nil {
		t.Fatal("suggested twice")
	}
	if err := f.mgr.AcceptObjectiveSuggestion(ctx, "web", strings.Repeat("x", 100_000), false); err == nil {
		t.Fatal("saved an objective that is too long")
	}
	if err := f.mgr.AcceptObjectiveSuggestion(ctx, "web", "Keep PRs moving.", true); err != nil {
		t.Fatal(err)
	}
	if err := f.mgr.AcceptObjectiveSuggestion(ctx, "web", "Another.", true); err == nil {
		t.Fatal("replaced an objective the user has")
	}
	row, _, _ = f.store.GetProject(ctx, "web")
	if id := row.Config.Identity; id.Objective != "Keep PRs moving." || !id.PRWatch || !id.SetUp || id.Color != "green" || id.FirstFocus != "" {
		t.Fatalf("identity = %+v", id)
	}
	if r := row.Config.Routines; len(r) != 2 || r[0].ID != "rt_mine" || r[0].Timezone != "" || !r[1].ObjectiveManaged || r[1].Timezone != "Asia/Kolkata" {
		t.Fatalf("routines = %+v", r)
	}
}
