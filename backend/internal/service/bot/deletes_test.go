package bot

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// gatedSessions holds every kill until the test lets it through, standing in
// for session teardowns that take a long time.
type gatedSessions struct {
	*fakeSessions
	entered chan domain.SessionID
	release chan struct{}
}

func (g *gatedSessions) Kill(ctx context.Context, id domain.SessionID) (bool, error) {
	g.entered <- id
	<-g.release
	return g.fakeSessions.Kill(ctx, id)
}

func newDeletesTest(t *testing.T) (*Service, *fakeStore, *fakeSessions) {
	t.Helper()
	return newTestService(t)
}

func TestDeletesReturnBeforeTheSessionsEnd(t *testing.T) {
	svc, store, fake := newDeletesTest(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	gate := &gatedSessions{fakeSessions: fake, entered: make(chan domain.SessionID, 4), release: make(chan struct{})}
	svc.sessions = gate
	dir := t.TempDir()
	deletes, err := NewDeletes(ctx, svc, dir, nil)
	if err != nil {
		t.Fatal(err)
	}

	returned := make(chan error, 1)
	go func() { returned <- deletes.Delete(ctx, bot.ID) }()
	select {
	case err := <-returned:
		if err != nil {
			t.Fatalf("delete: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("delete waited for the bot's sessions to end")
	}
	if got := <-gate.entered; got != bot.HomeSessionID {
		t.Fatalf("first kill = %s, want the home session", got)
	}

	// While the sessions end, the bot is gone from the API.
	bots, err := deletes.List(ctx)
	if err != nil || len(bots) != 0 {
		t.Fatalf("list while deleting = %v, %v", bots, err)
	}
	if _, err := deletes.Get(ctx, bot.ID); !errors.Is(err, domain.ErrBotDeleting) {
		t.Fatalf("get while deleting err = %v", err)
	}
	name := "Renamed"
	if _, err := deletes.Update(ctx, bot.ID, UpdateInput{Name: &name}); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("update while deleting err = %v", err)
	}
	if _, err := deletes.ReplaceRepos(ctx, bot.ID, nil); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("replace repos while deleting err = %v", err)
	}
	if err := deletes.Invoke(ctx, bot.ID, InvokeInput{Message: "hi"}); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("invoke while deleting err = %v", err)
	}
	if err := deletes.Delete(ctx, bot.ID); err != nil {
		t.Fatalf("second delete while deleting = %v, want nil", err)
	}
	if _, err := os.Stat(filepath.Join(dir, string(bot.ID))); err != nil {
		t.Fatalf("delete mark missing: %v", err)
	}

	close(gate.release)
	deletes.wait()
	if _, found := store.bots[bot.ID]; found {
		t.Fatal("bot still stored after the background delete")
	}
	if len(fake.killed) != 1 || fake.killed[0] != bot.HomeSessionID {
		t.Fatalf("killed = %v, want the home session once", fake.killed)
	}
	if _, err := os.Stat(filepath.Join(dir, string(bot.ID))); !os.IsNotExist(err) {
		t.Fatalf("delete mark left behind: %v", err)
	}
}

func TestDeletesShowTheBotAgainWhenEveryAttemptFails(t *testing.T) {
	svc, _, fake := newDeletesTest(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	fake.killErr = errors.New("agent did not exit")
	dir := t.TempDir()
	deletes, err := NewDeletes(ctx, svc, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	deletes.retries = []time.Duration{0, time.Millisecond}
	if err := deletes.Delete(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	deletes.wait()
	got, err := deletes.Get(ctx, bot.ID)
	if err != nil || got.ID != bot.ID || got.Name != "Ship" {
		t.Fatalf("bot after a failed delete = %+v, %v; want it shown again with its name", got, err)
	}
	if _, err := os.Stat(filepath.Join(dir, string(bot.ID))); !os.IsNotExist(err) {
		t.Fatalf("delete mark kept after giving up: %v", err)
	}
}

func TestDeletesResumeAfterARestart(t *testing.T) {
	svc, store, _ := newDeletesTest(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, string(bot.ID)), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	deletes, err := NewDeletes(ctx, svc, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Hidden at once, but not deleted until the daemon's startup reconcile
	// is done and it calls Resume.
	if _, err := deletes.Get(ctx, bot.ID); !errors.Is(err, domain.ErrBotDeleting) {
		t.Fatalf("get before resume err = %v, want hidden", err)
	}
	deletes.wait()
	if _, found := store.bots[bot.ID]; !found {
		t.Fatal("a delete left from the last run ran before Resume")
	}
	deletes.Resume()
	deletes.wait()
	if _, found := store.bots[bot.ID]; found {
		t.Fatal("a delete left from the last run did not resume")
	}
}

func TestDeletesStopsWithTheDaemonAndKeepsTheMark(t *testing.T) {
	svc, _, fake := newDeletesTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	bot, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	fake.killErr = errors.New("agent did not exit")
	dir := t.TempDir()
	deletes, err := NewDeletes(ctx, svc, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	deletes.retries = []time.Duration{0, time.Hour}
	if err := deletes.Delete(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	cancel()
	deletes.wait()
	if _, err := os.Stat(filepath.Join(dir, string(bot.ID))); err != nil {
		t.Fatalf("mark dropped on shutdown; the delete would not resume: %v", err)
	}
}

func TestDeletesRefusesAMissingBot(t *testing.T) {
	svc, _, _ := newDeletesTest(t)
	deletes, err := NewDeletes(context.Background(), svc, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := deletes.Delete(context.Background(), "nope"); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("delete of a missing bot err = %v", err)
	}
	if err := deletes.Delete(context.Background(), "../x"); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("delete with a path id err = %v", err)
	}
}

// Two bots can work on the same repo; nothing limits a user to one bot.
func TestTwoBotsCanShareARepo(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	for _, name := range []string{"Ship", "Fix"} {
		if _, err := svc.Create(ctx, CreateInput{Name: name, Repos: []RepoInput{{Path: "/src/web"}}}); err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
	}
	bots, err := svc.List(ctx)
	if err != nil || len(bots) != 2 {
		t.Fatalf("bots = %v, %v; want two", bots, err)
	}
}

// A deleting bot gives up its name at once, so a new bot can take it.
func TestDeletesFreeTheNameAtOnce(t *testing.T) {
	svc, store, fake := newDeletesTest(t)
	store.uniqueNames = true
	ctx := context.Background()
	old, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	gate := &gatedSessions{fakeSessions: fake, entered: make(chan domain.SessionID, 4), release: make(chan struct{})}
	svc.sessions = gate
	dir := t.TempDir()
	deletes, err := NewDeletes(ctx, svc, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := deletes.Delete(ctx, old.ID); err != nil {
		t.Fatal(err)
	}
	<-gate.entered
	if mark, err := os.ReadFile(filepath.Join(dir, string(old.ID))); err != nil || string(mark) != "Ship" {
		t.Fatalf("mark = %q, %v; want the bot's own name", mark, err)
	}
	svc.sessions = fake
	reborn, err := deletes.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatalf("create with the name of a deleting bot: %v", err)
	}
	close(gate.release)
	deletes.wait()
	if _, found := store.bots[old.ID]; found {
		t.Fatal("old bot still stored")
	}
	if got, err := deletes.Get(ctx, reborn.ID); err != nil || got.Name != "Ship" {
		t.Fatalf("new bot = %+v, %v", got, err)
	}
}

// A bot whose delete gives up after a new bot took its name shows again
// with the name and a number.
func TestDeletesNumberTheNameOfABotShownAgainWhenItIsTaken(t *testing.T) {
	svc, store, fake := newDeletesTest(t)
	store.uniqueNames = true
	ctx := context.Background()
	old, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	gate := &gatedSessions{fakeSessions: fake, entered: make(chan domain.SessionID, 4), release: make(chan struct{})}
	svc.sessions = gate
	deletes, err := NewDeletes(ctx, svc, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	deletes.retries = []time.Duration{0}
	if err := deletes.Delete(ctx, old.ID); err != nil {
		t.Fatal(err)
	}
	<-gate.entered
	if _, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}}); err != nil {
		t.Fatal(err)
	}
	fake.killErr = errors.New("agent did not exit")
	close(gate.release)
	deletes.wait()
	got, err := deletes.Get(ctx, old.ID)
	if err != nil || got.Name != "Ship (2)" {
		t.Fatalf("bot shown again = %+v, %v; want it named Ship (2)", got, err)
	}
}

func TestTruncateBotNameKeepsWholeCharacters(t *testing.T) {
	if got := truncateBotName("héllo", 2); got != "h" {
		t.Fatalf("truncate = %q, want h", got)
	}
	if got := deletingBotName(domain.BotID(strings.Repeat("x", 80))); len(got) > domain.MaxBotNameLength {
		t.Fatalf("tombstone name is %d bytes", len(got))
	}
}

// hungSessions never finish a kill until the caller gives up.
type hungSessions struct{ *fakeSessions }

func (h *hungSessions) Kill(ctx context.Context, _ domain.SessionID) (bool, error) {
	<-ctx.Done()
	return false, ctx.Err()
}

// A hung teardown fails the attempt instead of hiding the bot until restart.
func TestDeletesTimeOutAHungAttempt(t *testing.T) {
	svc, _, fake := newDeletesTest(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	svc.sessions = &hungSessions{fakeSessions: fake}
	deletes, err := NewDeletes(ctx, svc, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	deletes.retries = []time.Duration{0}
	deletes.attemptTimeout = 20 * time.Millisecond
	if err := deletes.Delete(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	finished := make(chan struct{})
	go func() { deletes.wait(); close(finished) }()
	select {
	case <-finished:
	case <-time.After(10 * time.Second):
		t.Fatal("a hung attempt was never given up")
	}
	if got, err := deletes.Get(ctx, bot.ID); err != nil || got.Name != "Ship" {
		t.Fatalf("bot after a timed-out delete = %+v, %v; want it shown again", got, err)
	}
}

// A delete of a bot whose create has not finished (no home session yet)
// waits for the create, so the creator never sees its bot vanish midway.
func TestDeletesWaitForACreateInFlight(t *testing.T) {
	svc, store, _ := newDeletesTest(t)
	ctx := context.Background()
	bot, err := svc.Create(ctx, CreateInput{Name: "Ship", Repos: []RepoInput{{Path: "/src/web"}}})
	if err != nil {
		t.Fatal(err)
	}
	home := bot.HomeSessionID
	midway := store.bots[bot.ID]
	midway.HomeSessionID = ""
	store.bots[bot.ID] = midway
	deletes, err := NewDeletes(ctx, svc, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	read := make(chan struct{}, 4)
	svc.store = &signalingStore{fakeStore: store, read: read}
	deletes.creating.RLock() // a create in flight

	returned := make(chan error, 1)
	go func() { returned <- deletes.Delete(ctx, bot.ID) }()
	<-read // the delete has seen the bot without a home session
	select {
	case err := <-returned:
		t.Fatalf("delete returned during a create: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	midway.HomeSessionID = home
	store.bots[bot.ID] = midway
	deletes.creating.RUnlock()
	if err := <-returned; err != nil {
		t.Fatalf("delete after the create: %v", err)
	}
	deletes.wait()
	if _, found := store.bots[bot.ID]; found {
		t.Fatal("bot still stored")
	}
}

// signalingStore reports each bot read, so a test can order its own writes
// after them.
type signalingStore struct {
	*fakeStore
	read chan struct{}
}

func (s *signalingStore) GetBot(ctx context.Context, id domain.BotID) (domain.Bot, bool, error) {
	bot, ok, err := s.fakeStore.GetBot(ctx, id)
	s.read <- struct{}{}
	return bot, ok, err
}
