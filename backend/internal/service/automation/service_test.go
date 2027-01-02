package automation

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/hookcall"
)

func TestCreatePersistsWeeklyNextRunOnChosenWeekday(t *testing.T) {
	now := time.Date(2026, time.March, 6, 8, 0, 0, 0, time.UTC)
	svc := New(Deps{Store: newFakeStore(), Clock: func() time.Time { return now }})
	created, err := svc.Create(context.Background(), CreateInput{
		ProjectID: "scheduled", DisplayName: "Friday review", Prompt: "Review",
		Kind:  domain.KindWorker,
		RRule: "FREQ=WEEKLY;BYDAY=FR;BYHOUR=9;BYMINUTE=30;BYSECOND=0", Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	want := time.Date(2026, time.March, 6, 9, 30, 0, 0, time.UTC)
	if !created.NextRunAt.Equal(want) {
		t.Fatalf("next run = %s, want %s", created.NextRunAt, want)
	}
	if !strings.Contains(created.RRuleText, "BYDAY=FR") {
		t.Fatalf("stored rule %q dropped Friday", created.RRuleText)
	}
}

func TestCreateTakesPromptsUpToTheSessionLimit(t *testing.T) {
	svc := New(Deps{Store: newFakeStore(), Clock: func() time.Time {
		return time.Date(2026, time.March, 6, 15, 0, 0, 0, time.UTC)
	}})
	create := func(prompt string) (domain.Automation, error) {
		return svc.Create(context.Background(), CreateInput{
			ProjectID: "scheduled", DisplayName: "Long prompt",
			Prompt: prompt, Kind: domain.KindWorker,
			RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0", Timezone: "UTC",
		})
	}

	prompt := strings.Repeat("界", 20000)
	created, err := create(prompt)
	if err != nil || created.Prompt != prompt {
		t.Fatalf("Create = %d-byte prompt, %v; want the %d-byte prompt kept", len(created.Prompt), err, len(prompt))
	}
	_, err = create(strings.Repeat("x", 100<<10+1))
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "INVALID_AUTOMATION_PROMPT" {
		t.Fatalf("Create over 100 KiB error = %v, want INVALID_AUTOMATION_PROMPT", err)
	}
}

func TestCalledAutomationPromptStaysWithinTheCallLimit(t *testing.T) {
	ctx := context.Background()
	svc := New(Deps{Store: newFakeStore(), Clock: func() time.Time {
		return time.Date(2026, time.March, 6, 15, 0, 0, 0, time.UTC)
	}})
	long := strings.Repeat("x", hookcall.MaxPromptBytes+1)
	input := CreateInput{ProjectID: "scheduled", DisplayName: "On call", Prompt: long, Kind: domain.KindWorker, Trigger: domain.AutomationTriggerCall}
	var apiErr *apierr.Error
	if _, err := svc.Create(ctx, input); !errors.As(err, &apiErr) || apiErr.Code != "INVALID_AUTOMATION_PROMPT" {
		t.Fatalf("Create over 64 KiB error = %v, want INVALID_AUTOMATION_PROMPT", err)
	}
	input.Prompt = "Triage"
	created, err := svc.Create(ctx, input)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, err := svc.Update(ctx, created.ID, UpdateInput{Prompt: &long}); !errors.As(err, &apiErr) || apiErr.Code != "INVALID_AUTOMATION_PROMPT" {
		t.Fatalf("Update over 64 KiB error = %v, want INVALID_AUTOMATION_PROMPT", err)
	}
}

type fakeStore struct {
	projects    map[string]domain.ProjectRecord
	automations map[domain.AutomationID]domain.Automation
	latestRuns  map[domain.AutomationID]domain.AutomationRun
	activeRuns  []domain.AutomationRun
	latestCalls int
	latestErr   error
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		projects: map[string]domain.ProjectRecord{
			"scheduled": {ID: "scheduled", Path: "/tmp/scheduled"},
		},
		automations: map[domain.AutomationID]domain.Automation{},
		latestRuns:  map[domain.AutomationID]domain.AutomationRun{},
	}
}

func (f *fakeStore) ListLatestAutomationRuns(_ context.Context, ids []domain.AutomationID) (map[domain.AutomationID]domain.AutomationRun, error) {
	f.latestCalls++
	if f.latestErr != nil {
		return nil, f.latestErr
	}
	out := make(map[domain.AutomationID]domain.AutomationRun)
	for _, id := range ids {
		if run, ok := f.latestRuns[id]; ok {
			out[id] = run
		}
	}
	return out, nil
}

func (f *fakeStore) ListActiveAutomationRuns(context.Context) ([]domain.AutomationRun, error) {
	return f.activeRuns, nil
}

func (f *fakeStore) GetProject(_ context.Context, id string) (domain.ProjectRecord, bool, error) {
	rec, ok := f.projects[id]
	return rec, ok, nil
}

func (f *fakeStore) CreateAutomation(_ context.Context, rec domain.Automation) (domain.Automation, error) {
	f.automations[rec.ID] = rec
	return rec, nil
}

func (f *fakeStore) GetAutomation(_ context.Context, id domain.AutomationID) (domain.Automation, bool, error) {
	rec, ok := f.automations[id]
	return rec, ok, nil
}

func (f *fakeStore) ListAutomations(_ context.Context, filter domain.AutomationFilter) (domain.AutomationPage, error) {
	items := make([]domain.Automation, 0, len(f.automations))
	for _, item := range f.automations {
		items = append(items, item)
	}
	return domain.AutomationPage{Items: items, Total: int64(len(items))}, nil
}

func (f *fakeStore) UpdateAutomation(_ context.Context, id domain.AutomationID, edit func(domain.Automation) (domain.Automation, error)) (bool, error) {
	rec, ok := f.automations[id]
	if !ok {
		return false, nil
	}
	updated, err := edit(rec)
	if err != nil {
		return false, err
	}
	if updated.OwnerID == "" {
		updated.OwnerID, updated.OwnerName = rec.OwnerID, rec.OwnerName
	}
	f.automations[id] = updated
	return true, nil
}

func (f *fakeStore) DeleteAutomation(_ context.Context, id domain.AutomationID) (bool, error) {
	if _, ok := f.automations[id]; !ok {
		return false, nil
	}
	delete(f.automations, id)
	return true, nil
}

func (f *fakeStore) ListAutomationRuns(_ context.Context, filter domain.AutomationRunFilter) (domain.AutomationRunPage, error) {
	return domain.AutomationRunPage{}, nil
}

func TestListLoadsLatestRunsInOneStoreCall(t *testing.T) {
	store := newFakeStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1"}
	store.automations["automation-2"] = domain.Automation{ID: "automation-2"}
	store.latestRuns["automation-2"] = domain.AutomationRun{ID: "run-2", AutomationID: "automation-2", Status: domain.AutomationRunPending}
	store.activeRuns = []domain.AutomationRun{{ID: "blocking-run", AutomationID: "automation-2", Status: domain.AutomationRunRunning}}
	svc := New(Deps{Store: store})
	page, err := svc.List(context.Background(), domain.AutomationFilter{})
	if err != nil {
		t.Fatal(err)
	}
	if store.latestCalls != 1 {
		t.Fatalf("latest-run queries = %d, want 1", store.latestCalls)
	}
	found := false
	for _, item := range page.Items {
		if item.ID == "automation-2" {
			found = item.LatestRun != nil && item.LatestRun.ID == "run-2" && item.ActiveRun != nil && item.ActiveRun.ID == "blocking-run"
		} else if item.ActiveRun != nil {
			t.Fatalf("%s active run = %#v, want none", item.ID, item.ActiveRun)
		}
	}
	if !found {
		t.Fatalf("page = %#v, want latest and active runs attached", page)
	}
	got, err := svc.Get(context.Background(), "automation-2")
	if err != nil || got.ActiveRun == nil || got.ActiveRun.ID != "blocking-run" {
		t.Fatalf("get = %#v err=%v, want the blocking run attached", got, err)
	}
}

// Removing server-side canonicalization, default enabling, or injected durable
// identity must make this test fail.
func TestCreateValidatesAndPersistsCanonicalAutomation(t *testing.T) {
	now := time.Date(2026, time.March, 6, 15, 0, 0, 0, time.UTC)
	store := newFakeStore()
	svc := New(Deps{
		Store: store,
		Clock: func() time.Time { return now },
		NewID: func() string { return "generated-id" },
	})

	got, err := svc.Create(context.Background(), CreateInput{
		ProjectID: "scheduled", DisplayName: "  Morning triage  ",
		Prompt: "  Review new issues  ", Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Cron: "0 9 * * 1-5",
		Timezone: "America/New_York",
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if got.ID != "automation-generated-id" || got.DisplayName != "Morning triage" || got.Prompt != "Review new issues" || !got.Enabled {
		t.Fatalf("created automation = %#v", got)
	}
	wantNext := time.Date(2026, time.March, 9, 13, 0, 0, 0, time.UTC)
	if !got.NextRunAt.Equal(wantNext) || got.RRuleText == "" {
		t.Fatalf("canonical schedule = next:%s rule:%q, want next:%s", got.NextRunAt, got.RRuleText, wantNext)
	}
	if persisted := store.automations[got.ID]; persisted.ID != got.ID || persisted.RRuleText != got.RRuleText {
		t.Fatalf("persisted automation = %#v, want created record", persisted)
	}
}

// Removing patch semantics, re-enable schedule advancement, or schedule
// replacement canonicalization must make this test fail.
func TestUpdateAppliesOnlyProvidedFieldsAndReenablesFromNow(t *testing.T) {
	now := time.Date(2026, time.March, 8, 15, 30, 0, 0, time.UTC)
	store := newFakeStore()
	store.automations["automation-1"] = domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Old name", OwnerID: "bot-a", OwnerName: "First bot",
		Prompt: "Keep this", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		RRuleText: "DTSTART:20260301T140000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
		Timezone:  "America/New_York", Enabled: false,
		NextRunAt: time.Date(2026, time.March, 2, 14, 0, 0, 0, time.UTC),
		CreatedAt: now.Add(-24 * time.Hour), UpdatedAt: now.Add(-24 * time.Hour),
	}
	svc := New(Deps{Store: store, Clock: func() time.Time { return now }})
	name, enabled := "New name", true
	cron, zone := "45 10 * * *", "America/New_York"

	got, err := svc.Update(context.Background(), "automation-1", UpdateInput{
		DisplayName: &name, Cron: &cron, Timezone: &zone, Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("Update: %v", err)
	}
	if got.DisplayName != name || got.Prompt != "Keep this" || !got.Enabled || got.OwnerID != "bot-a" || got.OwnerName != "First bot" {
		t.Fatalf("updated automation = %#v", got)
	}
	wantNext := time.Date(2026, time.March, 9, 14, 45, 0, 0, time.UTC)
	if !got.NextRunAt.Equal(wantNext) || got.Timezone != zone {
		t.Fatalf("next = %s in %q, want %s in %q", got.NextRunAt, got.Timezone, wantNext, zone)
	}
}

// Disabling is only a scheduling gate; it must not rewrite the outstanding
// occurrence or any durable history pointer.
func TestUpdateDisablePreservesNextOccurrence(t *testing.T) {
	now := time.Date(2026, time.March, 8, 15, 30, 0, 0, time.UTC)
	next := now.Add(time.Hour)
	last := now.Add(-24 * time.Hour)
	store := newFakeStore()
	store.automations["automation-1"] = domain.Automation{
		ID: "automation-1", ProjectID: "scheduled", DisplayName: "Daily", Prompt: "Work",
		Kind: domain.KindWorker, RRuleText: "DTSTART:20260301T160000\nRRULE:FREQ=DAILY",
		Timezone: "UTC", Enabled: true, NextRunAt: next, LastRunAt: &last,
	}
	svc := New(Deps{Store: store, Clock: func() time.Time { return now }})
	disabled := false
	got, err := svc.Update(context.Background(), "automation-1", UpdateInput{Enabled: &disabled})
	if err != nil {
		t.Fatalf("Update: %v", err)
	}
	if got.Enabled || !got.NextRunAt.Equal(next) || got.LastRunAt == nil || !got.LastRunAt.Equal(last) {
		t.Fatalf("disabled automation = %#v", got)
	}
}

func TestUpdateTimezonePreservesWallClockSchedule(t *testing.T) {
	for _, tc := range []struct {
		name, from, to, now, next, following string
	}{
		{"UTC to named", "UTC", "America/New_York", "2026-10-06T16:00:00Z", "2026-10-07T13:00:00Z", "2026-10-08T13:00:00Z"},
		{"named to UTC", "America/New_York", "UTC", "2026-10-06T16:00:00Z", "2026-10-07T09:00:00Z", "2026-10-08T09:00:00Z"},
		{"named to named", "America/New_York", "Europe/London", "2026-10-06T16:00:00Z", "2026-10-07T08:00:00Z", "2026-10-08T08:00:00Z"},
		{"spring DST", "UTC", "America/New_York", "2026-03-06T16:00:00Z", "2026-03-07T14:00:00Z", "2026-03-08T13:00:00Z"},
		{"autumn DST", "Europe/London", "America/New_York", "2026-10-30T16:00:00Z", "2026-10-31T13:00:00Z", "2026-11-01T14:00:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, replaceCron := range []bool{false, true} {
				now, err := time.Parse(time.RFC3339, tc.now)
				if err != nil {
					t.Fatal(err)
				}
				store := newFakeStore()
				svc := New(Deps{Store: store, Clock: func() time.Time { return now }})
				disabled := false
				created, err := svc.Create(context.Background(), CreateInput{
					ProjectID: "scheduled", DisplayName: "Daily", Prompt: "Review", Kind: domain.KindWorker,
					Cron: "0 9 * * *", Timezone: tc.from, Enabled: &disabled,
				})
				if err != nil {
					t.Fatal(err)
				}
				input := UpdateInput{Timezone: &tc.to}
				cron := "0 9 * * *"
				if replaceCron {
					input.Cron = &cron
				}
				got, err := svc.Update(context.Background(), created.ID, input)
				if err != nil {
					t.Fatalf("Update (cron=%v): %v", replaceCron, err)
				}
				if got.Enabled || got.Timezone != tc.to || got.NextRunAt.Format(time.RFC3339) != tc.next {
					t.Fatalf("Update (cron=%v) = %#v, want disabled in %s, next %s", replaceCron, got, tc.to, tc.next)
				}
				persisted := store.automations[created.ID]
				following, err := NextOccurrence(persisted.RRuleText, persisted.Timezone, persisted.NextRunAt)
				if err != nil || following.Format(time.RFC3339) != tc.following {
					t.Fatalf("persisted following = %s, %v; want %s", following, err, tc.following)
				}
			}
		})
	}
}

func TestUpdateTimezonePreservesIntervalAnchor(t *testing.T) {
	now := time.Date(2026, time.October, 6, 16, 0, 0, 0, time.UTC)
	store := newFakeStore()
	svc := New(Deps{Store: store, Clock: func() time.Time { return now }})
	disabled := false
	created, err := svc.Create(context.Background(), CreateInput{
		ProjectID: "scheduled", DisplayName: "Alternate days", Prompt: "Review", Kind: domain.KindWorker,
		RRule: "DTSTART:20261001T093000Z\nRRULE:FREQ=DAILY;INTERVAL=2", Timezone: "UTC", Enabled: &disabled,
	})
	if err != nil {
		t.Fatal(err)
	}
	zone := "America/New_York"
	got, err := svc.Update(context.Background(), created.ID, UpdateInput{Timezone: &zone})
	if err != nil {
		t.Fatal(err)
	}
	if got.Enabled || got.NextRunAt.Format(time.RFC3339) != "2026-10-07T13:30:00Z" || !strings.Contains(got.RRuleText, "DTSTART;TZID=America/New_York:20261001T093000") {
		t.Fatalf("updated interval schedule = %#v", got)
	}
}

// A timezone-only edit must not delay a schedule that has already started:
// re-anchoring a recent DTSTART in a zone further west would otherwise put it
// in the future and skip every occurrence before it.
func TestUpdateTimezoneDoesNotDelayStartedSchedule(t *testing.T) {
	for _, tc := range []struct {
		name, cron, rrule, to, next string
	}{
		{"hourly keeps cadence", "", "FREQ=HOURLY", "America/Los_Angeles", "2026-10-06T13:01:00Z"},
		{"daily runs today", "0 9 * * *", "", "America/Los_Angeles", "2026-10-06T16:00:00Z"},
		{"weekly runs today", "0 9 * * 2,4", "", "America/Los_Angeles", "2026-10-06T16:00:00Z"},
		{"future anchor stays put", "", "DTSTART:20261101T093000Z\nRRULE:FREQ=DAILY;INTERVAL=2", "America/New_York", "2026-11-01T14:30:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Date(2026, time.October, 6, 12, 0, 0, 0, time.UTC)
			store := newFakeStore()
			svc := New(Deps{Store: store, Clock: func() time.Time { return now }})
			disabled := false
			created, err := svc.Create(context.Background(), CreateInput{
				ProjectID: "scheduled", DisplayName: "Recent", Prompt: "Review", Kind: domain.KindWorker,
				Cron: tc.cron, RRule: tc.rrule, Timezone: "UTC", Enabled: &disabled,
			})
			if err != nil {
				t.Fatal(err)
			}
			now = now.Add(5 * time.Minute)
			got, err := svc.Update(context.Background(), created.ID, UpdateInput{Timezone: &tc.to})
			if err != nil {
				t.Fatal(err)
			}
			if got.Timezone != tc.to || got.NextRunAt.Format(time.RFC3339) != tc.next {
				t.Fatalf("Update = %#v, want next %s in %s", got, tc.next, tc.to)
			}
		})
	}
}

func TestUpdateTimezoneRejectsExplicitConflictingRule(t *testing.T) {
	now := time.Date(2026, time.October, 6, 16, 0, 0, 0, time.UTC)
	store := newFakeStore()
	svc := New(Deps{Store: store, Clock: func() time.Time { return now }})
	disabled := false
	created, err := svc.Create(context.Background(), CreateInput{
		ProjectID: "scheduled", DisplayName: "Daily", Prompt: "Review", Kind: domain.KindWorker,
		Cron: "0 9 * * *", Timezone: "America/New_York", Enabled: &disabled,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, zone := range []string{"UTC", "Europe/London"} {
		_, err := svc.Update(context.Background(), created.ID, UpdateInput{RRule: &created.RRuleText, Timezone: &zone})
		var apiError *apierr.Error
		if !errors.As(err, &apiError) || apiError.Code != "INVALID_AUTOMATION_SCHEDULE" || !strings.Contains(apiError.Message, "conflicts") {
			t.Fatalf("Update error = %v, want timezone conflict", err)
		}
		got := store.automations[created.ID]
		if got.Enabled || got.RRuleText != created.RRuleText || got.Timezone != created.Timezone || !got.NextRunAt.Equal(created.NextRunAt) {
			t.Fatalf("failed update changed stored definition: %#v", got)
		}
	}
}

func TestCRUDReturnsNotFoundAndDeleteRemovesDefinition(t *testing.T) {
	store := newFakeStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1"}
	svc := New(Deps{Store: store})

	if _, err := svc.Get(context.Background(), "missing"); !isAPIError(err, apierr.KindNotFound) {
		t.Fatalf("Get missing error = %v", err)
	}
	if err := svc.Delete(context.Background(), "automation-1"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, ok := store.automations["automation-1"]; ok {
		t.Fatal("deleted automation remains in store")
	}
	if err := svc.Delete(context.Background(), "automation-1"); !isAPIError(err, apierr.KindNotFound) {
		t.Fatalf("Delete missing error = %v", err)
	}
}

func isAPIError(err error, kind apierr.Kind) bool {
	var apiError *apierr.Error
	return errors.As(err, &apiError) && apiError.Kind == kind
}

// Creation intent is emitted only after persistence; updates and invalid/failed
// creations must not inflate the canonical creation count.
func TestCreationIntentTelemetry(t *testing.T) {
	for _, tc := range []struct{ template, useCase, wantTemplate, wantUseCase string }{
		{"", "", "custom", "unknown"},
		{"daily_pr_review_v1", "pr_review", "daily_pr_review_v1", "pr_review"},
		{"daily_issue_triage_v1", "issue_triage", "daily_issue_triage_v1", "issue_triage"},
		{"weekly_release_notes_v1", "release_notes", "weekly_release_notes_v1", "release_notes"},
		{"custom", "other", "custom", "other"},
	} {
		t.Run(tc.wantTemplate+"/"+tc.wantUseCase, func(t *testing.T) {
			store := newFakeStore()
			sink := &intentSink{store: store, t: t}
			svc := New(Deps{Store: store, Telemetry: sink})
			input := intentInput()
			input.TemplateID, input.UseCase = tc.template, tc.useCase
			created, err := svc.Create(context.Background(), input)
			if err != nil {
				t.Fatal(err)
			}
			if created.TemplateID != tc.wantTemplate || created.UseCase != tc.wantUseCase {
				t.Fatalf("metadata = %+v", created)
			}
			if len(sink.events) != 1 {
				t.Fatalf("events = %+v", sink.events)
			}
			event := sink.events[0]
			want := map[string]any{"template_id": tc.wantTemplate, "use_case": tc.wantUseCase}
			if event.Name != "ao.automation.created" || !reflect.DeepEqual(event.Payload, want) || event.ProjectID != nil || event.SessionID != nil || event.RequestID != "" {
				t.Fatalf("unsafe or incorrect event: %+v", event)
			}
			useCase := "ci_triage"
			updated, err := svc.Update(context.Background(), created.ID, UpdateInput{UseCase: &useCase})
			if err != nil || updated.UseCase != useCase || updated.TemplateID != created.TemplateID {
				t.Fatalf("update=%+v error=%v", updated, err)
			}
			if len(sink.events) != 1 {
				t.Fatal("update emitted creation event")
			}
		})
	}
}

func TestCreationIntentRejectsInvalidMetadataAndStoreFailures(t *testing.T) {
	for _, field := range []string{"template", "useCase", "store"} {
		t.Run(field, func(t *testing.T) {
			store := newFakeStore()
			sink := &intentSink{store: store, t: t}
			var persistence Store = store
			input := intentInput()
			switch field {
			case "template":
				input.TemplateID = "private prompt"
			case "useCase":
				input.UseCase = "private prompt"
			case "store":
				persistence = failingIntentStore{store}
			}
			svc := New(Deps{Store: persistence, Telemetry: sink})
			if _, err := svc.Create(context.Background(), input); err == nil {
				t.Fatal("expected error")
			}
			if len(sink.events) != 0 || len(store.automations) != 0 {
				t.Fatal("failed creation persisted or emitted")
			}
		})
	}
	store := newFakeStore()
	svc := New(Deps{Store: store})
	created, err := svc.Create(context.Background(), intentInput())
	if err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"", "secret", "PR_REVIEW"} {
		if _, err := svc.Update(context.Background(), created.ID, UpdateInput{UseCase: &invalid}); err == nil {
			t.Fatalf("accepted %q", invalid)
		}
	}
	if store.automations[created.ID].UseCase != "unknown" {
		t.Fatal("invalid update mutated stored purpose")
	}
}

func intentInput() CreateInput {
	return CreateInput{ProjectID: "scheduled", DisplayName: "private name", Prompt: "private prompt", Kind: domain.KindWorker, RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0", Timezone: "UTC"}
}

type failingIntentStore struct{ *fakeStore }

func (f failingIntentStore) CreateAutomation(context.Context, domain.Automation) (domain.Automation, error) {
	return domain.Automation{}, errors.New("disk full")
}

type intentSink struct {
	t      *testing.T
	store  *fakeStore
	events []ports.TelemetryEvent
}

func (s *intentSink) Emit(_ context.Context, event ports.TelemetryEvent) {
	s.t.Helper()
	if len(s.store.automations) == 0 {
		s.t.Fatal("event emitted before persistence")
	}
	s.events = append(s.events, event)
}
func (s *intentSink) Close(context.Context) error { return nil }

func TestAutomationModelSettingsUpdateAndClear(t *testing.T) {
	ctx := context.Background()
	svc := New(Deps{Store: newFakeStore()})
	created, err := svc.Create(ctx, CreateInput{ProjectID: "scheduled", DisplayName: "Review", Prompt: "Review", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Model: "gpt-5", Effort: "high", RRule: "FREQ=DAILY", Timezone: "UTC"})
	if err != nil {
		t.Fatal(err)
	}
	if created.Model != "gpt-5" || created.Effort != "high" {
		t.Fatalf("created = %#v", created)
	}
	name := "Renamed"
	updated, err := svc.Update(ctx, created.ID, UpdateInput{DisplayName: &name})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Model != "gpt-5" || updated.Effort != "high" {
		t.Fatalf("updated = %#v", updated)
	}
	empty := ""
	updated, err = svc.Update(ctx, created.ID, UpdateInput{Model: &empty, Effort: &empty, Mode: &empty})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Model != "" || updated.Effort != "" || updated.Mode != "" {
		t.Fatalf("cleared = %#v", updated)
	}
}

func TestUpdateHarnessResetsOnlyOmittedTuning(t *testing.T) {
	amp, claude, codex, projectDefault := domain.HarnessAmp, domain.HarnessClaudeCode, domain.HarnessCodex, domain.AgentHarness("")
	model, mode, effort := "claude-sonnet-4-5", "smart", "low"
	tests := []struct {
		name                            string
		input                           UpdateInput
		wantHarness                     domain.AgentHarness
		wantModel, wantMode, wantEffort string
	}{
		{name: "switch to Amp", input: UpdateInput{Harness: &amp}, wantHarness: amp},
		{name: "switch to Claude", input: UpdateInput{Harness: &claude}, wantHarness: claude},
		{name: "switch to project default", input: UpdateInput{Harness: &projectDefault}},
		{name: "same harness preserves tuning", input: UpdateInput{Harness: &codex}, wantHarness: codex, wantModel: "gpt-5", wantMode: "old-mode", wantEffort: "high"},
		{name: "omitted harness preserves tuning", input: UpdateInput{}, wantHarness: codex, wantModel: "gpt-5", wantMode: "old-mode", wantEffort: "high"},
		{name: "explicit model replaces old model", input: UpdateInput{Harness: &claude, Model: &model}, wantHarness: claude, wantModel: model},
		{name: "explicit mode replaces old mode", input: UpdateInput{Harness: &amp, Mode: &mode}, wantHarness: amp, wantMode: mode},
		{name: "explicit effort replaces old effort", input: UpdateInput{Harness: &claude, Effort: &effort}, wantHarness: claude, wantEffort: effort},
		{name: "explicit model and effort preserved", input: UpdateInput{Harness: &claude, Model: &model, Effort: &effort}, wantHarness: claude, wantModel: model, wantEffort: effort},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			svc := New(Deps{Store: newFakeStore()})
			created, err := svc.Create(ctx, CreateInput{ProjectID: "scheduled", DisplayName: "Review", Prompt: "Review", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Model: "gpt-5", Mode: "old-mode", Effort: "high", RRule: "FREQ=DAILY", Timezone: "UTC"})
			if err != nil {
				t.Fatal(err)
			}
			updated, err := svc.Update(ctx, created.ID, tt.input)
			if err != nil {
				t.Fatal(err)
			}
			if updated.Harness != tt.wantHarness || updated.Model != tt.wantModel || updated.Mode != tt.wantMode || updated.Effort != tt.wantEffort {
				t.Fatalf("updated tuning = (%q, %q, %q, %q), want (%q, %q, %q, %q)", updated.Harness, updated.Model, updated.Mode, updated.Effort, tt.wantHarness, tt.wantModel, tt.wantMode, tt.wantEffort)
			}
		})
	}
}

func TestEachRunStartsFreshUnlessAskedToContinue(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	store := newFakeStore()
	svc := New(Deps{Store: store, Clock: func() time.Time { return now }})
	input := CreateInput{ProjectID: "scheduled", DisplayName: "Scan", Prompt: "Scan", Kind: domain.KindWorker, RRule: "FREQ=DAILY", Timezone: "UTC"}
	fresh, err := svc.Create(context.Background(), input)
	if err != nil || fresh.ContinueSession {
		t.Fatalf("default create = %#v err=%v, want starts fresh", fresh, err)
	}
	on, off := true, false
	input.ContinueSession = &on
	continued, err := svc.Create(context.Background(), input)
	if err != nil || !continued.ContinueSession {
		t.Fatalf("create = %#v err=%v, want continues", continued, err)
	}
	name := "Renamed"
	if got, err := svc.Update(context.Background(), continued.ID, UpdateInput{DisplayName: &name}); err != nil || !got.ContinueSession {
		t.Fatalf("unrelated update = %#v err=%v, want continues kept", got, err)
	}
	if got, err := svc.Update(context.Background(), continued.ID, UpdateInput{ContinueSession: &off}); err != nil || got.ContinueSession {
		t.Fatalf("update = %#v err=%v, want starts fresh", got, err)
	}
}
