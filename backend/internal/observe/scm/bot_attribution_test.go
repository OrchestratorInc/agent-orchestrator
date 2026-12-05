package scm

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// botStore is fakeStore with bot repos: the observer reads a bot worker's
// repos from its bot, since it has no project.
type botStore struct {
	*fakeStore
	repos map[domain.BotID][]domain.BotRepo
	used  map[domain.SessionID][]domain.BotRepoID
}

func (s *botStore) ListBotRepos(_ context.Context, id domain.BotID) ([]domain.BotRepo, error) {
	return s.repos[id], nil
}

func (s *botStore) ListSessionBotRepoIDs(_ context.Context, id domain.SessionID) ([]domain.BotRepoID, error) {
	return s.used[id], nil
}

func botWorkerStore() *botStore {
	base := testStoreWithSession()
	base.sessions = []domain.SessionRecord{{
		ID: "b-1", BotID: "bot-1", Kind: domain.KindWorker,
		Metadata: domain.SessionMetadata{Branch: "orchestrator/b-1/root"},
	}}
	return &botStore{
		fakeStore: base,
		repos: map[domain.BotID][]domain.BotRepo{"bot-1": {
			{ID: "repo-r", BotID: "bot-1", Name: "r", OriginURL: "https://github.com/o/r.git"},
			{ID: "repo-other", BotID: "bot-1", Name: "other", OriginURL: "https://github.com/o/other.git"},
		}},
		used: map[domain.SessionID][]domain.BotRepoID{"b-1": {"repo-r"}},
	}
}

// A bot's worker has no project; its PRs are found on the bot repos it works
// in and handed to lifecycle like a project worker's, so CI and review
// feedback reach it.
func TestPoll_DiscoversBotWorkerPR(t *testing.T) {
	store := botWorkerStore()
	prObs := testObs(1)
	prObs.PR.SourceBranch = "orchestrator/b-1/fix"
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs: map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {
			{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "orchestrator/b-1/fix", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1"},
		}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): prObs},
	}
	lc := &fakeLifecycle{}
	if err := newBotTestObserver(store, provider, lc).Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 || store.writes[0].pr.SessionID != "b-1" {
		t.Fatalf("writes = %#v, want the bot worker's PR", store.writes)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle observations = %d, want 1", len(lc.observed))
	}
}

// Only the repos the worker was started on are its own.
func TestDiscoverSubjects_BotWorkerScansOnlyItsRepos(t *testing.T) {
	store := botWorkerStore()
	obs := newBotTestObserver(store, &fakeProvider{}, &fakeLifecycle{})
	_, repos, err := obs.discoverSubjects(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(repos) != 1 || repos[0].repo.Repo != "o/r" || repos[0].session.ID != "b-1" {
		t.Fatalf("session repos = %#v, want only o/r for b-1", repos)
	}
	// A scratch worker has no repos and nothing to scan.
	store.used = nil
	if _, repos, err = obs.discoverSubjects(context.Background()); err != nil || len(repos) != 0 {
		t.Fatalf("scratch worker repos = %#v, %v; want none", repos, err)
	}
}

func newBotTestObserver(store *botStore, provider *fakeProvider, lc Lifecycle) *Observer {
	obs := newTestObserver(store.fakeStore, provider, lc, time.Unix(1, 0).UTC())
	obs.store = store
	return obs
}

// Against the real store: the bot, its repos and the worker's repo links as
// the daemon saves them, and the bot's PR settings read back as saved.
func TestPoll_DiscoversBotWorkerPRFromRealStore(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	now := time.Now().UTC().Truncate(time.Second)
	off := false
	bot := domain.Bot{
		ID: "bot-1", Name: "Parity", Color: "blue", CreatedAt: now, UpdatedAt: now,
		Settings: domain.BotSettings{Version: domain.BotSettingsVersion, AutoReview: true, AutoInjectCI: &off, WorkersRequestReview: true, Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerCodex}}},
	}
	repos := []domain.BotRepo{
		{ID: "repo-r", Name: "r", Path: "/tmp/parity-r", OriginURL: "https://github.com/o/r.git", DefaultBranch: "main", AddedAt: now},
		{ID: "repo-x", Name: "x", Path: "/tmp/parity-x", OriginURL: "https://github.com/o/x.git", DefaultBranch: "main", AddedAt: now},
	}
	if err := st.InsertBot(ctx, bot, repos); err != nil {
		t.Fatal(err)
	}
	got, ok, err := st.GetBot(ctx, "bot-1")
	if err != nil || !ok || !got.Settings.AutoReview || got.Settings.AutoInjectCI == nil || *got.Settings.AutoInjectCI || !got.Settings.WorkersRequestReview {
		t.Fatalf("bot settings read back = %+v, %v, %v", got.Settings, ok, err)
	}
	worker, err := st.CreateSession(ctx, domain.SessionRecord{
		Kind: domain.KindWorker, BotID: "bot-1", Harness: domain.HarnessClaudeCode, AutoInjectCI: true, AutoInjectReview: true,
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		CreatedAt: now.Add(-time.Hour), UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	branch := "orchestrator/" + string(worker.ID) + "/root"
	worker.Metadata.Branch = branch
	worker.Metadata.WorkspacePath = "/tmp/parity-folder"
	if err := st.UpdateSession(ctx, worker); err != nil {
		t.Fatal(err)
	}
	if err := st.SetSessionBotRepos(ctx, worker.ID, []domain.BotRepoID{"repo-r"}); err != nil {
		t.Fatal(err)
	}

	source := "orchestrator/" + string(worker.ID) + "/fix"
	prObs := testObs(1)
	prObs.PR.SourceBranch = source
	prObs.PR.CreatedAtProvider = now
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs: map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {
			{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: source, HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1", CreatedAtProvider: now},
		}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): prObs},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(testStoreWithSession(), provider, lc, now)
	obs.store = st
	if err := obs.Poll(ctx); err != nil {
		t.Fatal(err)
	}
	prs, err := st.ListPRsBySession(ctx, worker.ID)
	if err != nil || len(prs) != 1 || prs[0].URL != "https://github.com/o/r/pull/1" {
		t.Fatalf("bot worker PRs = %+v, %v; want its PR tracked", prs, err)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle observations = %d, want 1 so CI and review feedback can be routed", len(lc.observed))
	}
}
