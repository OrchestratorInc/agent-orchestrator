package store_test

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Dropping or mis-mapping any definition field in the SQLite boundary must
// make this test fail; the scheduler must restart from the same durable rule
// and timezone the user created.
func TestAutomationCreateAndGetRoundTripsDefinition(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	lastRun := now.Add(-24 * time.Hour)
	want := domain.Automation{
		OwnerID: "a", OwnerName: "First bot",
		ID:          "automation-1",
		ProjectID:   "scheduled",
		DisplayName: "Morning triage",
		Prompt:      "Review new issues",
		TemplateID:  "daily_issue_triage_v1",
		UseCase:     "issue_triage",
		Kind:        domain.KindWorker,
		Harness:     domain.HarnessCodex,
		Model:       "gpt-5",
		Mode:        "agent",
		Effort:      "high",
		RRuleText:   "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
		Timezone:    "Asia/Calcutta",
		Enabled:     true,
		Trigger:     domain.AutomationTriggerSchedule,
		NextRunAt:   now.Add(24 * time.Hour),
		LastRunAt:   &lastRun,
		CreatedAt:   now,
		UpdatedAt:   now,
	}

	created, err := store.CreateAutomation(ctx, want)
	if err != nil {
		t.Fatalf("CreateAutomation: %v", err)
	}
	got, ok, err := store.GetAutomation(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("GetAutomation: ok=%v err=%v", ok, err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("automation round trip = %#v, want %#v", got, want)
	}

	stale := want
	want.OwnerID, want.OwnerName = "b", "Second bot"
	want.Model, want.Mode, want.Effort = "capable", "", "low"
	want.UpdatedAt = now.Add(time.Minute)
	if updated, err := store.UpdateAutomation(ctx, want); err != nil || !updated {
		t.Fatalf("UpdateAutomation: updated=%v err=%v", updated, err)
	}
	got, ok, err = store.GetAutomation(ctx, want.ID)
	if err != nil || !ok || !reflect.DeepEqual(got, want) {
		t.Fatalf("updated automation = %#v, want %#v; ok=%v err=%v", got, want, ok, err)
	}
	stale.OwnerID, stale.OwnerName = "", ""
	stale.DisplayName = "Renamed"
	if ok, err := store.UpdateAutomation(ctx, stale); err != nil || !ok {
		t.Fatal("rename failed", err)
	}
	if renamed, ok, err := store.GetAutomation(ctx, want.ID); err != nil || !ok || renamed.OwnerID != "b" || renamed.OwnerName != "Second bot" || renamed.DisplayName != stale.DisplayName {
		t.Fatal("rename changed owner", err)
	}
	got.TemplateID = "custom" // Store updates must never rewrite origin.
	got.UseCase = "ci_triage"
	if ok, err := store.UpdateAutomation(ctx, got); err != nil || !ok {
		t.Fatalf("update: %v %v", ok, err)
	}
	updated, ok, err := store.GetAutomation(ctx, got.ID)
	if err != nil || !ok || updated.TemplateID != want.TemplateID || updated.UseCase != "ci_triage" || updated.Model != want.Model || updated.Mode != want.Mode || updated.Effort != want.Effort {
		t.Fatalf("metadata update: %+v %v", updated, err)
	}
}

// Removing the occurrence conflict handling must make this test fail: a
// repeated materialization pass must return the first durable run rather than
// manufacture a second execution identity.
func TestAutomationRunCreateIsIdempotentByOccurrence(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	_, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage",
		Prompt: "Review issues", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY",
		Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("CreateAutomation: %v", err)
	}

	want := domain.AutomationRun{
		ID: "run-first", AutomationID: "automation-1", ScheduledFor: now,
		Status: domain.AutomationRunPending, CreatedAt: now, UpdatedAt: now,
	}
	first, created, err := store.CreateAutomationRun(ctx, want)
	if err != nil || !created {
		t.Fatalf("first CreateAutomationRun: created=%v err=%v", created, err)
	}
	duplicate := want
	duplicate.ID = "run-duplicate"
	got, created, err := store.CreateAutomationRun(ctx, duplicate)
	if err != nil || created {
		t.Fatalf("duplicate CreateAutomationRun: created=%v err=%v", created, err)
	}
	if got.ID != first.ID || got.ID != want.ID {
		t.Fatalf("duplicate resolved to run %q, want %q", got.ID, want.ID)
	}
}

// Removing the session-origin mapping must make this test fail: restart
// reconciliation relies on reading the exact session already created for a run.
func TestSessionPersistsAutomationRunOrigin(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	_, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage",
		Prompt: "Review issues", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY",
		Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("CreateAutomation: %v", err)
	}
	runID := domain.AutomationRunID("run-1")
	_, _, err = store.CreateAutomationRun(ctx, domain.AutomationRun{
		ID: runID, AutomationID: "automation-1", ScheduledFor: now,
		Status: domain.AutomationRunSpawning, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("CreateAutomationRun: %v", err)
	}
	rec := sampleRecord("scheduled")
	rec.AutomationRunID = &runID
	created, err := store.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	got, ok, err := store.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("GetSession: ok=%v err=%v", ok, err)
	}
	if got.AutomationRunID == nil || *got.AutomationRunID != runID {
		t.Fatalf("session automation run = %v, want %q", got.AutomationRunID, runID)
	}
}

func TestLatestAutomationRunSessionIDSkipsRunsWithoutSession(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Scan",
		Prompt: "Scan", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY",
		Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if _, found, err := store.LatestAutomationRunSessionID(ctx, "automation-1"); err != nil || found {
		t.Fatalf("no runs: found=%v err=%v", found, err)
	}
	var want domain.SessionID
	for i, runID := range []domain.AutomationRunID{"run-old", "run-new", "run-failed"} {
		at := now.Add(time.Duration(i) * time.Hour)
		if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: at, Status: domain.AutomationRunSpawning, CreatedAt: at, UpdatedAt: at}); err != nil {
			t.Fatal(err)
		}
		if runID == "run-failed" {
			continue
		}
		rec := sampleRecord("scheduled")
		rec.AutomationRunID = &runID
		created, err := store.CreateSession(ctx, rec)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.MarkAutomationRunRunning(ctx, runID, created.ID, at); err != nil {
			t.Fatal(err)
		}
		want = created.ID
	}
	got, found, err := store.LatestAutomationRunSessionID(ctx, "automation-1")
	if err != nil || !found || got != want {
		t.Fatalf("latest session = %q found=%v err=%v, want %q", got, found, err, want)
	}
}

// A retry after the scheduler's post-spawn crash window must adopt the first
// durable session instead of creating a second agent execution.
func TestSessionCreateIsIdempotentByAutomationRun(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	runID := domain.AutomationRunID("run-1")
	if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunSpawning, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	first := sampleRecord("scheduled")
	first.AutomationRunID = &runID
	created, err := store.CreateSession(ctx, first)
	if err != nil {
		t.Fatalf("first CreateSession: %v", err)
	}
	retry := sampleRecord("scheduled")
	retry.AutomationRunID = &runID
	adopted, err := store.CreateSession(ctx, retry)
	if err != nil {
		t.Fatalf("retry CreateSession: %v", err)
	}
	if adopted.ID != created.ID {
		t.Fatalf("retry session = %q, want adopted %q", adopted.ID, created.ID)
	}
}

// If this created flag is lost, Session Manager cannot distinguish a fresh
// seed from a crash-surviving seed and may launch the same occurrence twice.
func TestAutomationSessionCreateReportsWhetherSeedWasNew(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	runID := domain.AutomationRunID("run-1")
	if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunSpawning, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	seed := sampleRecord("scheduled")
	seed.AutomationRunID = &runID
	seed.OwnerID, seed.OwnerName = "a", "First bot"
	created, fresh, err := store.CreateAutomationSession(ctx, seed)
	if err != nil || !fresh {
		t.Fatalf("first CreateAutomationSession: fresh=%v err=%v", fresh, err)
	}
	got, ok, err := store.GetSession(ctx, created.ID)
	if err != nil || !ok || got.OwnerID != "a" || got.OwnerName != "First bot" {
		t.Fatalf("owner at creation: %q, %q, %v", got.OwnerID, got.OwnerName, err)
	}
	if ok, err := store.SetSessionOwner(ctx, created.ID, "b", "Second bot", now); err != nil || !ok {
		t.Fatalf("claim session: %v", err)
	}
	created.AutomationLaunchCompleted = true
	if err := store.UpdateSession(ctx, created); err != nil {
		t.Fatal(err)
	}
	adopted, fresh, err := store.CreateAutomationSession(ctx, seed)
	if err != nil || fresh {
		t.Fatalf("retry CreateAutomationSession: fresh=%v err=%v", fresh, err)
	}
	if adopted.ID != created.ID || !adopted.AutomationLaunchCompleted || adopted.OwnerID != "b" {
		t.Fatalf("adopted session = %+v, want completed %q", adopted, created.ID)
	}
}

// Removing either project/enabled filtering or stable page ordering must make
// this test fail; the API must not leak definitions across projects or reshuffle
// rows between pages.
func TestAutomationListFiltersAndPaginatesDefinitions(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "alpha")
	seedProject(t, store, "beta")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	for _, rec := range []domain.Automation{
		{ID: "alpha-1", ProjectID: "alpha", DisplayName: "First", Prompt: "One", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base, UpdatedAt: base},
		{ID: "alpha-2", ProjectID: "alpha", DisplayName: "Second", Prompt: "Two", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: false, NextRunAt: base, CreatedAt: base.Add(time.Second), UpdatedAt: base},
		{ID: "alpha-3", ProjectID: "alpha", DisplayName: "Third", Prompt: "Three", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base.Add(2 * time.Second), UpdatedAt: base},
		{ID: "beta-1", ProjectID: "beta", DisplayName: "Other", Prompt: "Other", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base.Add(3 * time.Second), UpdatedAt: base},
	} {
		if _, err := store.CreateAutomation(ctx, rec); err != nil {
			t.Fatalf("CreateAutomation %s: %v", rec.ID, err)
		}
	}
	enabled := true
	projectID := domain.ProjectID("alpha")
	page, err := store.ListAutomations(ctx, domain.AutomationFilter{
		ProjectID: &projectID, Enabled: &enabled, Limit: 1, Offset: 1,
	})
	if err != nil {
		t.Fatalf("ListAutomations: %v", err)
	}
	if page.Total != 2 || len(page.Items) != 1 || page.Items[0].ID != "alpha-3" {
		t.Fatalf("filtered page = total:%d items:%v, want total:2 [alpha-3]", page.Total, page.Items)
	}
}

// Omitting any mutable field from the update statement must make this test
// fail; schedule edits are persisted as one complete validated definition.
func TestAutomationUpdatePersistsAllMutableFields(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	rec := domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage",
		TemplateID: "custom", UseCase: "unknown",
		Prompt: "Review issues", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY",
		Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now,
	}
	if _, err := store.CreateAutomation(ctx, rec); err != nil {
		t.Fatalf("CreateAutomation: %v", err)
	}
	lastRun := now.Add(time.Hour)
	rec.Trigger = domain.AutomationTriggerSchedule
	rec.DisplayName = "Weekly triage"
	rec.Prompt = "Review the weekly queue"
	rec.UseCase = "repo_digest"
	rec.Kind = domain.KindOrchestrator
	rec.Harness = domain.HarnessClaudeCode
	rec.RRuleText = "FREQ=WEEKLY"
	rec.Timezone = "Asia/Calcutta"
	rec.Enabled = false
	rec.ContinueSession = true
	rec.NextRunAt = now.Add(7 * 24 * time.Hour)
	rec.LastRunAt = &lastRun
	rec.UpdatedAt = now.Add(2 * time.Hour)
	updated, err := store.UpdateAutomation(ctx, rec)
	if err != nil || !updated {
		t.Fatalf("UpdateAutomation: updated=%v err=%v", updated, err)
	}
	got, ok, err := store.GetAutomation(ctx, rec.ID)
	if err != nil || !ok {
		t.Fatalf("GetAutomation: ok=%v err=%v", ok, err)
	}
	if !reflect.DeepEqual(got, rec) {
		t.Fatalf("updated automation = %#v, want %#v", got, rec)
	}
}

// Reversing history order or ignoring the status filter must make this test
// fail; users and reconciliation both depend on deterministic run selection.
func TestAutomationRunHistoryFiltersNewestFirst(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage",
		Prompt: "Review issues", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY",
		Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base, UpdatedAt: base,
	}); err != nil {
		t.Fatalf("CreateAutomation: %v", err)
	}
	for _, run := range []domain.AutomationRun{
		{ID: "run-1", AutomationID: "automation-1", ScheduledFor: base, Status: domain.AutomationRunCompleted, CreatedAt: base, UpdatedAt: base},
		{ID: "run-2", AutomationID: "automation-1", ScheduledFor: base.Add(time.Hour), Status: domain.AutomationRunFailed, ErrorMessage: "missing project", CreatedAt: base, UpdatedAt: base},
		{ID: "run-3", AutomationID: "automation-1", ScheduledFor: base.Add(2 * time.Hour), Status: domain.AutomationRunFailed, ErrorMessage: "invalid config", CreatedAt: base, UpdatedAt: base},
	} {
		if _, _, err := store.CreateAutomationRun(ctx, run); err != nil {
			t.Fatalf("CreateAutomationRun %s: %v", run.ID, err)
		}
	}
	status := domain.AutomationRunFailed
	page, err := store.ListAutomationRuns(ctx, domain.AutomationRunFilter{
		AutomationID: "automation-1", Status: &status, Limit: 1, Offset: 0,
	})
	if err != nil {
		t.Fatalf("ListAutomationRuns: %v", err)
	}
	if page.Total != 2 || len(page.Items) != 1 || page.Items[0].ID != "run-3" || page.Items[0].ErrorMessage != "invalid config" {
		t.Fatalf("run page = total:%d items:%v, want newest failed run-3", page.Total, page.Items)
	}
}

// Materialization must atomically advance the definition with its occurrence
// inserts; a stale scheduler pass must not append a second batch.
func TestAutomationMaterializationUsesNextRunCompareAndSwap(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review",
		Kind: domain.KindWorker, RRuleText: "FREQ=HOURLY", Timezone: "UTC", Enabled: true,
		NextRunAt: base, CreatedAt: base, UpdatedAt: base,
	}); err != nil {
		t.Fatalf("CreateAutomation: %v", err)
	}
	runs := []domain.AutomationRun{
		{ID: "run-1", AutomationID: "automation-1", ScheduledFor: base, Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base},
		{ID: "run-2", AutomationID: "automation-1", ScheduledFor: base.Add(time.Hour), Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base},
	}
	next := base.Add(2 * time.Hour)
	applied, err := store.MaterializeAutomationRuns(ctx, "automation-1", base, runs, base.Add(time.Hour), next, base)
	if err != nil || !applied {
		t.Fatalf("MaterializeAutomationRuns: applied=%v err=%v", applied, err)
	}
	applied, err = store.MaterializeAutomationRuns(ctx, "automation-1", base, []domain.AutomationRun{{
		ID: "run-stale", AutomationID: "automation-1", ScheduledFor: base.Add(30 * time.Minute), Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base,
	}}, base, next, base)
	if err != nil || applied {
		t.Fatalf("stale MaterializeAutomationRuns: applied=%v err=%v", applied, err)
	}
	definition, _, _ := store.GetAutomation(ctx, "automation-1")
	page, err := store.ListAutomationRuns(ctx, domain.AutomationRunFilter{AutomationID: "automation-1", Limit: 10})
	if err != nil || page.Total != 2 || !definition.NextRunAt.Equal(next) {
		t.Fatalf("materialized state: definition=%#v runs=%#v err=%v", definition, page, err)
	}
}

// Removing a project archives it. Dropping the project filter from the due
// query must make this test fail: the scheduler would keep firing (and
// failing) the archived project's automation on every occurrence.
func TestAutomationDueScanSkipsArchivedProjects(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "live")
	seedProject(t, store, "removed")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	for _, projectID := range []domain.ProjectID{"live", "removed"} {
		if _, err := store.CreateAutomation(ctx, domain.Automation{
			ID: domain.AutomationID("automation-" + string(projectID)), ProjectID: projectID, DisplayName: "Triage", Prompt: "Review",
			Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true,
			NextRunAt: base, CreatedAt: base, UpdatedAt: base,
		}); err != nil {
			t.Fatalf("CreateAutomation(%s): %v", projectID, err)
		}
	}
	if archived, err := store.ArchiveProject(ctx, "removed", base); err != nil || !archived {
		t.Fatalf("ArchiveProject: archived=%v err=%v", archived, err)
	}

	due, err := store.ListDueAutomations(ctx, base.Add(time.Hour), 10)
	if err != nil {
		t.Fatalf("ListDueAutomations: %v", err)
	}
	if len(due) != 1 || due[0].ID != "automation-live" {
		t.Fatalf("due automations = %#v, want only automation-live", due)
	}
}

// A Scratchpad automation has no project, so the archived-project filter must
// not drop it: a NULL project_id never matches "IN (projects)", and the
// scheduler would then never run it.
func TestAutomationDueScanIncludesScratchpadAutomations(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "removed")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	for _, rec := range []domain.Automation{
		{ID: "automation-scratchpad", DisplayName: "Cleanup", Prompt: "Clean up", Kind: domain.KindWorker, Harness: domain.HarnessCodex, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base, UpdatedAt: base},
		{ID: "automation-removed", ProjectID: "removed", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base, UpdatedAt: base},
	} {
		if _, err := store.CreateAutomation(ctx, rec); err != nil {
			t.Fatalf("CreateAutomation(%s): %v", rec.ID, err)
		}
	}
	if archived, err := store.ArchiveProject(ctx, "removed", base); err != nil || !archived {
		t.Fatalf("ArchiveProject: archived=%v err=%v", archived, err)
	}

	due, err := store.ListDueAutomations(ctx, base.Add(time.Hour), 10)
	if err != nil {
		t.Fatalf("ListDueAutomations: %v", err)
	}
	if len(due) != 1 || due[0].ID != "automation-scratchpad" {
		t.Fatalf("due automations = %#v, want only automation-scratchpad", due)
	}
}

// The claim transaction is the non-overlap boundary. Once one occurrence is
// spawning, later pending work for that definition cannot be leased.
func TestAutomationClaimSupersedesStalePendingWithoutOverlap(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review",
		Kind: domain.KindWorker, RRuleText: "FREQ=HOURLY", Timezone: "UTC", Enabled: true,
		NextRunAt: base.Add(3 * time.Hour), CreatedAt: base, UpdatedAt: base,
	}); err != nil {
		t.Fatal(err)
	}
	for i, scheduled := range []time.Time{base, base.Add(time.Hour)} {
		if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{
			ID: domain.AutomationRunID("run-" + string(rune('1'+i))), AutomationID: "automation-1",
			ScheduledFor: scheduled, Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base,
		}); err != nil {
			t.Fatal(err)
		}
	}
	lease := base.Add(time.Minute)
	claimed, ok, err := store.ClaimNextAutomationRun(ctx, base.Add(time.Hour), lease)
	if err != nil || !ok || claimed.ID != "run-2" || claimed.Status != domain.AutomationRunSpawning || claimed.AttemptCount != 1 {
		t.Fatalf("first claim = %#v ok=%v err=%v", claimed, ok, err)
	}
	stale, ok, err := store.GetAutomationRun(ctx, "run-1")
	if err != nil || !ok || stale.Status != domain.AutomationRunFailed || stale.AttemptCount != 0 || stale.FinishedAt == nil || stale.ErrorMessage != "Superseded by a newer scheduled occurrence" {
		t.Fatalf("stale run=%+v ok=%v err=%v", stale, ok, err)
	}
	if claimed.LeaseExpiresAt == nil || !claimed.LeaseExpiresAt.Equal(lease) {
		t.Fatalf("lease = %v, want %s", claimed.LeaseExpiresAt, lease)
	}
	if second, ok, err := store.ClaimNextAutomationRun(ctx, base.Add(time.Hour), lease); err != nil || ok {
		t.Fatalf("overlapping claim = %#v ok=%v err=%v", second, ok, err)
	}
}

func TestAutomationClaimHoldsLaneUntilRunningOnlyForCalls(t *testing.T) {
	for _, tc := range []struct {
		trigger     string
		nextClaimed bool
	}{{domain.AutomationTriggerSchedule, false}, {domain.AutomationTriggerCall, true}} {
		t.Run(tc.trigger, func(t *testing.T) {
			store := newTestStore(t)
			seedProject(t, store, "scheduled")
			ctx := context.Background()
			base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
			auto := domain.Automation{
				ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review",
				Kind: domain.KindWorker, Trigger: tc.trigger, Enabled: true, CreatedAt: base, UpdatedAt: base,
			}
			if tc.trigger == domain.AutomationTriggerCall {
				auto.HookKey = "key-1"
			} else {
				auto.RRuleText, auto.Timezone, auto.NextRunAt = "FREQ=HOURLY", "UTC", base.Add(3*time.Hour)
			}
			if _, err := store.CreateAutomation(ctx, auto); err != nil {
				t.Fatal(err)
			}
			for i, scheduled := range []time.Time{base, base.Add(time.Hour)} {
				if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{
					ID: domain.AutomationRunID("run-" + string(rune('1'+i))), AutomationID: "automation-1",
					ScheduledFor: scheduled, Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base,
				}); err != nil {
					t.Fatal(err)
				}
			}
			lease := base.Add(time.Minute)
			if _, ok, err := store.ClaimNextAutomationRun(ctx, base, lease); err != nil || !ok {
				t.Fatalf("first claim ok=%v err=%v", ok, err)
			}
			if _, ok, err := store.ClaimNextAutomationRun(ctx, base, lease); err != nil || ok {
				t.Fatalf("claim beside a spawning run ok=%v err=%v, want blocked", ok, err)
			}
			if tc.trigger == domain.AutomationTriggerCall {
				extra := domain.AutomationRun{ID: "run-3", AutomationID: "automation-1", ScheduledFor: base, Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base}
				if status, err := store.InsertCalledAutomationRun(ctx, extra, base.Add(-time.Hour), 2); err != nil || status != domain.AutomationCallQueueFull {
					t.Fatalf("insert beside one spawning and one pending run = %q %v, want queue full", status, err)
				}
			}
			session, err := store.CreateSession(ctx, sampleRecord("scheduled"))
			if err != nil {
				t.Fatal(err)
			}
			if ok, err := store.MarkAutomationRunRunning(ctx, "run-1", session.ID, base); err != nil || !ok {
				t.Fatalf("mark running ok=%v err=%v", ok, err)
			}
			next, ok, err := store.ClaimNextAutomationRun(ctx, base, lease)
			if err != nil || ok != tc.nextClaimed || (ok && next.ID != "run-2") {
				t.Fatalf("claim beside a running run = %s ok=%v err=%v, want claimed=%v", next.ID, ok, err, tc.nextClaimed)
			}
		})
	}
}

func TestClaimKeepsQueuedCalls(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker,
		Trigger: domain.AutomationTriggerCall, HookKey: "key-1", Enabled: true, CreatedAt: base, UpdatedAt: base,
	}); err != nil {
		t.Fatal(err)
	}
	for i := range 3 {
		at := base.Add(time.Duration(i) * time.Second)
		run := domain.AutomationRun{ID: domain.AutomationRunID("run-" + string(rune('1'+i))), AutomationID: "automation-1", ScheduledFor: at, Status: domain.AutomationRunPending, CreatedAt: at, UpdatedAt: at}
		if status, err := store.InsertCalledAutomationRun(ctx, run, base.Add(-time.Hour), 20); err != nil || status != domain.AutomationCallAccepted {
			t.Fatalf("insert %s = %q %v", run.ID, status, err)
		}
	}
	claimed, ok, err := store.ClaimNextAutomationRun(ctx, base.Add(time.Minute), base.Add(2*time.Minute))
	if err != nil || !ok || claimed.ID != "run-1" {
		t.Fatalf("claim = %s ok=%v err=%v, want run-1", claimed.ID, ok, err)
	}
	for _, id := range []domain.AutomationRunID{"run-2", "run-3"} {
		if run, _, err := store.GetAutomationRun(ctx, id); err != nil || run.Status != domain.AutomationRunPending {
			t.Fatalf("%s = %s %q err=%v, want pending", id, run.Status, run.ErrorMessage, err)
		}
	}
}

func TestInsertCalledAutomationRunRefusesAPausedAutomation(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker,
		Trigger: domain.AutomationTriggerCall, HookKey: "key-1", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	run := domain.AutomationRun{ID: "run-1", AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending, CreatedAt: now, UpdatedAt: now}
	if status, err := store.InsertCalledAutomationRun(ctx, run, now.Add(-time.Hour), 20); err != nil || status != domain.AutomationCallDisabled {
		t.Fatalf("insert into a paused automation = %q %v, want disabled", status, err)
	}
	if _, ok, err := store.GetAutomationRun(ctx, "run-1"); err != nil || ok {
		t.Fatalf("paused automation got run ok=%v err=%v", ok, err)
	}
}

// A running run keeps the outcome recorded before its session is closed, so a
// later pass can end it correctly. Only a running run accepts one.
func TestAutomationRunRecordsOutcomeWhileRunning(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review",
		Kind: domain.KindOrchestrator, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true,
		NextRunAt: base.Add(24 * time.Hour), CreatedAt: base, UpdatedAt: base,
	}); err != nil {
		t.Fatal(err)
	}
	for i, status := range []domain.AutomationRunStatus{domain.AutomationRunRunning, domain.AutomationRunPending} {
		if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{
			ID: domain.AutomationRunID("run-" + string(status)), AutomationID: "automation-1",
			ScheduledFor: base.Add(time.Duration(i) * time.Hour), Status: status, CreatedAt: base, UpdatedAt: base,
		}); err != nil {
			t.Fatal(err)
		}
	}
	for _, failure := range []string{"Did not finish before the next scheduled run", ""} {
		if ok, err := store.RecordAutomationRunOutcome(ctx, "run-running", failure, base); err != nil || !ok {
			t.Fatalf("record %q: ok=%v err=%v", failure, ok, err)
		}
		run, _, err := store.GetAutomationRun(ctx, "run-running")
		if err != nil || run.Status != domain.AutomationRunRunning || run.ErrorMessage != failure {
			t.Fatalf("run=%+v err=%v, want running with %q", run, err, failure)
		}
	}
	if ok, err := store.RecordAutomationRunOutcome(ctx, "run-pending", "unused", base); err != nil || ok {
		t.Fatalf("record on pending run: ok=%v err=%v", ok, err)
	}
}

// Deleting a definition removes history while preserving linked sessions and
// clearing their origin link through ON DELETE SET NULL.
func TestAutomationDeleteCascadesRunsButPreservesSession(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	runID := domain.AutomationRunID("run-1")
	if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunRunning, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	rec := sampleRecord("scheduled")
	rec.AutomationRunID = &runID
	session, err := store.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	deleted, err := store.DeleteAutomation(ctx, "automation-1")
	if err != nil || !deleted {
		t.Fatalf("DeleteAutomation: deleted=%v err=%v", deleted, err)
	}
	got, ok, err := store.GetSession(ctx, session.ID)
	if err != nil || !ok || got.AutomationRunID != nil {
		t.Fatalf("surviving session = %#v ok=%v err=%v", got, ok, err)
	}
}

// A Scratchpad automation has no project: it is stored with a NULL project and
// read back with an empty one, listed with all automations but left out of any
// project's own list.
func TestAutomationScratchpadRoundTripsWithoutProject(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "alpha")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	scratchpad := domain.Automation{ID: "scratch-1", DisplayName: "Notes digest", Prompt: "Summarize", TemplateID: "custom", UseCase: "unknown", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Trigger: domain.AutomationTriggerSchedule, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base, UpdatedAt: base}
	for _, rec := range []domain.Automation{
		scratchpad,
		{ID: "alpha-1", ProjectID: "alpha", DisplayName: "Project", Prompt: "Review", Kind: domain.KindWorker, RRuleText: "FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: base, CreatedAt: base.Add(time.Second), UpdatedAt: base},
	} {
		if _, err := store.CreateAutomation(ctx, rec); err != nil {
			t.Fatalf("CreateAutomation %s: %v", rec.ID, err)
		}
	}
	got, ok, err := store.GetAutomation(ctx, "scratch-1")
	if err != nil || !ok || !reflect.DeepEqual(got, scratchpad) {
		t.Fatalf("scratchpad round trip = %#v, want %#v; ok=%v err=%v", got, scratchpad, ok, err)
	}
	all, err := store.ListAutomations(ctx, domain.AutomationFilter{Limit: 10})
	if err != nil || all.Total != 2 || len(all.Items) != 2 {
		t.Fatalf("all automations = %+v, %v; want both", all, err)
	}
	projectID := domain.ProjectID("alpha")
	alpha, err := store.ListAutomations(ctx, domain.AutomationFilter{ProjectID: &projectID, Limit: 10})
	if err != nil || alpha.Total != 1 || len(alpha.Items) != 1 || alpha.Items[0].ID != "alpha-1" {
		t.Fatalf("alpha automations = %+v, %v; want only alpha-1", alpha, err)
	}
}

func createRunNowAutomation(t *testing.T, store interface {
	CreateAutomation(context.Context, domain.Automation) (domain.Automation, error)
}, enabled bool, base time.Time) {
	t.Helper()
	if _, err := store.CreateAutomation(context.Background(), domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review",
		Kind: domain.KindWorker, RRuleText: "FREQ=HOURLY", Timezone: "UTC", Enabled: enabled,
		NextRunAt: base.Add(3 * time.Hour), CreatedAt: base, UpdatedAt: base,
	}); err != nil {
		t.Fatal(err)
	}
}

// Run now queues at most one run: an open run of any kind is returned instead.
func TestInsertManualAutomationRunRefusesBesideOpenRun(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	createRunNowAutomation(t, store, false, base)
	run := domain.AutomationRun{ID: "run-1", AutomationID: "automation-1", ScheduledFor: base, Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base}
	got, inserted, err := store.InsertManualAutomationRun(ctx, run)
	if err != nil || !inserted || got.ID != "run-1" || !got.Manual {
		t.Fatalf("insert = %+v inserted=%v err=%v", got, inserted, err)
	}
	if read, ok, err := store.GetAutomationRun(ctx, "run-1"); err != nil || !ok || !read.Manual {
		t.Fatalf("read back = %+v ok=%v err=%v, want manual", read, ok, err)
	}
	second := run
	second.ID = "run-2"
	got, inserted, err = store.InsertManualAutomationRun(ctx, second)
	if err != nil || inserted || got.ID != "run-1" || got.Status != domain.AutomationRunPending {
		t.Fatalf("second insert = %s inserted=%v err=%v, want the open run-1", got.ID, inserted, err)
	}
	if _, ok, err := store.GetAutomationRun(ctx, "run-2"); err != nil || ok {
		t.Fatalf("second run stored ok=%v err=%v", ok, err)
	}
}

// A paused automation's scheduled runs wait, but its manual run is claimed.
func TestClaimTakesManualRunOfPausedAutomation(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	createRunNowAutomation(t, store, false, base)
	if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{ID: "run-scheduled", AutomationID: "automation-1", ScheduledFor: base, Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base}); err != nil {
		t.Fatal(err)
	}
	lease := base.Add(time.Minute)
	if got, ok, err := store.ClaimNextAutomationRun(ctx, base, lease); err != nil || ok {
		t.Fatalf("claim of a paused scheduled run = %s ok=%v err=%v, want none", got.ID, ok, err)
	}
	if ok, err := store.FailAutomationRun(ctx, "run-scheduled", "test", base); err != nil || !ok {
		t.Fatalf("fail ok=%v err=%v", ok, err)
	}
	manual := domain.AutomationRun{ID: "run-manual", AutomationID: "automation-1", ScheduledFor: base.Add(time.Second), Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base}
	if _, inserted, err := store.InsertManualAutomationRun(ctx, manual); err != nil || !inserted {
		t.Fatalf("insert inserted=%v err=%v", inserted, err)
	}
	got, ok, err := store.ClaimNextAutomationRun(ctx, base.Add(time.Second), lease)
	if err != nil || !ok || got.ID != "run-manual" || got.Status != domain.AutomationRunSpawning || !got.Manual {
		t.Fatalf("claim = %+v ok=%v err=%v, want the manual run", got, ok, err)
	}
}

// A waiting manual run is never superseded by a newer scheduled occurrence,
// and never supersedes an older one.
func TestClaimDoesNotSupersedeManualRuns(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		manualAt, scheduleAt time.Duration
		claimed              domain.AutomationRunID
	}{
		{"scheduled occurrence comes due after", 0, time.Hour, "run-manual"},
		{"scheduled occurrence was due before", 30 * time.Minute, 0, "run-scheduled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := newTestStore(t)
			seedProject(t, store, "scheduled")
			ctx := context.Background()
			base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
			createRunNowAutomation(t, store, true, base)
			if _, inserted, err := store.InsertManualAutomationRun(ctx, domain.AutomationRun{ID: "run-manual", AutomationID: "automation-1", ScheduledFor: base.Add(tc.manualAt), Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base}); err != nil || !inserted {
				t.Fatalf("insert inserted=%v err=%v", inserted, err)
			}
			if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{ID: "run-scheduled", AutomationID: "automation-1", ScheduledFor: base.Add(tc.scheduleAt), Status: domain.AutomationRunPending, CreatedAt: base, UpdatedAt: base}); err != nil {
				t.Fatal(err)
			}
			now := base.Add(time.Hour)
			got, ok, err := store.ClaimNextAutomationRun(ctx, now, now.Add(time.Minute))
			if err != nil || !ok || got.ID != tc.claimed {
				t.Fatalf("claim = %s ok=%v err=%v, want %s", got.ID, ok, err, tc.claimed)
			}
			for _, id := range []domain.AutomationRunID{"run-manual", "run-scheduled"} {
				run, _, err := store.GetAutomationRun(ctx, id)
				if err != nil || run.Status == domain.AutomationRunFailed {
					t.Fatalf("%s = %s %q err=%v, want it kept", id, run.Status, run.ErrorMessage, err)
				}
			}
		})
	}
}

func TestAutomationWaitSurvivesNewerScheduleAndOnlyReleasesOnce(t *testing.T) {
	store := newTestStore(t)
	seedProject(t, store, "scheduled")
	ctx := context.Background()
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	if _, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Triage", Prompt: "Review",
		Kind: domain.KindWorker, RRuleText: "FREQ=HOURLY", Timezone: "UTC", Enabled: true,
		NextRunAt: base.Add(3 * time.Hour), CreatedAt: base, UpdatedAt: base,
	}); err != nil {
		t.Fatal(err)
	}

	create := func(id domain.AutomationRunID, at time.Time) {
		if _, _, err := store.CreateAutomationRun(ctx, domain.AutomationRun{ID: id, AutomationID: "automation-1", ScheduledFor: at, Status: domain.AutomationRunPending, CreatedAt: at, UpdatedAt: at}); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.CreateAgentAccount(ctx, domain.AgentAccount{ID: "original", Provider: domain.AgentAccountProviderClaude, Home: t.TempDir(), CreatedAt: base}); err != nil {
		t.Fatal(err)
	}
	create("first", base)
	if _, ok, err := store.ClaimNextAutomationRun(ctx, base, base.Add(time.Minute)); err != nil || !ok {
		t.Fatal("claim", err)
	}
	if err := store.WaitForAutomationLogin(ctx, "first", "original", base); err != nil {
		t.Fatal(err)
	}
	later := base.Add(time.Hour)
	if err := store.ConfirmAutomationLogin(ctx, "other", later); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := store.ClaimNextAutomationRun(ctx, later, later); err != nil || ok {
		t.Fatal("wrong account released run", err)
	}
	due := base.Add(4 * time.Hour)
	if rows, err := store.ListDueAutomations(ctx, due, 10); err != nil || len(rows) != 0 {
		t.Fatalf("waiting schedule accumulated runs: %v %v", rows, err)
	}
	for range 2 {
		if err := store.ConfirmAutomationLogin(ctx, "original", later); err != nil {
			t.Fatal(err)
		}
	}
	if first, ok, err := store.GetAutomationRun(ctx, "first"); err != nil || !ok || first.ErrorMessage != "" {
		t.Fatalf("confirmed run still waiting: %+v %v", first, err)
	}
	if rows, err := store.ListDueAutomations(ctx, due, 10); err != nil || len(rows) != 1 {
		t.Fatalf("schedule did not resume: %v %v", rows, err)
	}
	create("second", later)
	run, ok, err := store.ClaimNextAutomationRun(ctx, later, later.Add(time.Minute))
	if err != nil || !ok || run.ID != "first" || run.LoginAccountID != "original" {
		t.Fatalf("claim %+v %v", run, err)
	}
	if err := store.WaitForAutomationLogin(ctx, "first", "original", later); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := store.ClaimNextAutomationRun(ctx, later, later.Add(time.Minute)); err != nil || ok {
		t.Fatal("claimed a newer occurrence while the first waited again", err)
	}
	if active, err := store.ListActiveAutomationRuns(ctx); err != nil || len(active) != 1 || active[0].ID != "first" || active[0].ErrorMessage != domain.NeedsSignIn {
		t.Fatalf("waiting run hidden: %+v %v", active, err)
	}
	if err := store.DeleteAgentAccount(ctx, "original"); err != nil {
		t.Fatal(err)
	}
	if first, ok, err := store.GetAutomationRun(ctx, "first"); err != nil || !ok || first.Status != domain.AutomationRunFailed || first.ErrorMessage == domain.NeedsSignIn {
		t.Fatalf("removed account: %+v %v", first, err)
	}
	if next, ok, err := store.ClaimNextAutomationRun(ctx, later, later.Add(time.Minute)); err != nil || !ok || next.ID != "second" {
		t.Fatalf("next claim: %+v %v", next, err)
	}
	if err := store.WaitForAutomationLogin(ctx, "second", "original", later); err != nil {
		t.Fatal(err)
	}
	if second, ok, err := store.GetAutomationRun(ctx, "second"); err != nil || !ok || second.Status != domain.AutomationRunFailed || second.ErrorMessage != "The account for this run was removed" {
		t.Fatalf("account removed before waiting: %+v %v", second, err)
	}
	create("third", due)
	if run, ok, err := store.ClaimNextAutomationRun(ctx, due, due.Add(time.Minute)); err != nil || !ok || run.ID != "third" {
		t.Fatal("device claim", err)
	}
	device := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	if err := store.WaitForAutomationLogin(ctx, "third", device, due); err != nil {
		t.Fatal(err)
	}
	if ids, err := store.WaitingAutomationAccounts(ctx); err != nil || len(ids) != 1 || ids[0] != device {
		t.Fatal("device wait", ids, err)
	}
	if _, err := store.DeleteAutomation(ctx, "automation-1"); err != nil {
		t.Fatal(err)
	}
	if ids, err := store.WaitingAutomationAccounts(ctx); err != nil || len(ids) != 0 {
		t.Fatal("deleted automation still waiting", ids, err)
	}
}
