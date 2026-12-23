package automation

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/sentryobs"
)

func requireUnsupportedEffort(t *testing.T, err error) {
	t.Helper()
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Kind != apierr.KindInvalid || apiErr.Code != "UNSUPPORTED_EFFORT" {
		t.Fatalf("err = %v, want an Invalid UNSUPPORTED_EFFORT", err)
	}
	if sentryobs.IsFault(apiErr.Code, err) {
		t.Fatal("a refused effort the caller chose was reported as a daemon fault")
	}
}

func scheduledInput(harness domain.AgentHarness, effort string) CreateInput {
	return CreateInput{ProjectID: "scheduled", DisplayName: "Review", Prompt: "Review", Kind: domain.KindWorker, Harness: harness, Effort: effort, RRule: "FREQ=DAILY", Timezone: "UTC"}
}

func TestCreateRefusesEffortTheHarnessCannotTake(t *testing.T) {
	for _, tc := range []struct {
		name    string
		harness domain.AgentHarness
		effort  string
	}{
		{name: "harness without effort", harness: domain.HarnessAider, effort: "high"},
		{name: "not a Kiro level", harness: domain.HarnessKiro, effort: "turbo"},
		{name: "no Claude model has it", harness: domain.HarnessClaudeCode, effort: "minimal"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := newFakeStore()
			svc := New(Deps{Store: store})
			_, err := svc.Create(context.Background(), scheduledInput(tc.harness, tc.effort))
			requireUnsupportedEffort(t, err)
			if len(store.automations) != 0 {
				t.Fatalf("saved %d automations after a refused effort", len(store.automations))
			}
		})
	}
}

func TestCreateAcceptsEffortsOnlyARunCanJudge(t *testing.T) {
	for _, tc := range []struct {
		name    string
		harness domain.AgentHarness
		effort  string
	}{
		{name: "Claude level", harness: domain.HarnessClaudeCode, effort: "high"},
		{name: "Kiro level", harness: domain.HarnessKiro, effort: "none"},
		// Codex levels come from the model catalog, which saving never reads.
		{name: "Codex level", harness: domain.HarnessCodex, effort: "minimal"},
		// Grok takes effort in Chat mode only, which the run decides.
		{name: "Grok", harness: domain.HarnessGrok, effort: "high"},
		// No harness: the project's default agent decides at run time.
		{name: "project default harness", effort: "turbo"},
		{name: "no effort on a harness without effort", harness: domain.HarnessAider},
	} {
		t.Run(tc.name, func(t *testing.T) {
			created, err := New(Deps{Store: newFakeStore()}).Create(context.Background(), scheduledInput(tc.harness, tc.effort))
			if err != nil {
				t.Fatal(err)
			}
			if created.Effort != tc.effort {
				t.Fatalf("effort = %q, want %q", created.Effort, tc.effort)
			}
		})
	}
}

func TestUpdateChecksEffortAgainstTheResultingHarness(t *testing.T) {
	ctx := context.Background()
	store := newFakeStore()
	svc := New(Deps{Store: store})
	created, err := svc.Create(ctx, scheduledInput(domain.HarnessClaudeCode, "high"))
	if err != nil {
		t.Fatal(err)
	}

	bad := "turbo"
	_, err = svc.Update(ctx, created.ID, UpdateInput{Effort: &bad})
	requireUnsupportedEffort(t, err)
	aider, high := domain.HarnessAider, "high"
	_, err = svc.Update(ctx, created.ID, UpdateInput{Harness: &aider, Effort: &high})
	requireUnsupportedEffort(t, err)
	if stored := store.automations[created.ID]; stored.Harness != domain.HarnessClaudeCode || stored.Effort != "high" {
		t.Fatalf("stored after refused updates = (%q, %q), want unchanged", stored.Harness, stored.Effort)
	}

	// Switching to a harness without effort clears the stored level.
	updated, err := svc.Update(ctx, created.ID, UpdateInput{Harness: &aider})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Harness != aider || updated.Effort != "" {
		t.Fatalf("after harness switch = (%q, %q)", updated.Harness, updated.Effort)
	}
	empty := ""
	if updated, err = svc.Update(ctx, created.ID, UpdateInput{Effort: &empty}); err != nil || updated.Effort != "" {
		t.Fatalf("clear effort = (%q, %v)", updated.Effort, err)
	}
}

// A level saved before the check existed stays until effort itself is changed:
// an unrelated update, or one that repeats the same harness, still succeeds.
func TestUpdateKeepsAStoredEffortItDoesNotChange(t *testing.T) {
	ctx := context.Background()
	store := newFakeStore()
	svc := New(Deps{Store: store})
	created, err := svc.Create(ctx, scheduledInput(domain.HarnessAider, ""))
	if err != nil {
		t.Fatal(err)
	}
	legacy := store.automations[created.ID]
	legacy.Effort = "turbo"
	store.automations[created.ID] = legacy

	name, aider := "Renamed", domain.HarnessAider
	updated, err := svc.Update(ctx, created.ID, UpdateInput{DisplayName: &name, Harness: &aider})
	if err != nil {
		t.Fatal(err)
	}
	if updated.DisplayName != name || updated.Effort != "turbo" {
		t.Fatalf("updated = (%q, %q)", updated.DisplayName, updated.Effort)
	}
	empty := ""
	if updated, err = svc.Update(ctx, created.ID, UpdateInput{Effort: &empty}); err != nil || updated.Effort != "" {
		t.Fatalf("clear legacy effort = (%q, %v)", updated.Effort, err)
	}
}
