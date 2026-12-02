package bot

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
	if _, err := deletes.Get(ctx, bot.ID); !errors.Is(err, domain.ErrBotNotFound) {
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
	if err != nil || got.ID != bot.ID {
		t.Fatalf("bot after a failed delete = %+v, %v; want it shown again", got, err)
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
