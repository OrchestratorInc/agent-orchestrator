package bot

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeStore struct {
	setHomeErr error
	bots       map[domain.BotID]domain.Bot
	repos      map[domain.BotID][]domain.BotRepo
	sessions   []domain.SessionRecord
	deleted    []domain.BotID
	// uniqueNames turns on the store's unique (owner, name) index.
	uniqueNames bool
}

func newFakeStore() *fakeStore {
	return &fakeStore{bots: map[domain.BotID]domain.Bot{}, repos: map[domain.BotID][]domain.BotRepo{}}
}

// nameTaken is the store's unique (owner, name) index.
func (f *fakeStore) nameTaken(bot domain.Bot) bool {
	if !f.uniqueNames {
		return false
	}
	for id, other := range f.bots {
		if id != bot.ID && other.OwnerID == bot.OwnerID && other.Name == bot.Name {
			return true
		}
	}
	return false
}

func (f *fakeStore) InsertBot(_ context.Context, bot domain.Bot, repos []domain.BotRepo) error {
	if f.nameTaken(bot) {
		return domain.ErrBotNameExists
	}
	f.bots[bot.ID] = bot
	f.repos[bot.ID] = repos
	return nil
}

func (f *fakeStore) GetBot(_ context.Context, id domain.BotID) (domain.Bot, bool, error) {
	bot, ok := f.bots[id]
	return bot, ok, nil
}

func (f *fakeStore) ListBots(_ context.Context, owner string) ([]domain.Bot, error) {
	var out []domain.Bot
	for _, bot := range f.bots {
		if bot.OwnerID == owner {
			out = append(out, bot)
		}
	}
	return out, nil
}

func (f *fakeStore) UpdateBot(_ context.Context, bot domain.Bot) (bool, error) {
	old, ok := f.bots[bot.ID]
	if !ok {
		return false, nil
	}
	if f.nameTaken(bot) {
		return false, domain.ErrBotNameExists
	}
	bot.HomeSessionID = old.HomeSessionID
	f.bots[bot.ID] = bot
	return true, nil
}

func (f *fakeStore) SetBotHomeSession(_ context.Context, id domain.BotID, sid domain.SessionID, _ time.Time) error {
	if f.setHomeErr != nil {
		return f.setHomeErr
	}
	bot := f.bots[id]
	bot.HomeSessionID = sid
	f.bots[id] = bot
	return nil
}

func (f *fakeStore) DeleteBot(_ context.Context, id domain.BotID) (bool, error) {
	if _, ok := f.bots[id]; !ok {
		return false, nil
	}
	delete(f.bots, id)
	delete(f.repos, id)
	f.deleted = append(f.deleted, id)
	for i := range f.sessions {
		if f.sessions[i].BotID == id {
			f.sessions[i].BotID = ""
		}
	}
	return true, nil
}

func (f *fakeStore) ListSessionsByBot(_ context.Context, id domain.BotID) ([]domain.SessionRecord, error) {
	var out []domain.SessionRecord
	for _, rec := range f.sessions {
		if rec.BotID == id {
			out = append(out, rec)
		}
	}
	return out, nil
}

func (f *fakeStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	for _, rec := range f.sessions {
		if rec.ID == id {
			return rec, true, nil
		}
	}
	return domain.SessionRecord{}, false, nil
}

func (f *fakeStore) ListBotRepos(_ context.Context, id domain.BotID) ([]domain.BotRepo, error) {
	return f.repos[id], nil
}

func (f *fakeStore) ReplaceBotRepos(_ context.Context, id domain.BotID, repos []domain.BotRepo) ([]domain.BotRepo, error) {
	f.repos[id] = repos
	return repos, nil
}

type fakeSessions struct {
	store    *fakeStore
	spawnErr error
	killErr  error
	spawned  []ports.SpawnConfig
	sent     map[domain.SessionID][]string
	killed   []domain.SessionID
	// killGate, when set, runs inside each Kill before it records the kill.
	killGate func(domain.SessionID)
	mu       sync.Mutex
	restored []domain.SessionID
	// events orders restores and sends against the folders' syncs.
	events *[]string
}

func (f *fakeSessions) Restore(_ context.Context, id domain.SessionID) error {
	f.restored = append(f.restored, id)
	*f.events = append(*f.events, "restore "+string(id))
	for i := range f.store.sessions {
		if f.store.sessions[i].ID == id {
			f.store.sessions[i].IsTerminated = false
		}
	}
	return nil
}

type fakeFolders struct {
	pending   map[domain.BotID]string
	marks     int
	events    *[]string
	syncErr   error
	removeErr error
	removed   []domain.BotID
}

func (f *fakeFolders) SyncBotHome(_ context.Context, home domain.SessionID) error {
	*f.events = append(*f.events, "sync "+string(home))
	return f.syncErr
}

func (f *fakeFolders) MarkBotContextPending(bot domain.BotID) error {
	if f.pending == nil {
		f.pending = map[domain.BotID]string{}
	}
	f.marks++
	f.pending[bot] = fmt.Sprintf("token-%d", f.marks)
	return nil
}

func (f *fakeFolders) PendingBotContext(bot domain.BotID) (string, error) {
	return f.pending[bot], nil
}

func (f *fakeFolders) ClearBotContextPending(bot domain.BotID, token string) error {
	if f.pending[bot] == token {
		delete(f.pending, bot)
	}
	return nil
}

func (f *fakeFolders) RemoveBotFolders(_ context.Context, id domain.BotID) error {
	if f.removeErr != nil {
		return f.removeErr
	}
	f.removed = append(f.removed, id)
	return nil
}

func (f *fakeSessions) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	if f.spawnErr != nil {
		return domain.Session{}, 0, 0, f.spawnErr
	}
	f.spawned = append(f.spawned, cfg)
	id := domain.SessionID(fmt.Sprintf("home-%d", len(f.spawned)))
	f.store.sessions = append(f.store.sessions, domain.SessionRecord{ID: id, Kind: cfg.Kind, BotID: cfg.BotID})
	return domain.Session{ID: id}, 0, 0, nil
}

func (f *fakeSessions) Kill(_ context.Context, id domain.SessionID) (bool, error) {
	if f.killErr != nil {
		return false, f.killErr
	}
	if f.killGate != nil {
		f.killGate(id)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.killed = append(f.killed, id)
	for i := range f.store.sessions {
		if f.store.sessions[i].ID == id {
			f.store.sessions[i].IsTerminated = true
		}
	}
	return true, nil
}

func (f *fakeSessions) Send(_ context.Context, id domain.SessionID, message string, _ *ports.SpawnAttachment) error {
	if f.sent == nil {
		f.sent = map[domain.SessionID][]string{}
	}
	f.sent[id] = append(f.sent[id], message)
	*f.events = append(*f.events, "send "+string(id))
	return nil
}

type fakeRepos struct{}

func (fakeRepos) InspectRepo(_ context.Context, path string) (RepoFacts, error) {
	if strings.Contains(path, "missing") {
		return RepoFacts{}, errors.New("not a git repo")
	}
	return RepoFacts{Path: path, OriginURL: "git@example.com:" + filepath.Base(path), DefaultBranch: "main"}, nil
}

func newTestService(t *testing.T) (*Service, *fakeStore, *fakeSessions) {
	svc, store, sessions, _ := newTestServiceWithFolders(t)
	return svc, store, sessions
}

func newTestServiceWithFolders(t *testing.T) (*Service, *fakeStore, *fakeSessions, *fakeFolders) {
	t.Helper()
	store := newFakeStore()
	events := &[]string{}
	sessions := &fakeSessions{store: store, events: events}
	folders := &fakeFolders{events: events}
	n := 0
	svc := New(Deps{
		Store:    store,
		Sessions: sessions,
		Repos:    fakeRepos{},
		Folders:  folders,
		Clock:    func() time.Time { return time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC) },
		NewID: func() string {
			n++
			return fmt.Sprintf("id-%d", n)
		},
	})
	return svc, store, sessions, folders
}

func TestCreateStartsHomeSessionAndNamesRepos(t *testing.T) {
	svc, store, sessions := newTestService(t)
	bot, err := svc.Create(context.Background(), CreateInput{
		Name:      "Sentry Fixer",
		Color:     "blue",
		Objective: "Fix Sentry errors",
		Repos: []RepoInput{
			{Path: "/src/web"},
			{Path: "/other/web"},
			{Name: "api", Path: "/src/api-server"},
		},
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if bot.HomeSessionID != "home-1" || store.bots[bot.ID].HomeSessionID != "home-1" {
		t.Fatalf("home session not recorded: %+v", store.bots[bot.ID])
	}
	if len(sessions.spawned) != 1 {
		t.Fatalf("spawned %d sessions, want 1", len(sessions.spawned))
	}
	got := sessions.spawned[0]
	if got.Kind != domain.KindBot || got.BotID != bot.ID || got.DisplayName != "Sentry Fixer" || got.ProjectID != "" {
		t.Fatalf("home spawn config = %+v", got)
	}
	if bot.OwnerID != domain.LocalBotOwnerID || bot.Settings.Version != domain.BotSettingsVersion {
		t.Fatalf("bot = %+v", bot)
	}
	var names []string
	for _, repo := range store.repos[bot.ID] {
		names = append(names, repo.Name)
		if repo.BotID != bot.ID || repo.DefaultBranch != "main" || repo.OriginURL == "" {
			t.Fatalf("repo = %+v", repo)
		}
	}
	if strings.Join(names, ",") != "web,web-2,api" {
		t.Fatalf("repo names = %v", names)
	}
}

func TestCreateDefaultsColorToBlue(t *testing.T) {
	svc, store, _ := newTestService(t)
	for _, color := range []string{"", "  "} {
		bot, err := svc.Create(context.Background(), CreateInput{Name: "b" + color, Color: color})
		if err != nil {
			t.Fatalf("Create with color %q: %v", color, err)
		}
		if bot.Color != domain.DefaultBotColor || store.bots[bot.ID].Color != "blue" {
			t.Fatalf("color %q stored as %q, want blue", color, store.bots[bot.ID].Color)
		}
	}
}

func TestCreateRejectsBadInputWithoutStoring(t *testing.T) {
	svc, store, sessions := newTestService(t)
	cases := []CreateInput{
		{Name: "", Color: "blue"},
		{Name: "ok", Color: "not a color"},
		{Name: "ok", Color: "blue", Repos: []RepoInput{{Path: "/missing"}}},
		{Name: "ok", Color: "blue", Repos: []RepoInput{{Name: "a", Path: "/x"}, {Name: "a", Path: "/y"}}},
	}
	for i, in := range cases {
		if _, err := svc.Create(context.Background(), in); err == nil {
			t.Fatalf("case %d: Create succeeded", i)
		}
	}
	if len(store.bots) != 0 || len(sessions.spawned) != 0 {
		t.Fatalf("stored %d bots, spawned %d", len(store.bots), len(sessions.spawned))
	}
}

func TestCreateDeletesBotWhenHomeSessionFails(t *testing.T) {
	svc, store, sessions := newTestService(t)
	sessions.spawnErr = errors.New("no harness")
	_, err := svc.Create(context.Background(), CreateInput{Name: "b", Color: "blue"})
	if !errors.Is(err, ErrHomeSession) {
		t.Fatalf("err = %v, want ErrHomeSession", err)
	}
	if len(store.deleted) != 1 {
		t.Fatalf("deleted = %v", store.deleted)
	}
	bots, _ := svc.List(context.Background())
	if len(bots) != 0 {
		t.Fatalf("listed %d bots after failed create", len(bots))
	}
}

// A settings change never messages the home session or starts a turn: it
// waits for the user's next message, which carries the latest settings once.
func TestUpdateWaitsForTheNextMessageAndOnlyWhenPromptChanges(t *testing.T) {
	svc, _, sessions, folders := newTestServiceWithFolders(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	color := "red"
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Color: &color}); err != nil {
		t.Fatal(err)
	}
	if text, _, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID); err != nil || text != "" {
		t.Fatalf("color change left context %q, %v", text, err)
	}
	objective := "Fix flaky tests"
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Objective: &objective}); err != nil {
		t.Fatal(err)
	}
	if text, _, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID); err != nil || text != "" {
		t.Fatalf("objective change left context %q, %v; the objective is not in the prompt", text, err)
	}
	for _, rules := range []string{"Fix flaky tests", "Keep CI green"} {
		settings := bot.Settings
		settings.Rules = rules
		if _, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &settings}); err != nil {
			t.Fatal(err)
		}
	}
	if len(sessions.sent[bot.HomeSessionID]) != 0 {
		t.Fatalf("settings change sent a message: %q", sessions.sent[bot.HomeSessionID])
	}
	text, accept, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID)
	if err != nil || !strings.Contains(text, "Keep CI green") || strings.Contains(text, "Fix flaky tests") || !strings.Contains(text, "`web`") {
		t.Fatalf("next message context = %q, %v; want the latest settings once", text, err)
	}
	if err := accept(ctx); err != nil {
		t.Fatal(err)
	}
	if text, _, _ := svc.PrepareTurnContext(ctx, bot.HomeSessionID); text != "" {
		t.Fatalf("delivered context still pending: %q", text)
	}
	if len(folders.pending) != 0 {
		t.Fatalf("pending = %v", folders.pending)
	}
	bad := ""
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Name: &bad}); !errors.Is(err, domain.ErrInvalidBotName) {
		t.Fatalf("empty name err = %v", err)
	}
}

// A change made while an update is on its way is not cleared with it.
func TestAChangeDuringDeliveryStaysPending(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	first := bot.Settings
	first.Rules = "First"
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &first}); err != nil {
		t.Fatal(err)
	}
	_, accept, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID)
	if err != nil || accept == nil {
		t.Fatalf("prepare: %v", err)
	}
	second := bot.Settings
	second.Rules = "Second"
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &second}); err != nil {
		t.Fatal(err)
	}
	if err := accept(ctx); err != nil {
		t.Fatal(err)
	}
	if text, _, _ := svc.PrepareTurnContext(ctx, bot.HomeSessionID); !strings.Contains(text, "Second") {
		t.Fatalf("change made during delivery lost: %q", text)
	}
}

func TestReplaceReposKeepsIDsOfKeptRepos(t *testing.T) {
	svc, store, sessions := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}, {Path: "/src/api"}}})
	if err != nil {
		t.Fatal(err)
	}
	before := store.repos[bot.ID]
	repos, err := svc.ReplaceRepos(ctx, bot.ID, []RepoInput{{Path: "/src/web"}, {Path: "/src/docs"}})
	if err != nil {
		t.Fatal(err)
	}
	if repos[0].Name != "web" || repos[0].ID != before[0].ID {
		t.Fatalf("kept repo lost its id: before %+v after %+v", before[0], repos[0])
	}
	if repos[1].Name != "docs" || repos[1].ID == before[1].ID {
		t.Fatalf("new repo = %+v", repos[1])
	}
	// Adding a repo is a plain call: the copies are synced, and nothing is
	// sent to the home session.
	if got := strings.Join(*sessions.events, ","); got != "sync home-1" {
		t.Fatalf("events = %s; want only the copy sync, no message", got)
	}
	text, _, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID)
	if err != nil || !strings.Contains(text, "`docs`") || strings.Contains(text, "`api`") {
		t.Fatalf("next message context = %q, %v", text, err)
	}
	// Only the home session carries it.
	if text, _, _ := svc.PrepareTurnContext(ctx, "someone-else"); text != "" {
		t.Fatalf("another session got the bot's context: %q", text)
	}
}

func TestDeleteKillsSessionsAndRemovesBot(t *testing.T) {
	svc, store, sessions, folders := newTestServiceWithFolders(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	// Two workers, one already ended, and a session of another bot.
	store.sessions = append(store.sessions,
		domain.SessionRecord{ID: "w-live", Kind: domain.KindWorker, BotID: bot.ID},
		domain.SessionRecord{ID: "w-done", Kind: domain.KindWorker, BotID: bot.ID, IsTerminated: true},
		domain.SessionRecord{ID: "other", Kind: domain.KindWorker, BotID: "other-bot"},
	)
	if err := svc.Delete(ctx, bot.ID); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if got := fmt.Sprint(sessions.killed); got != "[home-1 w-live]" {
		t.Fatalf("killed = %s, want the home session first, then the live worker", got)
	}
	if _, err := svc.Get(ctx, bot.ID); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("Get after delete err = %v", err)
	}
	if fmt.Sprint(folders.removed) != fmt.Sprintf("[%s]", bot.ID) {
		t.Fatalf("bot folders removed = %v", folders.removed)
	}
	if err := svc.Delete(ctx, bot.ID); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("second Delete err = %v", err)
	}
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{}); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("Update after delete err = %v", err)
	}
}

func TestDeleteKillsWorkersTogetherAfterTheHome(t *testing.T) {
	svc, store, sessions, _ := newTestServiceWithFolders(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	store.sessions = append(store.sessions,
		domain.SessionRecord{ID: "w-1", Kind: domain.KindWorker, BotID: bot.ID},
		domain.SessionRecord{ID: "w-2", Kind: domain.KindWorker, BotID: bot.ID},
	)
	// Each worker's kill waits until the other has started, so killing them
	// one at a time never finishes.
	var started sync.WaitGroup
	started.Add(2)
	sessions.killGate = func(id domain.SessionID) {
		if id == bot.HomeSessionID {
			return
		}
		started.Done()
		started.Wait()
	}
	done := make(chan error, 1)
	go func() { done <- svc.Delete(ctx, bot.ID) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Delete: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Delete killed the workers one at a time")
	}
	if len(sessions.killed) != 3 || sessions.killed[0] != bot.HomeSessionID {
		t.Fatalf("killed = %v, want the home session first, then both workers", sessions.killed)
	}
}

func TestDeleteKeepsBotWhenASessionCannotBeKilled(t *testing.T) {
	svc, store, sessions := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue"})
	if err != nil {
		t.Fatal(err)
	}
	sessions.killErr = errors.New("busy")
	if err := svc.Delete(ctx, bot.ID); err == nil {
		t.Fatal("Delete succeeded although the home session could not be killed")
	}
	if _, ok := store.bots[bot.ID]; !ok || len(store.deleted) != 0 {
		t.Fatalf("bot removed after a failed kill: deleted=%v", store.deleted)
	}
}

func TestDeleteKeepsBotWhenItsFolderCannotBeRemoved(t *testing.T) {
	svc, store, _, folders := newTestServiceWithFolders(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue"})
	if err != nil {
		t.Fatal(err)
	}
	folders.removeErr = errors.New("busy")
	if err := svc.Delete(ctx, bot.ID); err == nil {
		t.Fatal("Delete succeeded although the folder could not be removed")
	}
	if _, ok := store.bots[bot.ID]; !ok {
		t.Fatal("bot removed although its folder is still there")
	}
}

func TestInvokeDeliversToTheHomeSessionInOrder(t *testing.T) {
	svc, store, sessions := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	for _, msg := range []string{"fix the login crash", "  then bump deps  "} {
		if err := svc.Invoke(ctx, bot.ID, InvokeInput{Message: msg}); err != nil {
			t.Fatalf("Invoke: %v", err)
		}
	}
	if got := sessions.sent[bot.HomeSessionID]; fmt.Sprint(got) != "[fix the login crash then bump deps]" {
		t.Fatalf("home received %q", got)
	}
	if got := strings.Join(*sessions.events, ","); got != "sync home-1,send home-1,sync home-1,send home-1" {
		t.Fatalf("events = %s; copies must be synced before each request", got)
	}

	// A stopped home session is brought back first, then its copies are synced.
	store.sessions[0].IsTerminated = true
	*sessions.events = nil
	if err := svc.Invoke(ctx, bot.ID, InvokeInput{Message: "again", From: "session w-1", Context: "The build fails on main."}); err != nil {
		t.Fatalf("Invoke stopped home: %v", err)
	}
	if got := strings.Join(*sessions.events, ","); got != "restore home-1,sync home-1,send home-1" {
		t.Fatalf("events = %s", got)
	}
	last := sessions.sent[bot.HomeSessionID][2]
	for _, want := range []string{"Request from session w-1:", "again", "Context to work from:\nThe build fails on main."} {
		if !strings.Contains(last, want) {
			t.Fatalf("invocation %q missing %q", last, want)
		}
	}

	if err := svc.Invoke(ctx, bot.ID, InvokeInput{Message: "  "}); !errors.Is(err, ErrEmptyRequest) {
		t.Fatalf("empty request err = %v", err)
	}
	if err := svc.Invoke(ctx, "nope", InvokeInput{Message: "hi"}); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("unknown bot err = %v", err)
	}
}

func TestDeleteHidesAnotherOwnersBot(t *testing.T) {
	svc, store, sessions := newTestService(t)
	store.bots["x"] = domain.Bot{ID: "x", OwnerID: "someone-else", Name: "x", Color: "blue"}
	if err := svc.Delete(context.Background(), "x"); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("err = %v", err)
	}
	if _, ok := store.bots["x"]; !ok || len(sessions.killed) != 0 {
		t.Fatal("another owner's bot was touched")
	}
	if _, err := svc.Get(context.Background(), "nope"); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("Get missing err = %v", err)
	}
}

func TestGetHidesAnotherOwnersBot(t *testing.T) {
	svc, store, _ := newTestService(t)
	store.bots["x"] = domain.Bot{ID: "x", OwnerID: "someone-else", Name: "x", Color: "blue"}
	if _, err := svc.Get(context.Background(), "x"); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("err = %v", err)
	}
}

func TestRepoNameFromPath(t *testing.T) {
	cases := map[string]string{
		"/src/web":                        "web",
		"/src/My Repo!":                   "My-Repo-",
		"/src/.hidden":                    "hidden",
		"/src/" + "日本":                    "repo",
		"/src/" + strings.Repeat("a", 80): strings.Repeat("a", domain.MaxBotRepoNameLength),
	}
	for path, want := range cases {
		if got := repoNameFromPath(path); got != want {
			t.Errorf("repoNameFromPath(%q) = %q, want %q", path, got, want)
		}
		if err := domain.ValidateBotRepoName(repoNameFromPath(path)); err != nil {
			t.Errorf("derived name for %q invalid: %v", path, err)
		}
	}
}

func TestGitReposInspect(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	repo := filepath.Join(dir, "repo")
	if err := os.MkdirAll(filepath.Join(repo, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-q"}, {"remote", "add", "origin", "https://example.com/repo.git"}} {
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	facts, err := GitRepos{}.InspectRepo(context.Background(), repo)
	if err != nil {
		t.Fatalf("InspectRepo: %v", err)
	}
	if facts.Path != repo || facts.OriginURL != "https://example.com/repo.git" {
		t.Fatalf("facts = %+v", facts)
	}
	for _, bad := range []string{filepath.Join(repo, "sub"), dir, "relative/path", filepath.Join(dir, "missing")} {
		if _, err := (GitRepos{}).InspectRepo(context.Background(), bad); err == nil {
			t.Errorf("InspectRepo(%q) succeeded", bad)
		}
	}
}

// When undoing a failed create fails too, the bot is kept and the error names
// it, so deleting it later finishes the cleanup.
func TestCreateNamesTheBotWhenUndoingItFails(t *testing.T) {
	svc, store, sessions := newTestService(t)
	ctx := context.Background()
	store.setHomeErr = errors.New("database is locked")
	sessions.killErr = errors.New("chat will not stop")
	_, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue"})
	var incomplete *IncompleteBotError
	if !errors.As(err, &incomplete) || !errors.Is(err, ErrHomeSession) || !errors.Is(err, store.setHomeErr) || !errors.Is(err, sessions.killErr) {
		t.Fatalf("err = %v, want an IncompleteBotError", err)
	}
	if len(store.deleted) != 0 {
		t.Fatalf("bot row deleted while its session still runs: %v", store.deleted)
	}
	if _, ok := store.bots[incomplete.BotID]; !ok {
		t.Fatalf("bot %s named by the error is not kept", incomplete.BotID)
	}

	sessions.killErr = nil
	if err := svc.Delete(ctx, incomplete.BotID); err != nil {
		t.Fatalf("delete to finish cleanup: %v", err)
	}
	if bots, _ := svc.List(ctx); len(bots) != 0 {
		t.Fatalf("listed %d bots after the cleanup finished", len(bots))
	}
}

// A request is not sent when the home session's repo copies cannot be synced,
// so the caller can fix the repo and retry without queuing it twice.
func TestInvokeStopsWhenTheHomeCopiesCannotBeSynced(t *testing.T) {
	svc, _, sessions, folders := newTestServiceWithFolders(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	folders.syncErr = errors.New("web: worktree add failed")
	if err := svc.Invoke(ctx, bot.ID, InvokeInput{Message: "fix it"}); !errors.Is(err, folders.syncErr) {
		t.Fatalf("Invoke err = %v, want the sync error", err)
	}
	if got := sessions.sent[bot.HomeSessionID]; len(got) != 0 {
		t.Fatalf("request sent despite the failed sync: %q", got)
	}
	// Saving repos still succeeds; the sync there stays best effort.
	if _, err := svc.ReplaceRepos(ctx, bot.ID, []RepoInput{{Path: "/src/web"}}); err != nil {
		t.Fatalf("ReplaceRepos with a failing sync: %v", err)
	}
}

// Any settings change, not only the objective, waits silently for the user's
// next message.
func TestASettingsChangeWaitsForTheNextMessage(t *testing.T) {
	svc, _, sessions := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Color: "blue", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	settings := bot.Settings
	settings.Rules = "Never push to main."
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &settings}); err != nil {
		t.Fatal(err)
	}
	settings.Worker = domain.RoleOverride{Harness: domain.HarnessCodex}
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &settings}); err != nil {
		t.Fatal(err)
	}
	if len(sessions.sent[bot.HomeSessionID]) != 0 {
		t.Fatalf("settings change sent a message: %q", sessions.sent[bot.HomeSessionID])
	}
	text, _, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID)
	if err != nil || !strings.Contains(text, "Never push to main.") {
		t.Fatalf("next message context = %q, %v", text, err)
	}
}

// A role change waits for the user's next message like any settings change,
// and that message carries the new role.
func TestRoleChangeRidesOnTheNextMessage(t *testing.T) {
	svc, _, sessions := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	settings := bot.Settings
	settings.Role = domain.BotRoleCustom
	settings.RoleDetail = "Fix flaky tests"
	updated, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &settings})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Settings.Role != domain.BotRoleCustom || updated.Settings.RoleDetail != "Fix flaky tests" {
		t.Fatalf("settings = %+v", updated.Settings)
	}
	if len(sessions.sent[bot.HomeSessionID]) != 0 {
		t.Fatalf("role change sent a message: %q", sessions.sent[bot.HomeSessionID])
	}
	text, _, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID)
	if err != nil || !strings.Contains(text, "The user set your role in their own words") || !strings.Contains(text, "Fix flaky tests") {
		t.Fatalf("next message context = %q, %v", text, err)
	}
	bad := updated.Settings
	bad.Role = domain.BotRoleCustom
	bad.RoleDetail = ""
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &bad}); !errors.Is(err, domain.ErrInvalidBotSettings) {
		t.Fatalf("custom role without text err = %v", err)
	}
	removed := updated.Settings
	removed.Role = "specialist"
	if _, err := svc.Update(ctx, bot.ID, UpdateInput{Settings: &removed}); !errors.Is(err, domain.ErrInvalidBotSettings) {
		t.Fatalf("specialist role err = %v, want invalid settings", err)
	}
	if _, err := svc.Create(ctx, CreateInput{Name: "s", Settings: removed, Repos: []RepoInput{{Path: "/src/web"}}}); !errors.Is(err, domain.ErrInvalidBotSettings) {
		t.Fatalf("create with specialist err = %v, want invalid settings", err)
	}
}

// A bot stored with the removed Specialist role can still be renamed (and so
// deleted, which renames it first): an edit that sends no settings drops it.
func TestUpdateDropsARetiredRoleItDidNotSend(t *testing.T) {
	svc, store, _ := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	legacy := store.bots[bot.ID]
	legacy.Settings.Role = "specialist"
	legacy.Settings.RoleDetail = "Fix flaky tests"
	store.bots[bot.ID] = legacy
	name := "renamed"
	updated, err := svc.Update(ctx, bot.ID, UpdateInput{Name: &name})
	if err != nil {
		t.Fatalf("rename a legacy specialist bot: %v", err)
	}
	if updated.Settings.Role != "" || updated.Settings.RoleDetail != "" {
		t.Fatalf("settings = %+v, want the retired role dropped", updated.Settings)
	}
}

// Create does not wait for the home session's agent: it asks for an async
// spawn and answers with the home session as soon as it exists.
func TestCreateStartsTheHomeAgentInTheBackground(t *testing.T) {
	svc, _, fake := newTestService(t)
	bot, err := svc.Create(context.Background(), CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	if len(fake.spawned) != 1 || !fake.spawned[0].Async || fake.spawned[0].Kind != domain.KindBot {
		t.Fatalf("home spawn = %+v, want one async bot spawn", fake.spawned)
	}
	if bot.HomeSessionID == "" {
		t.Fatal("create answered without the home session id")
	}
}

// A bot made without repos takes one later: the same bot and home session,
// with the home folder synced and the repo carried on the next message.
func TestBotWithoutReposTakesARepoLater(t *testing.T) {
	svc, store, sessions := newTestService(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "b"})
	if err != nil {
		t.Fatalf("Create without repos: %v", err)
	}
	if len(store.repos[bot.ID]) != 0 || bot.HomeSessionID == "" {
		t.Fatalf("repo-less bot = %+v repos %v", bot, store.repos[bot.ID])
	}
	repos, err := svc.ReplaceRepos(ctx, bot.ID, []RepoInput{{Path: "/src/web"}})
	if err != nil {
		t.Fatalf("add a repo: %v", err)
	}
	if len(repos) != 1 || repos[0].Name != "web" {
		t.Fatalf("repos = %+v", repos)
	}
	if len(sessions.spawned) != 1 || store.bots[bot.ID].HomeSessionID != bot.HomeSessionID {
		t.Fatalf("adding a repo started %d sessions; home %q -> %q", len(sessions.spawned), bot.HomeSessionID, store.bots[bot.ID].HomeSessionID)
	}
	if got := strings.Join(*sessions.events, ","); got != "sync home-1" {
		t.Fatalf("events = %s; want only the copy sync", got)
	}
	text, _, err := svc.PrepareTurnContext(ctx, bot.HomeSessionID)
	if err != nil || !strings.Contains(text, "`web`") {
		t.Fatalf("next message context = %q, %v", text, err)
	}
}
