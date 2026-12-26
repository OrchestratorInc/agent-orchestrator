package trackerintake

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestPollSpawnsWorkerForEligibleIssue(t *testing.T) {
	store := &fakeStore{
		projects: []domain.ProjectRecord{{
			ID:            "demo",
			RepoOriginURL: "https://github.com/acme/demo.git",
			Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{
				Enabled:  true,
				Assignee: "alice",
			}},
		}},
	}
	tracker := &fakeTracker{issues: []domain.Issue{{
		ID:        domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#12"},
		Title:     "Fix login",
		Body:      "The login form submits twice.",
		State:     domain.IssueOpen,
		URL:       "https://github.com/acme/demo/issues/12",
		Labels:    []string{"agent-ready"},
		Assignees: []string{"alice"},
	}}}
	spawner := &fakeSpawner{}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(spawner.calls) != 1 {
		t.Fatalf("spawn calls = %d, want 1", len(spawner.calls))
	}
	call := spawner.calls[0]
	if call.ProjectID != "demo" || call.Kind != domain.KindWorker {
		t.Fatalf("spawn config = %+v", call)
	}
	if call.IssueID != "github:acme/demo#12" {
		t.Fatalf("IssueID = %q, want canonical github id", call.IssueID)
	}
	// Intake spawns have no parent and no schedule, so only an explicit
	// creator keeps telemetry from counting them as user-started.
	if call.CreatedBy != domain.SessionCreatedByAutomation {
		t.Fatalf("CreatedBy = %q, want automation", call.CreatedBy)
	}
	if !strings.Contains(call.Prompt, "Fix login") || !strings.Contains(call.Prompt, "The login form submits twice.") {
		t.Fatalf("prompt missing issue context:\n%s", call.Prompt)
	}
	if len(tracker.filters) != 1 {
		t.Fatalf("tracker filters = %d, want 1", len(tracker.filters))
	}
	if got := tracker.filters[0]; got.State != domain.ListOpen || got.Assignee != "alice" || len(got.Labels) != 0 {
		t.Fatalf("tracker filter = %+v", got)
	}
}

func TestPollSkipsExistingIssueSessionsAfterRestart(t *testing.T) {
	store := &fakeStore{
		projects: []domain.ProjectRecord{{
			ID:            "demo",
			RepoOriginURL: "https://github.com/acme/demo.git",
			Config:        domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}},
		}},
		sessions: []domain.SessionRecord{{ID: "demo-1", ProjectID: "demo", IssueID: "github:acme/demo#12"}},
	}
	tracker := &fakeTracker{issues: []domain.Issue{{
		ID:        domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#12"},
		Title:     "Already running",
		State:     domain.IssueOpen,
		Assignees: []string{"alice"},
	}}}
	spawner := &fakeSpawner{}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(spawner.calls) != 0 {
		t.Fatalf("spawn calls = %d, want 0", len(spawner.calls))
	}
}

func TestPollRespawnsIssueAfterTerminatedSession(t *testing.T) {
	store := &fakeStore{
		projects: []domain.ProjectRecord{{
			ID:            "demo",
			RepoOriginURL: "https://github.com/acme/demo.git",
			Config:        domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}},
		}},
		sessions: []domain.SessionRecord{{ID: "demo-1", ProjectID: "demo", IssueID: "github:acme/demo#12", IsTerminated: true}},
	}
	tracker := &fakeTracker{issues: []domain.Issue{{
		ID:        domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#12"},
		Title:     "Killed session should respawn",
		State:     domain.IssueOpen,
		Assignees: []string{"alice"},
	}}}
	spawner := &fakeSpawner{}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(spawner.calls) != 1 || spawner.calls[0].IssueID != "github:acme/demo#12" {
		t.Fatalf("spawn calls = %+v, want one spawn for issue #12 (terminated session should not block respawn)", spawner.calls)
	}
}

type movedFakeStore struct {
	*fakeStore
	moved map[domain.SessionID]bool
}

func (s movedFakeStore) ListMovedSessionIDs(context.Context) (map[domain.SessionID]bool, error) {
	return s.moved, nil
}

func TestPollKeepsIssueOfSessionMovedToAnotherMachine(t *testing.T) {
	store := movedFakeStore{fakeStore: &fakeStore{
		projects: []domain.ProjectRecord{{
			ID:            "demo",
			RepoOriginURL: "https://github.com/acme/demo.git",
			Config:        domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}},
		}},
		sessions: []domain.SessionRecord{{ID: "demo-1", ProjectID: "demo", IssueID: "github:acme/demo#12", IsTerminated: true}},
	}, moved: map[domain.SessionID]bool{"demo-1": true}}
	tracker := &fakeTracker{issues: []domain.Issue{{
		ID:        domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#12"},
		Title:     "Moved session keeps its issue",
		State:     domain.IssueOpen,
		Assignees: []string{"alice"},
	}}}
	spawner := &fakeSpawner{}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(spawner.calls) != 0 {
		t.Fatalf("spawn calls = %+v, want none: the issue continues on another machine", spawner.calls)
	}
}

func TestSeenIssueIDsExcludesTerminatedSessions(t *testing.T) {
	sessions := []domain.SessionRecord{
		{ID: "demo-1", IssueID: "github:acme/demo#12", IsTerminated: true},
		{ID: "demo-2", IssueID: "github:acme/demo#12", IsTerminated: false},
	}
	seen := seenIssueIDs(sessions)
	if !seen["github:acme/demo#12"] {
		t.Fatal("issue with a live session alongside a terminated one should still be seen")
	}
	if len(seen) != 1 {
		t.Fatalf("seen = %+v, want exactly one issue", seen)
	}
}

func TestSeenIssueIDsIgnoresOnlyTerminatedSession(t *testing.T) {
	sessions := []domain.SessionRecord{
		{ID: "demo-1", IssueID: "github:acme/demo#12", IsTerminated: true},
	}
	seen := seenIssueIDs(sessions)
	if seen["github:acme/demo#12"] {
		t.Fatal("issue with only a terminated session should not be marked as seen")
	}
}

func TestPollSkipsSessionScanWhenIntakeDisabled(t *testing.T) {
	store := &fakeStore{
		projects:    []domain.ProjectRecord{{ID: "demo"}},
		sessionsErr: errors.New("session scan should not run"),
	}

	if err := New(singleResolver(&fakeTracker{}), store, &fakeSpawner{}, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v, want nil", err)
	}
}

func TestPollSkipsIneligibleAndInvalidProjects(t *testing.T) {
	store := &fakeStore{
		projects: []domain.ProjectRecord{
			{ID: "off", RepoOriginURL: "https://github.com/acme/off.git"},
			{ID: "broad", RepoOriginURL: "https://github.com/acme/broad.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true}}},
			{ID: "missing-origin", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
		},
	}
	tracker := &fakeTracker{issues: []domain.Issue{{
		ID:    domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/off#1"},
		Title: "ignored",
		State: domain.IssueOpen,
	}}}
	spawner := &fakeSpawner{}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(tracker.repos) != 0 {
		t.Fatalf("tracker was called for invalid/off projects: %+v", tracker.repos)
	}
	if len(spawner.calls) != 0 {
		t.Fatalf("spawn calls = %d, want 0", len(spawner.calls))
	}
}

func TestPollContinuesAfterTrackerAndSpawnFailures(t *testing.T) {
	store := &fakeStore{projects: []domain.ProjectRecord{
		{ID: "bad", RepoOriginURL: "https://github.com/acme/bad.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
		{ID: "good", RepoOriginURL: "https://github.com/acme/good.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
	}}
	tracker := &fakeTracker{
		failRepos: map[string]error{"acme/bad": errors.New("rate limited")},
		issuesByRepo: map[string][]domain.Issue{
			"acme/good": {
				{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/good#1"}, Title: "first", State: domain.IssueOpen, Assignees: []string{"alice"}},
				{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/good#2"}, Title: "second", State: domain.IssueOpen, Assignees: []string{"alice"}},
			},
		},
	}
	spawner := &fakeSpawner{failIssue: domain.IssueID("github:acme/good#1")}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(spawner.calls) != 2 {
		t.Fatalf("spawn attempts = %d, want 2", len(spawner.calls))
	}
	if spawner.calls[1].IssueID != "github:acme/good#2" {
		t.Fatalf("second spawn issue = %q", spawner.calls[1].IssueID)
	}
}

func TestPollBacksOffProjectAfterFailure(t *testing.T) {
	now := time.Date(2026, 6, 27, 10, 0, 0, 0, time.UTC)
	store := &fakeStore{projects: []domain.ProjectRecord{{
		ID:            "demo",
		RepoOriginURL: "https://github.com/acme/demo.git",
		Config:        domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}},
	}}}
	tracker := &fakeTracker{failRepos: map[string]error{"acme/demo": errors.New("rate limited")}}
	observer := New(singleResolver(tracker), store, &fakeSpawner{}, Config{
		Clock:          func() time.Time { return now },
		FailureBackoff: time.Minute,
		Logger:         discardLogger(),
	})

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("first Poll() error = %v", err)
	}
	if len(tracker.repos) != 1 {
		t.Fatalf("tracker calls after first poll = %d, want 1", len(tracker.repos))
	}

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("second Poll() error = %v", err)
	}
	if len(tracker.repos) != 1 {
		t.Fatalf("tracker calls during backoff = %d, want still 1", len(tracker.repos))
	}

	now = now.Add(time.Minute + time.Nanosecond)
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("third Poll() error = %v", err)
	}
	if len(tracker.repos) != 2 {
		t.Fatalf("tracker calls after backoff = %d, want 2", len(tracker.repos))
	}
}

func TestPollSkipsNonOpenIssueStates(t *testing.T) {
	store := &fakeStore{projects: []domain.ProjectRecord{{
		ID:            "demo",
		RepoOriginURL: "https://github.com/acme/demo.git",
		Config:        domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}},
	}}}
	tracker := &fakeTracker{issues: []domain.Issue{
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#1"}, Title: "already active", State: domain.IssueInProgress, Assignees: []string{"alice"}},
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#2"}, Title: "ready", State: domain.IssueOpen, Assignees: []string{"alice"}},
	}}
	spawner := &fakeSpawner{}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(spawner.calls) != 1 || spawner.calls[0].IssueID != "github:acme/demo#2" {
		t.Fatalf("spawn calls = %+v, want only open issue #2", spawner.calls)
	}
}

func TestPollAppliesLocalEligibilityFilter(t *testing.T) {
	store := &fakeStore{projects: []domain.ProjectRecord{{
		ID:            "demo",
		RepoOriginURL: "https://github.com/acme/demo.git",
		Config:        domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}},
	}}}
	tracker := &fakeTracker{issues: []domain.Issue{
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#1"}, Title: "unassigned", State: domain.IssueOpen},
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#2"}, Title: "wrong assignee", State: domain.IssueOpen, Assignees: []string{"bob"}},
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#3"}, Title: "eligible", State: domain.IssueOpen, Labels: []string{"Agent-Ready"}, Assignees: []string{"Alice"}},
	}}
	spawner := &fakeSpawner{}

	if err := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()}).Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if len(spawner.calls) != 1 || spawner.calls[0].IssueID != "github:acme/demo#3" {
		t.Fatalf("spawn calls = %+v, want only eligible issue #3", spawner.calls)
	}
}

func TestPollTakesOnlyLabelledIssuesAndPicksUpLateLabel(t *testing.T) {
	store := &fakeStore{projects: []domain.ProjectRecord{{
		ID:            "demo",
		RepoOriginURL: "https://github.com/acme/demo.git",
		Config:        domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "*", Label: "self-merge-candidate"}},
	}}}
	tracker := &fakeTracker{issues: []domain.Issue{
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#1"}, Title: "labelled", State: domain.IssueOpen, Labels: []string{"bug", "self-merge-candidate"}, Assignees: []string{"alice"}},
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#2"}, Title: "not labelled", State: domain.IssueOpen, Labels: []string{"bug"}, Assignees: []string{"alice"}},
		{ID: domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#3"}, Title: "labelled, unassigned", State: domain.IssueOpen, Labels: []string{"self-merge-candidate"}},
	}}
	spawner := &fakeSpawner{}
	obs := New(singleResolver(tracker), store, spawner, Config{Logger: discardLogger()})

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatalf("Poll() error = %v", err)
	}
	if got := tracker.filters[0].Labels; len(got) != 1 || got[0] != "self-merge-candidate" {
		t.Fatalf("list labels = %v, want [self-merge-candidate]", got)
	}
	if len(spawner.calls) != 1 || spawner.calls[0].IssueID != "github:acme/demo#1" {
		t.Fatalf("spawn calls = %+v, want only labelled issue #1", spawner.calls)
	}

	store.sessions = []domain.SessionRecord{{ID: "demo-1", ProjectID: "demo", IssueID: "github:acme/demo#1"}}
	tracker.issues[1].Labels = append(tracker.issues[1].Labels, "Self-Merge-Candidate")
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatalf("second Poll() error = %v", err)
	}
	if len(spawner.calls) != 2 || spawner.calls[1].IssueID != "github:acme/demo#2" {
		t.Fatalf("spawn calls = %+v, want issue #2 after it gained the label", spawner.calls)
	}
}

func TestIssueMatchesConfigAssigneeSpecialValues(t *testing.T) {
	assigned := domain.Issue{Assignees: []string{"alice"}}
	unassigned := domain.Issue{}
	if !issueMatchesConfig(assigned, domain.TrackerIntakeConfig{Assignee: "*"}) {
		t.Fatal("assigned issue should match assignee=*")
	}
	if issueMatchesConfig(unassigned, domain.TrackerIntakeConfig{Assignee: "*"}) {
		t.Fatal("unassigned issue should not match assignee=*")
	}
	if !issueMatchesConfig(unassigned, domain.TrackerIntakeConfig{Assignee: "none"}) {
		t.Fatal("unassigned issue should match assignee=none")
	}
	if issueMatchesConfig(assigned, domain.TrackerIntakeConfig{Assignee: "none"}) {
		t.Fatal("assigned issue should not match assignee=none")
	}
}

func TestBuildIssuePromptCapsLargeIssueBody(t *testing.T) {
	prompt := BuildIssuePrompt(domain.Issue{
		ID:    domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#99"},
		Title: "Large issue",
		URL:   "https://github.com/acme/demo/issues/99",
		Body:  strings.Repeat("body ", 4000),
	})
	if len(prompt) > maxIntakePromptLen {
		t.Fatalf("prompt length = %d, want <= %d", len(prompt), maxIntakePromptLen)
	}
	if !strings.Contains(prompt, "Issue content truncated") {
		t.Fatalf("prompt missing truncation notice:\n%s", prompt)
	}
	if !strings.Contains(prompt, "https://github.com/acme/demo/issues/99") {
		t.Fatalf("prompt missing issue URL:\n%s", prompt)
	}
	if !strings.HasSuffix(prompt, intakePromptFooter) {
		t.Fatalf("prompt missing footer:\n%s", prompt)
	}
}

func TestCapIntakePromptBoundaries(t *testing.T) {
	tests := []struct {
		name          string
		promptLen     int
		wantTruncated bool
	}{
		{name: "above old limit", promptLen: 4097},
		{name: "at current limit", promptLen: 16 << 10},
		{name: "above current limit", promptLen: (16 << 10) + 1, wantTruncated: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			prompt := strings.Repeat("x", tt.promptLen-len(intakePromptFooter)) + intakePromptFooter
			got := capIntakePrompt(prompt)

			if len(got) > maxIntakePromptLen {
				t.Fatalf("capIntakePrompt() length = %d, want <= %d", len(got), maxIntakePromptLen)
			}
			if gotTruncated := strings.Contains(got, intakePromptTruncationNotice); gotTruncated != tt.wantTruncated {
				t.Fatalf("capIntakePrompt() truncated = %t, want %t", gotTruncated, tt.wantTruncated)
			}
			if !tt.wantTruncated && got != prompt {
				t.Fatal("capIntakePrompt() changed a prompt within the limit")
			}
			if !strings.HasSuffix(got, intakePromptFooter) {
				t.Fatal("capIntakePrompt() removed the intake footer")
			}
		})
	}
}

func TestTrackerRepoUsesConfiguredRepo(t *testing.T) {
	project := domain.ProjectRecord{
		ID:            "demo",
		RepoOriginURL: "https://github.com/wrong/repo.git",
		Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{
			Enabled:  true,
			Repo:     "acme/demo",
			Assignee: "alice",
		}},
	}
	repo, ok := trackerRepo(project, project.Config.TrackerIntake.WithDefaults())
	if !ok {
		t.Fatal("trackerRepo ok = false")
	}
	if repo.Native != "acme/demo" {
		t.Fatalf("repo.Native = %q, want acme/demo", repo.Native)
	}
}

func singleResolver(tracker ports.Tracker) TrackerResolver {
	return SingleTrackerResolver{Provider: domain.TrackerProviderGitHub, Adapter: tracker}
}

type fakeStore struct {
	projects    []domain.ProjectRecord
	sessions    []domain.SessionRecord
	sessionsErr error
}

func (f *fakeStore) ListProjects(context.Context) ([]domain.ProjectRecord, error) {
	return append([]domain.ProjectRecord(nil), f.projects...), nil
}

func (f *fakeStore) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	return append([]domain.SessionRecord(nil), f.sessions...), f.sessionsErr
}

type fakeTracker struct {
	issues       []domain.Issue
	issuesByRepo map[string][]domain.Issue
	failRepos    map[string]error
	repos        []domain.TrackerRepo
	filters      []domain.ListFilter
}

func (f *fakeTracker) Get(context.Context, domain.TrackerID) (domain.Issue, error) {
	return domain.Issue{}, nil
}

func (f *fakeTracker) List(_ context.Context, repo domain.TrackerRepo, filter domain.ListFilter) ([]domain.Issue, error) {
	f.repos = append(f.repos, repo)
	f.filters = append(f.filters, filter)
	if err := f.failRepos[repo.Native]; err != nil {
		return nil, err
	}
	if f.issuesByRepo != nil {
		return append([]domain.Issue(nil), f.issuesByRepo[repo.Native]...), nil
	}
	return append([]domain.Issue(nil), f.issues...), nil
}

func (f *fakeTracker) Preflight(context.Context) error { return nil }

type fakeSpawner struct {
	calls     []ports.SpawnConfig
	failIssue domain.IssueID
}

func (f *fakeSpawner) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	f.calls = append(f.calls, cfg)
	if cfg.IssueID == f.failIssue {
		return domain.Session{}, 0, 0, errors.New("spawn failed")
	}
	return domain.Session{SessionRecord: domain.SessionRecord{ID: domain.SessionID(string(cfg.ProjectID) + "-1"), ProjectID: cfg.ProjectID, IssueID: cfg.IssueID, Kind: cfg.Kind}}, len(cfg.Prompt), 0, nil
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestTrackerRepoGitLabSelfManagedHost(t *testing.T) {
	project := domain.ProjectRecord{
		ID:            "demo",
		RepoOriginURL: "https://gitlab.internal/group/project.git",
		Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{
			Enabled:  true,
			Provider: domain.TrackerProviderGitLab,
			Assignee: "alice",
		}},
	}
	repo, ok := trackerRepo(project, project.Config.TrackerIntake.WithDefaults())
	if !ok {
		t.Fatal("trackerRepo ok = false")
	}
	if repo.Provider != domain.TrackerProviderGitLab {
		t.Errorf("Provider = %q, want gitlab", repo.Provider)
	}
	if repo.Host != "gitlab.internal" {
		t.Errorf("Host = %q, want gitlab.internal", repo.Host)
	}
	if repo.Native != "group/project" {
		t.Errorf("Native = %q, want group/project", repo.Native)
	}
}

func TestTrackerRepoGitLabDotComHostEmpty(t *testing.T) {
	project := domain.ProjectRecord{
		ID:            "demo",
		RepoOriginURL: "https://gitlab.com/group/project.git",
		Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{
			Enabled:  true,
			Provider: domain.TrackerProviderGitLab,
			Assignee: "alice",
		}},
	}
	repo, ok := trackerRepo(project, project.Config.TrackerIntake.WithDefaults())
	if !ok {
		t.Fatal("trackerRepo ok = false")
	}
	if repo.Host != "" {
		t.Errorf("Host = %q, want \"\" (gitlab.com zero value)", repo.Host)
	}
}

func TestTrackerRepoGitHubHostEmpty(t *testing.T) {
	project := domain.ProjectRecord{
		ID:            "demo",
		RepoOriginURL: "https://github.com/acme/demo.git",
		Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{
			Enabled:  true,
			Provider: domain.TrackerProviderGitHub,
			Assignee: "alice",
		}},
	}
	repo, ok := trackerRepo(project, project.Config.TrackerIntake.WithDefaults())
	if !ok {
		t.Fatal("trackerRepo ok = false")
	}
	if repo.Host != "" {
		t.Errorf("Host = %q, want \"\" (GitHub never uses Host)", repo.Host)
	}
}

func TestTrackerRepoGitLabSelfManagedWithPort(t *testing.T) {
	project := domain.ProjectRecord{
		ID:            "demo",
		RepoOriginURL: "https://gitlab.local:8443/group/project.git",
		Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{
			Enabled:  true,
			Provider: domain.TrackerProviderGitLab,
			Assignee: "alice",
		}},
	}
	repo, ok := trackerRepo(project, project.Config.TrackerIntake.WithDefaults())
	if !ok {
		t.Fatal("trackerRepo ok = false")
	}
	if repo.Host != "gitlab.local:8443" {
		t.Errorf("Host = %q, want gitlab.local:8443", repo.Host)
	}
}

func TestParseRepoNativeGitLabNestedGroup(t *testing.T) {
	// GitLab nested group: full namespace path must be preserved.
	tests := []struct {
		name   string
		remote string
		want   string
	}{
		{
			name:   "https nested group",
			remote: "https://gitlab.com/group/subgroup/repo.git",
			want:   "group/subgroup/repo",
		},
		{
			name:   "ssh nested group",
			remote: "git@gitlab.com:group/subgroup/repo.git",
			want:   "group/subgroup/repo",
		},
		{
			name:   "deeply nested",
			remote: "https://gitlab.internal/org/team/sub/repo.git",
			want:   "org/team/sub/repo",
		},
		{
			name:   "simple two-segment",
			remote: "https://gitlab.com/group/project.git",
			want:   "group/project",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := parseRepoNative(tt.remote, domain.TrackerProviderGitLab)
			if !ok {
				t.Fatalf("parseRepoNative ok = false, want true")
			}
			if got != tt.want {
				t.Errorf("parseRepoNative(%q, gitlab) = %q, want %q", tt.remote, got, tt.want)
			}
		})
	}
}

func TestParseRepoNativeGitHubKeepsLastTwo(t *testing.T) {
	tests := []struct {
		name   string
		remote string
		want   string
	}{
		{
			name:   "https owner/repo",
			remote: "https://github.com/acme/demo.git",
			want:   "acme/demo",
		},
		{
			name:   "ssh owner/repo",
			remote: "git@github.com:acme/demo.git",
			want:   "acme/demo",
		},
		{
			name:   "ghe host",
			remote: "https://ghe.corp.ghe.io/acme/demo.git",
			want:   "acme/demo",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := parseRepoNative(tt.remote, domain.TrackerProviderGitHub)
			if !ok {
				t.Fatalf("parseRepoNative ok = false, want true")
			}
			if got != tt.want {
				t.Errorf("parseRepoNative(%q, github) = %q, want %q", tt.remote, got, tt.want)
			}
		})
	}
}

func TestCleanRepoPathGitLabPreservesFullPath(t *testing.T) {
	tests := []struct {
		path string
		want string
	}{
		{"group/subgroup/repo", "group/subgroup/repo"},
		{"group/subgroup/repo.git", "group/subgroup/repo"},
		{"/group/subgroup/repo/", "group/subgroup/repo"},
		{"group/project", "group/project"},
		{"single", ""},
		{"", ""},
		{"a/b/c/d/e", "a/b/c/d/e"},
	}
	for _, tt := range tests {
		got := cleanRepoPath(tt.path, domain.TrackerProviderGitLab)
		if got != tt.want {
			t.Errorf("cleanRepoPath(%q, gitlab) = %q, want %q", tt.path, got, tt.want)
		}
	}
}

func TestCleanRepoPathGitHubLastTwoSegments(t *testing.T) {
	tests := []struct {
		path string
		want string
	}{
		{"owner/repo", "owner/repo"},
		{"owner/repo.git", "owner/repo"},
		{"/owner/repo/", "owner/repo"},
		{"a/b/c/d", "c/d"},
		{"single", ""},
		{"", ""},
	}
	for _, tt := range tests {
		got := cleanRepoPath(tt.path, domain.TrackerProviderGitHub)
		if got != tt.want {
			t.Errorf("cleanRepoPath(%q, github) = %q, want %q", tt.path, got, tt.want)
		}
	}
}

func TestCanonicalIssueIDGitLabHostDisambiguates(t *testing.T) {
	tests := []struct {
		name string
		id   domain.TrackerID
		want domain.IssueID
	}{
		{
			name: "gitlab.com zero host",
			id:   domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "group/repo#7"},
			want: "gitlab:group/repo#7",
		},
		{
			name: "self-managed host",
			id:   domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "group/repo#7", Host: "gitlab.internal"},
			want: "gitlab:group/repo#7@gitlab.internal",
		},
		{
			name: "self-managed with port",
			id:   domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "group/repo#7", Host: "gitlab.local:8443"},
			want: "gitlab:group/repo#7@gitlab.local:8443",
		},
		{
			name: "github no host",
			id:   domain.TrackerID{Provider: domain.TrackerProviderGitHub, Native: "acme/demo#12"},
			want: "github:acme/demo#12",
		},
		{
			name: "empty native",
			id:   domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: ""},
			want: "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := CanonicalIssueID(tt.id)
			if got != tt.want {
				t.Errorf("CanonicalIssueID(%+v) = %q, want %q", tt.id, got, tt.want)
			}
		})
	}

	// The core assertion: same native, different hosts → different IDs.
	dotCom := CanonicalIssueID(domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "group/repo#7"})
	internal := CanonicalIssueID(domain.TrackerID{Provider: domain.TrackerProviderGitLab, Native: "group/repo#7", Host: "gitlab.internal"})
	if dotCom == internal {
		t.Fatalf("gitlab.com and self-managed with same native produced identical IssueID %q", dotCom)
	}
}

// A chat runs a skill that a message starts with, so an issue someone else wrote
// must never be what an intake prompt starts with.
func TestBuildIssuePromptNeverStartsWithTheIssue(t *testing.T) {
	prompt := BuildIssuePrompt(domain.Issue{Title: "/deploy", Body: "/deploy"})
	if !strings.HasPrefix(prompt, "Work on tracker issue") {
		t.Fatalf("prompt = %q", prompt)
	}
}

func TestSeenIssueIDsKeepsAMovedSessionsIssue(t *testing.T) {
	sessions := []domain.SessionRecord{{
		ID: "demo-1", IssueID: "github:acme/demo#12", IsTerminated: true,
		MovedTo: &domain.SessionMove{OrgID: "org-1", SessionID: "demo-9"},
	}}
	if !seenIssueIDs(sessions)["github:acme/demo#12"] {
		t.Fatal("a moved session still works on its issue elsewhere; intake must not respawn it")
	}
}

type hintedRateLimitError struct {
	retryAfter time.Duration
	resetAt    time.Time
	local      bool
}

func (e hintedRateLimitError) Error() string                { return "rate limited" }
func (e hintedRateLimitError) GetRetryAfter() time.Duration { return e.retryAfter }
func (e hintedRateLimitError) GetResetAt() time.Time        { return e.resetAt }
func (e hintedRateLimitError) IsLocalCooldown() bool        { return e.local }

func TestPollRateLimitCooldownSkipsSameProviderHostAndUsesHint(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	store := &fakeStore{projects: []domain.ProjectRecord{
		{ID: "gl-1", RepoOriginURL: "https://gitlab.com/acme/one.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
		{ID: "gl-2", RepoOriginURL: "https://gitlab.com/acme/two.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
		{ID: "gl-self", RepoOriginURL: "https://gitlab.internal:8443/acme/self.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
		{ID: "gh-1", RepoOriginURL: "https://github.com/acme/gh.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
	}}
	tracker := &fakeTracker{
		failRepos: map[string]error{
			"acme/one": hintedRateLimitError{retryAfter: 10 * time.Minute},
		},
	}
	var logBuf bytes.Buffer
	observer := New(singleResolver(tracker), store, &fakeSpawner{}, Config{
		Clock:          func() time.Time { return now },
		FailureBackoff: time.Minute,
		Logger:         slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("first Poll: %v", err)
	}
	repoNatives := func(repos []domain.TrackerRepo) string {
		names := make([]string, len(repos))
		for i, r := range repos {
			names[i] = r.Native
		}
		return strings.Join(names, ",")
	}
	wantFirst := "acme/one,acme/self,acme/gh"
	if got := repoNatives(tracker.repos); got != wantFirst {
		t.Fatalf("first poll repos = %v, want %v", got, wantFirst)
	}
	if strings.Contains(logBuf.String(), "level=ERROR") {
		t.Fatalf("unexpected ERROR log on rate-limit cooldown: %s", logBuf.String())
	}

	now = now.Add(2 * time.Minute)
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("second Poll: %v", err)
	}
	wantSecond := "acme/one,acme/self,acme/gh,acme/self,acme/gh"
	if got := repoNatives(tracker.repos); got != wantSecond {
		t.Fatalf("second poll repos during 10m hint = %v, want %v", got, wantSecond)
	}

	now = now.Add(8 * time.Minute)
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("third Poll: %v", err)
	}
	if len(tracker.repos) != 8 {
		t.Fatalf("third poll total calls = %d, want 8 (gitlab.com resumed after 10m)", len(tracker.repos))
	}
}

func TestPollWarnsOnceForMissingTrackerScope(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	store := &fakeStore{projects: []domain.ProjectRecord{
		{ID: "no-scope", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
	}}
	var logBuf bytes.Buffer
	observer := New(singleResolver(&fakeTracker{}), store, &fakeSpawner{}, Config{
		Clock:          func() time.Time { return now },
		FailureBackoff: time.Minute,
		Logger:         slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})

	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("first Poll: %v", err)
	}
	now = now.Add(2 * time.Minute)
	if err := observer.Poll(context.Background()); err != nil {
		t.Fatalf("second Poll: %v", err)
	}
	logs := logBuf.String()
	if got := strings.Count(logs, `level=WARN msg="tracker intake: skipping project without tracker scope"`); got != 1 {
		t.Fatalf("WARN count = %d, want 1; logs:\n%s", got, logs)
	}
	if got := strings.Count(logs, `level=DEBUG msg="tracker intake: skipping project without tracker scope"`); got != 1 {
		t.Fatalf("DEBUG count = %d, want 1; logs:\n%s", got, logs)
	}
}

type rateLimitedTracker struct {
	fakeTracker
	list func() error
}

func (t *rateLimitedTracker) List(ctx context.Context, repo domain.TrackerRepo, filter domain.ListFilter) ([]domain.Issue, error) {
	_, _ = t.fakeTracker.List(ctx, repo, filter)
	return nil, t.list()
}

func TestPollRateLimitDeadline(t *testing.T) {
	start := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	for _, tt := range []struct {
		name  string
		err   hintedRateLimitError
		delay time.Duration
		want  time.Duration
	}{
		{"local cooldown ignores the failure floor", hintedRateLimitError{retryAfter: 20 * time.Second, local: true}, 0, 20 * time.Second},
		{"deadline starts when List returns", hintedRateLimitError{retryAfter: 10 * time.Minute}, 25 * time.Second, 10*time.Minute + 25*time.Second},
	} {
		t.Run(tt.name, func(t *testing.T) {
			now := start
			store := &fakeStore{projects: []domain.ProjectRecord{
				{ID: "gl", RepoOriginURL: "https://gitlab.com/acme/one.git", Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}},
			}}
			tracker := &rateLimitedTracker{list: func() error {
				now = now.Add(tt.delay)
				return tt.err
			}}
			observer := New(singleResolver(tracker), store, &fakeSpawner{}, Config{Clock: func() time.Time { return now }})
			for _, step := range []struct {
				at    time.Duration
				calls int
			}{{0, 1}, {tt.want - time.Second, 1}, {tt.want, 2}} {
				now = start.Add(step.at)
				if err := observer.Poll(context.Background()); err != nil {
					t.Fatal(err)
				}
				if len(tracker.repos) != step.calls {
					t.Fatalf("List calls at +%v = %d, want %d", step.at, len(tracker.repos), step.calls)
				}
			}
		})
	}
}

func TestPollProviderCooldownKeyAndClock(t *testing.T) {
	start := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	now := start
	project := func(id, origin string) domain.ProjectRecord {
		return domain.ProjectRecord{ID: id, RepoOriginURL: origin, Config: domain.ProjectConfig{TrackerIntake: domain.TrackerIntakeConfig{Enabled: true, Assignee: "alice"}}}
	}
	store := &fakeStore{projects: []domain.ProjectRecord{
		project("slow", "https://gitlab.internal/acme/slow.git"),
		project("port", "https://gitlab.com:443/acme/port.git"),
		project("alias", "https://www.gitlab.com:443/acme/alias.git"),
	}}
	var listed []string
	tracker := &rateLimitedTracker{}
	tracker.list = func() error {
		native := tracker.repos[len(tracker.repos)-1].Native
		listed = append(listed, native)
		if native == "acme/slow" {
			now = now.Add(10 * time.Second)
			return nil
		}
		return hintedRateLimitError{retryAfter: 10 * time.Minute}
	}
	observer := New(singleResolver(tracker), store, &fakeSpawner{}, Config{Clock: func() time.Time { return now }})
	poll := func(want string) {
		t.Helper()
		listed = nil
		if err := observer.Poll(context.Background()); err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(listed, ","); got != want {
			t.Fatalf("listed = %q, want %q", got, want)
		}
	}
	poll("acme/slow,acme/port")
	now = start.Add(10*time.Minute + 5*time.Second)
	poll("acme/slow,acme/port")
}
