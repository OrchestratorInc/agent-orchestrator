package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type staleBinaryFakeStore struct {
	*fakeStore
	marked     []string
	idleBefore time.Time
	candidates []domain.SessionID
}

func (s *staleBinaryFakeStore) MarkHarnessSessionsStale(_ context.Context, harness domain.AgentHarness, version string, _ time.Time) (int64, error) {
	s.marked = append(s.marked, string(harness)+"@"+version)
	return 1, nil
}

func (s *staleBinaryFakeStore) ListVersionRefreshChatCandidates(_ context.Context, idleBefore time.Time) ([]domain.SessionID, error) {
	s.idleBefore = idleBefore
	return s.candidates, nil
}

func (s *staleBinaryFakeStore) CountStaleBinarySessions(context.Context) (map[domain.AgentHarness]int64, error) {
	return nil, nil
}

type recordingRefresher struct {
	*recordingLauncher
	calls []domain.SessionID
}

func (r *recordingRefresher) SwitchToInstalledRelease(_ context.Context, id domain.SessionID, _ time.Duration) (bool, error) {
	r.calls = append(r.calls, id)
	return true, nil
}

func TestMarkHarnessUpdatedMarksThroughTheStore(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	stale := &staleBinaryFakeStore{fakeStore: store}
	mgr.store = stale
	if err := mgr.MarkHarnessUpdated(context.Background(), domain.HarnessCodex, "2.0.0", time.Now()); err != nil {
		t.Fatal(err)
	}
	if len(stale.marked) != 1 || stale.marked[0] != "codex@2.0.0" {
		t.Fatalf("marked = %v", stale.marked)
	}
}

func TestRefreshStaleChatsSkipsSessionsInAnotherOperation(t *testing.T) {
	refresher := &recordingRefresher{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, refresher)
	seedChatResumeSession(store, domain.ActivityIdle)
	busy := store.sessions["mer-1"]
	busy.ID = "busy"
	store.sessions[busy.ID] = busy
	stale := &staleBinaryFakeStore{fakeStore: store, candidates: []domain.SessionID{"mer-1", "busy"}}
	mgr.store = stale
	ctx := context.Background()
	if err := mgr.beginAgentOperation(ctx, "busy", agentOperationResume); err != nil {
		t.Fatal(err)
	}
	defer mgr.endAgentOperation("busy", agentOperationResume)

	before := time.Now().UTC()
	if err := mgr.RefreshStaleChats(ctx, 10*time.Minute); err != nil {
		t.Fatal(err)
	}
	if len(refresher.calls) != 1 || refresher.calls[0] != "mer-1" {
		t.Fatalf("switched %v, want only mer-1", refresher.calls)
	}
	if want := before.Add(-10 * time.Minute); stale.idleBefore.Before(want.Add(-time.Second)) || stale.idleBefore.After(want.Add(time.Second)) {
		t.Fatalf("idle cutoff = %s, want about %s", stale.idleBefore, want)
	}
}

func TestForEachVersionMoveRunsAtMostFourAtOnce(t *testing.T) {
	mgr, _, _ := newChatManager(t, &recordingLauncher{})
	ids := make([]domain.SessionID, 10)
	for i := range ids {
		ids[i] = domain.SessionID(fmt.Sprintf("s%d", i))
	}
	var running, peak atomic.Int32
	err := mgr.forEachVersionMove(context.Background(), ids, func(context.Context, domain.SessionID) error {
		now := running.Add(1)
		for {
			old := peak.Load()
			if now <= old || peak.CompareAndSwap(old, now) {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
		running.Add(-1)
		return nil
	})
	if err != nil || peak.Load() > maxConcurrentVersionMoves || peak.Load() < 2 {
		t.Fatalf("peak = %d, err = %v; want 2..%d", peak.Load(), err, maxConcurrentVersionMoves)
	}
}

func TestRetryVersionMovesForgetsSessionsThatAreBack(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{live: true})
	seedChatResumeSession(store, domain.ActivityIdle)
	mgr.versionRetries.note("mer-1")
	if err := mgr.RetryVersionMoves(context.Background()); err != nil {
		t.Fatal(err)
	}
	if pending := mgr.versionRetries.pending(); len(pending) != 0 {
		t.Fatalf("pending = %v; a running session needs no retry", pending)
	}
}

func TestRetryVersionMovesWaitsForSharedPermit(t *testing.T) {
	launcher := &recordingLauncher{startErr: fmt.Errorf("fixture startup failed")}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityExited)
	mgr.versionRetries.note("mer-1")
	var releases []func()
	for range maxConcurrentVersionMoves {
		release, err := mgr.versionMoves.acquire(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		releases = append(releases, release)
	}
	defer func() {
		for _, release := range releases {
			release()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	if err := mgr.RetryVersionMoves(ctx); err == nil {
		t.Fatal("retry did not report unavailable permit")
	}
	if len(launcher.started) != 0 {
		t.Fatal("retry started a provider while all four refresh permits were held")
	}
}

func TestRetryVersionMoveHoldsPermitThroughStartup(t *testing.T) {
	entered, finish := make(chan struct{}), make(chan struct{})
	launcher := &recordingLauncher{beforeStart: func(ChatStart) { close(entered); <-finish }}
	launcher.afterReady = func() { launcher.live = true }
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityExited)
	mgr.versionRetries.note("mer-1")
	done := make(chan error, 1)
	go func() { done <- mgr.RetryVersionMoves(context.Background()) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("retry did not start")
	}
	var releases []func()
	for range maxConcurrentVersionMoves - 1 {
		release, err := mgr.versionMoves.acquire(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		releases = append(releases, release)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	release, err := mgr.versionMoves.acquire(ctx)
	if err == nil {
		release()
		t.Error("slow retry released its permit before provider startup finished")
	}
	for _, release := range releases {
		release()
	}
	close(finish)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

type recordingRelauncher struct {
	*recordingLauncher
	stops bool
	calls []domain.SessionID
}

func (r *recordingRelauncher) RestartForLaunchChange(_ context.Context, id domain.SessionID) (bool, error) {
	r.calls = append(r.calls, id)
	return r.stops, nil
}

func TestRefreshClaudeInChromeRestartsOpenClaudeChatsOnChange(t *testing.T) {
	relauncher := &recordingRelauncher{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, relauncher)
	seedChatResumeSession(store, domain.ActivityIdle)
	// mer-1's project points Claude at a config with Claude in Chrome on; the
	// daemon's own config has it off.
	project := store.projects[string(chatTestProject)]
	project.Config.Env = map[string]string{"CLAUDE_CONFIG_DIR": "/chrome-on"}
	store.projects[string(chatTestProject)] = project
	claude := store.sessions["mer-1"]
	claude.Harness = domain.HarnessClaudeCode
	store.sessions[claude.ID] = claude
	plain := claude
	plain.ID, plain.ProjectID = "plain", "other"
	store.sessions[plain.ID] = plain
	codex := claude
	codex.ID, codex.Harness = "codex", domain.HarnessCodex
	store.sessions[codex.ID] = codex
	ended := claude
	ended.ID, ended.IsTerminated = "ended", true
	store.sessions[ended.ID] = ended

	mode := domain.ClaudeInChromeFollow
	mgr.SetClaudeInChrome(func(context.Context) domain.ClaudeInChromeMode { return mode },
		func(mode domain.ClaudeInChromeMode, env map[string]string, _ string) bool {
			if mode != domain.ClaudeInChromeFollow {
				return mode == domain.ClaudeInChromeOn
			}
			return env["CLAUDE_CONFIG_DIR"] == "/chrome-on"
		})
	ctx := context.Background()
	mgr.RefreshClaudeInChrome(ctx)
	mgr.RefreshClaudeInChrome(ctx)
	if len(relauncher.calls) != 0 {
		t.Fatalf("restarted %v before any change", relauncher.calls)
	}

	// Off changes only mer-1, which its project had on.
	mode = domain.ClaudeInChromeOff
	mgr.RefreshClaudeInChrome(ctx)
	mgr.RefreshClaudeInChrome(ctx)
	if !slices.Equal(relauncher.calls, []domain.SessionID{"mer-1", "mer-1"}) {
		t.Fatalf("restarts = %v, want mer-1 tried again while it could not stop", relauncher.calls)
	}
	relauncher.stops = true
	mgr.RefreshClaudeInChrome(ctx)
	mgr.RefreshClaudeInChrome(ctx)
	if len(relauncher.calls) != 3 {
		t.Fatalf("restarts = %v, want none after mer-1 restarted", relauncher.calls)
	}

	// A chat first seen just after a change may have started under the old
	// choice, so it restarts with the chats whose value changed.
	late := plain
	late.ID = "late"
	store.sessions[late.ID] = late
	relauncher.calls = nil
	mode = domain.ClaudeInChromeOn
	mgr.RefreshClaudeInChrome(ctx)
	slices.Sort(relauncher.calls)
	if !slices.Equal(relauncher.calls, []domain.SessionID{"late", "mer-1", "plain"}) {
		t.Fatalf("restarts after On = %v, want late, mer-1 and plain", relauncher.calls)
	}
	if got := mgr.ClaudeInChromeProgress(); got.Restarted != 3 || got.Restarting != 0 || got.Open < 3 {
		t.Fatalf("progress after On = %+v, want 3 restarted and none waiting", got)
	}

	// A chat that launched again is judged by that launch: mer-1 woke after
	// its project stopped turning Claude in Chrome on.
	mode = domain.ClaudeInChromeFollow
	mgr.RefreshClaudeInChrome(ctx)
	project.Config.Env = nil
	store.projects[string(chatTestProject)] = project
	mgr.forgetClaudeChatLaunch("mer-1")
	relauncher.calls = nil
	mgr.RefreshClaudeInChrome(ctx)
	if len(relauncher.calls) != 0 {
		t.Fatalf("restarted %v after mer-1 launched with the current choice", relauncher.calls)
	}
	mode = domain.ClaudeInChromeOn
	mgr.RefreshClaudeInChrome(ctx)
	slices.Sort(relauncher.calls)
	if !slices.Equal(relauncher.calls, []domain.SessionID{"late", "mer-1", "plain"}) {
		t.Fatalf("restarts after a relaunch = %v, want late, mer-1 and plain", relauncher.calls)
	}

	// A chat whose launch cannot be read when the choice changes restarts,
	// since the change is recorded without it.
	fresh := plain
	fresh.ID = "fresh"
	store.sessions[fresh.ID] = fresh
	store.getProjectErr = errors.New("database is locked")
	relauncher.calls = nil
	mode = domain.ClaudeInChromeOff
	mgr.RefreshClaudeInChrome(ctx)
	slices.Sort(relauncher.calls)
	if !slices.Equal(relauncher.calls, []domain.SessionID{"fresh", "late", "mer-1", "plain"}) {
		t.Fatalf("restarts with an unreadable project = %v, want fresh, late, mer-1 and plain", relauncher.calls)
	}
}
